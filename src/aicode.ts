// AICode channel (https://aicode.googleapis.com) translation layer.
//
// Why this module exists (ops/diag/goal-aicode/report.md, ops/diag/goal-wall/report.md):
// under the 2026-12-15 account-level wall, every "substantive" RPC on the CCPA hosts
// (cloudcode-pa / daily-cloudcode-pa) answers 403 with ErrorInfo.reason VALIDATION_REQUIRED
// (or TOS_VIOLATION), while the AICode backend keeps serving the very same access tokens
// (they carry the `auth/aicode` scope). AICode routes generation exclusively through
// `aicode.experience` — a `model` field or a /models/*:generateContent path binding is
// rejected with 400 on that host — and requires `entitlement.userTier` to equal the
// account's resolved tier, reporting the truth in ErrorInfo.metadata.resolved_tier when
// it does not (reason USER_TIER_NOT_ENTITLED).
//
// This module holds the pure translation pieces (model → experience mapping, tool schema
// normalization, request body construction, error-body verdicts). The network policy —
// when to try the channel, how many attempts, what to fall back to — lives in client.ts
// next to streamGenerateContent, so this file stays trivially testable.

import type {
  AntigravityGenerateRequest,
  GeminiContent,
  GeminiFunctionDeclaration,
  GeminiGenerationConfig,
  GeminiTextPart,
  GeminiToolConfig,
} from './client.ts'

/** Default AICode host. {@link aicodeEndpointUrl} lets AICODE_ENDPOINT_URL override it per call. */
export const AICODE_DEFAULT_ENDPOINT = 'https://aicode.googleapis.com'

/**
 * The AICode host for this request. Read at call time (not module load) so an operator — or a
 * test — can retarget the channel via `AICODE_ENDPOINT_URL` without re-importing; trailing
 * slashes are trimmed so `${endpoint}/v1alpha:...` joining stays correct.
 */
export function aicodeEndpointUrl(): string {
  const override = process.env.AICODE_ENDPOINT_URL?.trim()
  return (override || AICODE_DEFAULT_ENDPOINT).replace(/\/+$/, '')
}

/* ──────────────────────────────────────────────────────────────────────────────
 * Model → experience routing.
 *
 * The mapping table is worker-8 §7.3 (ops/diag/goal-aicode/report.md): the AICode host
 * exposes no hydrogen route and no pro experience, `gemini-3.8-flash-tiered` is the only
 * experience whose backend is the strongest reachable model, and the listed lite/flash
 * experiences keep their own names. claude-* / gpt-* have NO AICode experience at all
 * (3P models are disabled on that host), so they must stay on the CCPA path.
 * ─────────────────────────────────────────────────────────────────────────── */

/** Experience used whenever the wire model has no same-name AICode experience. */
export const AICODE_TIERED_EXPERIENCE = 'gemini-3.8-flash-tiered'

/** Wire models whose AICode experience carries the same name (verified 200 in worker-8 §2/§3). */
const AICODE_SAME_NAME_EXPERIENCES: readonly string[] = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash-thinking',
  'gemini-3.1-flash-image',
  'gemini-nano-banana-3',
]

/** Trailing routing markers stripped before the same-name lookup, so an effort variant
 *  (`gemini-3-flash-high`) or a tiered variant still resolves to its base experience. */
const AICODE_ROUTING_SUFFIXES: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'tiered']

function stripAicodeRoutingSuffixes(model: string): string {
  let current = model
  let stripped = true
  while (stripped) {
    stripped = false
    const segments = current.split('-')
    const last = segments[segments.length - 1]
    if (last !== undefined && AICODE_ROUTING_SUFFIXES.includes(last)) {
      segments.pop()
      current = segments.join('-')
      stripped = true
    }
  }
  return current
}

/**
 * Map a CCPA wire model to its AICode `aicode.experience`, or `undefined` when the model
 * has no AICode route at all (claude-* / gpt-* — the caller must keep those on CCPA).
 * Pure: trims, lowercases, tolerates a `models/` prefix, strips trailing effort/tier
 * markers, and folds everything else Gemini-shaped into {@link AICODE_TIERED_EXPERIENCE}.
 */
