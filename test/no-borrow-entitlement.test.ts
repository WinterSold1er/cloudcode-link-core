/**
 * Contract tests for the two behaviour changes:
 *
 *  A) Unknown family entitlement. A quota listing that publishes NO entry of the requested model
 *     family carries no evidence about that family, so the account must be treated as able to serve
 *     it (real case: an account whose 12 published google models contain zero `gemini-4-*` entries,
 *     while `gemini-4-hydrogen-high` demonstrably works upstream). A listing that DOES publish the
 *     family keeps the original entitlement rules unchanged, and unservable ids are never revived.
 *
 *  B) No borrowing. `getCapableAccount` resolves the account that will actually serve the request
 *     with its OWN credentials, quota and semaphore. No result ever names a second account, the pool
 *     never logs `[G4-Lend]`, and success/failure/quarantine accounting only ever touches the
 *     account that served.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  AccountPoolManager,
  hasModelCapability,
  hasNativeModelEntitlement,
  modelEntitlementOf,
  type CapableAccountResult,
} from '../src/pool.ts'
import type { ManagedAccount } from '../src/types/pool-types.ts'

const FAMILY = 'google'
const G4_HIGH = 'gemini-4-hydrogen-high'
const G4_ARGON_HIGH = 'gemini-4-argon-high'
const G4_SONAR = 'gemini-4-hydrogen-sonar'

/**
 * A realistic roster of the shape the backend actually publishes (ids taken from
 * test/fixtures/fetch-available-models.json): 12 published models, none of them Gemini 4.
 */
const ROSTER_WITHOUT_G4 = [
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-tiered',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-lite',
  'gemini-3-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash-thinking',
]

function roster(modelIds: string[]): Array<{ modelId: string }> {
  return modelIds.map((modelId) => ({ modelId }))
}

