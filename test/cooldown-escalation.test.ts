/**
 * Direct regression cover for the cooldown / escalation-window defect.
 *
 * Before the fix, `recordFailure` computed
 *   cooldownUntil = now + min(defaultCooldownMs * consecutiveFailures, maxCooldownMs)
 * on every failure, so the window never ended (it kept shifting with each failure) and the
 * consecutive-failure count was never reset — after one window expired, the next failure jumped
 * straight to a 30/45/60-minute count. Worse, the persisted record carried no window anchor,
 * so a fresh process could not tell where the window started.
 *
 * Everything here runs against a real `pool.json` on a real filesystem: no mocks, no stubbed
 * persistence, no faked clock.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPoolManager } from '../src/pool.ts'
import { formatResetSentence } from '../src/types/config-types.ts'
import type { ManagedAccount } from '../src/types/pool-types.ts'

const MIN = 60_000

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cooldown-escalation-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Read the persisted pool.json body (accounts only). */
function readStored(dir: string): { path: string; raw: any } {
  const path = join(dir, 'pool.json')
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  return { path, raw }
}

/** Rewrite one family's stored cooldown entry in-place (test harness for legacy shapes). */
function seedFamilyCooldown(
  dir: string,
  accountId: string,
  entry: Record<string, unknown>,
  family: string = 'google',
): void {
  const { path, raw } = readStored(dir)
  const acc = raw.accounts.find((a: any) => a.id === accountId)
  assert.ok(acc, `seeded account ${accountId} not found in pool.json`)
  acc.cooldowns ??= {}
  acc.cooldowns[family] = entry
  writeFileSync(path, JSON.stringify(raw, null, 2))
}

function getCooldown(pool: AccountPoolManager, id: string, family: string) {
  const acc = pool.getAccount(id)
  assert.ok(acc, `account ${id} missing`)
  return acc.cooldowns[family as 'google'] as {
    cooldownUntil: number
    until?: number
    reason: string
    consecutiveFailures: number
    escalationAnchor?: number
    updatedAt?: number
  } | undefined
}

test('R1: failure after the window expires restarts at 15 minutes', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R1')
    assert.equal(acc.id.length > 0, true)

    pool.recordFailure(acc.id, 'google', 'quota exceeded')
    let cd = getCooldown(pool, acc.id, 'google')
    assert.ok(cd, 'cooldown written')
    assert.equal(cd.consecutiveFailures, 1)
    assert.ok(cd.escalationAnchor !== undefined && cd.escalationAnchor <= Date.now())

    // Simulate the recorded window having expired before the next failure: legacy shape
    // (no anchor), 3 accumulated failures from before the fix.
    seedFamilyCooldown(dir, acc.id, {
      cooldownUntil: Date.now() - 1,
      until: Date.now() - 1,
      reason: 'quota exceeded',
      consecutiveFailures: 3,
      updatedAt: Date.now() - 16 * MIN,
    })

    const pool2 = new AccountPoolManager(dir)
    pool2.recordFailure(acc.id, 'google', 'quota exceeded')
    cd = getCooldown(pool2, acc.id, 'google')
    assert.ok(cd, 'cooldown rewritten')
    assert.equal(cd.consecutiveFailures, 1, 'counter resets to 1 after the window expired')

    const remaining = cd.cooldownUntil - Date.now()
    assert.ok(
      remaining > 14 * MIN && remaining <= 15 * MIN + 1000,
      `expected a ~15min fresh window, got ${remaining}ms`,
    )
    assert.ok(cd.escalationAnchor !== undefined && cd.escalationAnchor > Date.now() - 10_000)
  } finally {
    cleanup()
  }
})

test('R2: in-window failures stay anchored to the window start and cap at anchor + 60min', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R2')

    pool.recordFailure(acc.id, 'google', 'quota exceeded')
    let cd = getCooldown(pool, acc.id, 'google')
    assert.ok(cd)
    const anchor = cd.escalationAnchor!
    assert.equal(cd.consecutiveFailures, 1)
    assert.ok(cd.cooldownUntil <= anchor + 15 * MIN + 1000, 'first failure: ~15 min')

    pool.recordFailure(acc.id, 'google', 'quota exceeded')
    cd = getCooldown(pool, acc.id, 'google')!
    assert.equal(cd.consecutiveFailures, 2)
    assert.equal(cd.escalationAnchor, anchor, 'window anchor never moves')
    assert.ok(cd.cooldownUntil <= anchor + 30 * MIN + 1000, `expected <= anchor+30min, got ${cd.cooldownUntil - anchor}ms`)
    assert.ok(cd.cooldownUntil > anchor + 15 * MIN, 'two failures extend the window')

    pool.recordFailure(acc.id, 'google', 'quota exceeded')
    cd = getCooldown(pool, acc.id, 'google')!
    assert.equal(cd.consecutiveFailures, 3)
    assert.ok(cd.cooldownUntil <= anchor + 45 * MIN + 1000, `expected <= anchor+45min, got ${cd.cooldownUntil - anchor}ms`)
    assert.ok(cd.cooldownUntil > anchor + 30 * MIN)

    // 6 more in-window failures: the counter keeps incrementing but the window caps out.
    for (let i = 0; i < 6; i++) pool.recordFailure(acc.id, 'google', 'quota exceeded')
    cd = getCooldown(pool, acc.id, 'google')!
    assert.equal(cd.consecutiveFailures, 9)
    assert.equal(cd.escalationAnchor, anchor)
    assert.ok(cd.cooldownUntil <= anchor + 60 * MIN + 1000, 'hard cap at anchor + 60min')
    assert.ok(
      cd.cooldownUntil >= anchor + 45 * MIN,
      'at cap the deadline stays far beyond the first window',
    )
  } finally {
    cleanup()
  }
})

