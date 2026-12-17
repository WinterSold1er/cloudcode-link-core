// AccountPoolManager: multi-profile credential isolation, family-scoped cooldown,
// and sticky sequential drain scheduling for Google Cloud Code / Antigravity accounts.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import {
  defaultPoolData,
  modelFamilyOf,
  type AccountIssue,
  type AccountIssueSummary,
  type AccountPoolData,
  type FamilyCooldownState,
  type FamilyQuotaInfo,
  type FamilyStatus,
  type ManagedAccount,
  type ModelFamily,
} from './types/pool-types.ts'
import { parseResetDurationMs } from './types/config-types.ts'
import { resolveProxyUrl } from './net.ts'
import { isGemini4Model } from './models.ts'

export function defaultPoolDir(customBase?: string): string {
  if (customBase) return customBase
  if (process.env.CLOUDCODE_ACCOUNTS_DIR?.trim()) return process.env.CLOUDCODE_ACCOUNTS_DIR.trim()
  if (process.env.ANTIGRAVITY_ACCOUNTS_DIR?.trim()) return process.env.ANTIGRAVITY_ACCOUNTS_DIR.trim()
  return join(homedir(), '.cloudcode', 'accounts')
}

/**
 * Effort / routing modifiers the backend appends to a wire model id
 * (`gemini-4-hydrogen-high`, `gemini-4-hydrogen-tiered-high`, `gemini-2.5-flash-thinking`).
 * They are stripped from the tail so a requested wire id can be compared with the model ids an
 * account is actually entitled to: an account that serves `gemini-4-hydrogen-medium` can serve a
 * `gemini-4-hydrogen-high` request even when that exact effort string is absent from its list.
 * Longer modifiers come first so `-xhigh` is never half-stripped as `-high`.
 */
const MODEL_EFFORT_SUFFIXES = [
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
  'none',
  'off',
  'auto',
  'thinking',
  'tiered',
] as const

/**
 * Suffixes the backend uses to publish a model id it explicitly refuses to serve
 * (`gemini-4-hydrogen-disabled`, carried with `disabled: true` and an "Unavailable" tag in the
 * captured FetchAvailableModels response). `disabled` is the server's own refusal marker.
 *
 * `sonar` is NOT such a marker, contrary to what this comment used to claim. In the same capture
 * `gemini-4-hydrogen-sonar` is published with a live `quotaInfo` (remainingFraction ~1 plus a
 * resetTime), no `disabled` / `beta` / `isInternal` flag and `recommended: true`, in no
 * `agentModelSorts` / `tieredModelIds` group only because agy's picker does not show it — and live
 * requests against it returned HTTP 200 with SSE text and `modelVersion: gemini-4-hydrogen-sonar`
 * on three accounts (free-tier included). So it is a servable model of its own, and a list holding
 * only `...-disabled` entries still says nothing about the base model.
 */
const MODEL_UNSERVABLE_SUFFIXES = ['disabled'] as const

/** Quarantine window for one (account, family, model base) triple after an upstream 403. */
export const MODEL_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000

/** Repeated 403s for the same model escalate the quarantine, but never past this bound. */
export const MODEL_UNSUPPORTED_MAX_COOLDOWN_MS = 30 * 60_000

/**
 * First cooldown window for an upstream rate limit that carried NO reset hint — no `retry-after`
 * header and no `retryDelay` / `quotaResetDelay` field in the 429 body.
 *
 * Google CloudCode emits exactly this shape for short-lived throttles. The incident that
 * motivated this constant (2026-12-01) was a burst of 429 `RESOURCE_EXHAUSTED` responses while
 * every account still reported `remainingFraction` ≈ 1 and no hint was present. Feeding those
 * failures into `defaultCooldownMs` (15 min) turned a short burst into a 15-minute outage for
 * every account × effort tier. 60 s is long enough for a real burst to drain and short enough to
 * probe the account again; escalation is unchanged, so sustained failure still grows
 * 60 s → 120 s → 180 s … up to `maxCooldownMs`.
 */
export const UNHINTED_RATE_LIMIT_COOLDOWN_MS = 60_000

/**
 * Lower bound for an upstream-supplied rate-limit reset hint (`retry-after` / `retryDelay`).
 * Upstream occasionally reports a zero or near-zero window; honouring it verbatim would retry an
 * account that just failed almost immediately, so hints are floored to this value. The upper
 * bound is `maxCooldownMs`.
 */
export const MIN_RATE_LIMIT_HINT_COOLDOWN_MS = 5_000

/**
 * Classification of a `recordFailure` call for the parts of the cooldown policy that depend on the
 * failure class. Only `rate_limit` selects the short unhinted probe window and clamps upstream
 * hints; auth failures never reach `recordFailure` (they call `markAuthRequired`), and generic
 * stream errors keep the `defaultCooldownMs` policy.
 */
export type RecordFailureKind = 'rate_limit'

export interface RecordFailureOptions {
  /** Exact wire model id when the failure is model-scoped (429 / quota exhaustion). */
  modelId?: string
  quotaExhausted?: boolean
  resetTime?: string
  /** Set for HTTP 429 / rate-limit stream errors; selects the rate-limit cooldown policy. */
  failureKind?: RecordFailureKind
}

/**
 * Escalation ladder for repeated 403s on one (account, model base): the window doubles per strike
 * — 5 min, 10 min, 20 min — and then holds at {@link MODEL_UNSUPPORTED_MAX_COOLDOWN_MS}.
 * The exponent is clamped so a pathological strike count cannot overflow into a negative window.
 */
export function modelUnsupportedCooldownMs(strike: number): number {
  const safeStrike = Number.isFinite(strike) && strike > 1 ? Math.min(Math.floor(strike), 8) : 1
  return Math.min(
    MODEL_UNSUPPORTED_COOLDOWN_MS * 2 ** (safeStrike - 1),
    MODEL_UNSUPPORTED_MAX_COOLDOWN_MS,
  )
}

/**
 * Rotation fairness bound: scheduling picks the LEAST recently used eligible account, and only jumps
 * to a higher-quota candidate when that candidate has at least this much more remaining fraction
 * (20 percentage points) than the LRU candidate. Smaller spreads are noise — quotas move
 * continuously, and always-draining the currently richest account is what starves the pool.
 */
export const SELECTION_QUOTA_PRIORITY_MARGIN = 0.2

/** State of one (account, family, model base) 403 quarantine, mirrored into `account.modelCooldowns[base]`. */
export interface ModelQuarantineState {
  /** Wall-clock ms when the account may try this model again. */
  cooldownUntil: number
  /** Why the account was quarantined (upstream status + message). */
  reason: string
  /** Same value as `strike`; kept for the `FamilyCooldownState` shape the UI already reads. */
  consecutiveFailures: number
  /** 403 count on this model; drives {@link modelUnsupportedCooldownMs}. */
  strike: number
}

/**
 * Tri-state verdict of "can this account serve this wire model?" for one family.
 *
 * - `entitled`: the account's published roster covers the requested model.
 * - `unknown`: the roster says nothing about the requested model family (no roster at all, or no
 *   entry of that family). Absence of evidence is not a refusal, so scheduling still allows the
 *   account to try the model with its OWN credentials.
 * - `denied`: the roster does publish entries of that family, and they do not cover this model.
 */
export type ModelEntitlementState = 'entitled' | 'unknown' | 'denied'

/** Verdict of "can this account serve this wire model?" for one family. */
export interface ModelEntitlement {
  /** Effort-stripped base of the requested wire model. */
  readonly base: string
  /** Authoritative verdict. */
  readonly state: ModelEntitlementState
  /** Derived view of `state`: false when the roster says nothing about the model family. */
  readonly known: boolean
  /** Derived view of `state`: true for `entitled` and `unknown`, false only for `denied`. */
  readonly supported: boolean
}

/**
 * `gemini-4-hydrogen-tiered-high` -> `gemini-4-hydrogen`; unservable markers are NOT stripped.
 * `gemini-4-hydrogen-sonar` keeps its full id on purpose: it has no effort ladder, so it is not a
 * variant of `gemini-4-hydrogen`, and folding it in would make a sonar-only account look entitled
 * to `gemini-4-hydrogen-medium` — a request the upstream answers with 403, which would quarantine
 * the whole hydrogen family for that account.
 */
export function modelBaseOf(modelId: string): string {
  let base = modelId.trim().toLowerCase()
  for (;;) {
    const modifier = MODEL_EFFORT_SUFFIXES.find(
      (suffix) => base.endsWith(`-${suffix}`) && base.length > suffix.length + 1,
    )
    if (!modifier) return base
    base = base.slice(0, -(modifier.length + 1))
  }
}

/**
 * The four rungs of the Gemini 4 effort ladder, highest to lowest. Sonar is deliberately absent:
 * it is a fixed wire id with no effort ladder of its own, so it is never a rung or a fallback of
 * one. `minimal`/`none`/`off` and friends are NOT rungs: the ladder only covers the four variants
 * this pool serves, and anything outside it is left to the sonar fallback.
 */
export const G4_EFFORT_LADDER = ['xhigh', 'high', 'medium', 'low'] as const

