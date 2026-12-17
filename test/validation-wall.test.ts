// Account-level upstream blocks: the Google verification wall (VALIDATION_REQUIRED) and the
// ToS violation wall (TOS_VIOLATION). Real evidence shapes come from the 2026-12-15 diagnosis
// (ops/diag/goal-live/report.md §2): a 403 with ErrorInfo.reason + validation_url, on accounts
// whose credentials and quota are perfectly healthy.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeAccountBlock, parseUpstreamError } from '../src/upstream-errors.ts'
import { AccountPoolManager } from '../src/pool.ts'
import { QuotaService } from '../src/quota.ts'
import { runAgyOnce } from '../src/oneshot.ts'
import { defaultConfig } from '../src/types/config-types.ts'
import { getAccountHealth, shouldPollAccount } from '../src/types/pool-types.ts'

const VALIDATION_URL = 'https://accounts.google.com/v3/signin/continue?plt=TESTWALLPARAM'
const APPEAL_URL = 'https://myaccount.google.com/v4/appeal?testwall=1'

/** The exact wire shape Google sent for both wall accounts on 2026-12-15 (URLs are test-local). */
function validationWallBody(): string {
  return JSON.stringify({
    error: {
      code: 403,
      message: 'Verify your account to continue.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: {
            validation_error_message: 'Verify your account to continue.',
            validation_url_link_text: 'Verify your account',
            validation_url: VALIDATION_URL,
          },
        },
        {
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [{ description: 'Verify your account', url: VALIDATION_URL }],
        },
      ],
    },
  })
}

function tosViolationBody(): string {
  return JSON.stringify({
    error: {
      code: 403,
      message: 'Your account has been suspended for violating our Terms of Service.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'TOS_VIOLATION',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: {
            appeal_error_message: 'Your account has been suspended.',
            appeal_url: APPEAL_URL,
          },
        },
      ],
    },
  })
}

/** Plain model-level 403: no ErrorInfo reason at all. */
function modelRefusalBody(): string {
  return JSON.stringify({
    error: {
      code: 403,
      status: 'PERMISSION_DENIED',
      message: 'Model gemini-3.7-flash is not enabled for this account',
    },
  })
}