function createAccount(
  id: string,
  email: string,
  modelIds: string[],
  options?: {
    enabled?: boolean
    authRequired?: boolean
    remainingFraction?: number
    cooldowns?: Record<string, number>
  },
): ManagedAccount {
  return {
    id,
    alias: email,
    dir: `/tmp/no-borrow-test/${id}`,
    email,
    enabled: options?.enabled ?? true,
    authRequired: options?.authRequired ?? false,
    createdAt: Date.now(),
    cooldowns: options?.cooldowns ?? {},
    quotas: {
      google: {
        remainingFraction: options?.remainingFraction ?? 1,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        models: roster(modelIds),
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

/** Run `body` with console.log captured, so the no-lending log rule can be asserted for real. */
function captureConsoleLog(body: () => void): string[] {
  const lines: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '))
  }
  try {
    body()
  } finally {
    console.log = original
  }
  return lines
}

/** The lending contract: a resolution never names a second account, and names the serving one. */
function assertSingleAccountResolution(res: CapableAccountResult, pool: AccountPoolManager): void {
  assert.equal('borrowedFrom' in res, false, 'A resolution must never carry a borrowed account')
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'borrowedFrom'), false)
  assert.ok(res.account.id, 'The resolution must name the serving account')
  const stored = pool.getAccount(res.account.id)
  assert.ok(stored, `Resolved account ${res.account.id} must be a real pool account`)
  assert.equal(stored?.email, res.account.email)
  assert.ok(res.modelToUse, 'The resolution must name the model that account serves')
}

// ---------------------------------------------------------------------------
// A. Unknown-family entitlement
// ---------------------------------------------------------------------------

test('A1. a 12-model roster without any gemini-4 entry is UNKNOWN, so the account may serve gemini-4-hydrogen-high', () => {
  assert.equal(ROSTER_WITHOUT_G4.length, 12, 'fixture must model the real 12-model roster')
  assert.equal(
    ROSTER_WITHOUT_G4.some((id) => id.startsWith('gemini-4')),
    false,
    'fixture must publish no Gemini 4 entry',
  )

  const acc = createAccount('acc-roster-no-g4', 'no-g4@example.com', ROSTER_WITHOUT_G4)

  const ent = modelEntitlementOf(acc, FAMILY, G4_HIGH)
  assert.equal(ent.state, 'unknown', 'no published entry of the gemini-4 family must read as unknown')
  assert.equal(ent.known, false)
  assert.equal(ent.supported, true, 'unknown must not disqualify the account')

  // The rule is about the family, not one id: a different Gemini 4 ladder model is unknown too.
  const argon = modelEntitlementOf(acc, FAMILY, G4_ARGON_HIGH)
  assert.equal(argon.state, 'unknown')
  assert.equal(argon.supported, true)

  assert.equal(hasModelCapability(acc, G4_HIGH), true)
  assert.equal(hasModelCapability(acc, G4_ARGON_HIGH), true)

  // A model of a family the roster DOES publish stays evidence-based (entitled, not unknown).
  const own = modelEntitlementOf(acc, FAMILY, 'gemini-2.5-flash')
  assert.equal(own.state, 'entitled')
  assert.equal(own.supported, true)
})

test('A2. selection honours the unknown verdict: the roster-less account is picked for gemini-4-hydrogen-high', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-a2-'))
  try {
    const accId = `acc_no_g4_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    writePool(dir, [createAccount(accId, 'no-g4@example.com', ROSTER_WITHOUT_G4)])
    const pool = new AccountPoolManager(dir)

    const selected = pool.selectAccount(FAMILY, G4_HIGH)
    assert.ok(selected, 'the only healthy account must be selected')
    assert.equal(selected.id, accId)

    const resolved = pool.getCapableAccount(G4_HIGH, accId)
    assert.ok(resolved, 'the account must resolve for the requested model')
    assertSingleAccountResolution(resolved, pool)
    assert.equal(resolved.account.id, accId)
    assert.equal(resolved.modelToUse, G4_HIGH, 'no model substitution when the account itself can serve')
    assert.equal(resolved.isFallback, false)

    // Selecting a model of a family the roster never mentions must not make the account invisible
    // for the families it does publish.
    const forOwn = pool.selectAccount(FAMILY, 'gemini-2.5-pro')
    assert.equal(forOwn?.id, accId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A3. unknown entitlement must NOT invent Gemini 4 for the pool catalog', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-a3-'))
  try {
    writePool(dir, [createAccount('acc-catalog', 'catalog@example.com', ROSTER_WITHOUT_G4)])
    const pool = new AccountPoolManager(dir)

    const acc = pool.getAccount('acc-catalog')!
    // Catalog / "known in pool" reads the published evidence, so it must stay strict even though
    // the account is allowed to serve the model (A1/A2).
    assert.equal(modelEntitlementOf(acc, FAMILY, G4_HIGH).state, 'unknown')
    assert.equal(hasNativeModelEntitlement(acc, G4_HIGH), false)
    assert.equal(pool.isModelKnownInPool(G4_HIGH), false)

    const catalog = pool.getBroadcastedCatalogModels(FAMILY)
    assert.ok(catalog.includes('gemini-2.5-flash'))
    assert.ok(catalog.includes('gemini-3.8-flash-high'))
    assert.equal(
      catalog.some((id) => id.startsWith('gemini-4')),
      false,
      'a pool that published no Gemini 4 must not advertise Gemini 4',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B1. a roster that DOES publish the gemini-4 family keeps the original rules (sonar-only cannot serve the ladder)', () => {
  const sonarOnly = createAccount('acc-sonar-only', 'sonar@example.com', [G4_SONAR])

  const high = modelEntitlementOf(sonarOnly, FAMILY, G4_HIGH)
  assert.equal(high.state, 'denied', 'family is published, so the old verdict stands')
  assert.equal(high.known, true)
  assert.equal(high.supported, false)

  assert.equal(modelEntitlementOf(sonarOnly, FAMILY, G4_ARGON_HIGH).supported, false)
  assert.equal(modelEntitlementOf(sonarOnly, FAMILY, 'gemini-4-hydrogen-medium').supported, false)
  assert.equal(modelEntitlementOf(sonarOnly, FAMILY, G4_SONAR).state, 'entitled')

  assert.equal(hasModelCapability(sonarOnly, G4_HIGH), false)
  assert.equal(hasModelCapability(sonarOnly, G4_SONAR), true)
})

test('B2. a mixed roster (gemini-4 sonar plus non-gemini-4 models) is NOT treated as unknown', () => {
  // Same 12-model roster as A1, but with one Gemini 4 entry added: the family IS published now,
  // so the relaxation must not fire.
  const mixed = createAccount('acc-mixed', 'mixed@example.com', [...ROSTER_WITHOUT_G4, G4_SONAR])

  const ent = modelEntitlementOf(mixed, FAMILY, G4_HIGH)
  assert.equal(ent.state, 'denied')
  assert.equal(ent.known, true)
  assert.equal(ent.supported, false)
  assert.equal(hasModelCapability(mixed, G4_HIGH), false)

  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-b2-'))
  try {
    writePool(dir, [mixed])
    const pool = new AccountPoolManager(dir)
    assert.equal(pool.selectAccount(FAMILY, G4_HIGH), null, 'no account may be picked for a denied model')
    const resolved = pool.getCapableAccount(G4_HIGH, mixed.id)
    assert.ok(resolved, 'the account may still be served by the model fallback it is entitled to')
    assertSingleAccountResolution(resolved, pool)
    assert.equal(resolved.account.id, mixed.id)
    assert.equal(resolved.modelToUse, G4_SONAR, 'fallback may only use a model this account serves')
    assert.equal(resolved.isFallback, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B3. unservable model ids are never revived by the unknown-family rule', () => {
  const noG4 = createAccount('acc-unservable', 'unservable@example.com', ROSTER_WITHOUT_G4)
  // The requested id itself is unservable -> denied even though the family is absent.
  assert.equal(modelEntitlementOf(noG4, FAMILY, 'gemini-4-hydrogen-disabled').state, 'denied')
  assert.equal(modelEntitlementOf(noG4, FAMILY, 'gemini-4-hydrogen-disabled').supported, false)
  assert.equal(hasModelCapability(noG4, 'gemini-4-hydrogen-disabled'), false)

  // An unservable gemini-4 entry still counts as "the family is published": it must not read as
  // unknown, and it must not entitle anything.
  const disabledOnly = createAccount('acc-disabled-entry', 'disabled@example.com', [
    'gemini-4-hydrogen-disabled',
  ])
  assert.equal(modelEntitlementOf(disabledOnly, FAMILY, G4_HIGH).state, 'denied')
  assert.equal(modelEntitlementOf(disabledOnly, FAMILY, G4_SONAR).supported, false)
  assert.equal(modelEntitlementOf(disabledOnly, FAMILY, 'gemini-2.5-flash').state, 'unknown')

  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-b3-'))
  try {
    writePool(dir, [disabledOnly])
    const pool = new AccountPoolManager(dir)
    // Nobody can serve the model nor the sonar fallback -> null, not a fabricated resolution.
    assert.equal(pool.selectAccount(FAMILY, G4_HIGH), null)
    assert.equal(pool.getCapableAccount(G4_HIGH, disabledOnly.id), null)
    assert.equal(
      pool.getBroadcastedCatalogModels(FAMILY).some((id) => id.startsWith('gemini-4')),
      false,
      'an unservable gemini-4 entry must not broadcast Gemini 4',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// C. getCapableAccount never borrows
// ---------------------------------------------------------------------------

test('C1. preferred account that can serve the model is returned as itself, with no second account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-c1-'))
  try {
    const privId = `priv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    writePool(dir, [createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR])])
    const pool = new AccountPoolManager(dir)

    const res = pool.getCapableAccount(G4_HIGH, privId)
    assert.ok(res)
    assertSingleAccountResolution(res, pool)
    assert.equal(res.account.id, privId)
    assert.equal(res.modelToUse, G4_HIGH)
    assert.equal(res.isFallback, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C2. preferred account that cannot serve the model: the RETURNED account is the capable one, not preferred + someone else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-c2-'))
  try {
    const regId = `reg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const privId = `priv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    writePool(dir, [
      createAccount(regId, 'regular@example.com', ['gemini-2.5-flash', G4_SONAR]),
      createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR]),
    ])
    const pool = new AccountPoolManager(dir)

    const logs = captureConsoleLog(() => {
      const res = pool.getCapableAccount(G4_HIGH, regId)
      assert.ok(res, 'a capable account exists in the pool, so the request must be served')
      assertSingleAccountResolution(res, pool)
      // The decisive rule: the account in the result is the one that serves the model.
      assert.equal(res.account.id, privId, 'the capable account itself must be returned')
      assert.notEqual(res.account.id, regId, 'the unentitled preferred account must not be kept as a shell')
      assert.equal(res.account.email, 'priv@example.com')
      assert.equal(res.modelToUse, G4_HIGH)
      assert.equal(res.isFallback, false)

      // The unentitled account still serves what it IS entitled to, with its own identity.
      const own = pool.getCapableAccount(G4_SONAR, regId)
      assert.ok(own)
      assertSingleAccountResolution(own, pool)
      assert.equal(own.account.id, regId)
      assert.equal(own.isFallback, false)

      // No preferred account: resolution picks a capable account, never a donor.
      const auto = pool.getCapableAccount(G4_HIGH)
      assert.ok(auto)
      assertSingleAccountResolution(auto, pool)
      assert.equal(auto.account.id, privId)
      assert.equal(auto.modelToUse, G4_HIGH)

    })

    assert.deepEqual(
      logs.filter((line) => line.includes('[G4-Lend]')),
      [],
      'the pool must never log a lending decision',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C3. a preferred account entitled only to the fallback model serves that model itself', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-c3-'))
  try {
    const regId = `reg_sonar_${Date.now()}`
    writePool(dir, [createAccount(regId, 'regular@example.com', [G4_SONAR])])
    const pool = new AccountPoolManager(dir)

    const logs = captureConsoleLog(() => {
      const res = pool.getCapableAccount(G4_HIGH, regId)
      assert.ok(res, 'the account may still serve the fallback model it is entitled to')
      assertSingleAccountResolution(res, pool)
      assert.equal(res.account.id, regId, 'the fallback runs on the account itself')
      assert.equal(res.modelToUse, G4_SONAR)
      assert.equal(res.isFallback, true)
    })
    assert.deepEqual(logs.filter((l) => l.includes('[G4-Lend]')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C4. no healthy account -> null (no donor is invented)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-c4-'))
  try {
    const privId = 'priv_disabled'
    const regId = 'reg_auth_required'
    writePool(dir, [
      createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR], { enabled: false }),
      createAccount(regId, 'regular@example.com', [G4_SONAR], { authRequired: true }),
    ])
    const pool = new AccountPoolManager(dir)

    const logs = captureConsoleLog(() => {
      assert.equal(pool.getCapableAccount(G4_HIGH, privId), null)
      assert.equal(pool.getCapableAccount(G4_HIGH, regId), null)
      assert.equal(pool.getCapableAccount(G4_HIGH), null)
      assert.equal(pool.selectAccount(FAMILY, G4_HIGH), null)
      assert.equal(pool.selectAccount(FAMILY), null)
    })
    assert.deepEqual(logs.filter((l) => l.includes('[G4-Lend]')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C5. a capable-but-cooling-down account is not replaced by another account serving under a borrowed identity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-c5-'))
  try {
    const regId = 'reg_quota'
    const privId = 'priv_quota'
    writePool(dir, [
      createAccount(regId, 'regular@example.com', [G4_SONAR]),
      createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR]),
    ])
    const pool = new AccountPoolManager(dir)

    // Put the only Gemini 4 ladder account into cooldown: the request must degrade to a model the
    // requesting account is entitled to, on its own credentials — never to the cooling account.
    pool.recordFailure(privId, FAMILY, 'HTTP 429 Resource exhausted')

    const logs = captureConsoleLog(() => {
      assert.equal(pool.selectAccount(FAMILY, G4_HIGH), null, 'the cooling account must not be picked')
      const res = pool.getCapableAccount(G4_HIGH, regId)
      assert.ok(res, 'the requesting account is entitled to the fallback model')
      assertSingleAccountResolution(res, pool)
      assert.notEqual(res.account.id, privId, 'the cooling-down account must not serve under someone else')
      assert.equal(res.account.id, regId)
      assert.equal(res.modelToUse, G4_SONAR, 'only a model this account is entitled to may be used')
      assert.equal(res.isFallback, true)
    })
    assert.deepEqual(logs.filter((l) => l.includes('[G4-Lend]')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// D. The lending vocabulary is gone from every resolution
// ---------------------------------------------------------------------------

test('D1. across every resolution path the pool logs no [G4-Lend] and no result exposes borrowedFrom', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-d1-'))
  try {
    const regId = 'reg_probe'
    const privId = 'priv_probe'
    const unknownId = 'acc_not_in_pool'
    writePool(dir, [
      createAccount(regId, 'regular@example.com', ['gemini-2.5-flash', G4_SONAR]),
      createAccount(privId, 'priv@example.com', [...ROSTER_WITHOUT_G4, G4_ARGON_HIGH]),
    ])
    const pool = new AccountPoolManager(dir)

    const results: Array<CapableAccountResult | null> = []
    const logs = captureConsoleLog(() => {
      results.push(pool.getCapableAccount(G4_HIGH, regId))
      results.push(pool.getCapableAccount(G4_HIGH, privId))
      results.push(pool.getCapableAccount(G4_ARGON_HIGH, regId))
      results.push(pool.getCapableAccount(G4_SONAR, regId))
      results.push(pool.getCapableAccount(G4_HIGH))
      results.push(pool.getCapableAccount(G4_HIGH, unknownId))
      results.push(pool.getCapableAccount('gemini-2.5-flash', regId))
    })

    assert.ok(
      results.some((r) => r !== null),
      'guard against a vacuous pass: at least one resolution must succeed',
    )
    for (const res of results) {
      if (!res) continue
      assertSingleAccountResolution(res, pool)
    }

    // The account with no gemini-4 ladder entry but a published gemini-4 (argon) family is the
    // donor candidate of the old design: it must be returned as itself, not attached to `reg`.
    const argon = results[2]
    assert.ok(argon, 'gemini-4-argon-high must be servable')
    assert.equal(argon.account.id, privId, 'the entitled account serves it itself')
    assert.equal(argon.modelToUse, G4_ARGON_HIGH)

    const lended = results[0]
    assert.ok(lended, 'reg cannot serve gemini-4-hydrogen-high, the argon account must')
    const servedBy = lended.account.id
    assert.notEqual(servedBy, regId, 'the unentitled preferred account must not stay as a shell')
    assert.equal(servedBy, privId, 'the entitled account serves the model itself')

    assert.equal(logs.some((line) => line.includes('G4-Lend')), false, `unexpected logs: ${logs.join('\n')}`)
    assert.equal(logs.some((line) => line.includes('Borrowing account')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// E. Accounting follows the account that served
// ---------------------------------------------------------------------------

test('E1. failure, cooldown and authRequired are recorded on the serving account only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-e1-'))
  try {
    const regId = 'reg_accounting'
    const privId = 'priv_accounting'
    writePool(dir, [
      createAccount(regId, 'regular@example.com', ['gemini-2.5-flash', G4_SONAR]),
      createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR]),
    ])
    const pool = new AccountPoolManager(dir)

    const res = pool.getCapableAccount(G4_HIGH, regId)
    assert.ok(res)
    assert.equal(res.account.id, privId, 'the capable account is the one that serves')

    pool.recordFailure(res.account.id, FAMILY, 'HTTP 429 Resource exhausted')

    const priv = pool.getAccount(privId)!
    const reg = pool.getAccount(regId)!
    assert.ok(priv.cooldowns[FAMILY], 'the serving account carries the cooldown')
    assert.ok(priv.cooldowns[FAMILY]!.cooldownUntil > Date.now())
    assert.equal(reg.cooldowns[FAMILY], undefined, 'the account that never served carries nothing')

    pool.markAuthRequired(res.account.id, 'HTTP 401 Invalid token')
    assert.equal(priv.authRequired, true)
    assert.notEqual(reg.authRequired, true, 'auth failure must not land on the requesting account')

    // The untouched account keeps serving the models it is entitled to.
    assert.equal(pool.selectAccount(FAMILY, G4_SONAR)?.id, regId)

    pool.recordSuccess(res.account.id, FAMILY, res.modelToUse)
    assert.equal(pool.getAccount(privId)?.cooldowns[FAMILY], undefined, 'success clears the serving account')
    assert.equal(pool.getAccount(privId)?.authRequired, undefined)
    assert.equal(pool.getAccount(regId)?.cooldowns[FAMILY], undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E2. a model quarantine recorded on the serving account does not leak onto the requesting account', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-noborrow-e2-'))
  try {
    const regId = 'reg_quarantine'
    const privId = 'priv_quarantine'
    writePool(dir, [
      createAccount(regId, 'regular@example.com', ['gemini-2.5-flash', G4_SONAR]),
      createAccount(privId, 'priv@example.com', [G4_HIGH, G4_SONAR]),
    ])
    const pool = new AccountPoolManager(dir)

    const res = pool.getCapableAccount(G4_HIGH, regId)
    assert.ok(res)
    pool.recordModelUnsupported(res.account.id, FAMILY, res.modelToUse, 'HTTP 403 not entitled')

    // The quarantined account is out for that model...
    assert.equal(pool.hasModelCapability(pool.getAccount(privId)!, G4_HIGH), false)
    assert.equal(pool.selectAccount(FAMILY, G4_HIGH), null)
    // ...and the requesting account is untouched by it.
    const reg = pool.getAccount(regId)!
    assert.equal(reg.modelCooldowns?.['gemini-4-hydrogen'], undefined)
    assert.equal(reg.cooldowns[FAMILY], undefined)
    assert.equal(pool.hasModelCapability(reg, G4_SONAR), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
