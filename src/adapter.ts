import type {
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from './types/protocol.ts'
import {
  PROVIDER_ID,
  formatResetSentence,
  looksLikeAuthFailure,
  looksLikeRateLimit,
  parseResetDurationMs,
  type CoreConfig,
} from './types/config-types.ts'
import { modelFamilyOf, type ManagedAccount, type ModelFamily } from './types/pool-types.ts'
import type { AccountPoolManager, RecordFailureOptions } from './pool.ts'
import type { QuotaService } from './quota.ts'
import {
  defaultEffortFor,
  findEntry,
  getAntigravityRequestModelId,
  getInputModalitiesForModel,
  getMaxOutputTokens,
  getThinkingConfig,
  ModelCatalog,
  resolveModelSlug,
} from './models.ts'
import {
  antigravityRequestEnvelope,
  ensureProject,
  streamGenerateContent,
  type AntigravityGenerateRequest,
} from './client.ts'
import type { SessionStore } from './sessions.ts'
import { convertTools } from './schema-converter.ts'
import { convertRequest, type ImageReader } from './message-converter.ts'
import { mapSseStreamToChunks } from './sse-mapper.ts'
import { describeAccountBlock, parseUpstreamError } from './upstream-errors.ts'

export interface AgyAdapterDeps {
  getConfig: () => CoreConfig
  catalog: ModelCatalog
  pool?: AccountPoolManager
  quota?: QuotaService
  sessionStore?: SessionStore
  /** Shared semaphore for cross-session concurrency. */
  acquire?: () => Promise<() => void>
  log?: (msg: string) => void
  /** Last-run telemetry surfaced by /agy status. */
  onRun?: (info: { ok: boolean; code: string; durationMs: number; model: string }) => void
  /** Reads image bytes from storage. */
  readImage?: ImageReader
  /** Custom endpoints override if configured. */
  endpointCandidates?: string[]
}

export interface Parsed429Info {
  quotaExhausted: boolean
  retryAfterMs?: number
  resetTime?: string
}

function parseDurationStringMs(val: unknown): number | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  if (!trimmed) return undefined

  const msMatch = trimmed.match(/^(\d+(?:\.\d+)?)ms$/i)
  if (msMatch) {
    const ms = Math.ceil(parseFloat(msMatch[1]!))
    return ms > 0 ? ms : undefined
  }

  const hmsMatch = trimmed.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i)
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const h = parseInt(hmsMatch[1] || '0', 10)
    const m = parseInt(hmsMatch[2] || '0', 10)
    const s = parseFloat(hmsMatch[3] || '0')
    const total = Math.ceil((h * 3600 + m * 60 + s) * 1000)
    return total > 0 ? total : undefined
  }

  const numMatch = trimmed.match(/^\d+(?:\.\d+)?$/)
  if (numMatch) {
    const total = Math.ceil(parseFloat(trimmed) * 1000)
    return total > 0 ? total : undefined
  }

  return undefined
}

