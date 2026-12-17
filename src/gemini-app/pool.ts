// Multi-account pool manager with 1-hour silent GMS token refresh for Google Gemini App (Robin / AGSA).

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exchangeMasterTokenForAccessToken } from './gms-auth.ts'
import {
  GeminiAppError,
  type GeminiAppAccount,
  type GeminiAppAccountSummary,
  type GeminiAppPoolState,
  type GeminiAppPoolSummary,
} from './types.ts'

/**
 * Resolve the default pool file location at CONSTRUCTION time (not module load), so tests and
 * embedders that redirect the DSH home via `DSH_HOME` / `DSH_STATE_DIR` (or point straight at a
 * file with `DSH_GEMINI_APP_POOL_PATH`) get an isolated pool instead of the operator's real
 * `~/.dsh/gemini-app/pool.json`. Precedence: explicit env file override -> DSH_HOME ->
 * DSH_STATE_DIR -> `~/.dsh` (the historical default).
 */
function resolveDefaultPoolPath(): string {
  const override = process.env.DSH_GEMINI_APP_POOL_PATH?.trim()
  if (override) return override
  const home = process.env.DSH_HOME ?? process.env.DSH_STATE_DIR ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'gemini-app', 'pool.json')
}

const TOKEN_REFRESH_BUFFER_MS = 60_000
const BASE_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 30 * 60_000

export interface AddGeminiAppAccountInput {
  id?: string
  email: string
  accessToken: string
  masterToken?: string
  expiresAt?: number
}

/**
 * Construction-time options for {@link GeminiAppPoolManager}.
 */
export interface GeminiAppPoolManagerOptions {
  /**
   * On-demand credential refresh hook. Invoked (single-flight: never more than one concurrent
   * run) when a pool cannot serve any request because every candidate account's credentials
   * are unusable (expired/missing accessToken with no masterToken). Implementations typically
   * re-login or re-exchange tokens via an external helper.
   *
   * Contract: return true when credentials were refreshed. The manager then reloads the pool
   * file best-effort and reports whether any account became usable. A false return or a thrown
   * error both mean "not refreshed" — {@link GeminiAppPoolManager.refreshCredentials} never
   * throws.
   */
  refreshCredentials?: () => Promise<boolean>
}

export class GeminiAppPoolManager {
  private readonly poolPath: string
  private readonly fetchFn: typeof fetch
  private readonly refreshCredentialsHook?: () => Promise<boolean>
  private credentialRefreshInFlight: Promise<boolean> | null = null
  private state: GeminiAppPoolState

  constructor(
    poolPath: string = resolveDefaultPoolPath(),
    fetchFn: typeof fetch = fetch,
    options: GeminiAppPoolManagerOptions = {},
  ) {
    this.poolPath = poolPath
    this.fetchFn = fetchFn
    this.refreshCredentialsHook = options.refreshCredentials
    this.state = this.load()
  }

  getPoolPath(): string {
    return this.poolPath
  }