async function withMockServer(
  handler: (url: string) => { status: number; headers?: Record<string, string>; body: string },
  fn: (endpoint: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const url = req.url || '/'
      if (url.includes('loadCodeAssist')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ cloudaicompanionProject: 'test-project-123' }))
        return
      }
      const reply = handler(url)
      res.writeHead(reply.status, reply.headers || { 'content-type': 'application/json' })
      res.end(reply.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('parseUpstreamError: structured Google error bodies', () => {
  it('extracts the VALIDATION_REQUIRED account block with URL, message, reason and Help links', () => {
    const parsed = parseUpstreamError(validationWallBody())
    assert.equal(parsed.message, 'Verify your account to continue.')
    assert.equal(parsed.status, 'PERMISSION_DENIED')
    assert.equal(parsed.reason, 'VALIDATION_REQUIRED')
    assert.equal(parsed.domain, 'cloudcode-pa.googleapis.com')
    assert.equal(parsed.metadata?.['validation_url'], VALIDATION_URL)
    assert.ok(Array.isArray(parsed.helpLinks) && parsed.helpLinks.length === 1)
    assert.ok(parsed.accountBlock)
    assert.equal(parsed.accountBlock!.kind, 'validation_required')
    assert.equal(parsed.accountBlock!.url, VALIDATION_URL)
    assert.equal(parsed.accountBlock!.message, 'Verify your account to continue.')
  })

  it('extracts the TOS_VIOLATION account block with the appeal URL', () => {
    const parsed = parseUpstreamError(tosViolationBody())
    assert.equal(parsed.reason, 'TOS_VIOLATION')
    assert.ok(parsed.accountBlock)
    assert.equal(parsed.accountBlock!.kind, 'tos_violation')
    assert.equal(parsed.accountBlock!.url, APPEAL_URL)
  })

  it('does NOT invent an account block for a plain model-level 403', () => {
    const parsed = parseUpstreamError(modelRefusalBody())
    assert.equal(parsed.accountBlock, undefined)
    assert.equal(parsed.reason, undefined)
    assert.equal(parsed.status, 'PERMISSION_DENIED')
    assert.equal(parsed.message, 'Model gemini-3.7-flash is not enabled for this account')
  })

  it('recovers the reason token from a non-JSON body without fabricating a URL', () => {
    const parsed = parseUpstreamError('<html>gateway hiccup: TOS_VIOLATION upstream</html>')
    assert.equal(parsed.reason, 'TOS_VIOLATION')
    assert.ok(parsed.accountBlock)
    assert.equal(parsed.accountBlock!.kind, 'tos_violation')
    assert.equal(parsed.accountBlock!.url, undefined)
    assert.equal(parsed.accountBlock!.message, undefined)
  })

  it('accepts a bare error object without the "error" wrapper', () => {
    const parsed = parseUpstreamError(
      JSON.stringify({
        code: 403,
        message: 'nope',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            metadata: { validation_url: VALIDATION_URL },
          },
        ],
      }),
    )
    assert.equal(parsed.accountBlock?.kind, 'validation_required')
    assert.equal(parsed.accountBlock?.url, VALIDATION_URL)
  })

  it('returns an empty verdict for empty or garbage input', () => {
    for (const input of ['', '   ', undefined, null]) {
      const parsed = parseUpstreamError(input)
      assert.deepEqual(parsed, {})
    }
    assert.deepEqual(parseUpstreamError('not json and no known token'), {})
  })

  it('describeAccountBlock points at the URL and rules out re-authentication', () => {
    const text = describeAccountBlock({ kind: 'validation_required', url: VALIDATION_URL, message: 'Verify your account to continue.' })
    assert.ok(text.includes(VALIDATION_URL))
    assert.ok(text.includes('verification'))
    assert.ok(text.includes('does not fix this'))
    const tos = describeAccountBlock({ kind: 'tos_violation', url: APPEAL_URL })
    assert.ok(tos.includes(APPEAL_URL))
    assert.ok(tos.includes('terms-of-service'))
    assert.ok(tos.includes('does not fix this'))
  })
})

