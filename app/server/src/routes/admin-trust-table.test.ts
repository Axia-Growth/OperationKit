/**
 * obj 904922 — the workspace trust table: derived levels from the real
 * settings, changes through the owning setting's own service function, the
 * signed-in-admin rule, auto-lowering when a trust gate tightens, and the rows
 * that never go above Ask.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-admin-trust-table'
process.env.CC_DECISION_TRUST_GATES = '1'
const TMP_DB = path.join(os.tmpdir(), `cc-admin-trust-table-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

vi.mock('../services/bots/card-owner.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    installedChatBots: () => [
      { slug: 'dev', name: 'Dev' },
      { slug: 'sales', name: 'Sales' },
      { slug: 'writer', name: 'Writer' },
    ],
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { createGrant, revokeGrant } = await import('../services/delegated-approvals.js')
const { setBotFullAuto, isFullAutoOn } = await import('../services/full-auto.js')
const { tightenTrustGate } = await import('../services/decision-trust-gates.js')
const { initDecisionTrustGatesSchema } = await import('../db/schema/decision-trust-gates.js')
const { saveDecisionRule } = await import('../services/decision-raise-policy.js')
const { TRUST_ASK_CEILING_ROWS } = await import('@operationkit/shared')

const ADMIN = 1
const MEMBER = 2
const ADMIN2 = 3
const OPS = 'opsws'
const GROWTH = 'growthws'

interface Cell { row: string; level: string; can_set: string[]; reason: string | null; votes: { source: string; level: string }[] }
interface Table { workspace: string; rows: { key: string; label: string }[]; bots: { slug: string; name: string; cells: Record<string, Cell> }[]; can_manage: boolean }
interface Reply { status: number; json: Record<string, unknown> }
type As = { cookieAs?: [number, string]; bearer?: string }

let server: http.Server
let baseUrl = ''
let agentKey = ''

const tokenFor = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
const AS_ADMIN: As = { cookieAs: [ADMIN, 'admin'] }

async function call(method: string, p: string, opts: As & { body?: unknown } = {}): Promise<Reply> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  if (opts.cookieAs) headers.Cookie = `token=${tokenFor(opts.cookieAs[0], opts.cookieAs[1])}`
  const res = await fetch(`${baseUrl}/api/admin${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {} } catch { /* not json */ }
  return { status: res.status, json }
}

async function table(ws = OPS, as: As = AS_ADMIN): Promise<Table> {
  const r = await call('GET', `/trust-table/${ws}`, as)
  expect(r.status).toBe(200)
  return r.json as unknown as Table
}
async function cell(slug: string, row: string, ws = OPS): Promise<Cell> {
  const t = await table(ws)
  const b = t.bots.find(x => x.slug === slug)
  if (!b) throw new Error(`no bot ${slug}`)
  return b.cells[row]
}
const put = (slug: string, row: string, body: Record<string, unknown>, as: As = AS_ADMIN, ws = OPS) =>
  call('PUT', `/trust-table/${ws}/bots/${slug}/cells/${row}`, { ...as, body })
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
const grant = (slug: string, actions: string[], standing = false, ws = OPS) =>
  createGrant(getDb(), { grantor: { id: ADMIN, username: 'user1' }, botName: slug, agentSlug: slug, workspace: ws, actions, expiresAt: inDays(5), standingMerge: standing, allowedWorkspaces: [ws] })
