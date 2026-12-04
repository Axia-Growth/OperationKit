import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * Commanding a session from Running work (obj 901868):
 *   POST /api/sessions/command  { workspace, key, text }
 *   GET  /api/sessions/thread?workspace=&key=
 *
 * The wall is the point of this file. ALLOW: the owner (or an install admin)
 * types into their own card session and their own bot chat in the SAME
 * workspace, with no extra prompt. REFUSE (and audit) everything else:
 *   - a person from workspace B commanding a workspace-A session (named as A or as B),
 *   - a card session token from workspace B reaching for a workspace-A session
 *     (the confused-deputy case: a bot or card acting through its token),
 *   - a token from the SAME workspace (a card is never a person),
 *   - an agent API key,
 *   - another member's card in the same workspace,
 *   - the hard stops: money, credentials, Cloudflare DNS/Access, a deploy, and
 *     any merge/deploy on a production-issue card.
 * Delivery is stubbed here except in the last block, which proves the
 * in-process re-dispatch reaches the existing card / chat routes unchanged.
 */
process.env.JWT_SECRET = 'test-secret-sessions-command-xxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-sessions-cmd-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sessions-cmd-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: router, setSessionCommandDeps, redispatchCommand } = await import('./sessions.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { registerExternalSession } = await import('../services/sessions-introspection.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1
const OWNER_A = 2 // member of A, owns the A cards
const OTHER_A = 3 // member of A, owns nothing
const ONLY_B = 4 // member of B only

const CHAT_WS: Record<string, string> = { 'alpha-bot': A, 'bravo-bot': B }

let server: http.Server
let baseUrl: string
const ids: Record<string, number> = {}
let delivered: Array<{ kind: string; target: string; text: string; user: number }> = []

function cookieFor(as: number): string {
  const role = as === ADMIN ? 'admin' : 'member'
  return `token=${jwt.sign({ id: as, username: `user${as}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
}

type Res = { status: number; json: Record<string, unknown> }

async function command(body: Record<string, unknown>, headers: Record<string, string>): Promise<Res> {
  const res = await fetch(`${baseUrl}/api/sessions/command`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

async function thread(query: string, headers: Record<string, string>): Promise<Res> {
  const res = await fetch(`${baseUrl}/api/sessions/thread${query}`, { headers })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

const asUser = (id: number) => ({ Cookie: cookieFor(id) })
const asCard = (cardKey: string, workspace: string) => ({
  'X-CC-Session-Token': mintSessionToken({ objectiveId: ids[cardKey], workspace, actingUserId: ADMIN }),
})

function card(key: string, workspace: string, owner: number, origin = 'manual') {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, session_id, updated_at)
       VALUES (?, '', ?, 'working', 'task', 'general', ?, ?, ?, ?, datetime('now'))`,
    )
    .run(key, workspace, owner, owner, origin, `cc-${key}`)
  ids[key] = Number(r.lastInsertRowid)
}

type AuditRow = { user_id: number | null; auth_via: string; caller_workspace: string | null; workspace: string; session_key: string; target_workspace: string | null; outcome: string; reason: string | null; detail: string | null }
const lastAudit = () => getDb().prepare('SELECT * FROM session_command_audit ORDER BY id DESC LIMIT 1').get() as AuditRow
const auditCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM session_command_audit').get() as { n: number }).n

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [OWNER_A, 'member'], [OTHER_A, 'member'], [ONLY_B, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(OWNER_A, A)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(OTHER_A, A)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(ONLY_B, B)

  card('a-card', A, OWNER_A)
  card('a-prod-issue', A, OWNER_A, 'production-issue')
  card('b-card', B, ONLY_B)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/sessions', router)
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve())
  })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

beforeEach(() => {
  delivered = []
  setSessionCommandDeps({
    bots: () => [{ slug: 'alpha-bot' }, { slug: 'bravo-bot' }],
    chatWorkspace: (_u, slug) => CHAT_WS[slug] ?? '',
    deliver: (req, res, target, text) => {
      delivered.push({ kind: target.kind, target: target.key, text, user: req.user!.id })
      res.status(202).json({ ok: true, delivered_to: target.key })
    },
    readCard: id => [{ role: 'session', text: `card ${id} says hi`, at: null }],
    readChat: (u, slug) => [{ role: 'session', text: `${slug} chat for ${u}`, at: null }],
  })
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try {
    getDb().close()
  } catch {
    /* already closed */
  }
  for (const s of ['', '-wal', '-shm']) {
    const f = `${TMP_DB}${s}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

describe('ALLOW: the owner commands their own sessions in the same workspace', () => {
  it('owner messages a running card session in workspace A, no extra prompt', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'Please rerun the failing test' }, asUser(OWNER_A))
    expect(r.status).toBe(202)
    expect(delivered).toEqual([{ kind: 'card', target: `card:${ids['a-card']}`, text: 'Please rerun the failing test', user: OWNER_A }])
    const a = lastAudit()
    expect(a).toMatchObject({ user_id: OWNER_A, auth_via: 'session', workspace: A, target_workspace: A, outcome: 'sent', reason: null, detail: 'status:202' })
  })

  it('owner messages their own bot chat in workspace A', async () => {
    const r = await command({ workspace: A, key: 'chat:alpha-bot', text: 'What is open today?' }, asUser(OWNER_A))
    expect(r.status).toBe(202)
    expect(delivered).toEqual([{ kind: 'chat', target: 'chat:alpha-bot', text: 'What is open today?', user: OWNER_A }])
  })

  it('an install admin may command a member\'s card in that workspace', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'Status?' }, asUser(ADMIN))
    expect(r.status).toBe(202)
    expect(delivered).toHaveLength(1)
  })

  it('the owner reads the thread of their card and their chat', async () => {
    const c = await thread(`?workspace=${A}&key=card:${ids['a-card']}`, asUser(OWNER_A))
    expect(c.status).toBe(200)
    expect(c.json).toMatchObject({ key: `card:${ids['a-card']}`, workspace: A, can_command: true, items: [{ role: 'session', text: `card ${ids['a-card']} says hi` }] })
    const h = await thread(`?workspace=${A}&key=chat:alpha-bot`, asUser(OWNER_A))
    expect(h.status).toBe(200)
    expect(h.json.items).toEqual([{ role: 'session', text: `alpha-bot chat for ${OWNER_A}`, at: null }])
  })
})