describe('AccountPoolManager: account-level blocks', () => {
  it('markAccountBlocked records the issue WITHOUT touching auth state or scheduling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.markAccountBlocked(acc.id, { kind: 'validation_required', url: VALIDATION_URL, message: 'Verify your account to continue.' })

      const stored = pool.getAccount(acc.id)!
      assert.equal(stored.authRequired, undefined, 'a verification wall is NOT an auth failure')
      assert.ok(stored.accountIssue)
      assert.equal(stored.accountIssue!.kind, 'validation_required')
      assert.equal(stored.accountIssue!.url, VALIDATION_URL)
      assert.equal(typeof stored.accountIssue!.detectedAt, 'number')

      // OBSERVABILITY ONLY: the CSPA wall does not gate scheduling — the AICode generation
      // channel still serves this account (ops/diag/goal-binary/report.md), so a wall-flagged
      // account with a valid token stays healthy and selectable.
      assert.equal(pool.isAccountHealthy(stored, 'google', 'gemini-4-hydrogen-high'), true)
      assert.equal(pool.isAccountHealthy(stored, 'anthropic'), true)
      assert.ok(pool.selectAccount('google'), 'a walled account must stay selectable')

      // The health surface DOES report the wall — that is the whole point of the record.
      assert.equal(getAccountHealth(stored).status, 'blocked')
      assert.ok(getAccountHealth(stored).message?.includes(VALIDATION_URL))

      // The issue is persisted and survives a restart.
      const reloaded = new AccountPoolManager(dir)
      const reloadedAcc = reloaded.getAccount(acc.id)!
      assert.equal(reloadedAcc.accountIssue?.kind, 'validation_required')
      assert.equal(reloadedAcc.accountIssue?.url, VALIDATION_URL)
      assert.equal(reloaded.isAccountHealthy(reloadedAcc, 'google'), true)

      // Clearing (real recovery evidence) removes the record.
      reloaded.clearAccountBlocked(acc.id)
      assert.equal(reloaded.getAccount(acc.id)?.accountIssue, undefined)
      assert.equal(getAccountHealth(reloaded.getAccount(acc.id)!).status, 'healthy')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('markValidationRequired is the convenience path for the verification wall', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-vr-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.markValidationRequired(acc.id, { url: VALIDATION_URL })
      assert.equal(pool.getAccount(acc.id)?.accountIssue?.kind, 'validation_required')
      assert.equal(pool.getAccount(acc.id)?.accountIssue?.url, VALIDATION_URL)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recordSuccess clears the block: a served request proves verification went through', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-ok-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.markAccountBlocked(acc.id, { kind: 'validation_required', url: VALIDATION_URL })
      pool.recordSuccess(acc.id, 'google', 'gemini-4-hydrogen-high')
      assert.equal(pool.getAccount(acc.id)?.accountIssue, undefined)
      assert.equal(pool.isAccountHealthy(pool.getAccount(acc.id)!, 'google'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a legacy pool.json without accountIssue loads unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-legacy-'))
    try {
      writeFileSync(
        join(dir, 'pool.json'),
        JSON.stringify({
          version: 1,
          mode: 'round-robin',
          accounts: [
            { id: 'acc_legacy_1', alias: 'Legacy One', dir: join(dir, 'acc_legacy_1'), enabled: true, cooldowns: {}, quotas: {} },
            { id: 'acc_legacy_2', alias: 'Legacy Two', dir: join(dir, 'acc_legacy_2'), enabled: true, cooldowns: {}, quotas: {} },
          ],
        }),
      )
      const pool = new AccountPoolManager(dir)
      const accounts = pool.getAccounts()
      assert.equal(accounts.length, 2)
      for (const acc of accounts) {
        assert.equal(acc.accountIssue, undefined)
        assert.equal(pool.isAccountHealthy(acc, 'google'), true)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getFamilyStatus NEVER reports a wall reason: walled accounts stay schedulable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-fs-'))
    try {
      const pool = new AccountPoolManager(dir)
      const a = pool.getAccounts()[0]!
      const b = pool.createAccountSlot('wall-b')
      pool.markAccountBlocked(a.id, { kind: 'validation_required', url: VALIDATION_URL })
      pool.markAccountBlocked(b.id, { kind: 'tos_violation', url: APPEAL_URL })

      // Both accounts carry a wall: the family must still NOT be suppressed — the AICode
      // generation channel serves them, so the wall verdict belongs to the attempt-failure path,
      // not to pool scheduling.
      const status = pool.getFamilyStatus('google', 'gemini-4-hydrogen-high')
      assert.equal(status.suppressed, false)
      assert.notEqual(status.reason, 'validation_required')
      assert.notEqual(status.reason, 'tos_violation')
      assert.ok(pool.selectAccount('google', 'gemini-4-hydrogen-high'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('getAccountIssues publishes a flat list shaped for /status and /pool', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-sum-'))
    try {
      const pool = new AccountPoolManager(dir)
      const a = pool.getAccounts()[0]!
      pool.markAccountBlocked(a.id, { kind: 'validation_required', url: VALIDATION_URL, message: 'Verify your account to continue.' })
      const issues = pool.getAccountIssues()
      assert.equal(issues.length, 1)
      assert.equal(issues[0]!.accountId, a.id)
      assert.equal(issues[0]!.kind, 'validation_required')
      assert.equal(issues[0]!.url, VALIDATION_URL)
      assert.equal(issues[0]!.message, 'Verify your account to continue.')
      assert.equal(typeof issues[0]!.detectedAt, 'number')

      pool.clearAccountBlocked(a.id)
      assert.deepEqual(pool.getAccountIssues(), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocked accounts keep being polled (recovery probe), authRequired stays untouched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-pool-poll-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.markAccountBlocked(acc.id, { kind: 'validation_required', url: VALIDATION_URL })
      // shouldPollAccount is the quota poller gate; a blocked account must stay on it so a
      // verification lifted in the browser is discovered on the next probe.
      assert.equal(shouldPollAccount(pool.getAccount(acc.id)!), true)
      assert.equal(pool.getAccount(acc.id)?.authRequired, undefined)
      // And a valid token alone must NOT clear the wall (clearAuthRequired does not touch it).
      pool.setMemoryToken(acc.id, 'tok-wall', Date.now() + 60_000)
      pool.clearAuthRequired(acc.id)
      assert.equal(pool.getAccount(acc.id)?.accountIssue?.kind, 'validation_required')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('runAgyOnce: 403 account-level wall routing', () => {
  it('VALIDATION_REQUIRED marks the account blocked, never authRequired or a model quarantine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-oneshot-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-wall-oneshot', Date.now() + 60_000)

      let authMarked = false
      const origMarkAuthRequired = pool.markAuthRequired.bind(pool)
      pool.markAuthRequired = ((...args: Parameters<typeof pool.markAuthRequired>) => {
        authMarked = true
        return origMarkAuthRequired(...args)
      }) as typeof pool.markAuthRequired

      await withMockServer(
        () => ({ status: 403, body: validationWallBody() }),
        async (endpoint) => {
          const res = await runAgyOnce(
            { cfg: () => defaultConfig(), pool, endpointCandidates: [endpoint] },
            { prompt: 'Hello', model: 'gemini-4-hydrogen-high' },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error, 'an error sentence must come back')
          // The error leads with what to DO and carries the URL — and never says "sign in again".
          assert.ok(res.error!.includes(VALIDATION_URL), `error must carry the validation URL: ${res.error}`)
          assert.ok(res.error!.includes('verification'), res.error)
          assert.ok(res.error!.includes('does not fix this'), res.error)
          assert.ok(res.error!.includes('403'), 'the real upstream status stays visible')
        },
      )

      assert.equal(authMarked, false, 'the wall must never take the markAuthRequired path')
      const stored = pool.getAccount(acc.id)!
      assert.equal(stored.authRequired, undefined)
      assert.equal(stored.accountIssue?.kind, 'validation_required')
      assert.equal(stored.accountIssue?.url, VALIDATION_URL)
      assert.equal(pool.getModelQuarantine(acc.id, 'google', 'gemini-4-hydrogen-high'), null, 'the wall must not quarantine a single model')
      // Observability only: the account stays schedulable (AICode channel still serves it).
      assert.equal(pool.isAccountHealthy(stored, 'google', 'gemini-4-hydrogen-high'), true)
      assert.equal(getAccountHealth(stored).status, 'blocked')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('TOS_VIOLATION marks the account with the appeal URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-oneshot-tos-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-wall-tos', Date.now() + 60_000)
      await withMockServer(
        () => ({ status: 403, body: tosViolationBody() }),
        async (endpoint) => {
          const res = await runAgyOnce(
            { cfg: () => defaultConfig(), pool, endpointCandidates: [endpoint] },
            { prompt: 'Hello', model: 'gemini-4-hydrogen-high' },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error!.includes(APPEAL_URL), res.error)
          assert.ok(res.error!.includes('terms-of-service'), res.error)
        },
      )
      const stored = pool.getAccount(acc.id)!
      assert.equal(stored.accountIssue?.kind, 'tos_violation')
      assert.equal(stored.accountIssue?.url, APPEAL_URL)
      assert.equal(stored.authRequired, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a model-level 403 (no reason) still quarantines the model and leaves the account clean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-oneshot-model-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-wall-model', Date.now() + 60_000)
      await withMockServer(
        () => ({ status: 403, body: modelRefusalBody() }),
        async (endpoint) => {
          const res = await runAgyOnce(
            { cfg: () => defaultConfig(), pool, endpointCandidates: [endpoint] },
            { prompt: 'Hello', model: 'gemini-3.7-flash' },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error?.includes('HTTP 403'))
        },
      )
      const stored = pool.getAccount(acc.id)!
      assert.equal(stored.accountIssue, undefined, 'a model refusal is not an account-level block')
      assert.equal(stored.authRequired, undefined)
      assert.ok(pool.getModelQuarantine(acc.id, 'google', 'gemini-3.7-flash'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('QuotaService: fetchQuotaSummary parses the wall and clears it only on 200', () => {
  it('403 VALIDATION_REQUIRED marks the account and records the reason in endpointErrors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-quota-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.createAccountSlot('wall-quota')
      const svc = new QuotaService(pool)

      await withMockServer(
        () => ({ status: 403, body: validationWallBody() }),
        async (endpoint) => {
          const summary = await svc.fetchQuotaSummary('tok-wall-quota', undefined, {
            accountKey: acc.id,
            endpoints: [endpoint],
          })
          assert.equal(summary, null)
          assert.ok(
            svc.lastQuotaEndpointErrors.some((e) => e.includes('403 (VALIDATION_REQUIRED)')),
            `endpointErrors must carry the reason: ${JSON.stringify(svc.lastQuotaEndpointErrors)}`,
          )
          const stored = pool.getAccount(acc.id)!
          assert.equal(stored.accountIssue?.kind, 'validation_required')
          assert.equal(stored.accountIssue?.url, VALIDATION_URL)
          assert.equal(stored.authRequired, undefined)
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a 200 quota summary is the ONLY query-side signal that clears the block', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-quota-clear-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.createAccountSlot('wall-quota-clear')
      const svc = new QuotaService(pool)

      // 1) Wall first: mark. 2) fetchAvailableModels answering 200 must NOT clear (it answers
      //    200 under the wall too). 3) A 200 quota summary MUST clear.
      let wallMode = true
      await withMockServer(
        (url) => {
          if (url.includes('fetchAvailableModels')) {
            return {
              status: 200,
              body: JSON.stringify({ models: { 'gemini-4-hydrogen-high': {} } }),
            }
          }
          if (wallMode) return { status: 403, body: validationWallBody() }
          return { status: 200, body: JSON.stringify({ groups: [] }) }
        },
        async (endpoint) => {
          const ctx = { accountKey: acc.id, endpoints: [endpoint] }
          assert.equal(await svc.fetchQuotaSummary('tok-qc', undefined, ctx), null)
          assert.equal(pool.getAccount(acc.id)?.accountIssue?.kind, 'validation_required')

          // fetchAvailableModels 200 under the wall: issue must SURVIVE.
          const models = await svc.fetchAvailableModels('tok-qc', undefined, ctx)
          assert.ok(models)
          assert.equal(
            pool.getAccount(acc.id)?.accountIssue?.kind,
            'validation_required',
            'fetchAvailableModels 200 is NOT evidence the wall lifted',
          )

          // Quota summary 200: issue must be CLEARED.
          wallMode = false
          const summary = await svc.fetchQuotaSummary('tok-qc', undefined, ctx)
          assert.ok(summary)
          assert.equal(pool.getAccount(acc.id)?.accountIssue, undefined)
          assert.equal(pool.isAccountHealthy(pool.getAccount(acc.id)!, 'google'), true)
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('endpointErrors never leak token material or the raw body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wall-quota-redact-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.createAccountSlot('wall-quota-redact')
      const svc = new QuotaService(pool)
      const SECRET = 'ya29.SUPERSECRETACCESSTOKENVALUE'
      await withMockServer(
        () => ({
          status: 403,
          body: JSON.stringify({
            error: {
              code: 403,
              message: `Bearer ${SECRET} rejected`,
              status: 'PERMISSION_DENIED',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'VALIDATION_REQUIRED',
                  metadata: { validation_url: VALIDATION_URL },
                },
              ],
            },
          }),
        }),
        async (endpoint) => {
          await svc.fetchQuotaSummary(SECRET, undefined, { accountKey: acc.id, endpoints: [endpoint] })
          const joined = svc.lastQuotaEndpointErrors.join('\n')
          assert.ok(joined.includes('VALIDATION_REQUIRED'))
          assert.ok(!joined.includes(SECRET), 'endpointErrors must not carry secrets')
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})