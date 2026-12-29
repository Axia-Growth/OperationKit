// obj 902882 — never ask the owner for a secret that is already saved.
//
// Live repro (#902733, example-cto): the card asked for GHL_PIT. GHL_PIT is saved
// (global) but the CTO agent env list allows GHL_PIT_TOKEN, not GHL_PIT, so the
// card cannot hold it and Needs you > Blocked work asked the owner to type a value
// that is already stored. Through the real router, real auth and a temp SQLite DB:
//   (a) Blocked work reads "saved but not allowed" with an alias hint, not "needs secret";
//   (b) the admin's one Allow click adds exactly one allow row, the sweep clears the
//       request and the card leaves Blocked work;
//   (c) the sweep also closes bot chat forms whose name the bot can use, and keeps one
//       it cannot use;
//   (d) VENDOR_API_KEY asked where VENDOR_TOKEN is saved and held gets "saved as VENDOR_TOKEN"
//       (since obj 902947 SSO is session-denied, so GROK_SESSION_COOKIE no longer hints at it);
//   (e) the carry-over OFF switch rows are removed, a hand-set OFF row survives.
// Names only. The one test value is never expected in any response.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-secret-902882-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-only-902882'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 10).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''

const { initDb, getDb } = await import('../db/index.js')
const { hasMigration } = await import('../db/table-rebuild.js')
const { undoDecoupleCarryOver, SECRET_SWITCH_UNDO_CARRY_OVER_MIGRATION } = await import('../db/schema/bot-secret-access.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const trust = await import('../lib/session-trust.js')
const { setSecret } = await import('../services/secrets-store.js')
const { listHumanBlockers } = await import('../services/needs-you-blockers.js')
const { sweepSatisfiedSecretRequests } = await import('../services/secret-request-sweep.js')
const { secretRequestState, cardAllowlistSubject } = await import('../services/card-access-preflight.js')
const { aliasCandidates, heldAliasFor } = await import('../services/secret-aliases.js')
const { botSecretsSwitch } = await import('../services/agent-chat/bot-secret-access.js')
const { default: needsSecretRouter } = await import('./objective-needs-secret.js')

type Json = Record<string, unknown>
interface Row { [k: string]: unknown }

const WS = 'growth-902882'
const ADMIN = 1
const MEMBER = 2
const VALUE = 'value_never_echoed_902882_abcdef'
let server: http.Server
let baseUrl: string

const cookie = (id: number, username: string, role: string) =>
  ({ Cookie: `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET!, { expiresIn: '1h' })}` })
const admin = () => cookie(ADMIN, 'admin', 'admin')
const worker = (objectiveId: number) =>
  ({ 'X-CC-Session-Token': trust.mintSessionToken({ objectiveId, workspace: WS, actingUserId: ADMIN }) })

async function call(method: string, p: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: Json = {}
  try { json = JSON.parse(text) as Json } catch { /* not json */ }
  return { status: res.status, json, text }
}

const saveGlobal = (key: string) => setSecret({ scope: { scopeType: 'global' }, key, value: VALUE, actorUserId: ADMIN })
const saveWs = (key: string) => setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key, value: VALUE, actorUserId: ADMIN })

