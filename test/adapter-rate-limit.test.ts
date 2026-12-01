import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { AgyAdapter, parse429Body } from '../src/adapter.ts'
import { ModelCatalog } from '../src/models.ts'
import { defaultConfig } from '../src/types/config-types.ts'
import type { ManagedAccount, ModelFamily, FamilyStatus } from '../src/types/pool-types.ts'
import type { AccountPoolManager } from '../src/pool.ts'
import type { StreamChunk } from '../src/types/protocol.ts'

function makeAccount(id = 'acc-1'): ManagedAccount {
  return {
    id,
    email: `${id}@example.com`,
    alias: id,
    enabled: true,
    lastUsedAt: 0,
    cooldowns: {},
  } as ManagedAccount
}

function makeMockPool(opts: {
  account?: ManagedAccount | null
  familyStatus?: FamilyStatus
}) {
  const recordFailureCalls: Array<{
    id: string
    family: ModelFamily
    reason: string
    retryAfterMs?: number | string
    opts?: { modelId?: string; quotaExhausted?: boolean; resetTime?: string; failureKind?: 'rate_limit' }
  }> = []
  const markAuthRequiredCalls: Array<{ id: string; reason: string }> = []
  const recordSuccessCalls: Array<{ id: string; family: ModelFamily }> = []

  const account = opts.account === undefined ? makeAccount() : opts.account

  const pool = {
    getAccounts: () => (account ? [account] : []),
    getPinnedAccount: () => null,
    getAccount: (id: string) => (account && account.id === id ? account : undefined),
    isAccountHealthy: () => Boolean(account),
    selectAccount: () => account,
    acquireAccount: () => () => {},
    getMemoryToken: () => 'tok-test',
    refreshAccountToken: async () => 'tok-test',
    getValidAccessToken: async () => (account ? 'tok-test' : null),
    getFamilyStatus: (): FamilyStatus =>
      opts.familyStatus ?? {
        hasAccount: Boolean(account),
        suppressed: false,
        resetInMs: null,
      },
    recordFailure: (
      id: string,
      family: ModelFamily,
      reason: string,
      retryAfterMs?: number | string,
      extra?: { modelId?: string; quotaExhausted?: boolean; resetTime?: string; failureKind?: 'rate_limit' },
    ) => {
      recordFailureCalls.push({ id, family, reason, retryAfterMs, opts: extra })
    },
    markAuthRequired: (id: string, reason: string) => {
      markAuthRequiredCalls.push({ id, reason })
    },
    recordSuccess: (id: string, family: ModelFamily) => {
      recordSuccessCalls.push({ id, family })
    },
  } as unknown as AccountPoolManager

  return { pool, recordFailureCalls, markAuthRequiredCalls, recordSuccessCalls }
}

async function withMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (endpoint: string) => Promise<void>,
) {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('parse429Body parses QUOTA_EXHAUSTED, quotaResetTimeStamp, and retryDelay', () => {
  const futureIso = new Date(Date.now() + 120_000).toISOString()
  const body = JSON.stringify({
    error: {
      code: 429,
      message: 'Quota exhausted for model',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'QUOTA_EXHAUSTED',
          metadata: {
            quotaResetTimeStamp: futureIso,
          },
        },
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '42.5s',
        },
      ],
    },
  })

  const parsed = parse429Body(body)
  assert.equal(parsed.quotaExhausted, true)
  assert.equal(parsed.resetTime, futureIso)
  assert.equal(parsed.retryAfterMs, 42_500)
})

test('parse429Body parses RATE_LIMIT_EXCEEDED with retryDelay and keeps quotaExhausted=false', () => {
  const body = JSON.stringify({
    error: {
      code: 429,
      message: 'Rate limit exceeded',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          reason: 'RATE_LIMIT_EXCEEDED',
        },
        {
          retryDelay: '500ms',
        },
      ],
    },
  })

  const parsed = parse429Body(body)
  assert.equal(parsed.quotaExhausted, false)
  assert.equal(parsed.retryAfterMs, 500)
  assert.equal(parsed.resetTime, undefined)
})

test('parse429Body falls back to retry-after header and resetTime', () => {
  const futureIso = new Date(Date.now() + 60_000).toISOString()
  const body = JSON.stringify({
    error: {
      status: 'RESOURCE_EXHAUSTED',
      resetTime: futureIso,
    },
  })

  const fromResetTime = parse429Body(body)
  assert.equal(fromResetTime.quotaExhausted, true)
  assert.equal(fromResetTime.resetTime, futureIso)
  assert.ok(fromResetTime.retryAfterMs && fromResetTime.retryAfterMs > 50_000)

  const fromHeader = parse429Body('Too Many Requests', '15')
  assert.equal(fromHeader.quotaExhausted, false)
  assert.equal(fromHeader.retryAfterMs, 15_000)
})

