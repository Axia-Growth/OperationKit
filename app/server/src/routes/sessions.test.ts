import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * Running work (obj 901867): GET /api/sessions?workspace=<slug>.
 *
 * The wall is the point of this file: a list for workspace A never carries a
 * workspace-B card, chat or terminal session, a member never sees a card the
 * board would hide from them, and a workspace the caller is not in is a 403.
 * Liveness is injected (setSessionsDeps) so "Running" vs "Session not running"
 * is proved without tmux.
 */
process.env.JWT_SECRET = 'test-secret-sessions-introspection-xx'
const TMP_DB = path.join(os.tmpdir(), `cc-sessions-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sessions-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: router, setSessionsDeps } = await import('./sessions.js')
const { registerExternalSession, heartbeatExternalSession } = await import('../services/sessions-introspection.js')
const { canReadObjective } = await import('../services/objectives-helpers.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1
const ALL_A = 2 // member of A, sees every card in A
const OWN_A = 3 // member of A, sees only their own cards
const ONLY_B = 4 // member of B only

const ALIVE = new Set<string>()
const RUNNING_CHATS = new Set<string>()
const CHAT_WS: Record<string, string> = { 'alpha-bot': A, 'bravo-bot': B }

let server: http.Server
let baseUrl: string
const ids: Record<string, number> = {}

async function call(as: number, query: string, role: 'admin' | 'member' = as === ADMIN ? 'admin' : 'member') {
  const token = jwt.sign({ id: as, username: `user${as}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  const res = await fetch(`${baseUrl}/api/sessions${query}`, { headers: { Cookie: `token=${token}` } })
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> & { sessions: Array<Record<string, unknown>> } }
}

