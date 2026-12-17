// HTTP/2 gRPC client for Google Gemini App (Robin / AGSA) service.

import http2 from 'node:http2'
import type { StreamChunk } from '../types/protocol.ts'
import {
  ROBIN_DEFAULT_ENDPOINT,
  ROBIN_FALLBACK_ENDPOINT,
  ROBIN_PROCESS_QUERY_METHOD,
  ROBIN_DEFAULT_USER_AGENT,
  ROBIN_API_CLIENT,
  GeminiAppError,
  type GeminiAppAccount,
  type GeminiAppConfig,
  type ProcessQueryRequest,
  type ProcessQueryResponse,
} from './types.ts'
import {
  encodeProcessQueryFrames,
  decodeProcessQueryResponse,
  encodeGrpcFrame,
  decodeGrpcFrames,
} from './proto.ts'
import { parseRobinGrpcFramesToChunks, mapRobinResponsesToChunks } from './stream-mapper.ts'
import { resolveGeminiAppToken, formatGeminiAppAuthGuidance } from './auth.ts'
import type { GeminiAppPoolManager } from './pool.ts'

export { GeminiAppError } from './types.ts'

/** Chunk types that count as "content has been emitted" for rotation decisions. */
const CONTENT_CHUNK_TYPES = new Set([
  'content-block-start',
  'content-block-delta',
  'text-delta',
  'reasoning-delta',
  'block-start',
])

type PreContentFailureKind = 'rate_limit' | 'auth' | 'terms' | 'generic'

/**
 * Classify a pre-content failure so pool rotation knows how to quarantine the failing account:
 *  - rate_limit: transient quota pressure → short cooldown, move on
 *  - auth: credential rejected → one silent refresh attempt, then auth_required
 *  - terms: Google policy gate on an otherwise-valid credential (gRPC 9 FAILED_PRECONDITION,
 *    "please accept our terms of service") → auth_required until a human accepts the ToS
 *  - generic: any other pre-content failure → short cooldown, keep rotating
 */
function classifyPreContentFailure(code: string, message: string): PreContentFailureKind {
  if (code === 'RATE_LIMIT' || code === 'RESOURCE_EXHAUSTED') return 'rate_limit'
  if (code === 'AUTH_REQUIRED' || code === 'AUTH_ERROR' || code === 'UNAUTHENTICATED') {
    return 'auth'
  }
  if (code === 'FAILED_PRECONDITION' || /terms of service/i.test(message)) return 'terms'
  return 'generic'
}

export interface GeminiAppTransportResult {
  frames: AsyncIterable<Uint8Array>
  getTrailers?: () => Record<string, string | number | undefined>
}

export type GeminiAppTransport = (
  endpoint: string,
  headers: Record<string, string>,
  body: Uint8Array,
  signal?: AbortSignal,
) => Promise<GeminiAppTransportResult>

/**
 * Standard HTTP/2 gRPC transport connecting to robinfrontend-pa.googleapis.com.
 */
