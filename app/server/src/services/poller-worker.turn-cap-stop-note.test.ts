import { describe, it, expect, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { Objective } from '@operationkit/shared'

// obj 905414 (follow-up to obj 905406 / PR 1322) — the turn-cap stop note is a
// host append to a session transcript, so it goes through the jail-path guard
// (obj 902465), and a failed or refused append never loses the activity_log row.

let db: Database.Database
const appendMock = vi.fn()

vi.mock('../db/index.js', () => ({ getDb: () => db }))
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
vi.mock('./notifier.js', () => ({ insertAlert: vi.fn(), sendTelegram: vi.fn() }))
vi.mock('./arena-lifecycle.js', () => ({ hasArenaCohort: vi.fn(), getArenaCohort: vi.fn(), evaluateAndPromoteArena: vi.fn() }))
vi.mock('./job-accounting.js', () => ({ evaluateCeiling: () => ({ state: 'ok' }) }))
vi.mock('./jail-path-guard.js', () => ({
  appendTranscriptSync: (...a: unknown[]) => appendMock(...a),
  readTranscriptFromSync: vi.fn(),
}))
vi.mock('./session-manager.js', () => ({
  getSessionState: vi.fn(),
  autoResumeOnLimit: vi.fn(),
  autoResumeOnOverload: vi.fn(),
  // The real one decides "stop" and calls onStop inside its own try; here it always stops.
  autoResumeOnTurns: (_sid: string, _o: Objective, ctx: { onStop?: (reason: string, message: string) => void }) => {
    ctx.onStop?.('stall', STOP_MESSAGE)
    return 'exhausted'
  },
  getSessionOutput: vi.fn(),
  resolveWorkdir: vi.fn(),
  sendFollowUpHeld: vi.fn(),
  followUpSessionText: vi.fn(),
  recordFollowUpInJsonl: vi.fn(),
  transcriptPathFor: (sid: string) => `/nonexistent-transcripts/${sid}.jsonl`,
}))

const STOP_MESSAGE = 'Stopped: no new progress. The card moves to review. Send a message to continue.'
const { handleTurnsDeath } = await import('./poller-worker.js')

const objective = { id: 905414, status: 'working', model: null, session_id: 'cc-905414-1', project: 'p', workspace: 'w' } as unknown as Objective
const stopRows = () => db.prepare("SELECT title, detail, session_id FROM activity_log WHERE title LIKE 'turn_cap_stop_%'").all() as Array<{ title: string; detail: string; session_id: string }>

beforeEach(() => {
  appendMock.mockReset()
  db = new Database(':memory:')
  db.exec('CREATE TABLE activity_log (id INTEGER PRIMARY KEY, project TEXT, workspace TEXT, objective_id INTEGER, session_id TEXT, event_type TEXT, title TEXT, detail TEXT)')
})

describe('turn-cap stop note (handleTurnsDeath onStop)', () => {
  it('appends the note through appendTranscriptSync and records the activity_log row', () => {
    const spy = vi.spyOn(fs, 'appendFileSync')
    expect(handleTurnsDeath(objective)).toBe(false)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    expect(appendMock).toHaveBeenCalledTimes(1)
    const [file, data] = appendMock.mock.calls[0] as [string, string]
    expect(file).toBe('/nonexistent-transcripts/cc-905414-1.jsonl')
    expect(data.endsWith('\n')).toBe(true)
    expect(JSON.parse(data)).toMatchObject({ type: 'note', text: STOP_MESSAGE })
    expect(stopRows()).toEqual([{ title: 'turn_cap_stop_stall', detail: STOP_MESSAGE, session_id: 'cc-905414-1' }])
  })

  it('still records the activity_log row when the guarded append throws or is refused', () => {
    appendMock.mockImplementation(() => { throw new Error('refused: resolves outside the session jail HOME') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(handleTurnsDeath(objective)).toBe(false)
    expect(appendMock).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.some(c => String(c[0]).includes('stop note not written'))).toBe(true)
    warn.mockRestore()
    expect(stopRows()).toEqual([{ title: 'turn_cap_stop_stall', detail: STOP_MESSAGE, session_id: 'cc-905414-1' }])
  })

  it('poller-worker.ts has no raw fs append or write left', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'poller-worker.ts'), 'utf8')
    expect(src).not.toMatch(/\bfs\.(appendFile|appendFileSync|writeFile|writeFileSync)\s*\(/)
  })
})