export function parse429Body(errText: string, retryAfterHeader?: string): Parsed429Info {
  let quotaExhausted = false
  let sawRateLimitExceeded = false
  let sawResourceExhausted = false
  let retryAfterMs: number | undefined
  let resetTime: string | undefined

  if (errText) {
    try {
      const parsed = JSON.parse(errText) as Record<string, unknown>
      const errObj = (parsed?.error && typeof parsed.error === 'object'
        ? parsed.error
        : parsed) as Record<string, unknown>

      if (errObj.status === 'RESOURCE_EXHAUSTED') {
        sawResourceExhausted = true
      }
      if (typeof errObj.resetTime === 'string' && errObj.resetTime.trim()) {
        resetTime = errObj.resetTime.trim()
      }
      if (typeof errObj.quotaResetTimeStamp === 'string' && errObj.quotaResetTimeStamp.trim()) {
        resetTime = errObj.quotaResetTimeStamp.trim()
      }
      if (errObj.retryDelay !== undefined) {
        retryAfterMs = parseDurationStringMs(errObj.retryDelay) ?? retryAfterMs
      }

      const details = Array.isArray(errObj.details)
        ? errObj.details
        : Array.isArray(parsed?.details)
          ? parsed.details
          : []

      for (const rawDetail of details) {
        if (!rawDetail || typeof rawDetail !== 'object') continue
        const detail = rawDetail as Record<string, unknown>
        if (detail.reason === 'QUOTA_EXHAUSTED') quotaExhausted = true
        if (detail.reason === 'RATE_LIMIT_EXCEEDED') sawRateLimitExceeded = true

        if (detail.retryDelay !== undefined) {
          retryAfterMs = parseDurationStringMs(detail.retryDelay) ?? retryAfterMs
        }
        if (typeof detail.quotaResetTimeStamp === 'string' && detail.quotaResetTimeStamp.trim()) {
          resetTime = detail.quotaResetTimeStamp.trim()
        }
        if (typeof detail.resetTime === 'string' && detail.resetTime.trim()) {
          resetTime = detail.resetTime.trim()
        }

        const meta = detail.metadata
        if (meta && typeof meta === 'object') {
          const m = meta as Record<string, unknown>
          if (typeof m.quotaResetTimeStamp === 'string' && m.quotaResetTimeStamp.trim()) {
            resetTime = m.quotaResetTimeStamp.trim()
          }
          if (typeof m.resetTime === 'string' && m.resetTime.trim()) {
            resetTime = m.resetTime.trim()
          }
          if (m.quotaResetDelay !== undefined) {
            retryAfterMs = parseDurationStringMs(m.quotaResetDelay) ?? retryAfterMs
          }
          if (m.retryDelay !== undefined) {
            retryAfterMs = parseDurationStringMs(m.retryDelay) ?? retryAfterMs
          }
        }
      }
    } catch {
      // Non-JSON error body; fall back to text heuristics below
    }

    if (!quotaExhausted && /\bQUOTA_EXHAUSTED\b/i.test(errText)) {
      quotaExhausted = true
    }
    if (!sawRateLimitExceeded && /\bRATE_LIMIT_EXCEEDED\b/i.test(errText)) {
      sawRateLimitExceeded = true
    }
    if (!sawResourceExhausted && /\bRESOURCE_EXHAUSTED\b/i.test(errText)) {
      sawResourceExhausted = true
    }
    if (!quotaExhausted && !sawRateLimitExceeded && sawResourceExhausted) {
      if (resetTime || /quota\s*(?:exhausted|exceeded|reached)/i.test(errText)) {
        quotaExhausted = true
      }
    }
  }

  if (retryAfterMs === undefined && resetTime) {
    const parsedTs = Date.parse(resetTime)
    if (!Number.isNaN(parsedTs) && parsedTs > Date.now()) {
      retryAfterMs = parsedTs - Date.now()
    }
  }

  if (retryAfterMs === undefined && retryAfterHeader) {
    const trimmed = retryAfterHeader.trim()
    if (/^\d+$/.test(trimmed)) {
      const sec = parseInt(trimmed, 10)
      if (sec > 0) retryAfterMs = sec * 1000
    } else {
      const parsedTs = Date.parse(trimmed)
      if (!Number.isNaN(parsedTs) && parsedTs > Date.now()) {
        retryAfterMs = parsedTs - Date.now()
        if (!resetTime) resetTime = new Date(parsedTs).toISOString()
      }
    }
  }

  if (retryAfterMs === undefined && errText) {
    retryAfterMs = parseResetDurationMs(errText)
  }

  return { quotaExhausted, retryAfterMs, resetTime }
}

export class AgyAdapter {
  private readonly deps: AgyAdapterDeps

  constructor(deps: AgyAdapterDeps) {
    this.deps = deps
  }

  // 宿主走 src/host/adapter.ts；此处仅测试副本。
  providerInfo(provider: string): { id: string; name: string } {
    return {
      id: provider,
      name: 'CloudCode Link',
    }
  }

