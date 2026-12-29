/**
 * obj 905149 — the Needs access banner is never a dead end.
 *
 * your-org card #902998: worker agent example-cto, decision #529 answered A
 * (outcome `waiting_access`, Gmail read). The banner said "Open Settings", but
 * Settings cannot give Gmail to example-cto: its connector list is fixed in code
 * (`EXAMPLE_BOT_PACKS`, services/bot-session-scope.ts). There was no way to clear
 * the item, and it stayed after the card was done.
 *
 * Through the real decide route, the real access routes, the real Needs you
 * count and a temp DB:
 *   c1  code-locked agent: the server says Settings cannot grant it (no
 *       settings path, `settings_grantable: false`, `actions.dead_end`), in one
 *       plain line;
 *   c2  Dismiss removes the item from the list AND the badge count, writes an
 *       `objective_audit` row, and leaves every connector rule, bot read grant
 *       and secret allowlist row byte-for-byte unchanged;
 *   c3  Reassign lists only agents that can have the connector (never another
 *       agent whose own list lacks it), refuses any other agent, and moves the
 *       card to the chosen one, again without touching access;
 *   c4  an agent that CAN be granted the connector keeps a Settings link, and it
 *       points at that connector's "Who can use it" on Settings → Integrations;
 *   c5  a waiting_access item whose card is done or cancelled is not listed and
 *       not counted.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-access-905149-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-905149'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 4).toString('base64')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid-905149'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'not-a-real-secret'
process.env.APP_BASE_URL = 'https://ok.example.test'
process.env.AGENT_CHAT_BUILTINS = '0'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
const sendFollowUp = vi.hoisted(() => vi.fn((sid: string, _msg?: string) => sid))
vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp,
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => 'review',
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { default: accessNeedsRouter } = await import('./access-needs.js')
const { raiseDecision, getDecision } = await import('../services/decisions.js')
const google = await import('../services/user-google-connections.js')
const { setAccess } = await import('../connectors/access.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { invalidateAgentsCache } = await import('../services/agent-registry.js')
const { EXAMPLE_BOT_PACKS } = await import('../services/bot-session-scope.js')
const { needsYouCount } = await import('../services/needs-you-count.js')
const { recordGoogleAccessRequest, getGoogleAccessRequest } = await import('../services/google-access-requests.js')

type Loose = any
const WS = 'your-org'
const OWNER = 1
const MEMBER = 3
const READ = 'https://www.googleapis.com/auth/gmail.readonly'
const COMPOSE = 'https://www.googleapis.com/auth/gmail.compose'
/**
 * Code-locked WITHOUT Google. Card #902998's own agent was example-cto; since
 * obj 905138 (PR 1294) the CTO list has Google, so the SEO agent stands in for
 * "an agent whose fixed list lacks the connector".
 */
const LOCKED = 'example-seo'
/** Code-locked without Google too: must never be offered as a reassign target. */
const LOCKED2 = 'example-paid-ads'
/** Has Google on its own list: a valid reassign target. */
const CFO = 'example-cfo'
/** The owner's saved "Who can use it" rule: a real row, so a change to it would show in the snapshot. */
const RULE = { agents: null, workspaces: [WS, 'operationkit'], allow_delegated: false }
let server: http.Server
let base: string
let ownerCookie: string
let ownerBearer: string
let memberCookie: string

function connectGoogle(scopes: string[]) {
  google.upsert(OWNER, {
    googleEmail: 'operator@example.com', googleSub: 'sub-1', refreshToken: '1//operator-refresh-secret',
    accessToken: null, accessTokenExpiresAt: null, scopes: ['openid', ...scopes].join(' '), clientId: 'cid-905149',
  })
}

