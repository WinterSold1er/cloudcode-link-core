/**
 * Regression cover for the live 403 failover-thrash defect.
 *
 * Observed in production: three accounts passed OAuth and `fetchQuotaSummary`, stayed `enabled`
 * with `remainingFraction: 1.0`, and were therefore treated as healthy AND entitled — yet every
 * inference request against them failed with HTTP 403 in ~1 s. The quarantine that verdict produced
 * lived only in memory, so it vanished on TTL expiry and on every host restart, and the accounts
 * were picked first again because they held the highest remaining quota. Each cycle burned 1-2 s per
 * account before failing over, every few minutes.
 *
 * Everything here runs against a real `pool.json` on a real filesystem: no mocks, no stubbed
 * persistence, no faked clock.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountPoolManager,
  MODEL_UNSUPPORTED_COOLDOWN_MS,
  MODEL_UNSUPPORTED_MAX_COOLDOWN_MS,
  SELECTION_QUOTA_PRIORITY_MARGIN,
  activeModelCooldownOf,
  hasModelCapability,
  hasNativeModelEntitlement,
  modelUnsupportedCooldownMs,
} from '../src/pool.ts'

/** Wire id carries an effort suffix; the quarantine key must be the effort-stripped base. */
const BLOCKED_WIRE_MODEL = 'gemini-4-hydrogen-high'
const BLOCKED_MODEL_BASE = 'gemini-4-hydrogen'
const OTHER_WIRE_MODEL = 'gemini-4-argon-high'
const ROSTER = [BLOCKED_MODEL_BASE, 'gemini-4-argon']

interface FixtureAccount {
  id: string
  remainingFraction: number
  lastUsedAt?: number
  models?: string[]
}

function readPoolFile(dir: string): {
  accounts: Array<{
    id: string
    lastUsedAt?: number
    modelCooldowns?: Record<string, Record<string, number | string>>
  }>
} {
  return JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
}

function entryOf(
  dir: string,
  id: string,
  key = BLOCKED_MODEL_BASE,
): Record<string, number | string> | undefined {
  return readPoolFile(dir).accounts.find((a) => a.id === id)?.modelCooldowns?.[key]
}

/** Write a `pool.json` directly so a test controls account age and quota precisely. */
function writeFixture(dir: string, accounts: FixtureAccount[], mode: 'round-robin' | 'sequential' = 'round-robin'): void {
  const createdAt = Date.parse('2026-01-01T00:00:00.000Z')
  const data = {
    version: 1,
    mode,
    defaultCooldownMs: 900_000,
    maxCooldownMs: 3_600_000,
    primaryAccountId: accounts[0]?.id,
    accounts: accounts.map((acc, index) => ({
      id: acc.id,
      alias: acc.id,
      dir: '',
      // Only the first account rides the system HOME, mirroring a real pool file.
      ...(index === 0 ? { systemHome: true } : {}),
      enabled: true,
      createdAt,
      cooldowns: {},
      quotas: {
        google: {
          remainingFraction: acc.remainingFraction,
          models: (acc.models ?? ROSTER).map((modelId) => ({ modelId })),
        },
      },
      ...(acc.lastUsedAt !== undefined ? { lastUsedAt: acc.lastUsedAt } : {}),
    })),
  }
  writeFileSync(join(dir, 'pool.json'), JSON.stringify(data, null, 2), { encoding: 'utf8' })
}