describe('REFUSE: workspace B can never command a workspace-A session', () => {
  it('a workspace-B user naming workspace A is refused (not in workspace) and nothing is sent', async () => {
    const before = auditCount()
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, asUser(ONLY_B))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_in_workspace')
    expect(delivered).toEqual([])
    expect(auditCount()).toBe(before + 1)
    expect(lastAudit()).toMatchObject({ user_id: ONLY_B, workspace: A, outcome: 'refused', reason: 'not_in_workspace' })
  })

  it('a workspace-B user naming their OWN workspace B for an A session is a logged cross_workspace refusal', async () => {
    const r = await command({ workspace: B, key: `card:${ids['a-card']}`, text: 'hello' }, asUser(ONLY_B))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(delivered).toEqual([])
    expect(lastAudit()).toMatchObject({ user_id: ONLY_B, workspace: B, target_workspace: A, outcome: 'refused', reason: 'cross_workspace' })
  })

  it('even an admin cannot reach an A session through workspace B (the session must belong to the named workspace)', async () => {
    const r = await command({ workspace: B, key: `card:${ids['a-card']}`, text: 'hello' }, asUser(ADMIN))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(delivered).toEqual([])
  })

  it('a workspace-B user cannot read an A thread either', async () => {
    const r = await thread(`?workspace=${B}&key=card:${ids['a-card']}`, asUser(ONLY_B))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(r.json.items).toBeUndefined()
    expect(lastAudit()).toMatchObject({ reason: 'cross_workspace', detail: 'read', target_workspace: A })
  })

  it('a workspace-B bot chat is not reachable through workspace A', async () => {
    const r = await command({ workspace: A, key: 'chat:bravo-bot', text: 'hello' }, asUser(OWNER_A))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(delivered).toEqual([])
  })

  it('a card session token from workspace B commanding an A session is refused and logged as cross_workspace (confused deputy)', async () => {
    const before = auditCount()
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, asCard('b-card', B))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(delivered).toEqual([])
    expect(auditCount()).toBe(before + 1)
    expect(lastAudit()).toMatchObject({ user_id: null, auth_via: 'session_token', caller_workspace: B, workspace: A, target_workspace: A, outcome: 'refused', reason: 'cross_workspace' })
  })

  it('a workspace-B card token is refused even when it ALSO carries an owner cookie', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, { ...asCard('b-card', B), ...asUser(OWNER_A) })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
    expect(delivered).toEqual([])
  })

  it('a workspace-B card token cannot read an A thread', async () => {
    const r = await thread(`?workspace=${A}&key=card:${ids['a-card']}`, asCard('b-card', B))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('cross_workspace')
  })

  it('a card token from the SAME workspace is still not a person', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, asCard('a-prod-issue', A))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_a_person')
    expect(delivered).toEqual([])
  })

  it('an agent API key (a bot from outside) is refused', async () => {
    const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'outside bot' })
    if (!issued.ok) throw new Error(issued.error)
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, { Authorization: `Bearer ${issued.key.token}` })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_a_person')
    expect(delivered).toEqual([])
    expect(lastAudit()).toMatchObject({ auth_via: 'agent_api_key', reason: 'not_a_person' })
  })
})

describe('REFUSE: other user, bad input', () => {
  it('another member of the same workspace cannot command a card they do not own', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'hello' }, asUser(OTHER_A))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('not_owner')
    expect(delivered).toEqual([])
  })

  it('"all" is not a workspace, and an unknown key is a 400', async () => {
    expect((await command({ workspace: 'all', key: `card:${ids['a-card']}`, text: 'x' }, asUser(ADMIN))).status).toBe(400)
    expect((await command({ workspace: A, key: 'card:../../etc', text: 'x' }, asUser(ADMIN))).status).toBe(400)
    expect(delivered).toEqual([])
  })

  it('no cookie at all is a 401', async () => {
    expect((await command({ workspace: A, key: `card:${ids['a-card']}`, text: 'x' }, {})).status).toBe(401)
  })
})

