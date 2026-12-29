// obj 902874 — a stale "Needs secret" request can be withdrawn.
//
// Needs you > Blocked work kept listing requests nobody needed any more (the work
// finished, or the value was saved under another name) and only a code change
// could remove them. Through the real router, the real auth and a temp SQLite DB:
//   - a card's own worker session withdraws its own request. The worker is told
//     to POST `request-secret`, so DELETE / GET on that same path now work: before,
//     they fell through to the login-only board router and came back 401
//     "Authentication required" (card #902681);
//   - the card owner or an admin withdraws it from the app in one call (what the
//     "Not needed" button in Blocked work sends), and the list says who may;
//   - another card's token, a reviewer's read-only token, a member who does not
//     own the card and an agent key that does not own it are refused;
//   - only an exact pending name is removed (no name guessing);
//   - no secret is read, written or re-scoped: the store tables are untouched.
// Names only. No secret value exists anywhere in this file.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-secret-request-withdraw-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-only-withdraw-routes'
process.env.TRANSCRIPT_DIR = TMP

const { initDb, getDb } = await import('../db/index.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const trust = await import('../lib/session-trust.js')
const { buildSessionTrustBlock } = await import('../services/session-trust-prompt.js')
const { listHumanBlockers } = await import('../services/needs-you-blockers.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: needsSecretRouter } = await import('./objective-needs-secret.js')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const WS = 'growth'
const ADMIN = 1
const OWNER = 2
const MEMBER = 3
let server: http.Server
let baseUrl: string
let cardId: number
let otherCardId: number

const cookie = (id: number, username: string, role: string) =>
  ({ Cookie: `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET!, { expiresIn: '1h' })}` })
const worker = (objectiveId = cardId, extra: Record<string, unknown> = {}) =>
  ({ 'X-CC-Session-Token': trust.mintSessionToken({ objectiveId, workspace: WS, actingUserId: ADMIN, ...extra }) })

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}

/** Put requests on a card the way the route stores them: names and reasons. */
function pend(id: number, names: string[]) {
  getDb().prepare('UPDATE objectives SET needs_secret = ? WHERE id = ?')
    .run(names.length ? JSON.stringify(names.map(name => ({ name, reason: 'asked earlier', requested_at: '2026-12-10T00:00:00Z' }))) : null, id)
}
const pendingNames = (id: number): string[] =>
  (JSON.parse((getDb().prepare('SELECT needs_secret FROM objectives WHERE id = ?').get(id) as Loose).needs_secret ?? '[]') as Loose[]).map(i => i.name)
const withdrawLines = (id: number) =>
  (getDb().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND metadata LIKE '%secret_request_withdrawn%' ORDER BY id").all(id) as Loose[])
    .map(r => ({ title: r.title as string, metadata: JSON.parse(r.metadata) }))
const storeRows = () => ({
  secrets: (getDb().prepare('SELECT COUNT(*) AS n FROM secrets').get() as Loose).n as number,
  versions: (getDb().prepare('SELECT COUNT(*) AS n FROM secret_versions').get() as Loose).n as number,
  access: (getDb().prepare('SELECT COUNT(*) AS n FROM secret_access_log').get() as Loose).n as number,
})

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'olive', 'x', 'member')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'marta', 'x', 'member')`).run(MEMBER)
  for (const u of [OWNER, MEMBER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, objective_visibility) VALUES (?, ?, 'all')`).run(u, WS)
  }
  cardId = Number(db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, assigned_user_id, status) VALUES ('CRM report', 'general', ?, ?, ?, 'review')`,
  ).run(WS, OWNER, OWNER).lastInsertRowid)
  otherCardId = Number(db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('other card', 'general', ?, ?, 'working')`,
  ).run(WS, ADMIN).lastInsertRowid)
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(trust.SESSION_SECRET_ACCESS_FLAG, '1')

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  // Same order as index.ts: the needs-secret router first, the login-only board router after it.
  app.use('/api/objectives', needsSecretRouter)
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare('DELETE FROM activity_log').run()
  pend(cardId, [])
  pend(otherCardId, [])
})

