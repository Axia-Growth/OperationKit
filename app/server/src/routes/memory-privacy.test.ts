/**
 * Client and prospect calls stay with the callers allowed to see them (obj 902185,
 * docs/design/EVENT-LOG-MEMORY.md §12), through every door: /api/memory search (plain
 * words AND raw FTS syntax), event / call reads, constrained SQL, MCP, the card worker's
 * internal mirror; plus the privacy routes (forget, visibility, retention) that only an
 * admin signed in in the browser may use, and the card timeline across a workspace move.
 *
 *   alpha  client call linked to card 101    "cobaltheron"   (workspace file)
 *          prospect call, no card             "saffronmoth"   (workspace file)
 *          client call, restricted            "velvetanchor"  (restricted file)
 *   beta   client call                         "tundrafinch"   (workspace file)
 *
 * Every person, company and word is invented; nothing here is a real credential.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express, { Router } from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memory-privacy-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.JWT_SECRET = 'test-secret-memory-privacy-0123456789'
delete process.env.CC_MEMORY_TOOLS_ENABLED

const { initDb, getDb } = await import('../db/index.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { default: memoryCallsRouter } = await import('./memory-calls.js')
const { default: memoryPrivacyRouter } = await import('./memory-privacy.js')
const { default: memoryRouter, registerInternalMemoryLogRoutes } = await import('./memory.js')
const { default: agentMcpRouter } = await import('./agent-mcp.js')
const { resetMemoryRateLimits } = await import('../services/memory-log/access.js')
const { appendCall, appendEvents, closeMemoryStore, memoryFilePath } = await import('../services/memory-log/store.js')
const { recordCardMove } = await import('../services/memory-log/privacy.js')

const ADMIN = 1
const MEMBER_ALL = 2
const MEMBER_OWN = 3
const MEMBER_BETA = 4
const A = 'alpha'
const B = 'beta'
const SECRET_WORDS = ['cobaltheron', 'saffronmoth', 'velvetanchor', 'tundrafinch']

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
type Auth = { bearer?: string; session?: string; cookie?: string }

let server: http.Server
let baseUrl = ''
const keys: Record<string, string> = {}
let tok101 = ''
let tok102 = ''
let linkedId = 0
let prospectId = 0
let restrictedId = 0

const jwtFor = (id: number, role: 'admin' | 'member') => jwt.sign({ id, username: `u${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

function setSetting(key: string, value: string | null): void {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

async function req(method: string, p: string, auth: Auth = {}, body?: unknown): Promise<{ status: number; json: Loose; text: string }> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (auth.bearer) headers.Authorization = `Bearer ${auth.bearer}`
  if (auth.cookie) headers.Cookie = `token=${auth.cookie}`
  if (auth.session) headers['X-CC-Session-Token'] = auth.session
  const res = await fetch(`${baseUrl}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* framed text */ }
  return { status: res.status, json, text }
}
const get = (p: string, auth: Auth = {}) => req('GET', p, auth)
const post = (p: string, body: unknown, auth: Auth = {}) => req('POST', p, auth, body)
const put = (p: string, body: unknown, auth: Auth = {}) => req('PUT', p, auth, body)

let rpcId = 1
async function mcp(name: string, args: Record<string, unknown>, key: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  })
  return JSON.stringify(await res.json())
}

const fileHas = (ref: Parameters<typeof memoryFilePath>[0], needle: string) =>
  ['', '-wal'].some(s => { try { return fs.readFileSync(memoryFilePath(ref) + s).includes(Buffer.from(needle)) } catch { return false } })

