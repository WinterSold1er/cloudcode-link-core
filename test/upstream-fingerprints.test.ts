import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const DEEPSEEK_BLOCKED = 'You are an AI agent powered by DeepSeek Harness.'
const DEEPSEEK_REPLACEMENT = 'You are an AI agent running on DeepSeek Harness.'
const BROWSER_BLOCKED = 'The browser provides no implicit DOM, route, or screenshot context.'
const BROWSER_REPLACEMENT = 'There is no implicit browser DOM, routing, or screenshot context.'
// No-period forms: the blocked substrings are period-free, so both writes are neutralized —
// a trailing period in the input survives as ordinary surrounding text.
const DEEPSEEK_BLOCKED_NO_PERIOD = 'You are an AI agent powered by DeepSeek Harness'
const DEEPSEEK_REPLACEMENT_NO_PERIOD = 'You are an AI agent running on DeepSeek Harness'
const BROWSER_BLOCKED_NO_PERIOD = 'The browser provides no implicit DOM, route, or screenshot context'
const BROWSER_REPLACEMENT_NO_PERIOD = 'There is no implicit browser DOM, routing, or screenshot context'

async function loadModule() {
  return await import('../src/upstream-fingerprints.ts')
}

describe('upstream-fingerprints: literal replacement table', () => {
  it('a) replaces both blocked phrases with the evidence-backed replacements', async () => {
    const { BLOCKED_SYSTEM_PHRASES, neutralizeUpstreamBlockedSystemText } = await loadModule()
    assert.equal(neutralizeUpstreamBlockedSystemText(DEEPSEEK_BLOCKED), DEEPSEEK_REPLACEMENT)
    assert.equal(neutralizeUpstreamBlockedSystemText(BROWSER_BLOCKED), BROWSER_REPLACEMENT)
    // No-period writes must also be neutralized (original P0 spec covered only the with-period form).
    assert.equal(neutralizeUpstreamBlockedSystemText(DEEPSEEK_BLOCKED_NO_PERIOD), DEEPSEEK_REPLACEMENT_NO_PERIOD)
    assert.equal(neutralizeUpstreamBlockedSystemText(BROWSER_BLOCKED_NO_PERIOD), BROWSER_REPLACEMENT_NO_PERIOD)
    assert.ok(
      BLOCKED_SYSTEM_PHRASES.some((p) => p.blocked === DEEPSEEK_BLOCKED_NO_PERIOD && p.replacement === DEEPSEEK_REPLACEMENT_NO_PERIOD),
      'table must contain the DeepSeek blocked phrase with the prescribed replacement',
    )
    assert.ok(
      BLOCKED_SYSTEM_PHRASES.some((p) => p.blocked === BROWSER_BLOCKED_NO_PERIOD && p.replacement === BROWSER_REPLACEMENT_NO_PERIOD),
      'table must contain the browser blocked phrase with the prescribed replacement',
    )
    for (const item of BLOCKED_SYSTEM_PHRASES) {
      assert.ok(item.evidence.length > 0, 'every table entry must carry an evidence one-liner')
    }
  })

  it('b) leaves near-but-not-equal variants untouched (no fuzzy/regex matching)', async () => {
    const { neutralizeUpstreamBlockedSystemText } = await loadModule()
    const variants = [
      'You are an AI agent powered by DeepSeek.', // measured 200
      'DeepSeek Harness', // measured 200
      'The browser provides no implicit DOM route or screenshot context.', // 少一个逗号, measured 200
      'The browser provides no implicit DOM context.', // measured 200
    ]
    for (const variant of variants) {
      assert.equal(
        neutralizeUpstreamBlockedSystemText(variant),
        variant,
        `variant must pass through unchanged: ${variant}`,
      )
    }
  })

  it('c) is idempotent (two passes produce the same result)', async () => {
    const { neutralizeUpstreamBlockedSystemText } = await loadModule()
    const text = `prefix ${DEEPSEEK_BLOCKED} middle ${BROWSER_BLOCKED} suffix`
    const once = neutralizeUpstreamBlockedSystemText(text)
    const twice = neutralizeUpstreamBlockedSystemText(once)
    assert.equal(once, twice)
    assert.equal(neutralizeUpstreamBlockedSystemText(once), neutralizeUpstreamBlockedSystemText(twice))
  })

  it('d) replaces every occurrence inside a large multi-sentence text', async () => {
    const { neutralizeUpstreamBlockedSystemText } = await loadModule()
    const lines: string[] = []
    for (let i = 0; i < 40; i += 1) {
      lines.push(`Line ${i}: ${i % 2 === 0 ? DEEPSEEK_BLOCKED : BROWSER_BLOCKED}${i % 3 === 0 ? ` ${DEEPSEEK_BLOCKED}` : ''}`)
    }
    const big = lines.join('\n')
    const out = neutralizeUpstreamBlockedSystemText(big)
    assert.equal(out.split(DEEPSEEK_BLOCKED).length - 1, 0, 'no blocked deepseek phrase may remain')
    assert.equal(out.split(BROWSER_BLOCKED).length - 1, 0, 'no blocked browser phrase may remain')
    assert.ok(out.includes(DEEPSEEK_REPLACEMENT), 'deepseek replacement present')
    assert.ok(out.includes(BROWSER_REPLACEMENT), 'browser replacement present')
    assert.ok(out.includes('Line 0:'), 'surrounding text preserved')
  })

  it('e) returns empty / no-hit text unchanged', async () => {
    const { neutralizeUpstreamBlockedSystemText } = await loadModule()
    assert.equal(neutralizeUpstreamBlockedSystemText(''), '')
    const unrelated = 'You are an ordinary helper. Nothing blocked here.'
    assert.equal(neutralizeUpstreamBlockedSystemText(unrelated), unrelated)
  })
})