/**
 * The lower rungs of the requested Gemini 4 effort variant, in ladder order (highest first), or
 * null when the requested model is not a four-rung Gemini 4 effort variant (no ladder applies).
 *
 * `gemini-4-hydrogen-xhigh` -> ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium',
 * 'gemini-4-hydrogen-low'] (xhigh is the top rung, so everything below it is offered)
 * `gemini-4-hydrogen-high` -> ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low']
 * `gemini-4-hydrogen-medium` -> ['gemini-4-hydrogen-low']
 * `gemini-4-hydrogen-low` -> [] (the ladder ends at `low`: nothing lower is ever constructed)
 * `gemini-4-hydrogen-sonar` -> null (sonar is a fixed wire id, not a rung of the ladder)
 * `claude-sonnet-4-6` -> null (not Gemini 4)
 * `gemini-4-hydrogen` -> null (no requested effort to step down from)
 */
export function effortFallbackVariants(requested: string): string[] | null {
  const id = requested.trim().toLowerCase()
  if (!isGemini4Model(id) || id === G4_SONAR_MODEL) return null
  const base = modelBaseOf(id)
  if (base === id) return null
  for (let i = 0; i < G4_EFFORT_LADDER.length; i += 1) {
    if (id === `${base}-${G4_EFFORT_LADDER[i]}`) {
      return G4_EFFORT_LADDER.slice(i + 1).map((effort) => `${base}-${effort}`)
    }
  }
  return null
}

/** False for ids the backend marks as not serviceable (`...-disabled`). */
export function isServableModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase()
  if (!id) return false
  if (id === 'disabled' || id.endsWith('-disabled') || id.includes('-disabled')) {
    return false
  }
  return !MODEL_UNSERVABLE_SUFFIXES.some(
    (marker) => id === marker || id.endsWith(`-${marker}`) || id.includes(`-${marker}-`),
  )
}

/**
 * Family prefix of a model id: `gemini-4-hydrogen-high` -> `gemini-4`, `gemini-3.1-pro` ->
 * `gemini-3.1`, `claude-sonnet-4-6` -> `claude-sonnet`. Deliberately coarser than
 * {@link modelBaseOf}: whether an account publishes ANY entry of the requested family is what
 * separates `unknown` from `denied`, and a sonar-only roster does say something about Gemini 4 (it
 * publishes the generation while refusing the hydrogen ladder), so it must not read as "no data".
 */
export function modelSeriesOf(modelId: string): string {
  const base = modelBaseOf(modelId)
  const first = base.indexOf('-')
  if (first === -1) return base
  const second = base.indexOf('-', first + 1)
  return second === -1 ? base : base.slice(0, second)
}

/** The sonar variant: no effort ladder of its own, and the Gemini 4 variant the pool falls back to. */
const G4_SONAR_MODEL = 'gemini-4-hydrogen-sonar'

/** Build an entitlement verdict; `known`/`supported` are derived from `state`, never set apart. */
function entitlement(base: string, state: ModelEntitlementState): ModelEntitlement {
  return { base, state, known: state !== 'unknown', supported: state !== 'denied' }
}

/**
 * Result of resolving which account serves a specific model. `account` is always the account whose
 * own credentials, quota and semaphore serve the request; `modelToUse` is the model it was resolved
 * for and may be a fallback variant that THIS very account is capable of serving.
 */
export interface CapableAccountResult {
  account: ManagedAccount
  modelToUse: string
  isFallback: boolean
}

/**
 * Model-level entitlement of one account, as a tri-state verdict.
 *
 * A roster that says nothing about the requested model family - no `models[]` list at all (never
 * refreshed), or entries that all belong to other families - is UNKNOWN, not a refusal: absence of
 * evidence must not disqualify an account from a model it may well serve. A roster that does
 * publish the family but not this model (a sonar-only roster asked for the hydrogen ladder, a
 * variant the roster explicitly does not carry) stays DENIED. Unservable ids are never rescued by
 * `unknown`.
 */
export function modelEntitlementOf(
  account: ManagedAccount,
  family: ModelFamily,
  wireModel: string,
): ModelEntitlement {
  const requested = wireModel.trim().toLowerCase()
  const base = modelBaseOf(requested)
  if (!isServableModelId(requested)) {
    return entitlement(base, 'denied')
  }
  const listing = account.quotas[family]?.models
  if (!Array.isArray(listing) || listing.length === 0) {
    return entitlement(base, 'unknown')
  }
  const listedIds = listing.map((entry) =>
    typeof entry.modelId === 'string' ? entry.modelId.trim().toLowerCase() : '',
  )
  // Unservable markers count as "this family was published": `gemini-4-carbon-disabled` is the
  // backend stating its stance on Gemini 4, so such a roster is data, not an absence of data.
  const series = modelSeriesOf(requested)
  if (!listedIds.some((id) => id !== '' && modelSeriesOf(id) === series)) {
    return entitlement(base, 'unknown')
  }
  const isRequestedG4 = isGemini4Model(requested)
  const supported = listedIds.some((id) => {
    if (!id || !isServableModelId(id)) return false
    const listedBase = modelBaseOf(id)
    const hasG4Entitlement = isGemini4Model(listedBase) && listedBase !== G4_SONAR_MODEL
    return id === requested || listedBase === base || (isRequestedG4 && hasG4Entitlement)
  })
  return entitlement(base, supported ? 'entitled' : 'denied')
}

/** Key of the model quarantine map: one account, one family, one effort-stripped model base. */
function modelQuarantineKey(id: string, family: ModelFamily, wireModel: string): string {
  return `${id}|${family}|${modelBaseOf(wireModel)}`
}

/** Both key spellings a model cooldown can be stored under inside `account.modelCooldowns`. */
function modelCooldownKeys(wireModel: string): string[] {
  const exact = wireModel.trim().toLowerCase()
  const base = modelBaseOf(wireModel)
  return base === exact ? [exact] : [base, exact]
}

/**
 * Recover the escalation-window anchor for an existing cooldown entry.
 *
 * Entries written by `recordFailure` record `escalationAnchor` explicitly; legacy entries written
 * before that field existed fall back to the last write time (`updatedAt`), and failing that to
 * the stored deadline minus the local cooldown the previous failure computed. Both derivations
 * resolve to the same instant for well-formed legacy records, so the anchor never moves into the
 * future and the next failure inside the window can only be counted, never fabricated.
 */
function deriveEscalationAnchor(prev: FamilyCooldownState, failures: number, data: AccountPoolData): number {
  if (typeof prev.escalationAnchor === 'number' && Number.isFinite(prev.escalationAnchor)) return prev.escalationAnchor
  if (typeof prev.updatedAt === 'number' && Number.isFinite(prev.updatedAt)) return prev.updatedAt
  const windowMs = Math.min(data.defaultCooldownMs * Math.max(failures, 1), data.maxCooldownMs)
  return prev.cooldownUntil - windowMs
}

/**
 * The model cooldown that currently blocks this account from serving `wireModel`, or null.
 *
 * Both writers of `account.modelCooldowns` are honored: the 403 quarantine keys the effort-stripped
 * BASE (`gemini-4-hydrogen-high` -> `gemini-4-hydrogen`), `recordFailure(..., { modelId })` keys the
 * exact wire id. Expired entries are dropped from the account record while reading, so a long-lived
 * pool cannot accumulate dead cooldowns.
 */
export function activeModelCooldownOf(
  account: ManagedAccount,
  wireModel: string,
  now: number = Date.now(),
): FamilyCooldownState | null {
  const map = account.modelCooldowns
  if (!map) return null
  let active: FamilyCooldownState | null = null
  for (const key of modelCooldownKeys(wireModel)) {
    const entry = map[key]
    if (!entry || typeof entry.cooldownUntil !== 'number') continue
    if (entry.cooldownUntil > now) {
      active = entry
      continue
    }
    delete map[key]
  }
  if (active) return active
  if (Object.keys(map).length === 0) delete account.modelCooldowns
  return null
}

export class Semaphore {
  private active = 0
  private queue: Array<() => void> = []
  private readonly max: () => number
  constructor(max: () => number) {
    this.max = max
  }
  async acquire(): Promise<() => void> {
    if (this.active < Math.max(1, this.max())) {
      this.active++
      return () => this.releaseOne()
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active++
        resolve(() => this.releaseOne())
      })
    })
  }
  private releaseOne(): void {
    this.active--
    const next = this.queue.shift()
    if (next) next()
  }
}

/**
 * Entitlement only — does this account's published roster cover `wireModel`?
 * Cooldown-agnostic on purpose: the broadcast catalog and "is this model known in the pool at all"
 * must not flicker while one account is in a temporary quarantine.
 *
 * Strict verdict only: `entitled`. A roster that says nothing about the model family (`unknown`)
 * keeps the account schedulable through {@link hasModelCapability}, but it must not make the model
 * known in the pool - the catalog never advertises a generation no account ever published.
 */
export function hasNativeModelEntitlement(account: ManagedAccount, wireModel: string): boolean {
  if (!wireModel || !wireModel.trim()) return false
  const trimmed = wireModel.trim()
  return modelEntitlementOf(account, modelFamilyOf(trimmed), trimmed).state === 'entitled'
}

