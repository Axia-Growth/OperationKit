/**
 * obj 904921 — weekly lessons review.
 *
 *  1. Grouping: the same mistake seen 2+ times in 7 days in ONE workspace becomes
 *     one proposal with its evidence; a mistake seen once produces nothing.
 *  2. A run with no repeats writes nothing: no batch, no settings row.
 *  3. Workspaces never mix: one sighting in each of two workspaces is not a repeat,
 *     and one workspace's batch never lists the other's rows.
 *  4. Accept saves the rule through recordRule, authored as the admin who clicked
 *     (owner_click), in that workspace's rule log only.
 *  5. Dismiss writes no rule, and the dismissed mistake is not proposed again.
 *  6. Off by default; a member, an agent key and a session token cannot accept.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-lessons-review-'))
process.env.DB_PATH = path.join(TMP, 'main.db')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-lessons-review'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { closeMemoryStore } = await import('../services/memory-log/store.js')
const { effectiveRules } = await import('../services/memory-log/rules.js')
const lessons = await import('../services/lessons-review.js')

const ADMIN_ID = 1
const MEMBER_ID = 2
const NOW = new Date('2026-12-20T12:00:00Z')
const RECENT = '2026-12-18 10:00:00'
const OLD = '2026-12-01 10:00:00'

let server: http.Server
let baseUrl = ''
let agentKey = ''
const cards: Record<string, number> = {}

function token(role: 'admin' | 'member'): string {
  const id = role === 'admin' ? ADMIN_ID : MEMBER_ID
  return jwt.sign({ id, username: role, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(method: string, url: string, opts: { role?: 'admin' | 'member'; bearer?: string; sessionToken?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  else if (opts.sessionToken) headers['X-CC-Session-Token'] = opts.sessionToken
  else headers.Cookie = `token=${token(opts.role ?? 'admin')}`
  const res = await fetch(`${baseUrl}/api/admin/lessons-review${url}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, any>) : {} }
}

function correction(ws: string, label: string, at = RECENT): void {
  getDb().prepare('INSERT INTO session_corrections (objective_id, workspace, label, created_at) VALUES (?, ?, ?, ?)').run(cards[ws], ws, label, at)
}
function learning(ws: string, content: string, at = RECENT): void {
  getDb().prepare(`INSERT INTO objective_learnings (objective_id, content, learning_type, created_at) VALUES (?, ?, 'gotcha', ?)`).run(cards[ws], content, at)
}
function failedReview(ws: string, iteration: number, body: string): void {
  getDb().prepare(`INSERT INTO objective_reviews (objective_id, iteration, reviewer_session_id, mode, verdict, markdown_body, created_at) VALUES (?, ?, 'rev', 'doc', 'fail', ?, ?)`).run(cards[ws], iteration, body, RECENT)
}
function rollback(ws: string, status: string): void {
  getDb().prepare(`INSERT INTO dev_ops_deploys (bot_slug, status, step, detail, workspace, created_at) VALUES ('operation-kit-dev', ?, 'health_check', 'health check failed after restart', ?, ?)`).run(status, ws, RECENT)
}
function ruleTexts(ws: string): string[] {
  return effectiveRules(ws).effective.map(r => r.text)
}
function lessonSettings(): string[] {
  return (getDb().prepare(`SELECT key FROM settings WHERE key LIKE 'lessons_review:%'`).all() as { key: string }[]).map(r => r.key)
}

const MISTAKE_A = 'Do not report a pull request as green before running the checks in this turn'
const MISTAKE_A2 = 'You reported the pull request green again without running the checks this turn'

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(ADMIN_ID, 'admin', 'admin')
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(MEMBER_ID, 'member', 'member')
  for (const ws of ['ws-a', 'ws-b']) {
    cards[ws] = Number(db.prepare(`INSERT INTO objectives (title, workspace, status) VALUES (?, ?, 'working')`).run(`card in ${ws}`, ws).lastInsertRowid)
  }
  const k = createAgentKey({ id: ADMIN_ID, role: 'admin' }, { label: 'outside bot' }) as { ok: boolean; key?: { token: string }; error?: string }
  if (!k.ok || !k.key) throw new Error(k.error ?? 'could not mint agent key')
  agentKey = k.key.token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { closeMemoryStore() } catch { /* already closed */ }
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['session_corrections', 'objective_learnings', 'objective_reviews', 'dev_ops_deploys']) db.prepare(`DELETE FROM ${t}`).run()
  db.prepare(`DELETE FROM settings WHERE key LIKE 'lessons_review%'`).run()
})