function gate(slug: string, category: string, state: string, owner = ADMIN, ws = OPS): number {
  const db = getDb()
  db.prepare(
    `INSERT INTO decision_trust_gates (workspace, agent_slug, category, owner_user_id, state) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace, agent_slug, category, owner_user_id) DO UPDATE SET state = excluded.state`,
  ).run(ws, slug, category, owner, state)
  return (db.prepare('SELECT id FROM decision_trust_gates WHERE workspace = ? AND agent_slug = ? AND category = ? AND owner_user_id = ?').get(ws, slug, category, owner) as { id: number }).id
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  initDecisionTrustGatesSchema(db)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'admin')`).run(ADMIN2)
  createWorkspace({ slug: OPS, name: 'Ops' })
  createWorkspace({ slug: GROWTH, name: 'Growth' })
  grantBotWorkspace('dev', OPS, 'user1')
  grantBotWorkspace('dev', GROWTH, 'user1')
  grantBotWorkspace('sales', OPS, 'user1')
  grantBotWorkspace('writer', GROWTH, 'user1')
  const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'outside bot' }) as { ok: boolean; error?: string; key?: { token: string } }
  if (!k.ok || !k.key) throw new Error(k.error ?? 'no key')
  agentKey = k.key.token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(() => {
  server?.close()
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('1. the table', () => {
  it('has the action rows, legal and destructive, one column per bot of that workspace, and every cell Ask with nothing switched on', async () => {
    const t = await table(OPS)
    expect(t.rows.map(r => r.key)).toEqual(['merge', 'deploy', 'outbound_send', 'spend', 'legal', 'destructive', 'access_keys', 'github_access', 'close_card', 'run_limits', 'bot_setup', 'timing', 'other'])
    expect(t.bots.map(b => b.slug)).toEqual(['dev', 'sales'])
    expect((await table(GROWTH)).bots.map(b => b.slug)).toEqual(['dev', 'writer'])
    for (const b of t.bots) for (const r of t.rows) expect(b.cells[r.key].level).toBe('ask')
    expect(t.can_manage).toBe(true)
  })
  it('reading it writes nothing', async () => {
    const before = count('SELECT COUNT(*) AS n FROM full_auto_audit') + count('SELECT COUNT(*) AS n FROM delegation_audit') + count('SELECT COUNT(*) AS n FROM bot_full_auto')
    await table(OPS)
    expect(count('SELECT COUNT(*) AS n FROM full_auto_audit') + count('SELECT COUNT(*) AS n FROM delegation_audit') + count('SELECT COUNT(*) AS n FROM bot_full_auto')).toBe(before)
  })
})

describe('2. every cell follows the real switches', () => {
  it('Full Auto: routine rows Tell me after for that bot in that workspace only; merge unchanged without a grant', async () => {
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: true, actor: 'user1', userId: ADMIN })
    for (const row of ['close_card', 'run_limits', 'bot_setup', 'timing', 'other']) expect((await cell('sales', row)).level).toBe('tell_after')
    expect((await cell('sales', 'merge')).level).toBe('ask')
    expect((await cell('sales', 'deploy')).level).toBe('ask')
    expect((await cell('dev', 'timing')).level).toBe('ask')
    expect((await cell('dev', 'timing', GROWTH)).level).toBe('ask')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: false, actor: 'user1', userId: ADMIN })
    expect((await cell('sales', 'timing')).level).toBe('ask')
  })
  it('grants: merge grant alone is Ask, with standing merge or Full Auto it is Tell me after; a deploy grant is Tell me after; revoked = Ask again', async () => {
    const g = grant('sales', ['merge'])
    expect((await cell('sales', 'merge')).level).toBe('ask')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: true, actor: 'user1', userId: ADMIN })
    expect((await cell('sales', 'merge')).level).toBe('tell_after')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: false, actor: 'user1', userId: ADMIN })
    revokeGrant(getDb(), g.id, 'sales', 'user1')
    const s = grant('sales', ['merge', 'deploy'], true)
    expect((await cell('sales', 'merge')).level).toBe('tell_after')
    expect((await cell('sales', 'deploy')).level).toBe('tell_after')
    revokeGrant(getDb(), s.id, 'sales', 'user1')
    expect((await cell('sales', 'merge')).level).toBe('ask')
    expect((await cell('sales', 'deploy')).level).toBe('ask')
  })
  it('trust gates: open = Silent, proposed / ask / tightened say nothing; the floor never opens', async () => {
    const id = gate('sales', 'timing', 'open')
    expect((await cell('sales', 'timing')).level).toBe('silent')
    gate('sales', 'timing', 'proposed')
    expect((await cell('sales', 'timing')).level).toBe('ask')
    expect((await cell('sales', 'timing')).can_set).toContain('silent')
    gate('sales', 'deploy', 'open')
    gate('sales', 'outbound_message', 'open')
    expect((await cell('sales', 'deploy')).level).toBe('ask')
    expect((await cell('sales', 'outbound_send')).level).toBe('ask')
    getDb().prepare('DELETE FROM decision_trust_gates WHERE workspace = ?').run(OPS)
    expect(id).toBeGreaterThan(0)
  })
  it('saved answers: an enabled one gives Tell me after for its category, for every bot of the workspace, and the cell is read-only here', async () => {
    saveDecisionRule(getDb(), { workspace: OPS, question: 'Should the weekly report wait until tomorrow or go later this week?', answer: 'Wait until tomorrow', kind: null, sourceDecisionId: null, createdBy: 'user1' })
    // Saved answers switched off for the install: they decide nothing, so they say nothing here.
    process.env.CC_DECISION_RULES_ENABLED = '0'
    expect((await cell('dev', 'timing')).level).toBe('ask')
    process.env.CC_DECISION_RULES_ENABLED = '1'
    for (const slug of ['dev', 'sales']) {
      const c = await cell(slug, 'timing')
      expect(c.level).toBe('tell_after')
      expect(c.can_set).toEqual([])
      expect(c.reason).toMatch(/saved answer/i)
    }
    expect((await cell('dev', 'timing', GROWTH)).level).toBe('ask')
    expect((await put('dev', 'timing', { level: 'ask' })).status).toBe(409)
    getDb().prepare('DELETE FROM decision_rules WHERE workspace = ?').run(OPS)
  })
  it('stricter wins: Full Auto (Tell me after) beats an open trust gate (Silent) on the same row', async () => {
    gate('sales', 'other', 'open')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: true, actor: 'user1', userId: ADMIN })
    expect((await cell('sales', 'other')).level).toBe('tell_after')
    expect((await cell('sales', 'other')).votes.map(v => v.level).sort()).toEqual(['silent', 'tell_after'])
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: false, actor: 'user1', userId: ADMIN })
    expect((await cell('sales', 'other')).level).toBe('silent')
    getDb().prepare('DELETE FROM decision_trust_gates WHERE workspace = ?').run(OPS)
  })
})

describe('3. a change goes through the owning setting and its audit', () => {
  it('routine row to Tell me after = Full Auto on, with its full_auto_audit row; back to Ask = off, audited', async () => {
    const before = count('SELECT COUNT(*) AS n FROM full_auto_audit WHERE workspace = ? AND slug = ?', OPS, 'dev')
    const r = await put('dev', 'timing', { level: 'tell_after' })
    expect(r.status).toBe(200)
    expect(r.json.applied).toEqual(['setBotFullAuto on'])
    expect(isFullAutoOn(getDb(), OPS, 'dev')).toBe(true)
    const full = await call('GET', '/full-auto', AS_ADMIN)
    const ws = (full.json.workspaces as { workspace: string; bots: { slug: string; enabled: boolean }[] }[]).find(w => w.workspace === OPS)
    expect(ws?.bots.find(b => b.slug === 'dev')?.enabled).toBe(true)
    expect(count('SELECT COUNT(*) AS n FROM full_auto_audit WHERE workspace = ? AND slug = ?', OPS, 'dev')).toBe(before + 1)
    const audit = getDb().prepare('SELECT enabled, actor, user_id FROM full_auto_audit WHERE workspace = ? AND slug = ? ORDER BY id DESC').get(OPS, 'dev') as { enabled: number; actor: string; user_id: number }
    expect(audit).toEqual({ enabled: 1, actor: 'user1', user_id: ADMIN })
    expect((await cell('dev', 'other')).level).toBe('tell_after')
    expect(isFullAutoOn(getDb(), GROWTH, 'dev')).toBe(false)
    const off = await put('dev', 'timing', { level: 'ask' })
    expect(off.json.applied).toEqual(['setBotFullAuto off'])
    expect(isFullAutoOn(getDb(), OPS, 'dev')).toBe(false)
    expect(count('SELECT COUNT(*) AS n FROM full_auto_audit WHERE workspace = ? AND slug = ?', OPS, 'dev')).toBe(before + 2)
  })
  it('merge to Tell me after = a standing merge grant that must end (grant_created audit); back to Ask revokes it (grant_revoked audit)', async () => {
    expect((await put('dev', 'merge', { level: 'tell_after' })).status).toBe(400)
    const r = await put('dev', 'merge', { level: 'tell_after', expires_at: inDays(7) })
    expect(r.status).toBe(200)
    const g = getDb().prepare("SELECT id, allow_merge, allow_deploy, standing_merge, granting_user_id FROM delegation_grants WHERE workspace = ? AND agent_slug = 'dev' AND revoked_at IS NULL").get(OPS) as { id: number; allow_merge: number; allow_deploy: number; standing_merge: number; granting_user_id: number }
    expect(g).toMatchObject({ allow_merge: 1, allow_deploy: 0, standing_merge: 1, granting_user_id: ADMIN })
    expect(count("SELECT COUNT(*) AS n FROM delegation_audit WHERE grant_id = ? AND event = 'grant_created'", g.id)).toBe(1)
    expect((await cell('dev', 'merge')).level).toBe('tell_after')
    expect((await cell('dev', 'deploy')).level).toBe('ask')
    const back = await put('dev', 'merge', { level: 'ask' })
    expect(back.status).toBe(200)
    expect(count("SELECT COUNT(*) AS n FROM delegation_audit WHERE grant_id = ? AND event = 'grant_revoked'", g.id)).toBe(1)
    expect((await cell('dev', 'merge')).level).toBe('ask')
  })
  it('Silent only through its owner accepting a trust proposal; lowering Silent closes the gate (own) or tightens it (another owner)', async () => {
    expect((await put('dev', 'bot_setup', { level: 'silent' })).status).toBe(409)
    gate('dev', 'bot_setup', 'proposed', ADMIN2)
    const notOwner = await put('dev', 'bot_setup', { level: 'silent' })
    expect(notOwner.status).toBe(409)
    expect(notOwner.json.code).toBe('not_gate_owner')
    const mine = gate('dev', 'bot_setup', 'open', ADMIN)
    const theirs = gate('dev', 'bot_setup', 'open', ADMIN2)
    expect((await cell('dev', 'bot_setup')).level).toBe('silent')
    const r = await put('dev', 'bot_setup', { level: 'ask' })
    expect(r.status).toBe(200)
    expect([...(r.json.applied as string[])].sort()).toEqual([`closeTrustGate #${mine}`, `tightenTrustGate #${theirs}`].sort())
    const states = getDb().prepare('SELECT state FROM decision_trust_gates WHERE id IN (?, ?)').all(mine, theirs) as { state: string }[]
    expect(states.map(s => s.state)).toEqual(['tightened', 'tightened'])
    expect((await cell('dev', 'bot_setup')).level).toBe('ask')
  })
})

