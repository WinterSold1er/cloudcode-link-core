// Domain types and models for the Antigravity Multi-Account Pool & Sequential Drain.

import { describeAccountBlock, type AccountBlockKind } from '../upstream-errors.ts'

export type ModelFamily = 'google' | 'anthropic' | 'openai' | 'unknown'

/**
 * Account-level upstream block recorded when Google answers 403 with an account verdict
 * (ErrorInfo.reason `VALIDATION_REQUIRED` or `TOS_VIOLATION`). This is NOT an auth failure:
 * the credential is fine and re-authenticating does not fix it. The account stays unschedulable
 * until the user verifies / appeals in a browser, OR a live probe proves the block lifted
 * (a successful generation or a 200 from `retrieveUserQuotaSummary`). Optional field: legacy
 * `pool.json` files without it load unchanged.
 */
export interface AccountIssue {
  kind: AccountBlockKind
  /** Human-readable upstream message, when the body carried one. */
  message?: string
  /** Verification / appeal URL carried by the upstream error, when it carried one. */
  url?: string
  /** Wall-clock ms when the block was last observed. Re-observed on every probe that sees it. */
  detectedAt: number
}

/** Flat, exposure-ready view of one account-level block (for `/status`, `/pool`, logs). */
export interface AccountIssueSummary {
  accountId: string
  email?: string
  kind: AccountBlockKind
  message?: string
  url?: string
  detectedAt?: number
}

/** Map a model slug to its backend quota counter family. */
export function modelFamilyOf(modelId?: string): ModelFamily {
  if (!modelId) return 'unknown'
  const id = modelId.toLowerCase()
  if (id.startsWith('claude-') || id.includes('claude')) return 'anthropic'
  if (id.startsWith('gemini-') || id.startsWith('gemma-') || id.includes('gemini')) return 'google'
  if (id.startsWith('gpt-') || id.startsWith('openai/') || id.includes('gpt-oss')) return 'openai'
  return 'unknown'
}

export interface ModelQuotaInfo {
  modelId: string
  displayName?: string
  remainingFraction?: number
  resetTime?: string
}

export interface FamilyQuotaInfo {
  /** 5-hour rolling remaining quota fraction: 0.0 (exhausted) to 1.0 (full). */
  remainingFraction?: number
  /** ISO-8601 timestamp for when the 5-hour quota window resets. */
  resetTime?: string
  /** Weekly remaining quota fraction: 0.0 (exhausted) to 1.0 (full). */
  weeklyFraction?: number
  /** ISO-8601 timestamp for when the weekly quota resets. */
  weeklyResetTime?: string
  /** Description / tooltip from upstream backend */
  description?: string
  /** Timestamp when this quota was last updated locally. */
  updatedAt?: number
  /** Optional model-level breakdown in this family. */
  models?: ModelQuotaInfo[]
}

export interface FamilyCooldownState {
  /** Timestamp when cooldown expires and account becomes available again. */
  cooldownUntil: number
  /**
   * Same instant as {@link cooldownUntil}, under the shorter name the status UI reads. Both are
   * written so neither side has to guess which spelling a given record uses.
   */
  until?: number
  /** Reason for cooldown (e.g. "429 Rate Limit", "Quota Exhausted"). */
  reason: string
  /** Consecutive rate-limit failure count (for exponential/tiered backoff). */
  consecutiveFailures: number
  /**
   * Strike count that drove the model-quarantine escalation ladder
   * (5 min -> 10 -> 20 -> capped at 30 min). Written only by `recordModelUnsupported`
   * entries in {@link ManagedAccount.modelCooldowns}; absent on family-level cooldowns.
   */
  strike?: number
  /**
   * Wall-clock ms when this entry was last written. Absent on entries written before this field existed.
   */
  updatedAt?: number
  /**
   * Absolute wall-clock ms when THIS escalation window started (the first failure that opened it).
   * Written by `recordFailure`; the local `cooldownUntil` is anchored here, never re-derived from
   * the last failure time, so repeated failures inside one window converge to
   * `escalationAnchor + maxCooldownMs` instead of sliding forward forever.
   * Absent on entries written before this field existed (legacy `pool.json`): derivation order is
   * `updatedAt`, then `cooldownUntil - min(defaultCooldownMs * consecutiveFailures, maxCooldownMs)`.
   */
  escalationAnchor?: number
}

