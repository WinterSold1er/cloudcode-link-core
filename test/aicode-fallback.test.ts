import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  clearAicodeTierCache,
  streamGenerateContent,
  type AntigravityGenerateRequest,
} from '../src/client.ts'
import { mapSseStreamToChunks } from '../src/sse-mapper.ts'

/**
 * streamGenerateContent → AICode fallback contract (ops/diag/goal-aicode/report.md):
 *  - CCPA 403 with ErrorInfo.reason VALIDATION_REQUIRED / TOS_VIOLATION (or a 429 carrying
 *    the wall token) triggers at most ONE AICode-channel attempt per call;
 *  - the AICode request is built from the CCPA request (experience routing, uppercase tool
 *    schema types, entitlement.userTier from loadCodeAssist, no CCPA envelope fields);
 *  - a wrong tier self-heals exactly once via ErrorInfo.metadata.resolved_tier;
 *  - every failed / skipped / unreachable AICode attempt returns the ORIGINAL CCPA response
 *    with its body still readable, so the caller's verdict logic is untouched;
 *  - ordinary 403s, plain RESOURCE_EXHAUSTED 429s, claude/gpt models and CCPA 200s never
 *    touch the channel (existing rate-limit / wire-contract behavior preserved).
 */

const AICODE = 'https://aicode.googleapis.com'
const DAILY = 'https://daily-cloudcode-pa.googleapis.com'
const PROD = 'https://cloudcode-pa.googleapis.com'
const TOKEN = 'tok-aicode-fallback'

function sampleRequest(model = 'gemini-4-hydrogen-high'): AntigravityGenerateRequest {
  return {
    project: 'aicode-consumers',
    requestId: 'agent/c/1700000000000/t/1',
    request: {
      contents: [
        { role: 'user', parts: [{ text: 'Call get_weather for Shanghai.' }] },
        { role: 'model', parts: [{ text: 'ok' }] },
      ],
      systemInstruction: { role: 'user', parts: [{ text: 'You are terse.' }] },
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 1024,
        thinkingConfig: { includeThoughts: false, thinkingLevel: 'MEDIUM' },
      },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'get_weather',
              description: 'weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      sessionId: 'sess-1',
      labels: { cascade_id: 'c', used_claude: 'false' },
    },
    model,
    userAgent: 'antigravity',
    requestType: 'agent',
  }
}

function wallBody(reason = 'VALIDATION_REQUIRED', metadata?: Record<string, string>): string {
  return JSON.stringify({
    error: {
      code: 403,
      message: 'Verify your account to continue.',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason,
          domain: 'cloudcode-pa.googleapis.com',
          ...(metadata ? { metadata } : {}),
        },
      ],
    },
  })
}

function lcaBody(paidTierId = 'g1-pro-tier'): string {
  return JSON.stringify({
    cloudaicompanionProject: 'aicode-consumers',
    currentTier: { id: paidTierId },
    allowedTiers: [{ id: 'free-tier' }, { id: paidTierId }],
    paidTier: { id: paidTierId },
  })
}

/** AICode-style SSE: frames carry candidates/usageMetadata directly — no outer `response`
 *  wrapper (worker-8 §5). Split delivery is exercised in the integration test below. */
function aicodeSseText(): string {
  return [
    'data: {"candidates":[{"content":{"parts":[{"text":"Sure，上海","thoughtSignature":"sig1"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2,"totalTokenCount":12},"modelVersion":"gemini-3.8-flash","responseId":"r1"}',
    '',
    'data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"sig2","functionCall":{"name":"get_weather","args":{"city":"Shanghai"},"id":"call_14079541494068552074"}}]}}],"usageMetadata":{"promptTokenCount":67,"candidatesTokenCount":5,"thoughtsTokenCount":90,"totalTokenCount":173},"modelVersion":"gemini-3.8-flash","responseId":"r1"}',
    '',
    'data: {"candidates":[{"content":{"parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":67,"candidatesTokenCount":5,"thoughtsTokenCount":90,"totalTokenCount":173},"modelVersion":"gemini-3.8-flash","responseId":"r1"}',
    '',
  ].join('\n')
}

function jsonResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
}

