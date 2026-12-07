import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// Neon audit N4: PUT /api/objectives/:id must apply POST's destination
// workspace membership check when a card is MOVED. Exercised over HTTP
// against the real objectives router with a temp DB.
const TMP_DB = path.join(os.tmpdir(), `cc-put-ws-move-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-put-ws-move'

// objectives.js reaches node-pty through the session/ws import graph; mock it
// like every sibling route spec so the suite loads without the native module.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { checkWorkspaceMoveAllowed } = await import('./objectives-crud.js')

const ADMIN_ID = 1
const MEMBER_ID = 2
const HOME_WS = 'ws-home'
const ALLOWED_WS = 'ws-allowed'
const FORBIDDEN_WS = 'ws-forbidden'
const AGENT = 'general'

let server: http.Server
let baseUrl: string

function token(role: 'admin' | 'member'): string {
  const id = role === 'admin' ? ADMIN_ID : MEMBER_ID
  return jwt.sign({ id, username: role, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function put(role: 'admin' | 'member', id: number, body: unknown) {
  const res = await fetch(`${baseUrl}/api/objectives/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: `token=${token(role)}` },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() as Record<string, unknown> }
}

function seedCard(workspace = HOME_WS): number {
  const r = getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status)
     VALUES ('card', ?, ?, ?, 'queue')`,
  ).run(AGENT, workspace, MEMBER_ID)
  return Number(r.lastInsertRowid)
}

function workspaceOf(id: number): string {
  return (getDb().prepare('SELECT workspace FROM objectives WHERE id = ?').get(id) as { workspace: string }).workspace
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN_ID, 'admin', 'admin')
  ins.run(MEMBER_ID, 'member', 'member')
  // The member belongs to HOME and ALLOWED, never FORBIDDEN.
  const mem = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`)
  mem.run(MEMBER_ID, HOME_WS)
  mem.run(MEMBER_ID, ALLOWED_WS)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server has no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch {}
  for (const suffix of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${suffix}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})

beforeEach(() => {
  getDb().prepare('DELETE FROM objectives').run()
})

describe('PUT /api/objectives/:id — destination workspace membership (Neon N4)', () => {
  it('REJECTS a non-admin moving their card into a workspace they are not a member of (403, nothing written)', async () => {
    const id = seedCard()
    const { status, json } = await put('member', id, { workspace: FORBIDDEN_WS, title: 'renamed' })
    expect(status).toBe(403)
    expect(String(json.error)).toBe(`No access to workspace '${FORBIDDEN_WS}'`)
    expect(workspaceOf(id)).toBe(HOME_WS)
    const row = getDb().prepare('SELECT title FROM objectives WHERE id = ?').get(id) as { title: string }
    expect(row.title).toBe('card') // the whole request was refused, not just the move
  })

  it('ALLOWS a non-admin moving their card into a workspace they ARE a member of', async () => {
    const id = seedCard()
    const { status, json } = await put('member', id, { workspace: ALLOWED_WS })
    expect(status, JSON.stringify(json)).toBe(200)
    expect(workspaceOf(id)).toBe(ALLOWED_WS)
  })

  it('does not re-check an unchanged workspace (edit dialog re-sends it on every save)', async () => {
    // A card the member owns sitting in a workspace they are not (or no longer)
    // a member of must stay editable when the workspace is merely re-sent.
    const id = seedCard(FORBIDDEN_WS)
    const { status, json } = await put('member', id, { workspace: FORBIDDEN_WS, title: 'edited' })
    expect(status, JSON.stringify(json)).toBe(200)
    expect(workspaceOf(id)).toBe(FORBIDDEN_WS)
  })

  it('an edit that omits workspace is unaffected', async () => {
    const id = seedCard()
    const { status } = await put('member', id, { title: 'just a title' })
    expect(status).toBe(200)
    expect(workspaceOf(id)).toBe(HOME_WS)
  })

  it('admins keep current behaviour: may move into a workspace they hold no membership row for', async () => {
    const id = seedCard()
    const { status, json } = await put('admin', id, { workspace: FORBIDDEN_WS })
    expect(status, JSON.stringify(json)).toBe(200)
    expect(workspaceOf(id)).toBe(FORBIDDEN_WS)
  })
})

describe('checkWorkspaceMoveAllowed (unit)', () => {
  const member = { id: MEMBER_ID, role: 'member' }
  it('passes admins, absent/null workspace and unchanged workspace', () => {
    expect(checkWorkspaceMoveAllowed({ id: ADMIN_ID, role: 'admin' }, HOME_WS, FORBIDDEN_WS)).toBeNull()
    expect(checkWorkspaceMoveAllowed(member, HOME_WS, undefined)).toBeNull()
    expect(checkWorkspaceMoveAllowed(member, HOME_WS, null)).toBeNull()
    expect(checkWorkspaceMoveAllowed(member, FORBIDDEN_WS, FORBIDDEN_WS)).toBeNull()
  })
  it('allows a member destination and refuses a non-member one (incl. empty string)', () => {
    expect(checkWorkspaceMoveAllowed(member, HOME_WS, ALLOWED_WS)).toBeNull()
    expect(checkWorkspaceMoveAllowed(member, HOME_WS, FORBIDDEN_WS)).toMatch(/No access/)
    expect(checkWorkspaceMoveAllowed(member, HOME_WS, '')).toMatch(/No access/)
  })
})

// F10 (obj 902474): a move that does not send project_id used to keep the OLD
// workspace's project on the card, linking it across the workspace wall.
describe('PUT /api/objectives/:id — project_id on a workspace move (F10)', () => {
  function seedProject(id: number, workspace: string): void {
    getDb().prepare('INSERT OR IGNORE INTO projects (id, workspace, name) VALUES (?, ?, ?)').run(id, workspace, `p${id}`)
  }
  function projectIdOf(id: number): number | null {
    return (getDb().prepare('SELECT project_id FROM objectives WHERE id = ?').get(id) as { project_id: number | null }).project_id
  }

  it('clears a project from the old workspace when the card moves without project_id', async () => {
    seedProject(9101, HOME_WS)
    const id = seedCard()
    getDb().prepare('UPDATE objectives SET project_id = 9101 WHERE id = ?').run(id)
    const { status, json } = await put('member', id, { workspace: ALLOWED_WS })
    expect(status, JSON.stringify(json)).toBe(200)
    expect(workspaceOf(id)).toBe(ALLOWED_WS)
    expect(projectIdOf(id)).toBeNull()
  })

  it('keeps project_id on an edit that does not move the card', async () => {
    seedProject(9101, HOME_WS)
    const id = seedCard()
    getDb().prepare('UPDATE objectives SET project_id = 9101 WHERE id = ?').run(id)
    const { status } = await put('member', id, { workspace: HOME_WS, title: 'same place' })
    expect(status).toBe(200)
    expect(projectIdOf(id)).toBe(9101)
  })

  it('a move that names a destination project uses it', async () => {
    seedProject(9101, HOME_WS)
    seedProject(9102, ALLOWED_WS)
    const id = seedCard()
    getDb().prepare('UPDATE objectives SET project_id = 9101 WHERE id = ?').run(id)
    const { status } = await put('member', id, { workspace: ALLOWED_WS, project_id: 9102 })
    expect(status).toBe(200)
    expect(projectIdOf(id)).toBe(9102)
  })
})
