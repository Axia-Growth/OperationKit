import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * A registered OUTSIDE bot owns a loop (obj 902362).
 *
 * "Operation Kit" is the Grok assistant: it is in the bot registry
 * (services/bots/bot-registry.ts) and already owns cards through `owner_bot`, but
 * no chat bot with that name is installed. The REAL router behind the REAL
 * agentKeyGuard, on a temp DB, with the REAL registry (built-ins plus
 * settings.bot_registry_additions) deciding which outside bots exist. Proves:
 *   - a person + key starts a loop with owner_bot "Operation Kit": 201, stored as
 *     the registry's slug `operation-kit`, never handed to `operation-kit-dev`;
 *   - an unknown name, a typo, an empty owner and an uninstalled slug are refused;
 *   - as_bot "Operation Kit" (or its slug) posts, links cards and completes as owner;
 *   - an admin-set workspace access row still binds an outside bot;
 *   - a registry entry with no chat slug cannot own a loop (no invented slug);
 *   - installed chat-bot owners (operation-kit-dev) work unchanged.
 */
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

process.env.JWT_SECRET = 'test-secret-loops-outside-bot-xxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-loops-outside-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-outside-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { registeredOutsideLoopBots, resolveLoopBotSlug } = await import('../services/loops/access.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1
const MEMBER = 2 // member of A only

/** Installed chat bots and their workspace lists (null = unrestricted). */
const CHAT_BOTS: Record<string, string[] | null> = { 'operation-kit-dev': [A, B] }
/** Admin-set access rows for outside bots (a configured row binds them). */
const OUTSIDE_ROWS: Record<string, string[]> = { 'ops-helper': [B] }

let server: http.Server
let baseUrl: string
let keyA: string
let memberKey: string

type Res = { status: number; json: Record<string, any> }

