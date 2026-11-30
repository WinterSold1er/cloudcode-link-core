import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPoolManager } from '../src/pool.ts'
import { PoolAuthFlow } from '../src/pool-auth.ts'
import { QuotaService } from '../src/quota.ts'
import {
  resolveClientCredentials,
  AGY_PUBLIC_CLIENT_SECRET,
  OAUTH_REDIRECT_URI,
  openBrowser,
  resolveBrowserCommand,
} from '../src/oauth.ts'

/**
 * Ask the OS for a currently free TCP port. The OAuth callback listener binds a
 * real socket, so this file must never assume the shared production port 51121
 * is free: a concurrent suite run (or a live host mid-auth) holds it, and the
 * flow then correctly degrades to 'manual' mode.
 */
async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port assigned'))))
    })
  })
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-auth-'))
  const pool = new AccountPoolManager(dir)
  const quota = new QuotaService(pool)
  return { dir, pool, quota }
}

test('PoolAuthFlow begin produces a PKCE authorize URL and auto mode', async () => {
  const { pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, { openBrowser: async () => true, callbackPort: port })
  const st = await flow.begin('测试账号')
  assert.equal(st.ok, true)
  assert.equal(st.phase, 'waiting')
  assert.equal(st.mode, 'auto')
  assert.equal(st.browserOpened, true)
  assert.ok(st.url?.includes('accounts.google.com'))
  assert.equal(st.authUrl, st.url)
  assert.equal(flow.status().authUrl, st.url)
  assert.ok(st.url?.includes('code_challenge='))
  assert.ok(st.url?.includes('code_challenge_method=S256'))
  assert.ok(st.url?.includes(`redirect_uri=http%3A%2F%2Flocalhost%3A${port}`))
  // production default stays the registered callback port
  assert.equal(OAUTH_REDIRECT_URI, 'http://localhost:51121/oauth-callback')
  // openid must NOT be in the scope (hangs consent for this client)
  assert.ok(!st.url?.includes('openid'))
  // staging slot exists but no account committed yet
  assert.equal(pool.getAccounts().length, 1) // only the bootstrapped primary
  await flow.cancel()
  assert.equal(flow.status().phase, 'idle')
})

test('PoolAuthFlow cancel cleans the staging dir', async () => {
  const { dir, pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, { openBrowser: async () => false, callbackPort: port })
  const st = await flow.begin()
  assert.equal(st.ok, true)
  const { readdirSync } = await import('node:fs')
  assert.ok(readdirSync(dir).some((e) => e.startsWith('staging_')))
  await flow.cancel()
  assert.ok(!readdirSync(dir).some((e) => e.startsWith('staging_')))
})

test('PoolAuthFlow rejects bogus paste and wrong-state URLs', async () => {
  const { pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, { openBrowser: async () => true, callbackPort: port })
  const st = await flow.begin()
  assert.equal(st.ok, true)

  const bogus = await flow.submitCode('not a code at all!!!')
  assert.equal(bogus.ok, false)
  assert.equal(bogus.phase, 'waiting') // still waiting, not failed

  const wrongState = await flow.submitCode(`http://localhost:${port}/oauth-callback?code=4/1AfValidLookingCode&state=WRONG`)
  assert.equal(wrongState.ok, false)
  assert.equal(wrongState.phase, 'waiting')
  assert.match(wrongState.message ?? '', /state/)

  await flow.cancel()
})

test('PoolAuthFlow fails cleanly when the exchange is rejected', async (t) => {
  const { dir, pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, { openBrowser: async () => true, callbackPort: port })
  const st = await flow.begin()
  assert.equal(st.ok, true)
  // A real-looking but invalid code reaches the token endpoint and is
  // rejected; the flow must fail (not hang) and clean up staging.
  // NOTE: this test requires network — offline it reports an explicit skip
  // (never a silent pass) so the gap stays visible in the run tally.
  try {
    const res = await flow.submitCode('4/1AfDefinitelyInvalidCode123')
    assert.equal(res.ok, false)
    assert.equal(res.phase, 'failed')
    assert.match(res.message ?? '', /交换失败|exchange/i)
    const { readdirSync } = await import('node:fs')
    assert.ok(!readdirSync(dir).some((e) => e.startsWith('staging_')))
  } catch (err) {
    if (String(err).includes('fetch failed')) {
      t.diagnostic('token endpoint unreachable (fetch failed): rejecting-code path NOT verified')
      t.skip('offline: cannot reach the token endpoint to verify the rejection path')
      return
    }
    throw err
  } finally {
    await flow.cancel() // release the callback port instead of leaking it past the test
  }
})

test('resolveClientCredentials returns valid public clientSecret format without extra hyphens', () => {
  const creds = resolveClientCredentials()
  assert.ok(creds.clientId.includes('.apps.googleusercontent.com'))
  assert.ok(creds.clientSecret.startsWith('GOCSPX-'))
  // Must have exactly 1 hyphen (GOCSPX-<secret>), not multiple like GOCSPX-LdL-J1mL
  const hyphenCount = (creds.clientSecret.match(/-/g) || []).length
  assert.equal(hyphenCount, 1)
  assert.equal(creds.clientSecret.length, 35)
  assert.equal(AGY_PUBLIC_CLIENT_SECRET, creds.clientSecret)
})