export function resolveAicodeExperience(wireModel: string): string | undefined {
  let model = typeof wireModel === 'string' ? wireModel.trim().toLowerCase() : ''
  if (!model) return undefined
  if (model.startsWith('models/')) model = model.slice('models/'.length)
  if (!model.startsWith('gemini')) return undefined
  if (AICODE_SAME_NAME_EXPERIENCES.includes(model)) return model
  const base = stripAicodeRoutingSuffixes(model)
  if (AICODE_SAME_NAME_EXPERIENCES.includes(base)) return base
  // gemini-4-* (hydrogen & friends), gemini-3.8-flash*, gemini-3.6/3.7/3-pro and any future
  // Gemini slug: no same-name experience exists, so the strongest reachable backend carries it.
  return AICODE_TIERED_EXPERIENCE
}

/* ──────────────────────────────────────────────────────────────────────────────
 * Tool schema normalization.
 *
 * The CCPA wire takes OpenAPI-style lowercase schema types ("object", "string", …) — that
 * is what schema-converter.ts emits. The AICode backend was verified with UPPERCASE types
 * (OBJECT/STRING/…, worker-8 §7.2). Only the `type` keyword is normalized; `enum` values
 * and every other field pass through byte-identical, because an enum member that happens
 * to spell "object" is data, not a type.
 * ─────────────────────────────────────────────────────────────────────────── */

/** JSON Schema type keywords AICode accepts (uppercased on the wire). */
const AICODE_SCHEMA_TYPES: readonly string[] = ['object', 'string', 'array', 'integer', 'number', 'boolean']

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Deep-clone one schema node, uppercasing known `type` keywords and recursing into every
 *  nested schema position: `properties` values, `items` (single schema or array-of-schemas
 *  form), `additionalProperties` (schema form; booleans pass through), the `anyOf` / `oneOf`
 *  / `allOf` combinators, and the `$defs` / `definitions` name maps. Unknown type strings
 *  (e.g. a future "null") are left untouched rather than mangled. */
function normalizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    // Draft-4 style `"items": [schema, schema]`, `anyOf`/`oneOf`/`allOf` lists; other arrays
    // carry no schema nodes and map to themselves element-wise (primitives unchanged).
    return node.map((entry) => normalizeSchemaNode(entry))
  }
  if (!isPlainRecord(node)) return node
  const out: Record<string, unknown> = { ...node }
  const type = out['type']
  if (typeof type === 'string' && AICODE_SCHEMA_TYPES.includes(type.trim().toLowerCase())) {
    out['type'] = type.trim().toUpperCase()
  }
  if (isPlainRecord(out['properties'])) {
    const properties: Record<string, unknown> = {}
    for (const [name, child] of Object.entries(out['properties'])) {
      properties[name] = normalizeSchemaNode(child)
    }
    out['properties'] = properties
  }
  if (out['items'] !== undefined) {
    out['items'] = normalizeSchemaNode(out['items'])
  }
  // `additionalProperties` is either a boolean (passes through) or a nested schema.
  if (out['additionalProperties'] !== undefined) {
    out['additionalProperties'] = normalizeSchemaNode(out['additionalProperties'])
  }
  // Alternation/tuple combinators hold schema nodes (arrays, or a lone schema).
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (out[key] !== undefined) {
      out[key] = normalizeSchemaNode(out[key])
    }
  }
  // `$defs` / `definitions` are name -> schema maps.
  for (const key of ['$defs', 'definitions'] as const) {
    if (isPlainRecord(out[key])) {
      const defs: Record<string, unknown> = {}
      for (const [name, child] of Object.entries(out[key] as Record<string, unknown>)) {
        defs[name] = normalizeSchemaNode(child)
      }
      out[key] = defs
    }
  }
  return out
}

/** One AICode tool declaration: name/description/parameters preserved, schema types uppercased. */
export interface AicodeToolDeclaration {
  name: string
  description?: string
  parameters?: Record<string, unknown>
}

export type AicodeTools = { functionDeclarations: AicodeToolDeclaration[] }[]