  async listModels(provider = 'antigravity'): Promise<readonly LlmModelInfo[]> {
    await this.deps.catalog.refreshIfNeeded()
    const cat = this.deps.catalog.get()
    return cat.models.map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      inputModalities: m.inputModalities ?? getInputModalitiesForModel(m.id),
    }))
  }

  async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const cfg = this.deps.getConfig()
    const cat = this.deps.catalog.get()
    const entry = findEntry(cat, model)
    const wireModel = resolveModelSlug(model)
    const isClaude = wireModel.startsWith('claude-')
    const isGptOss = wireModel.startsWith('gpt-oss-')

    const contextWindow =
      isClaude || isGptOss
        ? 200_000
        : wireModel.startsWith('gemini-') ||
            wireModel.includes('3.5') ||
            wireModel.includes('3.6') ||
            wireModel.includes('3.7') ||
            wireModel.includes('3.8')
          ? 1_048_576
          : 1_048_576
    const maxTokens = getMaxOutputTokens(model, wireModel)
    const inputModalities = entry?.inputModalities ?? getInputModalitiesForModel(wireModel)

    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry ? entry.name : model,
      inputModalities,
      context: { contextWindow },
      defaultMaxTokens: maxTokens,
    }

    if (entry?.efforts && entry.efforts.length > 0) {
      const validDef = defaultEffortFor(entry, cfg)
      return {
        ...resolved,
        reasoning: {
          efforts: entry.efforts.map((eff) => ({
            id: eff as never,
            name: eff,
          })),
          ...(validDef ? { defaultEffort: validDef as never } : {}),
        },
      }
    }
    return resolved
  }

  /**
   * Bind exact model metadata and dispatch to ONE adapter generation.
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }> {
    const modelInfo = await this.resolveModel(provider, model, signal)
    return {
      model: modelInfo,
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Main streaming entry point: maps GenerateOptions into CloudCode direct API stream.
   * Supports pre-emission silent account failover on 429 / auth errors.
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const startTime = Date.now()
    const releaseGlobal = this.deps.acquire ? await this.deps.acquire() : null

    try {
      const wireModel = getAntigravityRequestModelId(options.model, options.reasoningEffort)
      const isClaude = wireModel.startsWith('claude-')
      const family = modelFamilyOf(wireModel)
      const maxTokens = options.maxTokens ?? getMaxOutputTokens(options.model, wireModel)
      const thinkingConfig = getThinkingConfig(wireModel, options.reasoningEffort)

      const convertedTools = convertTools(options.tools)
      // One projection per request: it carries the system instruction (DSH v4
      // delivers the loop's prompt as a system message) and every mapping loss.
      const projection = await convertRequest(options.messages, {
        readImage: this.deps.readImage,
        runtimeModel: wireModel,
        system: options.system,
      })
      const contents = projection.contents
      for (const warning of projection.warnings) {
        this.deps.log?.(`cloudcode message mapping: ${warning}`)
      }

      // Session management & session affinity (FR-01, FR-02)
      const rawSessionId = options.sessionId ? String(options.sessionId) : undefined
      let trajectoryId: string | undefined
      let cascadeId: string | undefined
      let step: number | undefined
      let boundAccountId: string | undefined

      if (rawSessionId && this.deps.sessionStore) {
        const next = this.deps.sessionStore.nextStep(rawSessionId)
        step = next.step
        trajectoryId = next.trajectoryId
        cascadeId = next.cascadeId
        boundAccountId = this.deps.sessionStore.getBoundAccount(rawSessionId)
      }

      let hasEmitted = false
      const maxAttempts = Math.max(1, this.deps.pool ? this.deps.pool.getAccounts().length : 1)
      let attempt = 0
      const triedAccountIds = new Set<string>()

      while (attempt < maxAttempts) {
        attempt++

        // 1. Select account (Priority arbitration: Pin > Session Affinity > Sticky Sequential)
        let account: ManagedAccount | null = null
        if (this.deps.pool) {
          // Priority 1: Pin Lock takes absolute precedence if healthy and not tried
          const pinned = this.deps.pool.getPinnedAccount()
          if (pinned && !triedAccountIds.has(pinned.id) && this.deps.pool.isAccountHealthy(pinned, family)) {
            account = pinned
          }

          // Priority 2: Session Affinity
          if (!account && boundAccountId && !triedAccountIds.has(boundAccountId)) {
            const boundAcc = this.deps.pool.getAccount(boundAccountId)
            if (boundAcc && this.deps.pool.isAccountHealthy(boundAcc, family)) {
              account = boundAcc
            }
          }

          // Priority 3: Sticky Sequential / Pool selection
          if (!account) {
            account = this.deps.pool.selectAccount(family)
          }

          // Failover candidate: if chosen account was already tried in this turn
          if (account && triedAccountIds.has(account.id)) {
            const alt = this.deps.pool
              .getAccounts()
              .find((a) => !triedAccountIds.has(a.id) && this.deps.pool!.isAccountHealthy(a, family))
            account = alt ?? null
          }
        }

        // Record affinity binding on selected account
        if (rawSessionId && this.deps.sessionStore && account) {
          this.deps.sessionStore.bindAccount(rawSessionId, account.id)
        }

        // If pool is present and no candidate account is available (and no env token override)
        if (!account && this.deps.pool && !process.env.ANTIGRAVITY_TOKEN?.trim()) {
          const status = this.deps.pool.getFamilyStatus(family)
          if (status.suppressed) {
            const resetMsg = formatResetSentence(status)
            const suppressedMsg =
              status.reason === 'rate_limited'
                ? `Antigravity rate limited for model family '${family}'.${resetMsg}`
                : `Antigravity quota exhausted for model family '${family}'.${resetMsg}`
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: suppressedMsg,
                  code: 'RATE_LIMIT',
                },
              },
            }
            return
          }
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: 'No authenticated Antigravity account available. Please sign in via /agy auth.',
                code: 'AUTH_REQUIRED',
              },
            },
          }
          return
        }

        const accountId = account ? account.id : 'acc_default'
        triedAccountIds.add(accountId)

        // 2. Acquire per-account concurrency semaphore if pool is present
        let releaseAccount: (() => void) | null = null
        if (this.deps.pool && account) {
          releaseAccount = await this.deps.pool.acquireAccount(account.id, 3)
        }

        try {
          // 3. Resolve valid access token
          let token: string | null = null
          if (process.env.ANTIGRAVITY_TOKEN?.trim()) {
            token = process.env.ANTIGRAVITY_TOKEN.trim()
          } else if (this.deps.quota && account) {
            token = await this.deps.quota.getValidAccessToken(account)
          } else if (this.deps.pool) {
            token = this.deps.pool.getMemoryToken(accountId)
          }

          if (!token) {
            if (this.deps.pool && account) {
              this.deps.pool.markAuthRequired(account.id, 'No valid access token or refresh failed')
            }
            if (!hasEmitted && attempt < maxAttempts) {
              continue
            }
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: 'No authenticated Antigravity account available. Please sign in via /agy auth.',
                  code: 'AUTH_REQUIRED',
                },
              },
            }
            return
          }

          // 4. Ensure project ID & build request envelope
          const proxyUrl = account?.proxyUrl
          const customEndpoints = this.deps.endpointCandidates
          const envelope = antigravityRequestEnvelope(wireModel, isClaude, {
            sessionId: rawSessionId,
            trajectoryId,
            cascadeId,
            step,
          })
          const projectId = await ensureProject(
            token,
            account?.alias || account?.id || 'antigravity-default',
            proxyUrl,
            customEndpoints,
          )

          const requestBody: AntigravityGenerateRequest = {
            project: projectId,
            requestId: envelope.requestId,
            request: {
              contents,
              ...(projection.systemInstruction
                ? { systemInstruction: projection.systemInstruction }
                : {}),
              generationConfig: {
                ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
                ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
                ...(thinkingConfig ? { thinkingConfig } : {}),
              },
              ...(convertedTools ? { tools: convertedTools } : {}),
              sessionId: envelope.sessionId,
              labels: envelope.labels,
            },
            model: wireModel,
            userAgent: envelope.userAgent,
            requestType: envelope.requestType,
          }

          // 5. Connect and stream
          let res: Response
          try {
            const streamResult = await streamGenerateContent(
              token,
              requestBody,
              options.signal,
              proxyUrl,
              customEndpoints,
            )
            res = streamResult.response
          } catch (err: unknown) {
            if (!hasEmitted && attempt < maxAttempts) {
              this.deps.log?.(`CloudCode connection error on account ${accountId}: ${String(err)}, trying next`)
              continue
            }
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: `Google CloudCode connection error: ${err instanceof Error ? err.message : String(err)}`,
                  code: 'CONNECT_ERROR',
                },
              },
            }
            return
          }

          // 6. Handle HTTP response status
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            if (res.status === 429) {
              const resetHeader = res.headers.get('retry-after') || undefined
              const { quotaExhausted, retryAfterMs, resetTime } = parse429Body(errText, resetHeader)
              if (this.deps.pool && account) {
                const pool = this.deps.pool as AccountPoolManager & {
                  recordFailure(
                    id: string,
                    family: ModelFamily,
                    reason: string,
                    retryAfterMs?: number | string,
                    opts?: RecordFailureOptions,
                  ): void
                }
                pool.recordFailure(account.id, family, 'rate_limited', retryAfterMs, {
                  modelId: wireModel,
                  quotaExhausted,
                  resetTime,
                  failureKind: 'rate_limit',
                })
              }
              if (!hasEmitted && attempt < maxAttempts) {
                this.deps.log?.(`Rate limited (429) on ${accountId}, switching accounts...`)
                continue
              }
            } else if (res.status === 401) {
              // 401 IS a credential verdict: this account really does need `/ccl auth` again.
              if (this.deps.pool && account) {
                this.deps.pool.markAuthRequired(account.id, `Auth failed (401): ${errText}`)
              }
              if (!hasEmitted && attempt < maxAttempts) {
                continue
              }
            } else if (res.status === 403) {
              // 403 splits three ways, same as the host adapter: account-level block (verification
              // wall / ToS — mark the ACCOUNT, keep failing over), credential verdict (re-auth),
              // or model-level refusal (quarantine the model, keep the account schedulable).
              const parsed403 = parseUpstreamError(errText)
              const blocked = parsed403.accountBlock
              if (this.deps.pool && account) {
                if (blocked) {
                  this.deps.pool.markAccountBlocked(account.id, {
                    kind: blocked.kind,
                    ...(blocked.message ? { message: blocked.message } : {}),
                    ...(blocked.url ? { url: blocked.url } : {}),
                  })
                } else if (/invalid_grant|UNAUTHENTICATED|API_KEY_INVALID|CREDENTIALS_INVALID|ACCOUNT_DISABLED/i.test(errText)) {
                  this.deps.pool.markAuthRequired(account.id, `Auth failed (403): ${errText}`)
                } else {
                  this.deps.pool.recordModelUnsupported(
                    account.id,
                    family,
                    wireModel,
                    `HTTP 403: ${errText || 'forbidden'}`,
                  )
                }
              }
              if (blocked) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: {
                      message: `${describeAccountBlock(blocked)} Upstream error HTTP 403: ${errText}`,
                      code: blocked.kind === 'validation_required' ? 'ACCOUNT_VALIDATION_REQUIRED' : 'ACCOUNT_TOS_VIOLATION',
                    },
                  },
                }
                return
              }
              if (!hasEmitted && attempt < maxAttempts) {
                continue
              }
            }

            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: `Google CloudCode API error HTTP ${res.status}: ${errText}`,
                  code: res.status === 429 ? 'RATE_LIMIT' : 'API_ERROR',
                },
              },
            }
            return
          }

          // 7. Consume SSE chunks
          let runOk = true
          let streamFailure: { message?: string; code?: string } | undefined
          for await (const chunk of mapSseStreamToChunks(res, options.signal, () => {
            hasEmitted = true
          })) {
            yield chunk
            if (chunk.type === 'finish') {
              const finishReason = (
                chunk as { reason?: { kind?: string; failure?: { message?: string; code?: string } } }
              ).reason
              if (finishReason?.kind === 'error') {
                runOk = false
                streamFailure = finishReason.failure
              }
            }
          }

          if (runOk) {
            if (this.deps.pool && account) {
              this.deps.pool.recordSuccess(account.id, family)
            }
            this.deps.onRun?.({
              ok: true,
              code: 'OK',
              durationMs: Date.now() - startTime,
              model: wireModel,
            })
          } else {
            if (this.deps.pool && account) {
              const errMsg = streamFailure?.message || ''
              const errCode = streamFailure?.code || ''
              if (looksLikeAuthFailure(errMsg) || errCode === 'AUTH_REQUIRED' || errCode === 'AUTH') {
                this.deps.pool.markAuthRequired(account.id, errMsg || 'Auth failed in SSE stream')
              } else if (
                looksLikeRateLimit(errMsg) ||
                errCode === 'RATE_LIMIT' ||
                errCode === 'QUOTA_EXHAUSTED'
              ) {
                const { quotaExhausted, retryAfterMs, resetTime } = parse429Body(errMsg)
                const pool = this.deps.pool as AccountPoolManager & {
                  recordFailure(
                    id: string,
                    family: ModelFamily,
                    reason: string,
                    retryAfterMs?: number | string,
                    opts?: RecordFailureOptions,
                  ): void
                }
                pool.recordFailure(account.id, family, 'rate_limited', retryAfterMs, {
                  modelId: wireModel,
                  quotaExhausted,
                  resetTime,
                  failureKind: 'rate_limit',
                })
              }
            }
            this.deps.onRun?.({
              ok: false,
              code: 'STREAM_ERROR',
              durationMs: Date.now() - startTime,
              model: wireModel,
            })
          }

          // Successful turn completed
          return
        } finally {
          if (releaseAccount) releaseAccount()
        }
      }

      // If loop exhausted with no emit
      if (!hasEmitted) {
        if (this.deps.pool) {
          const status = this.deps.pool.getFamilyStatus(family)
          if (status.suppressed) {
            const resetMsg = formatResetSentence(status)
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  message: `Antigravity quota exhausted for model family '${family}'.${resetMsg}`,
                  code: 'RATE_LIMIT',
                },
              },
            }
            return
          }
        }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: 'All available Antigravity accounts are exhausted or in cooldown.',
              code: 'ACCOUNTS_EXHAUSTED',
            },
          },
        }
      }
    } finally {
      if (releaseGlobal) releaseGlobal()
    }
  }
}
