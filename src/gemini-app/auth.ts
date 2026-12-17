// Authentication and credential resolution for Google Gemini App (Robin / AGSA).

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { GeminiAppConfig } from './types.ts'

/**
 * Resolve the gemini-app state directory at CALL time (not module load), so tests and
 * embedders that redirect the DSH home via `DSH_HOME` / `DSH_STATE_DIR` get an isolated
 * directory instead of the operator's real `~/.dsh/gemini-app`. Precedence mirrors
 * pool.ts resolveDefaultPoolPath: `DSH_HOME` -> `DSH_STATE_DIR` -> `~/.dsh` (historical
 * default). Module-load constants would freeze the real home at import time and make
 * sandboxed tests touch (or delete) the operator's live token file.
 */
export function geminiAppDir(): string {
  const home = process.env.DSH_HOME ?? process.env.DSH_STATE_DIR ?? join(homedir(), '.dsh')
  return join(home, 'gemini-app')
}

/** Token file path, resolved at call time via {@link geminiAppDir}. */
export function geminiAppTokenFile(): string {
  return join(geminiAppDir(), 'token')
}

/**
 * Resolves the OAuth2 bearer token for Gemini App in priority order:
 * 1. Explicitly supplied in config.token
 * 2. Environment variables: DSH_GEMINI_APP_TOKEN or GEMINI_APP_TOKEN
 * 3. Stored token file: <dshHome>/gemini-app/token (see {@link geminiAppTokenFile})
 */
export async function resolveGeminiAppToken(config?: GeminiAppConfig): Promise<string | null> {
  if (config?.token && config.token.trim()) {
    return config.token.trim()
  }

  const envToken = process.env.DSH_GEMINI_APP_TOKEN?.trim() || process.env.GEMINI_APP_TOKEN?.trim()
  if (envToken) {
    return envToken
  }

  const tokenFile = geminiAppTokenFile()
  if (existsSync(tokenFile)) {
    try {
      const content = readFileSync(tokenFile, 'utf-8').trim()
      if (content) return content
    } catch (err) {
      // File unreadable or permission issue
      return null
    }
  }

  return null
}

/**
 * Persists an OAuth2 token to <dshHome>/gemini-app/token (see {@link geminiAppTokenFile}).
 */
export function saveGeminiAppToken(token: string): void {
  mkdirSync(geminiAppDir(), { recursive: true })
  writeFileSync(geminiAppTokenFile(), token.trim(), { encoding: 'utf-8', mode: 0o600 })
}

/**
 * Returns human-actionable re-authentication guidance.
 */
export function formatGeminiAppAuthGuidance(): string {
  return (
    'Gemini App authentication token is missing or expired. ' +
    'Please configure a valid Google OAuth bearer token with the assistant scope via:\n' +
    '  - Setting environment variable DSH_GEMINI_APP_TOKEN="ya29..."\n' +
    '  - Or saving the token to ~/.dsh/gemini-app/token\n' +
    '  - Or running /ccl gemini-token <token> in DSH chat'
  )
}