function card(key: string, workspace: string, status: string, owner: number, extra: { session_id?: string; ai_review_session_id?: string } = {}) {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, session_id, ai_review_session_id, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, ?, ?, datetime('now'))`,
    )
    .run(key, workspace, status, owner, owner, extra.session_id ?? null, extra.ai_review_session_id ?? null)
  ids[key] = Number(r.lastInsertRowid)
}

function chat(userId: number, slug: string) {
  getDb().prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, ?, 'user', 'hi')`).run(userId, slug)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [ALL_A, 'member'], [OWN_A, 'member'], [ONLY_B, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(ALL_A, A)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'own')`).run(OWN_A, A)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(ONLY_B, B)

  card('a-running', A, 'working', ALL_A, { session_id: 'cc-a-running' })
  card('a-dead', A, 'working', ALL_A, { session_id: 'cc-a-dead' })
  card('a-starting', A, 'working', ALL_A)
  card('a-review-ai', A, 'ai_review', ALL_A, { ai_review_session_id: 'cc-review-a' })
  card('a-own-card', A, 'working', OWN_A, { session_id: 'cc-a-own' })
  card('a-done', A, 'done', ALL_A, { session_id: 'cc-a-done' })
  card('a-queued', A, 'queue', ALL_A)
  card('b-SECRET-running', B, 'working', ONLY_B, { session_id: 'cc-b-running' })
  for (const sid of ['cc-a-running', 'cc-review-a', 'cc-a-own', 'cc-a-done', 'cc-b-running']) ALIVE.add(sid)

  chat(ALL_A, 'alpha-bot')
  chat(ALL_A, 'bravo-bot')
  chat(ONLY_B, 'bravo-bot')
  RUNNING_CHATS.add(`${ALL_A}:alpha-bot`)

  setSessionsDeps({
    isAlive: sid => ALIVE.has(sid),
    bots: () => [
      { slug: 'alpha-bot', name: 'Alpha Bot' },
      { slug: 'bravo-bot', name: 'Bravo Bot' },
      { slug: 'never-used', name: 'Never Used' },
    ],
    chatWorkspace: (_u, slug) => CHAT_WS[slug] ?? '',
    chatRunning: (u, slug) => RUNNING_CHATS.has(`${u}:${slug}`),
  })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/sessions', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

const byKey = (rows: Array<Record<string, unknown>>) => Object.fromEntries(rows.map(r => [r.key, r]))

describe('GET /api/sessions — what is listed, with a truthful status', () => {
  it('lists running cards, the AI review and the open bot chat in workspace A', async () => {
    const r = await call(ALL_A, `?workspace=${A}`)
    expect(r.status).toBe(200)
    expect(r.json.workspace).toBe(A)
    const rows = byKey(r.json.sessions)
    expect(rows[`card:${ids['a-running']}`]).toMatchObject({ kind: 'card', state: 'running', state_label: 'Running', href: `/o/${ids['a-running']}`, where: { kind: 'this_install' } })
    expect(rows[`card:${ids['a-dead']}`]).toMatchObject({ state: 'stale', state_label: 'Session not running' })
    expect(rows[`card:${ids['a-starting']}`]).toMatchObject({ state: 'starting', state_label: 'Starting' })
    expect(rows[`card:${ids['a-review-ai']}`]).toMatchObject({ kind: 'review', state: 'running', state_label: 'AI review running' })
    expect(rows['chat:alpha-bot']).toMatchObject({ kind: 'bot_chat', title: 'Alpha Bot', state: 'running', state_label: 'Replying', href: '/chat/alpha-bot' })
    // A finished or queued card has no session; a bot never talked to is not a session.
    expect(rows[`card:${ids['a-done']}`]).toBeUndefined()
    expect(rows[`card:${ids['a-queued']}`]).toBeUndefined()
    expect(rows['chat:never-used']).toBeUndefined()
    // Live rows sort first.
    expect(r.json.sessions[0].state).toBe('running')
  })

  it('a chat with no reply in flight is Idle', async () => {
    RUNNING_CHATS.delete(`${ALL_A}:alpha-bot`)
    const r = await call(ALL_A, `?workspace=${A}`)
    expect(byKey(r.json.sessions)['chat:alpha-bot']).toMatchObject({ state: 'idle', state_label: 'Idle' })
    RUNNING_CHATS.add(`${ALL_A}:alpha-bot`)
  })

  it('Replying follows the in-flight check only, so it always matches the bot row\'s dot', async () => {
    // A leftover turn record in the database is not a reply in flight.
    getDb().prepare(`INSERT INTO agent_chat_turn_jobs (user_id, agent_slug, status, max_steps, max_seconds) VALUES (?, 'bravo-bot', 'running', 60, 1800)`).run(ONLY_B)
    expect(byKey((await call(ONLY_B, `?workspace=${B}`)).json.sessions)['chat:bravo-bot']).toMatchObject({ state: 'idle' })
    RUNNING_CHATS.add(`${ONLY_B}:bravo-bot`)
    expect(byKey((await call(ONLY_B, `?workspace=${B}`)).json.sessions)['chat:bravo-bot']).toMatchObject({ state: 'running', state_label: 'Replying' })
    RUNNING_CHATS.delete(`${ONLY_B}:bravo-bot`)
  })
})

describe('the workspace wall', () => {
  it('workspace A never carries a workspace-B card or chat', async () => {
    for (const who of [ALL_A, ADMIN]) {
      const r = await call(who, `?workspace=${A}`)
      expect(r.status).toBe(200)
      const text = JSON.stringify(r.json)
      expect(text).not.toContain('SECRET')
      expect(text).not.toContain('bravo-bot')
    }
  })

  it('a member asking for a workspace they are not in gets 403', async () => {
    expect((await call(ONLY_B, `?workspace=${A}`)).status).toBe(403)
    expect((await call(ALL_A, `?workspace=${B}`)).status).toBe(403)
  })

  it('one workspace at a time: missing or "all" is a 400; an unknown workspace is a 404 for an admin', async () => {
    expect((await call(ALL_A, '')).status).toBe(400)
    expect((await call(ADMIN, '?workspace=all')).status).toBe(400)
    expect((await call(ADMIN, '?workspace=no-such-ws')).status).toBe(404)
  })

  it('a member with an own-cards membership sees only their own card, not the rest of the workspace', async () => {
    const r = await call(OWN_A, `?workspace=${A}`)
    expect(r.status).toBe(200)
    const cards = r.json.sessions.filter(s => s.kind === 'card' || s.kind === 'review').map(s => s.card_id)
    expect(cards).toEqual([ids['a-own-card']])
  })

  it('every card row a member sees is one the card page would open for them (canReadObjective)', async () => {
    for (const who of [ALL_A, OWN_A]) {
      const r = await call(who, `?workspace=${A}`)
      const listed = r.json.sessions.filter(s => s.card_id != null).map(s => Number(s.card_id))
      expect(listed.length).toBeGreaterThan(0)
      for (const id of listed) {
        const row = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id)
        const req = { user: { id: who, username: `user${who}`, role: 'member' } } as unknown as Parameters<typeof canReadObjective>[0]
        expect(canReadObjective(req, row as Parameters<typeof canReadObjective>[1]), `card ${id} for user ${who}`).toBe(true)
      }
    }
  })

  it('chats are personal: another member never sees someone else\'s chat', async () => {
    const r = await call(OWN_A, `?workspace=${A}`)
    expect(r.json.sessions.some(s => s.kind === 'bot_chat')).toBe(false)
  })

  it('an admin sees every card in the workspace but only their own chats', async () => {
    const r = await call(ADMIN, `?workspace=${A}`)
    const cards = r.json.sessions.filter(s => s.kind !== 'bot_chat' && s.kind !== 'external').map(s => s.card_id).sort()
    expect(cards).toEqual([ids['a-running'], ids['a-dead'], ids['a-starting'], ids['a-review-ai'], ids['a-own-card']].sort())
    expect(r.json.sessions.some(s => s.kind === 'bot_chat')).toBe(false)
  })
})

describe('other machines and terminals (the registry)', () => {
  it('is an honest empty state while nothing is registered', async () => {
    const r = await call(ALL_A, `?workspace=${A}`)
    expect(r.json.external).toMatchObject({ registered: 0 })
    expect(String((r.json.external as { note: string }).note)).toMatch(/No sessions from other machines or terminals/)
    expect(r.json.sessions.some(s => s.kind === 'external')).toBe(false)
  })

  it('a registered terminal session shows in its own workspace only, for its own person, linked to a card they may open', async () => {
    const db = getDb()
    const tui = registerExternalSession(db, { workspace: A, user_id: ALL_A, machine: 'operator-laptop', kind: 'tui', harness: 'claude-code', label: 'fix tests', card_id: ids['a-running'] })
    registerExternalSession(db, { workspace: B, user_id: ONLY_B, machine: 'SECRET-box', kind: 'remote', label: 'b work' })
    const mine = await call(ALL_A, `?workspace=${A}`)
    const row = byKey(mine.json.sessions)[`external:${tui}`]
    expect(row).toMatchObject({ kind: 'external', state: 'running', where: { kind: 'tui', label: 'Terminal on operator-laptop' }, href: `/o/${ids['a-running']}` })
    expect(mine.json.external).toMatchObject({ registered: 1 })
    expect(JSON.stringify(mine.json)).not.toContain('SECRET')
    // Another member of the same workspace does not see it; the admin does.
    expect((await call(OWN_A, `?workspace=${A}`)).json.sessions.some(s => s.kind === 'external')).toBe(false)
    expect(byKey((await call(ADMIN, `?workspace=${A}`)).json.sessions)[`external:${tui}`]).toBeDefined()
    // Ended = gone from the list.
    expect(heartbeatExternalSession(db, tui, 'ended')).toBe(true)
    expect(byKey((await call(ALL_A, `?workspace=${A}`)).json.sessions)[`external:${tui}`]).toBeUndefined()
  })

  it('a quiet external session is shown as stale, not running', async () => {
    const db = getDb()
    const id = registerExternalSession(db, { workspace: A, user_id: ALL_A, machine: 'build-2', kind: 'remote', harness: 'codex' })
    db.prepare(`UPDATE external_sessions SET last_seen_at = datetime('now', '-1 hour') WHERE id = ?`).run(id)
    const row = byKey((await call(ALL_A, `?workspace=${A}`)).json.sessions)[`external:${id}`]
    expect(row).toMatchObject({ state: 'stale', state_label: 'Not heard from', where: { kind: 'machine', label: 'build-2' }, href: null })
  })
})