export async function defaultHttp2Transport(
  endpoint: string,
  headers: Record<string, string>,
  body: Uint8Array,
  signal?: AbortSignal,
): Promise<GeminiAppTransportResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new GeminiAppError('Request was aborted before connecting', 'ABORTED'))
    }

    let client: http2.ClientHttp2Session | null = null
    try {
      client = http2.connect(`https://${endpoint}:443`)
    } catch (err) {
      return reject(
        new GeminiAppError(
          `Failed to establish HTTP/2 connection to ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
          'CONNECTION_FAILED',
        ),
      )
    }

    client.on('error', (err) => {
      reject(
        new GeminiAppError(
          `HTTP/2 session error with ${endpoint}: ${err.message}`,
          'SESSION_ERROR',
        ),
      )
    })

    const req = client.request({
      ':method': 'POST',
      ':path': ROBIN_PROCESS_QUERY_METHOD,
      ':scheme': 'https',
      ':authority': endpoint,
      ...headers,
    })

    let buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
    const frameQueue: Uint8Array[] = []
    let notifyFrame: (() => void) | null = null
    let isStreamEnded = false
    let streamError: Error | null = null
    const trailers: Record<string, string | number | undefined> = {}

    const onAbort = () => {
      req.close(http2.constants.NGHTTP2_CANCEL)
      client?.close()
      streamError = new GeminiAppError('Request was aborted', 'ABORTED')
      if (notifyFrame) notifyFrame()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('response', (headers) => {
      const status = Number(headers[':status'] || 200)
      if (status !== 200) {
        let code = 'HTTP_ERROR'
        if (status === 401 || status === 403) code = 'AUTH_ERROR'
        else if (status === 429) code = 'RATE_LIMIT'
        streamError = new GeminiAppError(
          `Robin gRPC endpoint returned HTTP status ${status}`,
          code,
          status,
        )
        if (notifyFrame) notifyFrame()
      }
    })

    req.on('data', (chunk: Buffer) => {
      const chunkBytes = new Uint8Array(chunk)
      const combined = new Uint8Array(buffer.length + chunkBytes.length)
      combined.set(buffer, 0)
      combined.set(chunkBytes, buffer.length)

      try {
        const { frames, rest } = decodeGrpcFrames(combined)
        buffer = rest
        for (const frame of frames) {
          frameQueue.push(frame)
        }
        if (notifyFrame) {
          const fn = notifyFrame
          notifyFrame = null
          fn()
        }
      } catch (err) {
        streamError = err instanceof Error ? err : new Error(String(err))
        if (notifyFrame) notifyFrame()
      }
    })

    req.on('trailers', (hdrs) => {
      const grpcStatus = hdrs['grpc-status']
      const grpcMessage = hdrs['grpc-message']
      trailers['grpc-status'] = grpcStatus !== undefined ? Number(grpcStatus) : undefined
      trailers['grpc-message'] = typeof grpcMessage === 'string' ? grpcMessage : undefined

      if (grpcStatus !== undefined && Number(grpcStatus) !== 0) {
        const statusCode = Number(grpcStatus)
        let code = 'GRPC_ERROR'
        if (statusCode === 16) code = 'UNAUTHENTICATED'
        else if (statusCode === 8) code = 'RESOURCE_EXHAUSTED'
        else if (statusCode === 4) code = 'DEADLINE_EXCEEDED'
        // gRPC 9 FAILED_PRECONDITION is how Robin rejects accounts that have not accepted the
        // Gemini App terms of service; keep it distinct so rotation can mark it auth_required.
        else if (statusCode === 9) code = 'FAILED_PRECONDITION'
        else if (statusCode === 7) code = 'PERMISSION_DENIED'
        streamError = new GeminiAppError(
          `gRPC error (status ${statusCode}): ${grpcMessage || 'unknown error'}`,
          code,
          undefined,
          statusCode,
        )
        if (notifyFrame) notifyFrame()
      }
    })

    req.on('end', () => {
      isStreamEnded = true
      client?.close()
      signal?.removeEventListener('abort', onAbort)
      if (notifyFrame) {
        const fn = notifyFrame
        notifyFrame = null
        fn()
      }
    })

    req.on('error', (err) => {
      streamError = err
      client?.close()
      signal?.removeEventListener('abort', onAbort)
      if (notifyFrame) {
        const fn = notifyFrame
        notifyFrame = null
        fn()
      }
    })

    // Write body frame and end request stream
    req.write(body)
    req.end()

    async function* frameGenerator(): AsyncGenerator<Uint8Array, void, unknown> {
      while (true) {
        while (frameQueue.length > 0) {
          yield frameQueue.shift()!
        }
        if (streamError) {
          throw streamError
        }
        if (isStreamEnded) {
          break
        }
        await new Promise<void>((r) => {
          notifyFrame = r
        })
      }
    }

    resolve({
      frames: frameGenerator(),
      getTrailers: () => trailers,
    })
  })
}

export class GeminiAppClient {
  private readonly config: GeminiAppConfig
  private readonly transport: GeminiAppTransport
  private readonly pool?: GeminiAppPoolManager

  constructor(
    config: GeminiAppConfig = {},
    transport: GeminiAppTransport = defaultHttp2Transport,
    pool?: GeminiAppPoolManager,
  ) {
    this.config = config
    this.transport = transport
    this.pool = pool
  }

  private buildGrpcPayload(request: ProcessQueryRequest): Uint8Array {
    const requestFrames = encodeProcessQueryFrames(request).map((frame) => encodeGrpcFrame(frame))
    const totalLen = requestFrames.reduce((sum, f) => sum + f.length, 0)
    const grpcPayload = new Uint8Array(totalLen)
    let offset = 0
    for (const f of requestFrames) {
      grpcPayload.set(f, offset)
      offset += f.length
    }
    return grpcPayload
  }

  private async *executeWithToken(
    token: string,
    endpoint: string,
    grpcPayload: Uint8Array,
    signal?: AbortSignal,
    onFirstEmit?: () => void,
    onFullText?: (fullText: string) => void,
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/grpc',
      'grpc-accept-encoding': 'gzip',
      te: 'trailers',
      authorization: `Bearer ${token}`,
      'user-agent': ROBIN_DEFAULT_USER_AGENT,
      'x-goog-api-client': ROBIN_API_CLIENT,
    }

    let transportResult: GeminiAppTransportResult
    try {
      transportResult = await this.transport(endpoint, headers, grpcPayload, signal)
    } catch (err) {
      const isAbort = signal?.aborted
      yield {
        type: 'finish',
        reason: {
          kind: isAbort ? 'aborted' : 'error',
          failure: {
            code: err instanceof GeminiAppError ? err.code : 'CONNECTION_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        },
      }
      return
    }

    if (!onFullText) {
      yield* parseRobinGrpcFramesToChunks(transportResult.frames, signal, onFirstEmit)
      return
    }

    const reportFullText = onFullText
    async function* decodeFrames(): AsyncGenerator<ProcessQueryResponse, void, unknown> {
      for await (const frame of transportResult.frames) {
        if (signal?.aborted) return
        let decoded: ProcessQueryResponse
        try {
          decoded = decodeProcessQueryResponse(frame)
        } catch (err) {
          throw new Error(
            `Failed to decode Gemini App Protobuf frame: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        const fullText = decoded.chatHistoryOutput?.fullText
        if (fullText) {
          reportFullText(fullText)
        }
        yield decoded
      }
    }

    yield* mapRobinResponsesToChunks(decodeFrames(), signal, onFirstEmit)
  }

  /**
   * True when at least one pooled account has no live accessToken (expired or missing).
   * This is the credential-unusable signal that justifies the one-shot on-demand refresh:
   * even an account holding a masterToken counts as unusable once its accessToken is expired,
   * because its silent-refresh path (ensureValidToken -> GMS exchange) is exactly the path
   * that has proven unreliable. Accounts merely cooling down still hold live tokens, so a
   * cooldown-only pool never triggers the hook — those accounts recover on their own.
   * Inspects only listAccounts(), which every pool implementation (including test doubles)
   * provides.
   */
  private poolHasUnusableCredentialAccount(): boolean {
    const pool = this.pool
    if (!pool) return false
    const now = Date.now()
    return pool.listAccounts().some((a) => {
      const live = Boolean(a.accessToken) && (a.expiresAt === undefined || a.expiresAt > now)
      return !live
    })
  }

  /**
   * Invoke the pool's on-demand credential refresh hook once. Tolerates pools/mocks without
   * the method, and contains any error as "not refreshed" so the request path never breaks.
   */
  private async tryRefreshPoolCredentials(): Promise<boolean> {
    const pool = this.pool
    if (!pool) return false
    const refreshCredentials = pool.refreshCredentials
    if (typeof refreshCredentials !== 'function') return false
    try {
      return await refreshCredentials.call(pool)
    } catch {
      // A failing refresh must not break the request: report it as "not refreshed".
      return false
    }
  }

  /**
   * Primary streaming method: executes ProcessQuery gRPC call and streams StreamChunks.
   */
  async *streamProcessQuery(
    request: ProcessQueryRequest,
    signal?: AbortSignal,
    onFirstEmit?: () => void,
    onFullText?: (fullText: string) => void,
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const endpoint = this.config.endpoint || ROBIN_DEFAULT_ENDPOINT
    const grpcPayload = this.buildGrpcPayload(request)

    if (this.pool && this.pool.listAccounts().length > 0) {
      // Rotation runs in at most two passes: the initial one, plus a single re-run after a
      // successful on-demand credential refresh. The refresh is only attempted when a pass
      // never reached the transport and the pool state is credential-related (no account
      // holds a live accessToken, or ensureValidToken itself failed) — a cooldown-only pool
      // never triggers it — and the two-pass bound makes an infinite loop impossible.
      let poolRefreshed = false
      for (let pass = 0; pass < 2; pass++) {
        const totalAccounts = this.pool.listAccounts().length
        const triedIds = new Set<string>()
        let lastFailure: { code: string; message: string } | null = null
        let attempts = 0
        // Whether this pass ever reached the transport for any account (i.e. some account
        // passed ensureValidToken). A pass that ends without a transport attempt failed
        // strictly before the network: either nothing was selectable (expired/missing
        // credentials, or everything cooling down) or ensureValidToken itself threw for
        // every selected account — both are credential-recovery situations the one-shot
        // refresh may address.
        let transportAttempted = false

        // Rotation budget is bounded by the pool size. selectAccount always hands back the
        // least-recently-used *unattempted, credential-usable* ready account (or null), so a
        // failing account can never stall the loop or get re-selected.
        while (attempts < totalAccounts) {
          const selected = this.pool.selectAccount(Date.now(), triedIds)
          if (!selected) break
          triedIds.add(selected.id)
          attempts++

          let account: GeminiAppAccount
          try {
            account = await this.pool.ensureValidToken(selected)
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            const code = err instanceof GeminiAppError ? err.code : 'AUTH_REQUIRED'
            const kind = classifyPreContentFailure(code, message)
            if (kind === 'auth' || kind === 'terms') {
              this.pool.markAuthRequired(selected.id, message)
            } else {
              this.pool.markCooldown(selected.id, message)
            }
            lastFailure = { code, message }
            continue
          }

          let refreshedOnce = false
          let keepStreaming = true
          while (keepStreaming) {
            let hasEmittedContent = false
            let retrySameAccount = false
            let switchNextAccount = false
            let terminalChunk: StreamChunk | null = null
            let terminalKind: 'stop' | 'aborted' | 'error' | null = null
            let terminalFailure: { code: string; message: string } | null = null

            // Any account that passed ensureValidToken counts as one transport attempt from
            // here on, even if the transport call itself fails immediately.
            transportAttempted = true
            try {
              for await (const chunk of this.executeWithToken(
                account.accessToken,
                endpoint,
                grpcPayload,
                signal,
                onFirstEmit,
                onFullText,
              )) {
                if (chunk.type === 'finish') {
                  const reason = (chunk as {
                    reason?: { kind?: string; failure?: { message?: string; code?: string } }
                  }).reason
                  if (reason?.kind === 'stop') {
                    terminalKind = 'stop'
                    terminalChunk = chunk
                    break
                  }
                  if (reason?.kind === 'aborted') {
                    terminalKind = 'aborted'
                    terminalChunk = chunk
                    break
                  }
                  if (reason?.kind === 'error') {
                    terminalKind = 'error'
                    terminalChunk = chunk
                    terminalFailure = {
                      code: reason.failure?.code || 'UNKNOWN_ERROR',
                      message: reason.failure?.message || 'Gemini App request failed',
                    }
                    break
                  }
                  // Unrecognized finish reason: pass it through and let the stream end.
                  yield chunk
                  continue
                }

                if (CONTENT_CHUNK_TYPES.has(chunk.type)) {
                  hasEmittedContent = true
                }
                yield chunk
              }
            } catch (err) {
              // Exceptions escaping the mapping pipeline (transport frame generator throws,
              // decode failures) are handled exactly like an error finish: classify and rotate.
              if (signal?.aborted || (err instanceof GeminiAppError && err.code === 'ABORTED')) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'aborted',
                    failure: {
                      message:
                        err instanceof Error ? err.message : 'Gemini App request was aborted',
                      code: 'ABORTED',
                    },
                  },
                }
                return
              }
              terminalKind = 'error'
              terminalFailure = {
                code: err instanceof GeminiAppError ? err.code : 'STREAM_EXCEPTION',
                message: err instanceof Error ? err.message : String(err),
              }
            }

            if (terminalKind === 'stop') {
              this.pool.markSuccess(account.id)
              if (terminalChunk) yield terminalChunk
              return
            }
            if (terminalKind === 'aborted') {
              if (terminalChunk) yield terminalChunk
              return
            }
            if (terminalKind === 'error' && terminalFailure) {
              const { code, message } = terminalFailure

              // Once content reached the caller we cannot silently retry on another account;
              // surface the error finish as-is. When the exception escaped the mapping pipeline
              // there is no mapped finish chunk (terminalChunk stays null): synthesize an error
              // finish from terminalFailure so the caller never sees a silently truncated stream.
              if (hasEmittedContent) {
                if (terminalChunk) {
                  yield terminalChunk
                } else if (terminalFailure) {
                  yield {
                    type: 'finish',
                    reason: {
                      kind: 'error',
                      failure: {
                        message: terminalFailure.message,
                        code: terminalFailure.code,
                      },
                    },
                  }
                }
                return
              }

              const kind = classifyPreContentFailure(code, message)

              if (kind === 'auth' && !refreshedOnce && account.masterToken) {
                refreshedOnce = true
                try {
                  account = await this.pool.forceRefreshAccount(account.id)
                  retrySameAccount = true
                } catch (refreshErr) {
                  const refreshMsg =
                    refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
                  lastFailure = { code: 'AUTH_REQUIRED', message: refreshMsg }
                  switchNextAccount = true
                }
              } else if (kind === 'rate_limit') {
                this.pool.markCooldown(account.id, message)
                lastFailure = { code, message }
                switchNextAccount = true
              } else if (kind === 'terms') {
                // Credential is valid but Google gates the account (e.g. unaccepted Gemini App
                // terms of service, gRPC 9). A short cooldown would just walk back into the same
                // wall, so quarantine as auth_required until a human acts.
                this.pool.markAuthRequired(
                  account.id,
                  `Account blocked by Google policy; accept the Gemini App terms of service to re-enable it: ${message}`,
                )
                lastFailure = { code, message }
                switchNextAccount = true
              } else if (kind === 'auth') {
                this.pool.markAuthRequired(account.id, message)
                lastFailure = { code, message }
                switchNextAccount = true
              } else {
                // Any other pre-content failure (connection error, mapping exception, unknown
                // code): cool the account down briefly so the remaining accounts get their turn.
                this.pool.markCooldown(account.id, message)
                lastFailure = { code, message }
                switchNextAccount = true
              }
            }

            if (retrySameAccount) {
              continue
            }
            if (switchNextAccount) {
              break
            }
            // Stream ended without a terminal chunk; nothing further to do for this account.
            return
          }
        }

        // This pass never reached the transport. The one-shot on-demand credential refresh is
        // allowed only in these pre-network states:
        //  - every candidate account lacks a live accessToken (expired/missing, even with a
        //    masterToken behind it) -> poolHasUnusableCredentialAccount();
        //  - or ensureValidToken failed for the selected accounts (lastFailure set, e.g. the
        //    silent GMS masterToken exchange was rejected with AUTH_REQUIRED).
        // A cooldown-only pool (live credentials, nothing selected, no failure) never triggers
        // the hook: those accounts recover on their own. Failures that already reached the
        // transport keep their lastFailure semantics and never trigger the refresh. On success
        // the whole rotation restarts once against the refreshed pool (fresh triedIds,
        // attempts, transportAttempted and budget, cleared lastFailure). poolRefreshed
        // guarantees the hook is invoked at most once, so this cannot loop.
        if (
          !transportAttempted &&
          !poolRefreshed &&
          (this.poolHasUnusableCredentialAccount() || lastFailure !== null)
        ) {
          poolRefreshed = true
          if (await this.tryRefreshPoolCredentials()) {
            continue
          }
        }

        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: lastFailure ?? {
              code: 'POOL_UNAVAILABLE',
              message:
                'All Gemini App pool accounts are unavailable (cooldown, auth_required, or missing usable credentials).',
            },
          },
        }
        return
      }
    }

    const token = await resolveGeminiAppToken(this.config)
    if (!token) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'AUTH_REQUIRED',
            message: formatGeminiAppAuthGuidance(),
          },
        },
      }
      return
    }

    yield* this.executeWithToken(token, endpoint, grpcPayload, signal, onFirstEmit, onFullText)
  }

  /**
   * Non-streaming convenience method: gathers all stream chunks and returns accumulated text.
   */
  async processQuery(
    request: ProcessQueryRequest,
    signal?: AbortSignal,
  ): Promise<{ text: string; response: ProcessQueryResponse }> {
    let accumulatedText = ''
    let latestFullText: string | null = null
    let lastError: Error | null = null

    for await (const chunk of this.streamProcessQuery(
      request,
      signal,
      undefined,
      (fullText) => {
        latestFullText = fullText
      },
    )) {
      if (chunk.type === 'text-delta') {
        accumulatedText += chunk.text
      } else if (chunk.type === 'finish') {
        const finish = chunk as { reason?: { kind?: string; failure?: { message?: string; code?: string } } }
        if (finish.reason?.kind === 'error') {
          lastError = new GeminiAppError(
            finish.reason.failure?.message || 'Gemini App request failed',
            finish.reason.failure?.code || 'UNKNOWN_ERROR',
          )
        }
      }
    }

    if (lastError) {
      throw lastError
    }

    const finalText = latestFullText ?? accumulatedText

    return {
      text: finalText,
      response: {
        chatHistoryOutput: {
          fullText: finalText,
          deltaText: '',
        },
      },
    }
  }
}
