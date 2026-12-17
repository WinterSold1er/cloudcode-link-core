import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  aicodeEndpointUrl,
  AICODE_DEFAULT_ENDPOINT,
  AICODE_TIERED_EXPERIENCE,
  buildAicodeRequestBody,
  detectAicodeWall,
  extractAicodeResolvedTier,
  resolveAicodeExperience,
  transformToolsForAicode,
} from '../src/aicode.ts'
import type { AntigravityGenerateRequest } from '../src/client.ts'

/**
 * Pure-function coverage for the AICode translation layer (aicode.ts):
 *  - the worker-8 §7.3 model → experience mapping table,
 *  - tool schema type normalization (uppercase types, enum values untouched, deep recursion,
 *    input never mutated),
 *  - AICode request body construction (no CCPA envelope fields, cloned inputs),
 *  - error-body verdicts (wall reasons, resolved_tier self-heal data).
 */

describe('resolveAicodeExperience — worker-8 §7.3 mapping table', () => {
  it('gemini-4-hydrogen-* (any effort / sonar) folds to the tiered experience', () => {
    assert.equal(resolveAicodeExperience('gemini-4-hydrogen-high'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-4-hydrogen-medium'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-4-hydrogen-xhigh'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-4-hydrogen-sonar'), AICODE_TIERED_EXPERIENCE)
  })

  it('gemini-3.8-flash* (bare, -tiered, effort variants) maps to gemini-3.8-flash-tiered', () => {
    assert.equal(resolveAicodeExperience('gemini-3.8-flash'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-3.8-flash-tiered'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-3.8-flash-high'), AICODE_TIERED_EXPERIENCE)
  })

  it('same-name experiences keep their own name (trim + case-insensitive + models/ prefix)', () => {
    const sameName = [
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-flash-thinking',
      'gemini-3.1-flash-image',
      'gemini-nano-banana-3',
    ]
    for (const model of sameName) {
      assert.equal(resolveAicodeExperience(model), model)
      assert.equal(resolveAicodeExperience(`  ${model.toUpperCase()}  `), model)
      assert.equal(resolveAicodeExperience(`models/${model}`), model)
    }
  })

  it('trailing effort markers still resolve a same-name base', () => {
    assert.equal(resolveAicodeExperience('gemini-3-flash-high'), 'gemini-3-flash')
    assert.equal(resolveAicodeExperience('gemini-3.5-flash-lite-xhigh'), 'gemini-3.5-flash-lite')
    assert.equal(resolveAicodeExperience('gemini-2.5-flash-medium'), 'gemini-2.5-flash')
  })

  it('unknown Gemini slugs (3.6 / 3.7 / 3-pro / future) fold to the tiered experience', () => {
    assert.equal(resolveAicodeExperience('gemini-3.6-flash'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-3.7-flash'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-3-pro'), AICODE_TIERED_EXPERIENCE)
    assert.equal(resolveAicodeExperience('gemini-9-quantum-ultra'), AICODE_TIERED_EXPERIENCE)
  })

  it('claude-* / gpt-* have NO AICode route (undefined — caller keeps CCPA behavior)', () => {
    assert.equal(resolveAicodeExperience('claude-sonnet-4.5'), undefined)
    assert.equal(resolveAicodeExperience('Claude-Opus-4'), undefined)
    assert.equal(resolveAicodeExperience('gpt-oss-120b'), undefined)
    assert.equal(resolveAicodeExperience(''), undefined)
    assert.equal(resolveAicodeExperience('   '), undefined)
  })
})

describe('aicodeEndpointUrl — env override', () => {
  it('defaults to the AICode host and trims trailing slashes', () => {
    const saved = process.env.AICODE_ENDPOINT_URL
    delete process.env.AICODE_ENDPOINT_URL
    try {
      assert.equal(aicodeEndpointUrl(), AICODE_DEFAULT_ENDPOINT)
      assert.equal(AICODE_DEFAULT_ENDPOINT, 'https://aicode.googleapis.com')
    } finally {
      if (saved !== undefined) process.env.AICODE_ENDPOINT_URL = saved
    }
  })

  it('AICODE_ENDPOINT_URL (trimmed, read per call) overrides the host', () => {
    const saved = process.env.AICODE_ENDPOINT_URL
    try {
      process.env.AICODE_ENDPOINT_URL = '  https://aicode.example.test///  '
      assert.equal(aicodeEndpointUrl(), 'https://aicode.example.test')
      process.env.AICODE_ENDPOINT_URL = '   '
      assert.equal(aicodeEndpointUrl(), AICODE_DEFAULT_ENDPOINT)
    } finally {
      if (saved === undefined) delete process.env.AICODE_ENDPOINT_URL
      else process.env.AICODE_ENDPOINT_URL = saved
    }
  })
})

describe('transformToolsForAicode — schema type normalization', () => {
  const sourceTools = [
    {
      functionDeclarations: [
        {
          name: 'get_weather',
          description: 'Get the weather for a city',
          parameters: {
            type: 'object',
            properties: {
              city: { type: 'string', description: 'city name' },
              days: { type: 'array', items: { type: 'integer' } },
              ratio: { type: 'number' },
              enabled: { type: 'boolean' },
              unit: { type: 'string', enum: ['celsius', 'Celsius', 'object', 'string'] },
              nested: {
                type: 'object',
                properties: { deep: { type: 'array', items: { type: 'string' } } },
                required: ['deep'],
              },
              multi: { items: [{ type: 'string' }, { type: 'number' }] },
              exotic: { type: 'null' },
            },
            required: ['city'],
          },
        },
      ],
    },
  ]

  it('uppercases known type keywords recursively without touching enum / required / other fields', () => {
    const before = JSON.stringify(sourceTools)
    const out = transformToolsForAicode(sourceTools)
    const params = out![0]!.functionDeclarations[0]!.parameters!
    assert.equal(params.type, 'OBJECT')
    const props = params.properties as Record<string, any>
    assert.equal(props.city.type, 'STRING')
    assert.equal(props.city.description, 'city name')
    assert.equal(props.days.type, 'ARRAY')
    assert.equal(props.days.items.type, 'INTEGER')
    assert.equal(props.ratio.type, 'NUMBER')
    assert.equal(props.enabled.type, 'BOOLEAN')
    // enum values are data, not types: byte-identical, including the traps.
    assert.deepEqual(props.unit.enum, ['celsius', 'Celsius', 'object', 'string'])
    assert.equal(props.unit.type, 'STRING')
    assert.equal(props.nested.type, 'OBJECT')
    assert.equal(props.nested.properties.deep.type, 'ARRAY')
    assert.equal(props.nested.properties.deep.items.type, 'STRING')
    assert.deepEqual(props.nested.required, ['deep'])
    // draft-4 array-of-schemas items form.
    assert.deepEqual(
      (props.multi.items as any[]).map((entry) => entry.type),
      ['STRING', 'NUMBER'],
    )
    // unknown type keywords pass through untouched instead of being mangled.
    assert.equal(props.exotic.type, 'null')
    assert.deepEqual(params.required, ['city'])
    // name / description preserved.
    assert.equal(out![0]!.functionDeclarations[0]!.name, 'get_weather')
    assert.equal(out![0]!.functionDeclarations[0]!.description, 'Get the weather for a city')
    // input never mutated.
    assert.equal(JSON.stringify(sourceTools), before)
  })

  it('recurses into additionalProperties / anyOf / oneOf / allOf / $defs and uppercases nested types (D6)', () => {
    const source = [
      {
        functionDeclarations: [
          {
            name: 'combiner',
            parameters: {
              type: 'object',
              properties: {
                // additionalProperties as a nested schema (boolean form checked below).
                bag: {
                  type: 'object',
                  additionalProperties: { type: 'integer' },
                },
                flagBag: {
                  type: 'object',
                  additionalProperties: true, // boolean stays boolean
                },
                either: {
                  anyOf: [{ type: 'string' }, { type: 'object', properties: { n: { type: 'number' } } }],
                },
                choice: {
                  oneOf: [{ type: 'integer' }, { type: 'array', items: { type: 'boolean' } }],
                },
                combo: {
                  allOf: [{ type: 'object', properties: { a: { type: 'string' } } }],
                },
              },
              $defs: {
                Address: { type: 'object', properties: { zip: { type: 'string' } } },
              },
              definitions: {
                Legacy: { type: 'array', items: { type: 'number' } },
              },
            },
          },
        ],
      },
    ]
    const before = JSON.stringify(source)
    const out = transformToolsForAicode(source)
    const params = out![0]!.functionDeclarations[0]!.parameters!
    const props = params.properties as Record<string, any>

    assert.equal(props.bag.type, 'OBJECT')
    assert.equal(props.bag.additionalProperties.type, 'INTEGER', 'additionalProperties schema type uppercased')
    assert.equal(props.flagBag.additionalProperties, true, 'boolean additionalProperties passes through')
    assert.deepEqual(
      (props.either.anyOf as any[]).map((entry) => entry.type),
      ['STRING', 'OBJECT'],
      'anyOf branches uppercased',
    )
    assert.equal(props.either.anyOf[1].properties.n.type, 'NUMBER', 'nested schema inside anyOf recursed')
    assert.deepEqual(
      (props.choice.oneOf as any[]).map((entry) => entry.type),
      ['INTEGER', 'ARRAY'],
      'oneOf branches uppercased',
    )
    assert.equal(props.choice.oneOf[1].items.type, 'BOOLEAN', 'items inside oneOf recursed')
    assert.equal(props.combo.allOf[0].type, 'OBJECT', 'allOf branches uppercased')
    assert.equal(props.combo.allOf[0].properties.a.type, 'STRING', 'nested schema inside allOf recursed')
    assert.equal((params.$defs as any).Address.type, 'OBJECT', '$defs entries uppercased')
    assert.equal((params.$defs as any).Address.properties.zip.type, 'STRING')
    assert.equal((params.definitions as any).Legacy.type, 'ARRAY', 'definitions entries uppercased')
    assert.equal((params.definitions as any).Legacy.items.type, 'NUMBER')
    // input never mutated: every nested position was cloned, not rewritten in place.
    assert.equal(JSON.stringify(source), before)
  })

  it('falls back to parametersJsonSchema and omits absent parameters', () => {
    const out = transformToolsForAicode([
      {
        functionDeclarations: [
          { name: 'via_json_schema', parametersJsonSchema: { type: 'object', properties: { q: { type: 'string' } } } },
          { name: 'bare' },
        ],
      },
    ])
    const [viaSchema, bare] = out![0]!.functionDeclarations
    assert.equal(viaSchema!.parameters?.type, 'OBJECT')
    assert.equal((viaSchema!.parameters!.properties as any).q.type, 'STRING')
    assert.equal(bare!.parameters, undefined)
    assert.equal(bare!.description, undefined)
  })

  it('undefined / empty tool lists map to undefined / empty groups', () => {
    assert.equal(transformToolsForAicode(undefined), undefined)
    assert.deepEqual(transformToolsForAicode([]), [])
  })
})

describe('buildAicodeRequestBody — AICode wire shape', () => {
  function sampleRequest(): AntigravityGenerateRequest {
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
      model: 'gemini-4-hydrogen-high',
      userAgent: 'antigravity',
      requestType: 'agent',
    }
  }

  it('builds the verified AICode body and never emits CCPA envelope fields', () => {
    const request = sampleRequest()
    const body = buildAicodeRequestBody(request, 'gemini-3.8-flash-tiered', 'g1-pro-tier')
    assert.deepEqual(body.aicode, { experience: 'gemini-3.8-flash-tiered' })
    assert.deepEqual(body.entitlement, { userTier: 'g1-pro-tier' })
    assert.deepEqual(body.contents, request.request.contents)
    assert.notEqual(body.contents, request.request.contents, 'contents must be a clone')
    // systemInstruction: role stripped, parts kept.
    assert.deepEqual(body.systemInstruction, { parts: [{ text: 'You are terse.' }] })
    assert.ok(!('role' in (body.systemInstruction as object)))
    assert.deepEqual(body.generationConfig, request.request.generationConfig)
    assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'AUTO' } })
    assert.equal(body.sessionId, 'sess-1')
    assert.deepEqual(body.labels, request.request.labels)
    // tool schema types uppercased on the wire.
    const params = body.tools![0]!.functionDeclarations[0]!.parameters!
    assert.equal(params.type, 'OBJECT')
    assert.equal((params.properties as any).city.type, 'STRING')
    // No CCPA-only fields.
    for (const key of ['project', 'requestId', 'model', 'userAgent', 'requestType']) {
      assert.ok(!(key in body), `body must not carry ${key}`)
    }
    // Input request untouched: original types stay lowercase, systemInstruction keeps role.
    assert.equal(request.request.tools![0]!.functionDeclarations[0]!.parameters!.type, 'object')
    assert.equal(request.request.systemInstruction!.role, 'user')
  })

  it('a systemInstruction without parts passes through as-is', () => {
    const request = sampleRequest()
    request.request.systemInstruction = { role: 'system' } as unknown as AntigravityGenerateRequest['request']['systemInstruction']
    const body = buildAicodeRequestBody(request, 'gemini-3-flash', 'g1-pro-tier')
    assert.deepEqual(body.systemInstruction, { role: 'system' })
  })

  it('optional fields stay absent when the source has none', () => {
    const request = sampleRequest()
    request.request.systemInstruction = undefined
    request.request.tools = undefined
    request.request.toolConfig = undefined
    request.request.generationConfig = undefined
    request.request.sessionId = undefined
    request.request.labels = undefined
    const body = buildAicodeRequestBody(request, 'gemini-2.5-flash', 'standard-tier')
    assert.ok(!('systemInstruction' in body))
    assert.ok(!('tools' in body))
    assert.ok(!('toolConfig' in body))
    assert.ok(!('generationConfig' in body))
    assert.ok(!('sessionId' in body))
    assert.ok(!('labels' in body))
    assert.deepEqual(body.contents, request.request.contents)
  })

  it('enforces the two mandatory wire fields', () => {
    const request = sampleRequest()
    assert.throws(() => buildAicodeRequestBody(request, '  ', 'g1-pro-tier'), /experience/)
    assert.throws(() => buildAicodeRequestBody(request, 'gemini-3-flash', '  '), /userTier/)
  })
})