test('AgyAdapter.stream passes parsed 429 metadata to pool.recordFailure', async () => {
  const futureIso = new Date(Date.now() + 90_000).toISOString()
  const { pool, recordFailureCalls } = makeMockPool({})

  await withMockServer(
    (req, res) => {
      if (req.url?.includes('loadCodeAssist')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ cloudaicompanionProject: 'proj-test' }))
        return
      }
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '10' })
      res.end(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            details: [
              {
                reason: 'QUOTA_EXHAUSTED',
                metadata: { quotaResetTimeStamp: futureIso },
              },
              {
                retryDelay: '30s',
              },
            ],
          },
        }),
      )
    },
    async (endpoint) => {
      const catalog = new ModelCatalog(
        undefined,
        [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }],
        60_000,
      )
      const adapter = new AgyAdapter({
        getConfig: () => defaultConfig(),
        catalog,
        pool,
        endpointCandidates: [endpoint],
      })

      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'antigravity',
        model: 'gemini-3.7-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
      })) {
        chunks.push(chunk)
      }

      assert.equal(recordFailureCalls.length, 1)
      const call = recordFailureCalls[0]!
      assert.equal(call.id, 'acc-1')
      assert.equal(call.reason, 'rate_limited')
      assert.equal(call.retryAfterMs, 30_000)
      assert.equal(call.opts?.quotaExhausted, true)
      assert.equal(call.opts?.resetTime, futureIso)
      assert.ok(call.opts?.modelId)
      assert.equal(call.opts?.failureKind, 'rate_limit', '429 is classified so the short probe window applies')
      assert.equal(chunks.at(-1)?.type, 'finish')
    },
  )
})

test('AgyAdapter.stream records pool failure on SSE finish error for rate-limit and auth errors', async () => {
  // 1. Rate-limit error inside SSE stream
  {
    const { pool, recordFailureCalls, recordSuccessCalls } = makeMockPool({})
    await withMockServer(
      (req, res) => {
        if (req.url?.includes('loadCodeAssist')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ cloudaicompanionProject: 'proj-test' }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({
            error: { code: 429, message: 'RESOURCE_EXHAUSTED: Quota exhausted, resets in 45s' },
          })}\n\n`,
        )
      },
      async (endpoint) => {
        const catalog = new ModelCatalog(
          undefined,
          [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }],
          60_000,
        )
        const adapter = new AgyAdapter({
          getConfig: () => defaultConfig(),
          catalog,
          pool,
          endpointCandidates: [endpoint],
        })

        for await (const _ of adapter.stream({
          provider: 'antigravity',
          model: 'gemini-3.7-flash',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
        })) {
          // consume
        }

        assert.equal(recordSuccessCalls.length, 0)
        assert.equal(recordFailureCalls.length, 1)
        assert.equal(recordFailureCalls[0]!.reason, 'rate_limited')
        assert.equal(recordFailureCalls[0]!.retryAfterMs, 45_000)
        assert.equal(recordFailureCalls[0]!.opts?.quotaExhausted, true)
        assert.equal(recordFailureCalls[0]!.opts?.failureKind, 'rate_limit')
      },
    )
  }

  // 2. Auth error inside SSE stream
  {
    const { pool, markAuthRequiredCalls, recordSuccessCalls } = makeMockPool({})
    await withMockServer(
      (req, res) => {
        if (req.url?.includes('loadCodeAssist')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ cloudaicompanionProject: 'proj-test' }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({
            error: { code: 401, message: 'Unauthorized: invalid credential' },
          })}\n\n`,
        )
      },
      async (endpoint) => {
        const catalog = new ModelCatalog(
          undefined,
          [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }],
          60_000,
        )
        const adapter = new AgyAdapter({
          getConfig: () => defaultConfig(),
          catalog,
          pool,
          endpointCandidates: [endpoint],
        })

        for await (const _ of adapter.stream({
          provider: 'antigravity',
          model: 'gemini-3.7-flash',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
        })) {
          // consume
        }

        assert.equal(recordSuccessCalls.length, 0)
        assert.equal(markAuthRequiredCalls.length, 1)
        assert.match(markAuthRequiredCalls[0]!.reason, /invalid credential/i)
      },
    )
  }
})

test('AgyAdapter.stream distinguishes rate_limited vs quota_exhausted in suppressed-pool error message', async () => {
  const catalog = new ModelCatalog(
    undefined,
    [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }],
    60_000,
  )

  // rate_limited
  {
    const { pool } = makeMockPool({
      account: null,
      familyStatus: {
        hasAccount: true,
        suppressed: true,
        reason: 'rate_limited',
        resetInMs: 30_000,
      },
    })
    const adapter = new AgyAdapter({
      getConfig: () => defaultConfig(),
      catalog,
      pool,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.7-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
    })) {
      chunks.push(chunk)
    }
    const finish = chunks.at(-1) as { type: string; reason?: { failure?: { message?: string } } }
    assert.equal(finish.type, 'finish')
    assert.match(finish.reason?.failure?.message ?? '', /rate limited/i)
    assert.doesNotMatch(finish.reason?.failure?.message ?? '', /quota exhausted/i)
  }

  // quota_exhausted
  {
    const { pool } = makeMockPool({
      account: null,
      familyStatus: {
        hasAccount: true,
        suppressed: true,
        reason: 'quota_exhausted',
        resetInMs: 60_000,
      },
    })
    const adapter = new AgyAdapter({
      getConfig: () => defaultConfig(),
      catalog,
      pool,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.7-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
    })) {
      chunks.push(chunk)
    }
    const finish = chunks.at(-1) as { type: string; reason?: { failure?: { message?: string } } }
    assert.equal(finish.type, 'finish')
    assert.match(finish.reason?.failure?.message ?? '', /quota exhausted/i)
  }
})
