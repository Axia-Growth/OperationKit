import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// obj 904725 (loop L-47) — the structured merge hold's lift route.
//   GET /api/objectives/:id/merge-hold reads the state + audit trail.
//   POST /api/objectives/:id/merge-hold/lift only a person signed in to the
//   web app (admin, or the card's owner) may lift the hold. An agent key, a
//   legacy API key and a card session token (CC_SESSION_TOKEN) are all refused.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-merge-hold-route-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-merge-hold-route'
process.env.TRANSCRIPT_DIR = TMP

// Nothing here opens a terminal; keep the native module out of the import graph.
vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { getDb, initDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { setMergeHold } = await import('../services/merge-hold.js')
const { mintSessionToken } = await import('../lib/session-trust.js')

const ADMIN = 1
const MEMBER = 2
let server: http.Server
let baseUrl: string
let card: number
let memberKey: string
let sessionToken: string

const cookieFor = (id: number, username: string, role: string) =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function call(p: string, auth: Record<string, string>, init: RequestInit = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/objectives${p}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...auth, ...(init.headers || {}) },
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'member', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ws-a', 'member', 'all')`).run(MEMBER)
  card = Number(db.prepare(
    "INSERT INTO objectives (title, workspace, created_by, status, effort) VALUES ('held card', 'ws-a', ?, 'review', 'normal')",
  ).run(MEMBER).lastInsertRowid)
  setMergeHold(db, card, { actor: 'bot:operation-kit-dev', actorKind: 'bot' }, 'PR only')
  memberKey = issueApiKey(MEMBER).token
  sessionToken = mintSessionToken({ objectiveId: card, workspace: 'ws-a', actingUserId: MEMBER })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('GET /api/objectives/:id/merge-hold', () => {
  it('shows who set it, when, why, and the audit trail', async () => {
    const r = await call(`/${card}/merge-hold`, { Cookie: cookieFor(MEMBER, 'member', 'member') })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ merge_hold: true, merge_hold_set_by: 'bot:operation-kit-dev', merge_hold_note: 'PR only' })
    expect(r.json.audit).toMatchObject([{ action: 'set', actor: 'bot:operation-kit-dev', actor_kind: 'bot' }])
  })
})

describe('POST /api/objectives/:id/merge-hold/lift', () => {
  it('refuses an agent key — never a bot', async () => {
    const r = await call(`/${card}/merge-hold/lift`, { Authorization: `Bearer ${memberKey}` }, { method: 'POST' })
    expect(r.status).toBe(403)
    expect((await call(`/${card}/merge-hold`, { Cookie: cookieFor(ADMIN, 'admin', 'admin') })).json.merge_hold).toBe(true)
  })

  it('refuses a card session token — never a card worker (this route only accepts a cookie or a Bearer key, so a CC_SESSION_TOKEN is not even recognized)', async () => {
    const r1 = await call(`/${card}/merge-hold/lift`, { 'X-CC-Session-Token': sessionToken }, { method: 'POST' })
    expect(r1.status).toBe(401)
    const r2 = await call(`/${card}/merge-hold/lift`, { Authorization: `Bearer ${sessionToken}` }, { method: 'POST' })
    expect(r2.status).toBe(401)
    expect((await call(`/${card}/merge-hold`, { Cookie: cookieFor(ADMIN, 'admin', 'admin') })).json.merge_hold).toBe(true)
  })

  it('an admin signed in to the web app can lift it, and it is audited', async () => {
    const r = await call(`/${card}/merge-hold/lift`, { Cookie: cookieFor(ADMIN, 'admin', 'admin') }, { method: 'POST' })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ merge_hold: false, lifted_by: 'admin' })
    const state = await call(`/${card}/merge-hold`, { Cookie: cookieFor(ADMIN, 'admin', 'admin') })
    expect(state.json).toMatchObject({ merge_hold: false, merge_hold_lifted_by: 'admin' })
    expect(state.json.audit).toMatchObject([{ action: 'lifted', actor: 'admin', actor_kind: 'admin' }, { action: 'set' }])
  })

  it('lifting an already-lifted card is refused (409 not_held)', async () => {
    const r = await call(`/${card}/merge-hold/lift`, { Cookie: cookieFor(ADMIN, 'admin', 'admin') }, { method: 'POST' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('not_held')
  })
})
