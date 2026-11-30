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

function createTestAccount(
  id: string,
  email: string,
  models: Array<{ modelId: string; displayName?: string }>,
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
    dir: `/tmp/test-accounts/${id}`,
    email,
    enabled: options?.enabled ?? true,
    authRequired: options?.authRequired ?? false,
    createdAt: Date.now(),
    cooldowns: options?.cooldowns ?? {},
    quotas: {
      google: {
        remainingFraction: options?.remainingFraction ?? 1,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        models,
      },
    },
  }
}

test('1. hasModelCapability correctly inspects account models for G4 capability with boundary conditions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-test-'))
  try {
    const pool = new AccountPoolManager(dir)

    // Account A: Privileged account (quotas include gemini-4-hydrogen-high)
    const accountA = createTestAccount('acc-priv-A', 'priv-a@example.com', [
      { modelId: 'gemini-4-hydrogen-high' },
      { modelId: 'gemini-4-hydrogen-sonar' },
      { modelId: 'gemini-4-argon' },
      { modelId: 'gemini-4-carbon-disabled' },
    ])

    // Account B: Regular account (quotas only include gemini-4-hydrogen-sonar and gemini-4-hydrogen-disabled)
    const accountB = createTestAccount('acc-reg-B', 'reg-b@example.com', [
      { modelId: 'gemini-2.5-flash' },
      { modelId: 'gemini-4-hydrogen-sonar' },
      { modelId: 'gemini-4-hydrogen-disabled' },
    ])

    // Verification on Account A
    // Standalone function hasModelCapability
    assert.equal(hasModelCapability(accountA, 'gemini-4-hydrogen-high'), true)
    assert.equal(hasModelCapability(accountA, 'gemini-4-hydrogen-sonar'), true)
    assert.equal(hasModelCapability(accountA, 'gemini-4-argon'), true)
    assert.equal(hasModelCapability(accountA, 'gemini-4-carbon-disabled'), false) // unservable disabled model
    // Manager method pool.hasModelCapability
    assert.equal(pool.hasModelCapability(accountA, 'gemini-4-hydrogen-high'), true)
    assert.equal(pool.hasModelCapability(accountA, 'gemini-4-carbon-disabled'), false)

    // Verification on Account B (Regular account)
    // Standalone function hasModelCapability: high -> false, sonar -> true, disabled -> false
    assert.equal(hasModelCapability(accountB, 'gemini-4-hydrogen-high'), false)
    assert.equal(hasModelCapability(accountB, 'gemini-4-hydrogen-sonar'), true)
    assert.equal(hasModelCapability(accountB, 'gemini-4-hydrogen-disabled'), false)
    assert.equal(hasModelCapability(accountB, 'gemini-4-argon'), false)
    assert.equal(hasModelCapability(accountB, 'gemini-2.5-flash'), true)
    // Manager method pool.hasModelCapability
    assert.equal(pool.hasModelCapability(accountB, 'gemini-4-hydrogen-high'), false)
    assert.equal(pool.hasModelCapability(accountB, 'gemini-4-hydrogen-sonar'), true)
    assert.equal(pool.hasModelCapability(accountB, 'gemini-4-hydrogen-disabled'), false)

    // Boundary & Edge checks: casing, whitespace, unservable suffixes
    assert.equal(hasModelCapability(accountA, 'GEMINI-4-HYDROGEN-HIGH'), true)
    assert.equal(hasModelCapability(accountA, '  gemini-4-hydrogen-high  '), true)
    assert.equal(hasModelCapability(accountB, 'GEMINI-4-HYDROGEN-HIGH'), false)
    assert.equal(hasModelCapability(accountB, 'gemini-4-disabled'), false)
    assert.equal(hasModelCapability(accountB, ''), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('2. the pool selects the entitled account dynamically; the lending helper is gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-test-'))
  try {
    // Generate unpredictable dynamic account IDs
    const dynamicPrivId = `acc_priv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const dynamicRegId1 = `acc_reg1_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const dynamicRegId2 = `acc_reg2_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount(dynamicRegId1, 'regular1@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
        createTestAccount(dynamicRegId2, 'regular2@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-4-hydrogen-disabled' },
        ]),
        createTestAccount(dynamicPrivId, 'privileged@example.com', [
          { modelId: 'gemini-4-hydrogen-high' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))

    const pool = new AccountPoolManager(dir)

    // The donor-lookup helper of the lending design is removed: nothing in the pool may go looking
    // for another account's credentials.
    assert.equal(
      typeof (pool as unknown as Record<string, unknown>).findCapableAccount,
      'undefined',
      'findCapableAccount must no longer exist on the pool',
    )

    // Dynamically resolve the account that serves gemini-4-hydrogen-high: it is the entitled one.
    const selected = pool.selectAccount('google', 'gemini-4-hydrogen-high')
    assert.ok(selected, 'Expected a capable account to be selected dynamically')
    assert.equal(selected.id, dynamicPrivId, 'Must dynamically select the entitled account id, not a hardcoded value')
    assert.equal(selected.email, 'privileged@example.com')

    const resolved = pool.getCapableAccount('gemini-4-hydrogen-high', dynamicRegId1)
    assert.ok(resolved)
    assert.equal('borrowedFrom' in resolved, false, 'No second account may appear in a resolution')
    assert.equal(resolved.account.id, dynamicPrivId, 'The entitled account serves it itself')
    assert.equal(resolved.modelToUse, 'gemini-4-hydrogen-high')
    assert.equal(resolved.isFallback, false)

    // Boundary: When the entitled account is put into cooldown (e.g. 429 quota exhausted), no
    // account may be pressed into service for that model.
    pool.recordFailure(dynamicPrivId, 'google', 'Rate limit exceeded 429')
    assert.equal(
      pool.selectAccount('google', 'gemini-4-hydrogen-high'),
      null,
      'Must return null when the only capable account is cooling down',
    )

    // Boundary: An unservable model is denied for every account (the unknown-family rule never
    // revives a `-disabled` id), so nothing is selected.
    assert.equal(pool.selectAccount('google', 'non-existent-g4-ultra-model-disabled'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('3. selection prefers the account with a real quota advantage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-test-'))
  try {
    const privLowQuotaId = `priv_low_${Date.now()}`
    const privHighQuotaId = `priv_high_${Date.now()}`

    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount(
          privLowQuotaId,
          'priv_low@example.com',
          [{ modelId: 'gemini-4-hydrogen-high' }],
          { remainingFraction: 0.2 },
        ),
        createTestAccount(
          privHighQuotaId,
          'priv_high@example.com',
          [{ modelId: 'gemini-4-hydrogen-high' }],
          { remainingFraction: 0.95 },
        ),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))

    const pool = new AccountPoolManager(dir)
    const picked = pool.selectAccount('google', 'gemini-4-hydrogen-high')
    assert.ok(picked)
    assert.equal(picked.id, privHighQuotaId, 'Should pick the account with higher remaining quota fraction')
    assert.equal('borrowedFrom' in picked, false, 'A selected account never carries a donor')

    // Boundary: a 5-point spread is noise, so fairness (least recently used, pool order) decides and
    // the richer account is NOT jumped over.
    const nearTieDir = mkdtempSync(join(tmpdir(), 'agy-lending-near-tie-'))
    try {
      writeFileSync(
        join(nearTieDir, 'pool.json'),
        JSON.stringify(
          {
            version: 1,
            mode: 'round-robin',
            defaultCooldownMs: 900000,
            maxCooldownMs: 3600000,
            accounts: [
              createTestAccount(
                'priv_first',
                'priv_first@example.com',
                [{ modelId: 'gemini-4-hydrogen-high' }],
                { remainingFraction: 0.5 },
              ),
              createTestAccount(
                'priv_richer',
                'priv_richer@example.com',
                [{ modelId: 'gemini-4-hydrogen-high' }],
                { remainingFraction: 0.55 },
              ),
            ],
          },
          null,
          2,
        ),
      )
      const tiePool = new AccountPoolManager(nearTieDir)
      const tiePick = tiePool.selectAccount('google', 'gemini-4-hydrogen-high')
      assert.equal(tiePick?.id, 'priv_first', 'A small quota spread must not override selection fairness')
    } finally {
      rmSync(nearTieDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('4. getCapableAccount resolves native direct, the entitled account, universal models, and graceful fallback without ever borrowing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-test-'))
  try {
    const privId = `priv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    const regId = `reg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`

    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount(regId, 'regular@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
        createTestAccount(privId, 'privileged@example.com', [
          { modelId: 'gemini-4-hydrogen-high' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))
    const pool = new AccountPoolManager(dir)

    // Scenario 1 (Native Direct): Specified preferredAccountId is privileged account requesting gemini-4-hydrogen-high
    const resNative: CapableAccountResult | null = pool.getCapableAccount('gemini-4-hydrogen-high', privId)
    assert.ok(resNative, 'Expected valid CapableAccountResult for native account')
    assert.equal(resNative.account.id, privId)
    assert.equal('borrowedFrom' in resNative, false, 'A resolution must never carry a second account')
    assert.equal(resNative.modelToUse, 'gemini-4-hydrogen-high')
    assert.equal(resNative.isFallback, false)

    // Scenario 2 (No Lending): Specified preferredAccountId is regular account requesting gemini-4-hydrogen-high
    const resCapable: CapableAccountResult | null = pool.getCapableAccount('gemini-4-hydrogen-high', regId)
    assert.ok(resCapable, 'Expected a resolution: the pool has an entitled account for the model')
    assert.equal('borrowedFrom' in resCapable, false, 'Borrowing is gone: no donor account may appear')
    assert.equal(
      resCapable.account.id,
      privId,
      'The entitled account itself serves the model; the unentitled preferred account is not kept as a shell',
    )
    assert.notEqual(resCapable.account.id, regId, 'The request may not stay on an account that cannot serve it')
    assert.equal(resCapable.modelToUse, 'gemini-4-hydrogen-high')
    assert.equal(resCapable.isFallback, false)

    // Scenario 3 (Universal Model No Lending): Specified preferredAccountId is regular account requesting gemini-4-hydrogen-sonar
    const resSonar: CapableAccountResult | null = pool.getCapableAccount('gemini-4-hydrogen-sonar', regId)
    assert.ok(resSonar, 'Expected valid CapableAccountResult for sonar')
    assert.equal(resSonar.account.id, regId)
    assert.equal('borrowedFrom' in resSonar, false, 'Universal model supported natively requires no second account')
    assert.equal(resSonar.modelToUse, 'gemini-4-hydrogen-sonar')
    assert.equal(resSonar.isFallback, false)

    // Scenario 4 (Fallback Disaster Recovery): When privileged account is exhausted or cooling down
    pool.recordFailure(privId, 'google', 'Quota exhausted 429')
    const resFallback: CapableAccountResult | null = pool.getCapableAccount('gemini-4-hydrogen-high', regId)
    assert.ok(resFallback, 'Expected fallback CapableAccountResult when privileged account is in cooldown')
    assert.equal(resFallback.account.id, regId)
    assert.equal('borrowedFrom' in resFallback, false, 'The fallback runs on the account itself')
    assert.equal(resFallback.modelToUse, 'gemini-4-hydrogen-sonar', 'Gracefully degrades to gemini-4-hydrogen-sonar')
    assert.equal(resFallback.isFallback, true, 'isFallback must be true')

    // Scenario 5: No preferred account specified -> Pool automatically resolves account and capability
    // Reset priv cooldown to test automatic selection
    const resetPoolData = {
      ...poolData,
      accounts: [
        createTestAccount(regId, 'regular@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
        createTestAccount(privId, 'privileged@example.com', [
          { modelId: 'gemini-4-hydrogen-high' },
          { modelId: 'gemini-4-hydrogen-sonar' },
        ]),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(resetPoolData, null, 2))
    const freshPool = new AccountPoolManager(dir)

    const resAuto = freshPool.getCapableAccount('gemini-4-hydrogen-high')
    assert.ok(resAuto)
    // The model to use must be gemini-4-hydrogen-high
    assert.equal(resAuto.modelToUse, 'gemini-4-hydrogen-high')
    assert.equal(resAuto.isFallback, false)

    // Scenario 6: All accounts in cooldown -> returns null
    freshPool.recordFailure(privId, 'google', '429 Rate Limit')
    freshPool.recordFailure(regId, 'google', '429 Rate Limit')
    const resExhausted = freshPool.getCapableAccount('gemini-4-hydrogen-high')
    assert.equal(resExhausted, null, 'Must return null when all accounts in pool are in cooldown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('5. getBroadcastedCatalogModels aggregates pool models and exposes Gemini 4 to all accounts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-test-'))
  try {
    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount('acc-1', 'user1@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-2.5-pro' },
        ]),
        createTestAccount('acc-2', 'user2@example.com', [
          { modelId: 'gemini-4-hydrogen-high' },
          { modelId: 'gemini-4-hydrogen-sonar' },
          { modelId: 'gemini-4-hydrogen-disabled' }, // unservable, must be excluded
        ]),
        createTestAccount('acc-disabled', 'disabled@example.com', [
          { modelId: 'gemini-4-carbon' },
        ], { enabled: false }), // disabled account, must not broadcast
        createTestAccount('acc-auth-req', 'authreq@example.com', [
          { modelId: 'gemini-4-neon' },
        ], { authRequired: true }), // auth required, must not broadcast
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))

    const pool = new AccountPoolManager(dir)

    const catalog = pool.getBroadcastedCatalogModels('google')
    assert.ok(Array.isArray(catalog), 'Catalog must be an array of strings')

    // Servable models from active accounts
    assert.ok(catalog.includes('gemini-2.5-flash'))
    assert.ok(catalog.includes('gemini-2.5-pro'))
    assert.ok(catalog.includes('gemini-4-hydrogen-high'))
    assert.ok(catalog.includes('gemini-4-hydrogen-sonar'))

    // Automatic G4 core models broadcasted when any account has G4 capability
    assert.ok(catalog.includes('gemini-4-hydrogen'))
    assert.ok(catalog.includes('gemini-4-argon'))

    // Boundary: Disabled / unservable models must NEVER be broadcast
    assert.equal(catalog.includes('gemini-4-hydrogen-disabled'), false, '-disabled models must not be broadcast')

    // Boundary: Disabled accounts and authRequired accounts must not leak their unique models
    assert.equal(catalog.includes('gemini-4-carbon'), false, 'Models from disabled accounts must not be broadcast')
    assert.equal(catalog.includes('gemini-4-neon'), false, 'Models from authRequired accounts must not be broadcast')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('6. getBroadcastedCatalogModels does not inject G4 models when no pool account supports G4', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-no-g4-'))
  try {
    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount('acc-legacy-1', 'legacy1@example.com', [
          { modelId: 'gemini-2.5-flash' },
          { modelId: 'gemini-2.5-pro' },
        ]),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))

    const pool = new AccountPoolManager(dir)
    const catalog = pool.getBroadcastedCatalogModels('google')

    assert.ok(catalog.includes('gemini-2.5-flash'))
    assert.ok(catalog.includes('gemini-2.5-pro'))
    assert.equal(catalog.includes('gemini-4-hydrogen'), false, 'G4 models should not be injected if no account has G4')
    assert.equal(catalog.includes('gemini-4-argon'), false)
    assert.equal(catalog.includes('gemini-4-hydrogen-sonar'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('7. modelEntitlementOf grants gemini-4-hydrogen-sonar to G4 (argon/hydrogen) accounts without leaking ladder models to sonar-only accounts', () => {
  const argonAcc = createTestAccount('acc-argon', 'argon@example.com', [
    { modelId: 'gemini-4-argon-low' },
    { modelId: 'gemini-3.8-pro' },
  ])
  const hydrogenAcc = createTestAccount('acc-hydrogen', 'hydrogen@example.com', [
    { modelId: 'gemini-4-hydrogen-high' },
  ])
  const sonarOnlyAcc = createTestAccount('acc-sonar-only', 'sonar@example.com', [
    { modelId: 'gemini-4-hydrogen-sonar' },
  ])
  const legacyAcc = createTestAccount('acc-legacy', 'legacy@example.com', [
    { modelId: 'gemini-3.8-pro' },
    { modelId: 'gemini-2.5-flash' },
  ])

  // G4 accounts (argon / hydrogen) must be entitled to gemini-4-hydrogen-sonar and other gemini-4-* models
  assert.equal(modelEntitlementOf(argonAcc, 'google', 'gemini-4-hydrogen-sonar').supported, true)
  assert.equal(modelEntitlementOf(argonAcc, 'google', 'gemini-4-hydrogen-high').supported, true)
  assert.equal(modelEntitlementOf(argonAcc, 'google', 'gemini-4-neon').supported, true)
  assert.equal(modelEntitlementOf(hydrogenAcc, 'google', 'gemini-4-hydrogen-sonar').supported, true)
  assert.equal(modelEntitlementOf(hydrogenAcc, 'google', 'gemini-4-argon-medium').supported, true)

  // Sonar-only account is entitled to sonar, NOT to ladder models
  assert.equal(modelEntitlementOf(sonarOnlyAcc, 'google', 'gemini-4-hydrogen-sonar').supported, true)
  assert.equal(modelEntitlementOf(sonarOnlyAcc, 'google', 'gemini-4-hydrogen-medium').supported, false)
  assert.equal(modelEntitlementOf(sonarOnlyAcc, 'google', 'gemini-4-argon-high').supported, false)

  // A roster that publishes no gemini-4 entry says nothing about Gemini 4: it is UNKNOWN, so the
  // account is allowed to serve the model (it demonstrably can upstream), instead of being denied.
  const legacyUnknown = modelEntitlementOf(legacyAcc, 'google', 'gemini-4-hydrogen-sonar')
  assert.equal(legacyUnknown.state, 'unknown')
  assert.equal(legacyUnknown.known, false)
  assert.equal(legacyUnknown.supported, true)
  assert.equal(modelEntitlementOf(legacyAcc, 'google', 'gemini-4-hydrogen-high').supported, true)
  // The unknown verdict must not leak into the published-evidence view used by the catalog.
  assert.equal(hasNativeModelEntitlement(legacyAcc, 'gemini-4-hydrogen-sonar'), false)
})

test('8. getCapableAccount resolves gemini-4-hydrogen-sonar for a G4 argon account and for a roster that never published Gemini 4, without borrowing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lending-sonar-'))
  try {
    const regId = 'acc-reg-38'
    const g4Id = 'acc-g4-argon'
    const poolData = {
      version: 1,
      mode: 'round-robin',
      defaultCooldownMs: 900000,
      maxCooldownMs: 3600000,
      accounts: [
        createTestAccount(regId, 'regular@example.com', [
          { modelId: 'gemini-3.8-pro' },
          { modelId: 'gemini-2.5-flash' },
        ]),
        createTestAccount(g4Id, 'g4@example.com', [
          { modelId: 'gemini-4-argon-low' },
          { modelId: 'gemini-3.8-pro' },
        ]),
      ],
    }
    writeFileSync(join(dir, 'pool.json'), JSON.stringify(poolData, null, 2))

    const pool = new AccountPoolManager(dir)

    // Direct request with preferred G4 account (no literal gemini-4-hydrogen-sonar in quota list)
    const directRes = pool.getCapableAccount('gemini-4-hydrogen-sonar', g4Id)
    assert.ok(directRes, 'G4 argon account must serve gemini-4-hydrogen-sonar directly')
    assert.equal(directRes.account.id, g4Id)
    assert.equal('borrowedFrom' in directRes, false)
    assert.equal(directRes.modelToUse, 'gemini-4-hydrogen-sonar')
    assert.equal(directRes.isFallback, false)

    // Request with the non-G4 roster account: it publishes no gemini-4 entry, which is UNKNOWN (not
    // denied), so it serves the model with its OWN credentials. No other account is attached.
    const ownRes = pool.getCapableAccount('gemini-4-hydrogen-sonar', regId)
    assert.ok(ownRes, 'A roster without gemini-4 must not be disqualified')
    assert.equal('borrowedFrom' in ownRes, false, 'No donor account may appear in a resolution')
    assert.equal(ownRes.account.id, regId, 'The requesting account serves it itself')
    assert.equal(ownRes.modelToUse, 'gemini-4-hydrogen-sonar')
    assert.equal(ownRes.isFallback, false)

    // Auto-selection without preferred account -> one single account is resolved, never a pair.
    const autoRes = pool.getCapableAccount('gemini-4-hydrogen-sonar')
    assert.ok(autoRes, 'Auto-selection must resolve an account for gemini-4-hydrogen-sonar')
    assert.equal('borrowedFrom' in autoRes, false)
    assert.ok(
      autoRes.account.id === g4Id || autoRes.account.id === regId,
      `Resolved account ${autoRes.account.id} must be one of the pool accounts`,
    )
    assert.equal(autoRes.modelToUse, 'gemini-4-hydrogen-sonar')
    assert.equal(autoRes.isFallback, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