function withFixture<T>(
  accounts: FixtureAccount[],
  fn: (pool: AccountPoolManager, dir: string) => T,
  mode: 'round-robin' | 'sequential' = 'round-robin',
): T {
  const dir = mkdtempSync(join(tmpdir(), 'ccl-quarantine-'))
  try {
    writeFixture(dir, accounts, mode)
    return fn(new AccountPoolManager(dir), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a 403 verdict is persisted under the effort-stripped model base and survives a new pool instance', () => {
  withFixture(
    [
      { id: 'acc_offender', remainingFraction: 1.0, lastUsedAt: Date.parse('2026-01-01T00:00:00.000Z') },
      { id: 'acc_healthy', remainingFraction: 0.9, lastUsedAt: Date.parse('2026-01-02T00:00:00.000Z') },
    ],
    (pool, dir) => {
      pool.recordModelUnsupported(
        'acc_offender',
        'google',
        BLOCKED_WIRE_MODEL,
        'HTTP 403: PERMISSION_DENIED',
      )

      // 1. the verdict reached disk, keyed by the base — `gemini-4-hydrogen-high` is not a key
      const stored = entryOf(dir, 'acc_offender')
      assert.ok(stored, 'modelCooldowns[<modelBase>] must be written to pool.json')
      assert.equal(stored.reason, 'HTTP 403: PERMISSION_DENIED')
      assert.equal(stored.strike, 1)
      assert.equal(stored.consecutiveFailures, 1)
      assert.equal(stored.until, stored.cooldownUntil, 'both deadline spellings are written')
      assert.ok(
        (stored.cooldownUntil as number) >= Date.now() + MODEL_UNSUPPORTED_COOLDOWN_MS - 2_000,
        'the persisted deadline must be ~5 min out on the first strike',
      )
      assert.equal(readPoolFile(dir).accounts.find((a) => a.id === 'acc_healthy')?.modelCooldowns, undefined)

      // 2. the same map is what the status surface exposes
      const viaStatus = pool
        .getPoolData()
        .accounts.find((a) => a.id === 'acc_offender')?.modelCooldowns?.[BLOCKED_MODEL_BASE]
      assert.ok(viaStatus, 'getPoolData() must carry accounts[].modelCooldowns verbatim')
      assert.equal(viaStatus.reason, 'HTTP 403: PERMISSION_DENIED')
      assert.equal(viaStatus.strike, 1)

      // 3. a NEW instance over the same directory — what a host restart is — honours it without
      //    spending another upstream request to rediscover the answer
      const reloaded = new AccountPoolManager(dir)
      const offender = reloaded.getAccount('acc_offender')
      const healthy = reloaded.getAccount('acc_healthy')
      assert.ok(offender && healthy)
      assert.ok(activeModelCooldownOf(offender, BLOCKED_WIRE_MODEL), 'persisted cooldown is still active')
      assert.equal(
        hasNativeModelEntitlement(offender, BLOCKED_WIRE_MODEL),
        true,
        'entitlement is intact: the account is not broken, it was refused for this model',
      )
      assert.equal(hasModelCapability(offender, BLOCKED_WIRE_MODEL), false)
      assert.equal(
        reloaded.isAccountHealthy(offender, 'google'),
        true,
        'one model quarantine must not mark the whole account unhealthy',
      )

      const hydrated = reloaded.getModelQuarantine('acc_offender', 'google', BLOCKED_WIRE_MODEL)
      assert.ok(hydrated, 'the persisted entry hydrates the hot quarantine map')
      assert.equal(hydrated.strike, 1)
      assert.equal(hydrated.reason, 'HTTP 403: PERMISSION_DENIED')

      // 4. scheduling honors it for the blocked model only
      assert.equal(reloaded.selectAccount('google', BLOCKED_WIRE_MODEL)?.id, 'acc_healthy')
      assert.notEqual(reloaded.selectAccount('google', BLOCKED_WIRE_MODEL)?.id, 'acc_offender')
      assert.equal(
        reloaded.selectAccount('google', OTHER_WIRE_MODEL)?.id,
        'acc_offender',
        'the same account still serves every model it was not refused for',
      )

      // 5. the strike ladder continues across the restart instead of restarting at 5 min
      reloaded.recordModelUnsupported('acc_offender', 'google', BLOCKED_WIRE_MODEL, 'HTTP 403: again')
      const escalated = entryOf(dir, 'acc_offender')
      assert.ok(escalated)
      assert.equal(escalated.strike, 2)
      assert.equal(
        (escalated.cooldownUntil as number) - (escalated.updatedAt as number),
        2 * MODEL_UNSUPPORTED_COOLDOWN_MS,
      )
    },
  )
})

test('403 quarantine escalates 5 -> 10 -> 20 -> 30 min, holds at the cap, and resets on a real success', () => {
  withFixture([{ id: 'acc_repeat', remainingFraction: 1.0 }], (pool, dir) => {
    const ladderMs = [5, 10, 20, 30, 30].map((minutes) => minutes * 60_000)
    ladderMs.forEach((expected, index) => {
      assert.equal(modelUnsupportedCooldownMs(index + 1), expected, `strike ${index + 1}`)
    })
    assert.equal(MODEL_UNSUPPORTED_MAX_COOLDOWN_MS, 30 * 60_000)
    assert.equal(modelUnsupportedCooldownMs(10_000), MODEL_UNSUPPORTED_MAX_COOLDOWN_MS)
    assert.equal(modelUnsupportedCooldownMs(0), MODEL_UNSUPPORTED_COOLDOWN_MS)

    for (let strike = 1; strike <= ladderMs.length; strike += 1) {
      pool.recordModelUnsupported('acc_repeat', 'google', BLOCKED_WIRE_MODEL, `HTTP 403: strike ${strike}`)
      const entry = entryOf(dir, 'acc_repeat')
      const expectedWindow = ladderMs[strike - 1]!
      assert.ok(entry, `strike ${strike} must be persisted`)
      assert.equal(entry.strike, strike)
      assert.equal(
        (entry.cooldownUntil as number) - (entry.updatedAt as number),
        expectedWindow,
        `strike ${strike} must widen the window to ${expectedWindow / 60_000} min`,
      )
      assert.ok((entry.cooldownUntil as number) - (entry.updatedAt as number) <= MODEL_UNSUPPORTED_MAX_COOLDOWN_MS)
    }

    // Effort suffixes collapse onto the same base, so a suffix change does not reset the ladder.
    pool.recordModelUnsupported('acc_repeat', 'google', 'gemini-4-hydrogen-medium', 'HTTP 403: other effort')
    const merged = entryOf(dir, 'acc_repeat')
    assert.ok(merged)
    assert.equal(merged.strike, 6)

    // A request the account actually served disproves the verdict and resets the ladder to zero.
    pool.recordSuccess('acc_repeat', 'google', BLOCKED_WIRE_MODEL)
    assert.equal(entryOf(dir, 'acc_repeat'), undefined, 'success clears the persisted entry')
    assert.equal(pool.getPoolData().accounts.find((a) => a.id === 'acc_repeat')?.modelCooldowns, undefined)
    assert.equal(pool.getModelQuarantine('acc_repeat', 'google', BLOCKED_WIRE_MODEL), null)
    assert.equal(activeModelCooldownOf(pool.getAccount('acc_repeat')!, BLOCKED_WIRE_MODEL), null)

    pool.recordModelUnsupported('acc_repeat', 'google', BLOCKED_WIRE_MODEL, 'HTTP 403: after success')
    const fresh = entryOf(dir, 'acc_repeat')
    assert.ok(fresh)
    assert.equal(fresh.strike, 1, 'the strike ladder restarts after a proven-good request')
    assert.equal((fresh.cooldownUntil as number) - (fresh.updatedAt as number), MODEL_UNSUPPORTED_COOLDOWN_MS)
  })
})

test('round-robin schedules the least recently used account instead of the highest-quota one, and rotates', () => {
  withFixture(
    [
      // Oldest-used account has the LEAST quota; the most recent has 15 points more, which is
      // inside the fairness margin and therefore must not win.
      { id: 'acc_lru_first', remainingFraction: 0.39, lastUsedAt: Date.parse('2026-01-01T00:00:00.000Z') },
      { id: 'acc_lru_second', remainingFraction: 0.5, lastUsedAt: Date.parse('2026-01-01T01:00:00.000Z') },
      { id: 'acc_lru_third', remainingFraction: 0.54, lastUsedAt: Date.parse('2026-01-01T02:00:00.000Z') },
    ],
    (pool) => {
      assert.equal(SELECTION_QUOTA_PRIORITY_MARGIN, 0.2)
      const picks = [0, 1, 2, 3].map(() => pool.selectAccount('google', BLOCKED_WIRE_MODEL)?.id)
      assert.deepEqual(picks, ['acc_lru_first', 'acc_lru_second', 'acc_lru_third', 'acc_lru_first'])

      // Age is read from the pool file, and a selection moves the account it used to the back of
      // the queue even when that request later failed (no success was recorded here).
      const reloaded = new AccountPoolManager(pool.getBaseDir())
      assert.deepEqual(
        reloaded.getAccounts().map((a) => a.lastUsedAt),
        [
          Date.parse('2026-01-01T00:00:00.000Z'),
          Date.parse('2026-01-01T01:00:00.000Z'),
          Date.parse('2026-01-01T02:00:00.000Z'),
        ],
        'persisted ages are not rewritten by scheduling',
      )
    },
  )
})

test('a burst of selections inside the same millisecond still rotates instead of re-picking the head', () => {
  withFixture(
    [
      { id: 'acc_burst_a', remainingFraction: 1.0 },
      { id: 'acc_burst_b', remainingFraction: 1.0 },
      { id: 'acc_burst_c', remainingFraction: 1.0 },
    ],
    (pool) => {
      // No `lastUsedAt` anywhere and no sleeps: wall-clock stamps would tie and the sort would fall
      // back to pool order, handing every request to `acc_burst_a` forever.
      const burst = Array.from({ length: 7 }, () => pool.selectAccount('google', BLOCKED_WIRE_MODEL)?.id)
      assert.deepEqual(burst, [
        'acc_burst_a',
        'acc_burst_b',
        'acc_burst_c',
        'acc_burst_a',
        'acc_burst_b',
        'acc_burst_c',
        'acc_burst_a',
      ])
    },
  )
})

test('a quota advantage only overrides fairness when it is at least 20 percentage points', () => {
  const oldest = Date.parse('2026-01-01T00:00:00.000Z')
  const newest = Date.parse('2026-01-01T02:00:00.000Z')

  // Just under the margin: fairness wins, the richest-but-freshest account stays queued.
  withFixture(
    [
      { id: 'acc_oldest', remainingFraction: 0.25, lastUsedAt: oldest },
      { id: 'acc_richest', remainingFraction: 0.4, lastUsedAt: newest },
    ],
    (pool) => {
      assert.equal(pool.selectAccount('google', BLOCKED_WIRE_MODEL)?.id, 'acc_oldest')
    },
  )

  // At or beyond the margin: the drained account is skipped, as intended.
  for (const richestFraction of [0.5, 0.95]) {
    withFixture(
      [
        { id: 'acc_oldest', remainingFraction: 0.25, lastUsedAt: oldest },
        { id: 'acc_richest', remainingFraction: richestFraction, lastUsedAt: newest },
      ],
      (pool) => {
        assert.equal(
          pool.selectAccount('google', BLOCKED_WIRE_MODEL)?.id,
          'acc_richest',
          `${richestFraction} vs 0.25 is a ${Math.round((richestFraction - 0.25) * 100)}-point spread`,
        )
      },
    )
  }

  // Model-level quota beats family-level quota when both are known, and the same margin applies.
  withFixture(
    [{ id: 'acc_oldest', remainingFraction: 0.95, lastUsedAt: oldest }],
    (pool) => {
      // `acc_oldest` is out of quota for THIS model only.
      pool.recordFailure('acc_oldest', 'google', '429 model exhausted', undefined, {
        modelId: BLOCKED_WIRE_MODEL,
        quotaExhausted: true,
      })
      const fresh = pool.createAccountSlot('acc_model_fresh')
      pool.updateAccountQuotas(fresh.id, {
        google: {
          remainingFraction: 0.95,
          models: ROSTER.map((modelId) => ({ modelId })),
        },
      })
      pool.recordSuccess(fresh.id, 'google', BLOCKED_WIRE_MODEL)
      assert.equal(pool.selectAccount('google', BLOCKED_WIRE_MODEL)?.id, fresh.id)
      assert.equal(
        pool.isAccountHealthy(pool.getAccount('acc_oldest')!, 'google'),
        true,
        'model-level exhaustion must not mark the account unhealthy overall',
      )
      assert.equal(
        pool.selectAccount('google', OTHER_WIRE_MODEL)?.id,
        'acc_oldest',
        'the other model is untouched by this model exhaustion',
      )
    },
  )
})

test('an expired model cooldown is pruned and the account is re-admitted for that model', () => {
  withFixture([{ id: 'acc_expired', remainingFraction: 1.0 }], (pool, dir) => {
    pool.recordModelUnsupported('acc_expired', 'google', BLOCKED_WIRE_MODEL, 'HTTP 403: denied')
    assert.ok(entryOf(dir, 'acc_expired'))

    // Rewind the persisted deadline into the past — exactly what an expiry looks like to a pool
    // that was restarted after the window closed — then reload from disk.
    const file = readPoolFile(dir)
    const stored = file.accounts.find((a) => a.id === 'acc_expired')?.modelCooldowns?.[BLOCKED_MODEL_BASE]
    assert.ok(stored)
    const expired = Date.now() - 60_000
    stored.cooldownUntil = expired
    stored.until = expired
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(file, null, 2), { encoding: 'utf8' })

    const reloaded = new AccountPoolManager(dir)
    const account = reloaded.getAccount('acc_expired')
    assert.ok(account)
    assert.equal(activeModelCooldownOf(account, BLOCKED_MODEL_BASE), null, 'expired entry is not active')
    assert.equal(activeModelCooldownOf(account, BLOCKED_WIRE_MODEL), null, 'base and wire-id keys both expire')
    assert.equal(reloaded.getModelQuarantine('acc_expired', 'google', BLOCKED_WIRE_MODEL), null)
    assert.equal(hasModelCapability(account, BLOCKED_WIRE_MODEL), true)
    assert.equal(
      reloaded.selectAccount('google', BLOCKED_WIRE_MODEL)?.id,
      'acc_expired',
      'the account is schedulable again once the window closes',
    )

    // Pruning is not read-only cosmetics: the dead entry leaves the record and the file.
    assert.equal(account.modelCooldowns, undefined, 'expired entries are dropped from the account record')
    reloaded.recordSuccess('acc_expired', 'google', BLOCKED_WIRE_MODEL)
    assert.equal(readPoolFile(dir).accounts.find((a) => a.id === 'acc_expired')?.modelCooldowns, undefined)

    // A rate-limit cooldown (exact wire-id key) and a 403 quarantine (base key) coexist in the same
    // map, and both gate this model without gating the rest of the roster.
    pool.recordFailure('acc_expired', 'google', '429 Too Many Requests', undefined, {
      modelId: BLOCKED_WIRE_MODEL,
    })
    pool.recordModelUnsupported('acc_expired', 'google', OTHER_WIRE_MODEL, 'HTTP 403: other model')
    const live = pool.getAccount('acc_expired')!
    assert.ok(live.modelCooldowns?.[BLOCKED_WIRE_MODEL], 'rate-limit entry keyed by the exact wire id')
    assert.equal(live.modelCooldowns?.[BLOCKED_WIRE_MODEL]?.reason, '429 Too Many Requests')
    assert.ok(
      activeModelCooldownOf(live, BLOCKED_WIRE_MODEL),
      'both key spellings are honoured when checking this model',
    )
    assert.ok(
      activeModelCooldownOf(live, 'gemini-4-hydrogen-medium'),
      'an effort variant resolves to the same quarantine',
    )
    assert.equal(hasModelCapability(live, OTHER_WIRE_MODEL), false)
    assert.equal(pool.isAccountHealthy(live, 'google', OTHER_WIRE_MODEL), false)
    assert.equal(pool.isAccountHealthy(live, 'google'), true, 'the account itself is still healthy')
  })
})