/**
 * Can this account serve `wireModel` RIGHT NOW? An entitlement that is not an explicit refusal
 * (`entitled` or `unknown`) AND no active model cooldown (rate limit from `recordFailure`, or a
 * persisted 403 quarantine from `recordModelUnsupported`). The quarantine map itself belongs to the
 * pool; its callers layer `getModelQuarantine` on top of this gate.
 */
export function hasModelCapability(account: ManagedAccount, wireModel: string): boolean {
  if (!wireModel || !wireModel.trim()) return false
  const trimmed = wireModel.trim()
  if (modelEntitlementOf(account, modelFamilyOf(trimmed), trimmed).state === 'denied') return false
  return activeModelCooldownOf(account, trimmed) === null
}

/**
 * Can this model-quota entry still constrain the account RIGHT NOW?
 *
 * `modelQuotas` entries are write-only history otherwise: a `remainingFraction: 0` recorded on
 * 2026-12-01 with a `resetTime` that passed on 2026-12-04 kept poisoning the ordering and the
 * health gate long after the window reset (ops/diag/goal-live/report.md §6.5: acc1's stale
 * hydrogen entries were still read as "exhausted" days later). An entry is live only when its
 * reset deadline is in the future, or — when no deadline was ever recorded — when it still
 * reports quota above zero. Everything else (expired window, zero quota without a deadline,
 * unparsable deadline) is ignored by `isAccountHealthy` / `selectAccount` and pruned from
 * persisted state, so a fresh quota poll is the only thing that can re-arm it.
 */
export function isModelQuotaEntryLive(entry: FamilyQuotaInfo | undefined, now: number = Date.now()): boolean {
  if (!entry) return false
  const rf = entry.remainingFraction
  if (typeof rf !== 'number' || !Number.isFinite(rf)) return false
  if (entry.resetTime) {
    const resetMs = Date.parse(entry.resetTime)
    if (Number.isNaN(resetMs)) return false
    return resetMs > now
  }
  return rf > 0
}

export class AccountPoolManager {
  private data: AccountPoolData
  private isBrandNew = false
  private readonly baseDir: string
  private readonly file: string
  private readonly activeMemoryTokens = new Map<string, { token: string; expiresAt: number }>()
  private readonly accountSemaphores = new Map<string, Semaphore>()
  private readonly runtimeActiveAccountIds = new Map<ModelFamily, string>()
  /**
   * Process-scoped "last scheduled for an attempt" clock, keyed by account id. Round-robin rotation
   * needs recency of ATTEMPTS, not of successes: an account whose request then failed must still move
   * to the back of the queue, otherwise the same failing accounts stay at the head of it forever.
   * `account.lastUsedAt` (persisted, written on success) carries the rotation across restarts.
   */
  private readonly selectionTimes = new Map<string, number>()
  /**
   * Monotone tie-break for {@link selectionTimes}. Parallel sessions stamp several attempts inside
   * one millisecond, where wall-clock stamps tie and the ordering would fall back to pool order —
   * handing every request to the first account in the pool. This counter never ties.
   */
  private readonly selectionAttempts = new Map<string, number>()
  private selectionAttemptSeq = 0
  /**
   * Model-scoped soft failures: `id|family|modelBase` -> quarantine state. Populated when the
   * backend answers 403 for a model an account is not entitled to.
   *
   * This map is the HOT copy of {@link ManagedAccount.modelCooldowns}; the persisted map is the
   * durable copy and the source of truth for the strike ladder. Keeping the verdict in memory only
   * is what made the failure unbounded: every TTL expiry (and every host restart) put the same
   * accounts back at the head of the queue, each attempt burning 1-2 s before failover. Reads
   * hydrate the hot copy from the persisted entry; writes update both and persist.
   */
  private readonly modelQuarantine = new Map<string, ModelQuarantineState>()
  private writeQueue: Promise<void> = Promise.resolve()
  private lowQuotaThreshold = 0.05
  /**
   * Pool-level (global) proxy fallback, set from the plugin config by `setDefaultProxy`.
   * Precedence for any request: `account.proxyUrl` -> this value -> environment proxies.
   */
  private defaultProxyUrl?: string

  constructor(baseDir = defaultPoolDir(), lowQuotaThreshold = 0.05) {
    this.baseDir = baseDir
    this.lowQuotaThreshold = typeof lowQuotaThreshold === 'number' && Number.isFinite(lowQuotaThreshold) && lowQuotaThreshold >= 0 && lowQuotaThreshold <= 1
      ? lowQuotaThreshold
      : 0.05
    this.file = join(baseDir, 'pool.json')
    try {
      chmodSync(this.baseDir, 0o700)
    } catch {}
    this.data = this.load()
    // Drop model cooldowns whose deadline has already passed before anything reads them, so a pool
    // that has been restarted many times does not carry every 403 verdict it ever recorded.
    // Stale modelQuotas entries (e.g. rf=0 with a reset window that already passed) are pruned
    // alongside: they used to survive in pool.json forever and keep poisoning health checks and
    // ordering across restarts. A prune here is persisted immediately, not on the next write.
    let prunedState = false
    for (const acc of this.data.accounts) {
      // Evaluate both pruners independently: `||` would short-circuit and skip
      // pruneModelQuotas whenever the cooldown prune already fired, leaving stale
      // modelQuotas entries behind for accounts that had both.
      const now = Date.now()
      const cooldownPruned = this.pruneModelCooldowns(acc, now)
      const quotaPruned = this.pruneModelQuotas(acc, now)
      prunedState = cooldownPruned || quotaPruned || prunedState
    }
    if (prunedState) this.persist()
    this.bootstrapDefaultAccount()
    this.normalizeLegacyPrimary()
    this.normalizeAccountAliases()
  }

  getBaseDir(): string {
    return this.baseDir
  }

  setLowQuotaThreshold(threshold: number): void {
    if (typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1) {
      this.lowQuotaThreshold = threshold
    }
  }

  getLowQuotaThreshold(): number {
    return this.lowQuotaThreshold
  }

  /**
   * Set (or clear, with `undefined`) the pool-level proxy fallback used by every request that the
   * pool or the quota service issues for an account WITHOUT its own `proxyUrl`.
   * Values are trimmed here; an empty or whitespace-only string clears the setting. The value is
   * runtime configuration, not per-account state, so it is not written to `pool.json`.
   */
  setDefaultProxy(url: string | undefined): void {
    const trimmed = typeof url === 'string' ? url.trim() : ''
    this.defaultProxyUrl = trimmed || undefined
  }

  /** The pool-level proxy fallback currently in effect, or `undefined` when unset. */
  getDefaultProxy(): string | undefined {
    return this.defaultProxyUrl
  }

  /**
   * Effective proxy for one account: per-account override first, then the pool-level default.
   * `undefined` means "no explicit proxy" — the request then falls back to the environment proxies.
   */
  proxyFor(account: ManagedAccount | undefined | null): string | undefined {
    return resolveProxyUrl(account?.proxyUrl, this.defaultProxyUrl)
  }

  private load(): AccountPoolData {
    if (!existsSync(this.file)) {
      this.isBrandNew = true
      return defaultPoolData()
    }
    const raw = readFileSync(this.file, 'utf8')
    try {
      const parsed = JSON.parse(raw) as AccountPoolData
      if (parsed && Array.isArray(parsed.accounts)) {
        this.isBrandNew = false
        return {
          ...defaultPoolData(),
          ...parsed,
        }
      }
      throw new Error('Missing or invalid accounts array')
    } catch (err: unknown) {
      const corruptBackup = `${this.file}.corrupted`
      try {
        if (existsSync(corruptBackup)) {
          rmSync(corruptBackup, { force: true })
        }
        renameSync(this.file, corruptBackup)
      } catch {
        try {
          renameSync(this.file, `${this.file}.corrupted.${Date.now()}`)
        } catch {}
      }
      this.isBrandNew = true
      const empty = defaultPoolData()
      this.data = empty
      return empty
    }
  }

