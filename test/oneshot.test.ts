import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inlineFiles, runAgyOnce } from '../src/oneshot.ts'
import { AccountPoolManager } from '../src/pool.ts'
import { defaultConfig } from '../src/types/config-types.ts'

async function withMockServer(
  handler: (url: string, body: string) => { status: number; headers?: Record<string, string>; body: string },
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
      const reply = handler(url, raw)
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

describe('Oneshot & File Inlining', () => {
  it('inlineFiles inlines text files and skips missing', async () => {
    const prompt = 'Review this code'
    const inlined = await inlineFiles(prompt, ['package.json'], process.cwd())
    assert.ok(inlined.includes('Review this code'))
    assert.ok(inlined.includes('--- file:'))
    assert.ok(inlined.includes('"cloudcode-link-core"') || inlined.includes('"dsh-cloudcode-link"'))
  })

  it('runAgyOnce fails cleanly without token', async () => {
    const res = await runAgyOnce(
      {
        cfg: () => defaultConfig(),
      },
      {
        prompt: 'Say hi',
      },
    )
    assert.equal(res.ok, false)
    assert.ok(res.error?.includes('No authenticated CloudCode Link account available.'))
  })

  it('runAgyOnce records 429 QUOTA_EXHAUSTED with retry-after, resetTime, and 5th opts arg', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-429-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-429-quota', Date.now() + 60_000)

      const calls: unknown[][] = []
      const origRecordFailure = pool.recordFailure.bind(pool)
      pool.recordFailure = ((...args: Parameters<typeof pool.recordFailure>) => {
        calls.push(args)
        return origRecordFailure(...args)
      }) as typeof pool.recordFailure

      const resetIso = new Date(Date.now() + 120_000).toISOString()
      await withMockServer(
        () => ({
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '45' },
          body: JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Quota exhausted',
              details: [
                {
                  reason: 'QUOTA_EXHAUSTED',
                  metadata: {
                    model: 'gemini-3.7-flash',
                    quotaResetTimeStamp: resetIso,
                  },
                },
              ],
            },
          }),
        }),
        async (endpoint) => {
          const res = await runAgyOnce(
            {
              cfg: () => defaultConfig(),
              pool,
              endpointCandidates: [endpoint],
            },
            {
              prompt: 'Hello',
              model: 'gemini-3.7-flash',
            },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error?.includes('HTTP 429'))
        },
      )

      assert.equal(calls.length, 1)
      assert.equal(calls[0]![0], acc.id)
      assert.equal(calls[0]![1], 'google')
      assert.equal(calls[0]![2], 'rate_limited')
      assert.equal(calls[0]![3], 45_000)
      assert.deepEqual(calls[0]![4], {
        modelId: 'gemini-3.7-flash',
        quotaExhausted: true,
        resetTime: resetIso,
        // New contract: a 429 is classified so the pool applies the rate-limit cooldown policy.
        failureKind: 'rate_limit',
      })

      const persisted = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
      const savedAcc = persisted.accounts.find((a: { id: string }) => a.id === acc.id)
      assert.ok(savedAcc.modelCooldowns?.['gemini-3.7-flash']?.cooldownUntil > Date.now())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runAgyOnce records 429 RATE_LIMIT_EXCEEDED with retryDelay and quotaExhausted=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-429-rl-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-429-rl', Date.now() + 60_000)

      const calls: unknown[][] = []
      const origRecordFailure = pool.recordFailure.bind(pool)
      pool.recordFailure = ((...args: Parameters<typeof pool.recordFailure>) => {
        calls.push(args)
        return origRecordFailure(...args)
      }) as typeof pool.recordFailure

      await withMockServer(
        () => ({
          status: 429,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              details: [
                { reason: 'RATE_LIMIT_EXCEEDED' },
                { retryDelay: '12.5s' },
              ],
            },
          }),
        }),
        async (endpoint) => {
          const res = await runAgyOnce(
            {
              cfg: () => defaultConfig(),
              pool,
              endpointCandidates: [endpoint],
            },
            {
              prompt: 'Hello',
              model: 'gemini-3.7-flash',
            },
          )
          assert.equal(res.ok, false)
        },
      )

      assert.equal(calls.length, 1)
      assert.equal(calls[0]![2], 'rate_limited')
      assert.equal(calls[0]![3], 12_500)
      assert.deepEqual(calls[0]![4], {
        modelId: 'gemini-3.7-flash-low',
        quotaExhausted: false,
        resetTime: undefined,
        // New contract: a 429 is classified so the pool applies the rate-limit cooldown policy.
        failureKind: 'rate_limit',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runAgyOnce quarantines model on HTTP 403 model-level error without marking authRequired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-403-model-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-403-model', Date.now() + 60_000)

      await withMockServer(
        () => ({
          status: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'Model gemini-3.7-flash is not enabled for this account',
            },
          }),
        }),
        async (endpoint) => {
          const res = await runAgyOnce(
            {
              cfg: () => defaultConfig(),
              pool,
              endpointCandidates: [endpoint],
            },
            {
              prompt: 'Hello',
              model: 'gemini-3.7-flash',
            },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error?.includes('HTTP 403'))
        },
      )

      assert.equal(pool.getAccount(acc.id)?.authRequired, undefined)
      const quarantine = pool.getModelQuarantine(acc.id, 'google', 'gemini-3.7-flash')
      assert.ok(quarantine !== null)
      assert.ok(quarantine.reason.includes('HTTP 403'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runAgyOnce marks authRequired on HTTP 403 auth-level error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-403-auth-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-403-auth', Date.now() + 60_000)

      await withMockServer(
        () => ({
          status: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            error: {
              code: 403,
              status: 'UNAUTHENTICATED',
              message: 'invalid_grant: token revoked',
            },
          }),
        }),
        async (endpoint) => {
          const res = await runAgyOnce(
            {
              cfg: () => defaultConfig(),
              pool,
              endpointCandidates: [endpoint],
            },
            {
              prompt: 'Hello',
              model: 'gemini-3.7-flash',
            },
          )
          assert.equal(res.ok, false)
        },
      )

      assert.equal(pool.getAccount(acc.id)?.authRequired, true)
      assert.equal(pool.getModelQuarantine(acc.id, 'google', 'gemini-3.7-flash'), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runAgyOnce records failure on SSE finish error chunk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-sse-err-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-sse-err', Date.now() + 60_000)

      const calls: unknown[][] = []
      const origRecordFailure = pool.recordFailure.bind(pool)
      pool.recordFailure = ((...args: Parameters<typeof pool.recordFailure>) => {
        calls.push(args)
        return origRecordFailure(...args)
      }) as typeof pool.recordFailure

      await withMockServer(
        () => ({
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: `data: ${JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED: quota exceeded' } })}\n\n`,
        }),
        async (endpoint) => {
          const res = await runAgyOnce(
            {
              cfg: () => defaultConfig(),
              pool,
              endpointCandidates: [endpoint],
            },
            {
              prompt: 'Hello',
              model: 'gemini-3.7-flash',
            },
          )
          assert.equal(res.ok, false)
          assert.ok(res.error?.includes('RESOURCE_EXHAUSTED'))
        },
      )

      assert.equal(calls.length, 1)
      assert.equal(calls[0]![2], 'rate_limited')
      assert.deepEqual(calls[0]![4], {
        modelId: 'gemini-3.7-flash-low',
        quotaExhausted: true,
        // New contract: a rate-limit stream error is classified like an HTTP 429.
        failureKind: 'rate_limit',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
