import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { constants as zlibConstants, createGzip, gzipSync } from 'node:zlib'
import { agyFetch } from '../src/net.ts'
import { exchangeCode, fetchUserEmail, refreshTokens } from '../src/oauth.ts'
import { QuotaService, agyUserAgent, type QuotaRequestContext } from '../src/quota.ts'
import { AccountPoolManager } from '../src/pool.ts'

function headerNames(rawHeaders: string[]): string[] {
  const names: string[] = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    names.push(rawHeaders[i]!.toLowerCase())
  }
  return names
}

function findHeaderValues(rawHeaders: string[], name: string): string[] {
  const target = name.toLowerCase()
  const values: string[] = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === target) {
      values.push(rawHeaders[i + 1]!)
    }
  }
  return values
}

function assertCleanWireHeaders(
  rawHeaders: string[],
  options: { expectUserAgent?: string | RegExp; forbidUserAgent?: boolean; label?: string } = {},
): void {
  const prefix = options.label ? `${options.label}: ` : ''
  const names = headerNames(rawHeaders)
  for (const forbidden of ['sec-fetch-mode', 'accept-language', 'accept']) {
    assert.ok(!names.includes(forbidden), `${prefix}must not send ${forbidden}, got ${JSON.stringify(names)}`)
  }
  const acceptEncoding = findHeaderValues(rawHeaders, 'accept-encoding')
  assert.deepEqual(acceptEncoding, ['gzip'], `${prefix}accept-encoding must be exactly ['gzip']`)

  const userAgents = findHeaderValues(rawHeaders, 'user-agent')
  if (options.forbidUserAgent) {
    assert.equal(userAgents.length, 0, `${prefix}must not send default user-agent, got ${JSON.stringify(userAgents)}`)
  } else if (options.expectUserAgent !== undefined) {
    assert.equal(userAgents.length, 1, `${prefix}expected exactly one user-agent header`)
    const ua = userAgents[0]!
    assert.notEqual(ua.toLowerCase(), 'undici', `${prefix}user-agent must never be 'undici'`)
    if (typeof options.expectUserAgent === 'string') {
      assert.equal(ua, options.expectUserAgent, `${prefix}unexpected user-agent`)
    } else {
      assert.match(ua, options.expectUserAgent, `${prefix}unexpected user-agent`)
    }
  }
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8')
    })
    req.on('end', () => resolve(raw))
  })
}

function makeService(): { quota: QuotaService; dir: string; token: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wire-headers-'))
  return { quota: new QuotaService(new AccountPoolManager(dir)), dir, token: randomUUID() }
}

test('1. agyFetch wire headers on GET and POST, plus caller header preservation', async () => {
  const captured: Array<{ method: string; url: string; rawHeaders: string[]; body: string }> = []
  const server = await startServer(async (req, res) => {
    const body = await readRequestBody(req)
    captured.push({
      method: req.method ?? '',
      url: req.url ?? '',
      rawHeaders: [...req.rawHeaders],
      body,
    })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  try {
    const getRes = await agyFetch(`${server.url}/get-default`)
    assert.equal(getRes.status, 200)
    await getRes.json()

    const postRes = await agyFetch(`${server.url}/post-default`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ping: 1 }),
    })
    assert.equal(postRes.status, 200)
    await postRes.json()

    const customRes = await agyFetch(`${server.url}/custom-headers`, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'User-Agent': 'custom-client/2.0',
        'Accept-Encoding': 'br, gzip',
      },
      body: '{}',
    })
    assert.equal(customRes.status, 200)
    await customRes.json()

    assert.equal(captured.length, 3)

    assertCleanWireHeaders(captured[0]!.rawHeaders, { forbidUserAgent: true, label: 'GET default' })
    assertCleanWireHeaders(captured[1]!.rawHeaders, { forbidUserAgent: true, label: 'POST default' })

    const custom = captured[2]!
    const customNames = headerNames(custom.rawHeaders)
    assert.ok(!customNames.includes('sec-fetch-mode'), 'custom request must not send sec-fetch-mode')
    assert.ok(!customNames.includes('accept-language'), 'custom request must not send accept-language')
    assert.deepEqual(findHeaderValues(custom.rawHeaders, 'accept'), ['text/event-stream'])
    assert.deepEqual(findHeaderValues(custom.rawHeaders, 'user-agent'), ['custom-client/2.0'])
    assert.deepEqual(findHeaderValues(custom.rawHeaders, 'accept-encoding'), ['br, gzip'])
  } finally {
    await server.close()
  }
})

