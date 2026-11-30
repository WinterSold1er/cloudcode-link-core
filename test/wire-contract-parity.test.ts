import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { AgyAdapter } from '../src/adapter.ts'
import {
  clearProjectCache,
  DEFAULT_CLI_PROJECT_ID,
  antigravityRequestEnvelope,
  defaultProjectId,
  stableProjectId,
  streamGenerateContent,
  type AntigravityGenerateRequest,
} from '../src/client.ts'
import { convertRequest } from '../src/message-converter.ts'
import {
  getAntigravityRequestModelId,
  getMaxOutputTokens,
  getThinkingConfig,
  lookupModelEnum,
  ModelCatalog,
} from '../src/models.ts'
import { runAgyOnce } from '../src/oneshot.ts'
import { AccountPoolManager } from '../src/pool.ts'
import { convertTools } from '../src/schema-converter.ts'
import { SessionStore } from '../src/sessions.ts'
import { DEFAULT_ENDPOINT_CANDIDATES, defaultConfig } from '../src/types/config-types.ts'

interface RecordedHttp {
  method: string | undefined
  url: string | undefined
  headers: Record<string, string | string[] | undefined>
  body: string
}

async function withMockServers(
  handlers: Array<(req: RecordedHttp, res: import('node:http').ServerResponse) => void>,
  fn: (endpoints: string[], logs: RecordedHttp[][]) => Promise<void>,
): Promise<void> {
  const servers: import('node:http').Server[] = []
  const endpoints: string[] = []
  const logs: RecordedHttp[][] = []

  for (const handler of handlers) {
    const seen: RecordedHttp[] = []
    logs.push(seen)
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const entry: RecordedHttp = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        }
        seen.push(entry)
        handler(entry, res)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    endpoints.push(`http://127.0.0.1:${port}`)
    servers.push(server)
  }

  try {
    await fn(endpoints, logs)
  } finally {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  }
}

