import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 905390 — the note a person writes when answering a decision has the chat
// message limit (8000 characters), over HTTP: 8000 is accepted, stored and
// returned in full and reaches the card's worker uncut; 8001 is refused with a
// plain message naming the limit, and nothing is recorded.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-note-limit-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-note-limit'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
const sessionState = vi.hoisted(() => ({ value: 'review' as 'working' | 'review' | 'dead' }))
vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp,
  getSessionState: () => sessionState.value,
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => sessionState.value,
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: internalRouter } = await import('./internal.js')
const { setDecisionAnswerer } = await import('../services/decision-answerer.js')
const { mintSessionToken } = await import('../lib/session-trust.js')

let server: http.Server
let base: string
let adminCookie: string

const briefing = {
  context: 'The weekly outreach batch is drafted and checked against the ICP. Sending is the last step before replies land.',
  question: 'Should we send the 40-lead batch today?',
  options: [
    { label: 'Send today', pros: ['Replies before the weekend'], cons: ['No second review'], next: 'I send it and report bounces in an hour.' },
    { label: 'Hold a day', pros: ['Time to test subject lines'], cons: ['Replies slip to Monday'], next: 'I draft 2 subject lines for you to pick.' },
  ],
  recommended: 'A',
  recommended_why: 'The lines match last month’s best performer.',
}

