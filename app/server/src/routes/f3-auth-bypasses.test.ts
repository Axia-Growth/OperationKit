/**
 * Audit F3 (obj 902467, from the Neon audit on card #902453): five auth,
 * impersonation and token-scope bypasses, each proven closed against the REAL
 * routers behind the real agentKeyGuard / internalApiGate, in index.ts order,
 * on a throwaway DB.
 *
 *   (a) non-admin bulk-triage reassign to an admin               → 403
 *   (b) OBJECTIVES_API_TOKEN on GET /api/internal/objectives      → 403 (create still works)
 *   (c) board:write-only key on /decisions/:reviewId/resolve      → 403
 *   (d) GET /api/agent/seats with a valid agent key               → 200 (was 403 off_surface)
 *   (e) workspace-scoped admin key on /api/briefing/briefing        → only its own workspaces
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const STAMP = `${process.pid}-${Date.now()}`
const TMP_DB = path.join(os.tmpdir(), `cc-f3-auth-${STAMP}.db`)
const TMP_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), `cc-f3-vault-`))
const OBJ_TOKEN = 'f3-objectives-token-9b1c4e7d2a'
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-f3-auth-bypasses-xxxx'
process.env.OBJECTIVES_API_TOKEN = OBJ_TOKEN
process.env.SECOND_BRAIN_ROOT = TMP_VAULT

const { initDb, getDb } = await import('../db/index.js')
const { seedLegacyWorkspaces } = await import('../__fixtures__/legacy-workspaces.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: agentControlRouter } = await import('./agent-control.js')
const { default: briefingRouter } = await import('./briefing.js')
const { default: boardTriageRouter } = await import('./board-triage.js')
const { default: internalRouter } = await import('./internal.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { internalApiGate } = await import('../middleware/internal-api-gate.js')
const { resolveBoardPrincipal } = await import('../middleware/internal-board-auth.js')
const { createAgentKey } = await import('../lib/agent-keys.js')

const ADMIN_ID = 1
const MEMBER_ID = 2
const OUTSIDER_ID = 3
const WS = 'example'
const OTHER_WS = 'example2'
const REMOTE_IP = '203.0.113.9' // TEST-NET-3: never loopback

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

let server: http.Server
let baseUrl: string

const cookieFor = (id: number, username: string, role: string) =>
  `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function call(
  method: string,
  p: string,
  opts: { bearer?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...opts.headers }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  if (opts.cookie) headers.Cookie = opts.cookie
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: unknown = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json: json as Loose }
}

function mint(label: string, scopes: string[], workspaces: string[] | null): string {
  const r = createAgentKey({ id: ADMIN_ID, role: 'admin' }, { label, scopes, workspaces })
  if (!r.ok) throw new Error(r.error)
  return r.key.token
}

function seed(workspace: string, status: string, title: string, createdBy = ADMIN_ID): number {
  const r = getDb()
    .prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'cto', ?, ?, ?)`)
    .run(title, workspace, createdBy, status)
  return Number(r.lastInsertRowid)
}

function writeTask(ws: string, title: string) {
  const dir = path.join(TMP_VAULT, 'workspaces', ws, 'tasks')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${title}.md`), `---\ntitle: ${title}\nstatus: todo\n---\nbody\n`)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  await seedLegacyWorkspaces(getDb())
  const db = getDb()
  const addUser = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  addUser.run(ADMIN_ID, 'operator', 'admin')
  addUser.run(MEMBER_ID, 'member', 'member')
  addUser.run(OUTSIDER_ID, 'outsider', 'member')
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(MEMBER_ID, WS)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(OUTSIDER_ID, OTHER_WS)

  writeTask(WS, 'f3-own-loop')
  writeTask(OTHER_WS, 'f3-foreign-loop')

  const app = express()
  app.set('trust proxy', true) // X-Forwarded-For decides "remote", as in index.ts
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/board-triage', boardTriageRouter)
  app.use('/api/briefing', briefingRouter)
  app.use('/api/agent', agentControlRouter)
  app.use('/api/objectives', objectivesRouter)
  app.use('/api/internal', internalApiGate)
  app.use('/api/internal', internalRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${s}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
  fs.rmSync(TMP_VAULT, { recursive: true, force: true })
  delete process.env.OBJECTIVES_API_TOKEN
  delete process.env.SECOND_BRAIN_ROOT
})

describe('(a) bulk-triage reassign cannot impersonate', () => {
  const member = () => cookieFor(MEMBER_ID, 'member', 'member')
  const admin = () => cookieFor(ADMIN_ID, 'operator', 'admin')

  it('a non-admin reassigning their own card to an admin gets 403, and the card is untouched', async () => {
    const id = seed(WS, 'review', 'f3 member card', MEMBER_ID)
    const r = await call('POST', '/api/board-triage/batches', {
      cookie: member(),
      body: { action: 'reassign', objective_ids: [id], assigned_user_ids: [ADMIN_ID] },
    })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('assignee_not_allowed')
    const row = getDb().prepare('SELECT assigned_user_id FROM objectives WHERE id = ?').get(id) as { assigned_user_id: number | null }
    expect(row.assigned_user_id).toBeNull()
    const assignees = getDb().prepare('SELECT COUNT(*) AS n FROM objective_assignees WHERE objective_id = ?').get(id) as { n: number }
    expect(assignees.n).toBe(0)
    // No batch row either: refused before the first write.
    const batches = getDb().prepare('SELECT COUNT(*) AS n FROM board_triage_batches WHERE actor_user_id = ?').get(MEMBER_ID) as { n: number }
    expect(batches.n).toBe(0)
  })

  it('the dry run is refused the same way (it must never promise what the real run refuses)', async () => {
    const id = seed(WS, 'review', 'f3 member dry', MEMBER_ID)
    const r = await call('POST', '/api/board-triage/batches', {
      cookie: member(),
      body: { action: 'reassign', objective_ids: [id], assigned_user_ids: [ADMIN_ID], dry_run: true },
    })
    expect(r.status).toBe(403)
  })

  it('a non-admin may still assign their own card to themselves', async () => {
    const id = seed(WS, 'review', 'f3 member self', MEMBER_ID)
    const r = await call('POST', '/api/board-triage/batches', {
      cookie: member(),
      body: { action: 'reassign', objective_ids: [id], assigned_user_ids: [MEMBER_ID] },
    })
    expect(r.status).toBe(200)
    expect(r.json.items[0].result).toBe('ok')
  })

  it('even an admin cannot hand a card to a person outside its workspace (skipped, card untouched)', async () => {
    const id = seed(WS, 'review', 'f3 admin to outsider')
    const r = await call('POST', '/api/board-triage/batches', {
      cookie: admin(),
      body: { action: 'reassign', objective_ids: [id], assigned_user_ids: [OUTSIDER_ID] },
    })
    expect(r.status).toBe(200)
    expect(r.json.items[0].result).toBe('skipped')
    expect(r.json.items[0].error).toMatch(/not a member of workspace 'example'/)
    const row = getDb().prepare('SELECT assigned_user_id FROM objectives WHERE id = ?').get(id) as { assigned_user_id: number | null }
    expect(row.assigned_user_id).toBeNull()
  })

  it('an admin can hand a card to a member of its workspace', async () => {
    const id = seed(WS, 'review', 'f3 admin to member')
    const r = await call('POST', '/api/board-triage/batches', {
      cookie: admin(),
      body: { action: 'reassign', objective_ids: [id], assigned_user_ids: [MEMBER_ID] },
    })
    expect(r.status).toBe(200)
    expect(r.json.items[0].result).toBe('ok')
    const row = getDb().prepare('SELECT assigned_user_id FROM objectives WHERE id = ?').get(id) as { assigned_user_id: number | null }
    expect(row.assigned_user_id).toBe(MEMBER_ID)
  })
})

describe('(b) OBJECTIVES_API_TOKEN is create-only', () => {
  const remote = { 'X-Forwarded-For': REMOTE_IP }

  it('a remote caller with the token gets 403 on GET /api/internal/objectives', async () => {
    seed(OTHER_WS, 'working', 'f3 internal read target')
    const r = await call('GET', '/api/internal/objectives?fields=minimal', { bearer: OBJ_TOKEN, headers: remote })
    expect(r.status).toBe(403)
    expect(Array.isArray(r.json)).toBe(false)
  })

  it('…and on a single card read and the strategies list', async () => {
    const id = seed(WS, 'working', 'f3 internal single')
    expect((await call('GET', `/api/internal/objectives/${id}`, { bearer: OBJ_TOKEN, headers: remote })).status).toBe(403)
    expect((await call('GET', '/api/internal/strategies', { bearer: OBJ_TOKEN, headers: remote })).status).toBe(403)
  })

  it('the board principal resolver never makes the token a board-wide server principal', () => {
    const req = {
      method: 'GET',
      baseUrl: '/api/internal',
      path: '/objectives',
      ip: REMOTE_IP,
      socket: { remoteAddress: REMOTE_IP },
      header: (n: string) => (n.toLowerCase() === 'authorization' ? `Bearer ${OBJ_TOKEN}` : undefined),
      headers: { authorization: `Bearer ${OBJ_TOKEN}` },
    } as Loose
    const out = resolveBoardPrincipal(req)
    expect(out.ok).toBe(false)
  })

  it('the token still creates cards cross-host on POST /api/internal/objectives', async () => {
    const r = await call('POST', '/api/internal/objectives', {
      bearer: OBJ_TOKEN,
      headers: remote,
      body: [{ title: 'f3 cross-host create', workspace: WS, agent_context: 'cto' }],
    })
    expect(r.status).toBe(201)
  })

  it('a remote caller with no token is still refused on the create route', async () => {
    const r = await call('POST', '/api/internal/objectives', {
      headers: remote,
      body: [{ title: 'f3 no token', workspace: WS, agent_context: 'cto' }],
    })
    expect(r.status).toBe(403)
  })
})

describe('(c) Stage-0 strategy decision resolve needs board:decide or a browser person', () => {
  it('the guard maps the route to board:decide (not the board:write catch-all)', () => {
    expect(requiredScope('POST', '/api/objectives/12/decisions/34/resolve', {})).toEqual({ kind: 'scope', scope: 'board:decide' })
  })

  it('a board:write-only key gets 403 and nothing is resolved', async () => {
    const id = seed(WS, 'review', 'f3 strategy')
    const key = mint('f3-write-only', ['board:read', 'board:write'], null)
    const r = await call('POST', `/api/objectives/${id}/decisions/999/resolve`, { bearer: key, body: { choice: 'approve' } })
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.json)).toMatch(/board:decide/)
    const row = getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }
    expect(row.status).toBe('review')
  })

  it('a Bearer JWT (not the browser cookie) is refused by the route itself', async () => {
    const id = seed(WS, 'review', 'f3 strategy bearer')
    const bearer = jwt.sign({ id: ADMIN_ID, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
    const r = await call('POST', `/api/objectives/${id}/decisions/999/resolve`, { bearer, body: { choice: 'approve' } })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('decide_scope_required')
  })

  it('a key holding board:decide, and a browser admin, get past auth (404: no such decision)', async () => {
    const id = seed(WS, 'review', 'f3 strategy ok')
    const key = mint('f3-decide', ['board:read', 'board:write', 'board:decide'], null)
    const k = await call('POST', `/api/objectives/${id}/decisions/999/resolve`, { bearer: key, body: { choice: 'approve' } })
    expect(k.status).toBe(404)
    const c = await call('POST', `/api/objectives/${id}/decisions/999/resolve`, {
      cookie: cookieFor(ADMIN_ID, 'operator', 'admin'),
      body: { choice: 'approve' },
    })
    expect(c.status).toBe(404)
  })
})

describe('(d) GET /api/agent/seats is on the agent surface', () => {
  it('a valid board:read key gets 200 with the documented shape', async () => {
    const key = mint('f3-seats', ['board:read'], null)
    const r = await call('GET', '/api/agent/seats', { bearer: key })
    expect(r.status).toBe(200)
    expect(Array.isArray(r.json.engines)).toBe(true)
    expect(Array.isArray(r.json.seats)).toBe(true)
  })

  it('it needs board:read, like the other control feeds', () => {
    expect(requiredScope('GET', '/api/agent/seats', undefined)).toEqual({ kind: 'scope', scope: 'board:read' })
  })
})

describe('(e) /api/briefing/briefing honours a workspace-scoped admin key', () => {
  it('a key scoped to one workspace sees only that workspace in rows AND open loops', async () => {
    const own = seed(WS, 'working', 'f3 assistant own')
    const foreign = seed(OTHER_WS, 'working', 'f3 assistant foreign')
    const key = mint('f3-assistant-scoped', ['board:read'], [WS])
    const r = await call('GET', '/api/briefing/briefing', { bearer: key })
    expect(r.status).toBe(200)
    const ids = r.json.board.inProgress.map((x: { id: number }) => x.id)
    expect(ids).toContain(own)
    expect(ids).not.toContain(foreign)
    for (const row of [...r.json.board.inProgress, ...r.json.board.blocked, ...r.json.board.needsReview]) {
      expect(row.workspace).toBe(WS)
    }
    expect(r.json.openLoops).toContain('f3-own-loop')
    expect(r.json.openLoops).not.toContain('f3-foreign-loop')
    expect(r.json.openLoops).not.toContain(OTHER_WS)
  })

  it('an unscoped admin key, and the admin in the browser, still see every workspace', async () => {
    const key = mint('f3-assistant-all', ['board:read'], null)
    for (const r of [
      await call('GET', '/api/briefing/briefing', { bearer: key }),
      await call('GET', '/api/briefing/briefing', { cookie: cookieFor(ADMIN_ID, 'operator', 'admin') }),
    ]) {
      expect(r.status).toBe(200)
      expect(r.json.openLoops).toContain('f3-own-loop')
      expect(r.json.openLoops).toContain('f3-foreign-loop')
      const ws = new Set(r.json.board.inProgress.map((x: { workspace: string }) => x.workspace))
      expect(ws.has(WS) && ws.has(OTHER_WS)).toBe(true)
    }
  })
})

describe('agentKeyGuard body guard', () => {
  // Regression guard: express.json() normally leaves {} here, so this passed before
  // the fix too; the guard itself now also refuses an undefined / non-object body.
  it('a single-workspace key POSTing /api/objectives with no JSON body gets a 4xx, not a 500', async () => {
    const key = mint('f3-nobody', ['board:read', 'board:write'], [WS])
    const res = await fetch(`${baseUrl}/api/objectives`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } })
    expect(res.status).toBeLessThan(500)
    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})
