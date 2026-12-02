/**
 * Run a table rebuild (create _new -> copy -> DROP -> RENAME) with foreign key
 * enforcement switched off.
 *
 * With `foreign_keys = ON`, SQLite runs an implicit `DELETE FROM` before
 * `DROP TABLE`, so every `ON DELETE CASCADE` / `SET NULL` on a child table
 * fires. A rebuild of `objectives` would empty `objective_reviews` and every
 * other table that cascades from it. https://www.sqlite.org/foreignkeys.html
 * (section 5) and https://www.sqlite.org/lang_altertable.html (the 12 steps).
 *
 * The pragma is a no-op inside a transaction, so it has to be set before the
 * rebuild opens its own BEGIN. That is why this throws if a transaction is
 * already open instead of quietly running the rebuild with cascades live.
 *
 * Same approach as schema/flow.ts and schema/models.ts, pulled out so every
 * rebuild uses it.
 */
import type Database from 'better-sqlite3'

export function withForeignKeysOff<T>(db: Database.Database, rebuild: () => T): T {
  const wasOn = Number(db.pragma('foreign_keys', { simple: true })) === 1
  if (!wasOn) return rebuild()
  if (db.inTransaction) {
    throw new Error('withForeignKeysOff: cannot turn foreign keys off inside an open transaction')
  }
  db.pragma('foreign_keys = OFF')
  try {
    const result = rebuild()
    const violations = db.pragma('foreign_key_check') as unknown[]
    if (violations.length > 0) {
      console.warn(`[db] foreign_key_check found ${violations.length} row(s) after a table rebuild`, violations.slice(0, 5))
    }
    return result
  } finally {
    db.pragma('foreign_keys = ON')
  }
}