test('R2: the model-level cooldown path shares the same fixed-window semantics', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R2-model')
    const modelId = 'gemini-2.5-pro'

    pool.recordFailure(acc.id, 'google', 'quota exceeded', undefined, { modelId })
    const first = pool.getAccount(acc.id)!.modelCooldowns![modelId]!
    const anchor = first.escalationAnchor!

    pool.recordFailure(acc.id, 'google', 'quota exceeded', undefined, { modelId })
    const second = pool.getAccount(acc.id)!.modelCooldowns![modelId]!
    assert.equal(second.consecutiveFailures, 2)
    assert.equal(second.escalationAnchor, anchor)
    assert.ok(second.cooldownUntil <= anchor + 30 * MIN + 1000)
  } finally {
    cleanup()
  }
})

test('R3: upstream resetTime (number / ISO timestamp / duration) always wins over local escalation', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R3')

    // Numeric reset time (ms) — no 10s buffer, straight from the upstream contract.
    pool.recordFailure(acc.id, 'google', 'quota exceeded', 7_200_000)
    let cd = getCooldown(pool, acc.id, 'google')!
    const before = Date.now()
    assert.ok(cd.cooldownUntil > before + 6_000_000 && cd.cooldownUntil <= before + 7_200_000 + 1000)
    assert.equal(cd.consecutiveFailures, 1)

    // Future ISO timestamp — +10s safety buffer.
    const futureIso = new Date(Date.now() + 300_000).toISOString()
    pool.recordFailure(acc.id, 'anthropic', 'quota exceeded', futureIso)
    cd = getCooldown(pool, acc.id, 'anthropic')!
    const ts = Date.parse(futureIso)
    assert.ok(
      cd.cooldownUntil >= ts + 9_000 && cd.cooldownUntil <= ts + 11_000,
      `expected ~${ts}+10s, got ${cd.cooldownUntil}`,
    )

    // Duration string — parsed duration wins; local escalation is not consulted.
    pool.recordFailure(acc.id, 'openai', 'RESOURCE_EXHAUSTED (code 429): Resets in 21m25s.')
    cd = getCooldown(pool, acc.id, 'openai')!
    const now = Date.now()
    assert.ok(cd.cooldownUntil > now + 20 * MIN && cd.cooldownUntil < now + 22 * MIN, 'duration parse wins')

    // Unparseable string — local escalation fallback, still anchored.
    seedFamilyCooldown(dir, acc.id, {
      cooldownUntil: Date.now() - 1,
      reason: 'quota exceeded',
      consecutiveFailures: 2,
    }, 'unknown')
    const pool2 = new AccountPoolManager(dir)
    pool2.recordFailure(acc.id, 'unknown', 'something else entirely')
    cd = getCooldown(pool2, acc.id, 'unknown')!
    assert.equal(cd.consecutiveFailures, 1)
    assert.ok(cd.cooldownUntil > Date.now() + 14 * MIN && cd.cooldownUntil <= Date.now() + 15 * MIN + 1000)
    assert.ok(cd.escalationAnchor !== undefined)
  } finally {
    cleanup()
  }
})