test('2. agyFetch decodes gzip-compressed JSON and text responses', async () => {
  const payload = { hello: 'world', n: 42 }
  const jsonText = JSON.stringify(payload)
  const compressed = gzipSync(jsonText)

  const server = await startServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    })
    res.end(compressed)
  })

  try {
    const jsonRes = await agyFetch(`${server.url}/gzip-json`)
    assert.equal(jsonRes.ok, true)
    assert.equal(jsonRes.status, 200)
    assert.deepEqual(await jsonRes.json(), payload)

    const textRes = await agyFetch(`${server.url}/gzip-text`)
    assert.equal(textRes.ok, true)
    assert.equal(textRes.status, 200)
    assert.equal(await textRes.text(), jsonText)
  } finally {
    await server.close()
  }
})

test('3. agyFetch streams plain and gzip-compressed SSE responses incrementally', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/sse-plain') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      })
      res.write('data: {"step":1}\n\n')
      setTimeout(() => {
        res.write('data: {"step":2}\n\n')
        setTimeout(() => {
          res.write('data: [DONE]\n\n')
          res.end()
        }, 15)
      }, 15)
      return
    }

    if (req.url === '/sse-gzip') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'no-cache',
      })
      const gz = createGzip()
      gz.pipe(res)
      gz.write('data: {"event":"one"}\n\n')
      gz.flush(zlibConstants.Z_SYNC_FLUSH, () => {
        setTimeout(() => {
          gz.write('data: {"event":"two"}\n\n')
          gz.flush(zlibConstants.Z_SYNC_FLUSH, () => {
            gz.end()
          })
        }, 15)
      })
      return
    }

    res.writeHead(404)
    res.end()
  })

  try {
    const plainRes = await agyFetch(`${server.url}/sse-plain`)
    assert.equal(plainRes.status, 200)
    assert.ok(plainRes.body, 'plain SSE response must expose body stream')
    const plainReader = plainRes.body.getReader()
    const plainDecoder = new TextDecoder()
    const plainChunks: string[] = []
    while (true) {
      const { value, done } = await plainReader.read()
      if (done) break
      plainChunks.push(plainDecoder.decode(value, { stream: true }))
    }
    plainChunks.push(plainDecoder.decode())
    assert.ok(plainChunks.length >= 2, `expected incremental plain SSE chunks, got ${plainChunks.length}`)
    assert.equal(plainChunks.join(''), 'data: {"step":1}\n\ndata: {"step":2}\n\ndata: [DONE]\n\n')

    const gzipRes = await agyFetch(`${server.url}/sse-gzip`)
    assert.equal(gzipRes.status, 200)
    assert.ok(gzipRes.body, 'gzip SSE response must expose body stream')
    const gzipReader = gzipRes.body.getReader()
    const gzipDecoder = new TextDecoder()
    let gzipPayload = ''
    while (true) {
      const { value, done } = await gzipReader.read()
      if (done) break
      gzipPayload += gzipDecoder.decode(value, { stream: true })
    }
    gzipPayload += gzipDecoder.decode()
    assert.equal(gzipPayload, 'data: {"event":"one"}\n\ndata: {"event":"two"}\n\n')
  } finally {
    await server.close()
  }
})

test('4. agyFetch honors AbortSignal, timeoutMs, and proxyUrl with clean wire headers', async () => {
  const sseServer = await startServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: first\n\n')
      req.on('close', () => {
        if (!res.writableEnded) res.end()
      })
      return
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200)
          res.end('late')
        }
      }, 400)
      return
    }
    res.writeHead(404)
    res.end()
  })

  const proxyRequests: Array<{ url: string; rawHeaders: string[] }> = []
  const proxyServer = await startServer((req, res) => {
    proxyRequests.push({ url: req.url ?? '', rawHeaders: [...req.rawHeaders] })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ viaProxy: true }))
  })

  try {
    const controller = new AbortController()
    const streamRes = await agyFetch(`${sseServer.url}/stream`, { signal: controller.signal })
    const reader = streamRes.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    assert.match(new TextDecoder().decode(first.value), /data: first/)

    controller.abort()
    await assert.rejects(
      async () => {
        await reader.read()
      },
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED' || /abort/i.test(e.message)
      },
    )

    await assert.rejects(
      async () => {
        await agyFetch(`${sseServer.url}/slow`, { timeoutMs: 30 })
      },
      (err: unknown) => {
        const e = err as Error & { code?: string }
        return e.name === 'TimeoutError' || e.name === 'AbortError' || /timeout|abort/i.test(e.message)
      },
    )

    const proxiedRes = await agyFetch('http://example.invalid/proxied-check', {}, proxyServer.url)
    assert.equal(proxiedRes.status, 200)
    assert.deepEqual(await proxiedRes.json(), { viaProxy: true })
    assert.equal(proxyRequests.length, 1)
    assert.equal(proxyRequests[0]!.url, 'http://example.invalid/proxied-check')
    assertCleanWireHeaders(proxyRequests[0]!.rawHeaders, { forbidUserAgent: true, label: 'proxyUrl' })
  } finally {
    await sseServer.close()
    await proxyServer.close()
  }
})