function sseResponse(): Response {
  return new Response(aicodeSseText(), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

interface CapturedAicodeCall {
  url: string
  body: any
  headers: Record<string, string>
}

interface RoutingCounters {
  ccpa: string[]
  lca: number
  aicode: CapturedAicodeCall[]
}

/**
 * One fetch stub routing every URL the fallback path can produce:
 * `/v1alpha:*` → AICode, `/v1internal:loadCodeAssist` → tier source, anything else → CCPA.
 */
function routingFetch(options: {
  ccpa?: (url: string) => Response
  aicode?: (call: CapturedAicodeCall, attempt: number) => Response
  lca?: () => Response
}): { impl: (url: string, init?: any, proxyUrl?: string) => Promise<Response>; counters: RoutingCounters } {
  const counters: RoutingCounters = { ccpa: [], lca: 0, aicode: [] }
  const impl = async (url: string, init?: any): Promise<Response> => {
    if (url.includes('/v1alpha:')) {
      const call: CapturedAicodeCall = {
        url,
        body: JSON.parse(String(init?.body)),
        headers: (init?.headers ?? {}) as Record<string, string>,
      }
      const attempt = counters.aicode.length
      counters.aicode.push(call)
      if (options.aicode) return options.aicode(call, attempt)
      return sseResponse()
    }
    if (url.includes('/v1internal:loadCodeAssist')) {
      counters.lca += 1
      return options.lca ? options.lca() : jsonResponse(200, lcaBody())
    }
    counters.ccpa.push(url)
    return options.ccpa ? options.ccpa(url) : jsonResponse(403, wallBody())
  }
  return { impl, counters }
}

/** SSE delivered as 7-byte slices so JSON frames and multi-byte characters straddle chunk
 *  boundaries — proves the line-buffered mapper stays correct across chunks. */
function sseResponseSplitChunks(sliceSize = 7): Response {
  const bytes = new TextEncoder().encode(aicodeSseText())
  let offset = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      controller.enqueue(bytes.slice(offset, offset + sliceSize))
      offset += sliceSize
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

beforeEach(() => {
  // The tier cache is module state keyed by access token; every scenario starts clean.
  clearAicodeTierCache()
})

describe('AICode fallback: wall-triggered success', () => {
  it('403 VALIDATION_REQUIRED → LCA tier → AICode 200 with the verified wire body', async () => {
    const request = sampleRequest()
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      lca: () => jsonResponse(200, lcaBody('g1-pro-tier')),
      aicode: () => sseResponse(),
    })

    const result = await streamGenerateContent(TOKEN, request, undefined, undefined, [DAILY], impl)

    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, AICODE)
    // Exactly one upstream POST per channel: CCPA wall, one LCA, one AICode.
    assert.equal(counters.ccpa.length, 1)
    assert.equal(counters.lca, 1)
    assert.equal(counters.aicode.length, 1)

    const call = counters.aicode[0]!
    assert.equal(call.url, `${AICODE}/v1alpha:streamGenerateContent?alt=sse`)
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`)
    assert.equal(call.headers['Content-Type'], 'application/json')
    assert.ok(call.headers['User-Agent'], 'User-Agent must ride along')

    assert.deepEqual(call.body.aicode, { experience: 'gemini-3.8-flash-tiered' })
    assert.deepEqual(call.body.entitlement, { userTier: 'g1-pro-tier' })
    assert.deepEqual(call.body.contents, request.request.contents)
    assert.deepEqual(call.body.systemInstruction, { parts: [{ text: 'You are terse.' }] })
    assert.ok(!('role' in call.body.systemInstruction))
    assert.deepEqual(call.body.generationConfig, request.request.generationConfig)
    assert.deepEqual(call.body.toolConfig, { functionCallingConfig: { mode: 'AUTO' } })
    assert.equal(call.body.sessionId, 'sess-1')
    assert.deepEqual(call.body.labels, request.request.labels)
    // Tool schema types are uppercase on the AICode wire.
    const params = call.body.tools[0].functionDeclarations[0].parameters
    assert.equal(params.type, 'OBJECT')
    assert.equal(params.properties.city.type, 'STRING')
    assert.deepEqual(params.required, ['city'])
    // No CCPA envelope fields.
    for (const key of ['project', 'requestId', 'model', 'userAgent', 'requestType']) {
      assert.ok(!(key in call.body), `AICode body must not carry ${key}`)
    }
    // The caller's request object was not mutated by the translation.
    assert.equal(request.request.tools![0]!.functionDeclarations[0]!.parameters!.type, 'object')
    assert.equal(request.request.systemInstruction!.role, 'user')
  })

  it('403 TOS_VIOLATION takes the same channel', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody('TOS_VIOLATION', { appeal_url: 'https://appeal' })),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, AICODE)
    assert.equal(counters.aicode.length, 1)
    assert.equal(counters.aicode[0]!.body.aicode.experience, 'gemini-3.8-flash-tiered')
  })

  it('the channel is tried at most once even when several CCPA endpoints wall', async () => {
    // A 429 continues the endpoint loop (unlike 403): with the AICode attempt failing on the
    // prod candidate, the daily 429 must NOT start a second AICode attempt — the first
    // recorded 429 (prod) is returned instead.
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(429, wallBody()),
      aicode: () => jsonResponse(500, JSON.stringify({ error: { code: 500 } })),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [PROD, DAILY], impl)
    assert.equal(result.response.status, 429)
    assert.equal(result.endpoint, PROD)
    assert.equal(counters.ccpa.length, 2, 'prod + one daily attempt, unchanged 429 contract')
    assert.equal(counters.aicode.length, 1, 'one logic request fans out into at most one AICode POST')
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'))
  })
})

describe('AICode fallback: tier self-heal', () => {
  it('USER_TIER_NOT_ENTITLED with resolved_tier retries once with the corrected tier', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      lca: () => jsonResponse(200, lcaBody('standard-tier')),
      aicode: (_call, attempt) =>
        attempt === 0
          ? jsonResponse(
              403,
              JSON.stringify({
                error: {
                  code: 403,
                  details: [
                    {
                      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                      reason: 'USER_TIER_NOT_ENTITLED',
                      domain: 'aicode.googleapis.com',
                      metadata: { claimed_tier: 'standard-tier', resolved_tier: 'g1-pro-tier', error_number: '1015' },
                    },
                  ],
                },
              }),
            )
          : sseResponse(),
    })

    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, AICODE)
    assert.equal(counters.aicode.length, 2, 'exactly one self-heal retry')
    assert.equal(counters.aicode[0]!.body.entitlement.userTier, 'standard-tier')
    assert.equal(counters.aicode[1]!.body.entitlement.userTier, 'g1-pro-tier')
  })

  it('the corrected tier is cached: a later request skips loadCodeAssist', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      lca: () => jsonResponse(200, lcaBody('standard-tier')),
      aicode: (_call, attempt) =>
        attempt === 0
          ? jsonResponse(
              403,
              JSON.stringify({
                error: {
                  code: 403,
                  details: [
                    {
                      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                      reason: 'USER_TIER_NOT_ENTITLED',
                      domain: 'aicode.googleapis.com',
                      metadata: { claimed_tier: 'standard-tier', resolved_tier: 'g1-pro-tier' },
                    },
                  ],
                },
              }),
            )
          : sseResponse(),
    })

    const first = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(first.response.status, 200)
    assert.equal(counters.lca, 1)

    const second = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(second.response.status, 200)
    assert.equal(counters.lca, 1, 'cache hit must not re-resolve the tier')
    assert.equal(counters.aicode.length, 3)
    assert.equal(counters.aicode[2]!.body.entitlement.userTier, 'g1-pro-tier')
    assert.equal(counters.aicode[2]!.url, `${AICODE}/v1alpha:streamGenerateContent?alt=sse`)
  })

  it('a 403 whose resolved_tier equals the claimed tier does not retry', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      aicode: () =>
        jsonResponse(
          403,
          JSON.stringify({
            error: {
              code: 403,
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'USER_TIER_NOT_ENTITLED',
                  domain: 'aicode.googleapis.com',
                  metadata: { claimed_tier: 'g1-pro-tier', resolved_tier: 'g1-pro-tier' },
                },
              ],
            },
          }),
        ),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.aicode.length, 1)
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'), 'original CCPA body must stay readable')
  })
})

describe('AICode fallback: failures keep the original CCPA verdict', () => {
  it('AICode 500 → original 403 wall response with readable body', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      aicode: () => jsonResponse(500, JSON.stringify({ error: { code: 500 } })),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.aicode.length, 1)
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'), 'the wall body must remain readable for the caller')
  })

  it('AICode network error does not swallow the CCPA 403', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      aicode: () => {
        throw new Error('AICODE_ECONNRESET')
      },
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.aicode.length, 1)
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'))
  })

  it('no resolvable tier (only free tiers) → channel skipped, original 403 kept', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      lca: () =>
        jsonResponse(
          200,
          JSON.stringify({ cloudaicompanionProject: 'p', allowedTiers: [{ id: 'free-tier' }], currentTier: { id: 'free-tier' } }),
        ),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.lca, 1)
    assert.equal(counters.aicode.length, 0, 'a tierless attempt could only fail: never fired')
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'))
  })

  it('loadCodeAssist unreachable → channel skipped, original 403 kept', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      lca: () => jsonResponse(503, JSON.stringify({ error: { code: 503 } })),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.aicode.length, 0)
    const text = await result.response.text()
    assert.ok(text.includes('VALIDATION_REQUIRED'))
  })
})

describe('AICode fallback: triggers that must NOT fire', () => {
  it('an ordinary 403 (no wall token) never reaches LCA or AICode', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () =>
        jsonResponse(
          403,
          JSON.stringify({ error: { code: 403, message: 'Model not enabled for this account', status: 'PERMISSION_DENIED' } }),
        ),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.lca, 0)
    assert.equal(counters.aicode.length, 0)
  })

  it('claude models keep the CCPA behavior even under the wall', async () => {
    const { impl, counters } = routingFetch({ ccpa: () => jsonResponse(403, wallBody()) })
    const result = await streamGenerateContent(
      TOKEN,
      sampleRequest('claude-sonnet-4.5'),
      undefined,
      undefined,
      [DAILY],
      impl,
    )
    assert.equal(result.response.status, 403)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.lca, 0, 'no AICode route: not even a tier lookup')
    assert.equal(counters.aicode.length, 0)
  })

  it('CCPA 200 returns directly without touching LCA or AICode', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => new Response('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, DAILY)
    assert.equal(counters.lca, 0)
    assert.equal(counters.aicode.length, 0)
  })

  it('a plain RESOURCE_EXHAUSTED 429 keeps the existing prod→daily single-retry contract', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () => jsonResponse(429, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [PROD, DAILY], impl)
    assert.equal(result.response.status, 429)
    assert.equal(result.endpoint, PROD, 'the first 429 is the one returned')
    assert.equal(counters.ccpa.length, 2, 'prod + exactly one daily attempt')
    assert.equal(counters.lca, 0)
    assert.equal(counters.aicode.length, 0)
  })

  it('a 429 carrying the wall token falls back to the channel once', async () => {
    const { impl, counters } = routingFetch({
      ccpa: () =>
        jsonResponse(
          429,
          JSON.stringify({
            error: {
              code: 429,
              details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED' }],
            },
          }),
        ),
      aicode: () => sseResponse(),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, AICODE)
    assert.equal(counters.aicode.length, 1)
  })
})

describe('AICode fallback: SSE output is consumable by the existing mapper', () => {
  it('AICode-style frames (no response wrapper, split chunks) map to text / tool-call / usage / finish', async () => {
    const { impl } = routingFetch({
      ccpa: () => jsonResponse(403, wallBody()),
      aicode: () => sseResponseSplitChunks(),
    })
    const result = await streamGenerateContent(TOKEN, sampleRequest(), undefined, undefined, [DAILY], impl)
    assert.equal(result.response.status, 200)
    assert.equal(result.endpoint, AICODE)

    const chunks: any[] = []
    for await (const chunk of mapSseStreamToChunks(result.response)) {
      chunks.push(chunk)
    }

    const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(textDeltas, 'Sure，上海', 'multi-byte text survives byte-split SSE chunks')

    const toolDeltas = chunks.filter((c) => c.type === 'tool-call-delta')
    assert.equal(toolDeltas.length, 1)
    assert.equal(toolDeltas[0]!.name, 'get_weather')
    assert.equal(toolDeltas[0]!.id, 'call_14079541494068552074')
    assert.deepEqual(JSON.parse(toolDeltas[0]!.argumentsDelta), { city: 'Shanghai' })
    assert.equal(toolDeltas[0]!.thoughtSignature, 'sig2')

    const toolBlocks = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    assert.equal(toolBlocks.length, 1)
    assert.equal(toolBlocks[0]!.block.name, 'get_weather')

    const usage = chunks.find((c) => c.type === 'usage')
    assert.ok(usage, 'usageMetadata must surface as a usage chunk')
    assert.equal(usage!.usage.inputTokens, 67)
    assert.equal(usage!.usage.outputTokens, 95, 'candidates + thoughts')

    const finish = chunks.find((c) => c.type === 'finish')
    assert.ok(finish)
    assert.equal(finish!.reason.kind, 'tool-calls')
  })
})