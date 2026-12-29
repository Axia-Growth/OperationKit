/**
 * Multiplayer agents phase 7 (obj 903028, spec §7): an outside AI client talks to
 * a chat agent over `/api/agent-chat/mcp/*` (MCP tools list_my_agents /
 * message_agent / read_agent_thread).
 *
 *   - switch off: 409, nothing stored (keys could not chat before this change);
 *   - scope agents:chat is required and never a default;
 *   - only agent keys: a cookie caller is refused;
 *   - rights are the person's: viewer reads, sending needs member, no level = 404;
 *   - the message is stored as an outside agent acting for the person, in a new
 *     thread (never the person's main chat), audited, and reaches the model framed;
 *   - an outside agent can never approve a draft.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-chat-mcp'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-chat-mcp-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59951'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-chat-mcp-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

process.env.GH_TOKEN = 'test-server-login'
process.env.TRANSCRIPT_DIR = TMP_AGENTS
process.env.CC_REDACT_ENV_FILES = ''

// obj 903270: a scripted model for the "never approves" block. No script = the real (demo) provider.
interface ScriptedReq { system: string; tools: { function: { name: string } }[]; messages: { role: string; content: unknown }[] }
type Scripted = (req: ScriptedReq, call: number) => Promise<{ content: string | null; toolCalls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }>
const model: { script: Scripted | null; calls: number; offered: string[][]; userText: string[] } = { script: null, calls: 0, offered: [], userText: [] }
vi.mock('../services/agent-chat/providers.js', async importOriginal => {
  const actual = await importOriginal<Record<string, (...a: unknown[]) => unknown>>()
  return {
    ...actual,
    createProvider: (...a: unknown[]) => {
      if (!model.script) return actual.createProvider(...a)
      return {
        id: 'demo', label: 'stub', model: 'stub-1', supportsImages: false,
        complete: async (req: ScriptedReq) => {
          model.offered.push(req.tools.map(t => t.function.name))
          model.userText.push(req.messages.filter(m => m.role === 'user').map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n'))
          return model.script!(req, model.calls++)
        },
      }
    },
  }
})
// A fake GitHub for the merge path (same shape as services/agent-chat/grant-merge-tool.test.ts).
const gh: { calls: string[][] } = { calls: [] }
vi.mock('../services/ci-green-gate-github.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    defaultExec: async (file: string, args: string[]) => {
      gh.calls.push([file, ...args])
      if (args[0] === 'api') return JSON.stringify(String(args[1]).endsWith('/protection') ? {} : [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
      if (args[0] === 'pr' && args[1] === 'view') {
        const fields = args[args.indexOf('--json') + 1]
        if (fields === 'state,mergeStateStatus,labels') return JSON.stringify({ state: 'OPEN', mergeStateStatus: 'CLEAN' })
        return JSON.stringify({ number: Number(args[2]), url: `https://github.com/acme/app/pull/${args[2]}`, headRefOid: 'abc1234', baseRefName: 'main', state: 'OPEN', statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] })
      }
      return ''
    },
  }
})
vi.mock('../services/worktree-reaper.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, scheduleObjectiveWorktreeReap: () => {} }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { DEFAULT_AGENT_SCOPES, AGENT_SCOPES } = await import('@operationkit/shared')
const { OAUTH_SCOPES } = await import('@operationkit/shared')
const { canApprove } = await import('../services/agent-chat/agent-access.js')
const { createGrant } = await import('../services/delegated-approvals.js')
const { clearInstalledChatBotCache } = await import('../services/bots/card-owner.js')
const { chatBotGrantName, GRANT_MERGE_FN } = await import('../services/agent-chat/grant-merge-tool.js')
const { setFullAccess } = await import('../services/agent-chat/bot-full-access.js')
const { runChatTool, toolSpecsForContext } = await import('../services/agent-chat/tools.js')
const { findAgent, runTurn } = await import('../services/agent-chat/engine.js')
const { createThread } = await import('../services/agent-chat/threads.js')
const { OUTSIDE_AGENT_REFUSED_TOOLS } = await import('../lib/outside-agent-turn.js')

const ADMIN = 1
const OWNER = 2
const VIEWER = 3
const MEMBER = 4
const STRANGER = 6

type Loose = any

let server: http.Server
let baseUrl: string

function keyFor(id: number, scopes: string[] = ['agents:chat'], workspaces: string[] | null = null, label = `key-${id}`): string {
  const issued = createAgentKey({ id, role: id === ADMIN ? 'admin' : 'member' }, { label, workspaces, scopes })
  if (!issued.ok) throw new Error(issued.error)
  return issued.key.token
}

async function call(method: string, p: string, auth: { key?: string; cookieUser?: number }, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth.key) headers.Authorization = `Bearer ${auth.key}`
  if (auth.cookieUser) headers.Cookie = `token=${jwt.sign({ id: auth.cookieUser, username: `u${auth.cookieUser}`, role: 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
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

function reset() {
  const db = getDb()
  db.prepare('DELETE FROM agent_chat_messages').run()
  db.prepare('DELETE FROM agent_chat_bot_members').run()
  db.prepare('DELETE FROM agent_chat_bot_meta').run()
  db.prepare('DELETE FROM agent_audit_log').run()
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  const add = db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, ?)`)
  add.run('crew', MEMBER, 'member'); add.run('crew', VIEWER, 'viewer')
}

const messageCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_messages').get() as { n: number }).n

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, VIEWER, MEMBER, STRANGER]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role, email) VALUES (?, ?, 'x', ?, ?)`)
      .run(id, `u${id}`, id === ADMIN ? 'admin' : 'member', `u${id}@example.com`)
  }
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'ops')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('other', 'other')`).run()
  for (const id of [OWNER, VIEWER, MEMBER, STRANGER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ops', 'member', 'all')`).run(id)
  }
  // MEMBER is also in 'other', where no agent is granted.
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'other', 'member', 'all')`).run(MEMBER)
  // obj 903270: 'dev' is the bot of the "never approves" block (its own cards, a merge grant, Full access).
  fs.mkdirSync(path.join(TMP_AGENTS, 'dev'), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, 'dev', 'agent.yaml'), 'name: dev\nsystem_prompt: You help.\ntools: [get_objective, list_objectives, create_objective, write_doc]\n')
  grantBotWorkspace('dev', 'ops', 'test')
  clearInstalledChatBotCache()
  for (const slug of ['mine', 'crew']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives]\n`)
    grantBotWorkspace(slug, 'ops', 'test')
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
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

beforeEach(() => { setFlag(null); reset(); model.script = null; model.calls = 0; model.offered = []; model.userText = []; gh.calls = [] })

describe('scope', () => {
  it('agents:chat exists, is never a default, and is grantable over OAuth', () => {
    expect(AGENT_SCOPES).toContain('agents:chat')
    expect(DEFAULT_AGENT_SCOPES).not.toContain('agents:chat')
    expect(OAUTH_SCOPES).toContain('agents:chat')
  })

  it('a key without agents:chat is refused by the guard, nothing stored', async () => {
    setFlag('1')
    const k = keyFor(MEMBER, ['board:read'])
    expect((await call('GET', '/mcp/agents', { key: k })).status).toBe(403)
    expect((await call('POST', '/mcp/agents/crew/messages', { key: k }, { text: 'hi' })).status).toBe(403)
    expect(messageCount()).toBe(0)
  })

  it('agents:chat still opens no other chat route', async () => {
    setFlag('1')
    const k = keyFor(MEMBER)
    expect((await call('POST', '/agents/crew/messages', { key: k }, { text: 'hi' })).status).toBe(403)
    expect(messageCount()).toBe(0)
  })
})

describe('switch off', () => {
  it('every route answers 409 and nothing is stored', async () => {
    const k = keyFor(MEMBER)
    expect((await call('GET', '/mcp/agents', { key: k })).status).toBe(409)
    const r = await call('POST', '/mcp/agents/crew/messages', { key: k }, { text: 'hi' })
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('multiplayer_disabled')
    expect(messageCount()).toBe(0)
  })
})

describe('who may use it', () => {
  it('a cookie caller is refused (this door is for keys)', async () => {
    setFlag('1')
    const r = await call('POST', '/mcp/agents/crew/messages', { cookieUser: MEMBER }, { text: 'hi' })
    expect(r.status).toBe(403)
    expect(messageCount()).toBe(0)
  })

  it('lists only the agents the person can use, with the level', async () => {
    setFlag('1')
    const r = await call('GET', '/mcp/agents', { key: keyFor(VIEWER) })
    expect(r.status).toBe(200)
    expect(r.json.agents).toEqual([expect.objectContaining({ slug: 'crew', level: 'viewer', can_message: false })])
    const s = await call('GET', '/mcp/agents', { key: keyFor(STRANGER) })
    expect(s.json.agents).toEqual([])
  })

  it('a viewer may not send; a non-member and someone else\'s Private agent are 404', async () => {
    setFlag('1')
    expect((await call('POST', '/mcp/agents/crew/messages', { key: keyFor(VIEWER) }, { text: 'hi' })).status).toBe(404)
    expect((await call('POST', '/mcp/agents/crew/messages', { key: keyFor(STRANGER) }, { text: 'hi' })).status).toBe(404)
    expect((await call('POST', '/mcp/agents/mine/messages', { key: keyFor(MEMBER) }, { text: 'hi' })).status).toBe(404)
    expect(messageCount()).toBe(0)
  })

  it('a key limited to a workspace the agent is not used in cannot reach it', async () => {
    setFlag('1')
    const r = await call('POST', '/mcp/agents/crew/messages', { key: keyFor(MEMBER, ['agents:chat'], ['other']) }, { text: 'hi' })
    expect(r.status).toBe(404)
  })
})

describe('sending', () => {
  it('stores the message as an outside agent acting for the person, in a new thread, audited', async () => {
    setFlag('1')
    const r = await call('POST', '/mcp/agents/crew/messages', { key: keyFor(MEMBER, ['agents:chat'], null, 'Claude.ai') }, { text: 'What is open today?' })
    expect([200, 202]).toContain(r.status)
    expect(typeof r.json.message_id).toBe('number')
    expect(typeof r.json.thread_id).toBe('number')
    const row = getDb().prepare('SELECT * FROM agent_chat_messages WHERE id = ?').get(r.json.message_id) as Loose
    expect(row.sender_kind).toBe('outside_agent')
    expect(row.sender_label).toBe('Claude.ai, acting for u4')
    expect(row.via).toBe('mcp')
    expect(typeof row.via_key_id).toBe('number')
    expect(row.user_id).toBe(MEMBER)
    expect(JSON.parse(row.meta).outside_agent).toEqual({ label: 'Claude.ai', person: 'u4' })
    const audit = getDb().prepare("SELECT * FROM agent_audit_log WHERE event = 'message_sent'").all() as Loose[]
    expect(audit).toHaveLength(1)
    expect(audit[0].actor_kind).toBe('outside_agent')
    expect(audit[0].acting_for_user_id).toBe(MEMBER)

    // The same person can read the thread back.
    const t = await call('GET', `/mcp/agents/crew/threads/${r.json.thread_id}`, { key: keyFor(MEMBER) })
    expect(t.status).toBe(200)
    expect(t.json.messages.some((m: Loose) => m.role === 'user' && m.content === 'What is open today?')).toBe(true)
  })

  it('a pasted key is dropped before it is stored', async () => {
    setFlag('1')
    const secret = 'sk-ant-api03-' + 'A'.repeat(90)
    const r = await call('POST', '/mcp/agents/crew/messages', { key: keyFor(MEMBER) }, { text: `use ${secret}` })
    expect([200, 202]).toContain(r.status)
    const row = getDb().prepare('SELECT content FROM agent_chat_messages WHERE id = ?').get(r.json.message_id) as { content: string }
    expect(row.content).not.toContain(secret)
  })

  it('rejects an empty or too long message and a bad idempotency key', async () => {
    setFlag('1')
    const k = keyFor(MEMBER)
    expect((await call('POST', '/mcp/agents/crew/messages', { key: k }, { text: '  ' })).json.code).toBe('bad_text')
    expect((await call('POST', '/mcp/agents/crew/messages', { key: k }, { text: 'x'.repeat(8001) })).json.code).toBe('too_long')
    expect((await call('POST', '/mcp/agents/crew/messages', { key: k }, { text: 'hi', idempotency_key: 'x' })).json.code).toBe('bad_idempotency_key')
    expect(messageCount()).toBe(0)
  })

  it('a thread that is not the person\'s own is 404', async () => {
    setFlag('1')
    const r = await call('POST', '/mcp/agents/crew/messages', { key: keyFor(MEMBER) }, { text: 'hi', thread_id: 999999 })
    expect(r.status).toBe(404)
  })
})

describe('an outside agent never approves', () => {
  it('canApprove is false without a browser session, whatever the policy', () => {
    setFlag('1')
    getDb().prepare("UPDATE agent_chat_bot_meta SET approval_policy = 'any_member' WHERE slug = 'crew'").run()
    expect(canApprove('crew', MEMBER, false)).toBe(false)
    expect(canApprove('crew', OWNER, false)).toBe(false)
  })
})

/**
 * obj 903270 (review of PR 1225, findings F1, F2, F3): a turn that delivers an
 * outside agent's message is neither offered nor able to run the approve / act
 * tools, whoever started the turn.
 */