const token = (as: number) => jwt.sign({ id: as, username: `user${as}`, role: as === ADMIN ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
const asUser = (id: number) => ({ Cookie: `token=${token(id)}` })
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

async function call(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}

function card(title: string, workspace: string, status = 'working'): number {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, owner_bot, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, 'manual', 'Operation Kit', datetime('now'))`,
    )
    .run(title, workspace, status, ADMIN, ADMIN)
  return Number(r.lastInsertRowid)
}

const startLoop = (as: Record<string, string>, body: Record<string, unknown>) =>
  call('POST', '/api/loops', as, { workspace: A, goal: 'The audit is done', ...body })

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [MEMBER, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(MEMBER, A)
  db.prepare("UPDATE settings SET value = '1' WHERE key = 'loops_enabled'").run()
  // Two more registry entries, registered the way the app registers a bot (obj 900862): one with
  // a chat slug (a test double for another outside assistant), one with none.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('bot_registry_additions', ?)").run(JSON.stringify([
    { id: 'Ops Helper', aliases: ['OpsHelper'], agent_slugs: ['ops-helper'] },
    { id: 'Nameless Assistant' },
  ]))

  const installed = () => Object.keys(CHAT_BOTS)
  const allowlist = (slug: string) => (slug in CHAT_BOTS ? CHAT_BOTS[slug] : slug in OUTSIDE_ROWS ? OUTSIDE_ROWS[slug] : [])
  setLoopBotDepsForTest({
    installedBotSlugs: installed,
    botWorkspaceAllowlist: allowlist,
    botMayUseWorkspace: (slug, ws) => { const l = allowlist(slug); return l === null || l.includes(ws) },
    registeredOutsideBots: () => registeredOutsideLoopBots(getDb(), installed()),
    botAccessConfigured: slug => slug in CHAT_BOTS || slug in OUTSIDE_ROWS,
  })

  const issue = (who: Parameters<typeof createAgentKey>[0], label: string, workspaces: string[] | null) => {
    const k = createAgentKey(who, { label, workspaces })
    if (!k.ok) throw new Error(k.error)
    return k.key.token
  }
  keyA = issue({ id: ADMIN, role: 'admin' }, 'shared opkit key', [A])
  memberKey = issue({ id: MEMBER, role: 'member' }, 'member key', null)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/loops', loopsRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('which names resolve', () => {
  it('a registered outside bot resolves by name, alias or slug to its first registry chat slug; nothing else does', () => {
    const deps = {
      installedBotSlugs: () => Object.keys(CHAT_BOTS),
      botWorkspaceAllowlist: () => null,
      botMayUseWorkspace: () => true,
      registeredOutsideBots: () => registeredOutsideLoopBots(getDb(), Object.keys(CHAT_BOTS)),
    }
    for (const n of ['Operation Kit', 'operation kit', 'Grok: Operation Kit', 'OperationKit', 'operation-kit', 'operationkit']) {
      expect(resolveLoopBotSlug(n, deps), n).toBe('operation-kit')
    }
    expect(resolveLoopBotSlug('operation-kit-dev', deps)).toBe('operation-kit-dev')
    expect(resolveLoopBotSlug('Ops Helper', deps)).toBe('ops-helper')
    for (const n of ['Operaton Kit', 'Operation Kit Dev', 'ghost-bot', '', '   ', 'Nameless Assistant', 'General', 'general']) {
      expect(resolveLoopBotSlug(n, deps), n).toBeNull()
    }
    expect(resolveLoopBotSlug(42, deps)).toBeNull()
  })
})

describe('starting a loop owned by a registered outside bot', () => {
  let loopId: number

  it('a person + agent key starts one with owner_bot "Operation Kit": 201, owned by operation-kit, not operation-kit-dev', async () => {
    const r = await startLoop(bearer(keyA), { title: 'Memory improvement: decision-rationale audit', owner_bot: 'Operation Kit' })
    expect(r.status).toBe(201)
    expect(r.json.loop.owner_bot).toBe('operation-kit')
    expect(r.json.loop.owner_bot).not.toBe('operation-kit-dev')
    loopId = r.json.loop.id
    const row = getDb().prepare('SELECT owner_bot FROM loops WHERE id = ?').get(loopId) as { owner_bot: string }
    expect(row.owner_bot).toBe('operation-kit')
  })

  it('a member in the browser may name it too (bounded by the member\'s own workspaces)', async () => {
    const ok = await startLoop(asUser(MEMBER), { title: 'Second outside-owned loop', owner_bot: 'Grok: Operation Kit' })
    expect(ok.status).toBe(201)
    expect(ok.json.loop.owner_bot).toBe('operation-kit')
    const elsewhere = await startLoop(bearer(memberKey), { workspace: B, title: 'Not my workspace', owner_bot: 'Operation Kit' })
    expect(elsewhere.status).toBe(403)
  })

  it('an unknown name, a typo, an empty owner and an uninstalled slug are still refused', async () => {
    const typo = await startLoop(bearer(keyA), { title: 'Typo owner', owner_bot: 'Operaton Kit' })
    expect(typo.status).toBe(400)
    expect(typo.json.code).toBe('invalid_input')
    const empty = await startLoop(bearer(keyA), { title: 'Empty owner', owner_bot: '' })
    expect(empty.status).toBe(400)
    const missing = await startLoop(bearer(keyA), { title: 'Missing owner' })
    expect(missing.status).toBe(400)
    const ghost = await startLoop(bearer(keyA), { title: 'Ghost owner', owner_bot: 'ghost-bot' })
    expect(ghost.status).toBe(403)
    expect(ghost.json.code).toBe('not_allowed')
    const nameless = await startLoop(bearer(keyA), { title: 'No slug owner', owner_bot: 'Nameless Assistant' })
    expect(nameless.status).toBe(400)
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM loops WHERE title IN ('Typo owner','Empty owner','Missing owner','Ghost owner','No slug owner')").get()).toEqual({ n: 0 })
  })

  it('an admin-set workspace access row still binds an outside bot', async () => {
    const refused = await startLoop(bearer(keyA), { title: 'Helper in alpha', owner_bot: 'Ops Helper' })
    expect(refused.status).toBe(403)
    expect(refused.json.code).toBe('not_allowed')
  })

  it('reads and filters see the same identity by name or slug', async () => {
    const byName = await call('GET', `/api/loops?workspace=${A}&owner_bot=${encodeURIComponent('Operation Kit')}`, bearer(keyA))
    expect(byName.status).toBe(200)
    const ids = (byName.json.loops as Array<{ id: number }>).map(l => l.id)
    expect(ids).toContain(loopId)
    const bySlug = await call('GET', `/api/loops?workspace=${A}&owner_bot=operation-kit`, bearer(keyA))
    expect((bySlug.json.loops as Array<{ id: number }>).map(l => l.id)).toEqual(ids)
    const typo = await call('GET', `/api/loops?owner_bot=${encodeURIComponent('Operaton Kit')}`, bearer(keyA))
    expect(typo.status).toBe(400)
  })

  it('as_bot "Operation Kit" acts as the owner: update, link cards, complete', async () => {
    const upd = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'Started the audit.', as_bot: 'Operation Kit' })
    expect(upd.status).toBe(201)
    expect(upd.json.kind).toBe('update')
    const e = getDb().prepare('SELECT actor_type, actor FROM loop_events WHERE id = ?').get(upd.json.event_id)
    expect(e).toEqual({ actor_type: 'bot', actor: 'operation-kit' })

    const c1 = card('Decision rationale audit', A)
    const c2 = card('Tortoise follow-up', A)
    const link = await call('POST', `/api/loops/${loopId}/cards`, bearer(keyA), { card_ids: [c1, c2], as_bot: 'operation-kit' })
    expect(link.status).toBe(200)
    expect(link.json.linked).toEqual([c1, c2])

    const running = await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 's', outcomes: [{ criterion: 'c', evidence: 'e' }], as_bot: 'Operation Kit' })
    expect(running.status).toBe(409)
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id IN (?, ?)").run(c1, c2)
    const done = await call('POST', `/api/loops/${loopId}/complete`, bearer(keyA), { summary: 'Audit done', outcomes: [{ criterion: 'Audited', evidence: `card #${c1}` }], as_bot: 'Operation Kit' })
    expect(done.status).toBe(200)
    expect(done.json.loop).toMatchObject({ state: 'review', owner_bot: 'operation-kit' })
  })

  it('as_bot with an unknown name or an uninstalled slug is still refused', async () => {
    const typo = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'x', as_bot: 'Operaton Kit' })
    expect(typo.status).toBe(400)
    const ghost = await call('POST', `/api/loops/${loopId}/updates`, bearer(keyA), { body: 'x', as_bot: 'ghost-bot' })
    expect(ghost.status).toBe(403)
    expect(ghost.json.code).toBe('bot_refused')
  })

  it('the chat bot operation-kit-dev is NOT the owner of an Operation Kit loop', async () => {
    const r = await startLoop(bearer(keyA), { title: 'Owned by the outside bot only', owner_bot: 'Operation Kit' })
    expect(r.status).toBe(201)
    const devLink = await call('POST', `/api/loops/${r.json.loop.id}/cards`, bearer(keyA), { card_ids: [card('dev tries', A)], as_bot: 'operation-kit-dev' })
    expect(devLink.status).toBe(403)
    expect(devLink.json.code).toBe('not_owner')
    // The outside bot can add the chat bot as a helper, and hand off to it by slug.
    const help = await call('POST', `/api/loops/${r.json.loop.id}/helpers`, bearer(keyA), { bot: 'operation-kit-dev', as_bot: 'Operation Kit' })
    expect(help.status).toBe(200)
  })
})

describe('installed chat-bot owners are unchanged', () => {
  it('operation-kit-dev owns a loop by its slug, and as_bot works as before', async () => {
    const r = await startLoop(bearer(keyA), { title: 'Dev-owned loop', owner_bot: 'operation-kit-dev' })
    expect(r.status).toBe(201)
    expect(r.json.loop.owner_bot).toBe('operation-kit-dev')
    const upd = await call('POST', `/api/loops/${r.json.loop.id}/updates`, bearer(keyA), { body: 'ok', as_bot: 'operation-kit-dev' })
    expect(upd.status).toBe(201)
    const asOutside = await call('POST', `/api/loops/${r.json.loop.id}/updates`, bearer(keyA), { body: 'not mine', as_bot: 'Operation Kit' })
    expect(asOutside.status).toBe(403)
  })
})
