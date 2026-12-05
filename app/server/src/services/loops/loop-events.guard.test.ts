/**
 * Guard: `loop_events` is append-only, and `appendLoopEvent` is its only writer
 * (obj 902217, docs/design/LOOPS.md §3).
 *
 * Read from source (comments stripped), every non-test file under app/server/src,
 * app/shared and the repo's scripts/:
 *   1. Only services/loops/events.ts may INSERT into loop_events.
 *   2. NO file may REPLACE, UPSERT (`DO UPDATE`), UPDATE or DELETE FROM it.
 * And against a real DB: the schema's triggers abort an UPDATE and a DELETE.
 *
 * Modelled on services/memory-log/memory-log-writer.guard.test.ts.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import Database from 'better-sqlite3'
import { initLoopsSchema } from '../../db/schema/loops.js'

const SERVER_SRC = path.resolve(import.meta.dirname, '..', '..')
const ROOTS = [SERVER_SRC, path.resolve(SERVER_SRC, '..', '..', 'shared'), path.resolve(SERVER_SRC, '..', '..', '..', 'scripts')]

const Q = '["`\\[]?'
const T = `${Q}loop_events${Q}(?![\\w])`
const INSERT_RE = new RegExp(`\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${T}`, 'i')
const FORBIDDEN_RES: Array<[string, RegExp]> = [
  ['REPLACE INTO', new RegExp(`\\bREPLACE\\s+INTO\\s+${T}`, 'i')],
  ['INSERT OR REPLACE', new RegExp(`\\bINSERT\\s+OR\\s+REPLACE\\s+INTO\\s+${T}`, 'i')],
  ['UPDATE', new RegExp(`\\bUPDATE\\s+(?:OR\\s+\\w+\\s+)?${T}\\s+SET\\b`, 'i')],
  ['DELETE FROM', new RegExp(`\\bDELETE\\s+FROM\\s+${T}`, 'i')],
]
const DO_UPDATE_RE = /\bDO\s+UPDATE\b/i
const INSERT_ALLOWED = ['services/loops/events.ts']

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/^\s*--.*$/gm, '')
}

function sourceFiles(): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(c|m)?[jt]s$/.test(e.name) && !/\.(test|spec)\.[cm]?[jt]s$/.test(e.name)) {
        out.push({ rel: path.relative(SERVER_SRC, p).split(path.sep).join('/'), text: stripComments(fs.readFileSync(p, 'utf8')) })
      }
    }
  }
  for (const r of ROOTS) walk(r)
  return out
}

describe('loop_events writer guard (source)', () => {
  const files = sourceFiles()

  it('scans a real tree (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(500)
    expect(files.map(f => f.rel)).toEqual(expect.arrayContaining(INSERT_ALLOWED))
    expect(INSERT_RE.test(files.find(f => f.rel === INSERT_ALLOWED[0])!.text)).toBe(true)
  })

  it('the patterns catch the shapes they are meant to catch', () => {
    expect(INSERT_RE.test('INSERT INTO loop_events (loop_id) VALUES (?)')).toBe(true)
    expect(INSERT_RE.test('insert or ignore into "loop_events"(x)')).toBe(true)
    expect(INSERT_RE.test('INSERT INTO loop_events_archive (x)')).toBe(false)
    expect(INSERT_RE.test('INSERT INTO objective_events (x)')).toBe(false)
    const hit = (s: string) => FORBIDDEN_RES.some(([, re]) => re.test(s))
    expect(hit('REPLACE INTO loop_events (id) VALUES (1)')).toBe(true)
    expect(hit('INSERT OR REPLACE INTO loop_events (id) VALUES (1)')).toBe(true)
    expect(hit('UPDATE loop_events SET body = ?')).toBe(true)
    expect(hit('update or ignore `loop_events` set body = 1')).toBe(true)
    expect(hit('DELETE FROM loop_events WHERE id = 1')).toBe(true)
    expect(hit('CREATE TRIGGER x BEFORE UPDATE ON loop_events')).toBe(false)
    expect(hit('UPDATE loops SET state = ?')).toBe(false)
    expect(hit('DELETE FROM loop_cards WHERE objective_id = 1')).toBe(false)
  })

  it('only services/loops/events.ts inserts into loop_events', () => {
    const offenders = files.filter(f => INSERT_RE.test(f.text) && !INSERT_ALLOWED.includes(f.rel)).map(f => f.rel)
    expect(offenders, 'write through appendLoopEvent (services/loops/events.ts) instead').toEqual([])
  })

  it('no file replaces, upserts-with-update, updates or deletes loop_events rows', () => {
    const offenders: string[] = []
    for (const f of files) {
      for (const [label, re] of FORBIDDEN_RES) if (re.test(f.text)) offenders.push(`${f.rel}: ${label}`)
      if (INSERT_RE.test(f.text) && DO_UPDATE_RE.test(f.text)) offenders.push(`${f.rel}: ON CONFLICT … DO UPDATE`)
    }
    expect(offenders, 'the loop timeline is append-only: a correction is a new event').toEqual([])
  })
})

describe('loop_events append-only (database)', () => {
  it('the triggers abort UPDATE, DELETE and INSERT OR REPLACE over an existing row', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
    initLoopsSchema(db)
    initLoopsSchema(db) // idempotent
    const id = Number(db.prepare("INSERT INTO loop_events (loop_id, actor_type, actor, kind, body) VALUES (1, 'bot', 'dev', 'update', 'hi')").run().lastInsertRowid)
    expect(() => db.prepare('UPDATE loop_events SET body = ? WHERE id = ?').run('changed', id)).toThrow(/append-only/)
    expect(() => db.prepare('DELETE FROM loop_events WHERE id = ?').run(id)).toThrow(/append-only/)
    db.pragma('recursive_triggers = ON')
    expect(() => db.prepare("INSERT OR REPLACE INTO loop_events (id, loop_id, actor_type, actor, kind) VALUES (?, 1, 'bot', 'dev', 'update')").run(id)).toThrow(/append-only/)
    expect((db.prepare('SELECT body FROM loop_events WHERE id = ?').get(id) as { body: string }).body).toBe('hi')
    expect(() => db.prepare("INSERT INTO loop_events (loop_id, actor_type, actor, kind) VALUES (1, 'robot', 'x', 'update')").run()).toThrow(/CHECK/)
    db.close()
  })
})
