// Regression tests: on-demand credential refresh recovery in streamProcessQuery when the pool
// cannot serve a request because of credential problems before the transport.
//  - The refresh hook fires at most once per stream request (single-flight, no infinite retry).
//  - A successful refresh re-runs the rotation once and the same request recovers.
//  - Hook false / throwing / no-usable-account outcomes all end in POOL_UNAVAILABLE, never
//    in an unhandled rejection or an extra hook invocation.
//  - A cooldown-only pool (credentials still valid) must NOT trigger the hook.
//  - An auth_required account whose accessToken is expired counts as credential-unusable
//    even when a masterToken is present (selectAccount skips it, zero attempts).
//  - An ensureValidToken failure before the transport (masterToken exchange rejected) also
//    triggers the one-shot refresh; with a false hook the real AUTH_REQUIRED failure is
//    surfaced instead of a generic POOL_UNAVAILABLE.
//  - Concurrent requests share one in-flight refresh.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GeminiAppPoolManager } from '../src/gemini-app/pool.ts'
import { GeminiAppClient } from '../src/gemini-app/client.ts'
import { ProtobufWriter } from '../src/gemini-app/proto.ts'
import type { StreamChunk } from '../src/types/protocol.ts'

type FinishChunk = {
  type: 'finish'
  reason?: { kind?: string; failure?: { code?: string; message?: string } }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

// The pool must never hit the network in these tests (no masterToken accounts exist, so
// forceRefreshAccount is unreachable); a throwing stub makes any accidental use loud.
const unusedFetch: typeof fetch = async () => {
  throw new Error('unexpected network access in pool refresh tests')
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Build a Robin response frame carrying fullText via ext 1003 (field 7 of the candidate).
 * Same construction as gemini-app-rotation-fix.test.ts.
 */
function buildTextFrame(text: string): Uint8Array {
  const cand = new ProtobufWriter()
  cand.writeString(7, text)
  const bardResp = new ProtobufWriter()
  bardResp.writeMessage(1, cand.toUint8Array())
  const ext1003 = new ProtobufWriter()
  ext1003.writeMessage(1, bardResp.toUint8Array())
  const root = new ProtobufWriter()
  root.writeMessage(1003, ext1003.toUint8Array())
  return root.toUint8Array()
}

function successTransport(text: string) {
  return async () => ({
    frames: (async function* () {
      yield buildTextFrame(text)
    })(),
    getTrailers: () => ({ 'grpc-status': '0' }),
  })
}

async function collect(client: GeminiAppClient, prompt = 'hi'): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of client.streamProcessQuery({ sessionInput: { textPrompt: prompt } })) {
    chunks.push(chunk)
  }
  return chunks
}

function lastFinish(chunks: StreamChunk[]): FinishChunk['reason'] {
  for (let i = chunks.length - 1; i >= 0; i--) {
    const c = chunks[i] as FinishChunk
    if (c.type === 'finish') return c.reason
  }
  return undefined
}

function textOf(chunks: StreamChunk[]): string {
  return chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => String((c as { text?: string }).text))
    .join('')
}

/** fetch stub that makes the GMS masterToken exchange fail as an AUTH error: postGmsAuth
 * parses the body, sees Error=BadAuthentication and throws GeminiAppError('AUTH_REQUIRED'). */
const authFailingFetch: typeof fetch = async () =>
  new Response('Error=BadAuthentication\nErrorDetail=token revoked\n', { status: 400 })

/** Transport that records every call and fails loudly if it is ever reached. */
function forbiddenTransport(seen: { calls: number; tokens: string[] }) {
  return async (_endpoint: string, headers: Record<string, string>) => {
    seen.calls++
    seen.tokens.push((headers.authorization ?? '').replace(/^Bearer /, ''))
    throw new Error('transport must not be called when no account is usable')
  }
}

/** Transport that records tokens and always answers with the given text. */
function recordingTransport(seen: { calls: number; tokens: string[] }, text: string) {
  return async (_endpoint: string, headers: Record<string, string>) => {
    seen.calls++
    seen.tokens.push((headers.authorization ?? '').replace(/^Bearer /, ''))
    return successTransport(text)()
  }
}

const EXPIRED_AT = () => Date.now() - 86_400_000
const FRESH_EXPIRY = () => Date.now() + 3600_000