describe('4. only an admin signed in in the browser changes a cell', () => {
  it('a member, an admin bearer token and an agent key are refused, and nothing is written', async () => {
    const before = count('SELECT COUNT(*) AS n FROM full_auto_audit')
    expect((await put('sales', 'timing', { level: 'tell_after' }, { cookieAs: [MEMBER, 'member'] })).status).toBe(403)
    const bearer = await put('sales', 'timing', { level: 'tell_after' }, { bearer: tokenFor(ADMIN, 'admin') })
    expect(bearer.status).toBe(403)
    expect(bearer.json.code).toBe('owner_only')
    const key = await put('sales', 'timing', { level: 'tell_after' }, { bearer: agentKey })
    expect([401, 403]).toContain(key.status)
    expect((await put('sales', 'timing', { level: 'tell_after' }, {})).status).toBe(401)
    expect(isFullAutoOn(getDb(), OPS, 'sales')).toBe(false)
    expect(count('SELECT COUNT(*) AS n FROM full_auto_audit')).toBe(before)
    expect((await cell('sales', 'timing')).level).toBe('ask')
  })
  it('an agent key cannot read it either, and a bearer admin reads it as not manageable', async () => {
    expect([401, 403]).toContain((await call('GET', `/trust-table/${OPS}`, { bearer: agentKey })).status)
    expect((await table(OPS, { bearer: tokenFor(ADMIN, 'admin') })).can_manage).toBe(false)
  })
})

