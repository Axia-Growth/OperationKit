/**
 * The ONE reader for the `settings` table (obj 902481, audit F17).
 *
 * Before this file the server held 24 private copies of the same
 * `SELECT value FROM settings WHERE key = ?` helper, half returning `null` and
 * half `undefined`, some trimming and some not. Every reader now comes from
 * here; `settings.guard.test.ts` fails on a new local readSetting* copy.
 *
 * Contract (all helpers):
 * - Never throw. A missing row, a missing `settings` table, an uninitialised
 *   app DB or no DB at all (`null` / `undefined`) all read as unset.
 * - Unset is always `null`, never `undefined`.
 *
 * Which DB: pass the handle you already hold, or pass `getDb` itself (the
 * function, not its result) to read the app DB lazily, inside the try. This
 * file deliberately does NOT import `db/index.ts`: most callers are pure
 * modules that take a handle, and importing it here would drag the whole
 * schema graph into each of them (and a module-level default would silently
 * miss a test's `vi.mock('../db/index.js')`).
 */
import type Database from 'better-sqlite3'

/** Anything with `prepare` — a better-sqlite3 handle or a test double. */
export type SettingsDb = Pick<Database.Database, 'prepare'>

/** A handle, or a getter such as `getDb` that is only called when the setting is read. */
export type SettingsDbSource = SettingsDb | (() => SettingsDb)

/** The stored value exactly as written (no trim), or `null` when unset. */
export function readSetting(db: SettingsDbSource | null | undefined, key: string): string | null {
  if (!db) return null
  try {
    const handle = typeof db === 'function' ? db() : db
    const row = handle.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string | null } | undefined
    const v = row?.value
    return v === undefined || v === null ? null : String(v)
  } catch {
    return null
  }
}

/** The stored value trimmed; a missing, empty or whitespace-only value is `null`. */
export function readSettingTrimmed(db: SettingsDbSource | null | undefined, key: string): string | null {
  const v = readSetting(db, key)?.trim()
  return v ? v : null
}

/**
 * An on/off switch stored as `'1'` / `'0'` (the convention every kill switch
 * uses). Exactly `'1'` is on, exactly `'0'` is off, anything else — no row,
 * empty, junk — is `fallback`. Not trimmed: `' 1'` is junk, as it always was.
 */
export function readFlag(db: SettingsDbSource | null | undefined, key: string, fallback = false): boolean {
  const v = readSetting(db, key)
  if (v === '1') return true
  if (v === '0') return false
  return fallback
}

/**
 * A whole number. Unset, empty or non-numeric is `fallback`; a fractional
 * value is truncated toward zero. Range rules (minimum, cap) stay with the
 * caller, which knows what is valid for its key.
 */
export function readInt(db: SettingsDbSource | null | undefined, key: string, fallback: number): number {
  const v = readSettingTrimmed(db, key)
  if (v === null) return fallback
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}