function addCard(agent: string, needs: string[], over: Record<string, unknown> = {}): number {
  const row: Record<string, unknown> = {
    title: 'card', status: 'review', workspace: WS, project: 'app', created_by: ADMIN, assigned_user_id: ADMIN, agent_context: agent,
    needs_secret: JSON.stringify(needs.map(name => ({ name, reason: 'needed', requested_at: '2026-12-09 22:41:00' }))),
    ...over,
  }
  const cols = Object.keys(row)
  return Number(getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => row[c])).lastInsertRowid)
}
const pendingNames = (id: number): string[] => {
  const raw = (getDb().prepare('SELECT needs_secret FROM objectives WHERE id = ?').get(id) as Row).needs_secret as string | null
  return raw ? (JSON.parse(raw) as Array<{ name: string }>).map(i => i.name) : []
}
const allowRows = (key: string) =>
  getDb().prepare("SELECT subject_type, subject, key FROM secret_env_allowlist WHERE key = ? ORDER BY subject").all(key) as Row[]

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'marta', 'x', 'member')`).run(MEMBER)
  db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(WS, WS)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, objective_visibility) VALUES (?, ?, 'all')`).run(MEMBER, WS)
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(trust.SESSION_SECRET_ACCESS_FLAG, '1')

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/objectives', needsSecretRouter)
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
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM secrets; DELETE FROM secret_env_allowlist; DELETE FROM activity_log;
           DELETE FROM agent_chat_secret_requests; DELETE FROM agent_chat_bot_secret_switch;`)
  // The #902733 setup: both names saved Shared (so no "all workspace secrets" covers
  // them); the CTO agent env list allows only GHL_PIT_TOKEN.
  saveGlobal('GHL_PIT')
  saveGlobal('GHL_PIT_TOKEN')
  db.prepare("INSERT INTO secret_env_allowlist (subject_type, subject, key, created_by) VALUES ('agent', 'cto', 'GHL_PIT_TOKEN', ?)").run(ADMIN)
})

describe('(a) a saved but not allowed name is not "needs secret"', () => {
  it('Blocked work returns saved_not_allowed with the held near name as the hint, and only an admin may allow', async () => {
    const id = addCard('example-cto', ['GHL_PIT'])
    const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
    expect(secretRequestState(o, 'GHL_PIT')).toEqual({ name: 'GHL_PIT', state: 'saved_not_allowed', alias: 'GHL_PIT_TOKEN' })
    expect(secretRequestState(o, 'GHL_PIT_TOKEN')).toBeNull() // held: nothing to ask
    expect(cardAllowlistSubject(o)).toBe('cto')

    const asAdmin = await listHumanBlockers(getDb(), { id: ADMIN, role: 'admin' }, { workspace: WS })
    const card = asAdmin.cards.find(c => c.id === id)
    expect(card?.needs_secret_names).toEqual(['GHL_PIT'])
    expect(card?.secret_states).toEqual([{ name: 'GHL_PIT', state: 'saved_not_allowed', alias: 'GHL_PIT_TOKEN' }])
    expect(card?.can_allow_secret).toBe(true)

    const asMember = await listHumanBlockers(getDb(), { id: MEMBER, role: 'member' }, { workspace: WS })
    expect(asMember.cards.find(c => c.id === id)?.can_allow_secret).toBe(false)
    expect(JSON.stringify([asAdmin, asMember])).not.toContain(VALUE)
  })

  it('a name saved nowhere stays "missing"', async () => {
    const id = addCard('example-cto', ['NOT_SAVED_902882'])
    const r = await listHumanBlockers(getDb(), { id: ADMIN, role: 'admin' }, { workspace: WS })
    expect(r.cards.find(c => c.id === id)?.secret_states).toEqual([{ name: 'NOT_SAVED_902882', state: 'missing', alias: null }])
    expect(r.cards.find(c => c.id === id)?.can_allow_secret).toBeUndefined()
  })
})

describe('(b) the admin Allow click', () => {
  it('adds exactly one allow row for this agent and name; the sweep clears the request; the card leaves Blocked work', async () => {
    const id = addCard('example-cto', ['GHL_PIT'])
    const before = allowRows('GHL_PIT')
    expect(before).toEqual([])

    const res = await call('POST', `/api/objectives/${id}/needs-secret/GHL_PIT/allow`, admin(), {})
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, name: 'GHL_PIT', subject: 'cto', added: true, needs_secret: [] })
    expect(allowRows('GHL_PIT')).toEqual([{ subject_type: 'agent', subject: 'cto', key: 'GHL_PIT' }])
    expect(pendingNames(id)).toEqual([])
    const after = await listHumanBlockers(getDb(), { id: ADMIN, role: 'admin' }, { workspace: WS })
    expect(after.cards.find(c => c.id === id)).toBeUndefined()
    expect(res.text).not.toContain(VALUE)

    // A second click adds nothing more.
    addCard('example-cto', ['GHL_PIT'])
    expect(allowRows('GHL_PIT')).toHaveLength(1)
  })

  it('refuses a member, a worker session and a name that is not saved', async () => {
    const id = addCard('example-cto', ['GHL_PIT', 'NOT_SAVED_902882'])
    expect((await call('POST', `/api/objectives/${id}/needs-secret/GHL_PIT/allow`, cookie(MEMBER, 'marta', 'member'), {})).status).toBe(403)
    expect((await call('POST', `/api/objectives/${id}/needs-secret/GHL_PIT/allow`, worker(id), {})).status).toBeGreaterThanOrEqual(401)
    const notSaved = await call('POST', `/api/objectives/${id}/needs-secret/NOT_SAVED_902882/allow`, admin(), {})
    expect(notSaved.status).toBe(409)
    expect(notSaved.json.code).toBe('not_saved')
    expect(allowRows('GHL_PIT')).toEqual([])
    expect(pendingNames(id)).toEqual(['GHL_PIT', 'NOT_SAVED_902882'])
  })
})

describe('(c) bot chat forms are swept too', () => {
  it('a pending chat request whose name the bot holds is closed; one it cannot hold stays pending', () => {
    const db = getDb()
    const ins = db.prepare(
      "INSERT INTO agent_chat_secret_requests (user_id, agent_slug, workspace, name, label, kind, fields_json, origin, status) VALUES (?, 'example-cto', ?, ?, ?, 'token', '[]', 'bot', 'pending')",
    )
    const held = Number(ins.run(ADMIN, WS, 'GHL_PIT_TOKEN', 'GHL token').lastInsertRowid)
    const notHeld = Number(ins.run(ADMIN, WS, 'GHL_PIT', 'GHL PIT').lastInsertRowid)

    const r = sweepSatisfiedSecretRequests(db)
    expect(r.chat).toEqual([{ id: held, agent_slug: 'example-cto', workspace: WS, name: 'GHL_PIT_TOKEN' }])
    const status = (id: number) => (db.prepare('SELECT status FROM agent_chat_secret_requests WHERE id = ?').get(id) as Row).status
    expect(status(held)).toBe('available')
    expect(status(notHeld)).toBe('pending')
    const audit = db.prepare("SELECT key, detail FROM secret_access_log WHERE action = 'bot_access' AND key = 'GHL_PIT_TOKEN'").all() as Row[]
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit)).not.toContain(VALUE)

    // A bot whose secret switch is off there cannot use it: its form stays open.
    db.prepare("INSERT INTO agent_chat_bot_secret_switch (slug, workspace, enabled, updated_by) VALUES ('example-cto', ?, 0, 'user:1')").run(WS)
    const again = Number(ins.run(ADMIN, WS, 'GHL_PIT_TOKEN', 'GHL token').lastInsertRowid)
    sweepSatisfiedSecretRequests(db)
    expect(status(again)).toBe('pending')
  })
})

describe('(d) near-name aliases', () => {
  it('VENDOR_API_KEY where VENDOR_TOKEN is saved and held: the hint is "saved as VENDOR_TOKEN" and the owner is not asked', async () => {
    saveWs('VENDOR_TOKEN')
    const id = addCard('general', [])
    const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
    expect(secretRequestState(o, 'VENDOR_API_KEY')).toEqual({ name: 'VENDOR_API_KEY', state: 'alias', alias: 'VENDOR_TOKEN' })

    const res = await call('POST', `/api/objectives/${id}/request-secret`, worker(id), { name: 'VENDOR_API_KEY', reason: 'vendor' })
    expect(res.status).toBe(200)
    expect(res.json.use_instead).toEqual([{ name: 'VENDOR_API_KEY', use: 'VENDOR_TOKEN' }])
    expect(String(res.json.message)).toContain('saved as VENDOR_TOKEN')
    expect(pendingNames(id)).toEqual([]) // no owner ask

    // It really is a different credential: the worker can still ask.
    const forced = await call('POST', `/api/objectives/${id}/request-secret`, worker(id), { name: 'VENDOR_API_KEY', reason: 'vendor', not_alias: true })
    expect(forced.status).toBe(200)
    expect(pendingNames(id)).toEqual(['VENDOR_API_KEY'])
    // The sweep never treats the alias as the exact name.
    sweepSatisfiedSecretRequests(getDb())
    expect(pendingNames(id)).toEqual(['VENDOR_API_KEY'])
  })

  it('obj 902947: SSO is on the global session deny list, so a saved SSO is never offered as GROK_SESSION_COOKIE', () => {
    saveWs('SSO')
    const id = addCard('general', [])
    const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
    expect(secretRequestState(o, 'GROK_SESSION_COOKIE')).toEqual({ name: 'GROK_SESSION_COOKIE', state: 'missing', alias: null })
  })

  it('suffix aliases go both ways; the name itself is never its own alias', () => {
    expect(aliasCandidates('GHL_PIT')).toEqual(['GHL_PIT_API_KEY', 'GHL_PIT_TOKEN', 'GHL_PIT_KEY'])
    expect(aliasCandidates('GHL_PIT_TOKEN')).toEqual(['GHL_PIT', 'GHL_PIT_API_KEY', 'GHL_PIT_KEY'])
    expect(aliasCandidates('SSO')).toContain('GROK_SESSION_COOKIE')
    expect(heldAliasFor('GHL_PIT', n => n === 'GHL_PIT')).toBeNull()
    expect(heldAliasFor('VENDOR_API_KEY', n => n === 'VENDOR_TOKEN')).toBe('VENDOR_TOKEN')
  })
})

describe('(e) the carry-over OFF switch rows are removed', () => {
  it('deletes only system:decouple-migration rows; a hand-set OFF row survives; the bot is back on by default', () => {
    const db = getDb()
    expect(hasMigration(db, SECRET_SWITCH_UNDO_CARRY_OVER_MIGRATION)).toBe(true) // registered at boot
    const put = db.prepare('INSERT INTO agent_chat_bot_secret_switch (slug, workspace, enabled, updated_by) VALUES (?, ?, 0, ?)')
    put.run('example-cto', 'your-org', 'system:decouple-migration')
    put.run('operation-kit-dev', 'operationkit', 'system:decouple-migration')
    put.run('example-cfo', 'your-org', 'user:admin')

    expect(botSecretsSwitch('example-cto', 'your-org')).toMatchObject({ enabled: false, is_default: false })
    const removed = undoDecoupleCarryOver(db)
    expect(removed).toEqual([{ slug: 'example-cto', workspace: 'your-org' }, { slug: 'operation-kit-dev', workspace: 'operationkit' }])
    expect(botSecretsSwitch('example-cto', 'your-org')).toEqual({ enabled: true, is_default: true, updated_by: null, updated_at: null })
    expect(botSecretsSwitch('example-cfo', 'your-org')).toMatchObject({ enabled: false, is_default: false, updated_by: 'user:admin' })
    const log = db.prepare("SELECT scope FROM secret_access_log WHERE action = 'bot_access' AND detail LIKE '%carry-over OFF row removed%' ORDER BY id").all() as Row[]
    expect(log.map(r => r.scope)).toEqual(['bot:example-cto@your-org', 'bot:operation-kit-dev@operationkit'])
    expect(undoDecoupleCarryOver(db)).toEqual([]) // idempotent
  })
})