  private load(): GeminiAppPoolState {
    if (!existsSync(this.poolPath)) {
      return { version: 1, accounts: [] }
    }
    const raw = readFileSync(this.poolPath, 'utf8')
    if (!raw.trim()) {
      return { version: 1, accounts: [] }
    }
    const parsed = JSON.parse(raw) as Partial<GeminiAppPoolState>
    if (!parsed || !Array.isArray(parsed.accounts)) {
      throw new GeminiAppError(
        `Invalid Gemini App pool file format at ${this.poolPath}`,
        'POOL_CORRUPT',
      )
    }
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      accounts: parsed.accounts.map((acc) => ({ ...acc })),
    }
  }

  private save(): void {
    const dir = path.dirname(this.poolPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.poolPath}.tmp.${process.pid}.${Date.now()}`
    const payload = JSON.stringify(this.state, null, 2)
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpPath, this.poolPath)
    } catch (err) {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath)
      }
      throw err
    }
  }

  private recoverExpiredCooldowns(now: number): boolean {
    let changed = false
    for (const acc of this.state.accounts) {
      if (acc.status === 'cooldown' && acc.cooldownUntil !== undefined && acc.cooldownUntil <= now) {
        acc.status = 'ready'
        acc.cooldownUntil = undefined
        changed = true
      }
    }
    return changed
  }

  addAccount(input: AddGeminiAppAccountInput): GeminiAppAccount {
    const email = input.email.trim()
    const accessToken = input.accessToken.trim()
    if (!email) {
      throw new GeminiAppError('Account email is required', 'INVALID_ARGUMENT')
    }
    if (!accessToken) {
      throw new GeminiAppError('Account accessToken is required', 'AUTH_REQUIRED')
    }

    const id = input.id?.trim() || email
    const existingIdx = this.state.accounts.findIndex(
      (a) => a.id === id || a.email.toLowerCase() === email.toLowerCase(),
    )

    const account: GeminiAppAccount = {
      id,
      email,
      accessToken,
      ...(input.masterToken?.trim() ? { masterToken: input.masterToken.trim() } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      status: 'ready',
      errorCount: 0,
    }

    if (existingIdx >= 0) {
      const prev = this.state.accounts[existingIdx]
      this.state.accounts[existingIdx] = {
        ...account,
        id: prev?.id || id,
        ...(prev?.lastUsedAt !== undefined ? { lastUsedAt: prev.lastUsedAt } : {}),
      }
    } else {
      this.state.accounts.push(account)
    }

    this.save()
    const stored = this.state.accounts.find((a) => a.id === (existingIdx >= 0 ? this.state.accounts[existingIdx]?.id : id))
    return { ...(stored || account) }
  }

  removeAccount(id: string): boolean {
    const before = this.state.accounts.length
    this.state.accounts = this.state.accounts.filter((a) => a.id !== id)
    if (this.state.accounts.length === before) {
      return false
    }
    this.save()
    return true
  }

  listAccounts(now: number = Date.now()): GeminiAppAccount[] {
    if (this.recoverExpiredCooldowns(now)) {
      this.save()
    }
    return this.state.accounts.map((a) => ({ ...a }))
  }

  /**
   * Whether an account can actually serve a request right now, judged by credentials only.
   *
   * A persisted `ready` status is not enough: an accessToken that is expired or missing with no
   * masterToken behind it can never produce a valid call (mock/placeholder accounts used to
   * inflate the "3/3 ready" summary). An expired accessToken WITH a masterToken is still usable
   * because {@link ensureValidToken} refreshes it silently.
   */
  hasUsableCredential(
    account: Pick<GeminiAppAccount, 'accessToken' | 'masterToken' | 'expiresAt'>,
    now: number = Date.now(),
  ): boolean {
    const hasLiveToken =
      Boolean(account.accessToken) &&
      (account.expiresAt === undefined || account.expiresAt > now)
    if (hasLiveToken) return true
    // Expired or missing accessToken: only usable when a silent GMS refresh is possible.
    return Boolean(account.masterToken)
  }

  /**
   * On-demand credential refresh for the "no account can serve a request" state.
   *
   * Contract (mirrors the client's POOL_UNAVAILABLE recovery path):
   *  - no hook configured -> false;
   *  - single-flight: concurrent callers share one in-flight run, so the hook fires at most
   *    once per refresh cycle and no unhandled rejection can escape (the shared promise only
   *    ever resolves);
   *  - hook returns false or throws -> false (the error is contained here, never rethrown);
   *  - hook returns true -> best-effort reload of the pool file; a read failure keeps the
   *    current in-memory state intact (external refreshers may have updated this very manager
   *    through the HTTP route already); then true iff some account is `ready` with usable
   *    credentials, else false.
   * Never throws.
   */
  public async refreshCredentials(): Promise<boolean> {
    const hook = this.refreshCredentialsHook
    if (!hook) return false

    let inFlight = this.credentialRefreshInFlight
    if (!inFlight) {
      const started = this.runCredentialRefresh(hook).finally(() => {
        this.credentialRefreshInFlight = null
      })
      this.credentialRefreshInFlight = started
      inFlight = started
    }
    return inFlight
  }

  private async runCredentialRefresh(hook: () => Promise<boolean>): Promise<boolean> {
    try {
      const refreshed = await hook()
      if (refreshed !== true) return false
      // Best-effort reload: an external refresher may have rewritten the pool file directly.
      // Any read/parse failure must NOT clobber the in-memory state (the HTTP route may have
      // already updated this very manager via addAccount), so failures keep the current state.
      try {
        this.state = this.load()
      } catch {
        // keep current in-memory state (see comment above)
      }
      const now = Date.now()
      return this.state.accounts.some(
        (a) => a.status === 'ready' && this.hasUsableCredential(a, now),
      )
    } catch {
      // Hook failure is contained: report "not refreshed" instead of throwing.
      return false
    }
  }

  getSummary(now: number = Date.now()): GeminiAppPoolSummary {
    const accounts = this.listAccounts(now)
    const summaries: GeminiAppAccountSummary[] = accounts.map((a) => {
      const usable = this.hasUsableCredential(a, now)
      // A stored `ready` account without usable credentials must not be counted or presented as
      // ready — surface it as auth_required with the reason instead (display-only, no pool write).
      const effectiveStatus: GeminiAppAccount['status'] =
        a.status === 'ready' && !usable ? 'auth_required' : a.status
      const credentialIssue =
        a.status === 'ready' && !usable
          ? a.lastError ??
            'Access token expired or missing and no masterToken is available for silent refresh'
          : undefined
      return {
        id: a.id,
        email: a.email,
        status: effectiveStatus,
        hasMasterToken: Boolean(a.masterToken),
        ...(a.expiresAt !== undefined ? { expiresAt: a.expiresAt } : {}),
        ...(a.cooldownUntil !== undefined ? { cooldownUntil: a.cooldownUntil } : {}),
        ...(a.lastUsedAt !== undefined ? { lastUsedAt: a.lastUsedAt } : {}),
        errorCount: a.errorCount,
        ...(a.lastError !== undefined ? { lastError: a.lastError } : {}),
        ...(credentialIssue !== undefined ? { credentialIssue } : {}),
      }
    })
    return {
      total: summaries.length,
      ready: summaries.filter((a) => a.status === 'ready').length,
      accounts: summaries,
    }
  }

  /**
   * Pick a schedulable account least-recently-used first, skipping accounts in cooldown,
   * accounts without usable credentials, and any id in `excludeIds` (callers rotating past
   * accounts that already failed in the current request).
   */
  selectAccount(
    now: number = Date.now(),
    excludeIds?: ReadonlySet<string> | readonly string[],
  ): GeminiAppAccount | null {
    if (this.recoverExpiredCooldowns(now)) {
      this.save()
    }
    const excluded =
      excludeIds instanceof Set
        ? excludeIds
        : new Set<string>(excludeIds ?? [])
    const ready = this.state.accounts
      .filter(
        (a) =>
          a.status === 'ready' &&
          !excluded.has(a.id) &&
          this.hasUsableCredential(a, now),
      )
      .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))

    const chosen = ready[0]
    return chosen ? { ...chosen } : null
  }

  async ensureValidToken(
    account: GeminiAppAccount,
    now: number = Date.now(),
  ): Promise<GeminiAppAccount> {
    const stored = this.state.accounts.find((a) => a.id === account.id)
    const target = stored || account

    const needsRefresh =
      !target.accessToken ||
      (target.expiresAt !== undefined && target.expiresAt <= now + TOKEN_REFRESH_BUFFER_MS)

    if (!needsRefresh) {
      return { ...target }
    }

    if (!target.masterToken) {
      if (target.expiresAt !== undefined && target.expiresAt <= now) {
        this.markAuthRequired(target.id, 'Access token expired and no masterToken is available', now)
        throw new GeminiAppError(
          `Gemini App account ${target.email} access token expired and has no masterToken`,
          'AUTH_REQUIRED',
        )
      }
      return { ...target }
    }

    return this.forceRefreshAccount(target.id)
  }

  async forceRefreshAccount(id: string): Promise<GeminiAppAccount> {
    const target = this.state.accounts.find((a) => a.id === id)
    if (!target) {
      throw new GeminiAppError(`Gemini App account not found: ${id}`, 'AUTH_REQUIRED')
    }
    if (!target.masterToken) {
      this.markAuthRequired(id, 'No masterToken available for silent refresh')
      throw new GeminiAppError(
        `Gemini App account ${target.email} has no masterToken for silent refresh`,
        'AUTH_REQUIRED',
      )
    }

    try {
      const refreshed = await exchangeMasterTokenForAccessToken(
        target.masterToken,
        target.email,
        this.fetchFn,
      )
      target.accessToken = refreshed.accessToken
      target.expiresAt = refreshed.expiresAt
      target.status = 'ready'
      target.errorCount = 0
      target.cooldownUntil = undefined
      target.lastError = undefined
      this.save()
      return { ...target }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof GeminiAppError && err.code === 'AUTH_REQUIRED') {
        this.markAuthRequired(id, message)
      }
      throw err
    }
  }

  markCooldown(id: string, reason: string, now: number = Date.now()): void {
    const target = this.state.accounts.find((a) => a.id === id)
    if (!target) return
    target.errorCount = (target.errorCount || 0) + 1
    const backoffMs = Math.min(
      BASE_COOLDOWN_MS * Math.pow(2, target.errorCount - 1),
      MAX_COOLDOWN_MS,
    )
    target.status = 'cooldown'
    target.cooldownUntil = now + backoffMs
    target.lastUsedAt = now
    target.lastError = reason
    this.save()
  }

  markAuthRequired(id: string, reason: string, now: number = Date.now()): void {
    const target = this.state.accounts.find((a) => a.id === id)
    if (!target) return
    target.errorCount = (target.errorCount || 0) + 1
    target.status = 'auth_required'
    target.cooldownUntil = undefined
    target.lastUsedAt = now
    target.lastError = reason
    this.save()
  }

  markSuccess(id: string, now: number = Date.now()): void {
    const target = this.state.accounts.find((a) => a.id === id)
    if (!target) return
    target.status = 'ready'
    target.errorCount = 0
    target.cooldownUntil = undefined
    target.lastError = undefined
    target.lastUsedAt = now
    this.save()
  }
}