export interface ManagedAccount {
  id: string
  alias: string
  email?: string
  /**
   * Absolute path to the isolated account home directory. Empty for the
   * primary/system account: agy stores credentials in the Keychain,
   * so the primary account keeps the real system HOME.
   */
  dir: string
  /**
   * True when this account rides the real system HOME (no HOME injection).
   */
  systemHome?: boolean
  /** Optional custom proxy URL override (e.g. "socks5://127.0.0.1:7890"). */
  proxyUrl?: string
  enabled: boolean
  /** Whether this account is pinned by user as the locked preferred account. */
  pinned?: boolean
  createdAt: number
  lastUsedAt?: number
  /** Set to true when OAuth token refresh fails with invalid_grant or authentication is rejected. */
  authRequired?: boolean
  /** Last authentication failure reason. */
  authError?: string
  /** Cooldown state tracked per model family. */
  cooldowns: Partial<Record<ModelFamily, FamilyCooldownState>>
  /** Cached real-time quota statistics per model family. */
  quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>
  /**
   * Cooldown state tracked per model ID. Two writers share this map:
   *  - `recordFailure(..., { modelId })` keys the EXACT wire model id (rate limit / quota exhaustion).
   *  - `recordModelUnsupported` keys the effort-stripped model BASE (`gemini-4-hydrogen-high` ->
   *    `gemini-4-hydrogen`) and fills `strike` + `updatedAt`, so an upstream 403 for one model is
   *    remembered across restarts instead of burning 1-2 s on every failover cycle.
   */
  modelCooldowns?: Record<string, FamilyCooldownState>
  /** Cached real-time quota statistics per model ID. */
  modelQuotas?: Record<string, FamilyQuotaInfo>
  /**
   * Account-level upstream block (CSPA verification wall / ToS violation). OBSERVABILITY ONLY:
   * it does not gate scheduling, because the AICode generation channel still serves these
   * accounts (ops/diag/goal-binary/report.md). Surfaced via getAccountHealth/getAccountIssues;
   * cleared by a real success or a 200 quota-summary probe, never by a valid token alone.
   */
  accountIssue?: AccountIssue
}

export type AccountHealthStatus = 'healthy' | 'cooldown' | 'auth_required' | 'blocked' | 'disabled'

export interface AccountHealthInfo {
  status: AccountHealthStatus
  message?: string
  cooldownMs?: number
}

export interface FamilyStatus {
  hasAccount: boolean
  suppressed: boolean
  // Account-level issues (verification wall / ToS violation) are deliberately NOT family reasons:
  // those accounts stay schedulable via the AICode generation channel, so the pool must not
  // suppress the family on their account. They surface through `getAccountIssues()` instead.
  reason?:
    | 'quota_exhausted'
    | 'rate_limited'
    | 'auth_required'
    | 'disabled'
    | 'no_accounts'
    | string
  resetInMs: number | null
  /**
   * Absolute wall-clock ms when the pool is expected to reset (earliest active cooldown/reset
   * deadline across candidate accounts). Kept next to the relative `resetInMs` snapshot so a
   * render path can recompute the remaining time against `Date.now()` at paint time instead of
   * re-showing a stale snapshot. `null` when no live deadline exists.
   */
  resetAtMs?: number | null
}

/**
 * Whether the background quota poller should touch this account at all.
 *
 * NOTE: an account with `accountIssue` is deliberately STILL polled: polling is the recovery
 * probe. When the user completes Google verification, the next quota-summary 200 clears the
 * block; permanently switching a blocked account off would hide that recovery.
 */
export function shouldPollAccount(account: ManagedAccount): boolean {
  if (!account.enabled) return false
  if (account.authRequired) return false
  return true
}