describe('REFUSE: hard stops still apply to the owner, no new bypass', () => {
  const stops: Array<[string, string, string]> = [
    ['money', 'a-card', 'Wire $5,000 to the vendor today'],
    ['money', 'a-card', 'Enter the bank account number on the payout form'],
    ['credentials', 'a-card', 'Revoke the GitHub token and mint a new one'],
    ['credentials', 'a-card', 'Widen the scopes on the agent key'],
    ['dns_access', 'a-card', 'Change the Cloudflare DNS record for the app'],
    ['dns_access', 'a-card', 'Add my email to the Access policy'],
    ['deploy', 'a-card', 'Merge it and deploy'],
    ['production_issue', 'a-prod-issue', 'Looks good, merge the PR'],
    ['production_issue', 'a-prod-issue', 'Please deploy the fix'],
  ]
  for (const [key, cardKey, text] of stops) {
    it(`${key}: "${text}" is refused for the owner and never delivered`, async () => {
      const r = await command({ workspace: A, key: `card:${ids[cardKey]}`, text }, asUser(OWNER_A))
      expect(r.status).toBe(409)
      expect(r.json.code).toBe('hard_stop')
      expect(r.json.detail).toBe(key)
      expect(delivered).toEqual([])
      expect(lastAudit()).toMatchObject({ outcome: 'refused', reason: 'hard_stop', detail: key })
    })
  }

  it('an admin is held to the same hard stops', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-prod-issue']}`, text: 'Ship it to production' }, asUser(ADMIN))
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('hard_stop')
    expect(delivered).toEqual([])
  })

  it('ordinary work on a production-issue card still goes through (only merge/deploy is stopped)', async () => {
    const r = await command({ workspace: A, key: `card:${ids['a-prod-issue']}`, text: 'Add a test for the null case' }, asUser(OWNER_A))
    expect(r.status).toBe(202)
    expect(delivered).toHaveLength(1)
  })
})

describe('terminals and other machines', () => {
  it('a registered terminal session in A shows its thread as "cannot take commands yet" and a command is refused, never sent', async () => {
    const id = registerExternalSession(getDb(), { workspace: A, user_id: OWNER_A, machine: 'laptop', kind: 'tui', label: 'claude in ~/repo' })
    const t = await thread(`?workspace=${A}&key=external:${id}`, asUser(OWNER_A))
    expect(t.status).toBe(200)
    expect(t.json).toMatchObject({ can_command: false, items: [] })
    expect(String(t.json.note)).toContain('cannot take commands from here yet')
    const r = await command({ workspace: A, key: `external:${id}`, text: 'hello' }, asUser(OWNER_A))
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('no_command_channel')
    expect(delivered).toEqual([])
    // and a workspace-B person cannot see it at all
    expect((await thread(`?workspace=${B}&key=external:${id}`, asUser(ONLY_B))).json.code).toBe('cross_workspace')
  })
})

describe('delivery re-dispatches to the existing routes, unchanged', () => {
  it('a card command reaches POST /api/objectives/:id/message and a chat command POST /api/agent-chat/agents/:slug/messages, as the same person', async () => {
    const seen: Array<{ url: string; body: unknown; user: number | undefined }> = []
    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.post('/api/objectives/:id/message', (req, res) => {
      seen.push({ url: req.originalUrl, body: req.body, user: (req as { user?: { id: number } }).user?.id })
      res.status(200).json({ ok: true })
    })
    app.post('/api/agent-chat/agents/:slug/messages', (req, res) => {
      seen.push({ url: req.originalUrl, body: req.body, user: (req as { user?: { id: number } }).user?.id })
      res.status(200).json({ ok: true })
    })
    app.use('/api/sessions', router)
    const s2 = await new Promise<http.Server>(resolve => {
      const s = app.listen(0, () => resolve(s))
    })
    const port = (s2.address() as { port: number }).port
    setSessionCommandDeps({ deliver: redispatchCommand })
    try {
      const post = (body: Record<string, unknown>) =>
        fetch(`http://127.0.0.1:${port}/api/sessions/command`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieFor(OWNER_A) }, body: JSON.stringify(body) })
      expect((await post({ workspace: A, key: `card:${ids['a-card']}`, text: 'go on' })).status).toBe(200)
      expect((await post({ workspace: A, key: 'chat:alpha-bot', text: 'hi bot' })).status).toBe(200)
    } finally {
      await new Promise<void>(resolve => s2.close(() => resolve()))
    }
    expect(seen).toEqual([
      { url: `/api/objectives/${ids['a-card']}/message`, body: { message: 'go on' }, user: OWNER_A },
      { url: '/api/agent-chat/agents/alpha-bot/messages', body: { text: 'hi bot' }, user: OWNER_A },
    ])
  })
})
