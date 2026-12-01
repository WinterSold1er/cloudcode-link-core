// Proxy-aware HTTP client for Google endpoints using undici.request().
//
// Uses undici.request() instead of undici.fetch() so we have full control over
// outgoing headers (no fetch-injected `accept`, `accept-language`,
// `sec-fetch-mode`, `user-agent`, or `accept-encoding: gzip, deflate`).
//
// Verified against undici@8.10.2:
// - `undici.request()` does not inject any default `accept`, `accept-language`,
//   `sec-fetch-mode`, `accept-encoding`, or `user-agent` headers.
// - `EnvHttpProxyAgent` and `ProxyAgent` pass options to `buildConnector()`,
//   where `allowH2` defaults to `true` (ALPN `['http/1.1', 'h2']`). `ProxyAgent`
//   uses `allowH2: false` for plain HTTP forwarding and `allowH2` (default true)
//   for tunneled HTTPS endpoints, so keeping default `allowH2` preserves both
//   HTTP/1.1 proxy tunnels and HTTP/2 TLS connections safely.
// - `undici.request()` does not follow redirects on its own; composing
//   `interceptors.redirect({ maxRedirections: 20 })` on the dispatchers
//   enables standard redirect handling (and honours `init.redirect`).

import { pipeline, Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { existsSync, appendFileSync } from 'node:fs'
import {
  EnvHttpProxyAgent,
  ProxyAgent,
  interceptors,
  request as undiciRequest,
  type Dispatcher,
} from 'undici'

const DEFAULT_MAX_REDIRECTIONS = 20

const envAgent: Dispatcher = new EnvHttpProxyAgent().compose(
  interceptors.redirect({ maxRedirections: DEFAULT_MAX_REDIRECTIONS }),
)
const perProxyAgents = new Map<string, Dispatcher>()

function agentFor(proxyUrl?: string): Dispatcher {
  const resolved = resolveProxyUrl(proxyUrl)
  if (resolved) {
    let agent = perProxyAgents.get(resolved)
    if (!agent) {
      agent = new ProxyAgent(resolved).compose(
        interceptors.redirect({ maxRedirections: DEFAULT_MAX_REDIRECTIONS }),
      )
      perProxyAgents.set(resolved, agent)
    }
    return agent
  }
  return envAgent
}

/**
 * Resolve which proxy a request should use, in precedence order:
 * per-account override -> pool-level (global) default -> the environment proxies
 * (`http_proxy` / `https_proxy` / `no_proxy`) that {@link EnvHttpProxyAgent} reads, which is what
 * happens when every candidate is unset. Empty or whitespace-only values count as unset.
 */
export function resolveProxyUrl(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
    if (trimmed) return trimmed
  }
  return undefined
}

export const AGY_CLI_CHANGELIST = 998863838

export function resolveClientPlatform(): { osType: string; arch: string } {
  const osType = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch
  return { osType, arch }
}

export function agyCliVersion(): string {
  return process.env.ANTIGRAVITY_CLI_VERSION?.trim() || '1.3.5'
}

function agyCliChangelist(): number {
  const raw = process.env.ANTIGRAVITY_CLI_CL?.trim()
  if (!raw) return AGY_CLI_CHANGELIST
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : AGY_CLI_CHANGELIST
}

export function buildAgyCliUserAgent(version = '1.3.5'): string {
  const { osType, arch } = resolveClientPlatform()
  return `antigravity/cli/${version} (aidev_client; os_type=${osType}; arch=${arch}; cl=${agyCliChangelist()}; auth_method=consumer)`
}

export function agyUserAgent(version = agyCliVersion()): string {
  const override = process.env.ANTIGRAVITY_USER_AGENT?.trim()
  if (override) return override
  return buildAgyCliUserAgent(version)
}

export interface AgyFetchOptions extends RequestInit {
  timeoutMs?: number | null
}

function appendHeader(
  target: Record<string, string | string[]>,
  key: string,
  value: string,
): void {
  const existing = target[key]
  if (existing === undefined) {
    target[key] = value
  } else if (Array.isArray(existing)) {
    existing.push(value)
  } else {
    target[key] = [existing, value]
  }
}

