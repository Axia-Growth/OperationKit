/**
 * Write-scrubber hardening (obj 902476, audit F12): the eight free-text tables
 * it used to skip, CTE writes (`WITH … INSERT/UPDATE`), and fail-closed when the
 * redactor throws. Private in-memory DB; the real storage redactor
 * (`redactForStorage`) runs without the app DB (known values from env, then
 * high-confidence shapes).
 */
import { describe, it, expect, vi } from 'vitest'
import Database from 'better-sqlite3'
import { installWriteScrubber, isScrubbedWrite, REDACTION_ERROR, SCRUBBED_TABLES } from './write-scrubber.js'
import { redactForStorage } from '../services/secret-redaction.js'

const SUPABASE = 'sb_secret_' + 'Zx9Yw8Vu7Ts6Rq5Po4Nm3L'
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'

const NEW_TABLES = [
  'bot_card_wakes', 'agent_chat_turn_jobs', 'dev_items', 'dev_item_notes',
  'flow_runs', 'flow_step_runs', 'objective_progress', 'session_command_audit',
]

function freshDb(scrub: (s: string) => string = s => redactForStorage(s).text): Database.Database {
  const db = new Database(':memory:')
  for (const t of NEW_TABLES) db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY, body TEXT)`)
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  installWriteScrubber(db, scrub)
  return db
}

describe('SCRUBBED_TABLES covers the free-text tables F12 named', () => {
  it.each(NEW_TABLES)('%s is scrubbed on INSERT and UPDATE', t => {
    expect(SCRUBBED_TABLES as readonly string[]).toContain(t)
    expect(isScrubbedWrite(`INSERT INTO ${t} (body) VALUES (?)`)).toBe(true)
    expect(isScrubbedWrite(`UPDATE ${t} SET body = ? WHERE id = ?`)).toBe(true)
  })

  it('a Google key written to flow_step_runs is stored redacted', () => {
    const db = freshDb()
    db.prepare('INSERT INTO flow_step_runs (body) VALUES (?)').run(JSON.stringify({ out: `key ${GOOGLE}` }))
    const body = db.prepare('SELECT body FROM flow_step_runs').pluck().get() as string
    expect(body).not.toContain(GOOGLE)
    expect(JSON.parse(body)).toEqual({ out: 'key [REDACTED:GOOGLE_API_KEY]' })
  })
})

describe('CTE writes are matched', () => {
  it('recognises WITH … INSERT and WITH … UPDATE on scrubbed tables only', () => {
    expect(isScrubbedWrite('WITH src(v) AS (SELECT ?) INSERT INTO bot_card_wakes (body) SELECT v FROM src')).toBe(true)
    expect(isScrubbedWrite('WITH RECURSIVE t(id) AS (SELECT 1) UPDATE objective_progress SET body = ? WHERE id IN (SELECT id FROM t)')).toBe(true)
    expect(isScrubbedWrite('with x as (select 1)\nINSERT OR REPLACE INTO "live_x" (a) VALUES (?)')).toBe(false)
    // A read-only CTE stays untouched, as does a CTE writing an unscrubbed table.
    expect(isScrubbedWrite('WITH RECURSIVE tree(id) AS (SELECT id FROM objectives) SELECT * FROM tree')).toBe(false)
    expect(isScrubbedWrite('WITH s(v) AS (SELECT ?) INSERT INTO settings (key, value) SELECT \'k\', v FROM s')).toBe(false)
    // A SELECT that merely mentions a write in a string literal is not a write.
    expect(isScrubbedWrite("SELECT 'INSERT INTO objectives (a) VALUES (1)' AS s")).toBe(false)
  })

  it('scrubs a CTE insert into bot_card_wakes', () => {
    const db = freshDb()
    db.prepare('WITH src(v) AS (SELECT ?) INSERT INTO bot_card_wakes (body) SELECT v FROM src').run(`answer quotes ${SUPABASE}`)
    expect(db.prepare('SELECT body FROM bot_card_wakes').pluck().get()).toBe('answer quotes [REDACTED:SUPABASE_KEY]')
  })

  it('scrubs a CTE insert and update on objective_progress', () => {
    const db = freshDb()
    db.prepare('WITH src(v) AS (SELECT ?) INSERT INTO objective_progress (body) SELECT v FROM src').run(`note ${GOOGLE}`)
    expect(db.prepare('SELECT body FROM objective_progress').pluck().get()).toBe('note [REDACTED:GOOGLE_API_KEY]')
    db.prepare('WITH t(id) AS (SELECT id FROM objective_progress) UPDATE objective_progress SET body = ? WHERE id IN (SELECT id FROM t)')
      .run(`again ${SUPABASE}`)
    expect(db.prepare('SELECT body FROM objective_progress').pluck().get()).toBe('again [REDACTED:SUPABASE_KEY]')
  })

  it('leaves unscrubbed tables and reads alone', () => {
    const db = freshDb()
    db.prepare('WITH s(v) AS (SELECT ?) INSERT INTO settings (key, value) SELECT \'k\', v FROM s').run(GOOGLE)
    expect(db.prepare('SELECT value FROM settings').pluck().get()).toBe(GOOGLE)
  })
})

describe('fail closed when the redactor throws', () => {
  it('stores [REDACTION_ERROR], never the plaintext, and logs without the text', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const db = freshDb(() => { throw new Error('boom') })
      const plaintext = `leaked ${SUPABASE}`
      db.prepare('INSERT INTO dev_item_notes (body) VALUES (?)').run(plaintext)
      db.prepare('WITH s(v) AS (SELECT ?) INSERT INTO bot_card_wakes (body) SELECT v FROM s').run(plaintext)
      db.prepare('INSERT INTO session_command_audit (body) VALUES (@b)').run({ b: plaintext })
      for (const t of ['dev_item_notes', 'bot_card_wakes', 'session_command_audit']) {
        expect(db.prepare(`SELECT body FROM ${t}`).pluck().get()).toBe(REDACTION_ERROR)
      }
      const dump = db.prepare("SELECT group_concat(body) FROM (SELECT body FROM dev_item_notes UNION ALL SELECT body FROM bot_card_wakes UNION ALL SELECT body FROM session_command_audit)").pluck().get() as string
      expect(dump).not.toContain(SUPABASE)
      expect(err).toHaveBeenCalled()
      for (const call of err.mock.calls) expect(call.join(' ')).not.toContain(SUPABASE)
    } finally {
      err.mockRestore()
    }
  })
})
