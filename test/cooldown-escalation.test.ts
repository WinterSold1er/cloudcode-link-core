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

// ---------------------------------------------------------------------------
// Incident 2026-12-01: an upstream 429 that carries NO reset hint — no
// `retry-after` header and no `retryDelay` / `quotaResetDelay` in the body — used to open the
// 15-minute default window on the exact wire model, for every effort tier of every account.
// A short upstream burst therefore became a 15-minute outage even though every account still
// reported `remainingFraction` ≈ 1 and all cooldowns were naturally expired 20 minutes later.
// A 429 classified as `failureKind: 'rate_limit'` now opens a short probe window and keeps the
// fixed-window escalation; an upstream hint still wins, but is clamped into [5s, maxCooldownMs].
// ---------------------------------------------------------------------------

/** The exact 429 body from the incident: RESOURCE_EXHAUSTED, no retryDelay/quotaResetDelay. */
const UNHINTED_429_BODY =
  '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}'

const PROBE_MS = 60_000
const HINT_FLOOR_MS = 5_000
const MAX_COOLDOWN_MS = 60 * MIN

function recordUnhinted429(
  pool: AccountPoolManager,
  accountId: string,
  modelId: string,
  retryAfterMs?: number,
) {
  pool.recordFailure(accountId, 'google', UNHINTED_429_BODY, retryAfterMs, {
    modelId,
    failureKind: 'rate_limit',
  })
  const acc = pool.getAccount(accountId)
  assert.ok(acc, `account ${accountId} missing`)
  const cd = acc.modelCooldowns?.[modelId]
  assert.ok(cd, `429 wrote no model cooldown for ${modelId}`)
  return cd
}

test('R6: an unhinted 429 opens a 60s probe window and still escalates', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-probe')
    const modelId = 'gemini-4-hydrogen-high'

    const first = recordUnhinted429(pool, acc.id, modelId)
    assert.equal(first.consecutiveFailures, 1)
    const anchor = first.escalationAnchor
    assert.equal(typeof anchor, 'number', 'window anchor recorded')
    assert.equal(first.cooldownUntil - anchor!, PROBE_MS, 'first unhinted 429 window is 60s, not 15min')
    assert.ok(first.cooldownUntil < Date.now() + 15 * MIN, 'probe window stays far below the 15min default')

    const second = recordUnhinted429(pool, acc.id, modelId)
    assert.equal(second.consecutiveFailures, 2)
    assert.equal(second.escalationAnchor, anchor, 'anchor stays fixed while escalating')
    assert.equal(second.cooldownUntil - anchor!, 2 * PROBE_MS, 'second failure doubles the probe window')

    const third = recordUnhinted429(pool, acc.id, modelId)
    assert.equal(third.cooldownUntil - anchor!, 3 * PROBE_MS)
  } finally {
    cleanup()
  }
})

test('R6: four unhinted 429s stay near probe x4 instead of locking the model for 15min', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-four')
    const modelId = 'gemini-4-hydrogen-medium'

    let cd = recordUnhinted429(pool, acc.id, modelId)
    for (let i = 2; i <= 4; i++) cd = recordUnhinted429(pool, acc.id, modelId)

    assert.equal(cd.consecutiveFailures, 4)
    const windowMs = cd.cooldownUntil - cd.escalationAnchor!
    assert.equal(windowMs, 4 * PROBE_MS, 'four failures escalate to 240s, never 15min')
    assert.ok(windowMs <= Math.max(90_000, 4 * PROBE_MS), 'bounded by max(90s, probe x4)')
    assert.ok(windowMs < 15 * MIN, 'far below the pre-fix 15min lock')
  } finally {
    cleanup()
  }
})