test('PoolAuthFlow exposes authUrl before openBrowser finishes and bounds hanging openBrowser', async () => {
  const { pool, quota } = fixture()
  const port = await freePort()
  let flow!: PoolAuthFlow
  let statusDuringOpen: ReturnType<PoolAuthFlow['status']> | undefined
  flow = new PoolAuthFlow(pool, quota, () => {}, {
    callbackPort: port,
    openBrowserTimeoutMs: 80,
    openBrowser: () => {
      statusDuringOpen = flow.status()
      return new Promise<boolean>(() => {})
    },
  })

  const startedAt = Date.now()
  const st = await flow.begin('hang-test')
  const elapsedMs = Date.now() - startedAt

  try {
    assert.ok(statusDuringOpen, 'openBrowser should be invoked')
    assert.equal(statusDuringOpen.phase, 'waiting')
    assert.equal(statusDuringOpen.authUrl, st.authUrl)
    assert.equal(statusDuringOpen.url, st.url)
    assert.equal(st.ok, true)
    assert.equal(st.phase, 'waiting')
    assert.equal(st.browserOpened, false)
    assert.ok(st.authUrl?.startsWith('https://accounts.google.com/'))
    assert.equal(st.authUrl, st.url)
    assert.equal(flow.status().authUrl, st.authUrl)
    assert.ok(elapsedMs < 2000, `begin() should not hang on openBrowser (took ${elapsedMs}ms)`)
  } finally {
    await flow.cancel()
  }
  assert.deepEqual(flow.status(), { phase: 'idle' })
})

test('PoolAuthFlow degrades cleanly when openBrowser throws and clears authUrl on cancel', async () => {
  const { pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    callbackPort: port,
    openBrowser: async () => {
      throw new Error('xdg-open missing')
    },
  })

  const st = await flow.begin('throw-test')
  try {
    assert.equal(st.ok, true)
    assert.equal(st.phase, 'waiting')
    assert.equal(st.browserOpened, false)
    assert.ok(st.authUrl?.includes('accounts.google.com'))
    assert.equal(flow.status().authUrl, st.authUrl)
  } finally {
    await flow.cancel()
  }
  assert.equal(flow.status().phase, 'idle')
  assert.equal(flow.status().authUrl, undefined)
  assert.equal(flow.status().url, undefined)
})

test('PoolAuthFlow serializes concurrent begin() calls without leaking staging or stale authUrl', async () => {
  const { dir, pool, quota } = fixture()
  const port = await freePort()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    callbackPort: port,
    openBrowser: async () => false,
  })

  const [first, second] = await Promise.all([flow.begin('first'), flow.begin('second')])
  try {
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(second.mode, 'auto')
    assert.equal(second.alias, 'second')
    assert.equal(flow.status().authUrl, second.authUrl)
    const { readdirSync } = await import('node:fs')
    const stagingDirs = readdirSync(dir).filter((e) => e.startsWith('staging_'))
    assert.equal(stagingDirs.length, 1)
  } finally {
    await flow.cancel()
  }
})

test('openBrowser fails fast headless, handles exit codes, and bounds hanging launcher', async () => {
  assert.equal(resolveBrowserCommand('https://accounts.google.com/o/oauth2/v2/auth', 'linux', {}), null)
  assert.deepEqual(resolveBrowserCommand('https://accounts.google.com/o/oauth2/v2/auth', 'linux', { DISPLAY: ':0' }), {
    cmd: 'xdg-open',
    args: ['https://accounts.google.com/o/oauth2/v2/auth'],
  })
  assert.equal(resolveBrowserCommand('not-a-url', 'darwin', {}), null)

  assert.equal(await openBrowser('https://accounts.google.com/o/oauth2/v2/auth', { platform: 'linux', env: {} }), false)

  const ok = await openBrowser('https://accounts.google.com/o/oauth2/v2/auth', {
    command: { cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
    timeoutMs: 500,
  })
  assert.equal(ok, true)

  const failed = await openBrowser('https://accounts.google.com/o/oauth2/v2/auth', {
    command: { cmd: process.execPath, args: ['-e', 'process.exit(1)'] },
    timeoutMs: 500,
  })
  assert.equal(failed, false)

  const missing = await openBrowser('https://accounts.google.com/o/oauth2/v2/auth', {
    command: { cmd: '/nonexistent-binary-cloudcode-test', args: [] },
    timeoutMs: 500,
  })
  assert.equal(missing, false)

  const t0 = Date.now()
  const hung = await openBrowser('https://accounts.google.com/o/oauth2/v2/auth', {
    command: { cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 10_000)'] },
    timeoutMs: 80,
  })
  const elapsed = Date.now() - t0
  assert.equal(hung, false)
  assert.ok(elapsed < 1000, `hanging launcher should resolve false quickly (took ${elapsed}ms)`)
})