  private persist(): void {
    const doWrite = () => {
      try {
        const dir = dirname(this.file)
        mkdirSync(dir, { recursive: true })
        try {
          chmodSync(dir, 0o700)
        } catch {}
        const tmp = join(
          dir,
          `.pool.json.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`,
        )
        writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 })
        try {
          chmodSync(tmp, 0o600)
        } catch {}
        renameSync(tmp, this.file)
      } catch {
        // Best-effort persistence
      }
    }

    // Queue writes to serialize concurrent async persist calls
    this.writeQueue = this.writeQueue.then(doWrite, doWrite)
    // Synchronously write immediately to satisfy synchronous callers and tests
    doWrite()
  }

  /**
   * Bootstraps the primary account on first start.
   */
  private bootstrapDefaultAccount(): void {
    if (!this.isBrandNew) return
    const hasSystemHome = this.data.accounts.some((a) => a.systemHome)
    if (hasSystemHome) return

    const primary: ManagedAccount = {
      id: 'acc_primary',
      alias: '主账号 (系统登录)',
      dir: '',
      systemHome: true,
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    this.data.accounts.unshift(primary)
    this.data.primaryAccountId = primary.id
    this.persist()
  }

  private normalizeLegacyPrimary(): void {
    const primary = this.data.accounts.find((a) => a.id === 'acc_primary')
    if (!primary) {
      if (this.data.primaryAccountId && !this.data.accounts.some((a) => a.id === this.data.primaryAccountId)) {
        this.data.primaryAccountId = this.data.accounts[0]?.id
        this.persist()
      }
      return
    }
    if (primary.systemHome) return
    primary.dir = ''
    primary.systemHome = true
    if (!primary.alias || /^主账号/i.test(primary.alias) || /^备用.*账号/i.test(primary.alias)) {
      primary.alias = primary.email || '主账号 (系统登录)'
    }
    this.data.primaryAccountId = primary.id
    this.persist()
  }

  normalizeAccountAliases(): void {
    let changed = false
    for (const acc of this.data.accounts) {
      if (acc.email && (!acc.alias || /^备用.*账号/i.test(acc.alias) || /^主账号/i.test(acc.alias) || acc.alias === acc.id)) {
        if (acc.alias !== acc.email) {
          acc.alias = acc.email
          changed = true
        }
      }
    }
    if (changed) this.persist()
  }

  getPoolData(): Readonly<AccountPoolData> {
    return this.data
  }

  setMemoryToken(id: string, token: string, expiresAt?: number): void {
    this.activeMemoryTokens.set(id, {
      token,
      expiresAt: expiresAt ?? Date.now() + 55 * 60 * 1000,
    })
  }

  getMemoryToken(id: string): string | null {
    const entry = this.activeMemoryTokens.get(id)
    if (!entry) return null
    if (entry.expiresAt <= Date.now() + 10_000) {
      this.activeMemoryTokens.delete(id)
      return null
    }
    return entry.token
  }

  clearMemoryToken(id: string): void {
    this.activeMemoryTokens.delete(id)
  }

  async acquireAccount(id: string, maxConcurrent = 1): Promise<() => void> {
    let sem = this.accountSemaphores.get(id)
    if (!sem) {
      sem = new Semaphore(() => maxConcurrent)
      this.accountSemaphores.set(id, sem)
    }
    return sem.acquire()
  }

  getAccounts(): readonly ManagedAccount[] {
    return this.data.accounts
  }

  getAccount(id: string): ManagedAccount | undefined {
    return this.data.accounts.find((a) => a.id === id)
  }

  createStagingSlot(): { id: string; dir: string } {
    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const dir = join(this.baseDir, `staging_${id}`)
    const geminiDir = join(dir, '.gemini')
    const tokenDir = join(geminiDir, 'antigravity-cli')
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
      chmodSync(geminiDir, 0o700)
      chmodSync(tokenDir, 0o700)
    } catch {}
    return { id, dir }
  }

  commitStagingAccount(id: string, dir: string, alias?: string, email?: string, proxyUrl?: string): ManagedAccount {
    const finalDir = join(this.baseDir, id)
    try {
      if (existsSync(dir)) {
        renameSync(dir, finalDir)
        try {
          chmodSync(finalDir, 0o700)
        } catch {}
      }
    } catch {
      // If rename fails, keep dir
    }
    const isAutoName = !alias || /^备用.*账号/i.test(alias) || /^主账号/i.test(alias)
    const effectiveAlias = isAutoName ? (email || id) : alias
    const newAccount: ManagedAccount = {
      id,
      alias: effectiveAlias,
      dir: existsSync(finalDir) ? finalDir : dir,
      ...(email ? { email } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    this.data.accounts.push(newAccount)
    this.persist()
    return newAccount
  }

  cleanupStagingSlot(dir: string): void {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup error
    }
  }

  sweepStaleStaging(): number {
    let removed = 0
    try {
      for (const entry of readdirSync(this.baseDir)) {
        if (!entry.startsWith('staging_')) continue
        rmSync(join(this.baseDir, entry), { recursive: true, force: true })
        removed++
      }
    } catch {
      // Ignore sweep errors
    }
    return removed
  }

  sweepOldLogs(maxDays = 7): number {
    const maxAgeMs = Math.max(1, maxDays) * 86_400_000
    const now = Date.now()
    let removed = 0

    const targetLogDirs = [
      join(homedir(), '.gemini', 'antigravity-cli', 'log'),
    ]

    for (const acc of this.data.accounts) {
      if (acc.dir) {
        targetLogDirs.push(join(acc.dir, '.gemini', 'antigravity-cli', 'log'))
      }
    }

    for (const logDir of targetLogDirs) {
      if (!existsSync(logDir)) continue
      try {
        const files = readdirSync(logDir)
        for (const f of files) {
          if (!f.startsWith('cli-') || !f.endsWith('.log')) continue
          const fp = join(logDir, f)
          try {
            const st = statSync(fp)
            if (now - st.mtimeMs > maxAgeMs) {
              rmSync(fp, { force: true })
              removed++
            }
          } catch {
            // Ignore file error
          }
        }
      } catch {
        // Ignore dir error
      }
    }

    return removed
  }

  createAccountSlot(alias?: string): ManagedAccount {
    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const dir = join(this.baseDir, id)
    const geminiDir = join(dir, '.gemini')
    const tokenDir = join(geminiDir, 'antigravity-cli')
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(dir, 0o700)
      chmodSync(geminiDir, 0o700)
      chmodSync(tokenDir, 0o700)
    } catch {}

    const isAutoName = !alias || /^备用.*账号/i.test(alias) || /^主账号/i.test(alias)
    const effectiveAlias = isAutoName ? id : alias
    const newAccount: ManagedAccount = {
      id,
      alias: effectiveAlias,
      dir,
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    this.data.accounts.push(newAccount)
    this.persist()
    return newAccount
  }

  deleteAccount(id: string): boolean {
    const idx = this.data.accounts.findIndex((a) => a.id === id)
    if (idx === -1) return false
    const [removed] = this.data.accounts.splice(idx, 1)
    if (removed) {
      try {
        if (existsSync(removed.dir)) {
          rmSync(removed.dir, { recursive: true, force: true })
        }
      } catch {
        // Ignore deletion errors
      }
    }
    if (this.data.primaryAccountId === id) {
      this.data.primaryAccountId = this.data.accounts[0]?.id
    }
    if (this.data.pinnedAccountId === id) {
      this.data.pinnedAccountId = undefined
    }
    for (const [fam, accId] of this.runtimeActiveAccountIds.entries()) {
      if (accId === id) this.runtimeActiveAccountIds.delete(fam as ModelFamily)
    }
    if (this.data.activeAccountIds) {
      for (const [fam, accId] of Object.entries(this.data.activeAccountIds)) {
        if (accId === id) delete this.data.activeAccountIds[fam as ModelFamily]
      }
    }
    this.persist()
    return true
  }

  setAccountProxy(id: string, proxyUrl?: string): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    acc.proxyUrl = proxyUrl?.trim() ? proxyUrl.trim() : undefined
    this.persist()
    return true
  }

  setAccountAlias(id: string, alias: string): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    const trimmed = alias.trim()
    acc.alias = trimmed || acc.email || acc.id
    this.persist()
    return true
  }

  setAccountEnabled(id: string, enabled: boolean): boolean {
    const acc = this.getAccount(id)
    if (!acc) return false
    acc.enabled = enabled
    if (!enabled) {
      for (const [fam, accId] of this.runtimeActiveAccountIds.entries()) {
        if (accId === id) this.runtimeActiveAccountIds.delete(fam as ModelFamily)
      }
      if (this.data.activeAccountIds) {
        for (const [fam, accId] of Object.entries(this.data.activeAccountIds)) {
          if (accId === id) delete this.data.activeAccountIds[fam as ModelFamily]
        }
      }
      if (this.data.pinnedAccountId === id) {
        this.data.pinnedAccountId = undefined
      }
      delete acc.pinned
    }
    this.persist()
    return true
  }

  markAuthRequired(id: string, reason?: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.authRequired = true
    acc.authError = reason || 'Authentication expired or revoked (invalid_grant)'
    for (const [fam, accId] of this.runtimeActiveAccountIds.entries()) {
      if (accId === id) this.runtimeActiveAccountIds.delete(fam as ModelFamily)
    }
    if (this.data.activeAccountIds) {
      for (const [fam, accId] of Object.entries(this.data.activeAccountIds)) {
        if (accId === id) delete this.data.activeAccountIds[fam as ModelFamily]
      }
    }
    this.persist()
  }

  resetAccountIdentity(id: string, newEmail: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.email = newEmail
    if (!acc.alias || /^备用.*账号/i.test(acc.alias) || /^主账号/i.test(acc.alias) || acc.alias === acc.id) {
      acc.alias = newEmail
    }
    acc.cooldowns = {}
    acc.quotas = {}
    delete acc.authRequired
    delete acc.authError
    // The slot now belongs to a different Google identity; the old identity's verification wall
    // says nothing about the new one.
    delete acc.accountIssue
    this.normalizeAccountAliases()
    this.persist()
  }

  clearAuthRequired(id: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    delete acc.authRequired
    delete acc.authError
    this.persist()
  }

  /**
   * Record an ACCOUNT-LEVEL upstream block (CSPA verification wall / ToS violation). This is
   * deliberately NOT `markAuthRequired`: the credential is valid and re-authenticating cannot
   * lift the wall — the user has to verify / appeal in a browser at the carried URL.
   *
   * The record is OBSERVABILITY ONLY: it does not gate {@link isAccountHealthy} or scheduling,
   * because the AICode generation channel still serves these accounts at 200 while the primary
   * CSPA endpoint answers the wall (ops/diag/goal-binary/report.md). It is cleared by real
   * recovery evidence: `recordSuccess` and a 200 from `retrieveUserQuotaSummary`.
   *
   * Re-observing the same block only refreshes `detectedAt`; it never stacks or escalates.
   */
  markAccountBlocked(id: string, issue: { kind: AccountIssue['kind']; message?: string; url?: string }): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.accountIssue = {
      kind: issue.kind,
      ...(issue.message ? { message: issue.message } : {}),
      ...(issue.url ? { url: issue.url } : {}),
      detectedAt: Date.now(),
    }
    this.persist()
  }

  /** Convenience wrapper: the VALIDATION_REQUIRED verification wall. */
  markValidationRequired(id: string, opts?: { message?: string; url?: string }): void {
    this.markAccountBlocked(id, { kind: 'validation_required', ...opts })
  }

  /**
   * Clear an account-level block. Only real recovery evidence may call this (a successful
   * generation, or a 200 from `retrieveUserQuotaSummary`); a merely valid token is NOT evidence
   * the wall lifted, so `clearAuthRequired` intentionally does not touch `accountIssue`.
   */
  clearAccountBlocked(id: string): void {
    const acc = this.getAccount(id)
    if (!acc || !acc.accountIssue) return
    delete acc.accountIssue
    this.persist()
  }

  /** Flat list of every account-level block, shaped for the `/status` and `/pool` surfaces. */
  getAccountIssues(): AccountIssueSummary[] {
    const out: AccountIssueSummary[] = []
    for (const acc of this.data.accounts) {
      const issue = acc.accountIssue
      if (!issue) continue
      out.push({
        accountId: acc.id,
        ...(acc.email ? { email: acc.email } : {}),
        kind: issue.kind,
        ...(issue.message ? { message: issue.message } : {}),
        ...(issue.url ? { url: issue.url } : {}),
        ...(typeof issue.detectedAt === 'number' ? { detectedAt: issue.detectedAt } : {}),
      })
    }
    return out
  }

  setPrimaryAccount(id: string): boolean {
    const idx = this.data.accounts.findIndex((a) => a.id === id)
    if (idx === -1) return false
    this.data.primaryAccountId = id
    const [acc] = this.data.accounts.splice(idx, 1)
    if (acc) this.data.accounts.unshift(acc)
    this.data.activeAccountIds = {
      google: id,
      anthropic: id,
      openai: id,
    }
    this.runtimeActiveAccountIds.set('google', id)
    this.runtimeActiveAccountIds.set('anthropic', id)
    this.runtimeActiveAccountIds.set('openai', id)
    this.persist()
    return true
  }

  pinAccount(id: string | null): boolean {
    if (!id) {
      this.data.pinnedAccountId = undefined
      for (const acc of this.data.accounts) {
        delete acc.pinned
      }
      this.persist()
      return true
    }
    const acc = this.getAccount(id)
    if (!acc || !acc.enabled) return false
    this.data.pinnedAccountId = id
    for (const a of this.data.accounts) {
      if (a.id === id) {
        a.pinned = true
      } else {
        delete a.pinned
      }
    }
    this.runtimeActiveAccountIds.set('google', id)
    this.runtimeActiveAccountIds.set('anthropic', id)
    this.runtimeActiveAccountIds.set('openai', id)
    this.persist()
    return true
  }

  getPinnedAccount(): ManagedAccount | null {
    if (this.data.pinnedAccountId) {
      return this.getAccount(this.data.pinnedAccountId) ?? null
    }
    return this.data.accounts.find((a) => a.pinned) ?? null
  }

  reorderAccounts(ids: string[]): boolean {
    const map = new Map(this.data.accounts.map((a) => [a.id, a]))
    const reordered: ManagedAccount[] = []
    for (const id of ids) {
      const acc = map.get(id)
      if (acc) {
        reordered.push(acc)
        map.delete(id)
      }
    }
    for (const remaining of map.values()) {
      reordered.push(remaining)
    }
    this.data.accounts = reordered
    this.persist()
    return true
  }

  setMode(mode: 'sequential' | 'round-robin'): void {
    this.data.mode = mode
    this.persist()
  }

  updateAccountQuotas(id: string, quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>, email?: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.quotas = {
      ...acc.quotas,
      ...quotas,
    }
    if (email) {
      acc.email = email
      if (!acc.alias || /^备用.*账号/i.test(acc.alias) || /^主账号/i.test(acc.alias) || acc.alias === acc.id) {
        acc.alias = email
      }
    }
    // A quota write is the moment stale model-quota snapshots get retired: entries whose reset
    // window already passed can no longer constrain the account and would otherwise sit in
    // pool.json forever, poisoning ordering (ops/diag/goal-live/report.md §6.5).
    this.pruneModelQuotas(acc, Date.now())
    this.normalizeAccountAliases()
    this.persist()
  }

  recordFailure(
    id: string,
    family: ModelFamily,
    reason: string,
    serverResetTime?: string | number,
    opts?: RecordFailureOptions,
  ): void {
    const acc = this.getAccount(id)
    if (!acc) return

    const now = Date.now()
    const modelId = opts?.modelId?.trim()
    const prev = modelId ? acc.modelCooldowns?.[modelId] : acc.cooldowns[family]

    // R1/R2: failures are counted per FIXED escalation window, not per failure.
    // - Window expired (or absent): the counter resets to 1 and a new window opens anchored at
    //   `now`, so a recovered account never inherits a stale 30/45/60-minute count.
    // - Window active: the deadline is anchored at the window's first failure time (recorded in
    //   `escalationAnchor`), never re-derived from the last failure time, so repeated failures
    //   converge to `anchor + maxCooldownMs` instead of sliding the window forward forever.
    const prevFailures =
      typeof prev?.consecutiveFailures === 'number' && Number.isFinite(prev.consecutiveFailures)
        ? prev.consecutiveFailures
        : 0
    const windowExpired =
      !prev ||
      typeof prev.cooldownUntil !== 'number' ||
      !Number.isFinite(prev.cooldownUntil) ||
      prev.cooldownUntil <= now
    const failures = windowExpired ? 1 : prevFailures + 1
    const escalationAnchor = windowExpired ? now : deriveEscalationAnchor(prev as FamilyCooldownState, prevFailures, this.data)
    // A rate limit with no upstream hint opens a short probe window; every other failure keeps
    // `defaultCooldownMs`. Escalation multiplies the base window and still caps at `maxCooldownMs`.
    const rateLimited = opts?.failureKind === 'rate_limit'
    const baseWindowMs = rateLimited ? UNHINTED_RATE_LIMIT_COOLDOWN_MS : this.data.defaultCooldownMs
    const localDeadline = escalationAnchor + Math.min(baseWindowMs * failures, this.data.maxCooldownMs)

    // Upstream hints win for rate limits, but a zero/near-zero hint would retry an account that
    // just failed immediately, and an oversized one would lock it past the pool ceiling — clamp
    // both ends. Non-rate-limit failures keep the legacy hint semantics untouched.
    const clampHint = (hintMs: number): number =>
      rateLimited
        ? Math.min(Math.max(hintMs, MIN_RATE_LIMIT_HINT_COOLDOWN_MS), this.data.maxCooldownMs)
        : hintMs

    let cooldownUntil: number
    if (typeof serverResetTime === 'number') {
      if (Number.isFinite(serverResetTime) && serverResetTime > 0) {
        cooldownUntil = now + clampHint(serverResetTime)
      } else {
        cooldownUntil = localDeadline
      }
    } else {
      const resetStr = serverResetTime ?? opts?.resetTime
      const parsedDuration = parseResetDurationMs(resetStr || reason)

      if (resetStr && !parsedDuration) {
        const parsed = Date.parse(resetStr)
        if (!Number.isNaN(parsed) && parsed > now) {
          cooldownUntil = now + clampHint(parsed - now + 10_000) // 10s safety buffer
        } else {
          cooldownUntil = localDeadline
        }
      } else if (parsedDuration && parsedDuration > 0) {
        cooldownUntil = now + clampHint(parsedDuration + 10_000)
      } else {
        cooldownUntil = localDeadline
      }
    }

    if (modelId) {
      acc.modelCooldowns ??= {}
      acc.modelCooldowns[modelId] = {
        cooldownUntil,
        until: cooldownUntil,
        reason,
        consecutiveFailures: failures,
        escalationAnchor,
        updatedAt: now,
      }
      if (opts?.quotaExhausted) {
        acc.modelQuotas ??= {}
        acc.modelQuotas[modelId] = {
          ...acc.modelQuotas[modelId],
          remainingFraction: 0,
          ...(opts.resetTime !== undefined ? { resetTime: opts.resetTime } : {}),
          updatedAt: Date.now(),
        }
      }
    } else {
      acc.cooldowns[family] = {
        cooldownUntil,
        until: cooldownUntil,
        reason,
        consecutiveFailures: failures,
        escalationAnchor,
        updatedAt: now,
      }
      if (opts?.quotaExhausted) {
        acc.quotas[family] = {
          ...acc.quotas[family],
          remainingFraction: 0,
          ...(opts.resetTime !== undefined ? { resetTime: opts.resetTime } : {}),
          updatedAt: Date.now(),
        }
      }
    }
    this.persist()
  }

  /**
   * Soft-fail an account for ONE model only (upstream 403 / "no such model for this user").
   *
   * This is deliberately NOT `markAuthRequired`: a 403 says "this credential may be fine, but not
   * for this model". Quarantining the whole account turns a model mismatch into a pool-wide
   * "sign in again" error, which is what made the pool report
   * `No authenticated Antigravity account available` while every account was actually signed in.
   * Repeated refusals for the same model escalate the quarantine within
   * {@link MODEL_UNSUPPORTED_MAX_COOLDOWN_MS}.
   *
   * The verdict is written to BOTH the hot map and `account.modelCooldowns[modelBase]`, and
   * persisted. Keeping it in memory alone was the root cause of the observed failover loop: the
   * quarantine expired (or the host restarted), the same entitled-but-refused accounts were picked
   * first again because they had the highest remaining quota, and each cycle burned 1-2 s per
   * account before failing over.
   */
  recordModelUnsupported(id: string, family: ModelFamily, wireModel: string, reason?: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    const now = Date.now()
    const key = modelQuarantineKey(id, family, wireModel)
    const base = modelBaseOf(wireModel)
    // The persisted entry is the source of truth for the strike: after a restart the hot map is
    // empty, and reading only the hot map would restart the ladder at 5 min forever.
    const persisted = acc.modelCooldowns?.[base]
    const strike = Math.max(persisted?.strike ?? 0, this.modelQuarantine.get(key)?.strike ?? 0) + 1
    const entryReason = reason || `Model '${wireModel}' refused by this account`
    const state: ModelQuarantineState = {
      cooldownUntil: now + modelUnsupportedCooldownMs(strike),
      reason: entryReason,
      consecutiveFailures: strike,
      strike,
    }
    this.modelQuarantine.set(key, state)
    acc.modelCooldowns ??= {}
    acc.modelCooldowns[base] = {
      cooldownUntil: state.cooldownUntil,
      until: state.cooldownUntil,
      reason: state.reason,
      consecutiveFailures: state.consecutiveFailures,
      strike: state.strike,
      // Honest window anchor for this 403 quarantine: keeps a later `recordFailure` from
      // mis-deriving the window start from a legacy entry.
      escalationAnchor: now,
      updatedAt: now,
    }
    // Opportunistic GC: a long-lived pool must not keep every 403 verdict it has ever seen. The
    // entry just written is live, so it survives its own prune pass.
    this.pruneModelCooldowns(acc, now)
    this.persist()
  }

  /**
   * Remove expired model cooldowns from one account. Returns true when anything was dropped so the
   * caller can persist the smaller record. Entries with a corrupt/missing deadline are treated as
   * expired — a dead entry that no reader can honour is worse than no entry.
   */
  private pruneModelCooldowns(acc: ManagedAccount, now: number): boolean {
    const map = acc.modelCooldowns
    if (!map) return false
    let pruned = false
    for (const [key, entry] of Object.entries(map)) {
      const deadline = entry?.cooldownUntil
      if (!entry || typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= now) {
        delete map[key]
        pruned = true
      }
    }
    if (pruned && Object.keys(map).length === 0) delete acc.modelCooldowns
    else if (Object.keys(map).length === 0) {
      // An empty map is noise in `pool.json` and in `/status`: drop the field instead of leaving
      // `modelCooldowns: {}` behind for the UI to interpret.
      delete acc.modelCooldowns
      return true
    }
    return pruned
  }

  /**
   * Drop model-quota entries that can no longer constrain the account — see
   * {@link isModelQuotaEntryLive}. Entries that are still live (future reset window, or quota
   * above zero) are never touched. Returns true when at least one entry was removed.
   */
  private pruneModelQuotas(acc: ManagedAccount, now: number): boolean {
    const map = acc.modelQuotas
    if (!map) return false
    let pruned = false
    for (const [key, entry] of Object.entries(map)) {
      if (!isModelQuotaEntryLive(entry, now)) {
        delete map[key]
        pruned = true
      }
    }
    if (pruned && Object.keys(map).length === 0) delete acc.modelQuotas
    return pruned
  }

  /**
   * Current model quarantine for an account, or null when none applies (expired entries cleared).
   * A persisted `modelCooldowns[modelBase]` written by an earlier process — or an earlier failover
   * round — is hydrated into the hot map, so a restart does not re-admit an account Google just
   * refused.
   */
  getModelQuarantine(id: string, family: ModelFamily, wireModel: string): ModelQuarantineState | null {
    const key = modelQuarantineKey(id, family, wireModel)
    const now = Date.now()
    const hot = this.modelQuarantine.get(key)
    if (hot) {
      if (hot.cooldownUntil <= now) {
        this.modelQuarantine.delete(key)
        return null
      }
      return hot
    }
    const acc = this.getAccount(id)
    if (!acc) return null
    const persisted = activeModelCooldownOf(acc, wireModel, now)
    // Only a 403 quarantine carries `strike`. A plain rate-limit cooldown stays handled by the
    // model-cooldown check in `isAccountHealthy` and must not seed the escalation ladder.
    if (!persisted || typeof persisted.strike !== 'number') return null
    const state: ModelQuarantineState = {
      cooldownUntil: persisted.cooldownUntil,
      reason: persisted.reason,
      consecutiveFailures: persisted.consecutiveFailures ?? persisted.strike,
      strike: persisted.strike,
    }
    this.modelQuarantine.set(key, state)
    return state
  }

  /** Drop model quarantines (all accounts / one account / one family). Used by `/ccl` remediation. */
  clearModelQuarantine(id?: string, family?: ModelFamily): void {
    let cleared = false
    for (const key of [...this.modelQuarantine.keys()]) {
      const parts = key.split('|')
      const accId = parts[0] ?? ''
      const accFamily = parts[1] ?? ''
      if (id && accId !== id) continue
      if (family && accFamily !== family) continue
      this.modelQuarantine.delete(key)
      // Third key segment is the model base: drop the same entry from the persisted map, otherwise
      // a remediation click is silently undone by the next restart.
      const base = parts.slice(2).join('|')
      const acc = this.getAccount(accId)
      if (acc?.modelCooldowns?.[base]) {
        delete acc.modelCooldowns[base]
        if (Object.keys(acc.modelCooldowns).length === 0) delete acc.modelCooldowns
      }
      cleared = true
    }
    if (cleared) this.persist()
  }

  recordSuccess(id: string, family: ModelFamily, wireModel?: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.lastUsedAt = Date.now()
    if (acc.authRequired) {
      delete acc.authRequired
      delete acc.authError
    }
    // A request this account actually served is proof the account-level block lifted: upstream
    // only answers 200 once verification (or the appeal) has gone through.
    delete acc.accountIssue
    if (acc.cooldowns[family]) {
      delete acc.cooldowns[family]
    }
    const modelKey = wireModel?.trim()
    if (modelKey) {
      // A request that this exact account+model actually served is the proof the verdict no longer
      // holds: clear the hot copy AND the persisted entry, which resets the strike ladder to zero.
      this.modelQuarantine.delete(modelQuarantineKey(acc.id, family, modelKey))
      for (const key of modelCooldownKeys(modelKey)) {
        if (acc.modelCooldowns?.[key]) delete acc.modelCooldowns[key]
      }
    }
    const now = Date.now()
    this.pruneModelCooldowns(acc, now)
    this.pruneModelQuotas(acc, now)
    this.persist()
  }

  clearCooldown(id?: string, family?: ModelFamily, wireModel?: string): void {
    const modelKey = wireModel?.trim()
    const clearForAccount = (acc: ManagedAccount) => {
      if (modelKey) {
        if (acc.modelCooldowns) delete acc.modelCooldowns[modelKey]
        return
      }
      if (family) {
        delete acc.cooldowns[family]
        if (acc.modelCooldowns) {
          for (const m of Object.keys(acc.modelCooldowns)) {
            if (modelFamilyOf(m) === family) delete acc.modelCooldowns[m]
          }
        }
      } else {
        acc.cooldowns = {}
        if (acc.modelCooldowns) acc.modelCooldowns = {}
      }
    }
    if (id) {
      const acc = this.getAccount(id)
      if (!acc) return
      clearForAccount(acc)
    } else {
      for (const acc of this.data.accounts) {
        clearForAccount(acc)
      }
    }
    this.persist()
  }

  /**
   * Health check for scheduling.
   *
   * Overloads keep every existing caller working: the third argument is the wire model when it is
   * a string (`isAccountHealthy(acc, 'google', 'gemini-4-hydrogen-high')`) and the low-quota
   * threshold when it is a number. Passing no third argument behaves exactly as before.
   */
  isAccountHealthy(account: ManagedAccount, family: ModelFamily, wireModel?: string): boolean
  isAccountHealthy(account: ManagedAccount, family: ModelFamily, threshold: number, wireModel?: string): boolean
  isAccountHealthy(
    account: ManagedAccount,
    family: ModelFamily,
    thresholdOrWireModel?: number | string,
    maybeWireModel?: string,
  ): boolean {
    const threshold =
      typeof thresholdOrWireModel === 'number' ? thresholdOrWireModel : this.lowQuotaThreshold
    const wireModel =
      typeof thresholdOrWireModel === 'string' ? thresholdOrWireModel : maybeWireModel
    if (!account.enabled || account.authRequired) return false
    // NOTE: `accountIssue` (CSPA verification wall / ToS violation) is deliberately NOT a
    // scheduling gate. The CSPA 403 blocks the primary generation endpoint, but the AICode
    // generation channel (aicode.googleapis.com) still serves these accounts at 200
    // (ops/diag/goal-binary/report.md), so an account with a valid token stays schedulable; the
    // issue is observability only (getAccountHealth / getAccountIssues) and is cleared by
    // recordSuccess or a 200 quota summary.
    const now = Date.now()
    const cd = account.cooldowns[family]
    if (cd && cd.cooldownUntil > now) return false
    const quota = account.quotas[family]
    if (quota && typeof quota.remainingFraction === 'number' && quota.remainingFraction <= threshold) {
      if (quota.resetTime) {
        const resetMs = Date.parse(quota.resetTime)
        if (!Number.isNaN(resetMs) && resetMs > now) return false
      }
    }
    if (quota && typeof quota.weeklyFraction === 'number' && quota.weeklyFraction <= 0.01) {
      if (quota.weeklyResetTime) {
        const resetMs = Date.parse(quota.weeklyResetTime)
        if (!Number.isNaN(resetMs) && resetMs > now) return false
      }
    }
    if (wireModel?.trim()) {
      const modelKey = wireModel.trim()
      // Model-level entitlement: a roster that publishes this family and refuses the model
      // disqualifies the account; a roster that says nothing about the family leaves it eligible.
      if (modelEntitlementOf(account, family, wireModel).state === 'denied') return false
      // Soft 403 quarantine recorded earlier for this exact model base.
      if (this.getModelQuarantine(account.id, family, wireModel)) return false
      // Model-level cooldown recorded via recordFailure(..., { modelId }) (exact wire id) or the
      // persisted 403 quarantine (effort-stripped base). Expired entries are pruned while reading.
      if (activeModelCooldownOf(account, wireModel, now)) return false
      // Model-level quota exhaustion recorded via recordFailure(..., { modelId, quotaExhausted: true }).
      // Only entries whose reset window is still open constrain the account: an rf=0 snapshot with
      // a resetTime that already passed must not block forever (see isModelQuotaEntryLive).
      const modelQuota = account.modelQuotas?.[modelKey]
      if (
        isModelQuotaEntryLive(modelQuota, now) &&
        typeof modelQuota?.remainingFraction === 'number' &&
        modelQuota.remainingFraction <= threshold
      ) {
        return false
      }
    }
    return true
  }

  /**
   * Pick a schedulable account. When `wireModel` is given, entitlement filtering happens HERE so
   * every strategy below (pin, round-robin, sticky drain) only ever sees accounts that can serve
   * the requested model. Without `wireModel` the behaviour is unchanged.
   */
  selectAccount(family: ModelFamily, wireModel?: string): ManagedAccount | null {
    const candidates = this.data.accounts.filter((acc) =>
      this.isAccountHealthy(acc, family, wireModel),
    )

    if (candidates.length === 0) return null

    // 0. Pin check: if a pinned account is configured and healthy, ALWAYS prefer it!
    const pinned = this.getPinnedAccount()
    if (pinned && candidates.some((c) => c.id === pinned.id)) {
      this.runtimeActiveAccountIds.set(family, pinned.id)
      return pinned
    }

    // Round-robin: rotation fairness. Sorting by remaining quota descending drains one account until
    // it is exhausted while the others idle, and it re-places the same entitled-but-refused accounts
    // at the head of the queue on every cycle. Least recently used first is the fair order; a quota
    // advantage overrides it only when it is big enough to matter (>= 20 percentage points), so a
    // nearly-exhausted account is still skipped.
    if (this.data.mode === 'round-robin' && candidates.length > 1) {
      const now = Date.now()
      const modelKey = wireModel?.trim()
      const remainingOf = (acc: ManagedAccount): number => {
        // Stale model-level entries (reset window already passed) must not drag an account down
        // the queue: isModelQuotaEntryLive ignores them here exactly like isAccountHealthy does,
        // and the family-level snapshot is the fallback.
        const modelQuota =
          modelKey && isModelQuotaEntryLive(acc.modelQuotas?.[modelKey], now)
            ? acc.modelQuotas?.[modelKey]
            : undefined
        const frac =
          modelQuota?.remainingFraction ?? acc.quotas[family]?.remainingFraction ?? 1.0
        return typeof frac === 'number' && Number.isFinite(frac) ? frac : 1.0
      }
      const lastTouchedOf = (acc: ManagedAccount): number => {
        const persisted =
          typeof acc.lastUsedAt === 'number' && Number.isFinite(acc.lastUsedAt) ? acc.lastUsedAt : 0
        return Math.max(persisted, this.selectionTimes.get(acc.id) ?? 0)
      }
      const attemptOf = (acc: ManagedAccount): number => this.selectionAttempts.get(acc.id) ?? 0
      // Deterministic ordering: recency, then attempt order (the tie-break that survives stamps
      // landing in the same millisecond), then pool order, then id. Same input, same pick, always.
      const byRecency = (a: { acc: ManagedAccount; index: number }, b: { acc: ManagedAccount; index: number }): number =>
        lastTouchedOf(a.acc) - lastTouchedOf(b.acc) ||
        attemptOf(a.acc) - attemptOf(b.acc) ||
        a.index - b.index ||
        (a.acc.id < b.acc.id ? -1 : a.acc.id > b.acc.id ? 1 : 0)
      const byRemaining = (a: { acc: ManagedAccount; index: number }, b: { acc: ManagedAccount; index: number }): number =>
        remainingOf(b.acc) - remainingOf(a.acc) ||
        a.index - b.index ||
        (a.acc.id < b.acc.id ? -1 : a.acc.id > b.acc.id ? 1 : 0)

      const ranked = candidates.map((acc, index) => ({ acc, index }))
      const lruPick = ranked.slice().sort(byRecency)[0]!
      const richestPick = ranked.slice().sort(byRemaining)[0]!
      const chosen =
        remainingOf(richestPick.acc) - remainingOf(lruPick.acc) >= SELECTION_QUOTA_PRIORITY_MARGIN
          ? richestPick
          : lruPick

      // Stamp the attempt (not only the success) so the account just used moves to the back.
      this.selectionTimes.set(chosen.acc.id, Date.now())
      this.selectionAttemptSeq += 1
      this.selectionAttempts.set(chosen.acc.id, this.selectionAttemptSeq)
      this.runtimeActiveAccountIds.set(family, chosen.acc.id)
      return chosen.acc
    }

    // Default 'sequential' (Sticky Sequential Drain): — 恢复原始逻辑
    const activeId = this.runtimeActiveAccountIds.get(family) ?? this.data.activeAccountIds?.[family]
    if (activeId) {
      const activeCandidate = candidates.find((a) => a.id === activeId)
      if (activeCandidate) {
        this.runtimeActiveAccountIds.set(family, activeCandidate.id)
        return activeCandidate
      }
    }

    let nextAccount: ManagedAccount = candidates[0]!
    if (activeId) {
      const currentIndex = this.data.accounts.findIndex((a) => a.id === activeId)
      if (currentIndex !== -1) {
        const total = this.data.accounts.length
        for (let i = 1; i < total; i++) {
          const checkAcc = this.data.accounts[(currentIndex + i) % total]!
          if (candidates.some((c) => c.id === checkAcc.id)) {
            nextAccount = checkAcc
            break
          }
        }
      }
    }

    this.runtimeActiveAccountIds.set(family, nextAccount.id)
    return nextAccount
  }

  /**
   * Absolute wall-clock ms when the pool is expected to reset — the earliest live deadline across
   * candidate accounts (per-account/per-model cooldowns plus quota reset anchors), or null.
   * `getEarliestResetCountdown` is the relative convenience view of this value.
   */
  getEarliestResetAt(family: ModelFamily, wireModel?: string): number | null {
    const now = Date.now()
    const modelKey = wireModel?.trim()
    let earliest: number | null = null
    for (const acc of this.data.accounts) {
      if (!acc.enabled || acc.authRequired) continue
      let accReset: number | null = null
      const cd = acc.cooldowns[family]
      if (cd && cd.cooldownUntil > now) {
        accReset = Math.max(accReset ?? 0, cd.cooldownUntil)
      }
      if (modelKey) {
        const modelCd = activeModelCooldownOf(acc, modelKey, now)
        if (modelCd) {
          accReset = Math.max(accReset ?? 0, modelCd.cooldownUntil)
        }
        const modelQuota = acc.modelQuotas?.[modelKey]
        if (
          modelQuota &&
          typeof modelQuota.remainingFraction === 'number' &&
          modelQuota.remainingFraction <= this.lowQuotaThreshold &&
          modelQuota.resetTime
        ) {
          const resetMs = Date.parse(modelQuota.resetTime)
          if (!Number.isNaN(resetMs) && resetMs > now) {
            accReset = Math.max(accReset ?? 0, resetMs)
          }
        }
      }
      const quota = acc.quotas[family]
      if (quota && typeof quota.remainingFraction === 'number' && quota.remainingFraction <= this.lowQuotaThreshold) {
        if (quota.resetTime) {
          const resetMs = Date.parse(quota.resetTime)
          if (!Number.isNaN(resetMs) && resetMs > now) {
            accReset = Math.max(accReset ?? 0, resetMs)
          }
        }
      }
      if (quota && typeof quota.weeklyFraction === 'number' && quota.weeklyFraction <= 0.01) {
        if (quota.weeklyResetTime) {
          const resetMs = Date.parse(quota.weeklyResetTime)
          if (!Number.isNaN(resetMs) && resetMs > now) {
            accReset = Math.max(accReset ?? 0, resetMs)
          }
        }
      }
      if (accReset !== null) {
        if (earliest === null || accReset < earliest) {
          earliest = accReset
        }
      }
    }
    return earliest
  }

  getEarliestResetCountdown(family: ModelFamily, wireModel?: string): number | null {
    const at = this.getEarliestResetAt(family, wireModel)
    if (at === null) return null
    return Math.max(0, at - Date.now())
  }

  /**
   * Pool verdict for one family. With `wireModel` the verdict is model-aware: when every signed-in
   * account publishes a model list that excludes the requested model, the reason is
   * `model_not_available` — NOT `auth_required`, which would send the user to `/ccl auth` for a
   * problem re-authenticating cannot fix.
   */
  getFamilyStatus(family: ModelFamily, wireModel?: string): FamilyStatus {
    const accounts = this.data.accounts
    if (accounts.length === 0) {
      return { hasAccount: false, suppressed: false, reason: 'no_accounts', resetInMs: null, resetAtMs: null }
    }

    const enabledAccounts = accounts.filter((a) => a.enabled)
    if (enabledAccounts.length === 0) {
      return { hasAccount: false, suppressed: false, reason: 'disabled', resetInMs: null, resetAtMs: null }
    }

    const authValidAccounts = enabledAccounts.filter((a) => !a.authRequired)
    if (authValidAccounts.length === 0) {
      return { hasAccount: false, suppressed: false, reason: 'auth_required', resetInMs: null, resetAtMs: null }
    }

    const candidate = this.selectAccount(family, wireModel)
    if (candidate) {
      return { hasAccount: true, suppressed: false, resetInMs: null, resetAtMs: null }
    }

    // NOTE: account-level issues (CSPA verification wall / ToS violation) do NOT suppress the
    // family here: those accounts remain schedulable through the AICode generation channel
    // (ops/diag/goal-binary/report.md), and the wall verdict belongs to the attempt-failure path
    // (classifyPoolFailure), not to pool scheduling.

    if (wireModel?.trim()) {
      // Entitlement blocks scheduling only when every signed-in account is KNOWN not to serve the
      // model. Accounts whose roster was never refreshed, or that never list this model family,
      // stay "unknown = allowed".
      const allKnownUnsupported = authValidAccounts.every(
        (a) => modelEntitlementOf(a, family, wireModel).state === 'denied',
      )
      if (allKnownUnsupported) {
        return { hasAccount: true, suppressed: true, reason: 'model_not_available', resetInMs: null, resetAtMs: null }
      }
    }

    const modelKey = wireModel?.trim()
    const now = Date.now()
    const resetAtMs = this.getEarliestResetAt(family, modelKey)
    const resetInMs = resetAtMs === null ? null : Math.max(0, resetAtMs - now)
    const hasRateLimitCooldown = authValidAccounts.some(
      (a) =>
        (a.cooldowns[family] && a.cooldowns[family]!.cooldownUntil > now) ||
        (modelKey ? activeModelCooldownOf(a, modelKey, now) !== null : false),
    )
    const reason = hasRateLimitCooldown ? 'rate_limited' : 'quota_exhausted'

    return {
      hasAccount: true,
      suppressed: true,
      reason,
      resetInMs,
      resetAtMs,
    }
  }

  /** Check if a specific account natively has entitlement for wireModel. */
  hasModelCapability(account: ManagedAccount, wireModel: string): boolean {
    return hasModelCapability(account, wireModel)
  }

  /** Check if any account in the pool (even if in cooldown) has entitlement for wireModel. */
  isModelKnownInPool(wireModel: string): boolean {
    const family = modelFamilyOf(wireModel)
    return this.data.accounts.some((acc) => acc.enabled && hasNativeModelEntitlement(acc, wireModel))
  }

  /**
   * Resolve the account that serves `wireModel` with its OWN credentials.
   *
   * No credential lending anywhere: the returned `account` is the account whose token, quota and
   * semaphore carry the request, so the session binds to it and success/failure accounting lands on
   * it. Preference order is unchanged (pin / session-bound first, then the family+model scheduling
   * strategy); `modelToUse` may still be a fallback variant, but only one this very account is
   * capable of serving.
   */
  getCapableAccount(wireModel: string, preferredAccountId?: string): CapableAccountResult | null {
    const family = modelFamilyOf(wireModel)
    const preferred = preferredAccountId ? this.getAccount(preferredAccountId) ?? null : this.getPinnedAccount()

    // 1. Preferred (pinned or session-bound) account keeps the session only while IT can serve the
    //    requested model: healthy for the family, not refused by its own roster, and clear of any
    //    model-level quarantine, cooldown or model-quota exhaustion.
    if (preferred && this.isAccountHealthy(preferred, family, wireModel)) {
      return {
        account: preferred,
        modelToUse: wireModel,
        isFallback: false,
      }
    }

    // 2. Otherwise the family+model scheduling picks the server, and that account becomes the one
    //    the session is bound to.
    const selected = this.selectAccount(family, wireModel)
    if (selected) {
      return {
        account: selected,
        modelToUse: wireModel,
        isFallback: false,
      }
    }

    // 2.5. Effort ladder fallback (Gemini 4 effort variants only): no account serves the requested
    //      variant, but the family may still have a lower rung some account can carry. Walk the same
    //      ladder downward (xhigh -> high -> medium -> low, built from the effort-stripped base) and
    //      serve the first rung any healthy, entitled account can carry - this is strictly BEFORE the
    //      sonar fallback, which is a different model. No rung is constructed below `low`, and
    //      non-Gemini-4 models never enter the ladder.
    const ladderVariants = effortFallbackVariants(wireModel)
    if (ladderVariants !== null) {
      for (const variant of ladderVariants) {
        if (preferred && this.isAccountHealthy(preferred, family, variant)) {
          return {
            account: preferred,
            modelToUse: variant,
            isFallback: true,
          }
        }
        const variantAccount = this.selectAccount(family, variant)
        if (variantAccount) {
          return {
            account: variantAccount,
            modelToUse: variant,
            isFallback: true,
          }
        }
      }
    }

    // 3. Nothing can serve the requested Gemini 4 variant. The sonar variant is a different model,
    //    so it is resolved on its own merits: the pinned/bound account first (session affinity),
    //    then any account that can serve it - always served by that account itself.
    if (isGemini4Model(wireModel) && wireModel.trim().toLowerCase() !== G4_SONAR_MODEL) {
      if (preferred && this.isAccountHealthy(preferred, family, G4_SONAR_MODEL)) {
        return {
          account: preferred,
          modelToUse: G4_SONAR_MODEL,
          isFallback: true,
        }
      }
      const fallbackAccount = this.selectAccount(family, G4_SONAR_MODEL)
      if (fallbackAccount) {
        return {
          account: fallbackAccount,
          modelToUse: G4_SONAR_MODEL,
          isFallback: true,
        }
      }
    }

    return null
  }

  /**
   * Broadcast model catalog union across all pool accounts.
   * If any account has Gemini 4 capability (or G4 is enabled), Gemini 4 models are broadcast
   * to all accounts in the pool.
   */
  getBroadcastedCatalogModels(family: ModelFamily): string[] {
    const allModels = new Set<string>()
    for (const acc of this.data.accounts) {
      if (!acc.enabled || acc.authRequired) continue
      const listing = acc.quotas[family]?.models
      if (Array.isArray(listing)) {
        for (const m of listing) {
          const modelId = typeof m === 'string' ? m : m?.modelId
          if (typeof modelId === 'string' && isServableModelId(modelId)) {
            allModels.add(modelId.trim())
          }
        }
      }
    }
    let hasG4 = Array.from(allModels).some(isGemini4Model)
    if (!hasG4) {
      for (const acc of this.data.accounts) {
        if (!acc.enabled || acc.authRequired) continue
        if (
          hasNativeModelEntitlement(acc, 'gemini-4-hydrogen') ||
          hasNativeModelEntitlement(acc, 'gemini-4-argon') ||
          hasNativeModelEntitlement(acc, 'gemini-4-hydrogen-sonar')
        ) {
          hasG4 = true
          break
        }
      }
    }
    if (hasG4) {
      allModels.add('gemini-4-hydrogen')
      allModels.add('gemini-4-hydrogen-sonar')
      allModels.add('gemini-4-argon')
    }
    return Array.from(allModels)
  }
}