describe('Wire Contract Parity with Official agy 1.3.5', () => {
  beforeEach(() => {
    clearProjectCache()
  })

  it('1. SessionStore and antigravityRequestEnvelope generate independent cascade_id and trajectory_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-parity-sess-'))
    try {
      const storeFile = join(dir, 'sessions.json')
      const store = new SessionStore(storeFile)

      const s1 = store.nextStep('sess-1')
      const s2 = store.nextStep('sess-1')
      assert.equal(s1.step, 1)
      assert.equal(s2.step, 2)
      assert.ok(s1.cascadeId)
      assert.ok(s1.trajectoryId)
      assert.notEqual(s1.cascadeId, s1.trajectoryId)
      assert.equal(s1.cascadeId, s2.cascadeId)
      assert.equal(s1.trajectoryId, s2.trajectoryId)

      // Reload from disk preserves distinct cascadeId & trajectoryId
      const reloaded = new SessionStore(storeFile)
      const s3 = reloaded.nextStep('sess-1')
      assert.equal(s3.step, 3)
      assert.equal(s3.cascadeId, s1.cascadeId)
      assert.equal(s3.trajectoryId, s1.trajectoryId)

      // Legacy session binding with missing or colliding cascadeId is upgraded
      const shared = randomUUID()
      store.set('legacy', { trajectoryId: shared, cascadeId: shared, updatedAt: Date.now() })
      const upgraded = store.nextStep('legacy')
      assert.equal(upgraded.trajectoryId, shared)
      assert.notEqual(upgraded.cascadeId, shared)

      // Envelope without cascadeId creates independent UUID
      const traj = randomUUID()
      const env1 = antigravityRequestEnvelope('gemini-4-hydrogen-medium', false, { trajectoryId: traj })
      assert.equal(env1.labels.trajectory_id, traj)
      assert.notEqual(env1.labels.cascade_id, traj)
      assert.ok(env1.requestId.startsWith(`agent/${env1.labels.cascade_id}/`))

      // Envelope guards against accidentally passing cascadeId === trajectoryId
      const envGuarded = antigravityRequestEnvelope('gemini-4-hydrogen-medium', false, {
        trajectoryId: traj,
        cascadeId: traj,
      })
      assert.notEqual(envGuarded.labels.cascade_id, traj)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('2. labels.last_step_index and labels.request_id are 0-based while requestId step is 1-based', () => {
    const traj = '2e579052-6e35-4b56-a71a-0dc25d814d44'
    const cascade = 'f3e5ee7e-7a31-493e-a2b3-234414b16cf9'

    const turn1 = antigravityRequestEnvelope('gemini-4-hydrogen-medium', false, {
      trajectoryId: traj,
      cascadeId: cascade,
      now: () => 1794817091999,
    })
    assert.equal(turn1.requestId, `agent/${cascade}/1794817091999/${traj}/1`)
    assert.equal(turn1.labels.last_step_index, '0')
    assert.equal(turn1.labels.request_id, `${traj}-0`)

    const turn2 = antigravityRequestEnvelope('gemini-4-hydrogen-medium', false, {
      trajectoryId: traj,
      cascadeId: cascade,
      step: 2,
      now: () => 1794817092000,
    })
    assert.equal(turn2.requestId, `agent/${cascade}/1794817092000/${traj}/2`)
    assert.equal(turn2.labels.last_step_index, '1')
    assert.equal(turn2.labels.request_id, `${traj}-1`)
  })

  it('3. systemInstruction includes role: user in convertRequest and wire payloads', async () => {
    const projection = await convertRequest(
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      { system: 'You are Antigravity.' },
    )
    assert.deepEqual(projection.systemInstruction, {
      role: 'user',
      parts: [{ text: 'You are Antigravity.' }],
    })
  })

  it('4 & 5. convertTools emits sanitized parameters (no parametersJsonSchema) and AgyAdapter omits toolConfig', async () => {
    const tools = [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          $defs: {
            Range: {
              type: 'object',
              additionalProperties: false,
              properties: {
                start: { type: 'integer', minimum: 1 },
              },
            },
          },
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: ['string', 'null'], description: 'File path', minLength: 1 },
            encoding: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Encoding' },
            range: { $ref: '#/$defs/Range' },
          },
          required: ['path'],
        },
      },
    ]

    const converted = convertTools(tools)
    assert.ok(converted)
    const decl = converted[0]!.functionDeclarations[0]!
    assert.ok(decl.parameters)
    assert.equal(decl.parametersJsonSchema, undefined)
    const paramsJson = JSON.stringify(decl.parameters)
    for (const forbidden of ['$schema', '$defs', 'additionalProperties', 'minLength', 'minimum', 'anyOf']) {
      assert.equal(paramsJson.includes(forbidden), false, `unexpected keyword ${forbidden} in ${paramsJson}`)
    }
    const props = decl.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(props.path?.type, 'string')
    assert.equal(props.encoding?.type, 'string')
    assert.equal(props.range?.type, 'object')

    const dir = mkdtempSync(join(tmpdir(), 'agy-parity-adapter-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-parity', Date.now() + 60_000)
      const sessionStore = new SessionStore(join(dir, 'sessions.json'))
      const catalog = new ModelCatalog(
        undefined,
        [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }],
        60_000,
      )

      await withMockServers(
        [
          (req, res) => {
            if (req.url?.includes('loadCodeAssist')) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers' }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n')
            res.end()
          },
        ],
        async ([endpoint], [seen]) => {
          const adapter = new AgyAdapter({
            getConfig: () => defaultConfig(),
            catalog,
            pool,
            sessionStore,
            endpointCandidates: [endpoint!],
          })

          for await (const _ of adapter.stream({
            provider: 'antigravity',
            model: 'gemini-4-hydrogen',
            system: 'System prompt',
            sessionId: 'parity-sess' as any,
            tools: tools as any,
            messages: [{ id: 'm1' as any, role: 'user', content: [{ type: 'text', text: 'hi' }] } as any],
          })) {}

          const genReq = seen!.find((r) => r.url?.includes('streamGenerateContent'))
          assert.ok(genReq, 'streamGenerateContent request must be sent')
          assert.equal(genReq.headers['anthropic-beta'], undefined)

          const payload = JSON.parse(genReq.body)
          assert.equal(payload.project, 'aicode-consumers')
          assert.equal(payload.model, 'gemini-4-hydrogen-medium')
          assert.equal(payload.requestType, 'agent')
          assert.equal(payload.userAgent, 'antigravity')
          assert.deepEqual(
            Object.keys(payload.request).sort(),
            ['contents', 'generationConfig', 'labels', 'sessionId', 'systemInstruction', 'tools'],
          )
          assert.equal(payload.request.toolConfig, undefined)
          assert.equal(payload.request.systemInstruction.role, 'user')
          assert.equal(payload.request.tools[0].functionDeclarations[0].parametersJsonSchema, undefined)
          assert.ok(payload.request.tools[0].functionDeclarations[0].parameters)
          assert.equal(payload.request.generationConfig.maxOutputTokens, 262144)
          assert.deepEqual(payload.request.generationConfig.thinkingConfig, {
            includeThoughts: true,
            thinkingLevel: 'MEDIUM',
          })
          assert.notEqual(payload.request.labels.cascade_id, payload.request.labels.trajectory_id)
          assert.equal(payload.request.labels.last_step_index, '0')
          assert.equal(payload.request.labels.request_id, `${payload.request.labels.trajectory_id}-0`)
          assert.equal(payload.request.labels.model_enum, 'MODEL_PLACEHOLDER_M526')
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('6. maxOutputTokens and thinkingConfig align with gemini-4-* and gemini-3.5-flash-lite', () => {
    assert.equal(getMaxOutputTokens('gemini-4-hydrogen', 'gemini-4-hydrogen-medium'), 262144)
    assert.equal(getMaxOutputTokens('gemini-4-hydrogen'), 262144)
    assert.equal(getMaxOutputTokens('gemini-4-hydrogen-sonar', 'gemini-4-hydrogen-sonar'), 65536)
    assert.equal(getMaxOutputTokens('gemini-4-argon', 'gemini-4-argon-medium'), 65536)

    // Default (no effort) on gemini-4-hydrogen/argon routes to -medium -> thinkingLevel MEDIUM
    assert.equal(getAntigravityRequestModelId('gemini-4-hydrogen'), 'gemini-4-hydrogen-medium')
    assert.deepEqual(getThinkingConfig('gemini-4-hydrogen'), {
      includeThoughts: true,
      thinkingLevel: 'MEDIUM',
    })
    assert.deepEqual(getThinkingConfig('gemini-4-hydrogen-medium'), {
      includeThoughts: true,
      thinkingLevel: 'MEDIUM',
    })
    assert.deepEqual(getThinkingConfig('gemini-4-argon'), {
      includeThoughts: true,
      thinkingLevel: 'MEDIUM',
    })
    assert.deepEqual(getThinkingConfig('gemini-4-hydrogen', 'high'), {
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    })
    assert.deepEqual(getThinkingConfig('gemini-4-hydrogen', 'low'), {
      includeThoughts: true,
      thinkingLevel: 'LOW',
    })
    assert.deepEqual(getThinkingConfig('gemini-4-hydrogen-sonar'), {
      includeThoughts: true,
      thinkingLevel: 'LOW',
    })
    assert.deepEqual(getThinkingConfig('gemini-3.5-flash-lite'), {
      includeThoughts: true,
      thinkingLevel: 'LOW',
    })
    // Existing expectations preserved
    assert.deepEqual(getThinkingConfig('gemini-3.8-flash'), {
      includeThoughts: true,
      thinkingLevel: 'LOW',
    })
    assert.deepEqual(getThinkingConfig('gemini-3.5-flash', 'high'), {
      includeThoughts: true,
      thinkingBudget: 10_000,
    })
    assert.equal(getThinkingConfig('claude-sonnet-4-6'), undefined)
  })

  it('7. never sends forged sha1 UUID as project and removes anthropic-beta for claude-*', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-parity-proj-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      pool.setMemoryToken(acc.id, 'tok-noproj', Date.now() + 60_000)

      await withMockServers(
        [
          (req, res) => {
            if (req.url?.includes('loadCodeAssist')) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({}))
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}}\n\n')
            res.end()
          },
        ],
        async ([endpoint], [seen]) => {
          const res = await runAgyOnce(
            { cfg: () => defaultConfig(), pool, endpointCandidates: [endpoint!] },
            { prompt: 'hello', system: 'Sys', model: 'claude-sonnet-4-6' },
          )
          assert.equal(res.ok, true)

          const genReq = seen!.find((r) => r.url?.includes('streamGenerateContent'))
          assert.ok(genReq)
          assert.equal(genReq.headers['anthropic-beta'], undefined)

          const body = JSON.parse(genReq.body)
          const seed = acc.alias || acc.id
          assert.notEqual(body.project, stableProjectId(seed))
          assert.equal(body.project, DEFAULT_CLI_PROJECT_ID)
          assert.equal(defaultProjectId(seed), DEFAULT_CLI_PROJECT_ID)
          assert.equal(body.request.systemInstruction.role, 'user')
          assert.notEqual(body.request.labels.cascade_id, body.request.labels.trajectory_id)
          assert.equal(body.request.labels.last_step_index, '0')
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('8. DEFAULT_ENDPOINT_CANDIDATES places daily first, prod second, sandbox third', () => {
    assert.deepEqual([...DEFAULT_ENDPOINT_CANDIDATES], [
      'https://daily-cloudcode-pa.googleapis.com',
      'https://cloudcode-pa.googleapis.com',
      'https://daily-cloudcode-pa.sandbox.googleapis.com',
    ])
    assert.deepEqual([...defaultConfig().endpointCandidates!], [...DEFAULT_ENDPOINT_CANDIDATES])
  })

  it('9. streamGenerateContent stops after a non-daily 429 without amplifying upstream calls', async () => {
    const sampleReq: AntigravityGenerateRequest = {
      project: 'aicode-consumers',
      requestId: 'agent/c/1700000000000/t/1',
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      model: 'gemini-4-hydrogen-medium',
      userAgent: 'antigravity',
      requestType: 'agent',
    }

    // Case A: candidate 0 (non-daily) returns 429 -> stops after a single request, no fallback
    await withMockServers(
      [
        (_req, res) => {
          res.writeHead(429, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }))
        },
        (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n')
          res.end()
        },
      ],
      async ([ep0, ep1], [seen0, seen1]) => {
        const result = await streamGenerateContent('tok', sampleReq, undefined, undefined, [ep0!, ep1!])
        assert.equal(result.response.status, 429)
        assert.equal(result.endpoint, ep0)
        assert.equal(seen0!.length, 1)
        assert.equal(seen1!.length, 0)
      },
    )

    // Case B: candidate 0 returns 401 -> immediately stops without hitting candidate 1
    await withMockServers(
      [
        (_req, res) => {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 401 } }))
        },
        (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.end()
        },
      ],
      async ([ep0, ep1], [seen0, seen1]) => {
        const result = await streamGenerateContent('tok', sampleReq, undefined, undefined, [ep0!, ep1!])
        assert.equal(result.response.status, 401)
        assert.equal(result.endpoint, ep0)
        assert.equal(seen0!.length, 1)
        assert.equal(seen1!.length, 0)
      },
    )

    // Case C: candidate 0 returns 500 -> falls back to the next candidate
    await withMockServers(
      [
        (_req, res) => {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 500, status: 'INTERNAL' } }))
        },
        (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n')
          res.end()
        },
      ],
      async ([ep0, ep1], [seen0, seen1]) => {
        const result = await streamGenerateContent('tok', sampleReq, undefined, undefined, [ep0!, ep1!])
        assert.equal(result.response.status, 200)
        assert.equal(result.endpoint, ep1)
        assert.equal(seen0!.length, 1)
        assert.equal(seen1!.length, 1)
      },
    )
  })

  it('10. model_enum keeps only evidenced pairs and omits unverified guesses', () => {
    assert.equal(lookupModelEnum('gemini-4-hydrogen-medium'), 'MODEL_PLACEHOLDER_M526')
    assert.equal(lookupModelEnum('gemini-4-argon-medium'), 'MODEL_PLACEHOLDER_M418')
    assert.equal(lookupModelEnum('gemini-3.5-flash-lite'), 'MODEL_PLACEHOLDER_M198')
    assert.equal(lookupModelEnum('claude-opus-5-5-high'), 'MODEL_PLACEHOLDER_M402')
    assert.equal(lookupModelEnum('claude-opus-4-6-thinking'), undefined)
    assert.equal(lookupModelEnum('claude-sonnet-4-6'), undefined)
    assert.equal(lookupModelEnum('gemini-3.7-flash-high'), undefined)
  })
})