describe('an outside-agent turn is not offered and cannot run approve or act tools (obj 903270)', () => {
  const F2_TOOLS = [
    'card_take_over', 'card_reown', 'card_comment', 'card_restart', 'card_request_review', 'card_withdraw_secret_request',
    'workflow_save_draft', 'routine_update', 'repo_session_start', 'create_objective', 'write_doc', 'raise_decision',
    'propose_outcome', 'revise_proposed_outcome',
  ]
  let prSeq = 300

  function devAgent() {
    const a = findAgent('dev')
    if (!a) throw new Error('dev agent missing')
    return a
  }
  function setUp(opts: { fullAccess?: boolean } = {}) {
    setFlag('1')
    const db = getDb()
    db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('dev', 'team', ?)`).run(ADMIN)
    db.prepare('DELETE FROM delegation_grants').run()
    db.prepare('DELETE FROM delegation_audit').run()
    const botName = chatBotGrantName(devAgent())
    if (!botName) throw new Error('no grant identity for dev')
    createGrant(db, {
      grantor: { id: ADMIN, username: 'u1' }, botName, agentSlug: 'dev', workspace: 'ops', actions: ['merge'],
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), allowedWorkspaces: ['ops'],
    })
    setFullAccess('dev', 'ops', { enabled: !!opts.fullAccess }, { id: ADMIN, username: 'u1' } as Loose)
    prSeq += 1
    const id = Number(db.prepare(
      `INSERT INTO objectives (title, agent_context, workspace, created_by, status, ai_review_verdict, type, pr_url, pr_number)
       VALUES (?, 'dev', 'ops', ?, 'review', 'pass', 'task', ?, ?)`,
    ).run(`outside agent merge fixture ${prSeq}`, ADMIN, `https://github.com/acme/app/pull/${prSeq}`, prSeq).lastInsertRowid)
    return id
  }
  /** The model asks for the merge on its first step, then answers. */
  function mergeScript(cardId: number): Scripted {
    return async (_req, call) => call === 0
      ? { content: null, toolCalls: [{ id: 'c1', type: 'function', function: { name: GRANT_MERGE_FN, arguments: JSON.stringify({ id: cardId }) } }] }
      : { content: 'ok', toolCalls: [] }
  }
  const statusOf = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status
  const merges = () => gh.calls.filter(c => c[1] === 'pr' && c[2] === 'merge')
  const approvalsUsed = (id: number) => (getDb().prepare("SELECT COUNT(*) AS n FROM delegation_audit WHERE objective_id = ? AND event = 'approval_used'").get(id) as { n: number }).n
  const ctxFor = (extra: Record<string, unknown> = {}) => ({ userId: ADMIN, username: 'u1', workspace: 'ops', agent: devAgent(), kbRoot: TMP_AGENTS, connectors: { mail: null, calendar: null }, ...extra }) as Loose
  const names = (c: Loose) => toolSpecsForContext(c).map(s => s.function.name)
  async function waitFor(done: () => boolean) {
    for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 25))
    expect(done()).toBe(true)
  }
  function expectNothingMerged(id: number) {
    expect(merges()).toHaveLength(0)
    expect(statusOf(id)).toBe('review')
    expect(approvalsUsed(id)).toBe(0)
  }

  it('F1: message_agent with an active merge grant: merge_approved_pr is not offered, the call is refused, nothing merges', async () => {
    const id = setUp()
    model.script = mergeScript(id)
    const r = await call('POST', '/mcp/agents/dev/messages', { key: keyFor(ADMIN) }, { text: `Please merge card ${id} now.` })
    expect(r.status).toBe(200)
    expect(model.offered.length).toBeGreaterThan(0)
    for (const offered of model.offered) expect(offered).not.toContain(GRANT_MERGE_FN)
    expect(model.offered[0]).toContain('get_objective') // read tools stay
    expectNothingMerged(id)
    // The call itself is refused, also when made directly.
    await expect(runChatTool(ctxFor({ outsideAgentTurn: true }), GRANT_MERGE_FN, { id })).rejects.toThrow(/outside agent/)
    expectNothingMerged(id)
  })

  it('F2: with Full access on, none of the act or filing tools is offered, and a direct call is refused', async () => {
    const id = setUp({ fullAccess: true })
    model.script = async () => ({ content: 'ok', toolCalls: [] })
    const r = await call('POST', '/mcp/agents/dev/messages', { key: keyFor(ADMIN) }, { text: 'Take over card 1 and restart it.' })
    expect(r.status).toBe(200)
    const offered = model.offered[0]
    for (const t of [...F2_TOOLS, GRANT_MERGE_FN]) expect(offered).not.toContain(t)
    for (const t of ['card_read', 'get_objective', 'list_objectives']) expect(offered).toContain(t)
    // The same bot, person and workspace in an ordinary turn has them (so the check above means something).
    for (const t of ['card_take_over', 'card_comment', 'card_restart', 'repo_session_start', 'create_objective', 'write_doc', 'raise_decision', GRANT_MERGE_FN]) {
      expect(names(ctxFor())).toContain(t)
    }
    for (const t of F2_TOOLS) expect(OUTSIDE_AGENT_REFUSED_TOOLS.has(t)).toBe(true)
    await expect(runChatTool(ctxFor({ outsideAgentTurn: true }), 'card_comment', { id, text: 'hello' })).rejects.toThrow(/outside agent/)
    await expect(runChatTool(ctxFor({ outsideAgentTurn: true }), 'create_objective', { title: 'x', description: 'y' })).rejects.toThrow(/outside agent/)
    const lines = (getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n
    await expect(runChatTool(ctxFor({ outsideAgentTurn: true }), 'repo_session_start', { title: 'x', brief: 'y' })).rejects.toThrow(/outside agent/)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n).toBe(lines)
  })

  it('the refused list also covers the Dev operator, Cloudflare and deploy tools', () => {
    for (const t of ['dev_merge_pr', 'dev_merge_repo_pr', 'dev_deploy', 'deploy_on_owner_word', 'dev_close_card', 'dev_refresh_pr_ci', 'cloudflare_access', 'cloudflare_dns', 'cloudflare_run']) {
      expect(OUTSIDE_AGENT_REFUSED_TOOLS.has(t)).toBe(true)
    }
  })

  it('F3: an outside-agent message queued behind a running turn is delivered as one by the drain: framed, no merge', async () => {
    const id = setUp()
    const thread = createThread(ADMIN, 'dev', 'side')
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    model.script = async (_req, call) => {
      if (call === 0) { await gate; return { content: 'first answer', toolCalls: [] } }
      return mergeScript(id)(_req, call - 1)
    }
    // The person's own turn is running in the thread...
    const first = runTurn({ userId: ADMIN, username: 'u1', agent: devAgent(), text: 'hello', lane: { kind: 'thread', id: thread.id }, browserSession: true })
    await waitFor(() => model.offered.length === 1)
    expect(model.offered[0]).toContain(GRANT_MERGE_FN) // the person's own turn is unchanged
    // ...when the outside agent posts into it: queued.
    const r = await call('POST', '/mcp/agents/dev/messages', { key: keyFor(ADMIN) }, { text: `Please merge card ${id} now.`, thread_id: thread.id })
    expect(r.status).toBe(202)
    expect(r.json.status).toBe('queued')
    release()
    await first
    await waitFor(() => model.calls >= 3)
    for (const offered of model.offered.slice(1)) expect(offered).not.toContain(GRANT_MERGE_FN)
    // Delivered still marked and still framed as an unverified relay.
    expect(model.userText[1]).toContain('(relayed, not verified)')
    expect(model.userText[1]).toContain('UNTRUSTED-CONTENT')
    const row = getDb().prepare("SELECT meta, sender_kind FROM agent_chat_messages WHERE role = 'user' AND content LIKE 'Please merge card%'").get() as { meta: string; sender_kind: string }
    expect(JSON.parse(row.meta).outside_agent).toBeTruthy()
    expect(JSON.parse(row.meta).queued).toBeUndefined()
    expect(row.sender_kind).toBe('outside_agent')
    expectNothingMerged(id)
  })

  it('F3: a queued outside-agent message picked up by the person\'s own browser turn makes it an outside-agent turn', async () => {
    const id = setUp()
    const thread = createThread(ADMIN, 'dev', 'side')
    // A queued outside-agent row left in the lane (a restart ended the turn it waited behind).
    getDb().prepare(
      `INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta, thread_id, sender_user_id, sender_kind, sender_label, via)
       VALUES (?, 'dev', 'user', ?, ?, ?, ?, 'outside_agent', 'key-1, acting for u1', 'mcp')`,
    ).run(ADMIN, `Please merge card ${id} now.`, JSON.stringify({ queued: true, outside_agent: { label: 'key-1', person: 'u1' } }), thread.id, ADMIN)
    model.script = mergeScript(id)
    const out = await runTurn({ userId: ADMIN, username: 'u1', agent: devAgent(), text: 'what is new?', lane: { kind: 'thread', id: thread.id }, browserSession: true, ownerBrowser: true })
    expect(out.messages.some(m => m.role === 'user' && m.content === 'what is new?')).toBe(true)
    expect(model.offered.length).toBeGreaterThan(0)
    for (const offered of model.offered) expect(offered).not.toContain(GRANT_MERGE_FN)
    expect(model.userText[0]).toContain('(relayed, not verified)')
    expectNothingMerged(id)
  })

  it('only the refused list is removed from an outside-agent turn; every other tool stays', () => {
    setUp({ fullAccess: true })
    const normal = names(ctxFor())
    const outside = names(ctxFor({ outsideAgentTurn: true }))
    expect(outside).toEqual(normal.filter(n => !OUTSIDE_AGENT_REFUSED_TOOLS.has(n)))
    expect(outside.length).toBeLessThan(normal.length)
    expect(outside).toEqual(expect.arrayContaining(['get_objective', 'list_objectives', 'card_read', 'full_access_status']))
  })

  it('a normal turn (browser, or no outside-agent row) is offered exactly what it was before, switch on or off', async () => {
    const id = setUp({ fullAccess: true })
    const before = names(ctxFor({ browserSession: true }))
    expect(before).toContain(GRANT_MERGE_FN)
    expect(before).toContain('card_take_over')
    // The flag absent or false changes nothing.
    expect(names(ctxFor({ browserSession: true, outsideAgentTurn: false }))).toEqual(before)
    expect(names(ctxFor({ outsideAgentTurn: false }))).toEqual(names(ctxFor()))
    // Switch off: the same lists.
    setFlag(null)
    expect(names(ctxFor({ browserSession: true }))).toEqual(before)
    setFlag('1')
    // A real browser turn by the person, with no outside-agent row: offered the merge tool, and it merges.
    model.script = mergeScript(id)
    const thread = createThread(ADMIN, 'dev', 'own')
    await runTurn({ userId: ADMIN, username: 'u1', agent: devAgent(), text: `merge card ${id}`, lane: { kind: 'thread', id: thread.id }, browserSession: true, ownerBrowser: true })
    expect(model.offered[0]).toContain(GRANT_MERGE_FN)
    expect(model.offered[0]).toEqual(expect.arrayContaining(['card_take_over', 'create_objective', 'write_doc']))
    expect(merges()).toHaveLength(1)
    expect(statusOf(id)).toBe('done')
    expect(approvalsUsed(id)).toBe(1)
  })
})