async function call(method: string, url: string, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

function card(status: string, extra: Record<string, unknown> = {}): number {
  const db = getDb()
  const r = db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', 'ws', 1, ?)`)
    .run(`Outreach batch ${Math.random().toString(36).slice(2, 7)}`, status)
  const id = Number(r.lastInsertRowid)
  for (const [k, v] of Object.entries(extra)) db.prepare(`UPDATE objectives SET ${k} = ? WHERE id = ?`).run(v, id)
  // The card's worker ran before, so a follow-up has a thread to resume.
  db.prepare(`INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES (?, ?, datetime('now','-1 hour'), datetime('now','-50 minutes'))`)
    .run(`cc-${id}-1`, id)
  return id
}

function token(objectiveId: number): Record<string, string> {
  return { 'X-CC-Session-Token': mintSessionToken({ objectiveId, workspace: 'ws', actingUserId: 1 }) }
}

async function raise(objectiveId: number, body: Record<string, unknown> = briefing) {
  return call('POST', '/api/decisions', { headers: token(objectiveId), body: { objective_id: objectiveId, ...body } })
}

const status = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
const tick = () => new Promise(r => setTimeout(r, 15))

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (2, 'sam', 'x', 'member')`).run()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/decisions', decisionsRouter)
  app.use('/api/objectives', objectivesRouter)
  app.use('/api/internal', internalRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  const secret = process.env.JWT_SECRET as string
  adminCookie = `token=${jwt.sign({ id: 1, username: 'operator', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  setDecisionAnswerer(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
  sessionState.value = 'review'
})

const { CHAT_MESSAGE_MAX_CHARS, DECISION_LIMITS, decisionNoteTooLong } = await import('@operationkit/shared')
const { recordChoice, DecisionError } = await import('../services/decisions.js')

/** A note of exactly `n` characters with no repeated run, so a cut anywhere would show. */
function noteOf(n: number): string {
  let s = ''
  for (let i = 0; s.length < n; i++) s += `w${i} `
  return s.slice(0, n - 1) + '!'
}

const storedNote = (id: number) => (getDb().prepare('SELECT decision_note FROM decisions WHERE id = ?').get(id) as { decision_note: string | null }).decision_note

describe('decision note limit = the chat message limit', () => {
  it('is one number: 8000, shared with chat messages', () => {
    expect(CHAT_MESSAGE_MAX_CHARS).toBe(8000)
    expect(DECISION_LIMITS.noteMax).toBe(CHAT_MESSAGE_MAX_CHARS)
    expect(DECISION_LIMITS.ownAnswerMax).toBe(CHAT_MESSAGE_MAX_CHARS)
    expect(decisionNoteTooLong(noteOf(8000))).toBeNull()
    expect(decisionNoteTooLong(noteOf(8001))).toMatch(/8,000 characters \(8000\)/)
    // Outer whitespace is trimmed before storing, so it does not count.
    expect(decisionNoteTooLong(`  ${noteOf(8000)}\n`)).toBeNull()
  })

  it('an 8000-character note is accepted, stored in full, returned by the API and sent to the worker uncut', async () => {
    const id = card('review')
    const d = (await raise(id)).json.decision
    const note = noteOf(8000)
    expect(note.length).toBe(8000)
    const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'B', note } })
    expect(r.status).toBe(200)
    expect(r.json.decision.decision_note).toBe(note)
    expect(r.json.decision.decision_note.length).toBe(8000)
    expect(storedNote(d.id)).toBe(note)
    // What the card page reads.
    const list = await call('GET', `/api/decisions?objective_id=${id}`, { cookie: adminCookie })
    expect(list.json.decisions.find((x: { id: number }) => x.id === d.id).decision_note).toBe(note)
    // What the card's worker gets.
    await tick()
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
    const [, text] = sendFollowUp.mock.calls[0] as unknown as [string, string]
    expect(text).toContain(`Note from the owner: ${note}`)
  })

  it('an 8001-character note is refused with a plain message naming the 8000 limit; nothing is recorded', async () => {
    const id = card('review')
    const d = (await raise(id)).json.decision
    const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'B', note: noteOf(8001) } })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('note_too_long')
    expect(r.json.max).toBe(8000)
    expect(r.json.error).toBe('Your note is too long: 8,001 characters. The limit is 8,000 characters (8000). Shorten it and send again.')
    const row = getDb().prepare('SELECT state, chosen, decision_note FROM decisions WHERE id = ?').get(d.id)
    expect(row).toEqual({ state: 'open', chosen: null, decision_note: null })
    expect(status(id)).toBe('review')
    await tick()
    expect(sendFollowUp).not.toHaveBeenCalled()
    // The same decision can still be answered with a note that fits.
    const ok = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'B', note: noteOf(8000) } })
    expect(ok.status).toBe(200)
  })

  it('an own answer has the same limit: 8000 stored in full and sent uncut, 8001 refused', async () => {
    const id = card('review')
    const d = (await raise(id)).json.decision
    const over = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'own', answer: noteOf(8001) } })
    expect(over.status).toBe(400)
    expect(over.json.code).toBe('note_too_long')
    expect(over.json.error).toMatch(/limit is 8,000 characters/)
    expect(storedNote(d.id)).toBeNull()
    const answer = noteOf(8000)
    const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'own', answer } })
    expect(r.status).toBe(200)
    expect(r.json.decision.decision_note).toBe(answer)
    expect(storedNote(d.id)).toBe(answer)
    await tick()
    const [, text] = sendFollowUp.mock.calls[0] as unknown as [string, string]
    expect(text).toContain(answer)
  })

  it('a note of 1001 to 2001 characters is no longer cut (the old 1000 / 2000 limits)', async () => {
    for (const n of [1001, 2001]) {
      const id = card('review')
      const d = (await raise(id)).json.decision
      const note = noteOf(n)
      const r = await call('POST', `/api/decisions/${d.id}/decide`, { cookie: adminCookie, body: { choice: 'A', note } })
      expect(r.status).toBe(200)
      expect(storedNote(d.id)).toBe(note)
    }
  })

  it('the storage layer refuses too: recordChoice never cuts a note', async () => {
    const id = card('review')
    const d = (await raise(id)).json.decision
    let err: unknown
    try { recordChoice(getDb(), d.id, { choice: 'A', by: 'operator', note: noteOf(8001) }) } catch (e) { err = e }
    expect(err).toBeInstanceOf(DecisionError)
    expect((err as InstanceType<typeof DecisionError>).status).toBe(400)
    expect((err as Error).message).toMatch(/limit is 8,000 characters/)
    expect(storedNote(d.id)).toBeNull()
  })
})