/** Compute real-time health indicator for an account. */
export function getAccountHealth(account: ManagedAccount, family: ModelFamily = 'google'): AccountHealthInfo {
  if (!account.enabled) return { status: 'disabled', message: 'Account disabled' }
  if (account.authRequired) return { status: 'auth_required', message: account.authError || 'Authentication required' }
  if (account.accountIssue) {
    return { status: 'blocked', message: describeAccountBlock(account.accountIssue) }
  }
  const cd = account.cooldowns[family]
  if (cd && cd.cooldownUntil > Date.now()) {
    return {
      status: 'cooldown',
      message: cd.reason,
      cooldownMs: cd.cooldownUntil - Date.now(),
    }
  }
  return { status: 'healthy' }
}

export interface AccountPoolData {
  version: 1
  mode: 'sequential' | 'round-robin'
  defaultCooldownMs: number
  maxCooldownMs: number
  primaryAccountId?: string
  /** User-pinned account ID with absolute selection priority. */
  pinnedAccountId?: string
  /** Currently active account id per model family for sticky sequential drain */
  activeAccountIds?: Partial<Record<ModelFamily, string>>
  accounts: ManagedAccount[]
}

export function defaultPoolData(): AccountPoolData {
  return {
    version: 1,
    mode: 'sequential',
    defaultCooldownMs: 15 * 60 * 1000, // 15 minutes
    maxCooldownMs: 60 * 60 * 1000,    // 60 minutes
    accounts: [],
  }
}

export interface DiscoveredModelEntry {
  quotaInfo?: {
    remainingFraction?: number
    resetTime?: string
  }
  displayName?: string
  modelName?: string
  disabled?: boolean
  enabled?: boolean
  /**
   * Set by `QuotaService` on entries that come from an account's last-known model list
   * (pool.json `accounts[].quotas[fam].models`, or a model payload that account answered
   * with earlier). It marks the id as "some still-usable account was last seen serving
   * this", which is what keeps an account's exclusive models in the catalog when that
   * account's own probe times out this round.
   */
  accountListed?: true
}

/** One account's contribution to the composed catalog union. */
export interface ModelUnionAccount {
  accountId: string
  /** Number of model ids this account contributed. */
  models: number
  /** 'probed' = answered during the discovery round that produced this snapshot. */
  origin: 'probed' | 'last-known'
}

/**
 * Cross-account model union: the cheap, network-free synthesis the catalog is built from.
 * `models` is keyed by model id, `providers` maps a model id to the account ids whose
 * last-known list contains it.
 */
export interface ModelUnionSnapshot {
  models: Record<string, DiscoveredModelEntry>
  providers: Record<string, string[]>
  accounts: ModelUnionAccount[]
}

export interface DiscoveredModelsResponse {
  models?: Record<string, DiscoveredModelEntry>
  agentModelSorts?: Array<{
    displayName?: string
    groups?: Array<{
      displayName?: string
      modelIds?: string[]
    }>
    modelIds?: string[]
  }>
  defaultAgentModelId?: string
  /** Cross-account discovery bookkeeping (set by discoverAvailableModels only). */
  discoveredFromAccounts?: number
  discoveredAccountFailures?: number
  discoveredSkippedOverBudget?: number
  accountFailures?: Array<{ accountId: string; error: string }>
  endpointErrors?: string[]
  /**
   * Accounts that made up the returned `models` union, including the ones whose probe failed
   * this round and contributed their last-known list instead. Set by `discoverAvailableModels`
   * and `composeAvailableModels`.
   */
  catalogAccounts?: ModelUnionAccount[]
  /** How many accounts contributed to `models` (`catalogAccounts.length`). */
  unionAccounts?: number
  /** model id -> ids of the accounts whose last-known model list contains it. */
  modelProviders?: Record<string, string[]>
  /**
   * Accounts whose probe answered but carried no model list at all: their roster was kept
   * unchanged rather than wiped. Kept separate from `accountFailures` so a payload-shape
   * problem is never counted as an upstream failure.
   */
  rosterKeptAccounts?: string[]
}