describe('upstream-fingerprints: core adapter request body is sanitized', () => {
  it('sends a systemInstruction with zero blocked phrases and the replacements', async () => {
    const captured: { body: any }[] = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        const url = req.url ?? ''
        if (url.includes('loadCodeAssist')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ cloudaicompanionProject: 'proj-test' }))
          return
        }
        captured.push({ body: raw ? JSON.parse(raw) : null })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n',
        )
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const endpoint = `http://127.0.0.1:${port}`

    try {
      const { AgyAdapter } = await import('../src/adapter.ts')
      const { ModelCatalog } = await import('../src/models.ts')
      const { defaultConfig } = await import('../src/types/config-types.ts')
      const catalog = new ModelCatalog(undefined, [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }], 60_000)
      const account = { id: 'acc-1', email: 'acc-1@example.com', alias: 'acc-1', enabled: true, lastUsedAt: 0, cooldowns: {} }
      const pool = {
        getAccounts: () => [account],
        getPinnedAccount: () => null,
        getAccount: (id: string) => (id === account.id ? account : undefined),
        isAccountHealthy: () => true,
        selectAccount: () => account,
        acquireAccount: async () => () => {},
        getMemoryToken: () => 'tok-test',
        refreshAccountToken: async () => 'tok-test',
        getValidAccessToken: async () => 'tok-test',
        getFamilyStatus: () => ({ hasAccount: true, suppressed: false, resetInMs: null }),
        recordFailure: () => {},
        markAuthRequired: () => {},
        recordSuccess: () => {},
      } as any
      const adapter = new AgyAdapter({
        getConfig: () => defaultConfig(),
        catalog,
        pool,
        endpointCandidates: [endpoint],
      })

      const systemText = `You are an AI agent powered by DeepSeek Harness.\n${BROWSER_BLOCKED}`
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as any]

      for await (const _ of adapter.stream({
        provider: 'antigravity',
        model: 'gemini-3.7-flash',
        system: systemText,
        messages,
      })) {
        // drain
      }

      assert.equal(captured.length, 1, 'expected exactly one streamGenerateContent body')
      const sys = captured[0]!.body.request.systemInstruction
      assert.ok(sys, 'systemInstruction must be present in the wire body')
      assert.equal(sys.role, 'user')
      const texts = (sys.parts as { text: string }[]).map((p) => p.text)
      const joined = texts.join('\n')
      assert.equal(joined.split(DEEPSEEK_BLOCKED).length - 1, 0, 'deepseek blocked phrase must be gone')
      assert.equal(joined.split(BROWSER_BLOCKED).length - 1, 0, 'browser blocked phrase must be gone')
      assert.ok(joined.includes(DEEPSEEK_REPLACEMENT), 'deepseek replacement must appear')
      assert.ok(joined.includes(BROWSER_REPLACEMENT), 'browser replacement must appear')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('sends a systemInstruction for the no-period blocked phrasing', async () => {
    const captured: { body: any }[] = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        const url = req.url ?? ''
        if (url.includes('loadCodeAssist')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ cloudaicompanionProject: 'proj-test' }))
          return
        }
        captured.push({ body: raw ? JSON.parse(raw) : null })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n',
        )
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const endpoint = `http://127.0.0.1:${port}`

    try {
      const { AgyAdapter } = await import('../src/adapter.ts')
      const { ModelCatalog } = await import('../src/models.ts')
      const { defaultConfig } = await import('../src/types/config-types.ts')
      const catalog = new ModelCatalog(undefined, [{ id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' }], 60_000)
      const account = { id: 'acc-1', email: 'acc-1@example.com', alias: 'acc-1', enabled: true, lastUsedAt: 0, cooldowns: {} }
      const pool = {
        getAccounts: () => [account],
        getPinnedAccount: () => null,
        getAccount: (id: string) => (id === account.id ? account : undefined),
        isAccountHealthy: () => true,
        selectAccount: () => account,
        acquireAccount: async () => () => {},
        getMemoryToken: () => 'tok-test',
        refreshAccountToken: async () => 'tok-test',
        getValidAccessToken: async () => 'tok-test',
        getFamilyStatus: () => ({ hasAccount: true, suppressed: false, resetInMs: null }),
        recordFailure: () => {},
        markAuthRequired: () => {},
        recordSuccess: () => {},
      } as any
      const adapter = new AgyAdapter({
        getConfig: () => defaultConfig(),
        catalog,
        pool,
        endpointCandidates: [endpoint],
      })

      const systemText = `${DEEPSEEK_BLOCKED_NO_PERIOD}\n${BROWSER_BLOCKED_NO_PERIOD}`
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as any]

      for await (const _ of adapter.stream({
        provider: 'antigravity',
        model: 'gemini-3.7-flash',
        system: systemText,
        messages,
      })) {
        // drain
      }

      assert.equal(captured.length, 1, 'expected exactly one streamGenerateContent body')
      const sys = captured[0]!.body.request.systemInstruction
      assert.ok(sys, 'systemInstruction must be present in the wire body')
      assert.equal(sys.role, 'user')
      const texts = (sys.parts as { text: string }[]).map((p) => p.text)
      const joined = texts.join('\n')
      assert.equal(joined.split(DEEPSEEK_BLOCKED_NO_PERIOD).length - 1, 0, 'deepseek blocked phrase must be gone')
      assert.equal(joined.split(BROWSER_BLOCKED_NO_PERIOD).length - 1, 0, 'browser blocked phrase must be gone')
      assert.ok(joined.includes(DEEPSEEK_REPLACEMENT_NO_PERIOD), 'deepseek replacement must appear')
      assert.ok(joined.includes(BROWSER_REPLACEMENT_NO_PERIOD), 'browser replacement must appear')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