function seedCalls(): void {
  linkedId = appendCall(A, {
    uid: 'upload:alpha-client', source: 'upload', title: 'Renewal review', started_at: '2026-12-01T15:00:00Z', meeting_type: 'client',
    company: 'Ferncastle', company_key: 'ferncastle.example', ingested_by: 'test', links: { card_ids: [101] },
    attendees: [{ name: 'Wren Holloway', email: 'wren@ferncastle.example', side: 'external' }],
    segments: [
      { seq: 0, speaker: 'Wren Holloway', side: 'external', text: 'the cobaltheron rollout slipped by two weeks' },
      { seq: 1, speaker: 'Sam', side: 'internal', text: 'we will send a revised plan' },
    ],
  }).call_id
  prospectId = appendCall(A, {
    uid: 'upload:alpha-prospect', source: 'upload', title: 'Intro call', started_at: '2026-12-02T15:00:00Z', meeting_type: 'prospect',
    company: 'Gullmere', company_key: 'gullmere.example', ingested_by: 'test',
    segments: [{ seq: 0, speaker: 'Ola', side: 'external', text: 'our saffronmoth budget is not approved yet' }],
  }).call_id
  restrictedId = appendCall(A, {
    uid: 'upload:alpha-restricted', source: 'upload', title: 'Board prep', started_at: '2026-12-02T16:00:00Z', meeting_type: 'client',
    visibility: 'restricted', ingested_by: 'test', links: { card_ids: [101] },
    segments: [{ seq: 0, speaker: 'Lee', side: 'external', text: 'the velvetanchor acquisition is confidential' }],
  }).call_id
  appendCall(B, {
    uid: 'upload:beta-client', source: 'upload', title: 'Beta client call', started_at: '2026-12-03T15:00:00Z', meeting_type: 'client',
    ingested_by: 'test', segments: [{ seq: 0, speaker: 'Max', side: 'external', text: 'the tundrafinch numbers are final' }],
  })
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const ins = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  ins.run(ADMIN, 'admin', 'admin')
  ins.run(MEMBER_ALL, 'all', 'member')
  ins.run(MEMBER_OWN, 'own', 'member')
  ins.run(MEMBER_BETA, 'beta', 'member')
  const mem = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', ?)`)
  mem.run(MEMBER_ALL, A, 'all')
  mem.run(MEMBER_OWN, A, 'own')
  mem.run(MEMBER_BETA, B, 'all')
  const card = db.prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (?, ?, ?, 'working', ?)`)
  card.run(101, 'card 101', A, ADMIN)
  card.run(102, 'card 102', A, MEMBER_OWN)
  card.run(201, 'card 201', B, ADMIN)
  seedCalls()
  const mint = (label: string, workspaces: string[] | null) => {
    const r = createAgentKey({ id: ADMIN, role: 'admin' }, { label, scopes: ['board:read'], workspaces })
    if (!r.ok) throw new Error(r.error)
    return r.key.token
  }
  keys.alpha = mint('alpha reader', [A])
  keys.beta = mint('beta reader', [B])
  tok101 = mintSessionToken({ objectiveId: 101, workspace: A, actingUserId: null })
  tok102 = mintSessionToken({ objectiveId: 102, workspace: A, actingUserId: null })

  const internal = Router()
  registerInternalMemoryLogRoutes(internal)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/memory', memoryCallsRouter)
  app.use('/api/memory', memoryPrivacyRouter)
  app.use('/api/memory', memoryRouter)
  app.use('/api', agentMcpRouter)
  app.use('/api/internal', internal)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  closeMemoryStore()
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetMemoryRateLimits()
  setSetting('memory_tools_enabled', '1')
  setSetting('memory_worker_scope', null)
})

/**
 * Words of each call's transcript that never appear in a query: a response echoes the
 * query back, so a leak is the TRANSCRIPT text showing up, not the search word.
 */
const SPOKEN: Record<string, string> = {
  cobaltheron: 'rollout slipped',
  saffronmoth: 'not approved yet',
  velvetanchor: 'acquisition is confidential',
  tundrafinch: 'numbers are final',
}
const leaks = (text: string, allowed: string[]) => SECRET_WORDS.filter(w => !allowed.includes(w) && text.includes(SPOKEN[w]))

describe('a caller without access cannot read client or prospect calls', () => {
  it('another workspace\'s member: refused for alpha, and nothing of alpha in beta — plain search, FTS syntax and SQL', async () => {
    const auth = { bearer: jwtFor(MEMBER_BETA, 'member') }
    expect((await get(`/api/memory/search?q=cobaltheron&workspace=${A}`, auth)).status).toBe(403)
    expect((await get(`/api/memory/calls/${linkedId}?workspace=${A}`, auth)).status).toBe(403)
    expect((await post('/api/memory/sql', { workspace: A, sql: 'SELECT text FROM call_segments' }, auth)).status).toBe(403)
    // their own workspace holds no alpha row, however the query is written
    for (const q of ['cobaltheron', 'saffronmoth', 'velvetanchor']) {
      const r = await get(`/api/memory/search?q=${q}&workspace=${B}`, auth)
      expect(r.json.hits, q).toEqual([])
    }
    const fts = await get(`/api/memory/search?q=${encodeURIComponent('cobaltheron OR saffronmoth OR velvetanchor OR tundrafinch')}&syntax=fts&workspace=${B}`, auth)
    expect(fts.status).toBe(200)
    expect(leaks(fts.text, ['tundrafinch'])).toEqual([])
    const sql = await post('/api/memory/sql', { workspace: B, sql: 'SELECT c.title, s.text FROM call_segments s JOIN calls c ON c.id = s.call_id' }, auth)
    expect(sql.status).toBe(200)
    expect(sql.text).toContain('tundrafinch')
    expect(leaks(sql.text, ['tundrafinch'])).toEqual([])
    const attach = await post('/api/memory/sql', { workspace: B, sql: `WITH x AS (SELECT 1) SELECT * FROM x; ATTACH '${memoryFilePath(A)}' AS a` }, auth)
    expect(attach.status).toBe(400)
  })

  it('a member of the workspace never reaches the restricted file: search (plain + FTS), reads by id, SQL', async () => {
    const auth = { bearer: jwtFor(MEMBER_ALL, 'member') }
    const plain = await get(`/api/memory/search?q=velvetanchor&workspace=${A}`, auth)
    expect(plain.json.hits).toEqual([])
    const fts = await get(`/api/memory/search?q=${encodeURIComponent('velvetanchor OR cobaltheron')}&syntax=fts&kinds=call.segment&workspace=${A}`, auth)
    expect(leaks(fts.text, ['cobaltheron', 'saffronmoth'])).toEqual([])
    expect(fts.text).toContain(SPOKEN.cobaltheron) // the workspace-visible client call IS theirs to read (§12 default)
    expect((await get(`/api/memory/calls/r${restrictedId}?workspace=${A}`, auth)).status).toBe(404)
    const sql = await post('/api/memory/sql', { workspace: A, sql: 'SELECT text FROM call_segments UNION ALL SELECT body FROM events UNION ALL SELECT title FROM calls' }, auth)
    expect(sql.status).toBe(200)
    expect(sql.text).toContain(SPOKEN.saffronmoth)
    expect(leaks(sql.text, ['cobaltheron', 'saffronmoth'])).toEqual([])
  })

  it('a member limited to their own cards: no SQL at all, and no restricted call', async () => {
    const auth = { bearer: jwtFor(MEMBER_OWN, 'member') }
    const sql = await post('/api/memory/sql', { workspace: A, sql: 'SELECT text FROM call_segments' }, auth)
    expect(sql.status).toBe(403)
    expect(leaks(sql.text, [])).toEqual([])
    const r = await get(`/api/memory/search?q=${encodeURIComponent('velvetanchor OR cobaltheron')}&syntax=fts&workspace=${A}`, auth)
    expect(leaks(r.text, ['cobaltheron', 'saffronmoth'])).toEqual([])
  })

  it('an agent key and MCP: only the key\'s workspace, never the restricted file', async () => {
    const r = await get(`/api/memory/search?q=${encodeURIComponent('velvetanchor OR tundrafinch OR cobaltheron')}&syntax=fts`, { bearer: keys.alpha })
    expect(r.status).toBe(200)
    expect(leaks(r.text, ['cobaltheron', 'saffronmoth'])).toEqual([])
    const viaMcp = await mcp('memory_search', { q: 'velvetanchor' }, keys.alpha)
    expect(leaks(viaMcp, [])).toEqual([])
    const mcpSql = await mcp('memory_sql', { sql: 'SELECT text FROM call_segments' }, keys.beta)
    expect(leaks(mcpSql, ['tundrafinch'])).toEqual([])
    expect((await get(`/api/memory/search?q=cobaltheron&workspace=${A}`, { bearer: keys.beta })).status).toBe(403)
  })

  it('an admin with a Bearer token (not the browser) gets no restricted call; in the browser they do', async () => {
    const bearer = await get(`/api/memory/search?q=velvetanchor&workspace=${A}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(bearer.json.hits).toEqual([])
    const cookie = await get(`/api/memory/search?q=velvetanchor&workspace=${A}`, { cookie: jwtFor(ADMIN, 'admin') })
    expect(cookie.json.hits.map((h: Loose) => h.file)).toEqual(['restricted'])
  })

  it('a card worker reads only calls linked to its own card, never a restricted one, and no SQL by default', async () => {
    const own = await get('/api/internal/objectives/101/memory-log/search?q=cobaltheron&format=json', { session: tok101 })
    expect(own.text).toContain(SPOKEN.cobaltheron)
    const restricted = await get('/api/internal/objectives/101/memory-log/search?q=velvetanchor&format=json', { session: tok101 })
    expect(restricted.json.hits).toEqual([]) // linked to card 101, but restricted: workers never get it
    const other = await get(`/api/internal/objectives/102/memory-log/search?q=${encodeURIComponent('cobaltheron OR saffronmoth')}&syntax=fts&format=json`, { session: tok102 })
    expect(leaks(other.text, [])).toEqual([])
    expect((await get(`/api/internal/objectives/102/memory-log/calls/${linkedId}?format=json`, { session: tok102 })).status).toBe(404)
    const sql = await post('/api/internal/objectives/102/memory-log/sql', { sql: 'SELECT text FROM call_segments' }, { session: tok102 })
    expect(sql.status).toBe(403)
    // a worker token on the public route is refused outright
    expect((await get(`/api/memory/search?q=cobaltheron&workspace=${A}`, { session: tok101 })).status).toBeGreaterThanOrEqual(401)
  })
})

