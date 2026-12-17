// Regression tests: pool readiness must reflect real credential usability, not just the
// persisted `ready` status. Mock accounts (expired/placeholder accessToken without masterToken)
// must not inflate summary.ready, must be skipped by selectAccount, and refreshable accounts
// (expired token + masterToken) must stay counted as usable.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GeminiAppPoolManager } from '../src/gemini-app/pool.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function withPool<T>(fn: (pool: GeminiAppPoolManager, poolPath: string) => Promise<T> | T): Promise<T> {
  const dir = makeTempDir('gemini-app-pool-fix-')
  try {
    const poolPath = join(dir, 'pool.json')
    return await fn(new GeminiAppPoolManager(poolPath), poolPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('hasUsableCredential judges tokens by expiry and refresh capability', async () => {
  await withPool((pool) => {
    const now = 1_000_000
    const base = { status: 'ready' as const, errorCount: 0 }

    // Valid access token (no expiry recorded) → usable
    assert.equal(pool.hasUsableCredential({ ...base, accessToken: 'ya29.m.VALID' }, now), true)
    // Valid access token with future expiry → usable
    assert.equal(
      pool.hasUsableCredential({ ...base, accessToken: 'ya29.m.VALID', expiresAt: now + 3600_000 }, now),
      true,
    )
    // Expired access token WITHOUT masterToken (placeholder/mock) → unusable
    assert.equal(
      pool.hasUsableCredential({ ...base, accessToken: 'ya29.m.EXPIRED', expiresAt: now - 1 }, now),
      false,
    )
    // Expired access token WITH masterToken → silently refreshable, stays usable
    assert.equal(
      pool.hasUsableCredential(
        { ...base, accessToken: 'ya29.m.EXPIRED', masterToken: 'aas_et/M', expiresAt: now - 1 },
        now,
      ),
      true,
    )
    // Missing access token but masterToken present → refreshable
    assert.equal(
      pool.hasUsableCredential({ ...base, accessToken: '', masterToken: 'aas_et/M' }, now),
      true,
    )
    // Nothing at all → unusable
    assert.equal(pool.hasUsableCredential({ ...base, accessToken: '' }, now), false)
  })
})

test('getSummary counts only credential-usable ready accounts and explains exclusions', async () => {
  await withPool((pool, poolPath) => {
    const now = Date.now()
    pool.addAccount({
      email: 'healthy@example.com',
      accessToken: 'ya29.m.HEALTHY',
      expiresAt: now + 3600_000,
    })
    pool.addAccount({
      email: 'refreshable@example.com',
      accessToken: 'ya29.m.OLD',
      masterToken: 'aas_et/M2',
      expiresAt: now - 86_400_000, // expired yesterday, but masterToken can refresh
    })
    pool.addAccount({
      email: 'mock@example.com',
      accessToken: 'ya29.m.PLACEHOLDER',
      expiresAt: now - 14 * 86_400_000, // expired 2 weeks ago, no masterToken
    })

    const summary = pool.getSummary(now)
    assert.equal(summary.total, 3)
    // mock account must NOT count toward ready
    assert.equal(summary.ready, 2)

    const mock = summary.accounts.find((a) => a.email === 'mock@example.com')
    assert.ok(mock)
    assert.equal(mock.status, 'auth_required', 'unusable ready account must be reported as auth_required')
    assert.ok(mock.credentialIssue, 'summary must explain why the account is excluded')
    assert.equal(mock.hasMasterToken, false)

    const refreshable = summary.accounts.find((a) => a.email === 'refreshable@example.com')
    assert.ok(refreshable)
    assert.equal(refreshable.status, 'ready', 'expired token with masterToken stays ready')
    assert.equal(refreshable.credentialIssue, undefined)

    // Display-only: the stored account status must not be mutated by getSummary
    const raw = JSON.parse(readFileSync(poolPath, 'utf8')) as {
      accounts: Array<{ email: string; status: string }>
    }
    const storedMock = raw.accounts.find((a) => a.email === 'mock@example.com')
    assert.equal(storedMock?.status, 'ready', 'getSummary must not write pool state')
  })
})

test('selectAccount skips unusable-credential accounts even when they are LRU-first', async () => {
  await withPool((pool) => {
    const now = Date.now()
    // Added first → lastUsedAt 0 → would be picked first by plain LRU ordering
    pool.addAccount({
      email: 'dead@example.com',
      accessToken: 'ya29.m.PLACEHOLDER',
      expiresAt: now - 86_400_000,
    })
    pool.addAccount({
      email: 'alive@example.com',
      accessToken: 'ya29.m.ALIVE',
      expiresAt: now + 3600_000,
    })

    const chosen = pool.selectAccount(now)
    assert.equal(chosen?.email, 'alive@example.com')

    // If the only ready account is unusable, nothing is selectable
    pool.removeAccount('alive@example.com')
    assert.equal(pool.selectAccount(now), null)
  })
})

test('selectAccount honors excludeIds for request-scoped rotation', async () => {
  await withPool((pool) => {
    const now = Date.now()
    const a = pool.addAccount({
      email: 'a@example.com',
      accessToken: 'ya29.m.A',
      expiresAt: now + 3600_000,
    })
    const b = pool.addAccount({
      email: 'b@example.com',
      accessToken: 'ya29.m.B',
      expiresAt: now + 3600_000,
    })

    assert.equal(pool.selectAccount(now)?.id, a.id)
    // Excluding `a` (array form) hands back `b` instead of stalling
    assert.equal(pool.selectAccount(now, [a.id])?.id, b.id)
    // Excluding everything returns null rather than a re-selected account
    assert.equal(pool.selectAccount(now, new Set([a.id, b.id])), null)
  })
})