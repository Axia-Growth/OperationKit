/**
 * obj 902226 — the old vault loop-closer routine is disabled once, never deleted
 * (docs/design/LOOPS.md §2.A). Real initDb on a temp file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'os'
import path from 'path'
import fs from 'fs'

const TMP_DB = path.join(os.tmpdir(), `cc-retire-loop-closer-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('./index.js')
const {
  LOOP_CLOSER_PAUSE_REASON, LOOP_CLOSER_RETIRED_MARKER, LOOP_CLOSER_ROUTINE, retireLoopCloserRoutineOnce,
} = await import('./retire-loop-closer.js')

type Row = { id: number; name: string; enabled: number; auto_pause_reason: string | null; auto_paused_at: string | null }
const row = (name: string) => getDb().prepare('SELECT id, name, enabled, auto_pause_reason, auto_paused_at FROM routines WHERE name = ?').get(name) as Row | undefined
const addRoutine = (name: string, script: string | null = null) =>
  getDb().prepare("INSERT INTO routines (name, cron_expr, objective_template, enabled, kind, script_command) VALUES (?, '0 7 * * *', '{}', 1, ?, ?)")
    .run(name, script ? 'script' : 'ai', script)

beforeAll(() => {
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  for (const s of ['', '-wal', '-shm']) fs.rmSync(`${TMP_DB}${s}`, { force: true })
})

describe('retire the loop-closer routine (obj 902226)', () => {
  it('a boot with no such routine records the marker and changes nothing', () => {
    const marker = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(LOOP_CLOSER_RETIRED_MARKER) as { value: string }
    expect(marker.value).toBe('none')
  })

  it('disables the row by name and by a script_command that runs the deleted script, keeps them, and says why', () => {
    const db = getDb()
    db.prepare('DELETE FROM settings WHERE key = ?').run(LOOP_CLOSER_RETIRED_MARKER)
    addRoutine(LOOP_CLOSER_ROUTINE, 'node /home/operator/ai-workspace/scripts/loop-closer-nudge.mjs')
    addRoutine('renamed-copy', 'node scripts/loop-closer-nudge.mjs --ws operator')
    addRoutine('unrelated-routine', 'bash scripts/something-else.sh')
    const ids = retireLoopCloserRoutineOnce(db, new Date('2026-12-04T12:00:00Z'))
    expect(ids).toHaveLength(2)
    for (const name of [LOOP_CLOSER_ROUTINE, 'renamed-copy']) {
      const r = row(name)!
      expect(r).toBeTruthy() // never deleted: the run history stays
      expect(r.enabled).toBe(0)
      expect(r.auto_pause_reason).toBe(LOOP_CLOSER_PAUSE_REASON)
      expect(r.auto_paused_at).toBe('2026-12-04T12:00:00.000Z')
    }
    expect(LOOP_CLOSER_PAUSE_REASON).toContain('docs/design/LOOPS.md')
    expect(row('unrelated-routine')!.enabled).toBe(1)
  })

  it('runs once: an operator who turns it back on is not overruled by the next boot', () => {
    const db = getDb()
    db.prepare('UPDATE routines SET enabled = 1 WHERE name = ?').run(LOOP_CLOSER_ROUTINE)
    expect(retireLoopCloserRoutineOnce(db)).toEqual([])
    initDb()
    expect(row(LOOP_CLOSER_ROUTINE)!.enabled).toBe(1)
  })
})