function card(agent: string, status = 'review'): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, session_id) VALUES ('Inbox sweep', ?, ?, ?, ?, 'cc-sess-902998')`,
  ).run(agent, WS, OWNER, status).lastInsertRowid)
}

const gmailBrief = {
  context: 'The reply sweep needs to read the inbox. The card only has draft access today, so it stopped.',
  question: 'Should the card get Gmail read access?',
  options: [
    { label: 'Add Gmail read access, then re-run', pros: ['Sweep finishes today'], cons: ['One more permission'], next: 'Once read access is on the card, I re-run the sweep.' },
    { label: 'Skip the sweep', pros: ['No new permission'], cons: ['Replies stay unread'], next: 'I close the card.' },
  ],
  recommended: 'A',
  recommended_why: 'Read-only is the narrowest access that does the job.',
}

async function call(method: string, url: string, body: unknown, auth: { cookie?: string; bearer?: string }) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth.cookie ? { Cookie: auth.cookie } : {}),
      ...(auth.bearer ? { Authorization: `Bearer ${auth.bearer}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, json: (await res.json()) as Loose }
}

/** A card of `agent` whose owner answered A: the choice is parked `waiting_access`. */
async function parked(agent: string): Promise<{ id: number; decisionId: number }> {
  const id = card(agent)
  const r = raiseDecision(getDb(), { objective_id: id, source: 'worker', briefing: gmailBrief } as Loose) as Loose
  expect(r.ok).toBe(true)
  const decisionId = r.decision.id as number
  const chosen = await call('POST', `/api/decisions/${decisionId}/decide`, { choice: 'A' }, { cookie: ownerCookie })
  expect(chosen.status).toBe(200)
  expect(chosen.json.outcome).toBe('waiting_access')
  return { id, decisionId }
}

const listItem = async (id: number, cookie = ownerCookie) =>
  (await call('GET', '/api/access-needs', undefined, { cookie })).json.items.find((i: Loose) => i.objective_id === id)
const badge = async () => needsYouCount(getDb(), { id: OWNER, role: 'admin' } as Loose, { workspace: WS })
const badgeHas = async (id: number) => (await badge()).rows.decisions.some(r => r.kind === 'access' && r.objective_id === id)
const agentOf = (id: number) => (getDb().prepare('SELECT agent_context FROM objectives WHERE id = ?').get(id) as { agent_context: string }).agent_context
const audit = (id: number, event: string) =>
  getDb().prepare('SELECT * FROM objective_audit WHERE objective_id = ? AND event_type = ?').all(id, event) as Loose[]

