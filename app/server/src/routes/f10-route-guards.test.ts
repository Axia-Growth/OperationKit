import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// F10 (obj 902474) — route guards from the 2026-12-06 audit, over HTTP against
// the real routers and a temp DB:
//  - feed.ts honours objective_visibility='own', drops cancelled/deleted cards
//    and survives a bad metadata row;
//  - requireWorkspaceAccess answers 400 (not a TypeError 500) to ?workspace=a&workspace=b;
//  - meeting-queue approve refuses an item that is no longer pending.
const TMP_DB = path.join(os.tmpdir(), `cc-f10-guards-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-f10-guards'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: feedRouter } = await import('./feed.js')
const { default: meetingQueueRouter } = await import('./meeting-queue.js')
const { requireWorkspaceAccess } = await import('../middleware/workspace.js')
const { requireAuth } = await import('../middleware/auth.js')

const ADMIN_ID = 1
const OWN_MEMBER_ID = 2
const ALL_MEMBER_ID = 3
const WS = 'ws-f10'
const PROJECT = 'proj-f10'

let server: http.Server
let baseUrl: string

function cookieFor(id: number, role: 'admin' | 'member'): string {
  return `token=${jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
}
const ADMIN = cookieFor(ADMIN_ID, 'admin')
const OWN = cookieFor(OWN_MEMBER_ID, 'member')
const ALL = cookieFor(ALL_MEMBER_ID, 'member')

async function req(method: string, pathname: string, cookie: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

function card(title: string, createdBy: number, status = 'working', deleted = false): number {
  const r = getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, project, created_by, status, deleted_at)
     VALUES (?, 'general', ?, ?, ?, ?, ?)`,
  ).run(title, WS, PROJECT, createdBy, status, deleted ? new Date().toISOString() : null)
  return Number(r.lastInsertRowid)
}

function event(title: string, objectiveId: number | null, metadata: string | null = null): void {
  getDb().prepare(
    `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, metadata)
     VALUES (?, ?, ?, 'progress', ?, ?)`,
  ).run(PROJECT, WS, objectiveId, title, metadata)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN_ID, 'u1', 'admin')
  ins.run(OWN_MEMBER_ID, 'u2', 'member')
  ins.run(ALL_MEMBER_ID, 'u3', 'member')
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'own')`).run(OWN_MEMBER_ID, WS)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(ALL_MEMBER_ID, WS)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api', feedRouter)
  app.use('/api/meeting-queue', meetingQueueRouter)
  app.get('/ws-check', requireAuth, requireWorkspaceAccess, (_req, res) => { res.json({ ok: true }) })
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server has no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${suffix}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})

beforeEach(() => {
  const db = getDb()
  db.prepare('DELETE FROM activity_log').run()
  db.prepare('DELETE FROM objectives').run()
  db.prepare('DELETE FROM granola_action_items').run()
})

describe('GET /api/projects/:project/feed (F10)', () => {
  it("an 'own' member sees only their own cards and events; cancelled and deleted cards are gone", async () => {
    const mine = card('mine', OWN_MEMBER_ID)
    const theirs = card('theirs', ADMIN_ID)
    card('cancelled mine', OWN_MEMBER_ID, 'cancelled')
    card('deleted mine', OWN_MEMBER_ID, 'working', true)
    event('my event', mine)
    event('their event', theirs)
    event('workspace event', null)

    const r = await req('GET', `/api/projects/${PROJECT}/feed?workspace=${WS}`, OWN)
    expect(r.status).toBe(200)
    expect(r.json.active_objectives.map((o: any) => o.title)).toEqual(['mine'])
    expect(r.json.events.map((e: any) => e.title).sort()).toEqual(['my event', 'workspace event'])
    expect(r.json.stats.total_events).toBe(2)

    const live = await req('GET', `/api/projects/${PROJECT}/feed/live?workspace=${WS}&since=2000-01-01`, OWN)
    expect(live.json.map((e: any) => e.title).sort()).toEqual(['my event', 'workspace event'])
    const all = await req('GET', `/api/feed/all?workspace=${WS}`, OWN)
    expect(all.json.map((e: any) => e.title).sort()).toEqual(['my event', 'workspace event'])
  })

  it("an 'all' member and an admin see every live card in the workspace", async () => {
    card('mine', OWN_MEMBER_ID)
    card('theirs', ADMIN_ID, 'review')
    card('cancelled', ADMIN_ID, 'cancelled')
    for (const cookie of [ALL, ADMIN]) {
      const r = await req('GET', `/api/projects/${PROJECT}/feed?workspace=${WS}`, cookie)
      expect(r.status).toBe(200)
      expect(r.json.active_objectives.map((o: any) => o.title).sort()).toEqual(['mine', 'theirs'])
    }
  })

  it('a malformed metadata row comes back as null instead of a 500', async () => {
    event('bad metadata', null, '{not json')
    event('good metadata', null, '{"k":1}')
    for (const p of [`/api/projects/${PROJECT}/feed?workspace=${WS}`, `/api/feed/all?workspace=${WS}`]) {
      const r = await req('GET', p, ADMIN)
      expect(r.status).toBe(200)
      const events = (r.json.events ?? r.json) as any[]
      const byTitle = Object.fromEntries(events.map(e => [e.title, e.metadata]))
      expect(byTitle['bad metadata']).toBeNull()
      expect(byTitle['good metadata']).toEqual({ k: 1 })
    }
  })
})

describe('requireWorkspaceAccess with a repeated ?workspace= (F10)', () => {
  it('answers 400, not a TypeError 500', async () => {
    const r = await req('GET', `/ws-check?workspace=${WS}&workspace=other`, OWN)
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('invalid_workspace_param')
  })

  it('still lets a single member workspace through and refuses a foreign one', async () => {
    expect((await req('GET', `/ws-check?workspace=${WS}`, OWN)).status).toBe(200)
    expect((await req('GET', '/ws-check?workspace=elsewhere', OWN)).status).toBe(403)
    expect((await req('GET', '/ws-check', OWN)).status).toBe(200)
  })
})

describe('POST /api/meeting-queue/:id/approve (F10)', () => {
  function item(id: string, status: string): void {
    getDb().prepare(
      `INSERT INTO granola_action_items (id, status, title, description, workspace) VALUES (?, ?, 'Follow up', 'from a call', ?)`,
    ).run(id, status, WS)
  }
  const cardCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n

  it('files one card for a pending item; a replay is a 409 and files nothing', async () => {
    item('ai-1', 'pending-review')
    const first = await req('POST', '/api/meeting-queue/ai-1/approve', ADMIN)
    expect(first.status).toBe(201)
    expect(cardCount()).toBe(1)

    const replay = await req('POST', '/api/meeting-queue/ai-1/approve', ADMIN)
    expect(replay.status).toBe(409)
    expect(replay.json.code).toBe('not_pending')
    expect(cardCount()).toBe(1)
  })

  it('refuses to approve a dismissed item', async () => {
    item('ai-2', 'dismissed')
    const r = await req('POST', '/api/meeting-queue/ai-2/approve', ADMIN)
    expect(r.status).toBe(409)
    expect(r.json.status).toBe('dismissed')
    expect(cardCount()).toBe(0)
  })
})