test('R5: legacy pool.json without escalationAnchor reads and derives the window anchor', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R5-legacy')

    // Legacy record: no escalationAnchor, no updatedAt.
    const legacyUntil = Date.now() + 15 * MIN
    seedFamilyCooldown(dir, acc.id, {
      cooldownUntil: legacyUntil,
      until: legacyUntil,
      reason: 'quota exceeded',
      consecutiveFailures: 2,
    })

    const pool2 = new AccountPoolManager(dir)
    const loaded = pool2.getAccount(acc.id)!
    assert.ok(loaded.cooldowns.google, 'legacy entry loadable')
    assert.equal(loaded.cooldowns.google!.consecutiveFailures, 2)

    pool2.recordFailure(acc.id, 'google', 'quota exceeded')
    const cd = getCooldown(pool2, acc.id, 'google')!
    assert.equal(cd.consecutiveFailures, 3)
    assert.equal(
      cd.escalationAnchor,
      legacyUntil - 30 * MIN,
      'anchor derived from cooldownUntil - min(15min * 2, 60min)',
    )
    assert.ok(
      Math.abs(cd.cooldownUntil - (legacyUntil + 15 * MIN)) <= 1000,
      `deadline anchored at derivation, got ${cd.cooldownUntil - legacyUntil}ms past legacy deadline`,
    )

    // Legacy record WITH updatedAt: anchor is taken from updatedAt.
    const seedUpdatedAt = Date.now() - 2 * MIN
    seedFamilyCooldown(dir, acc.id, {
      cooldownUntil: Date.now() + 20 * MIN,
      reason: 'quota exceeded',
      consecutiveFailures: 2,
      updatedAt: seedUpdatedAt,
    })
    const pool3 = new AccountPoolManager(dir)
    pool3.recordFailure(acc.id, 'google', 'quota exceeded')
    const cd3 = getCooldown(pool3, acc.id, 'google')!
    assert.equal(cd3.escalationAnchor, seedUpdatedAt)
    assert.equal(cd3.consecutiveFailures, 3)

    // Corrupt record (missing cooldownUntil): treated as expired, never throws.
    seedFamilyCooldown(dir, acc.id, { reason: 'broken', consecutiveFailures: 5 })
    const pool4 = new AccountPoolManager(dir)
    pool4.recordFailure(acc.id, 'google', 'quota exceeded')
    const cd4 = getCooldown(pool4, acc.id, 'google')!
    assert.equal(cd4.consecutiveFailures, 1)
    assert.ok(cd4.cooldownUntil > Date.now() + 14 * MIN)
  } finally {
    cleanup()
  }
})

test('R5: recordSuccess clears the cooldown and the counter (family and model)', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R5-success')

    pool.recordFailure(acc.id, 'google', 'quota exceeded')
    pool.recordFailure(acc.id, 'google', 'quota exceeded', undefined, { modelId: 'gemini-2.5-pro' })
    assert.ok(pool.getAccount(acc.id)!.cooldowns.google, 'family cooldown recorded')
    assert.ok(pool.getAccount(acc.id)!.modelCooldowns?.['gemini-2.5-pro'], 'model cooldown recorded')

    pool.recordSuccess(acc.id, 'google', 'gemini-2.5-pro')
    const acc2 = pool.getAccount(acc.id)!
    assert.equal(acc2.cooldowns.google, undefined, 'family cooldown cleared')
    assert.equal(
      acc2.modelCooldowns?.['gemini-2.5-pro'],
      undefined,
      'model cooldown cleared',
    )
    // The hot quarantine map entry is dropped too (recordSuccess deletes it explicitly).
    assert.equal(pool.getModelQuarantine(acc.id, 'google', 'gemini-2.5-pro'), null)
  } finally {
    cleanup()
  }
})

test('R4: formatResetSentence renders remaining time, 可重试 when expired, and "" with no deadline', () => {
  const now = Date.now()
  const futureAfter = (ms: number) =>
    formatResetSentence({ resetAtMs: now + ms }, now).match(/^ Resets in (.+)\.$/)

  assert.ok(futureAfter(21 * MIN), 'future deadline renders a countdown')
  assert.match(futureAfter(21 * MIN)![1]!, /21m|21m /)
  assert.equal(formatResetSentence({ resetAtMs: now + 1000 }, now), ' Resets in 1s.')
  assert.equal(formatResetSentence({ resetAtMs: now + 1000 }, now + 5000), ' 可重试。')
  assert.equal(formatResetSentence({ resetAtMs: now - 1 }, now), ' 可重试。')
  assert.equal(formatResetSentence({ resetAtMs: null }), '')
  assert.equal(formatResetSentence({}), '')
  assert.match(formatResetSentence({ resetInMs: 42_000 }), /^ Resets in /)
  assert.equal(formatResetSentence({ resetInMs: 0 }), ' 可重试。')
})

test('R4: getFamilyStatus carries the live absolute deadline next to resetInMs', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R4-status')
    // Only the disabled primary is "missing"; disable it so the one slot — in cooldown — leaves
    // the family with no healthy candidate and forces the suppressed verdict.
    pool.setAccountEnabled('acc_primary', false)
    pool.recordFailure(acc.id, 'google', 'quota exceeded')

    const status = pool.getFamilyStatus('google')
    assert.equal(status.suppressed, true)
    assert.ok(typeof status.resetAtMs === 'number' && status.resetAtMs > Date.now())
    assert.ok(status.resetInMs !== null && status.resetInMs > 0)
    assert.ok(
      Math.abs(status.resetAtMs! - Date.now() - status.resetInMs!) < 500,
      'resetInMs is the relative view of the same absolute deadline',
    )
    assert.match(formatResetSentence(status), /^ Resets in /)
  } finally {
    cleanup()
  }
})
