/**
 * A second boot of the schema pass is idle (obj 902488, audit F24).
 *
 * initDb() runs on every server start. Before this card it ran probe
 * INSERT+DELETE statements against `objectives` / `session_events` / `models`
 * (advancing `sqlite_sequence` on every boot), dropped and re-created
 * `idx_obj_active_updated`, and re-ran one-time full-table backfills. This suite
 * boots the same database twice and proves the second boot:
 *   - issues no `DROP INDEX`, no table rename and no probe INSERT,
 *   - leaves `PRAGMA schema_version` (bumped by ANY DDL) and `sqlite_sequence`
 *     unchanged,
 * on a fresh database AND on the checked-in production schema snapshot. It
 * also checks the five indexes audit F24 asked for, and that a legacy-shaped
 * `objectives` (old status CHECK) is rebuilt with its foreign keys kept and
 * without cascading into the rows that point at it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '__fixtures__', 'prod-schema-snapshot.sql')
const tmpFiles: string[] = []

function tmpDbPath(tag: string): string {
  const p = path.join(os.tmpdir(), `cc-boot-idem-${tag}-${process.pid}-${Date.now()}.db`)
  tmpFiles.push(p)
  return p
}

afterEach(() => {
  vi.restoreAllMocks()
})

process.on('exit', () => {
  for (const f of tmpFiles) for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + s) } catch { /* gone */ } }
})

const NEW_INDEXES = [
  ['idx_objectives_owner_bot', 'objectives', 'owner_bot'],
  ['idx_objectives_agent_context', 'objectives', 'agent_context'],
  ['idx_bot_card_wakes_created', 'bot_card_wakes', 'created_at'],
  ['idx_loop_bots_bot', 'loop_bots', 'bot_slug'],
  ['idx_loop_events_objective', 'loop_events', 'objective_id'],
] as const

type Snapshot = { schemaVersion: number; seq: { name: string; seq: number }[]; schema: { type: string; name: string; sql: string | null }[] }

function snapshot(db: Database.Database): Snapshot {
  return {
    schemaVersion: Number(db.pragma('schema_version', { simple: true })),
    // seq 0 rows are left out: SQLite adds one the first time a statement that
    // MAY insert into an AUTOINCREMENT table runs (e.g. a trigger program),
    // even when it inserts nothing. No id is issued, so it is not drift.
    seq: db.prepare('SELECT name, seq FROM sqlite_sequence WHERE seq > 0 ORDER BY name').all() as Snapshot['seq'],
    schema: db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Snapshot['schema'],
  }
}

/** Boot initDb() on `dbPath`, recording every SQL text it sends to SQLite. */
async function boot(dbPath: string): Promise<{ db: Database.Database; sql: string[] }> {
  process.env.DB_PATH = dbPath
  vi.resetModules()
  const sql: string[] = []
  const origExec = Database.prototype.exec
  const origPrepare = Database.prototype.prepare
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, s: string) {
    sql.push(s)
    return origExec.call(this, s)
  })
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, s: string) {
    sql.push(s)
    return origPrepare.call(this, s) as ReturnType<typeof origPrepare>
  } as typeof origPrepare)
  const { initDb } = await import('./index.js')
  const db = initDb()
  vi.restoreAllMocks()
  return { db, sql }
}

// Statement-level churn the card names. Any OTHER real DDL (a DROP TABLE or
// DROP TRIGGER that actually removes something, a CREATE that actually creates)
// bumps `schema_version`, which is compared below. Not counted: no-op
// `DROP … IF EXISTS` of an object that is not there (e.g. mentor_messages) and
// the TEMP scratch table of backfillAllDepths (temp schema, not the database).
// A probe INSERT into an AUTOINCREMENT table is also caught by the unchanged
// `sqlite_sequence` check (that bump was the harm), not only by its name.
const CHURN = [
  /\bDROP\s+INDEX\b/i,
  /__\w*probe\w*__/i,
  /\bRENAME\s+TO\b/i,
]

function churnStatements(sql: string[]): string[] {
  return sql.filter(s => CHURN.some(re => re.test(s)))
}

async function expectIdleSecondBoot(dbPath: string): Promise<{ db: Database.Database; first: string[] }> {
  const first = await boot(dbPath)
  const before = snapshot(first.db)
  first.db.close()

  const second = await boot(dbPath)
  expect(churnStatements(second.sql)).toEqual([])
  const after = snapshot(second.db)
  expect(after.seq).toEqual(before.seq)
  expect(after.schema).toEqual(before.schema)
  expect(after.schemaVersion).toBe(before.schemaVersion)
  return { db: second.db, first: first.sql }
}

function fkTargets(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { from: string; table: string; on_delete: string }[])
    .map(f => `${f.from}->${f.table} ${f.on_delete}`)
    .sort()
}

