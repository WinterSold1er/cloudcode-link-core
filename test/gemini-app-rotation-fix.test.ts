// Regression tests: streamProcessQuery account rotation.
//  - A pre-content failure on any account (ToS gRPC 9, generic connection error, unknown code)
//    must quarantine that account and rotate to the next usable one — never stall on it.
//  - Already-tried accounts must never be re-selected (no premature break).
//  - Unusable-credential accounts are skipped without touching the transport.
//  - When every account fails, an explicit finish error carrying the last failure is emitted.
//  - After content was emitted, errors are surfaced as-is (no silent retry on another account).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GeminiAppPoolManager } from '../src/gemini-app/pool.ts'
import { GeminiAppClient, GeminiAppError } from '../src/gemini-app/client.ts'
import { ProtobufWriter } from '../src/gemini-app/proto.ts'
import type { StreamChunk } from '../src/types/protocol.ts'

type FinishChunk = {
  type: 'finish'
  reason?: { kind?: string; failure?: { code?: string; message?: string } }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Build a Robin response frame carrying fullText via ext 1003 (field 7 of the candidate).
 * Note: field 2 of ext1003 is decoded as a FINISHED streaming-state marker, so it is
 * deliberately omitted — the stream stays open until the generator ends or throws.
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

async function withClient<T>(
  accounts: Array<{
    email: string
    accessToken: string
    masterToken?: string
    expiresAt?: number
  }>,
  transport: (token: string, callIndex: number) => Promise<{ frames: AsyncIterable<Uint8Array> }>,
  fn: (client: GeminiAppClient, pool: GeminiAppPoolManager) => Promise<T>,
): Promise<T> {
  const dir = makeTempDir('gemini-app-rotation-fix-')
  try {
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'))
    const now = Date.now()
    for (const acc of accounts) {
      pool.addAccount({
        email: acc.email,
        accessToken: acc.accessToken,
        ...(acc.masterToken ? { masterToken: acc.masterToken } : {}),
        expiresAt: acc.expiresAt ?? now + 3600_000,
      })
    }
    let callIndex = 0
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      async (_endpoint, headers) => {
        const token = (headers.authorization ?? '').replace(/^Bearer /, '')
        return transport(token, callIndex++)
      },
      pool,
    )
    return await fn(client, pool)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const tosError = () =>
  new GeminiAppError(
    'gRPC error (status 9): BardStatusException: Before proceeding, please accept our terms of service.',
    'GRPC_ERROR',
    undefined,
    9,
  )

test('ToS-gated account rotates to the next ready account and is quarantined', async () => {
  await withClient(
    [
      { email: 'tos-blocked@example.com', accessToken: 'ya29.m.TOS' },
      { email: 'healthy@example.com', accessToken: 'ya29.m.OK' },
    ],
    async (token) => {
      if (token === 'ya29.m.TOS') throw tosError()
      return successTransport('PONG from healthy')()
    },
    async (client, pool) => {
      const chunks = await collect(client)
      assert.equal(textOf(chunks), 'PONG from healthy')
      assert.equal(lastFinish(chunks)?.kind, 'stop')

      const summary = pool.getSummary()
      const blocked = summary.accounts.find((a) => a.email === 'tos-blocked@example.com')
      assert.equal(blocked?.status, 'auth_required', 'ToS wall must quarantine the account')
      assert.match(blocked?.lastError ?? '', /terms of service/i)
      assert.equal(
        summary.accounts.find((a) => a.email === 'healthy@example.com')?.status,
        'ready',
      )

      // Second request goes straight to the healthy account; the blocked one is not retried.
      const seenTokens: string[] = []
      const client2 = new GeminiAppClient(
        { endpoint: 'robinfrontend-pa.googleapis.com' },
        async (_endpoint, headers) => {
          seenTokens.push((headers.authorization ?? '').replace(/^Bearer /, ''))
          return successTransport('again')()
        },
        pool,
      )
      const chunks2 = await collect(client2, 'again')
      assert.equal(textOf(chunks2), 'again')
      assert.deepEqual(seenTokens, ['ya29.m.OK'])
    },
  )
})

test('failed_PRECONDITION ToS variant (explicit code) also quarantines and rotates', async () => {
  await withClient(
    [
      { email: 'a@example.com', accessToken: 'ya29.m.A' },
      { email: 'b@example.com', accessToken: 'ya29.m.B' },
    ],
    async (token) => {
      if (token === 'ya29.m.A') {
        throw new GeminiAppError(
          'gRPC error (status 9): please accept our terms of service',
          'FAILED_PRECONDITION',
          undefined,
          9,
        )
      }
      return successTransport('ok-b')()
    },
    async (client, pool) => {
      const chunks = await collect(client)
      assert.equal(textOf(chunks), 'ok-b')
      assert.equal(
        pool.getSummary().accounts.find((a) => a.email === 'a@example.com')?.status,
        'auth_required',
      )
    },
  )
})

test('generic pre-content failures rotate through every account without early break', async () => {
  await withClient(
    [
      { email: 'one@example.com', accessToken: 'ya29.m.ONE' },
      { email: 'two@example.com', accessToken: 'ya29.m.TWO' },
      { email: 'three@example.com', accessToken: 'ya29.m.THREE' },
    ],
    async (token) => {
      if (token !== 'ya29.m.THREE') {
        throw new GeminiAppError(`connection reset by peer (${token})`, 'CONNECTION_ERROR')
      }
      return successTransport('from three')()
    },
    async (client, pool) => {
      const chunks = await collect(client)
      assert.equal(textOf(chunks), 'from three', 'third account must get its turn')

      const summary = pool.getSummary()
      assert.equal(summary.accounts.find((a) => a.email === 'one@example.com')?.status, 'cooldown')
      assert.equal(summary.accounts.find((a) => a.email === 'two@example.com')?.status, 'cooldown')
      assert.equal(summary.accounts.find((a) => a.email === 'three@example.com')?.status, 'ready')
    },
  )
})

test('unusable-credential accounts are skipped without hitting the transport', async () => {
  const now = Date.now()
  await withClient(
    [
      { email: 'mock@example.com', accessToken: 'ya29.m.PLACEHOLDER', expiresAt: now - 86_400_000 },
    ],
    async () => {
      throw new Error('transport must not be called for an unusable account')
    },
    async (client, pool) => {
      const chunks = await collect(client)
      const reason = lastFinish(chunks)
      assert.equal(reason?.kind, 'error')
      assert.equal(reason?.failure?.code, 'POOL_UNAVAILABLE')
      assert.equal(pool.getSummary().ready, 0)
      assert.equal(pool.getSummary().total, 1)
    },
  )
})

test('all accounts failing pre-content yields explicit lastFailure, never a silent success', async () => {
  await withClient(
    [
      { email: 'x@example.com', accessToken: 'ya29.m.X' },
      { email: 'y@example.com', accessToken: 'ya29.m.Y' },
    ],
    async (token) => {
      throw new GeminiAppError(`upstream exploded (${token})`, 'STREAM_EXCEPTION')
    },
    async (client) => {
      const chunks = await collect(client)
      assert.equal(textOf(chunks), '', 'no content may be claimed on total failure')
      const reason = lastFinish(chunks)
      assert.equal(reason?.kind, 'error')
      // lastFailure must reflect the real last upstream failure, not a placeholder success
      assert.match(reason?.failure?.message ?? '', /upstream exploded \(ya29\.m\.Y\)/)
      assert.equal(reason?.failure?.code, 'STREAM_EXCEPTION')
    },
  )
})

test('UNAUTHENTICATED mid-stream triggers one silent refresh then success on the same account', async () => {
  const dir = makeTempDir('gemini-app-rotation-refresh-')
  try {
    const pool = new GeminiAppPoolManager(join(dir, 'pool.json'), async (_url, init) => {
      const bodyStr = String(init?.body ?? '')
      assert.ok(bodyStr.includes('Token=M1'), 'refresh must use the stored masterToken')
      return new Response('Auth=ya29.m.REFRESHED\nExpiry=1900000000\n', { status: 200 })
    })
    pool.addAccount({
      email: 'stale@example.com',
      accessToken: 'ya29.m.STALE',
      masterToken: 'M1',
      // Far enough in the future that ensureValidToken will NOT refresh up front; the server
      // rejects the token instead, exercising the in-stream auth retry path.
      expiresAt: Date.now() + 600_000,
    })

    const seenTokens: string[] = []
    const client = new GeminiAppClient(
      { endpoint: 'robinfrontend-pa.googleapis.com' },
      async (_endpoint, headers) => {
        const token = (headers.authorization ?? '').replace(/^Bearer /, '')
        seenTokens.push(token)
        if (token === 'ya29.m.STALE') {
          throw new GeminiAppError('invalid authentication credentials', 'UNAUTHENTICATED', 401, 16)
        }
        return successTransport('refreshed ok')()
      },
      pool,
    )

    const chunks = await collect(client)
    assert.equal(textOf(chunks), 'refreshed ok')
    assert.deepEqual(seenTokens, ['ya29.m.STALE', 'ya29.m.REFRESHED'])
    assert.equal(pool.getSummary().ready, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('error after content was emitted is surfaced as-is without rotating accounts', async () => {
  await withClient(
    [
      { email: 'partial@example.com', accessToken: 'ya29.m.PARTIAL' },
      { email: 'healthy@example.com', accessToken: 'ya29.m.OK' },
    ],
    async (token) => {
      if (token !== 'ya29.m.PARTIAL') {
        throw new Error('must not be reached: rotation after content is forbidden')
      }
      return {
        frames: (async function* () {
          yield buildTextFrame('partial answer…')
          throw new GeminiAppError('gRPC error (status 2): UNKNOWN mid-stream', 'GRPC_ERROR', undefined, 2)
        })(),
        getTrailers: () => ({}),
      }
    },
    async (client, pool) => {
      const chunks = await collect(client)
      assert.equal(textOf(chunks), 'partial answer…')
      const reason = lastFinish(chunks)
      assert.equal(reason?.kind, 'error', 'caller must see the mid-stream error finish')
      // Account state untouched by rotation logic: no cooldown/auth mark for a content-level error
      const acc = pool.getSummary().accounts.find((a) => a.email === 'partial@example.com')
      assert.equal(acc?.status, 'ready')
    },
  )
})
test('D4: an exception escaping the mapper after content yields a synthesized error finish, never a silent truncation', async () => {
  await withClient(
    [{ email: 'escaping@example.com', accessToken: 'ya29.m.ESC' }],
    async () => {
      throw new Error('must not be reached: the streaming pipeline is replaced in this test')
    },
    async (client, pool) => {
      // Replace the streaming pipeline at the instance seam with one that emits a single
      // content chunk and then throws a foreign exception — the exact state the client's
      // catch handles with terminalChunk === null (no mapped finish chunk exists to
      // surface). Before the D4 fix this returned without any finish: a silent truncation.
      const broken = client as unknown as {
        executeWithToken: (...args: unknown[]) => AsyncGenerator<StreamChunk, void, unknown>
      }
      broken.executeWithToken = async function* (
        ..._args: unknown[]
      ): AsyncGenerator<StreamChunk, void, unknown> {
        yield { type: 'text-delta', text: 'partial answer', index: 0 }
        throw new Error('transport exploded after content')
      }

      const chunks = await collect(client)
      assert.equal(textOf(chunks), 'partial answer')
      const reason = lastFinish(chunks)
      assert.equal(reason?.kind, 'error', 'caller must receive an error finish, not a silent end')
      assert.equal(reason?.failure?.code, 'STREAM_EXCEPTION')
      assert.match(reason?.failure?.message ?? '', /transport exploded after content/)
      // Content was already emitted: no retry, no rotation, no account mutation.
      const summary = pool.getSummary()
      assert.equal(summary.accounts[0]?.status, 'ready')
      assert.equal(summary.accounts[0]?.lastError, undefined)
    },
  )
})

test('D4: consumer-injected exception after content also produces the error finish (real pipeline)', async () => {
  await withClient(
    [{ email: 'consumer@example.com', accessToken: 'ya29.m.CONSUMER' }],
    async () => successTransport('streaming answer')(),
    async (client) => {
      const iterator = client.streamProcessQuery({ sessionInput: { textPrompt: 'hi' } })
      // Drive the real pipeline until a content delta reached the caller.
      let sawContent = false
      let result = await iterator.next()
      while (!result.done && !sawContent) {
        if ((result.value as StreamChunk).type === 'text-delta') sawContent = true
        else result = await iterator.next()
      }
      assert.ok(sawContent, 'fixture: content must be emitted before the injection')
      // Inject an exception into the suspended generator: it lands in streamProcessQuery's
      // catch with terminalChunk still null, exercising the synthesized-finish branch.
      const thrown = await iterator.throw(new Error('injected downstream'))
      assert.equal(thrown.done, false, 'the generator must surface the error finish, not end silently')
      const reason = (thrown.value as FinishChunk).reason
      assert.equal(reason?.kind, 'error')
      assert.equal(reason?.failure?.code, 'STREAM_EXCEPTION')
      assert.match(reason?.failure?.message ?? '', /injected downstream/)
    },
  )
})