/**
 * Translate CCPA tool groups for the AICode wire. The input is never mutated: every
 * declaration is rebuilt, `parameters` (or `parametersJsonSchema` when `parameters` is
 * absent) is deep-cloned through {@link normalizeSchemaNode}, and `enum` values / `required`
 * / all other fields pass through unchanged.
 */
export function transformToolsForAicode(
  tools: { functionDeclarations?: GeminiFunctionDeclaration[] }[] | undefined,
): AicodeTools | undefined {
  if (!Array.isArray(tools)) return undefined
  return tools.map((group) => {
    const declarations = Array.isArray(group?.functionDeclarations) ? group.functionDeclarations : []
    return {
      functionDeclarations: declarations.map((declaration) => {
        const out: AicodeToolDeclaration = { name: declaration.name }
        if (declaration.description !== undefined) out.description = declaration.description
        const parameters = declaration.parameters ?? declaration.parametersJsonSchema
        if (parameters !== undefined) {
          out.parameters = normalizeSchemaNode(parameters) as Record<string, unknown>
        }
        return out
      }),
    }
  })
}

/* ──────────────────────────────────────────────────────────────────────────────
 * Request body construction.
 *
 * Shape per worker-8 §7.1/§7.2 (verified 200): top-level `aicode.experience`, `contents`,
 * `systemInstruction`, `generationConfig`, `tools`, `toolConfig`, `sessionId`, `labels`,
 * `entitlement.userTier`. The CCPA envelope fields (project / requestId / model /
 * userAgent / requestType) must NOT appear — a `model` field alone earns a 400 on this host.
 * ─────────────────────────────────────────────────────────────────────────── */

export interface AicodeRequestBody {
  aicode: { experience: string }
  contents: GeminiContent[]
  systemInstruction?: { parts: GeminiTextPart[] } | Record<string, unknown>
  tools?: AicodeTools
  toolConfig?: GeminiToolConfig
  generationConfig?: GeminiGenerationConfig
  sessionId?: string
  labels?: Record<string, string>
  entitlement: { userTier: string }
}

/** JSON deep clone: request bodies are pure JSON data, and a clone is what keeps the
 *  caller's AntigravityGenerateRequest untouched while schema types get uppercased. */
function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Build the AICode generation body from a CCPA {@link AntigravityGenerateRequest}.
 * Both required fields are contract-enforced (the host answers 400/403 without them):
 * a non-empty `experience` and a non-empty `userTier`. The input request is never modified.
 */