describe('initDb second boot is idle (obj 902488, audit F24)', () => {
  it('fresh database: no DROP INDEX / probe INSERT / rename, schema_version and sqlite_sequence unchanged', async () => {
    const { db } = await expectIdleSecondBoot(tmpDbPath('fresh'))
    for (const [name, table, column] of NEW_INDEXES) {
      const cols = (db.prepare(`PRAGMA index_info(${name})`).all() as { name: string }[]).map(c => c.name)
      expect({ name, table, cols }).toEqual({ name, table, cols: [column] })
      const row = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as { tbl_name: string }
      expect(row.tbl_name).toBe(table)
    }
    // One-time backfills are recorded, so they never run again.
    const markers = (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map(r => r.name)
    expect(markers).toEqual(expect.arrayContaining(['objectives_origin_backfill_v1', 'objectives_strategy_id_backfill_v1']))
    // A fresh objectives table keeps its column foreign keys (the old
    // PRAGMA-based status rebuild stripped assigned_user_id's).
    expect(fkTargets(db, 'objectives')).toEqual(expect.arrayContaining([
      'assigned_user_id->users SET NULL',
      'parent_id->objectives SET NULL',
      'created_by->users SET NULL',
    ]))
    db.close()
  })

  it('production schema snapshot: second boot is idle too', async () => {
    const dbPath = tmpDbPath('prod')
    const seed = new Database(dbPath)
    seed.exec(fs.readFileSync(SNAPSHOT, 'utf8'))
    seed.close()
    const { db } = await expectIdleSecondBoot(dbPath)
    for (const [name] of NEW_INDEXES) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)).toBeTruthy()
    }
    db.close()
  })

  it('a legacy objectives table (old status CHECK) is rebuilt once, foreign keys kept, child rows not cascaded', async () => {
    const dbPath = tmpDbPath('legacy')
    const seed = new Database(dbPath)
    seed.pragma('foreign_keys = ON')
    seed.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('admin', 'member')), email TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE TABLE objectives (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queue' CHECK(status IN ('queue', 'working', 'human_review', 'review', 'done')),
        agent_context TEXT NOT NULL DEFAULT 'general',
        assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        session_id TEXT,
        transcript_path TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        parent_id INTEGER REFERENCES objectives(id) ON DELETE SET NULL
      );
      CREATE TABLE objective_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        objective_id INTEGER NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
        iteration INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('browser','api','doc','noop')),
        verdict TEXT NOT NULL CHECK(verdict IN ('pass','fail','blocked')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO users (username, password_hash, role) VALUES ('u', 'x', 'admin');
      INSERT INTO objectives (title, status, assigned_user_id) VALUES ('a', 'human_review', 1), ('b', 'done', 1), ('c', 'queue', NULL);
      UPDATE objectives SET parent_id = 1 WHERE id = 2;
      -- a deleted top id: the counter must not fall back and re-issue 4
      INSERT INTO objectives (title) VALUES ('deleted');
      DELETE FROM objectives WHERE id = 4;
      INSERT INTO objective_reviews (objective_id, iteration, mode, verdict) VALUES (1, 1, 'browser', 'pass'), (2, 1, 'api', 'fail');
    `)
    seed.close()

    const { db, first } = await expectIdleSecondBoot(dbPath)
    // The first boot did rebuild (and never probed).
    expect(first.some(s => /RENAME TO "objectives"/.test(s))).toBe(true)
    expect(first.some(s => /__\w*probe\w*__/.test(s))).toBe(false)
    const objSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'objectives'").get() as { sql: string }).sql
    expect(objSql).toMatch(/'cancelled'/)
    expect(objSql).not.toMatch(/'human_review'/)
    // Rows, legacy status rewrite, and foreign keys all survived.
    expect(db.prepare('SELECT id, title, status, parent_id FROM objectives ORDER BY id').all()).toEqual([
      { id: 1, title: 'a', status: 'review', parent_id: null },
      { id: 2, title: 'b', status: 'done', parent_id: 1 },
      { id: 3, title: 'c', status: 'queue', parent_id: null },
    ])
    expect(fkTargets(db, 'objectives')).toEqual(expect.arrayContaining(['assigned_user_id->users SET NULL', 'parent_id->objectives SET NULL']))
    // The DROP did not cascade into objective_reviews (foreign keys were off).
    expect((db.prepare('SELECT COUNT(*) AS n FROM objective_reviews').get() as { n: number }).n).toBe(2)
    expect(fkTargets(db, 'objective_reviews')).toEqual(['objective_id->objectives CASCADE'])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1)
    expect(Number(db.pragma('legacy_alter_table', { simple: true }))).toBe(0)
    // The id counter did not go backwards.
    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'objectives'").get() as { seq: number }
    expect(seq.seq).toBeGreaterThanOrEqual(4)
    // The foreign keys are live: deleting the parent nulls the child's parent_id.
    db.prepare('DELETE FROM objective_reviews WHERE objective_id = 1').run()
    db.prepare('DELETE FROM objectives WHERE id = 1').run()
    expect((db.prepare('SELECT parent_id FROM objectives WHERE id = 2').get() as { parent_id: number | null }).parent_id).toBeNull()
    db.close()
  })
})
