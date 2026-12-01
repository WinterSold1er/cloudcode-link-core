/**
 * Effort ladder fallback tests (R1-R4).
 *
 * The bug: when the requested Gemini 4 effort variant (e.g. `gemini-4-hydrogen-xhigh`) cannot be
 * served by ANY account, the pool used to skip straight to the sonar fallback, even though the
 * SAME accounts could carry the lower rungs (high/medium/low) of the same ladder. The sonar
 * fallback is a different model; it must only fire once no lower rung is available.
 *
 * Contract pinned here:
 *  R1  requested xhigh -> if it is cool on every account, serve the first lower rung the pool
 *      can actually carry (high, then medium, then low), with isFallback: true and modelToUse
 *      naming the rung that was served.
 *  R2  sonar stays the final fallback, used only after the whole ladder is exhausted.
 *  R3  a requested variant that IS available is served verbatim (isFallback: false, modelToUse
 *      === requested); non-Gemini-4 models never enter the ladder; the ladder never extends
 *      below `low`; sonar never gets an effort suffix built.
 *  R4  the ladder order is fixed (xhigh -> high -> medium -> low), no rung is served without
 *      passing the real health/entitlement gates, and a 403 quarantine on the base blocks the
 *      requested variant and the ladder alike.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AccountPoolManager, effortFallbackVariants } from '../src/pool.ts'
import type { ManagedAccount } from '../src/types/pool-types.ts'

const FAMILY = 'google'

const XHIGH = 'gemini-4-hydrogen-xhigh'
const HIGH = 'gemini-4-hydrogen-high'
const MEDIUM = 'gemini-4-hydrogen-medium'
const LOW = 'gemini-4-hydrogen-low'
const SONAR = 'gemini-4-hydrogen-sonar'

const LADDER_ROSTER = [HIGH, MEDIUM, LOW, SONAR]

function createAccount(
  id: string,
  email: string,
  modelIds: string[],
  options?: { enabled?: boolean },
): ManagedAccount {
  return {
    id,
    alias: email,
    dir: `/tmp/effort-ladder-test/${id}`,
    email,
    enabled: options?.enabled ?? true,
    authRequired: false,
    createdAt: Date.now(),
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 1,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        models: modelIds.map((modelId) => ({ modelId })),
      },
    },
  }
}

function writePool(dir: string, accounts: ManagedAccount[]): void {
  writeFileSync(
    join(dir, 'pool.json'),
    JSON.stringify(
      { version: 1, mode: 'round-robin', defaultCooldownMs: 900000, maxCooldownMs: 3600000, accounts },
      null,
      2,
    ),
  )
}

function withPool<T>(accounts: ManagedAccount[], body: (pool: AccountPoolManager, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'effort-ladder-fallback-'))
  try {
    writePool(dir, accounts)
    return body(new AccountPoolManager(dir), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function twoAccountPool(modelIds: string[]): [ManagedAccount, ManagedAccount] {
  return [
    createAccount('acc-a', 'a@example.com', modelIds),
    createAccount('acc-b', 'b@example.com', modelIds),
  ]
}

function recordModelCooldown(pool: AccountPoolManager, accountId: string, wireModel: string): void {
  pool.recordFailure(accountId, FAMILY, 'HTTP 429 Resource exhausted', undefined, { modelId: wireModel })
}

// 1. Pure ladder contract --------------------------------------------------------------

test('effortFallbackVariants builds the descending ladder from the effort-stripped base', () => {
  assert.deepEqual(effortFallbackVariants(XHIGH), [HIGH, MEDIUM, LOW], 'xhigh falls back to every lower rung, highest first')
  assert.deepEqual(effortFallbackVariants(HIGH), [MEDIUM, LOW], 'high falls back to medium and low only')
  assert.deepEqual(effortFallbackVariants(MEDIUM), [LOW], 'medium falls back to low only')
  assert.deepEqual(effortFallbackVariants(LOW), [], 'no rung below low is ever constructed')
  assert.deepEqual(
    effortFallbackVariants('gemini-4-argon-medium'),
    ['gemini-4-argon-low'],
    'the ladder is built from the requested base, not a hardcoded hydrogen id',
  )
  assert.deepEqual(
    effortFallbackVariants('gemini-4-argon-high'),
    ['gemini-4-argon-medium', 'gemini-4-argon-low'],
    'higher rungs above the requested one are never constructed',
  )
  // Not ladder rungs: never enter the ladder, never get an effort suffix built.
  assert.equal(effortFallbackVariants(SONAR), null, 'sonar is a fixed wire id, not a ladder rung')
  assert.equal(effortFallbackVariants('gemini-4-hydrogen'), null, 'a suffix-less Gemini 4 base has no requested effort to step down from')
  assert.equal(effortFallbackVariants('gemini-4-hydrogen-minimal'), null, 'minimal is not a ladder rung')
  assert.equal(effortFallbackVariants('gemini-4-hydrogen-tiered-high'), null, 'tiered is not a ladder rung')
  assert.equal(effortFallbackVariants('gemini-2.5-flash'), null, 'non-Gemini-4 models never enter the ladder')
  assert.equal(effortFallbackVariants('claude-sonnet-4-6'), null, 'non-Gemini-4 models never enter the ladder')
  // Case-insensitivity: every realistic caller passes ids in any case.
  assert.deepEqual(
    effortFallbackVariants('GEMINI-4-HYDROGEN-XHIGH'),
    [HIGH, MEDIUM, LOW],
    'requested ids are lowercased before the ladder is built',
  )
})

// R1 - ① xhigh cool on every account -> served by high with isFallback: true ------------

test('xhigh cool on every account falls back to high and reports the served variant', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    for (const acc of accounts) recordModelCooldown(pool, acc.id, XHIGH)

    const res = pool.getCapableAccount(XHIGH)
    assert.ok(res, 'the pool must still serve something when xhigh is cool')
    assert.equal(res.modelToUse, HIGH, 'xhigh must be served by the next lower rung, high')
    assert.equal(res.isFallback, true, 'the served rung must report isFallback: true')
    assert.notEqual(res.modelToUse, XHIGH, 'the requested variant must not be reported as served')
    assert.equal('borrowedFrom' in res, false, 'the resolution must never borrow another account')
    assert.ok(accounts.some((a) => a.id === res.account.id), 'the served account must be a real pool account')
  })
})

// R1 - ② xhigh + high cool -> falls to medium -----------------------------------------

test('xhigh and high both cool fall back to medium', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    for (const acc of accounts) {
      recordModelCooldown(pool, acc.id, XHIGH)
      recordModelCooldown(pool, acc.id, HIGH)
    }

    const res = pool.getCapableAccount(XHIGH)
    assert.ok(res, 'the pool must still serve something when xhigh and high are cool')
    assert.equal(res.modelToUse, MEDIUM, 'xhigh+high cool must fall all the way to medium')
    assert.equal(res.isFallback, true)
    assert.ok(accounts.some((a) => a.id === res.account.id))
  })
})

// R1 - ③ xhigh/high/medium/low all cool (with an entitled pool) -> falls to sonar -------

test('the whole low ladder cool falls back to sonar', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    for (const acc of accounts) {
      for (const variant of [XHIGH, HIGH, MEDIUM, LOW]) recordModelCooldown(pool, acc.id, variant)
    }

    const res = pool.getCapableAccount(XHIGH)
    assert.ok(res, 'a pool with sonar available must still serve')
    assert.equal(res.modelToUse, SONAR, 'the ladder is exhausted, so the sonar fallback must fire')
    assert.equal(res.isFallback, true, 'sonar is a fallback and must report isFallback: true')
    assert.ok(accounts.some((a) => a.id === res.account.id))
  })
})

// R1 - requested low with any variant available is still verbatim ----------------------

test('a requested variant that is available is served verbatim, never rewritten by the ladder', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    const res = pool.getCapableAccount(HIGH)
    assert.ok(res, 'high must be servable')
    assert.equal(res.modelToUse, HIGH, 'the requested variant must be kept verbatim')
    assert.equal(res.isFallback, false, 'an available requested variant is not a fallback')
    assert.equal(res.account.id, accounts.find((a) => a.id === res.account.id)?.id, 'the account must be a real pool account')
  })
})

// R2 - ④ everything cool, including sonar -> returns null ----------------------------

test('every rung and sonar cool returns null', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    for (const acc of accounts) {
      for (const variant of [XHIGH, HIGH, MEDIUM, LOW, SONAR]) recordModelCooldown(pool, acc.id, variant)
    }

    const res = pool.getCapableAccount(XHIGH)
    assert.equal(res, null, 'with nothing servable the pool must report exhaustion, not invent a variant')
  })
})

// R3 - the ladder never descends past low; sonar is reached only after the ladder -------

test('an exhausted requested low variant falls back to sonar, never to a rung below low', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    for (const acc of accounts) recordModelCooldown(pool, acc.id, LOW)

    const res = pool.getCapableAccount(LOW)
    assert.ok(res, 'a lower rung does not exist, but sonar may still carry the request')
    assert.equal(res.modelToUse, SONAR, 'low is the bottom rung: nothing below it is ever constructed')
    assert.equal(res.isFallback, true)
  })
})

// R3 - non-Gemini-4 models never enter the ladder --------------------------------------

test('non-Gemini-4 models are served verbatim and never enter the ladder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'effort-ladder-fallback-'))
  try {
    // An anthropic account alone: no Gemini-4 evidence at all, so the pool must not
    // concoct effort variants or sonar for a claude request.
    const claude = createAccount('acc-claude', 'c@example.com', ['claude-sonnet-4-6'])
    claude.quotas = {
      anthropic: {
        remainingFraction: 1,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        models: [{ modelId: 'claude-sonnet-4-6' }],
      },
    }
    writePool(dir, [claude])
    const pool = new AccountPoolManager(dir)

    const res = pool.getCapableAccount('claude-sonnet-4-6')
    assert.ok(res, 'the claude account must serve the claude request')
    assert.equal(res.modelToUse, 'claude-sonnet-4-6', 'a non-Gemini-4 request must be served verbatim')
    assert.equal(res.isFallback, false, 'a non-Gemini-4 verbatim hit is never a fallback')

    // No ladder is ever constructed for non-Gemini-4 ids (pure ladder contract, no Pool needed).
    assert.equal(effortFallbackVariants('claude-sonnet-4-6'), null, 'a claude id never enters the ladder')
    assert.equal(effortFallbackVariants('gemini-2.5-flash'), null, 'a non-Gemini-4 gemini id never enters the ladder')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an account that refuses a non-Gemini-4 family does not fall back to a ladder or sonar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'effort-ladder-fallback-'))
  try {
    // The roster publishes the claude family but explicitly refuses it (-disabled entry),
    // so the account must be disqualified exactly like a denied Gemini-4 variant is.
    const refused = createAccount('acc-refused', 'r@example.com', ['claude-sonnet-4-6-disabled'])
    refused.quotas = {
      anthropic: {
        remainingFraction: 1,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        models: [{ modelId: 'claude-sonnet-4-6-disabled' }],
      },
    }
    writePool(dir, [refused])
    const pool = new AccountPoolManager(dir)

    const res = pool.getCapableAccount('claude-sonnet-4-6')
    assert.equal(res, null, 'a refused account must not be rescued by the ladder or the sonar fallback')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// R4 - determinism: the ladder order and the resolution are stable ----------------------

test('repeated identical requests resolve to the identical variant and account', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  const single = [accounts[0]!]
  withPool(single, (pool) => {
    recordModelCooldown(pool, 'acc-a', XHIGH)
    const first = pool.getCapableAccount(XHIGH)
    const second = pool.getCapableAccount(XHIGH)
    assert.ok(first && second, 'both calls must resolve')
    assert.equal(first.modelToUse, HIGH)
    assert.equal(second.modelToUse, first.modelToUse, 'the same request must resolve to the same served variant')
    assert.equal(second.account.id, first.account.id, 'the same request must resolve to the same account')
    assert.equal(second.isFallback, first.isFallback)
  })
})

// R4 - the ladder must not bypass the health/entitlement gates ----------------------------

test('a 403 quarantine on the base blocks the requested variant and every ladder rung', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    // Quarantine the whole hydrogen family from acc-a: the 403 verdict is keyed on the
    // effort-stripped base, so the lower rungs must be just as blocked - that is exactly
    // what `isAccountHealthy` exists for, and the ladder is not allowed to skip it.
    pool.recordModelUnsupported('acc-a', FAMILY, HIGH, 'HTTP 403: refuses the hydrogen ladder')
    for (const acc of accounts) recordModelCooldown(pool, acc.id, XHIGH)

    // acc-b: only xhigh is cool -> the ladder may fall to high there; acc-a must stay blocked.
    const res = pool.getCapableAccount(XHIGH)
    assert.ok(res, 'acc-b must serve the ladder after acc-a is quarantined')
    assert.equal(res.account.id, 'acc-b', 'a quarantined account must not serve any rung')
    assert.equal(res.modelToUse, HIGH, 'the ladder still lands on high for the healthy account')
    assert.equal(res.isFallback, true)
  })
})

test('a 403 quarantine on the base falls through the ladder to sonar', () => {
  const accounts = twoAccountPool(LADDER_ROSTER)
  withPool(accounts, (pool) => {
    // Both accounts refuse the whole hydrogen ladder with a 403 quarantine on the base.
    for (const acc of accounts) pool.recordModelUnsupported(acc.id, FAMILY, HIGH, 'HTTP 403: refuses the hydrogen ladder')
    for (const acc of accounts) recordModelCooldown(pool, acc.id, XHIGH)

    const res = pool.getCapableAccount(XHIGH)
    assert.ok(res, 'the pool must still serve via the sonar fallback')
    assert.equal(res.modelToUse, SONAR, 'the whole ladder is refused, so sonar must carry the request')
    assert.equal(res.isFallback, true)
    assert.equal(res.account.id, 'acc-a', 'the sonar fallback runs on the serving account itself (pool order)')
  })
})