test('R6: an unhinted 429 burst across 5 accounts x 4 effort tiers never locks past ~4min', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const accounts = Array.from({ length: 5 }, (_, i) => pool.createAccountSlot(`R6-burst-${i}`))
    const tiers = [
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-sonar',
    ]

    const before = Date.now()
    for (const acc of accounts) {
      for (const modelId of tiers) recordUnhinted429(pool, acc.id, modelId)
    }

    // The incident shape: every account × every effort tier got one unhinted 429. The longest
    // cooldown must stay near the probe window, nowhere near the old 15-minute lock.
    let longest = 0
    for (const acc of accounts) {
      for (const modelId of tiers) {
        const cd = pool.getAccount(acc.id)!.modelCooldowns![modelId]!
        const remaining = cd.cooldownUntil - before
        assert.ok(remaining > 0, `${acc.id}/${modelId} must cool down`)
        assert.ok(
          remaining <= Math.max(90_000, 4 * PROBE_MS) + 500,
          `${acc.id}/${modelId} locked for ${remaining}ms, expected <= ~4min`,
        )
        longest = Math.max(longest, remaining)
      }
    }
    assert.ok(longest < 15 * MIN, `longest burst cooldown ${longest}ms must stay far below 15min`)
  } finally {
    cleanup()
  }
})

test('R6: an upstream retryDelay hint (30s) still wins over the probe window', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-hint')
    const modelId = 'gemini-4-hydrogen-high'

    const before = Date.now()
    const cd = recordUnhinted429(pool, acc.id, modelId, 30_000)
    const windowMs = cd.cooldownUntil - before
    assert.ok(windowMs >= 30_000, `hint must not be shortened, got ${windowMs}ms`)
    assert.ok(windowMs <= 30_000 + 500, `hint must be honoured as-is, got ${windowMs}ms`)
    assert.notEqual(windowMs, PROBE_MS, 'hint path does not fall back to the probe window')
  } finally {
    cleanup()
  }
})

test('R6: an oversized upstream hint (7200s) is clamped to maxCooldownMs', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-clamp')
    const modelId = 'gemini-4-hydrogen-low'

    const before = Date.now()
    const cd = recordUnhinted429(pool, acc.id, modelId, 7_200_000)
    const windowMs = cd.cooldownUntil - before
    assert.ok(windowMs <= MAX_COOLDOWN_MS + 500, `oversized hint clamped to 60min, got ${windowMs}ms`)
    assert.ok(windowMs >= MAX_COOLDOWN_MS - 500, `clamp keeps the 60min ceiling, got ${windowMs}ms`)
    assert.ok(windowMs < 7_200_000, 'the raw two-hour hint is not honoured')
  } finally {
    cleanup()
  }
})

test('R6: a sub-second upstream hint is floored to 5s to avoid a retry storm', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-floor')
    const modelId = 'gemini-4-hydrogen-sonar'

    const before = Date.now()
    const cd = recordUnhinted429(pool, acc.id, modelId, 1_000)
    const windowMs = cd.cooldownUntil - before
    assert.ok(windowMs >= HINT_FLOOR_MS, `hint floored to 5s, got ${windowMs}ms`)
    assert.ok(windowMs <= HINT_FLOOR_MS + 500, `floor is the 5s minimum, got ${windowMs}ms`)
  } finally {
    cleanup()
  }
})

test('R6: a non-rate-limit model failure keeps the 15min default cooldown', () => {
  const { dir, cleanup } = tempDir()
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('R6-generic')
    const modelId = 'gemini-4-hydrogen-high'

    const before = Date.now()
    pool.recordFailure(acc.id, 'google', 'upstream stream closed unexpectedly', undefined, { modelId })
    const cd = pool.getAccount(acc.id)!.modelCooldowns![modelId]!
    const windowMs = cd.cooldownUntil - before
    assert.ok(windowMs >= 15 * MIN - 500, `generic failures keep the 15min default, got ${windowMs}ms`)
    assert.ok(windowMs <= 15 * MIN + 500, `first generic failure is one default window, got ${windowMs}ms`)
  } finally {
    cleanup()
  }
})