describe('privacy routes are for an admin signed in in the browser', () => {
  it('a key, a Bearer admin, a member and a worker token cannot purge or change retention', async () => {
    const body = { workspace: A, email: 'wren@ferncastle.example' }
    for (const auth of [{ bearer: keys.alpha }, { bearer: jwtFor(ADMIN, 'admin') }, { cookie: jwtFor(MEMBER_ALL, 'member') }, { session: tok101 }] as Auth[]) {
      const r = await post('/api/memory/privacy/forget-person', body, auth)
      expect(r.status, JSON.stringify(auth).slice(0, 20)).toBeGreaterThanOrEqual(401)
      expect((await put('/api/memory/privacy/retention', { call_prospect: 30 }, auth)).status).toBeGreaterThanOrEqual(401)
      expect((await post(`/api/memory/privacy/calls/${linkedId}/visibility`, { workspace: A, visibility: 'restricted' }, auth)).status).toBeGreaterThanOrEqual(401)
    }
    expect(fileHas(A, 'cobaltheron')).toBe(true)
  })

  it('forget a person: dry run counts, the real run removes the bytes, the record lists no content', async () => {
    const cookie = { cookie: jwtFor(ADMIN, 'admin') }
    const dry = await post('/api/memory/privacy/forget-person', { workspace: A, email: 'wren@ferncastle.example', dry_run: true }, cookie)
    expect(dry.status).toBe(200)
    expect(dry.json.files[0].preview).toMatchObject({ segments: 1, attendees: 1 })
    expect(fileHas(A, 'cobaltheron')).toBe(true)
    const run = await post('/api/memory/privacy/forget-person', { workspace: A, email: 'wren@ferncastle.example' }, cookie)
    expect(run.status).toBe(200)
    expect(run.json.rows_removed).toBeGreaterThan(0)
    expect(fileHas(A, 'cobaltheron')).toBe(false)
    expect(fileHas(A, 'wren@ferncastle.example')).toBe(false)
    expect(fileHas(A, 'revised plan')).toBe(true) // the rest of the call stays
    const recs = await get(`/api/memory/privacy/purges?workspace=${A}`, cookie)
    expect(recs.json.purges.length).toBeGreaterThan(0)
    expect(recs.text).not.toMatch(/wren|ferncastle|cobaltheron/i)
    const bad = await post('/api/memory/privacy/forget-person', { workspace: A }, cookie)
    expect(bad.status).toBe(400)
  })

  it('moving a call to restricted takes it away from members at once', async () => {
    const member = { bearer: jwtFor(MEMBER_ALL, 'member') }
    expect((await get(`/api/memory/search?q=saffronmoth&workspace=${A}`, member)).json.hits).toHaveLength(1)
    const r = await post(`/api/memory/privacy/calls/${prospectId}/visibility`, { workspace: A, visibility: 'restricted' }, { cookie: jwtFor(ADMIN, 'admin') })
    expect(r.status).toBe(200)
    expect((await get(`/api/memory/search?q=saffronmoth&workspace=${A}`, member)).json.hits).toEqual([])
    const sql = await post('/api/memory/sql', { workspace: A, sql: 'SELECT text FROM call_segments' }, member)
    expect(sql.text).not.toContain('saffronmoth')
    expect(fileHas(A, 'saffronmoth')).toBe(false)
    const again = await post(`/api/memory/privacy/calls/${prospectId}/visibility`, { workspace: A, visibility: 'restricted' }, { cookie: jwtFor(ADMIN, 'admin') })
    expect(again.status).toBe(404) // the old id is gone from the workspace file
  })

  it('retention settings: validated, recorded as setting changes, dry-run counts', async () => {
    const cookie = { cookie: jwtFor(ADMIN, 'admin') }
    expect((await put('/api/memory/privacy/retention', { call_prospect: 'forever' }, cookie)).status).toBe(400)
    expect((await put('/api/memory/privacy/retention', { nope: 3 }, cookie)).status).toBe(400)
    const ok = await put('/api/memory/privacy/retention', { call_prospect: 730, events: null }, cookie)
    expect(ok.status).toBe(200)
    expect(ok.json.days).toMatchObject({ call_prospect: 730, events: null })
    const rec = getDb().prepare(`SELECT key, new_value, via FROM setting_changes WHERE key = 'memory_retention_days:call_prospect'`).get()
    expect(rec).toEqual({ key: 'memory_retention_days:call_prospect', new_value: '730', via: 'PUT /api/memory/privacy/retention' })
    // Reading the settings is for an admin in the browser too (a bearer token is refused).
    expect((await get('/api/memory/privacy/retention', { bearer: jwtFor(ADMIN, 'admin') })).status).toBe(403)
    const read = await get('/api/memory/privacy/retention', cookie)
    expect(read.json.days.call_prospect).toBe(730)
    const dry = await post('/api/memory/privacy/retention/run', { dry_run: true }, cookie)
    expect(dry.json).toMatchObject({ dry_run: true, configured: true, rows_removed: 0 })
    await put('/api/memory/privacy/retention', { call_prospect: null }, cookie)
  })

  it('forget my messages is the person\'s own, from the browser', async () => {
    appendEvents({ kind: 'person', userId: MEMBER_ALL }, [{ uid: 'chat:m1', occurred_at: '2026-12-02T10:00:00Z', kind: 'chat.user', actor_type: 'person', chat_lane: `${MEMBER_ALL}:dev`, title: 'msg', body: 'my amberkite note' }])
    appendEvents({ kind: 'person', userId: MEMBER_BETA }, [{ uid: 'chat:m2', occurred_at: '2026-12-02T10:00:00Z', kind: 'chat.user', actor_type: 'person', chat_lane: `${MEMBER_BETA}:dev`, title: 'msg', body: 'their amberkite note' }])
    expect((await post('/api/memory/privacy/forget-my-messages', {}, { bearer: jwtFor(MEMBER_ALL, 'member') })).status).toBe(403)
    const r = await post('/api/memory/privacy/forget-my-messages', { bot: 'dev' }, { cookie: jwtFor(MEMBER_ALL, 'member') })
    expect(r.status).toBe(200)
    expect(r.json.rows_removed).toBe(1)
    expect(fileHas({ kind: 'person', userId: MEMBER_ALL }, 'amberkite')).toBe(false)
    expect(fileHas({ kind: 'person', userId: MEMBER_BETA }, 'amberkite')).toBe(true)
  })
})