describe('error-body verdicts', () => {
  function errorBody(reason: string, metadata?: Record<string, string>): string {
    return JSON.stringify({
      error: {
        code: 403,
        message: 'upstream says no',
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

  it('detectAicodeWall reads the structured ErrorInfo reason', () => {
    assert.equal(detectAicodeWall(errorBody('VALIDATION_REQUIRED', { validation_url: 'https://v' })), 'VALIDATION_REQUIRED')
    assert.equal(detectAicodeWall(errorBody('TOS_VIOLATION', { appeal_url: 'https://a' })), 'TOS_VIOLATION')
  })

  it('detectAicodeWall keeps the verdict for non-JSON bodies carrying the token', () => {
    assert.equal(detectAicodeWall('<html>502: account blocked — VALIDATION_REQUIRED</html>'), 'VALIDATION_REQUIRED')
    assert.equal(detectAicodeWall('plain TOS_VIOLATION text'), 'TOS_VIOLATION')
  })

  it('detectAicodeWall returns undefined for unrelated bodies', () => {
    assert.equal(detectAicodeWall(errorBody('PERMISSION_DENIED_MODEL')), undefined)
    assert.equal(detectAicodeWall(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })), undefined)
    assert.equal(detectAicodeWall(''), undefined)
    assert.equal(detectAicodeWall('not json at all'), undefined)
  })

  it('extractAicodeResolvedTier only answers USER_TIER_NOT_ENTITLED', () => {
    const tier = extractAicodeResolvedTier(
      errorBody('USER_TIER_NOT_ENTITLED', { claimed_tier: 'standard-tier', resolved_tier: 'g1-pro-tier', error_number: '1015' }),
    )
    assert.equal(tier, 'g1-pro-tier')
    // Same reason but no resolved_tier: no blind retry data.
    assert.equal(extractAicodeResolvedTier(errorBody('USER_TIER_NOT_ENTITLED')), undefined)
    // Other reasons never trigger a tier retry.
    assert.equal(
      extractAicodeResolvedTier(errorBody('VALIDATION_REQUIRED', { resolved_tier: 'g1-pro-tier' })),
      undefined,
    )
    // Non-JSON body that still names the mismatch: verbatim recovery.
    assert.equal(
      extractAicodeResolvedTier('gateway text USER_TIER_NOT_ENTITLED {"resolved_tier":"g1-pro-tier"} tail'),
      'g1-pro-tier',
    )
    assert.equal(extractAicodeResolvedTier(''), undefined)
  })
})