/** Every table that says who may use a connector or a secret, as one string. */
function accessSnapshot(): string {
  const db = getDb()
  const dump = (table: string) => {
    try {
      return JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all())
    } catch (err) {
      return `absent:${(err as Error).message}`
    }
  }
  return ['connector_access', 'connector_credentials', 'connector_oauth_grants', 'secret_env_allowlist', 'bot_google_read_grants', 'user_google_connections', 'secrets']
    .map(t => `${t}=${dump(t)}`)
    .join('\n')
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'sam', 'x', 'member')`).run(MEMBER)
  db.prepare('INSERT OR IGNORE INTO user_workspaces (user_id, workspace) VALUES (?, ?)').run(MEMBER, WS)
  for (const [i, slug] of [LOCKED, LOCKED2, CFO].entries()) {
    db.prepare(`INSERT OR IGNORE INTO agents (slug, label, kind, assignable, workdir_kind, sort_order) VALUES (?, ?, 'executive', 1, 'workspace', ?)`)
      .run(slug, EXAMPLE_BOT_PACKS[slug].name, 50 + i)
  }
  invalidateAgentsCache()
  createWorkspace({ slug: WS, name: 'Example Growth', default_agent_pool: ['general', LOCKED, LOCKED2, CFO] })
  // The owner's Google is connected with Gmail read, and open to every agent in two workspaces.
  connectGoogle([COMPOSE, READ])
  setAccess('google-workspace', OWNER, RULE)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/access-needs', accessNeedsRouter)
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  ownerBearer = jwt.sign({ id: OWNER, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  ownerCookie = `token=${ownerBearer}`
  memberCookie = `token=${jwt.sign({ id: MEMBER, username: 'sam', role: 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Needs access is never a dead end (obj 905149)', () => {
  it('the packs this test relies on: SEO and Paid Ads have no Google on their fixed list, CFO has it', () => {
    expect(EXAMPLE_BOT_PACKS[LOCKED].connectors).not.toContain('google-workspace')
    expect(EXAMPLE_BOT_PACKS[LOCKED2].connectors).not.toContain('google-workspace')
    expect(EXAMPLE_BOT_PACKS[CFO].connectors).toContain('google-workspace')
  })

  it('c1: a code-locked agent missing the connector gets no Settings path, one plain line, and the three actions', async () => {
    const { id, decisionId } = await parked(LOCKED)
    const item = await listItem(id)
    expect(item).toMatchObject({ kind: 'decision', decision_id: decisionId, option: { key: 'A' } })
    expect(item.needs).toHaveLength(1)
    expect(item.needs[0]).toMatchObject({
      connector: 'google-workspace', area: 'gmail', state: 'blocked', button: null,
      settings_path: null, settings_grantable: false, blocked_reason: 'bot_scope',
      text: 'Example SEO cannot be given Gmail access from Settings: its list of connected accounts is fixed.',
    })
    expect(item.needs[0].text).not.toMatch(/\n/)
    expect(item.actions).toEqual({ dead_end: true, can_act: true, agent: { slug: LOCKED, name: 'Example SEO' } })
    // The decision's own access view says the same thing (the pop-up draws from it).
    const view = await call('GET', `/api/access-needs/decisions/${decisionId}`, undefined, { cookie: ownerCookie })
    expect(view.json.options.A[0]).toMatchObject({ state: 'blocked', settings_path: null, settings_grantable: false })
    // A workspace member who does not own the card sees it, but may not act on it.
    expect((await listItem(id, memberCookie)).actions).toMatchObject({ dead_end: true, can_act: false })
  })

  it('c2: Dismiss removes the item from the list and the badge count, writes an audit row, and changes no connector or secret access', async () => {
    const { id, decisionId } = await parked(LOCKED)
    expect(await listItem(id)).toBeTruthy()
    expect(await badgeHas(id)).toBe(true)
    const countBefore = (await badge()).parts.decisions
    const accessBefore = accessSnapshot()
    expect(accessBefore).toContain('connector_access=[{')
    expect(accessBefore).toContain('user_google_connections=[{')
    expect(audit(id, 'access_dismissed')).toHaveLength(0)

    // Not from an API key, and not by someone who does not own the card.
    expect((await call('POST', '/api/access-needs/dismiss', { objective_id: id }, { bearer: ownerBearer })).json.code).toBe('not_a_person')
    expect((await call('POST', '/api/access-needs/dismiss', { objective_id: id }, { cookie: memberCookie })).json.code).toBe('not_owner')
    expect(await listItem(id)).toBeTruthy()

    const r = await call('POST', '/api/access-needs/dismiss', { objective_id: id }, { cookie: ownerCookie })
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, dismissed: true, waits: [`d:${decisionId}`], decision_ids: [decisionId] })

    expect(await listItem(id)).toBeUndefined()
    expect(await badgeHas(id)).toBe(false)
    expect((await badge()).parts.decisions).toBe(countBefore - 1)

    const rows = audit(id, 'access_dismissed')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ objective_id: id, actor: 'user:operator', workspace: WS, title_snapshot: 'Inbox sweep' })
    expect(rows[0].pathway).toBe(`needs-access-dismiss: waits=d:${decisionId} google_request=none`)
    expect(rows[0].reason).toMatch(/No connector or secret access was changed/)

    expect(accessSnapshot()).toBe(accessBefore)
    // The card itself is untouched, and the decision no longer says it resumes by itself.
    expect(agentOf(id)).toBe(LOCKED)
    const d = getDecision(getDb(), decisionId)!
    expect(d.outcome).toBe('recorded')
    expect(d.outcome_text).toMatch(/access request was withdrawn by operator/)
    expect(sendFollowUp).not.toHaveBeenCalled()
    // A second Dismiss is a no-op: no second audit row.
    const again = await call('POST', '/api/access-needs/dismiss', { objective_id: id }, { cookie: ownerCookie })
    expect(again.json).toMatchObject({ ok: true, dismissed: false })
    expect(audit(id, 'access_dismissed')).toHaveLength(1)
  })

  it('c2: Dismiss also withdraws a card\'s own Google request (the banner with no decision)', async () => {
    const id = card(LOCKED)
    recordGoogleAccessRequest({ objectiveId: id, ownerUserId: OWNER, kind: 'access', reason: 'bot_scope', tool: 'gmail_list_inbox' } as Loose)
    const item = await listItem(id)
    expect(item).toMatchObject({ kind: 'card', decision_id: null })
    expect(item.needs[0]).toMatchObject({ state: 'blocked', settings_path: null, settings_grantable: false })
    expect(item.actions.dead_end).toBe(true)
    const accessBefore = accessSnapshot()
    const r = await call('POST', '/api/access-needs/dismiss', { objective_id: id }, { cookie: ownerCookie })
    expect(r.json).toMatchObject({ dismissed: true, google_request: true })
    expect(getGoogleAccessRequest(id)).toBeNull()
    expect(await listItem(id)).toBeUndefined()
    expect(await badgeHas(id)).toBe(false)
    expect(audit(id, 'access_dismissed')).toHaveLength(1)
    expect(accessSnapshot()).toBe(accessBefore)
  })

  it('c3: Reassign lists only agents that can have the connector and moves the card to the chosen one', async () => {
    sendFollowUp.mockClear()
    const { id, decisionId } = await parked(LOCKED)
    const opts = await call('GET', `/api/access-needs/reassign-options?objective_id=${id}`, undefined, { cookie: ownerCookie })
    expect(opts.status).toBe(200)
    const slugs = opts.json.agents.map((a: Loose) => a.slug)
    // Agents that can have Google: the CFO (Google on its own list) and the unscoped ones.
    expect(slugs).toContain(CFO)
    expect(slugs).toContain('general')
    // Never the agent it is on, and never another agent whose fixed list lacks Google.
    expect(slugs).not.toContain(LOCKED)
    expect(slugs).not.toContain(LOCKED2)
    expect(opts.json.agents.find((a: Loose) => a.slug === CFO).name).toBe('Example CFO')

    const accessBefore = accessSnapshot()
    // An agent that is not on the list is refused, and nothing moves.
    const bad = await call('POST', '/api/access-needs/reassign', { objective_id: id, agent: LOCKED2 }, { cookie: ownerCookie })
    expect(bad.status).toBe(400)
    expect(bad.json.code).toBe('not_an_option')
    expect(agentOf(id)).toBe(LOCKED)
    expect((await call('POST', '/api/access-needs/reassign', { objective_id: id, agent: CFO }, { cookie: memberCookie })).json.code).toBe('not_owner')
    expect((await call('POST', '/api/access-needs/reassign', { objective_id: id, agent: CFO }, { bearer: ownerBearer })).json.code).toBe('not_a_person')
    expect(agentOf(id)).toBe(LOCKED)

    const ok = await call('POST', '/api/access-needs/reassign', { objective_id: id, agent: CFO }, { cookie: ownerCookie })
    expect(ok.status).toBe(200)
    expect(ok.json).toMatchObject({ ok: true, objective_id: id, agent: { slug: CFO, name: 'Example CFO' } })
    expect(agentOf(id)).toBe(CFO)
    const rows = audit(id, 'agent_change')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'user:operator', pathway: `needs-access-reassign: ${LOCKED} -> ${CFO}` })
    // Reassign moved the card only: no connector rule, grant or secret changed.
    expect(accessSnapshot()).toBe(accessBefore)
    // The CFO may use the owner's Google, so the parked choice was applied and the item is gone.
    await new Promise(r => setTimeout(r, 40))
    expect(getDecision(getDb(), decisionId)!.outcome).toBe('sent')
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
    expect(await listItem(id)).toBeUndefined()
    expect(await badgeHas(id)).toBe(false)
  })

  it('c4: an agent that CAN be granted the connector keeps a Settings link that opens that connector\'s "Who can use it"', async () => {
    // Someone else assigned this card to the owner, who has not allowed Google on such work:
    // only the owner's own Settings switch fixes it.
    const id = card('general')
    getDb().prepare('UPDATE objectives SET created_by = ?, assigned_user_id = ? WHERE id = ?').run(MEMBER, OWNER, id)
    const r = raiseDecision(getDb(), { objective_id: id, source: 'worker', briefing: gmailBrief } as Loose) as Loose
    const view = await call('GET', `/api/access-needs/decisions/${r.decision.id}`, undefined, { cookie: ownerCookie })
    const need = view.json.options.A[0]
    expect(need).toMatchObject({ state: 'blocked', blocked_reason: 'delegated_card', settings_grantable: true })
    expect(need.settings_path).toBe('/settings/integrations?connector=google-workspace&access=1')
    const chosen = await call('POST', `/api/decisions/${r.decision.id}/decide`, { choice: 'A' }, { cookie: ownerCookie })
    expect(chosen.json.outcome).toBe('waiting_access')
    const item = await listItem(id)
    expect(item.needs[0].settings_path).toBe('/settings/integrations?connector=google-workspace&access=1')
    expect(item.actions.dead_end).toBe(false)
    // The grant made on that page (Who can use it → Work assigned by others) is what unblocks it.
    setAccess('google-workspace', OWNER, { ...RULE, allow_delegated: true })
    expect((await call('GET', `/api/access-needs/decisions/${r.decision.id}`, undefined, { cookie: ownerCookie })).json.options.A[0].state).toBe('ready')
    setAccess('google-workspace', OWNER, RULE)
  })

  it('c5: a waiting_access item whose card is done or cancelled is not listed and not counted', async () => {
    for (const status of ['done', 'cancelled']) {
      const { id, decisionId } = await parked(LOCKED)
      expect(await listItem(id)).toBeTruthy()
      expect(await badgeHas(id)).toBe(true)
      const before = (await badge()).parts.decisions
      getDb().prepare('UPDATE objectives SET status = ? WHERE id = ?').run(status, id)
      // The decision still reads waiting_access: it is the CARD being finished that clears the item.
      expect(getDecision(getDb(), decisionId)!.outcome).toBe('waiting_access')
      expect(await listItem(id)).toBeUndefined()
      expect(await badgeHas(id)).toBe(false)
      expect((await badge()).parts.decisions).toBe(before - 1)
      // GET /api/access-needs settles first: the wait of a finished card is closed, so it cannot come back.
      const wait = getDb().prepare('SELECT state FROM decision_access_waits WHERE wait_key = ?').get(`d:${decisionId}`) as { state: string }
      expect(wait.state).toBe('dropped')
      // Nothing to reassign on a finished card.
      const opts = await call('GET', `/api/access-needs/reassign-options?objective_id=${id}`, undefined, { cookie: ownerCookie })
      expect(opts.json.agents).toEqual([])
      expect((await call('POST', '/api/access-needs/reassign', { objective_id: id, agent: CFO }, { cookie: ownerCookie })).json.code).toBe('card_finished')
    }
  })

  it('c5: a card\'s own Google request stops showing once the card is done', async () => {
    const id = card(LOCKED)
    recordGoogleAccessRequest({ objectiveId: id, ownerUserId: OWNER, kind: 'access', reason: 'bot_scope', tool: 'gmail_list_inbox' } as Loose)
    expect(await listItem(id)).toBeTruthy()
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(id)
    expect(await listItem(id)).toBeUndefined()
    expect(await badgeHas(id)).toBe(false)
  })
})