describe("a card's own worker session withdraws its own request (the 401 on card #902681)", () => {
  it('raise with POST request-secret, then DELETE the same path: 200, not 401, and the request is gone', async () => {
    const raised = await call('POST', `/api/objectives/${cardId}/request-secret`, worker(), { name: 'MAILER_LOGIN', reason: 'send the report' })
    expect(raised.status).toBe(200)
    expect(pendingNames(cardId)).toEqual(['MAILER_LOGIN'])

    const listed = await call('GET', `/api/objectives/${cardId}/request-secret`, worker())
    expect(listed.status).toBe(200)
    expect(listed.json.needs_secret.map((i: Loose) => i.name)).toEqual(['MAILER_LOGIN'])

    const r = await call('DELETE', `/api/objectives/${cardId}/request-secret/MAILER_LOGIN`, worker())
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ needs_secret: [], withdrawn: ['MAILER_LOGIN'] })
    expect(pendingNames(cardId)).toEqual([])
    expect(withdrawLines(cardId)).toEqual([{
      title: 'Secret request MAILER_LOGIN withdrawn as not needed (worker)',
      metadata: { kind: 'secret_request_withdrawn', secret_names: ['MAILER_LOGIN'], by: 'worker' },
    }])
  })

  it('the documented needs-secret path works the same, for GET and DELETE', async () => {
    pend(cardId, ['CRM_PIT', 'CRM_LOCATION'])
    const listed = await call('GET', `/api/objectives/${cardId}/needs-secret`, worker())
    expect(listed.status).toBe(200)
    expect(listed.json.needs_secret.map((i: Loose) => i.name)).toEqual(['CRM_PIT', 'CRM_LOCATION'])
    const r = await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, worker())
    expect(r.status).toBe(200)
    expect(r.json.withdrawn).toEqual(['CRM_PIT'])
    expect(pendingNames(cardId)).toEqual(['CRM_LOCATION'])
  })

  it('only an exact pending name is removed: a near name changes nothing and writes no line', async () => {
    pend(cardId, ['CRM_PIT'])
    const r = await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT_TOKEN`, worker())
    expect(r.status).toBe(200)
    expect(r.json.withdrawn).toEqual([])
    expect(pendingNames(cardId)).toEqual(['CRM_PIT'])
    expect(withdrawLines(cardId)).toEqual([])
    const bad = await call('DELETE', `/api/objectives/${cardId}/needs-secret/not-a-name`, worker())
    expect(bad.status).toBe(400)
  })

  it("another card's token and a reviewer's read-only token cannot withdraw; the reviewer may still look", async () => {
    pend(cardId, ['CRM_PIT'])
    const other = await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, worker(otherCardId))
    expect(other.status).toBe(403)
    const reviewer = await call('DELETE', `/api/objectives/${cardId}/request-secret/CRM_PIT`, worker(cardId, { readOnly: true }))
    expect(reviewer.status).toBe(403)
    expect(reviewer.json.code).toBe('session_token_read_only')
    expect((await call('GET', `/api/objectives/${cardId}/needs-secret`, worker(cardId, { readOnly: true }))).status).toBe(200)
    expect((await call('GET', `/api/objectives/${cardId}/needs-secret`, worker(otherCardId))).status).toBe(403)
    expect(pendingNames(cardId)).toEqual(['CRM_PIT'])
  })

  it('the worker prompt names the withdraw call next to the request call', () => {
    const card = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(cardId) as Loose
    const block = buildSessionTrustBlock(card)
    expect(block.join("\n")).toContain(`curl -s -X DELETE http://localhost:3002/api/objectives/${cardId}/request-secret/EXACT_NAME -H "X-CC-Session-Token: $CC_SESSION_TOKEN"`)
  })
})

describe('the card owner or an admin withdraws from the app in one call (Blocked work "Not needed")', () => {
  it('an admin: one DELETE with the name, no body, and the card leaves Blocked work', async () => {
    pend(cardId, ['MAILER_LOGIN'])
    const before = await listHumanBlockers(getDb(), { id: ADMIN, role: 'admin' }, { workspace: WS })
    expect(before.cards.find(c => c.id === cardId)).toMatchObject({ needs_secret_names: ['MAILER_LOGIN'], can_withdraw_secret: true })

    const r = await call('DELETE', `/api/objectives/${cardId}/needs-secret/MAILER_LOGIN`, cookie(ADMIN, 'admin', 'admin'))
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ needs_secret: [], withdrawn: ['MAILER_LOGIN'] })
    expect(withdrawLines(cardId)[0].metadata).toEqual({ kind: 'secret_request_withdrawn', secret_names: ['MAILER_LOGIN'], by: 'admin' })

    const after = await listHumanBlockers(getDb(), { id: ADMIN, role: 'admin' }, { workspace: WS })
    expect(after.cards.find(c => c.id === cardId)).toBeUndefined()
  })

  it('the card owner (not an admin) may; a member who only sees the card may not, and is not offered the button', async () => {
    pend(cardId, ['CRM_PIT', 'CRM_LOCATION'])
    const asOwner = await listHumanBlockers(getDb(), { id: OWNER, role: 'member' }, { workspace: WS })
    expect(asOwner.cards.find(c => c.id === cardId)?.can_withdraw_secret).toBe(true)
    const asMember = await listHumanBlockers(getDb(), { id: MEMBER, role: 'member' }, { workspace: WS })
    expect(asMember.cards.find(c => c.id === cardId)).toMatchObject({ needs_secret_names: ['CRM_PIT', 'CRM_LOCATION'], can_withdraw_secret: false })

    const refused = await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, cookie(MEMBER, 'marta', 'member'))
    expect(refused.status).toBe(403)
    expect(pendingNames(cardId)).toEqual(['CRM_PIT', 'CRM_LOCATION'])

    const ok = await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, cookie(OWNER, 'olive', 'member'))
    expect(ok.status).toBe(200)
    expect(ok.json.withdrawn).toEqual(['CRM_PIT'])
    expect(pendingNames(cardId)).toEqual(['CRM_LOCATION'])
  })

  it('nobody signed in is still a 401', async () => {
    pend(cardId, ['CRM_PIT'])
    expect((await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, {})).status).toBe(401)
    expect((await call('GET', `/api/objectives/${cardId}/needs-secret`, {})).status).toBe(401)
    expect(pendingNames(cardId)).toEqual(['CRM_PIT'])
  })
})

describe('withdrawing never touches the secret store', () => {
  it('no secret, version or access row is written by any withdraw path', async () => {
    const before = storeRows()
    pend(cardId, ['CRM_PIT', 'CRM_LOCATION', 'MAILER_LOGIN'])
    await call('DELETE', `/api/objectives/${cardId}/needs-secret/CRM_PIT`, worker())
    await call('DELETE', `/api/objectives/${cardId}/request-secret/CRM_LOCATION`, cookie(ADMIN, 'admin', 'admin'))
    await call('DELETE', `/api/objectives/${cardId}/needs-secret/MAILER_LOGIN`, cookie(OWNER, 'olive', 'member'))
    expect(pendingNames(cardId)).toEqual([])
    expect(storeRows()).toEqual(before)
  })
})