function normalizeHeaders(
  initHeaders: RequestInit['headers'],
  defaultContentType?: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  let hasAcceptEncoding = false
  let hasContentType = false

  const recordEntry = (key: string, value: string) => {
    const lower = key.toLowerCase()
    if (lower === 'accept-encoding') hasAcceptEncoding = true
    if (lower === 'content-type') hasContentType = true
    appendHeader(out, key, value)
  }

  if (initHeaders) {
    if (Array.isArray(initHeaders)) {
      for (const [key, value] of initHeaders) {
        if (value !== undefined) {
          recordEntry(key, String(value))
        }
      }
    } else if (initHeaders instanceof Headers) {
      initHeaders.forEach((value, key) => {
        recordEntry(key, value)
      })
    } else {
      for (const [key, value] of Object.entries(initHeaders)) {
        if (value !== undefined) {
          recordEntry(key, String(value))
        }
      }
    }
  }

  if (!hasAcceptEncoding) {
    out['accept-encoding'] = 'gzip'
  }
  if (!hasContentType && defaultContentType) {
    out['content-type'] = defaultContentType
  }

  return out
}

function normalizeBody(
  body: RequestInit['body'],
): { body: Dispatcher.DispatchOptions['body']; defaultContentType?: string } {
  if (body === null || body === undefined) {
    return { body: undefined }
  }
  if (typeof body === 'string') {
    return { body }
  }
  if (Buffer.isBuffer(body)) {
    return { body }
  }
  if (ArrayBuffer.isView(body)) {
    return { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) }
  }
  if (body instanceof ArrayBuffer) {
    return { body: new Uint8Array(body) }
  }
  if (body instanceof URLSearchParams) {
    return {
      body: body.toString(),
      defaultContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    }
  }
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return { body: Readable.fromWeb(body as import('node:stream/web').ReadableStream) }
  }
  return { body: body as Dispatcher.DispatchOptions['body'] }
}

function toWebReadableStream(source: Readable, gunzip: boolean): ReadableStream<Uint8Array> {
  if (!gunzip) {
    let closed = false
    return new ReadableStream<Uint8Array>({
      start(controller) {
        source.on('data', (chunk: Buffer) => {
          if (closed) return
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            source.pause()
          }
        })
        source.once('end', () => {
          if (closed) return
          closed = true
          controller.close()
        })
        source.once('error', (err) => {
          if (closed) return
          closed = true
          controller.error(err)
        })
        source.once('close', () => {
          if (!closed && source.errored) {
            closed = true
            controller.error(source.errored)
          }
        })
      },
      pull() {
        if (!closed) {
          source.resume()
        }
      },
      cancel(reason) {
        closed = true
        source.destroy(reason instanceof Error ? reason : undefined)
      },
    })
  }

  const gunzipStream = createGunzip()
  let settled = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      gunzipStream.on('data', (chunk: Buffer) => {
        if (settled) return
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          gunzipStream.pause()
        }
      })

      pipeline(source, gunzipStream, (err) => {
        if (settled) return
        settled = true
        if (err) {
          controller.error(err)
        } else {
          controller.close()
        }
      })
    },
    pull() {
      if (!settled) {
        gunzipStream.resume()
      }
    },
    cancel(reason) {
      settled = true
      const destroyErr = reason instanceof Error ? reason : undefined
      gunzipStream.destroy(destroyErr)
      source.destroy(destroyErr)
    },
  })
}