export function buildAicodeRequestBody(
  request: AntigravityGenerateRequest,
  experience: string,
  userTier: string,
): AicodeRequestBody {
  const trimmedExperience = experience.trim()
  if (!trimmedExperience) {
    throw new Error('buildAicodeRequestBody requires a non-empty aicode.experience')
  }
  const trimmedTier = userTier.trim()
  if (!trimmedTier) {
    throw new Error('buildAicodeRequestBody requires a non-empty entitlement.userTier')
  }
  const source = request.request
  const systemInstruction = source?.systemInstruction
    ? // The AICode wire template carries `parts` only; a payload without parts is passed
      // through as-is rather than dropped.
      Array.isArray(source.systemInstruction.parts)
        ? { parts: deepCloneJson(source.systemInstruction.parts) }
        : (deepCloneJson(source.systemInstruction) as Record<string, unknown>)
    : undefined
  const tools = source?.tools ? transformToolsForAicode(source.tools) : undefined
  const body: AicodeRequestBody = {
    aicode: { experience: trimmedExperience },
    contents: deepCloneJson(Array.isArray(source?.contents) ? source.contents : []),
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
    ...(source?.generationConfig ? { generationConfig: deepCloneJson(source.generationConfig) } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(source?.toolConfig ? { toolConfig: deepCloneJson(source.toolConfig) } : {}),
    ...(source?.sessionId ? { sessionId: source.sessionId } : {}),
    ...(source?.labels ? { labels: deepCloneJson(source.labels) } : {}),
    entitlement: { userTier: trimmedTier },
  }
  return body
}

/* ──────────────────────────────────────────────────────────────────────────────
 * Error-body verdicts (pure parsers over raw response text).
 *
 * CCPA wall (goal-wall): {"error":{"code":403,"details":[{"@type":"type.googleapis.com/
 * google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED","metadata":{"validation_url":…}}]}}
 * AICode wrong tier (worker-7 e2 / worker-8 §6): same envelope with reason
 * USER_TIER_NOT_ENTITLED and metadata.resolved_tier carrying the tier the account really
 * holds. A body that is not JSON still gets its verdict when the reason token appears
 * verbatim, mirroring upstream-errors.ts.
 * ─────────────────────────────────────────────────────────────────────────── */

/** The two ErrorInfo reasons that wall an entire account on CCPA generation. */
export const AICODE_WALL_REASONS = ['VALIDATION_REQUIRED', 'TOS_VIOLATION'] as const
export type AicodeWallReason = (typeof AICODE_WALL_REASONS)[number]

/** AICode's "you claimed the wrong tier" reason; the body then carries metadata.resolved_tier. */
export const AICODE_TIER_MISMATCH_REASON = 'USER_TIER_NOT_ENTITLED'

interface GoogleErrorVerdict {
  reason?: string
  metadata: Record<string, string>
}

/** First google.rpc.ErrorInfo of a Google JSON error envelope, flattened to reason+metadata.
 *  Returns undefined for bodies that are not the expected shape (never throws). */
function parseGoogleErrorVerdict(bodyText: string): GoogleErrorVerdict | undefined {
  let root: unknown
  try {
    root = JSON.parse(bodyText)
  } catch {
    return undefined
  }
  if (!isPlainRecord(root)) return undefined
  const envelope = isPlainRecord(root.error) ? root.error : root
  const details = Array.isArray(envelope.details) ? envelope.details : []
  for (const item of details) {
    if (!isPlainRecord(item)) continue
    const type = typeof item['@type'] === 'string' ? (item['@type'] as string) : ''
    const looksLikeErrorInfo = type.includes('ErrorInfo') || (!type && typeof item.reason === 'string')
    if (!looksLikeErrorInfo) continue
    const verdict: GoogleErrorVerdict = { metadata: {} }
    if (typeof item.reason === 'string' && item.reason.trim()) verdict.reason = item.reason.trim()
    if (isPlainRecord(item.metadata)) {
      for (const [key, value] of Object.entries(item.metadata)) {
        if (typeof value === 'string' && value.trim()) verdict.metadata[key] = value.trim()
      }
    }
    return verdict
  }
  return undefined
}

/**
 * Detect the account-level CCPA wall in a raw error body: the structured ErrorInfo reason
 * when the body is the expected JSON, otherwise the verbatim token (a proxy or an
 * HTML-wrapped page that preserves the token must not lose the verdict).
 */
export function detectAicodeWall(bodyText: string): AicodeWallReason | undefined {
  const text = typeof bodyText === 'string' ? bodyText : ''
  if (!text) return undefined
  const reason = parseGoogleErrorVerdict(text)?.reason?.toUpperCase()
  if (reason === 'VALIDATION_REQUIRED' || reason === 'TOS_VIOLATION') return reason
  const match = text.match(/\b(VALIDATION_REQUIRED|TOS_VIOLATION)\b/)
  return match ? (match[1] as AicodeWallReason) : undefined
}

/**
 * The tier AICode says the account actually holds, from a USER_TIER_NOT_ENTITLED body:
 * ErrorInfo.metadata.resolved_tier. Returns undefined for any other reason (a refusal
 * without a corrected tier must not trigger a blind retry).
 */
export function extractAicodeResolvedTier(bodyText: string): string | undefined {
  const text = typeof bodyText === 'string' ? bodyText : ''
  if (!text) return undefined
  const verdict = parseGoogleErrorVerdict(text)
  if (verdict?.reason?.toUpperCase() === AICODE_TIER_MISMATCH_REASON) {
    const tier = verdict.metadata['resolved_tier']
    if (tier) return tier
  }
  // Non-JSON body that still names the mismatch: recover the tier verbatim.
  if (text.includes(AICODE_TIER_MISMATCH_REASON)) {
    const match = text.match(/"resolved_tier"\s*:\s*"([^"]+)"/)
    if (match?.[1]) return match[1]
  }
  return undefined
}