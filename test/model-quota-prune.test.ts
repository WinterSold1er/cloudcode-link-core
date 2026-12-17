// Stale modelQuotas entries must stop poisoning scheduling.
//
// The 2026-12-15 pool carried `gemini-4-hydrogen-{high,medium,low,xhigh}` snapshots with
// remainingFraction 0 and a resetTime of 2026-12-04 — days past — on an account whose live quota
// was full (rf=1). Because `modelQuotas` was write-only history, those dead entries kept reading
// as "this account is exhausted for hydrogen" in isAccountHealthy and dragged it down the
// round-robin queue via remainingOf. Ops evidence: ops/diag/goal-live/report.md §6.5.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPoolManager, isModelQuotaEntryLive } from '../src/pool.ts'
import type { AccountPoolData, FamilyQuotaInfo } from '../src/types/pool-types.ts'

const STALE_RESET = new Date(Date.now() - 24 * 3600_000).toISOString() // yesterday
const LIVE_RESET = new Date(Date.now() + 3600_000).toISOString() // an hour from now

function staleEntry(): FamilyQuotaInfo {
  return { remainingFraction: 0, resetTime: STALE_RESET }
}

function liveExhaustedEntry(): FamilyQuotaInfo {
  return { remainingFraction: 0, resetTime: LIVE_RESET }
}

function livePartialEntry(): FamilyQuotaInfo {
  return { remainingFraction: 0.4, resetTime: LIVE_RESET }
}

/** Shallow escape hatch: the pool exposes Readonly data, tests inject persisted-shape entries. */
function rawData(pool: AccountPoolManager): AccountPoolData {
  return pool.getPoolData() as unknown as AccountPoolData
}

function injectModelQuotas(pool: AccountPoolManager, accountId: string, entries: Record<string, FamilyQuotaInfo>): void {
  const acc = rawData(pool).accounts.find((a) => a.id === accountId)
  assert.ok(acc, `account ${accountId} not found`)
  acc.modelQuotas = entries
  // Any mutator persists; setAccountEnabled(true) is a no-op change that flushes the injection.
  pool.setAccountEnabled(accountId, true)
}

describe('isModelQuotaEntryLive', () => {
  it('a future reset window keeps the entry live regardless of the fraction', () => {
    assert.equal(isModelQuotaEntryLive(liveExhaustedEntry()), true)
    assert.equal(isModelQuotaEntryLive(livePartialEntry()), true)
  })

  it('an expired reset window makes the entry dead no matter the fraction', () => {
    assert.equal(isModelQuotaEntryLive(staleEntry()), false)
    assert.equal(isModelQuotaEntryLive({ remainingFraction: 0.9, resetTime: STALE_RESET }), false)
  })

  it('no resetTime: live only while quota is above zero', () => {
    assert.equal(isModelQuotaEntryLive({ remainingFraction: 0.5 }), true)
    assert.equal(isModelQuotaEntryLive({ remainingFraction: 0 }), false)
  })

  it('missing fraction, unparsable resetTime and missing entry are dead', () => {
    assert.equal(isModelQuotaEntryLive({}), false)
    assert.equal(isModelQuotaEntryLive({ remainingFraction: 0, resetTime: 'not-a-date' }), false)
    assert.equal(isModelQuotaEntryLive(undefined), false)
  })
})

