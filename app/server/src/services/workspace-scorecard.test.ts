// Workspace scorecard (obj 904923): the three numbers, the week-over-week
// comparison, empty data, and workspace separation, on known test data.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ws-scorecard-')))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'vault')

const { initDb, getDb } = await import('../db/index.js')
const { buildWorkspaceScorecard } = await import('./workspace-scorecard.js')

const NOW = Date.parse('2026-12-22T12:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** SQLite-style UTC time `daysAgo` days (and `hours` more) before NOW. */
const at = (daysAgo: number, hours = 0) => new Date(NOW - daysAgo * DAY - hours * HOUR).toISOString().slice(0, 19).replace('T', ' ')

let nextId = 1000
/** A card created `hoursToFinish` before it finished `daysAgo` days ago; returns its id. */
function card(workspace: string, daysAgo: number, hoursToFinish: number, end: 'done' | 'cancelled' = 'done', extra: { closedByPerson?: boolean } = {}): number {
  const id = nextId++
  const db = getDb()
  db.prepare('INSERT INTO objectives (id, title, status, workspace, created_at, terminal_by_human) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `card ${id}`, end, workspace, at(daysAgo, hoursToFinish), extra.closedByPerson ? 1 : 0)
  db.prepare("INSERT INTO objective_events (objective_id, workspace, kind, from_value, to_value, created_at) VALUES (?, ?, 'status', 'working', ?, ?)")
    .run(id, workspace, end, at(daysAgo))
  return id
}
function deploy(workspace: string | null, daysAgo: number, status: string): void {
  getDb().prepare('INSERT INTO dev_ops_deploys (bot_slug, status, workspace, created_at) VALUES (?, ?, ?, ?)')
    .run('operation-kit-dev', status, workspace, at(daysAgo))
}
function decision(cardId: number, workspace: string, decidedBy: string | null, state = 'decided'): void {
  getDb().prepare("INSERT INTO decisions (objective_id, workspace, source, state, question, chosen, decided_by, decided_at) VALUES (?, ?, 'worker', ?, 'q?', 'A', ?, ?)")
    .run(cardId, workspace, state, decidedBy, at(1))
}
function correction(cardId: number, workspace: string, createdBy: number | null): void {
  getDb().prepare("INSERT INTO session_corrections (objective_id, workspace, label, created_by) VALUES (?, ?, 'fix this', ?)").run(cardId, workspace, createdBy)
}
const score = (ws: string) => buildWorkspaceScorecard(getDb(), ws, NOW)

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'tester', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (2, 'casey', 'x', 'member')").run()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role, kind) VALUES (3, 'agent:helper', 'x', 'member', 'agent')").run()
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['decisions', 'session_corrections', 'objective_events', 'dev_ops_deploys', 'objectives']) db.prepare(`DELETE FROM ${t}`).run()
})

afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('workspace scorecard', () => {
  it('a workspace with no data reports null for every metric and no arrow', () => {
    const s = score('empty')
    for (const m of [s.rollback_rate, s.request_to_done_ms, s.step_in_rate]) {
      expect(m).toEqual({ current: null, previous: null, current_count: 0, previous_count: 0, direction: null })
    }
    expect(s.window_days).toBe(7)
  })

  it('rollback rate: rolled_back and rollback_failed out of ended deploys of this workspace', () => {
    deploy('acme', 1, 'deployed')
    deploy('acme', 2, 'rolled_back')
    deploy('acme', 3, 'rollback_failed')
    deploy('acme', 4, 'failed')
    deploy('acme', 5, 'started') // no outcome yet: not counted
    deploy(null, 1, 'rolled_back') // no workspace: counted for nobody (decision #2206, option A)
    deploy('acme', 8, 'deployed')
    deploy('acme', 9, 'deployed')
    deploy('acme', 10, 'deployed')
    deploy('acme', 13, 'rolled_back')
    deploy('acme', 15, 'rolled_back') // older than both windows
    const m = score('acme').rollback_rate
    expect(m.current).toBe(0.5)
    expect(m.current_count).toBe(4)
    expect(m.previous).toBe(0.25)
    expect(m.previous_count).toBe(4)
    expect(m.direction).toBe('up')
  })

  it('request-to-done: median from created_at to done, done cards only', () => {
    card('acme', 1, 2)
    card('acme', 2, 4)
    card('acme', 3, 10)
    card('acme', 3, 500, 'cancelled') // cancelled: not in this metric
    card('acme', 9, 6)
    card('acme', 10, 8)
    const m = score('acme').request_to_done_ms
    expect(m.current).toBeCloseTo(4 * HOUR, -3)
    expect(m.current_count).toBe(3)
    expect(m.previous).toBeCloseTo(7 * HOUR, -3) // even count: mean of the middle two
    expect(m.previous_count).toBe(2)
    expect(m.direction).toBe('down')
  })

  it('request-to-done: a card that reached done twice in the window counts once, at its last time', () => {
    const id = card('acme', 3, 10)
    getDb().prepare("INSERT INTO objective_events (objective_id, workspace, kind, from_value, to_value, created_at) VALUES (?, 'acme', 'status', 'review', 'done', ?)").run(id, at(1))
    const m = score('acme').request_to_done_ms
    expect(m.current_count).toBe(1)
    expect(m.current).toBeCloseTo(2 * DAY + 10 * HOUR, -3)
  })

  it('step-in rate: a person answered a decision, sent a correction or closed the card; once per card', () => {
    const answered = card('acme', 1, 1)
    decision(answered, 'acme', 'tester')
    const corrected = card('acme', 2, 1)
    correction(corrected, 'acme', 2)
    card('acme', 2, 1, 'cancelled', { closedByPerson: true })
    const several = card('acme', 3, 1) // three step-ins on one card = one
    decision(several, 'acme', 'Casey')
    decision(several, 'acme', 'tester')
    correction(several, 'acme', 1)
    // Not a person: relayed key, bot, saved answer (withdrawn, never decided), agent identity, no author.
    const relayed = card('acme', 1, 1)
    decision(relayed, 'acme', 'tester via key claude-desktop')
    const bot = card('acme', 1, 1)
    decision(bot, 'acme', 'bot:operation-kit-dev')
    decision(bot, 'acme', 'standing:example-cto')
    const saved = card('acme', 1, 1)
    decision(saved, 'acme', null, 'withdrawn')
    const agentUser = card('acme', 1, 1)
    decision(agentUser, 'acme', 'agent:helper')
    correction(agentUser, 'acme', 3)
    correction(agentUser, 'acme', null)
    const m = score('acme').step_in_rate
    expect(m.current_count).toBe(8)
    expect(m.current).toBe(0.5)
    expect(m.previous).toBeNull()
    expect(m.direction).toBeNull() // this week has data, the week before has none: no arrow
  })

  it('compares with the 7 days before: up, down, same, and no arrow when the earlier week is empty', () => {
    // up
    decision(card('acme', 1, 1), 'acme', 'tester')
    card('acme', 9, 1)
    expect(score('acme').step_in_rate).toMatchObject({ current: 1, previous: 0, direction: 'up' })
    // down
    card('beta', 1, 1)
    decision(card('beta', 9, 1), 'beta', 'tester')
    expect(score('beta').step_in_rate).toMatchObject({ current: 0, previous: 1, direction: 'down' })
    // same
    card('gamma', 1, 3)
    card('gamma', 9, 3)
    expect(score('gamma').request_to_done_ms.direction).toBe('same')
    // earlier week empty
    card('delta', 1, 3)
    const d = score('delta').request_to_done_ms
    expect(d.current).not.toBeNull()
    expect(d.previous).toBeNull()
    expect(d.direction).toBeNull()
    // this week empty, earlier week has data: still no arrow
    card('epsilon', 9, 3)
    expect(score('epsilon').request_to_done_ms).toMatchObject({ current: null, direction: null })
  })

  it("one workspace's data never counts in another workspace's numbers", () => {
    deploy('acme', 1, 'rolled_back')
    decision(card('acme', 1, 5), 'acme', 'tester')
    deploy('beta', 1, 'deployed')
    card('beta', 1, 1)
    const before = score('beta')
    expect(before.rollback_rate).toMatchObject({ current: 0, current_count: 1 })
    expect(before.request_to_done_ms.current).toBeCloseTo(1 * HOUR, -3)
    expect(before.step_in_rate).toMatchObject({ current: 0, current_count: 1 })
    // Pile more onto acme: beta does not move, and a third workspace stays empty.
    for (let i = 0; i < 5; i++) { deploy('acme', 2, 'rollback_failed'); decision(card('acme', 2, 50), 'acme', 'tester') }
    expect(score('beta')).toEqual(before)
    expect(score('gamma').rollback_rate.current).toBeNull()
    expect(score('gamma').step_in_rate.current).toBeNull()
    // A decision or correction filed under another workspace's card is that card's only.
    const acme = score('acme')
    expect(acme.rollback_rate).toMatchObject({ current: 1, current_count: 6 })
    expect(acme.step_in_rate).toMatchObject({ current: 1, current_count: 6 })
  })

  it('reads only: the scorecard writes nothing', () => {
    deploy('acme', 1, 'deployed')
    card('acme', 1, 1)
    const db = getDb()
    const before = db.prepare('SELECT total_changes() AS n').get() as { n: number }
    score('acme')
    expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(before)
  })
})
