/**
 * rebuildObjectivesTable must not touch rows in tables that reference
 * objectives. With foreign_keys = ON, DROP TABLE objectives does an implicit
 * DELETE first, and ON DELETE CASCADE / SET NULL on the child tables fire.
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { rebuildObjectivesTable } from './objectives-rebuild.js'
import { withForeignKeysOff } from './foreign-keys-off.js'

function dbWithChildren(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE objectives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queue' CHECK(status IN ('queue','done')),
      parent_id INTEGER REFERENCES objectives(id) ON DELETE SET NULL
    );
    CREATE TABLE objective_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id INTEGER NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
      verdict TEXT NOT NULL
    );
    INSERT INTO objectives (id, title, status) VALUES (1, 'parent', 'queue');
    INSERT INTO objectives (id, title, status, parent_id) VALUES (2, 'child', 'done', 1);
    INSERT INTO objective_reviews (objective_id, verdict) VALUES (1, 'pass'), (2, 'fail');
  `)
  return db
}

describe('rebuildObjectivesTable', () => {
  it('keeps rows in tables that cascade from objectives', () => {
    const db = dbWithChildren()

    rebuildObjectivesTable(db, {
      status: "status TEXT NOT NULL DEFAULT 'queue' CHECK(status IN ('queue','done','cancelled'))",
    })

    expect(db.prepare('SELECT COUNT(*) AS n FROM objective_reviews').get()).toEqual({ n: 2 })
    expect(db.prepare('SELECT parent_id FROM objectives WHERE id = 2').get()).toEqual({ parent_id: 1 })
    // the new CHECK is in place
    db.prepare("UPDATE objectives SET status = 'cancelled' WHERE id = 1").run()
  })

  it('turns foreign keys back on afterwards', () => {
    const db = dbWithChildren()
    rebuildObjectivesTable(db, {})
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(() => db.prepare('INSERT INTO objective_reviews (objective_id, verdict) VALUES (999, ?)').run('pass')).toThrow()
  })
})

describe('withForeignKeysOff', () => {
  it('refuses to run inside an open transaction, where the pragma would be ignored', () => {
    const db = dbWithChildren()
    db.exec('BEGIN')
    expect(() => withForeignKeysOff(db, () => undefined)).toThrow(/open transaction/)
    db.exec('ROLLBACK')
  })

  it('leaves foreign keys off if they were off to begin with', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = OFF')
    withForeignKeysOff(db, () => undefined)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(0)
  })
})