/** fetch()-compatible wrapper honoring env proxies, or an explicit per-account proxy URL. */
async function agyFetchInner(url: string, init: AgyFetchOptions = {}, proxyUrl?: string): Promise<Response> {
  let signal: AbortSignal | undefined = init.signal ?? undefined
  if (!signal && init.timeoutMs !== null && init.timeoutMs !== 0) {
    const isStream = url.includes('streamGenerateContent')
    const timeout = init.timeoutMs ?? (isStream ? 0 : 30_000)
    if (timeout > 0) {
      signal = AbortSignal.timeout(timeout)
    }
  }

  const method = (init.method ?? 'GET').toUpperCase()
  const { body: normalizedBody, defaultContentType } = normalizeBody(init.body)
  const headers = normalizeHeaders(init.headers, defaultContentType)
  const redirectMode = init.redirect ?? 'follow'

  const resData = await undiciRequest(url, {
    method: method as Dispatcher.HttpMethod,
    headers,
    body: normalizedBody,
    signal,
    dispatcher: agentFor(proxyUrl),
    ...(redirectMode === 'follow' ? {} : { maxRedirections: 0 }),
  })

  if (redirectMode === 'error' && resData.statusCode >= 300 && resData.statusCode < 400) {
    resData.body.destroy()
    throw new TypeError(`Failed to fetch: redirect mode is set to error (${resData.statusCode})`)
  }

  const responseHeaders = new Headers()
  for (const [key, value] of Object.entries(resData.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        responseHeaders.append(key, item)
      }
    } else {
      responseHeaders.append(key, value)
    }
  }

  const isNullBodyStatus =
    resData.statusCode === 204 || resData.statusCode === 205 || resData.statusCode === 304
  const isHead = method === 'HEAD'

  let response: Response
  if (isNullBodyStatus || isHead) {
    resData.body.resume()
    response = new Response(null, {
      status: resData.statusCode,
      statusText: resData.statusText ?? '',
      headers: responseHeaders,
    })
  } else {
    const contentEncoding = responseHeaders.get('content-encoding')
    const isGzip = Boolean(contentEncoding && /\b(?:x-)?gzip\b/i.test(contentEncoding))
    if (isGzip) {
      responseHeaders.delete('content-encoding')
      responseHeaders.delete('content-length')
    }

    const webBody = toWebReadableStream(resData.body, isGzip)
    response = new Response(webBody, {
      status: resData.statusCode,
      statusText: resData.statusText ?? '',
      headers: responseHeaders,
    })
  }

  const history = (resData.context as { history?: URL[] } | undefined)?.history
  const lastHistory = history && history.length > 0 ? history[history.length - 1] : undefined
  const finalUrl = lastHistory ? lastHistory.toString() : url
  Object.defineProperty(response, 'url', {
    value: finalUrl,
    configurable: true,
  })

  return response
}

// ---------------------------------------------------------------------------
// Optional upstream-request tracing (opt-in, off by default, zero impact).
// Enabled by the presence of the sentinel file below; when absent agyFetch
// performs exactly the same work as before. Logs are appended as JSONL.
// ---------------------------------------------------------------------------

const TRACE_SENTINEL = '/tmp/dsh-cloudcode-trace.on'
const TRACE_LOG = '/tmp/dsh-cloudcode-trace.jsonl'

function traceEnabled(): boolean {
  try {
    return existsSync(TRACE_SENTINEL)
  } catch {
    // Any filesystem error just means "tracing off" — never fail a request.
    return false
  }
}

function traceBodyBytes(body: AgyFetchOptions['body']): number | null {
  if (body === null || body === undefined) return null
  if (typeof body === 'string') return Buffer.byteLength(body)
  if (Buffer.isBuffer(body)) return body.byteLength
  if (body instanceof ArrayBuffer) return body.byteLength
  if (ArrayBuffer.isView(body)) return body.byteLength
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString())
  // Streams and unknown shapes have no cheap byte count.
  return null
}

function writeTraceLine(line: Record<string, unknown>): void {
  try {
    appendFileSync(TRACE_LOG, JSON.stringify(line) + '\n')
  } catch {
    // Intentionally ignore: a logging failure must never break the request.
  }
}

export async function agyFetch(url: string, init: AgyFetchOptions = {}, proxyUrl?: string): Promise<Response> {
  if (!traceEnabled()) {
    return agyFetchInner(url, init, proxyUrl)
  }

  const start = Date.now()
  const method = (init.method ?? 'GET').toUpperCase()
  writeTraceLine({
    phase: 'call',
    ts: new Date().toISOString(),
    method,
    url,
    bodyBytes: traceBodyBytes(init.body),
  })

  try {
    const res = await agyFetchInner(url, init, proxyUrl)
    const ms = Date.now() - start
    const line: Record<string, unknown> = {
      phase: 'result',
      ts: new Date().toISOString(),
      url,
      status: res.status,
      ms,
    }
    if (res.status >= 400) {
      try {
        // Read the error body only for failing requests, and never let snippet
        // extraction throw or consume the caller's stream.
        const snippet = await res.clone().text()
        line.snippet = snippet.slice(0, 400)
      } catch {
        // Intentionally ignore: snippet is best-effort.
      }
    }
    writeTraceLine(line)
    return res
  } catch (err) {
    const ms = Date.now() - start
    writeTraceLine({
      phase: 'error',
      ts: new Date().toISOString(),
      url,
      ms,
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}
