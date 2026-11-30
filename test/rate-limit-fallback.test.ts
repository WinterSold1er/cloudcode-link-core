import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  streamGenerateContent,
  type AntigravityGenerateRequest,
} from '../src/client.ts'

/**
 * Targeted coverage of the 429 retry contract in `streamGenerateContent`:
 *  - A 429 on a daily-class endpoint is terminal — it must not be amplified into
 *    extra upstream POSTs against the production quota wall.
 *  - A 429 on a non-daily endpoint may be followed by at most one retry — the first
 *    daily candidate — and only one, preserving the real self-heal path.
 *  - 5xx / network errors continue to the next candidate unchanged.
 */

const DAILY = 'https://daily-cloudcode-pa.googleapis.com'
const PROD = 'https://cloudcode-pa.googleapis.com'
const SANDBOX = 'https://daily-cloudcode-pa.sandbox.googleapis.com'

function sampleRequest(): AntigravityGenerateRequest {
  return {
    project: 'aicode-consumers',
    requestId: 'agent/c/1700000000000/t/1',
    request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    model: 'gemini-4-hydrogen-medium',
    userAgent: 'antigravity',
    requestType: 'agent',
  }
}

function rateLimited(): Response {
  return new Response(
    JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }),
    { status: 429, headers: { 'Content-Type': 'application/json' } },
  )
}

function okSse(): Response {
  return new Response('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function countingFetchStub(routes: Record<string, () => Response>, calls: string[]) {
  return async (url: string, _init?: any, _proxyUrl?: string): Promise<Response> => {
    calls.push(url)
    const endpoint = url.split('/v1internal:')[0] ?? url
    const handler = routes[endpoint]
    assert.ok(handler, `unexpected endpoint ${endpoint}`)
    return handler()
  }
}

describe('Rate limit fallback contract (429)', () => {
  it('a. daily-first 429 stops after a single upstream request', async () => {
    // Mirrors the daily-first ordering used for Gemini 4 models.
    const candidates = [DAILY, SANDBOX, PROD]
    const calls: string[] = []
    const fetchImpl = countingFetchStub(
      { [DAILY]: rateLimited, [SANDBOX]: rateLimited, [PROD]: rateLimited },
      calls,
    )

    const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, candidates, fetchImpl)

    assert.equal(result.response.status, 429)
    assert.equal(result.endpoint, DAILY)
    // The key invariant: exactly one upstream call, not three.
    assert.equal(calls.length, 1)
    assert.ok(calls[0]!.startsWith(DAILY), `expected first request on daily endpoint, got ${calls[0]}`)
  })

  it('b. prod-first 429 heals via one attempt at the first daily candidate', async () => {
    const candidates = [PROD, DAILY, SANDBOX]
    const calls: string[] = []
    const fetchImpl = countingFetchStub(
      { [PROD]: rateLimited, [DAILY]: okSse, [SANDBOX]: rateLimited },
      calls,
    )

    const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, candidates, fetchImpl)

    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, DAILY)
    assert.equal(calls.length, 2)
    assert.ok(calls[0]!.startsWith(PROD), `expected first request on prod, got ${calls[0]}`)
    assert.ok(calls[1]!.startsWith(DAILY), `expected second request on daily, got ${calls[1]}`)
  })

  it('b. prod-first 429 falls back to the first daily candidate once; if it 429s, the first 429 is returned', async () => {
    const candidates = [PROD, DAILY, SANDBOX]
    const calls: string[] = []
    const fetchImpl = countingFetchStub(
      { [PROD]: rateLimited, [DAILY]: rateLimited, [SANDBOX]: rateLimited },
      calls,
    )

    const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, candidates, fetchImpl)

    assert.equal(result.response.status, 429)
    assert.equal(result.endpoint, PROD, `expected the first 429 (prod) to be returned, got ${result.endpoint}`)
    assert.equal(calls.length, 2, `expected prod + one daily attempt, got ${calls.length}`)
    assert.ok(calls[0]!.startsWith(PROD))
    assert.ok(calls[1]!.startsWith(DAILY))
  })

  it('b. with no daily candidate in the list, a non-daily 429 returns immediately', async () => {
    const candidates = [PROD, SANDBOX]
    const calls: string[] = []
    const fetchImpl = countingFetchStub(
      { [PROD]: rateLimited, [SANDBOX]: rateLimited },
      calls,
    )

    const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, candidates, fetchImpl)

    assert.equal(result.response.status, 429)
    assert.equal(result.endpoint, PROD)
    assert.equal(calls.length, 1, `expected only one upstream request, got ${calls.length}`)
  })

  it('non-daily candidates are never re-tried after a 429; daily candidate after prod 429 is the only retry', async () => {
    // Interleaved order with one non-daily candidate before the first daily candidate:
    // the sandbox must not be tried — only the first daily candidate may be retried.
    const candidates = [SANDBOX, PROD, DAILY]
    const calls: string[] = []
    const fetchImpl = countingFetchStub(
      { [SANDBOX]: rateLimited, [PROD]: rateLimited, [DAILY]: okSse },
      calls,
    )

    const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, candidates, fetchImpl)

    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, DAILY)
    assert.deepEqual(calls.map((u) => u.split('/v1internal:')[0]), [SANDBOX, DAILY])
  })
})

describe('Rate limit fallback contract (5xx) — real local server', () => {
  it('c. 500 falls back to the next candidate and preserves 200', async () => {
    const seen: string[] = []
    const server0 = createServer((_req, res) => {
      seen.push('0')
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 500, status: 'INTERNAL' } }))
    })
    const server1 = createServer((_req, res) => {
      seen.push('1')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n')
      res.end()
    })
    await new Promise<void>((resolve) => server0.listen(0, '127.0.0.1', resolve))
    await new Promise<void>((resolve) => server1.listen(0, '127.0.0.1', resolve))
    try {
      const port0 = (server0.address() as AddressInfo).port
      const port1 = (server1.address() as AddressInfo).port
      const ep0 = `http://127.0.0.1:${port0}`
      const ep1 = `http://127.0.0.1:${port1}`

      const result = await streamGenerateContent('tok', sampleRequest(), undefined, undefined, [ep0, ep1])

      assert.equal(result.response.status, 200)
      assert.equal(result.endpoint, ep1)
      assert.deepEqual(seen, ['0', '1'])
    } finally {
      await Promise.all(
        [server0, server1].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
      )
    }
  })
})
