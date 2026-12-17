// Generic parsing of upstream (Google CloudCode) error bodies.
//
// One upstream verdict can mean three different things, and misreading it is what sent users to
// `/ccl auth` for a wall re-authentication cannot fix (2026-12-15 VALIDATION_REQUIRED incident,
// ops/diag/goal-live/report.md):
//
//  1. a credential verdict (401 / invalid_grant): re-auth IS the fix;
//  2. a model verdict (403 "not entitled to this model"): quarantine the model, keep the account;
//  3. an ACCOUNT-LEVEL block (403 with ErrorInfo.reason VALIDATION_REQUIRED or TOS_VIOLATION):
//     the credential is fine, but Google refuses to serve the account until the user verifies
//     (or appeals) in a browser. Neither re-auth nor model quarantine nor quota waiting fixes it;
//     the only actionable output is the verification/appeal URL upstream carried in the body.
//
// This module extracts that verdict from the structured Google JSON error and never invents
// fields: anything the upstream did not send stays `undefined`.

/** Account-level upstream block kinds this parser recognises. */
export type AccountBlockKind = 'validation_required' | 'tos_violation'

/** A `google.rpc.Help` link carried in an upstream error body. */
export interface UpstreamHelpLink {
  description?: string
  url?: string
}

/** The account-level block extracted from an upstream error, when there is one. */
export interface AccountBlockDetail {
  kind: AccountBlockKind
  /** Human-readable upstream message (validation_error_message / error message), when sent. */
  message?: string
  /** The verification / appeal URL the upstream carried, when sent. */
  url?: string
}

/** Structured view of one upstream error body. */
export interface ParsedUpstreamError {
  /** `error.message`, when the body carried one. */
  message?: string
  /** `error.status` (e.g. `PERMISSION_DENIED`), when the body carried one. */
  status?: string
  /** The first `google.rpc.ErrorInfo.reason`, when present. */
  reason?: string
  /** The ErrorInfo `domain` (e.g. `cloudcode-pa.googleapis.com`), when present. */
  domain?: string
  /** Flattened ErrorInfo metadata (string values only), when present. */
  metadata?: Record<string, string>
  /** `google.rpc.Help` links, when present. */
  helpLinks?: UpstreamHelpLink[]
  /** Set only for account-level blocks (VALIDATION_REQUIRED / TOS_VIOLATION). */
  accountBlock?: AccountBlockDetail
}

/** Upstream ErrorInfo reasons that block the whole ACCOUNT, not one model. */
const ACCOUNT_BLOCK_REASONS: Record<string, AccountBlockKind> = {
  VALIDATION_REQUIRED: 'validation_required',
  TOS_VIOLATION: 'tos_violation',
}

/**
 * Map a parsed account-level block to the one sentence the user needs.
 * Deliberately tells the user what TO do (open the URL, verify / appeal) and states that
 * re-authenticating does not help, because re-authenticating provably does not (the refresh
 * token was healthy in the 2026-12-15 incident).
 */
export function describeAccountBlock(block: AccountBlockDetail): string {
  if (block.kind === 'validation_required') {
    const action = block.url
      ? `Open ${block.url} in a browser and complete the account verification`
      : 'Sign in to the Google account in a browser and complete the account verification';
    const detail = block.message ? ` Upstream said: "${block.message}".` : '.';
    return (
      `Google requires this account to complete identity verification before CloudCode requests ` +
      `will work. ${action}; re-authenticating (/ccl auth) does not fix this.${detail}`
    );
  }
  const action = block.url
    ? `Open ${block.url} in a browser to review the violation and submit an appeal`
    : 'Review the violation notice on the Google account and submit an appeal';
  const detail = block.message ? ` Upstream said: "${block.message}".` : '.';
  return (
    `Google has flagged this account for a terms-of-service violation; requests are refused until ` +
    `it is resolved. ${action}; re-authenticating (/ccl auth) does not fix this.${detail}`
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function trimToUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/**
 * Parse an upstream error body (raw response text) into a structured verdict.
 *
 * Accepts the standard Google error envelope (`{"error": {...}}`) as well as a bare error object.
 * A body that is not JSON is still scanned for the account-block reason tokens, so a proxy or an
 * HTML-wrapped error page that preserves the token does not lose the verdict; every field that
 * the body did not actually carry stays `undefined`.
 */
export function parseUpstreamError(errText?: string | null): ParsedUpstreamError {
  const result: ParsedUpstreamError = {}
  const text = typeof errText === 'string' ? errText.trim() : ''
  if (!text) return result

  let root: unknown = null
  try {
    root = JSON.parse(text)
  } catch {
    root = null
  }

  if (!isPlainRecord(root)) {
    // Non-JSON body: recover the block reason token only, never fabricate URLs or messages.
    const match = text.match(/\b(VALIDATION_REQUIRED|TOS_VIOLATION)\b/)
    if (match && match[1]) {
      result.reason = match[1]
      const kind = ACCOUNT_BLOCK_REASONS[match[1]]
      if (kind) result.accountBlock = { kind }
    }
    return result
  }

  const errObj = isPlainRecord(root.error) ? root.error : root
  result.message = trimToUndefined(errObj.message)
  result.status = trimToUndefined(errObj.status)

  const metadata: Record<string, string> = {}
  const helpLinks: UpstreamHelpLink[] = []
  const details = Array.isArray(errObj.details) ? errObj.details : []
  for (const item of details) {
    if (!isPlainRecord(item)) continue
    const type = trimToUndefined(item['@type']) ?? ''
    const looksLikeErrorInfo = type.includes('ErrorInfo') || (!type && typeof item.reason === 'string')
    const looksLikeHelp = type.includes('Help') || (!type && Array.isArray(item.links))
    if (looksLikeErrorInfo) {
      if (result.reason === undefined) result.reason = trimToUndefined(item.reason)
      if (result.domain === undefined) result.domain = trimToUndefined(item.domain)
      if (isPlainRecord(item.metadata)) {
        for (const [key, value] of Object.entries(item.metadata)) {
          const trimmed = trimToUndefined(value)
          if (trimmed !== undefined && metadata[key] === undefined) metadata[key] = trimmed
        }
      }
    }
    if (looksLikeHelp && Array.isArray(item.links)) {
      for (const link of item.links) {
        if (!isPlainRecord(link)) continue
        const entry: UpstreamHelpLink = {}
        const description = trimToUndefined(link.description)
        const url = trimToUndefined(link.url)
        if (description !== undefined) entry.description = description
        if (url !== undefined) entry.url = url
        if (description !== undefined || url !== undefined) helpLinks.push(entry)
      }
    }
  }
  if (Object.keys(metadata).length > 0) result.metadata = metadata
  if (helpLinks.length > 0) result.helpLinks = helpLinks

  if (result.reason) {
    const kind = ACCOUNT_BLOCK_REASONS[result.reason.toUpperCase()]
    if (kind) {
      const block: AccountBlockDetail = { kind }
      // Only the documented metadata keys are read; a missing URL stays undefined.
      const url =
        kind === 'validation_required'
          ? metadata['validation_url']
          : metadata['appeal_url'] ?? metadata['appealUrl']
      if (url !== undefined) block.url = url
      const message =
        kind === 'validation_required'
          ? metadata['validation_error_message'] ?? result.message
          : metadata['appeal_error_message'] ?? result.message
      if (message !== undefined) block.message = message
      result.accountBlock = block
    }
  }

  return result
}