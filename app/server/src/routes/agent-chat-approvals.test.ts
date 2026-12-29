/**
 * Multiplayer agents phase 5 (obj 903028, spec §8): approvals on a Team agent.
 *
 *   - `canApprove`: browser person only, switch on, Team agent, per policy
 *     (any_member / owner / named), a viewer never;
 *   - PUT /agents/:slug/approval-policy: manager / owner / admin, audited;
 *   - POST /drafts/:id/send: an approver may send a teammate's draft, delivered
 *     from the AGENT identity only, stamped approved_by + approval_granted; every
 *     other case is the old own-draft 404 (switch off = exactly as before).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-approvals'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-approvals-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59948'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-approvals-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

const deliveredAs: number[] = []
vi.mock('../services/agent-chat/connectors.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/agent-chat/connectors.js')>()
  return {
    ...real,
    // A Google connector delivers through a stub here (no network); 'demo' is the real demo delivery.
    resolveDelivery: (userId: number, connector: string) => {
      deliveredAs.push(userId)
      if (connector.startsWith('google:')) return { sendEmail: async () => {}, discardEmail: async () => {}, addEvent: async () => {} }
      return real.resolveDelivery(userId, connector)
    },
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { canApprove } = await import('../services/agent-chat/agent-access.js')
const { senderFromRequest, isVerifiedOwner } = await import('../lib/message-provenance.js')
const { default: router } = await import('./agent-chat.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')

const ADMIN = 1
const OWNER = 2
const VIEWER = 3
const MEMBER = 4
const MANAGER = 5
const STRANGER = 6
const OUTSIDER = 7 // in another workspace only
const IDENTITY = 8 // the Team agent's own identity user

type Loose = any

let server: http.Server
let baseUrl: string

function tokenFor(id: number) {
  const role = id === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(as: number, method: string, p: string, body?: unknown, opts: { bearer?: boolean } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${tokenFor(as)}`
  else headers.Cookie = `token=${tokenFor(as)}`
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}

function setFlag(v: string | null) {
  const db = getDb()
  db.prepare("DELETE FROM settings WHERE key = 'multiplayer_agents_enabled'").run()
  if (v !== null) db.prepare("INSERT INTO settings (key, value) VALUES ('multiplayer_agents_enabled', ?)").run(v)
}

function resetSharing() {
  const db = getDb()
  db.prepare('DELETE FROM agent_chat_bot_members').run()
  db.prepare('DELETE FROM agent_chat_bot_meta').run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('crew', ?, ?)`)
  add.run(VIEWER, 'viewer'); add.run(MEMBER, 'member'); add.run(MANAGER, 'manager')
  // phase 6: a Team agent's own mailbox. Only a draft made FROM it can be sent by a teammate.
  db.prepare("UPDATE agent_chat_bot_meta SET identity_user_id = ?, identity_email = 'ai@example.com' WHERE slug = ?").run(IDENTITY, 'crew')
  db.prepare("UPDATE agent_chat_bot_meta SET identity_user_id = ?, identity_email = 'ai@example.com' WHERE slug = ?").run(IDENTITY, 'mine')
  db.prepare('DELETE FROM agent_chat_drafts').run()
  db.prepare('DELETE FROM agent_audit_log').run()
  deliveredAs.length = 0
}

const AGENT_MAILBOX = 'google:ai@example.com'
function draft(author: number, slug: string, connector = AGENT_MAILBOX): number {
  const r = getDb().prepare(`INSERT INTO agent_chat_drafts (user_id, agent_slug, kind, connector, payload) VALUES (?, ?, 'email', ?, ?)`)
    .run(author, slug, connector, JSON.stringify({ to: 'a@example.com', subject: 's', body: 'b' }))
  return Number(r.lastInsertRowid)
}
const setPolicy = (p: string) => getDb().prepare('UPDATE agent_chat_bot_meta SET approval_policy = ? WHERE slug = ?').run(p, 'crew')
const draftRow = (id: number) => getDb().prepare('SELECT status, approved_by FROM agent_chat_drafts WHERE id = ?').get(id) as { status: string; approved_by: number | null }

const audit = (slug: string) => (getDb().prepare('SELECT event FROM agent_audit_log WHERE agent_slug = ? ORDER BY id').all(slug) as Array<{ event: string }>).map(r => r.event)

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, VIEWER, MEMBER, MANAGER, STRANGER, OUTSIDER, IDENTITY]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `u${id}`, id === ADMIN ? 'admin' : 'member')
  }
  for (const ws of ['ops', 'other']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  for (const id of [OWNER, VIEWER, MEMBER, MANAGER, STRANGER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ops', 'member', 'all')`).run(id)
  }
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'other', 'member', 'all')`).run(OUTSIDER)
  for (const slug of ['mine', 'crew']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives]\n`)
    grantBotWorkspace(slug, 'ops', 'test')
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => { setFlag(null); resetSharing() })


describe('canApprove (spec §8)', () => {
  it('is false for everyone while the switch is off, and for a non-browser caller', () => {
    expect(canApprove('crew', MEMBER, true)).toBe(false)
    setFlag('1')
    expect(canApprove('crew', MEMBER, false)).toBe(false)
    expect(canApprove('crew', OWNER, false)).toBe(false)
  })

  it('never approves on a Private agent, nor for a viewer or a stranger', () => {
    setFlag('1')
    expect(canApprove('mine', OWNER, true)).toBe(false)
    expect(canApprove('crew', VIEWER, true)).toBe(false)
    expect(canApprove('crew', STRANGER, true)).toBe(false)
  })

  it('any_member: member, manager and owner approve', () => {
    setFlag('1')
    for (const u of [MEMBER, MANAGER, OWNER]) expect(canApprove('crew', u, true)).toBe(true)
  })

  it('owner: only the owner or an install admin', () => {
    setFlag('1'); setPolicy('owner')
    expect(canApprove('crew', OWNER, true)).toBe(true)
    expect(canApprove('crew', ADMIN, true)).toBe(true)
    expect(canApprove('crew', MANAGER, true)).toBe(false)
    expect(canApprove('crew', MEMBER, true)).toBe(false)
  })

  it('named: the owner, or a member whose row has can_approve', () => {
    setFlag('1'); setPolicy('named')
    getDb().prepare('UPDATE agent_chat_bot_members SET can_approve = 0 WHERE slug = ?').run('crew')
    getDb().prepare('UPDATE agent_chat_bot_members SET can_approve = 1 WHERE slug = ? AND user_id = ?').run('crew', MEMBER)
    expect(canApprove('crew', OWNER, true)).toBe(true)
    expect(canApprove('crew', MEMBER, true)).toBe(true)
    expect(canApprove('crew', MANAGER, true)).toBe(false)
    getDb().prepare('UPDATE agent_chat_bot_members SET can_approve = 1 WHERE slug = ? AND user_id = ?').run('crew', VIEWER)
    expect(canApprove('crew', VIEWER, true)).toBe(false)
  })

  it('a Team approver is still NOT the verified owner on a card (isVerifiedOwner unchanged)', () => {
    setFlag('1')
    expect(canApprove('crew', MEMBER, true)).toBe(true)
    const req = { headers: {}, cookies: { token: 'jwt' }, authVia: 'session', user: { id: MEMBER, username: `u${MEMBER}`, role: 'member' } } as unknown as Parameters<typeof senderFromRequest>[0]
    const s = senderFromRequest(req)
    expect(s.kind).toBe('member')
    expect(isVerifiedOwner(s)).toBe(false)
  })
})

describe('PUT /agents/:slug/approval-policy', () => {
  it('is 409 while the switch is off and writes nothing', async () => {
    const r = await call(OWNER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'owner' })
    expect(r.status).toBe(409)
    expect(audit('crew')).not.toContain('policy_changed')
  })

  it('a manager changes it (audited); a member cannot; a bearer token cannot; a bad value is 400; a stranger 404', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'owner' })).status).toBe(403)
    expect((await call(MANAGER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'owner' }, { bearer: true })).status).toBe(403)
    expect((await call(MANAGER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'everyone' })).status).toBe(400)
    expect((await call(STRANGER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'owner' })).status).toBe(404)
    const ok = await call(MANAGER, 'PUT', '/agents/crew/approval-policy', { approval_policy: 'named' })
    expect(ok.status).toBe(200)
    expect(ok.json.approval_policy).toBe('named')
    expect(audit('crew').filter(e => e === 'policy_changed')).toHaveLength(1)
  })

  it('GET members tells the caller whether they may approve', async () => {
    setFlag('1')
    expect((await call(MEMBER, 'GET', '/agents/crew/members')).json.can_approve).toBe(true)
    expect((await call(VIEWER, 'GET', '/agents/crew/members')).json.can_approve).toBe(false)
  })
})

describe('POST /drafts/:id/send on a Team agent', () => {
  it('switch off: a teammate cannot send someone else\'s draft (the old 404)', async () => {
    const id = draft(OWNER, 'crew')
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    expect(draftRow(id).status).toBe('draft')
  })

  it('switch off: the author sends their own draft and the returned draft has no approved_by key', async () => {
    const id = draft(MEMBER, 'crew')
    const r = await call(MEMBER, 'POST', `/drafts/${id}/send`)
    expect(r.status).toBe(200)
    expect(r.json.draft.status).toBe('sent')
    expect(r.json.draft).not.toHaveProperty('approved_by')
    expect(r.json.draft).not.toHaveProperty('approved_by_name')
  })

  it('an approver sends a teammate\'s draft from the agent identity, stamped and audited', async () => {
    setFlag('1')
    const id = draft(OWNER, 'crew')
    const r = await call(MEMBER, 'POST', `/drafts/${id}/send`)
    expect(r.status).toBe(200)
    expect(draftRow(id)).toEqual({ status: 'sent', approved_by: MEMBER })
    expect(r.json.draft).toMatchObject({ approved_by: MEMBER, approved_by_name: `u${MEMBER}` })
    expect(deliveredAs).toEqual([IDENTITY])
    expect(audit('crew')).toContain('approval_granted')
  })

  it('the author sending their own draft from the agent mailbox: delivered as the agent, no approval stamp', async () => {
    setFlag('1')
    const id = draft(MEMBER, 'crew')
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`)).status).toBe(200)
    expect(draftRow(id)).toEqual({ status: 'sent', approved_by: null })
    expect(deliveredAs).toEqual([IDENTITY])
    expect(audit('crew')).not.toContain('approval_granted')
  })

  it('a draft made from a person\'s own mailbox stays theirs: a teammate gets the old 404, the author sends it as before', async () => {
    setFlag('1')
    const id = draft(MEMBER, 'crew', 'demo')
    expect((await call(OWNER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`)).status).toBe(200)
    expect(deliveredAs).toEqual([MEMBER])
  })

  it('a viewer, a stranger, a bearer token, a Private agent, no identity, or a named policy without can_approve: nothing sent', async () => {
    setFlag('1')
    const id = draft(OWNER, 'crew')
    expect((await call(VIEWER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    expect((await call(STRANGER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`, undefined, { bearer: true })).status).toBe(403)
    const priv = draft(OWNER, 'mine')
    expect((await call(ADMIN, 'POST', `/drafts/${priv}/send`)).status).toBe(404)
    setPolicy('named')
    getDb().prepare('UPDATE agent_chat_bot_members SET can_approve = 0 WHERE slug = ?').run('crew')
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    setPolicy('any_member')
    getDb().prepare('UPDATE agent_chat_bot_meta SET identity_user_id = NULL WHERE slug = ?').run('crew')
    expect((await call(MEMBER, 'POST', `/drafts/${id}/send`)).status).toBe(404)
    expect(draftRow(id)).toEqual({ status: 'draft', approved_by: null })
    expect(draftRow(priv).status).toBe('draft')
    expect(deliveredAs).toEqual([])
    expect(audit('crew')).not.toContain('approval_granted')
  })
})