describe('grouping', () => {
  it('pure: similar texts group, a single sighting does not', () => {
    const sig = (ref: string, text: string) => ({ source: 'correction' as const, ref, card: 1, at: RECENT, text })
    const groups = lessons.groupLessons([sig('a#1', MISTAKE_A), sig('a#2', MISTAKE_A2), sig('a#3', 'Use the staging mailbox for outreach tests')])
    expect(groups).toHaveLength(1)
    expect(groups[0].signals.map(s => s.ref)).toEqual(['a#1', 'a#2'])
    // The same source row twice is one sighting, not a repeat.
    expect(lessons.groupLessons([sig('a#1', MISTAKE_A), sig('a#1', MISTAKE_A)])).toHaveLength(0)
  })

  it('a weekly run turns a repeat across sources into ONE proposal with evidence', async () => {
    correction('ws-a', MISTAKE_A)
    learning('ws-a', MISTAKE_A2)
    correction('ws-a', 'Use the staging mailbox for outreach tests')
    rollback('ws-a', 'rolled_back')
    rollback('ws-a', 'rollback_failed')
    const res = await lessons.runLessonsReview({ db: getDb(), now: NOW })
    expect(res.find(r => r.workspace === 'ws-a')?.proposed).toBe(2)
    const batches = lessons.listLessonBatches(getDb())
    expect(batches.map(b => b.workspace)).toEqual(['ws-a'])
    const [mistake, deploy] = batches[0].proposals
    expect(mistake.rule).toBe(MISTAKE_A)
    expect(mistake.why).toContain('2 times in the past 7 days')
    expect(mistake.evidence.map(e => e.source).sort()).toEqual(['correction', 'learning'])
    expect(mistake.evidence.every(e => e.card === cards['ws-a'])).toBe(true)
    expect(deploy.evidence.map(e => e.source)).toEqual(['deploy_rollback', 'deploy_rollback'])
    // A proposal is not a rule.
    expect(ruleTexts('ws-a')).toEqual([])
  })

  it('failed AI reviews count; rows older than 7 days do not', async () => {
    failedReview('ws-a', 1, 'Artifact still holds a placeholder token in a graded field')
    failedReview('ws-a', 2, 'A graded field in the artifact still holds a placeholder token')
    correction('ws-b', MISTAKE_A, OLD)
    correction('ws-b', MISTAKE_A2, RECENT)
    await lessons.runLessonsReview({ db: getDb(), now: NOW })
    const batches = lessons.listLessonBatches(getDb())
    expect(batches.map(b => b.workspace)).toEqual(['ws-a'])
    expect(batches[0].proposals[0].evidence.map(e => e.source)).toEqual(['failed_review', 'failed_review'])
  })
})

describe('a run with no repeats produces nothing', () => {
  it('writes no batch and no settings row', async () => {
    correction('ws-a', MISTAKE_A)
    learning('ws-a', 'Use the staging mailbox for outreach tests')
    const res = await lessons.runLessonsReview({ db: getDb(), now: NOW })
    expect(res.every(r => r.proposed === 0)).toBe(true)
    expect(lessons.listLessonBatches(getDb())).toEqual([])
    expect(lessonSettings()).toEqual([])
    expect((await call('GET', '/proposals')).json).toEqual({ batches: [] })
  })
})

describe('workspace separation', () => {
  it('one sighting in each of two workspaces is not a repeat', async () => {
    correction('ws-a', MISTAKE_A)
    correction('ws-b', MISTAKE_A2)
    await lessons.runLessonsReview({ db: getDb(), now: NOW })
    expect(lessons.listLessonBatches(getDb())).toEqual([])
  })

  it('each workspace gets its own batch with only its own rows, and Accept writes only its own rule log', async () => {
    correction('ws-a', MISTAKE_A)
    correction('ws-a', MISTAKE_A2)
    correction('ws-b', 'Always attach the invoice file when emailing the client billing contact')
    correction('ws-b', 'Attach the invoice file when you email the client billing contact')
    await lessons.runLessonsReview({ db: getDb(), now: NOW })
    const res = await call('GET', '/proposals')
    const batches = res.json.batches as Array<{ workspace: string; proposals: Array<{ id: string; rule: string; evidence: Array<{ card: number }> }> }>
    expect(batches.map(b => b.workspace)).toEqual(['ws-a', 'ws-b'])
    for (const b of batches) {
      expect(b.proposals).toHaveLength(1)
      expect(b.proposals[0].evidence.every(e => e.card === cards[b.workspace])).toBe(true)
    }
    expect((await call('GET', '/proposals?workspace=ws-b')).json.batches.map((b: { workspace: string }) => b.workspace)).toEqual(['ws-b'])
    // ws-a's proposal id does not exist in ws-b.
    expect((await call('POST', `/proposals/ws-b/${batches[0].proposals[0].id}/accept`)).status).toBe(404)
    const ok = await call('POST', `/proposals/ws-b/${batches[1].proposals[0].id}/accept`)
    expect(ok.status).toBe(200)
    expect(ruleTexts('ws-b')).toEqual([batches[1].proposals[0].rule])
    expect(ruleTexts('ws-a').filter(t => t === batches[1].proposals[0].rule)).toEqual([])
  })
})