test('expired sole account recovers within the same request when the hook installs a fresh token', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let pool: GeminiAppPoolManager
    let hookCalls = 0
    pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        // Simulates the external refresher writing the fresh credential through the same manager.
        pool.addAccount({
          email: 'solo@example.com',
          accessToken: 'ya29.m.FRESH',
          expiresAt: FRESH_EXPIRY(),
        })
        return true
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      recordingTransport(seen, 'recovered'),
      pool,
    )

    const chunks = await collect(client)
    assert.equal(textOf(chunks), 'recovered')
    assert.equal(lastFinish(chunks)?.kind, 'stop')
    assert.equal(hookCalls, 1, 'the refresh hook must fire exactly once')
    assert.deepEqual(
      seen.tokens,
      ['ya29.m.FRESH'],
      'the transport must only ever see the refreshed token',
    )
    assert.equal(pool.getSummary().ready, 1)
    assert.equal(pool.getSummary().total, 1, 'the hook must replace, not duplicate, the account')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hook returning false keeps the POOL_UNAVAILABLE finish and fires exactly once', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let hookCalls = 0
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        return false
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      forbiddenTransport(seen),
      pool,
    )

    const chunks = await collect(client)
    const reason = lastFinish(chunks)
    assert.equal(reason?.kind, 'error')
    assert.equal(reason?.failure?.code, 'POOL_UNAVAILABLE')
    assert.equal(hookCalls, 1, 'a false hook must not be retried within the same request')
    assert.equal(seen.calls, 0, 'the transport must never be reached')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a throwing hook is contained: POOL_UNAVAILABLE, one call, no unhandled rejection', async () => {
  const rejections: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    rejections.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let hookCalls = 0
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        throw new Error('refresh helper exploded')
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      forbiddenTransport(seen),
      pool,
    )

    const chunks = await collect(client)
    // Give any stray rejection a full macrotask turn to surface as unhandled.
    await sleep(10)
    assert.deepEqual(rejections, [], 'a throwing hook must never leak an unhandled rejection')
    const reason = lastFinish(chunks)
    assert.equal(reason?.kind, 'error')
    assert.equal(reason?.failure?.code, 'POOL_UNAVAILABLE')
    assert.equal(hookCalls, 1)
    assert.equal(seen.calls, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent requests share one in-flight refresh and both recover', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let pool: GeminiAppPoolManager
    let hookCalls = 0
    pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        // Slow hook: the second request must attach to this in-flight run, not start another.
        await sleep(50)
        pool.addAccount({
          email: 'solo@example.com',
          accessToken: 'ya29.m.FRESH',
          expiresAt: FRESH_EXPIRY(),
        })
        return true
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      recordingTransport(seen, 'single-flight ok'),
      pool,
    )

    const [chunksA, chunksB] = await Promise.all([
      collect(client, 'req-a'),
      collect(client, 'req-b'),
    ])
    assert.equal(textOf(chunksA), 'single-flight ok')
    assert.equal(textOf(chunksB), 'single-flight ok')
    assert.equal(lastFinish(chunksA)?.kind, 'stop')
    assert.equal(lastFinish(chunksB)?.kind, 'stop')
    assert.equal(hookCalls, 1, 'both requests must share the single in-flight refresh')
    assert.deepEqual(seen.tokens, ['ya29.m.FRESH', 'ya29.m.FRESH'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a cooldown-only pool with valid credentials never triggers the hook', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let hookCalls = 0
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        return true
      },
    })
    pool.addAccount({
      email: 'cooling@example.com',
      accessToken: 'ya29.m.COOL',
      expiresAt: FRESH_EXPIRY(),
    })
    // Credentials are perfectly usable; only the transient cooldown blocks scheduling.
    pool.markCooldown('cooling@example.com', 'transient upstream 429')

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      forbiddenTransport(seen),
      pool,
    )

    const chunks = await collect(client)
    const reason = lastFinish(chunks)
    assert.equal(reason?.kind, 'error')
    assert.equal(reason?.failure?.code, 'POOL_UNAVAILABLE')
    assert.equal(hookCalls, 0, 'cooldown accounts recover on their own; no refresh allowed')
    assert.equal(seen.calls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hook returning true without any usable account still ends in POOL_UNAVAILABLE after one attempt', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let pool: GeminiAppPoolManager
    let hookCalls = 0
    pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        // The "refresh" writes another expired, masterToken-less account: nothing became usable.
        pool.addAccount({
          email: 'solo@example.com',
          accessToken: 'ya29.m.EXPIRED',
          expiresAt: EXPIRED_AT(),
        })
        return true
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      forbiddenTransport(seen),
      pool,
    )

    const chunks = await collect(client)
    const reason = lastFinish(chunks)
    assert.equal(reason?.kind, 'error')
    assert.equal(reason?.failure?.code, 'POOL_UNAVAILABLE')
    assert.equal(hookCalls, 1, 'no usable account after refresh: exactly one attempt, no retry loop')
    assert.equal(seen.calls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureValidToken failure before the transport triggers one refresh and recovers', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let pool: GeminiAppPoolManager
    let hookCalls = 0
    pool = new GeminiAppPoolManager(join(dir, 'pool.json'), authFailingFetch, {
      refreshCredentials: async () => {
        hookCalls++
        // The external refresher installs a fresh token (no masterToken) for the same account.
        pool.addAccount({
          email: 'solo@example.com',
          accessToken: 'ya29.m.REFRESHED',
          expiresAt: FRESH_EXPIRY(),
        })
        return true
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      masterToken: 'M1',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      recordingTransport(seen, 'ensure-fail recovered'),
      pool,
    )

    const chunks = await collect(client)
    assert.equal(textOf(chunks), 'ensure-fail recovered')
    assert.equal(lastFinish(chunks)?.kind, 'stop')
    assert.equal(
      hookCalls,
      1,
      'a pre-transport ensureValidToken failure must trigger exactly one refresh',
    )
    assert.equal(seen.calls, 1, 'the transport must be reached exactly once, in pass two')
    assert.deepEqual(seen.tokens, ['ya29.m.REFRESHED'], 'pass two must use the refreshed token')
    assert.equal(pool.getSummary().total, 1)
    assert.equal(pool.getSummary().ready, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auth_required account with an expired token triggers one refresh even with a masterToken', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let pool: GeminiAppPoolManager
    let hookCalls = 0
    pool = new GeminiAppPoolManager(join(dir, 'pool.json'), unusedFetch, {
      refreshCredentials: async () => {
        hookCalls++
        pool.addAccount({
          email: 'solo@example.com',
          accessToken: 'ya29.m.FRESH',
          expiresAt: FRESH_EXPIRY(),
        })
        return true
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      masterToken: 'M1',
      expiresAt: EXPIRED_AT(),
    })
    // Quarantine the account: selectAccount must skip it, so the pass selects zero accounts
    // (attempts stays 0) and only the expired accessToken marks the pool credential-unusable.
    pool.markAuthRequired('solo@example.com', 'session invalidated')

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      recordingTransport(seen, 'auth-required recovered'),
      pool,
    )

    const chunks = await collect(client)
    assert.equal(textOf(chunks), 'auth-required recovered')
    assert.equal(lastFinish(chunks)?.kind, 'stop')
    assert.equal(
      hookCalls,
      1,
      'an auth_required expired-token account must trigger exactly one refresh',
    )
    assert.equal(seen.calls, 1)
    assert.deepEqual(seen.tokens, ['ya29.m.FRESH'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensure failure with a false hook surfaces the real AUTH_REQUIRED failure, not POOL_UNAVAILABLE', async () => {
  const dir = makeTempDir('gemini-app-pool-refresh-recovery-')
  try {
    let hookCalls = 0
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'), authFailingFetch, {
      refreshCredentials: async () => {
        hookCalls++
        return false
      },
    })
    pool.addAccount({
      email: 'solo@example.com',
      accessToken: 'ya29.m.EXPIRED',
      masterToken: 'M1',
      expiresAt: EXPIRED_AT(),
    })

    const seen = { calls: 0, tokens: [] as string[] }
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      forbiddenTransport(seen),
      pool,
    )

    const chunks = await collect(client)
    const reason = lastFinish(chunks)
    assert.equal(reason?.kind, 'error')
    assert.equal(
      reason?.failure?.code,
      'AUTH_REQUIRED',
      'the real ensureValidToken failure must win over a generic POOL_UNAVAILABLE',
    )
    assert.match(reason?.failure?.message ?? '', /BadAuthentication/)
    assert.equal(hookCalls, 1, 'the false hook is still fired exactly once')
    assert.equal(seen.calls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
