/**
 * obj 902219 (docs/design/LOOPS.md §7) — the one-time `decisions` rebuild:
 * `objective_id` becomes nullable, `loop_id` is added, the table-level CHECK
 * keeps every row attached to a card or a loop, and nothing is lost on the way:
 * rows and ids, the column CHECKs, the Q&A thread (`decision_messages`, FK ON
 * DELETE CASCADE), the indexes and the `decision_changes` triggers (obj 902190).
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { initDecisionSchema, decisionsNeedLoopRebuild, rebuildDecisionsForLoops } from './decisions.js'

/** The table exactly as it was before loops (obj 901059 + the obj 901151 columns + obj 902190 feed). */
function oldShapeDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE decisions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id     INTEGER NOT NULL,
      workspace        TEXT    NOT NULL DEFAULT '',
      agent_slug       TEXT,
      source           TEXT    NOT NULL CHECK (source IN ('worker', 'bot', 'job_disposition', 'owner')),
      state            TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'decided', 'withdrawn')),
      incomplete       INTEGER NOT NULL DEFAULT 0,
      flags            TEXT,
      context          TEXT    NOT NULL DEFAULT '',
      question         TEXT    NOT NULL DEFAULT '',
      options          TEXT    NOT NULL DEFAULT '[]',
      recommended      TEXT,
      recommended_why  TEXT,
      raw_note         TEXT,
      chosen           TEXT,
      decided_by       TEXT,
      decided_at       TEXT,
      decision_note    TEXT,
      outcome          TEXT,
      outcome_text     TEXT,
      withdrawn_reason TEXT,
      created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT    NOT NULL DEFAULT (datetime('now')),
      delivered_to TEXT, delivered_user_id INTEGER, delivered_at TEXT, delivered_consumed_at TEXT,
      delivered_consumed_by INTEGER, delivered_claimed_by INTEGER, delivered_claimed_at TEXT
    );
    CREATE INDEX idx_decisions_objective ON decisions(objective_id, state);
    CREATE INDEX idx_decisions_workspace ON decisions(workspace, created_at);
    CREATE TABLE decision_messages (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id  INTEGER NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
      role         TEXT    NOT NULL CHECK (role IN ('human', 'bot', 'system')),
      author       TEXT,
      body         TEXT    NOT NULL,
      status       TEXT,
      in_reply_to  INTEGER,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
    );
  `)
  const ins = db.prepare("INSERT INTO decisions (id, objective_id, workspace, source, state, question, chosen) VALUES (?, ?, 'ws', 'worker', ?, ?, ?)")
  ins.run(5, 100, 'open', 'Send today?', null)
  ins.run(9, 101, 'decided', 'Ship it?', 'A')
  db.prepare("INSERT INTO decision_messages (decision_id, role, body) VALUES (5, 'human', 'Why today?'), (9, 'bot', 'Because.')").run()
  return db
}

const cols = (db: Database.Database) => db.prepare('PRAGMA table_info(decisions)').all() as { name: string; notnull: number }[]
const triggers = (db: Database.Database) =>
  (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'decisions'").all() as { name: string; sql: string }[])

describe('decisions rebuild for loops', () => {
  it('rebuilds an old table once: nullable objective_id, loop_id, CHECK, every row and thread kept', () => {
    const db = oldShapeDb()
    // The decision_changes feed (obj 902190) exists on a live install with the old triggers.
    initDecisionSchema(db)
    expect(decisionsNeedLoopRebuild(db)).toBe(false)
    const c = cols(db)
    expect(c.find(x => x.name === 'objective_id')?.notnull).toBe(0)
    expect(c.some(x => x.name === 'loop_id')).toBe(true)
    // Rows, ids and the thread survive; the FK still points at the new table.
    expect(db.prepare('SELECT id, objective_id, state, question, chosen FROM decisions ORDER BY id').all()).toEqual([
      { id: 5, objective_id: 100, state: 'open', question: 'Send today?', chosen: null },
      { id: 9, objective_id: 101, state: 'decided', question: 'Ship it?', chosen: 'A' },
    ])
    expect(db.prepare('SELECT COUNT(*) AS n FROM decision_messages').get()).toEqual({ n: 2 })
    expect(db.prepare('PRAGMA foreign_key_check(decision_messages)').all()).toEqual([])
    expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1)
    // AUTOINCREMENT carries on after the highest id.
    const next = db.prepare("INSERT INTO decisions (loop_id, workspace, source, question) VALUES (3, 'ws', 'bot', 'Loop q?')").run()
    expect(Number(next.lastInsertRowid)).toBe(10)
  })

  it('the CHECK refuses a decision on neither a card nor a loop; column CHECKs survive', () => {
    const db = oldShapeDb()
    initDecisionSchema(db)
    expect(() => db.prepare("INSERT INTO decisions (workspace, source) VALUES ('ws', 'bot')").run()).toThrow(/CHECK/)
    expect(() => db.prepare("INSERT INTO decisions (objective_id, workspace, source, state) VALUES (1, 'ws', 'bot', 'bogus')").run()).toThrow(/CHECK/)
    expect(() => db.prepare("INSERT INTO decisions (objective_id, workspace, source) VALUES (1, 'ws', 'nobody')").run()).toThrow(/CHECK/)
    // Card only, loop only, and both are all fine.
    db.prepare("INSERT INTO decisions (objective_id, workspace, source) VALUES (1, 'ws', 'bot')").run()
    db.prepare("INSERT INTO decisions (loop_id, workspace, source) VALUES (2, 'ws', 'bot')").run()
    db.prepare("INSERT INTO decisions (objective_id, loop_id, workspace, source) VALUES (3, 2, 'ws', 'bot')").run()
  })

  it('indexes and the decision_changes triggers are re-created, now snapshotting loop_id', () => {
    const db = oldShapeDb()
    initDecisionSchema(db)
    const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'decisions' AND sql IS NOT NULL").all() as { name: string }[]).map(r => r.name).sort()
    expect(idx).toEqual(['idx_decisions_delivered', 'idx_decisions_loop', 'idx_decisions_objective', 'idx_decisions_workspace'])
    const t = triggers(db)
    expect(t.map(x => x.name).sort()).toEqual(['trg_decision_changes_insert', 'trg_decision_changes_update'])
    expect(t.every(x => x.sql.includes('NEW.loop_id'))).toBe(true)
    const id = Number(db.prepare("INSERT INTO decisions (loop_id, workspace, source, question) VALUES (7, 'ws', 'bot', 'Loop q?')").run().lastInsertRowid)
    expect(db.prepare("SELECT change, objective_id, loop_id FROM decision_changes WHERE decision_id = ? ORDER BY id").all(id)).toEqual([
      { change: 'insert', objective_id: null, loop_id: 7 },
    ])
    db.prepare("UPDATE decisions SET state = 'decided', chosen = 'A' WHERE id = ?").run(id)
    expect(db.prepare("SELECT change, new_state, loop_id FROM decision_changes WHERE decision_id = ? ORDER BY id").all(id)).toEqual([
      { change: 'insert', new_state: 'open', loop_id: 7 },
      { change: 'update', new_state: 'decided', loop_id: 7 },
    ])
  })

  it('the old feed rows stay, and the rebuild copies no spurious feed rows', () => {
    const db = oldShapeDb()
    initDecisionSchema(db)
    // First creation of the feed backfills one row per decision; the copy itself adds none.
    expect(db.prepare('SELECT decision_id, change FROM decision_changes ORDER BY id').all()).toEqual([
      { decision_id: 5, change: 'backfill' },
      { decision_id: 9, change: 'backfill' },
    ])
    // A second boot changes nothing.
    initDecisionSchema(db)
    expect(db.prepare('SELECT COUNT(*) AS n FROM decision_changes').get()).toEqual({ n: 2 })
  })

  it('a live install: the old feed table (no loop_id) gains the column and its triggers are replaced', () => {
    const db = oldShapeDb()
    db.exec(`
      CREATE TABLE decision_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id INTEGER, change TEXT, objective_id INTEGER, changed_at TEXT);
      CREATE TRIGGER trg_decision_changes_insert AFTER INSERT ON decisions
      BEGIN INSERT INTO decision_changes (decision_id, change, objective_id) VALUES (NEW.id, 'insert', NEW.objective_id); END;
    `)
    initDecisionSchema(db)
    const feedCols = (db.prepare('PRAGMA table_info(decision_changes)').all() as { name: string }[]).map(c => c.name)
    expect(feedCols).toContain('loop_id')
    expect(triggers(db).find(t => t.name === 'trg_decision_changes_insert')?.sql).toContain('NEW.loop_id')
  })

  it('a fresh install gets the loops shape straight away (no rebuild needed)', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    initDecisionSchema(db)
    expect(decisionsNeedLoopRebuild(db)).toBe(false)
    expect(cols(db).find(x => x.name === 'objective_id')?.notnull).toBe(0)
    expect(() => db.prepare("INSERT INTO decisions (workspace, source) VALUES ('ws', 'bot')").run()).toThrow(/CHECK/)
  })

  it('refuses to run inside a transaction with foreign keys on (the DROP would cascade into the thread)', () => {
    const db = oldShapeDb()
    let ran: boolean | null = null
    db.transaction(() => { ran = rebuildDecisionsForLoops(db) })()
    expect(ran).toBe(false)
    expect(decisionsNeedLoopRebuild(db)).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS n FROM decision_messages').get()).toEqual({ n: 2 })
  })
})