describe('Accept and Dismiss', () => {
  async function onePending(ws = 'ws-a'): Promise<{ id: string; rule: string }> {
    correction(ws, 'Never post the weekly report before the totals are checked against the sheet')
    correction(ws, 'The weekly report was posted before the totals were checked against the sheet')
    await lessons.runLessonsReview({ db: getDb(), now: NOW })
    return lessons.listLessonBatches(getDb(), ws)[0].proposals[0]
  }

  it('Accept saves the rule through recordRule, authored as the admin who clicked', async () => {
    const p = await onePending()
    const before = ruleTexts('ws-a').length
    const res = await call('POST', `/proposals/ws-a/${p.id}/accept`)
    expect(res.status).toBe(200)
    const rule = effectiveRules('ws-a').effective.find(r => r.text === p.rule)
    expect(rule).toBeTruthy()
    expect(rule?.author).toBe('owner')
    expect(rule?.rank).toBe(1)
    expect(ruleTexts('ws-a')).toHaveLength(before + 1)
    expect(lessons.listLessonBatches(getDb(), 'ws-a')).toEqual([])
    // A second click finds nothing to accept and writes nothing more.
    expect((await call('POST', `/proposals/ws-a/${p.id}/accept`)).status).toBe(404)
    expect(ruleTexts('ws-a')).toHaveLength(before + 1)
  })

  it('Dismiss writes no rule, and the same mistake is not proposed again next week', async () => {
    const before = ruleTexts('ws-b')
    const p = await onePending('ws-b')
    const res = await call('POST', `/proposals/ws-b/${p.id}/dismiss`)
    expect(res.status).toBe(200)
    expect(ruleTexts('ws-b')).toEqual(before)
    expect(lessons.listLessonBatches(getDb(), 'ws-b')).toEqual([])
    const again = await lessons.runLessonsReview({ db: getDb(), now: NOW })
    expect(again.find(r => r.workspace === 'ws-b')).toMatchObject({ repeats: 1, proposed: 0 })
    expect(lessons.listLessonBatches(getDb(), 'ws-b')).toEqual([])
  })

  it('a member, an agent key and a session token cannot accept or dismiss', async () => {
    const p = await onePending()
    const before = ruleTexts('ws-a')
    expect((await call('POST', `/proposals/ws-a/${p.id}/accept`, { role: 'member' })).status).toBe(403)
    expect((await call('POST', `/proposals/ws-a/${p.id}/accept`, { bearer: agentKey })).status).toBe(403)
    expect((await call('POST', `/proposals/ws-a/${p.id}/dismiss`, { sessionToken: 'cc-fake-session-token' })).status).toBe(401)
    expect(ruleTexts('ws-a')).toEqual(before)
    expect(lessons.listLessonBatches(getDb(), 'ws-a')[0].proposals.map(x => x.id)).toEqual([p.id])
  })
})

describe('the switch and the weekly timer', () => {
  it('is off by default: a tick does nothing until an admin turns it on, then runs once a week', async () => {
    correction('ws-a', MISTAKE_A)
    correction('ws-a', MISTAKE_A2)
    expect((await call('GET', '')).json).toEqual({ enabled: false })
    expect(await lessons.lessonsReviewTick({ db: getDb(), now: NOW })).toBeNull()
    expect(lessons.listLessonBatches(getDb())).toEqual([])
    expect((await call('PUT', '', { role: 'member', body: { enabled: true } })).status).toBe(403)
    expect((await call('PUT', '', { body: { enabled: true } })).json).toEqual({ enabled: true })
    const ran = await lessons.lessonsReviewTick({ db: getDb(), now: NOW })
    expect(ran?.find(r => r.workspace === 'ws-a')?.proposed).toBe(1)
    // Not due again until 7 days later.
    expect(await lessons.lessonsReviewTick({ db: getDb(), now: new Date(NOW.getTime() + 6 * 86_400_000) })).toBeNull()
    expect(await lessons.lessonsReviewTick({ db: getDb(), now: new Date(NOW.getTime() + 7 * 86_400_000) })).not.toBeNull()
  })
})