test('5. oauth.ts (exchangeCode, refreshTokens, fetchUserEmail) sends agy wire headers and decodes gzip', async () => {
  const recorded: Array<{ path: string; rawHeaders: string[] }> = []
  const server = await startServer(async (req, res) => {
    await readRequestBody(req)
    const path = req.url ?? ''
    recorded.push({ path, rawHeaders: [...req.rawHeaders] })
    if (path === '/token') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          access_token: 'at-oauth-1',
          refresh_token: 'rt-oauth-1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/cloud-platform',
        }),
      )
      return
    }
    if (path === '/userinfo') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      })
      res.end(gzipSync(JSON.stringify({ email: 'alice@example.com' })))
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const exchanged = await exchangeCode(
      'code-123',
      'verifier-456',
      undefined,
      'http://localhost:51121/oauth-callback',
      `${server.url}/token`,
    )
    assert.equal(exchanged.access_token, 'at-oauth-1')
    assert.equal(exchanged.refresh_token, 'rt-oauth-1')

    const refreshed = await refreshTokens('rt-oauth-1', undefined, `${server.url}/token`)
    assert.equal(refreshed.access_token, 'at-oauth-1')
    assert.equal(refreshed.refresh_token, 'rt-oauth-1')

    const email = await fetchUserEmail('at-oauth-1', undefined, `${server.url}/userinfo`)
    assert.equal(email, 'alice@example.com')

    assert.equal(recorded.length, 3)
    const expectedUa = agyUserAgent()
    assert.match(expectedUa, /^antigravity\/cli\//)
    for (const entry of recorded) {
      assertCleanWireHeaders(entry.rawHeaders, {
        expectUserAgent: expectedUa,
        label: `oauth ${entry.path}`,
      })
    }
  } finally {
    await server.close()
  }
})