describe('card timeline across a workspace move (§12 "Card moves")', () => {
  it('reads the old workspace\'s file only for a caller who may read both', async () => {
    getDb().prepare(`INSERT INTO objectives (id, title, workspace, status, created_by) VALUES (301, 'moving card', ?, 'working', ?)`).run(B, ADMIN)
    appendEvents(A, [{ uid: 'mv:old', occurred_at: '2026-12-01T09:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 301, title: 'history written in alpha' }])
    appendEvents(B, [{ uid: 'mv:new', occurred_at: '2026-12-03T09:00:00Z', kind: 'card.status', actor_type: 'system', card_id: 301, title: 'history written in beta' }])
    setSetting('memory_log_enabled', '1')
    try { expect(recordCardMove(getDb(), { cardId: 301, from: A, to: B, by: 'user:1', at: '2026-12-02T09:00:00Z' })).toBe(true) } finally { setSetting('memory_log_enabled', null) }

    const admin = await get(`/api/memory/cards/301/timeline?workspace=${B}`, { bearer: jwtFor(ADMIN, 'admin') })
    expect(admin.json.also_read).toEqual([A])
    expect(admin.json.events.map((e: Loose) => [e.workspace, e.title])).toEqual([
      [A, 'history written in alpha'],
      [A, `Card #301 moved from workspace ${A} to ${B}`],
      [B, `Card #301 moved from workspace ${A} to ${B}`],
      [B, 'history written in beta'],
    ])
    const betaOnly = await get(`/api/memory/cards/301/timeline?workspace=${B}`, { bearer: jwtFor(MEMBER_BETA, 'member') })
    expect(betaOnly.status).toBe(200)
    expect(betaOnly.json.also_read).toEqual([])
    expect(betaOnly.text).not.toContain('history written in alpha')
  })
})
