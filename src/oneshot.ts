// Direct CloudCode oneshot text runner.
import { isAbsolute, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { DEFAULT_ENDPOINT_CANDIDATES, looksLikeRateLimit, type CoreConfig } from './types/config-types.ts'
import { modelFamilyOf } from './types/pool-types.ts'
import type { AccountPoolManager } from './pool.ts'
import type { QuotaService } from './quota.ts'
import {
  getAntigravityRequestModelId,
  getMaxOutputTokens,
  getThinkingConfig,
} from './models.ts'
import {
  antigravityRequestEnvelope,
  endpointCandidates,
  ensureProject,
  streamGenerateContent,
  type AntigravityGenerateRequest,
} from './client.ts'
import { mapSseStreamToChunks } from './sse-mapper.ts'
import { describeAccountBlock, parseUpstreamError } from './upstream-errors.ts'

const INLINE_MAX_BYTES = 256 * 1024

function parseDurationStringMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return undefined
  const match = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i)
  if (match) {
    const val = Number(match[1])
    const unit = match[2]!.toLowerCase()
    if (!Number.isFinite(val) || val <= 0) return undefined
    if (unit === 'ms') return Math.ceil(val)
    if (unit === 's') return Math.ceil(val * 1000)
    if (unit === 'm') return Math.ceil(val * 60_000)
    if (unit === 'h') return Math.ceil(val * 3_600_000)
  }
  const sec = Number(s)
  if (Number.isFinite(sec) && sec > 0) {
    return Math.ceil(sec * 1000)
  }
  return undefined
}

function parseRetryAfterHeaderMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined
  const trimmed = headerVal.trim()
  if (!trimmed) return undefined
  const sec = Number(trimmed)
  if (Number.isFinite(sec) && sec > 0) {
    return Math.ceil(sec * 1000)
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs) && dateMs > Date.now()) {
    return dateMs - Date.now()
  }
  return undefined
}

interface Parsed429Info {
  retryAfterMs?: number
  modelId: string
  quotaExhausted?: boolean
  resetTime?: string
}

function parseRateLimit429(headers: Headers, errText: string, fallbackModelId: string): Parsed429Info {
  let retryAfterMs = parseRetryAfterHeaderMs(headers.get('retry-after'))
  let modelId = fallbackModelId
  let resetTime: string | undefined
  let hasQuotaExhausted = false
  let hasRateLimitExceeded = false
  let hasResourceExhausted = false

  const scanText = (text: string) => {
    if (/\bQUOTA_EXHAUSTED\b/i.test(text)) hasQuotaExhausted = true
    if (/\bRATE_LIMIT_EXCEEDED\b/i.test(text)) hasRateLimitExceeded = true
    if (/\bRESOURCE_EXHAUSTED\b/i.test(text)) hasResourceExhausted = true
  }

  scanText(errText)

  try {
    const parsed = JSON.parse(errText) as Record<string, unknown>
    const errObj = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>

    if (typeof errObj.status === 'string') scanText(errObj.status)
    if (typeof errObj.reason === 'string') scanText(errObj.reason)
    if (typeof errObj.message === 'string') scanText(errObj.message)

    if (typeof errObj.quotaResetTimeStamp === 'string' && errObj.quotaResetTimeStamp.trim()) {
      resetTime = errObj.quotaResetTimeStamp.trim()
    } else if (typeof errObj.resetTime === 'string' && errObj.resetTime.trim()) {
      resetTime = errObj.resetTime.trim()
    }

    if (retryAfterMs === undefined) {
      retryAfterMs = parseDurationStringMs(errObj.retryDelay) ?? parseDurationStringMs(errObj.quotaResetDelay)
    }

    const details = Array.isArray(errObj.details) ? errObj.details : []
    for (const item of details) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      if (typeof d.reason === 'string') scanText(d.reason)
      if (retryAfterMs === undefined) {
        retryAfterMs = parseDurationStringMs(d.retryDelay) ?? parseDurationStringMs(d.quotaResetDelay)
      }
      if (!resetTime) {
        if (typeof d.quotaResetTimeStamp === 'string' && d.quotaResetTimeStamp.trim()) {
          resetTime = d.quotaResetTimeStamp.trim()
        } else if (typeof d.resetTime === 'string' && d.resetTime.trim()) {
          resetTime = d.resetTime.trim()
        }
      }
      if (d.metadata && typeof d.metadata === 'object') {
        const meta = d.metadata as Record<string, unknown>
        if (typeof meta.model === 'string' && meta.model.trim()) {
          modelId = meta.model.trim()
        }
        if (!resetTime) {
          if (typeof meta.quotaResetTimeStamp === 'string' && meta.quotaResetTimeStamp.trim()) {
            resetTime = meta.quotaResetTimeStamp.trim()
          } else if (typeof meta.resetTime === 'string' && meta.resetTime.trim()) {
            resetTime = meta.resetTime.trim()
          }
        }
        if (retryAfterMs === undefined) {
          retryAfterMs = parseDurationStringMs(meta.retryDelay) ?? parseDurationStringMs(meta.quotaResetDelay)
        }
      }
    }
  } catch {
    // Non-JSON 429 body; rely on header and regex scan above.
  }

  if (retryAfterMs === undefined && resetTime) {
    const parsedReset = Date.parse(resetTime)
    if (!Number.isNaN(parsedReset) && parsedReset > Date.now()) {
      retryAfterMs = parsedReset - Date.now()
    }
  }

  let quotaExhausted: boolean | undefined
  if (hasQuotaExhausted) {
    quotaExhausted = true
  } else if (hasRateLimitExceeded) {
    quotaExhausted = false
  } else if (hasResourceExhausted) {
    quotaExhausted = true
  }

  return { retryAfterMs, modelId, quotaExhausted, resetTime }
}