describe('5. a tightened trust gate lowers the cell with nothing to sync', () => {
  it('open = Silent; tightenTrustGate; the next read is Ask', async () => {
    const id = gate('sales', 'close_card', 'open')
    expect((await cell('sales', 'close_card')).level).toBe('silent')
    tightenTrustGate(getDb(), id, 'owner answered against the recommendation', 'system')
    expect((await cell('sales', 'close_card')).level).toBe('ask')
  })
  it('with Full Auto also on, it drops from Tell me after (stricter wins) and stays there after the gate tightens', async () => {
    const id = gate('sales', 'run_limits', 'open')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: true, actor: 'user1', userId: ADMIN })
    expect((await cell('sales', 'run_limits')).level).toBe('tell_after')
    tightenTrustGate(getDb(), id, 'flagged', 'system')
    expect((await cell('sales', 'run_limits')).level).toBe('tell_after')
    setBotFullAuto(getDb(), { workspace: OPS, slug: 'sales', enabled: false, actor: 'user1', userId: ADMIN })
  })
})

describe('6. deploy, spend, legal and destructive never go above Ask from the table', () => {
  it('the server refuses Tell me after and Silent for each, whatever the settings, and writes nothing', async () => {
    gate('sales', 'deploy', 'proposed')
    gate('sales', 'data_cleanup', 'proposed')
    const before = count('SELECT COUNT(*) AS n FROM full_auto_audit') + count('SELECT COUNT(*) AS n FROM delegation_audit')
    expect([...TRUST_ASK_CEILING_ROWS].sort()).toEqual(['deploy', 'destructive', 'legal', 'spend'])
    for (const row of TRUST_ASK_CEILING_ROWS) {
      for (const level of ['tell_after', 'silent']) {
        const r = await put('sales', row, { level, expires_at: inDays(7) })
        expect(r.status).toBe(403)
        expect(r.json.code).toBe('above_ask_refused')
      }
      expect((await cell('sales', row)).level).toBe('ask')
      expect((await cell('sales', row)).can_set).toEqual([])
    }
    expect(count('SELECT COUNT(*) AS n FROM full_auto_audit') + count('SELECT COUNT(*) AS n FROM delegation_audit')).toBe(before)
    expect(count("SELECT COUNT(*) AS n FROM delegation_grants WHERE workspace = ? AND allow_deploy = 1 AND revoked_at IS NULL", OPS)).toBe(0)
  })
  it('a deploy grant made elsewhere shows as Tell me after and can only be lowered here (revokeGrant)', async () => {
    const g = grant('sales', ['deploy'])
    const c = await cell('sales', 'deploy')
    expect(c.level).toBe('tell_after')
    expect(c.can_set).toEqual(['ask'])
    expect((await put('sales', 'deploy', { level: 'silent' })).status).toBe(403)
    expect((await put('sales', 'deploy', { level: 'ask' })).status).toBe(200)
    expect(count("SELECT COUNT(*) AS n FROM delegation_audit WHERE grant_id = ? AND event = 'grant_revoked'", g.id)).toBe(1)
    expect((await cell('sales', 'deploy')).level).toBe('ask')
  })
  it('unknown row, bot or level is refused', async () => {
    expect((await put('sales', 'nope', { level: 'ask' })).status).toBe(404)
    expect((await put('writer', 'timing', { level: 'ask' })).status).toBe(404)
    expect((await put('sales', 'timing', { level: 'always' })).status).toBe(400)
  })
})
