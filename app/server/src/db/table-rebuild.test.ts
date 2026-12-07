/**
 * The shared safe table rebuild (obj 902488, audit F24). In-memory databases
 * only; the boot-level proof is boot-idempotency.test.ts.
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import {
  checkInLiterals,
  parseCreateTable,
  rebuildTable,
  rebuildTableWithOverrides,
  runOnce,
  hasMigration,
  stripColumnChecks,
  storedSql,
} from './table-rebuild.js'

function fkList(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { from: string; table: string; to: string; on_delete: string }[])
    .map(f => `${f.from}->${f.table}(${f.to}) ${f.on_delete}`)
    .sort()
}

/** parent `p` (old CHECK) with children that CASCADE / SET NULL into it, a
 *  self-reference, an index, a trigger on p, and a trigger on ANOTHER table
 *  that names p (the shape that used to abort `ALTER TABLE … RENAME`). */
function seeded(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE p (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      -- a comment, with a comma, inside the column list
      title TEXT NOT NULL DEFAULT 'it''s, (here)',
      status TEXT NOT NULL DEFAULT 'a' CHECK(status IN ('a', 'b')),
      kind TEXT NOT NULL CHECK (length(kind) > 0),
      owner INTEGER REFERENCES users(id) ON DELETE SET NULL,
      parent_id INTEGER REFERENCES p(id) ON DELETE SET NULL,
      UNIQUE (title, kind)
    );
    CREATE INDEX idx_p_status ON p(status);
    CREATE TABLE c (id INTEGER PRIMARY KEY AUTOINCREMENT, p_id INTEGER NOT NULL REFERENCES p(id) ON DELETE CASCADE);
    CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT);
    CREATE TRIGGER trg_p_ins AFTER INSERT ON p BEGIN INSERT INTO log (msg) VALUES ('p ' || NEW.id); END;
    CREATE TRIGGER trg_log_names_p AFTER INSERT ON log WHEN NEW.msg = 'x' BEGIN UPDATE p SET status = 'a' WHERE 0; END;
    INSERT INTO users (name) VALUES ('u');
    INSERT INTO p (title, status, kind, owner) VALUES ('one', 'a', 'k', 1), ('two', 'b', 'k', 1), ('three', 'a', 'k', NULL);
    UPDATE p SET parent_id = 1 WHERE id = 2;
    INSERT INTO p (title, kind) VALUES ('gone', 'k');
    DELETE FROM p WHERE id = 4;
    INSERT INTO c (p_id) VALUES (1), (2), (3);
  `)
  return db
}

describe('parseCreateTable / stripColumnChecks / checkInLiterals', () => {
  it('splits columns and table constraints, ignoring commas in quotes, parens and comments', () => {
    const db = seeded()
    const parsed = parseCreateTable(storedSql(db, 'p')!)
    expect(parsed.columns.map(c => c.name)).toEqual(['id', 'title', 'status', 'kind', 'owner', 'parent_id'])
    expect(parsed.columns[1].def).toBe("title TEXT NOT NULL DEFAULT 'it''s, (here)'")
    expect(parsed.constraints).toEqual(['UNIQUE (title, kind)'])
    expect(parsed.suffix).toBe('')
  })

  it('reads quoted names and a WITHOUT ROWID suffix', () => {
    const p = parseCreateTable('CREATE TABLE "t" ("a b" TEXT, [c] INT, PRIMARY KEY ("a b")) WITHOUT ROWID')
    expect(p.columns.map(c => c.name)).toEqual(['a b', 'c'])
    expect(p.constraints).toEqual(['PRIMARY KEY ("a b")'])
    expect(p.suffix).toBe('WITHOUT ROWID')
  })

  it('strips only CHECK clauses from a column definition', () => {
    expect(stripColumnChecks("agent_context TEXT NOT NULL DEFAULT 'general' CHECK(agent_context IN ('cto', 'general'))"))
      .toBe("agent_context TEXT NOT NULL DEFAULT 'general'")
    expect(stripColumnChecks('x INT CONSTRAINT ck CHECK (x > (1)) REFERENCES users(id)')).toBe('x INT REFERENCES users(id)')
  })

  it('reads CHECK(... IN (...)) literals, or null when there is none', () => {
    const sql = "CREATE TABLE t (status TEXT CHECK(status IN ('a','human_review')), ai_review_status TEXT CHECK (ai_review_status IN ('z')))"
    expect(checkInLiterals(sql, 'status')).toEqual(['a', 'human_review'])
    expect(checkInLiterals(sql, 'ai_review_status')).toEqual(['z'])
    expect(checkInLiterals(sql, 'other')).toBeNull()
  })
})

describe('rebuildTableWithOverrides', () => {
  it('changes only the overridden CHECK and keeps every FK, CHECK, default, index, trigger and row', () => {
    const db = seeded()
    const before = db.prepare('SELECT * FROM p ORDER BY id').all()
    const fkBefore = fkList(db, 'p')
    expect(rebuildTableWithOverrides(db, 'p', {
      overrides: { status: "status TEXT NOT NULL DEFAULT 'a' CHECK(status IN ('a', 'b', 'c'))" },
    })).toBe(true)

    expect(db.prepare('SELECT * FROM p ORDER BY id').all()).toEqual(before)
    expect(fkList(db, 'p')).toEqual(fkBefore)
    expect(fkBefore).toEqual(['owner->users(id) SET NULL', 'parent_id->p(id) SET NULL'])
    // The DROP did not cascade: all three child rows survive, FK intact.
    expect((db.prepare('SELECT COUNT(*) AS n FROM c').get() as { n: number }).n).toBe(3)
    expect(fkList(db, 'c')).toEqual(['p_id->p(id) CASCADE'])
    // Old CHECK widened, the other column's CHECK kept, UNIQUE kept.
    db.prepare("INSERT INTO p (title, status, kind) VALUES ('new', 'c', 'k')").run()
    expect(() => db.prepare("INSERT INTO p (title, kind) VALUES ('bad', '')").run()).toThrow(/CHECK constraint failed/)
    expect(() => db.prepare("INSERT INTO p (title, kind) VALUES ('one', 'k')").run()).toThrow(/UNIQUE constraint failed/)
    // Index and trigger restored; the trigger on another table still works.
    expect(storedSql(db, 'idx_p_status', 'index')).toBeTruthy()
    expect(db.prepare("SELECT msg FROM log ORDER BY id DESC LIMIT 1").get()).toEqual({ msg: 'p 5' })
    db.prepare("INSERT INTO log (msg) VALUES ('x')").run()
    // The id counter never went back: the deleted id 4 was not re-issued.
    expect((db.prepare("SELECT id FROM p WHERE title = 'new'").get() as { id: number }).id).toBe(5)
    // Pragmas restored.
    expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1)
    expect(Number(db.pragma('legacy_alter_table', { simple: true }))).toBe(0)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('stripChecks drops a column CHECK and a table-level CHECK on that column only', () => {
    const db = new Database(':memory:')
    db.exec("CREATE TABLE t (a TEXT CHECK(a IN ('x')), b INT CHECK(b > 0), CHECK (a <> 'zz'), CHECK (b < 100))")
    rebuildTableWithOverrides(db, 't', { stripChecks: ['a'] })
    db.prepare("INSERT INTO t (a, b) VALUES ('zz', 1)").run()
    expect(() => db.prepare("INSERT INTO t (a, b) VALUES ('y', 0)").run()).toThrow(/CHECK/)
    expect(() => db.prepare("INSERT INTO t (a, b) VALUES ('y', 100)").run()).toThrow(/CHECK/)
  })

  it('rolls back completely when a row violates the new CHECK', () => {
    const db = seeded()
    const sql = storedSql(db, 'p')
    expect(() => rebuildTableWithOverrides(db, 'p', {
      overrides: { status: "status TEXT NOT NULL CHECK(status IN ('a'))" },
    })).toThrow(/CHECK constraint failed/)
    expect(storedSql(db, 'p')).toBe(sql)
    expect(storedSql(db, 'p__rebuild')).toBeNull()
    expect((db.prepare('SELECT COUNT(*) AS n FROM c').get() as { n: number }).n).toBe(3)
    expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1)
    expect(Number(db.pragma('legacy_alter_table', { simple: true }))).toBe(0)
  })

  it('refuses (returns false, nothing changed) inside a transaction with foreign keys on', () => {
    const db = seeded()
    const sql = storedSql(db, 'p')
    let result: boolean | undefined
    db.transaction(() => {
      result = rebuildTableWithOverrides(db, 'p', { overrides: { status: "status TEXT CHECK(status IN ('a','b','c'))" } })
    })()
    expect(result).toBe(false)
    expect(storedSql(db, 'p')).toBe(sql)
  })

  it('throws on an unknown column', () => {
    const db = seeded()
    expect(() => rebuildTableWithOverrides(db, 'p', { overrides: { nope: 'nope TEXT' } })).toThrow(/no column nope/)
  })
})

describe('rebuildTable', () => {
  it('fails closed and rolls back when the rebuild would orphan child rows', () => {
    const db = seeded()
    const sql = storedSql(db, 'p')
    expect(() => rebuildTable(db, {
      table: 'p',
      createSql: tmp => storedSql(db, 'p')!.replace(/^CREATE TABLE\s+"?p"?/i, `CREATE TABLE "${tmp}"`),
      intoColumns: ['id', 'title', 'status', 'kind', 'owner', 'parent_id'],
      selectExprs: ['id + 100', 'title', 'status', 'kind', 'owner', 'parent_id'],
    })).toThrow(/foreign-key violations/)
    expect(storedSql(db, 'p')).toBe(sql)
    expect(db.prepare('SELECT id FROM p ORDER BY id').all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  })

  it('tolerates foreign-key violations that were already there', () => {
    const db = seeded()
    db.pragma('foreign_keys = OFF')
    db.prepare('INSERT INTO c (p_id) VALUES (999)').run() // dangling before the rebuild
    db.pragma('foreign_keys = ON')
    expect(rebuildTableWithOverrides(db, 'p', { overrides: { status: "status TEXT CHECK(status IN ('a','b','c'))" } })).toBe(true)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(1)
  })
})

describe('runOnce / schema_migrations', () => {
  it('runs a one-time step exactly once and records it', () => {
    const db = new Database(':memory:')
    let n = 0
    expect(runOnce(db, 'step_v1', () => { n++ })).toBe(true)
    expect(runOnce(db, 'step_v1', () => { n++ })).toBe(false)
    expect(n).toBe(1)
    expect(hasMigration(db, 'step_v1')).toBe(true)
  })

  it('leaves no marker when the step throws, so the next boot retries', () => {
    const db = new Database(':memory:')
    expect(() => runOnce(db, 'bad_v1', () => { throw new Error('boom') })).toThrow('boom')
    expect(hasMigration(db, 'bad_v1')).toBe(false)
  })
})