/**
 * A 403 whose text is a CREDENTIAL verdict (token revoked, bad key, disabled account): only those
 * belong on the `markAuthRequired` path. VALIDATION_REQUIRED / TOS_VIOLATION used to sit in this
 * regex and were the wrong verdict — the credential is fine, the account is walled by Google
 * until browser verification (or an appeal), and re-authenticating cannot lift it. They are
 * parsed by `parseUpstreamError` and routed to `markAccountBlocked` instead.
 */
function isAuthLevel403(errText: string): boolean {
  return /invalid_grant|UNAUTHENTICATED|API_KEY_INVALID|CREDENTIALS_INVALID|ACCOUNT_DISABLED/i.test(
    errText,
  )
}

function looksTextual(head: string): boolean {
  if (head === '') return true
  let suspicious = 0
  const n = Math.min(head.length, 2000)
  for (let i = 0; i < n; i++) {
    const c = head.charCodeAt(i)
    if (c === 0 || (c < 9 && c !== 0) || (c > 13 && c < 32)) suspicious++
  }
  return suspicious / n < 0.05
}

export async function inlineFiles(
  prompt: string,
  paths: readonly string[],
  cwd: string,
): Promise<string> {
  if (paths.length === 0) return prompt
  const sections: string[] = []
  for (const raw of paths) {
    const p = isAbsolute(raw) ? raw : resolve(cwd, raw)
    let note = ''
    let body = ''
    try {
      const buf = await readFile(p)
      if (!looksTextual(buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8'))) {
        note = '(skipped: binary file)'
      } else if (buf.byteLength > INLINE_MAX_BYTES) {
        note = '(truncated to the first ' + INLINE_MAX_BYTES + ' bytes)'
        body = buf.subarray(0, INLINE_MAX_BYTES).toString('utf8')
      } else {
        body = buf.toString('utf8')
      }
    } catch {
      note = '(skipped: unreadable - ' + raw + ')'
    }
    sections.push('--- file: ' + p + ' ' + note + ' ---' + '\n' + body)
  }
  return prompt + '\n\n' + sections.join('\n\n')
}

export interface OneShotResult {
  ok: boolean
  text: string
  conversationId: string | null
  error?: string
  durationMs: number
}

export interface OneShotDeps {
  cfg: () => CoreConfig
  pool?: AccountPoolManager
  quota?: QuotaService
  endpointCandidates?: string[]
}

export async function runAgyOnce(
  deps: OneShotDeps,
  req: {
    prompt: string
    system?: string
    model?: string
    effort?: string
    mode?: string
    timeoutMs?: number
    signal?: AbortSignal
    readPaths?: readonly string[]
    schema?: unknown
  },
): Promise<OneShotResult> {
  const startTime = Date.now()
  const cfg = deps.cfg()
  const timeoutMs = req.timeoutMs ?? cfg.timeoutMs ?? 600_000
  const abortController = new AbortController()
  const timeoutTimer = setTimeout(() => abortController.abort(), timeoutMs)

  if (req.signal) {
    req.signal.addEventListener('abort', () => abortController.abort())
  }

  try {
    const requestedModel = req.model || cfg.defaultModel || 'gemini-3.7-flash'
    const wireModel = getAntigravityRequestModelId(requestedModel, req.effort)
    const isClaude = wireModel.startsWith('claude-')
    const maxTokens = getMaxOutputTokens(requestedModel, wireModel)
    const thinkingConfig = getThinkingConfig(wireModel, req.effort)

    let prompt = req.prompt
    if (req.readPaths && req.readPaths.length > 0) {
      prompt = await inlineFiles(prompt, req.readPaths, process.cwd())
    }

    const family = modelFamilyOf(wireModel)
    // Ask for an account entitled to THIS wire model: without the model argument the pool hands
    // the request to an account that cannot serve it and the turn ends in a needless 403.
    const account = deps.pool?.selectAccount(family, wireModel)
    const accountId = account?.id || 'acc_default'

    let token: string | null = null
    if (process.env.ANTIGRAVITY_TOKEN?.trim()) {
      token = process.env.ANTIGRAVITY_TOKEN.trim()
    } else if (deps.quota && account) {
      token = await deps.quota.getValidAccessToken(account)
    } else if (deps.pool) {
      token = deps.pool.getMemoryToken(accountId)
    }

    if (!token) {
      // Two different faults land here, and the pool can tell them apart. When every account is
      // signed in but each one's model list excludes this wire model, the verdict is
      // `model_not_available`: re-authenticating fixes nothing, and no request was ever sent, so
      // reporting it as an auth failure points the user at a sign-in they do not need.
      const status = deps.pool?.getFamilyStatus(family, wireModel)
      if (status?.suppressed && status.reason === 'model_not_available') {
        return {
          ok: false,
          text: '',
          conversationId: null,
          error:
            `No signed-in CloudCode Link account serves ${wireModel}: every account's model list ` +
            `excludes it, and no request was sent. Choose a model your accounts actually serve.`,
          durationMs: Date.now() - startTime,
        }
      }
      return {
        ok: false,
        text: '',
        conversationId: null,
        error: 'No authenticated CloudCode Link account available.',
        durationMs: Date.now() - startTime,
      }
    }

    const proxyUrl = account?.proxyUrl
    const hasCustomConfigEndpoints =
      cfg.endpointCandidates &&
      cfg.endpointCandidates.length > 0 &&
      (cfg.endpointCandidates.length !== DEFAULT_ENDPOINT_CANDIDATES.length ||
        cfg.endpointCandidates.some((ep, idx) => ep !== DEFAULT_ENDPOINT_CANDIDATES[idx]))
    const endpoints = deps.endpointCandidates?.length
      ? deps.endpointCandidates
      : cfg.baseUrl?.trim()
        ? endpointCandidates(cfg.baseUrl)
        : hasCustomConfigEndpoints
          ? [...cfg.endpointCandidates!]
          : undefined
    const envelope = antigravityRequestEnvelope(wireModel, isClaude)
    const projectId = await ensureProject(
      token,
      account?.alias || account?.id || 'antigravity-default',
      proxyUrl,
      endpoints,
    )

    const systemText = req.system?.trim()
    const requestBody: AntigravityGenerateRequest = {
      project: projectId,
      requestId: envelope.requestId,
      request: {
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }],
          },
        ],
        ...(systemText ? { systemInstruction: { role: 'user', parts: [{ text: systemText }] } } : {}),
        generationConfig: {
          ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
        sessionId: envelope.sessionId,
        labels: envelope.labels,
      },
      model: wireModel,
      userAgent: envelope.userAgent,
      requestType: envelope.requestType,
    }

    const streamResult = await streamGenerateContent(
      token,
      requestBody,
      abortController.signal,
      proxyUrl,
      endpoints,
    )

    if (!streamResult.response.ok) {
      const status = streamResult.response.status
      const errText = await streamResult.response.text().catch(() => '')
      // 403 splits three ways: account-level block (verification wall / ToS), credential verdict,
      // or model-level refusal. Parsed once here; the verdict drives both the pool mutation and
      // the error sentence the user reads.
      const parsed403 = status === 403 ? parseUpstreamError(errText) : undefined
      if (deps.pool && account) {
        if (status === 429) {
          const info = parseRateLimit429(streamResult.response.headers, errText, wireModel)
          deps.pool.recordFailure(account.id, family, 'rate_limited', info.retryAfterMs, {
            modelId: info.modelId,
            quotaExhausted: info.quotaExhausted,
            resetTime: info.resetTime,
            failureKind: 'rate_limit',
          })
        } else if (status === 401) {
          deps.pool.markAuthRequired(account.id, `Auth failed (401): ${errText}`)
        } else if (status === 403) {
          if (parsed403?.accountBlock) {
            // Never markAuthRequired (re-auth cannot lift the wall) and never a model quarantine
            // (the wall covers every model): record it as an account-level block.
            deps.pool.markAccountBlocked(account.id, {
              kind: parsed403.accountBlock.kind,
              ...(parsed403.accountBlock.message ? { message: parsed403.accountBlock.message } : {}),
              ...(parsed403.accountBlock.url ? { url: parsed403.accountBlock.url } : {}),
            })
          } else if (isAuthLevel403(errText)) {
            deps.pool.markAuthRequired(account.id, `Auth failed (403): ${errText}`)
          } else {
            deps.pool.recordModelUnsupported(account.id, family, wireModel, `HTTP 403: ${errText}`)
          }
        }
      }
      if (parsed403?.accountBlock) {
        // Keep the real upstream text, but lead with the actionable sentence instead of a bare
        // "API error" that reads like a credential problem.
        return {
          ok: false,
          text: '',
          conversationId: null,
          error: `${describeAccountBlock(parsed403.accountBlock)} Upstream error HTTP 403: ${errText}`,
          durationMs: Date.now() - startTime,
        }
      }
      return {
        ok: false,
        text: '',
        conversationId: null,
        error: `CloudCode API error HTTP ${status}: ${errText}`,
        durationMs: Date.now() - startTime,
      }
    }

    let fullText = ''
    for await (const chunk of mapSseStreamToChunks(streamResult.response, abortController.signal)) {
      if (chunk.type === 'text-delta') {
        fullText += chunk.text
      } else if (chunk.type === 'finish') {
        const finishReason = (chunk as { reason?: { kind?: string; failure?: { message?: string } } }).reason
        if (finishReason?.kind === 'error') {
          const errMsg = finishReason.failure?.message || 'Stream error'
          if (deps.pool && account) {
            if (looksLikeRateLimit(errMsg)) {
              deps.pool.recordFailure(account.id, family, 'rate_limited', undefined, {
                modelId: wireModel,
                quotaExhausted: /QUOTA_EXHAUSTED|quota/i.test(errMsg),
                failureKind: 'rate_limit',
              })
            } else {
              deps.pool.recordFailure(account.id, family, errMsg, undefined, {
                modelId: wireModel,
              })
            }
          }
          return {
            ok: false,
            text: fullText,
            conversationId: null,
            error: errMsg,
            durationMs: Date.now() - startTime,
          }
        }
      }
    }

    if (deps.pool && account) {
      deps.pool.recordSuccess(account.id, family, wireModel)
    }

    return {
      ok: true,
      text: fullText,
      conversationId: null,
      durationMs: Date.now() - startTime,
    }
  } catch (err: unknown) {
    return {
      ok: false,
      text: '',
      conversationId: null,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startTime,
    }
  } finally {
    clearTimeout(timeoutTimer)
  }
}