test('6. quota.ts (fetchUserInfo, fetchQuotaSummary, fetchAvailableModels) sends agy wire headers', async () => {
  const recorded: Array<{ path: string; rawHeaders: string[] }> = []
  const server = await startServer(async (req, res) => {
    await readRequestBody(req)
    const path = req.url ?? ''
    recorded.push({ path, rawHeaders: [...req.rawHeaders] })
    if (path === '/userinfo') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ email: 'bob@example.com', name: 'Bob' }))
      return
    }
    if (path === '/v1internal:loadCodeAssist') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }))
      return
    }
    if (path === '/v1internal:retrieveUserQuotaSummary') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ groups: [] }))
      return
    }
    if (path === '/v1internal:fetchAvailableModels') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: {} }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const { quota, dir, token } = makeService()
  try {
    const info = await quota.fetchUserInfo(token, undefined, `${server.url}/userinfo`)
    assert.deepEqual(info, { email: 'bob@example.com', name: 'Bob' })

    const context: QuotaRequestContext = {
      accountKey: 'acct-wire-quota',
      projectSeed: 'acct-wire-quota',
      endpoints: [server.url],
    }
    const summary = await quota.fetchQuotaSummary(token, undefined, context)
    const models = await quota.fetchAvailableModels(token, undefined, context)
    assert.ok(summary)
    assert.ok(models)

    const paths = recorded.map((r) => r.path)
    assert.ok(paths.includes('/userinfo'))
    assert.ok(paths.includes('/v1internal:loadCodeAssist'))
    assert.ok(paths.includes('/v1internal:retrieveUserQuotaSummary'))
    assert.ok(paths.includes('/v1internal:fetchAvailableModels'))

    const expectedUa = agyUserAgent()
    for (const entry of recorded) {
      assertCleanWireHeaders(entry.rawHeaders, {
        expectUserAgent: expectedUa,
        label: `quota ${entry.path}`,
      })
    }
  } finally {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('7. 401 and 403 stop endpoint polling without sandbox/autopush fallback, while 500 falls back', async () => {
  for (const status of [401, 403] as const) {
    const hits: Record<string, string[]> = {
      daily: [],
      'sandbox-daily': [],
      autopush: [],
    }
    const server = await startServer(async (req, res) => {
      await readRequestBody(req)
      const url = req.url ?? ''
      const [, prefix, ...rest] = url.split('/')
      const rpc = `/${rest.join('/')}`
      if (prefix && hits[prefix]) hits[prefix]!.push(rpc)

      if (prefix === 'daily' && rpc === '/v1internal:loadCodeAssist') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }))
        return
      }
      if (
        prefix === 'daily' &&
        (rpc === '/v1internal:retrieveUserQuotaSummary' || rpc === '/v1internal:fetchAvailableModels')
      ) {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: status, message: `status ${status}` } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ unexpectedFallback: true }))
    })

    const { quota, dir, token } = makeService()
    try {
      const endpoints = [`${server.url}/daily`, `${server.url}/sandbox-daily`, `${server.url}/autopush`]
      const context: QuotaRequestContext = {
        accountKey: `acct-${status}`,
        projectSeed: `acct-${status}`,
        endpoints,
      }

      const summary = await quota.fetchQuotaSummary(token, undefined, context)
      assert.equal(summary, null, `${status} on retrieveUserQuotaSummary must return null`)
      assert.ok(
        quota.lastQuotaEndpointErrors.some((e) => e.includes(String(status))),
        `lastQuotaEndpointErrors must record ${status}`,
      )

      const models = await quota.fetchAvailableModels(token, undefined, context)
      assert.equal(models, null, `${status} on fetchAvailableModels must return null`)
      assert.ok(
        quota.lastEndpointErrors.some((e) => e.includes(String(status))),
        `lastEndpointErrors must record ${status}`,
      )

      assert.equal(hits['sandbox-daily']!.length, 0, `${status} must NOT fall back to sandbox-daily`)
      assert.equal(hits.autopush!.length, 0, `${status} must NOT fall back to autopush`)
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // Contrast test: 500 on primary DOES fall back to the second endpoint.
  const fallbackHits: Record<string, string[]> = {
    daily: [],
    'sandbox-daily': [],
    autopush: [],
  }
  const fallbackServer = await startServer(async (req, res) => {
    await readRequestBody(req)
    const url = req.url ?? ''
    const [, prefix, ...rest] = url.split('/')
    const rpc = `/${rest.join('/')}`
    if (prefix && fallbackHits[prefix]) fallbackHits[prefix]!.push(rpc)

    if (prefix === 'daily' && rpc === '/v1internal:loadCodeAssist') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }))
      return
    }
    if (prefix === 'daily') {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 500, message: 'internal error' } }))
      return
    }
    if (prefix === 'sandbox-daily' && rpc === '/v1internal:retrieveUserQuotaSummary') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ groups: [{ groupId: 'pro' }] }))
      return
    }
    if (prefix === 'sandbox-daily' && rpc === '/v1internal:fetchAvailableModels') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: { 'gemini-2.5-pro': {} } }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const { quota, dir, token } = makeService()
  try {
    const endpoints = [
      `${fallbackServer.url}/daily`,
      `${fallbackServer.url}/sandbox-daily`,
      `${fallbackServer.url}/autopush`,
    ]
    const context: QuotaRequestContext = {
      accountKey: 'acct-500',
      projectSeed: 'acct-500',
      endpoints,
    }

    const summary = await quota.fetchQuotaSummary(token, undefined, context)
    assert.deepEqual(summary, { groups: [{ groupId: 'pro' }] })

    const models = await quota.fetchAvailableModels(token, undefined, context)
    assert.deepEqual(models, { models: { 'gemini-2.5-pro': {} } })

    assert.ok(fallbackHits['sandbox-daily']!.includes('/v1internal:retrieveUserQuotaSummary'))
    assert.ok(fallbackHits['sandbox-daily']!.includes('/v1internal:fetchAvailableModels'))
    assert.equal(fallbackHits.autopush!.length, 0)
  } finally {
    await fallbackServer.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