describe('isAccountHealthy ignores dead model-quota snapshots', () => {
  it('an expired rf=0 entry does not block the account', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-health-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      injectModelQuotas(pool, acc.id, { 'gemini-4-hydrogen-high': staleEntry() })
      assert.equal(pool.isAccountHealthy(pool.getAccount(acc.id)!, 'google', 'gemini-4-hydrogen-high'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a live rf=0 entry (reset window still open) still blocks the account', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-health-live-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      injectModelQuotas(pool, acc.id, { 'gemini-4-hydrogen-high': liveExhaustedEntry() })
      assert.equal(pool.isAccountHealthy(pool.getAccount(acc.id)!, 'google', 'gemini-4-hydrogen-high'), false)
      // A different model on the same account is unaffected.
      assert.equal(pool.isAccountHealthy(pool.getAccount(acc.id)!, 'google', 'gemini-3.5-flash-lite'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('round-robin ordering is not dragged down by dead snapshots', () => {
  it('a stale rf=0 entry does not push the account behind its peers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-order-'))
    try {
      const pool = new AccountPoolManager(dir)
      pool.setMode('round-robin')
      const a = pool.getAccounts()[0]!
      const b = pool.createAccountSlot('mqp-b')
      // `a` carries the exact poison from the incident: rf=0, reset window long past.
      injectModelQuotas(pool, a.id, { 'gemini-4-hydrogen-high': staleEntry() })
      // Both accounts are equally fresh (never used) and equally quota-rich: least-recently-used
      // order picks pool position, i.e. `a`. With the stale entry still counted, remainingOf(a)
      // would read 0 and the >=20pp richest-first override would hand the request to `b`.
      const picked = pool.selectAccount('google', 'gemini-4-hydrogen-high')
      assert.ok(picked)
      assert.equal(picked.id, a.id)
      assert.notEqual(b.id, picked.id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a live rf=0 entry still removes the account from the candidate set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-order-live-'))
    try {
      const pool = new AccountPoolManager(dir)
      pool.setMode('round-robin')
      const a = pool.getAccounts()[0]!
      const b = pool.createAccountSlot('mqp-b-live')
      injectModelQuotas(pool, a.id, { 'gemini-4-hydrogen-high': liveExhaustedEntry() })
      const picked = pool.selectAccount('google', 'gemini-4-hydrogen-high')
      assert.ok(picked)
      assert.equal(picked.id, b.id, 'an account exhausted until its reset must yield to a healthy peer')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('constructor and updateAccountQuotas prune dead entries and persist', () => {
  it('a restarted pool drops expired entries from memory AND pool.json, keeps live ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-prune-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      injectModelQuotas(pool, acc.id, {
        'gemini-4-hydrogen-high': staleEntry(),
        'gemini-3.5-flash-lite': livePartialEntry(),
      })
      // The injection is on disk now, including the dead entry.
      const before = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as AccountPoolData
      assert.ok(before.accounts[0]?.modelQuotas?.['gemini-4-hydrogen-high'])

      // Restart: the constructor must retire the dead entry and persist the cleanup.
      const reloaded = new AccountPoolManager(dir)
      const reloadedAcc = reloaded.getAccounts()[0]!
      assert.equal(reloadedAcc.modelQuotas?.['gemini-4-hydrogen-high'], undefined, 'expired entry pruned on load')
      assert.ok(reloadedAcc.modelQuotas?.['gemini-3.5-flash-lite'], 'live entry must survive the prune')
      const after = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as AccountPoolData
      assert.equal(after.accounts[0]?.modelQuotas?.['gemini-4-hydrogen-high'], undefined, 'prune must be persisted')
      assert.ok(after.accounts[0]?.modelQuotas?.['gemini-3.5-flash-lite'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an account with BOTH an expired modelCooldown and an expired modelQuota gets both pruned on restart', () => {
    // D1 regression: the constructor used to chain the two pruners with `||`, so a cooldown prune
    // that returned true short-circuited the quota prune and the stale modelQuotas entry survived
    // in pool.json. Both pruners must run for every account.
    const dir = mkdtempSync(join(tmpdir(), 'mqp-both-'))
    try {
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      const data = rawData(pool)
      const target = data.accounts.find((a) => a.id === acc.id)!
      target.modelCooldowns = {
        'gemini-4-hydrogen-high': {
          cooldownUntil: Date.now() - 3600_000, // expired an hour ago
          reason: '429 Rate Limit',
          consecutiveFailures: 1,
        },
      }
      target.modelQuotas = { 'gemini-4-hydrogen-high': staleEntry() }
      // Flush the injection to disk like any mutator would.
      pool.setAccountEnabled(acc.id, true)
      const before = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as AccountPoolData
      assert.ok(before.accounts[0]?.modelCooldowns?.['gemini-4-hydrogen-high'], 'fixture: expired cooldown on disk')
      assert.ok(before.accounts[0]?.modelQuotas?.['gemini-4-hydrogen-high'], 'fixture: expired quota on disk')

      // Restart: with the old `||` chaining, pruneModelQuotas never ran for this account.
      const reloaded = new AccountPoolManager(dir)
      const reloadedAcc = reloaded.getAccounts()[0]!
      assert.equal(
        reloadedAcc.modelCooldowns?.['gemini-4-hydrogen-high'],
        undefined,
        'expired cooldown pruned on load',
      )
      assert.equal(
        reloadedAcc.modelQuotas?.['gemini-4-hydrogen-high'],
        undefined,
        'expired quota also pruned even though the cooldown prune already fired',
      )
      const after = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as AccountPoolData
      assert.equal(after.accounts[0]?.modelCooldowns?.['gemini-4-hydrogen-high'], undefined, 'cooldown prune persisted')
      assert.equal(after.accounts[0]?.modelQuotas?.['gemini-4-hydrogen-high'], undefined, 'quota prune persisted')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('updateAccountQuotas retires dead entries of that account only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-update-'))
    try {
      const pool = new AccountPoolManager(dir)
      const a = pool.getAccounts()[0]!
      const b = pool.createAccountSlot('mqp-update-b')
      injectModelQuotas(pool, a.id, {
        'gemini-4-hydrogen-high': staleEntry(),
        'gemini-3.5-flash-lite': livePartialEntry(),
      })
      injectModelQuotas(pool, b.id, { 'gemini-4-hydrogen-high': staleEntry() })

      pool.updateAccountQuotas(a.id, { google: { remainingFraction: 0.8, resetTime: LIVE_RESET } })
      const storedA = pool.getAccount(a.id)!
      assert.equal(storedA.modelQuotas?.['gemini-4-hydrogen-high'], undefined)
      assert.ok(storedA.modelQuotas?.['gemini-3.5-flash-lite'])
      // The other account is untouched by this account's update.
      assert.ok(pool.getAccount(b.id)?.modelQuotas?.['gemini-4-hydrogen-high'])

      // A recordSuccess on the other account prunes its dead entry too.
      pool.recordSuccess(b.id, 'google', 'gemini-4-hydrogen-high')
      assert.equal(pool.getAccount(b.id)?.modelQuotas?.['gemini-4-hydrogen-high'], undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a legacy pool.json whose every modelQuota entry is expired ends up clean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mqp-legacy-'))
    try {
      writeFileSync(
        join(dir, 'pool.json'),
        JSON.stringify({
          version: 1,
          mode: 'round-robin',
          accounts: [
            {
              id: 'acc_legacy_mq',
              alias: 'Legacy',
              dir: join(dir, 'acc_legacy_mq'),
              enabled: true,
              cooldowns: {},
              quotas: {},
              modelQuotas: {
                'gemini-4-hydrogen-high': { remainingFraction: 0, resetTime: '2026-12-04T08:00:00Z' },
                'gemini-4-hydrogen-medium': { remainingFraction: 0, resetTime: '2026-12-04T08:00:00Z' },
              },
            },
          ],
        }),
      )
      const pool = new AccountPoolManager(dir)
      const acc = pool.getAccounts()[0]!
      assert.equal(acc.modelQuotas, undefined, 'an all-expired map is dropped entirely')
      assert.equal(pool.isAccountHealthy(acc, 'google', 'gemini-4-hydrogen-high'), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})