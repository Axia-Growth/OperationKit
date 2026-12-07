import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// scanStreamTelemetry touches the DB when an objective id is passed, so point
// it at a throwaway file before importing anything that reads DB_PATH.
process.env.DB_PATH = path.join(os.tmpdir(), `cc-push-batch-test-${process.pid}-${Date.now()}.db`)

import { initDb, getDb } from '../db/index.js'
import { scanStreamTelemetry } from './session-telemetry.js'
import { getSessionOutput, lastNonNote } from './stream-parser.js'

// obj 901348 — a session that pushed more than once gets a CI-cost hint in its
// own transcript. obj 902431 — that hint is an informational NOTE for the
// worker: never a red error / warning event, and never anything that asks a
// person to act (no blocker, needs_human, assignment, decision, Needs you).
function bash(command: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
}

type Ev = { type: string; level?: string; kind?: string; text?: string }

function run(lines: string[], sessionId: string, objectiveId?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-batch-'))
  const jsonl = path.join(dir, `${sessionId}.jsonl`)
  const log = path.join(dir, 's.log')
  fs.writeFileSync(jsonl, lines.join('\n') + '\n')
  scanStreamTelemetry(sessionId, jsonl, log, null, objectiveId)
  const events: Ev[] = fs.readFileSync(jsonl, 'utf8').trim().split('\n').flatMap((l) => {
    try { return [JSON.parse(l) as Ev] } catch { return [] }
  })
  const logText = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
  return { jsonl, events, logText }
}

const TWO_PUSHES = [bash('git push -u origin cc/obj-1-x'), bash('git commit -m b && git push')]
const RESULT = JSON.stringify({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.1 })

beforeAll(() => {
  initDb()
})

describe('scanStreamTelemetry — push batching (obj 901348, 902431)', () => {
  it('two pushes → one informational note for the worker, no error / warning event', () => {
    const { events, logText } = run([...TWO_PUSHES, RESULT], 'push-batch-2')
    const notes = events.filter((e) => e.type === 'note')
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ level: 'info', kind: 'push-batch' })
    expect(notes[0].text).toContain('`git push` 2 times')
    expect(notes[0].text).toContain('Note for the worker')
    expect(notes[0].text).toContain('no action needed from a person')
    expect(notes[0].text).not.toContain('⚠️')
    // No red event of any kind.
    expect(events.filter((e) => e.type === 'warning' || e.type === 'error')).toEqual([])
    // Container log line is INFO, not WARNING / ERROR.
    expect(logText).toContain('[INFO] [telemetry] push-batch')
    expect(logText).not.toMatch(/\[(WARNING|ERROR)\]/)
  })

  it('the session viewer reads the note as a neutral note, never an error card', () => {
    const { jsonl } = run([...TWO_PUSHES, RESULT], 'push-batch-viewer')
    const messages = getSessionOutput('push-batch-viewer', jsonl)
    expect(messages.some((m) => m.type === 'note' && m.text?.includes('2 times'))).toBe(true)
    expect(messages.filter((m) => m.type === 'error')).toEqual([])
    // The note lands AFTER the result; the card still reads the session as
    // ended cleanly (no "Session ended unexpectedly" banner on the output route).
    expect(messages[messages.length - 1].type).toBe('note')
    expect(lastNonNote(messages)?.type).toBe('result')
  })

  it('touches no card state: no blocker, needs_human, assignment, decision or Needs you item', () => {
    const db = getDb()
    const id = 902431001
    db.prepare(
      `INSERT INTO objectives (id, title, status, agent_context, workspace, project)
       VALUES (?, 'Push twice', 'working', 'general', 'operationkit', 'operationkit')`,
    ).run(id)
    const cardBefore = db.prepare('SELECT status, has_blockers, assigned_user_id, needs_secret FROM objectives WHERE id = ?').get(id)
    const count = (sql: string) => (db.prepare(sql).get(id) as { n: number }).n
    const decisionsBefore = count('SELECT COUNT(*) AS n FROM decisions WHERE objective_id = ?')
    const reviewItemsBefore = count('SELECT COUNT(*) AS n FROM review_items WHERE objective_id = ?')
    const activityBefore = count('SELECT COUNT(*) AS n FROM activity_log WHERE objective_id = ?')

    const { events } = run([...TWO_PUSHES, RESULT], 'push-batch-card', id)
    expect(events.filter((e) => e.type === 'note')).toHaveLength(1)

    expect(db.prepare('SELECT status, has_blockers, assigned_user_id, needs_secret FROM objectives WHERE id = ?').get(id)).toEqual(cardBefore)
    expect(cardBefore).toMatchObject({ status: 'working', has_blockers: 0, assigned_user_id: null })
    expect(count('SELECT COUNT(*) AS n FROM decisions WHERE objective_id = ?')).toBe(decisionsBefore)
    expect(count('SELECT COUNT(*) AS n FROM review_items WHERE objective_id = ?')).toBe(reviewItemsBefore)
    expect(count('SELECT COUNT(*) AS n FROM activity_log WHERE objective_id = ?')).toBe(activityBefore)
  })

  it('stays quiet for a single final push', () => {
    const { events, logText } = run([bash('git commit -m a'), bash('git commit -m b'), bash('git push -u origin cc/obj-1-x'), RESULT], 'push-batch-1')
    expect(events.filter((e) => e.type === 'note' || e.type === 'warning' || e.type === 'error')).toEqual([])
    expect(logText).not.toContain('push-batch')
  })
})
