import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * Loop page reads (obj 902223, card 7 of docs/design/LOOPS.md §9.3–§9.5).
 *
 *  - `GET /api/loops/by-card?ids=` answers the "Part of loop" chip: only cards
 *    the caller may open and loops the caller may see; anything else is absent;
 *    never on an agent key's surface.
 *  - `GET /api/loops/:id` carries `viewer` (can_close / can_edit display hints),
 *    `goal_changes` (old + new goal, for the review view) and each finished
 *    card's `final_summary`.
 */
// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

process.env.JWT_SECRET = 'test-secret-loops-routes-xxxxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-loops-page-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-page-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../db/index.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')

const A = 'ws-alpha'
const B = 'ws-bravo'
const ADMIN = 1 // install admin
const WS_ADMIN = 2 // admin of A (workspace role), sees all of A
const MEMBER = 3 // member of A, sees all of A
const OWN = 4 // member of A, own cards only
const ONLY_B = 5 // member of B only

const BOT_LISTS: Record<string, string[] | null> = { 'dev-bot': null, 'legal-bot': [A], 'bravo-bot': [B] }

let server: http.Server
let baseUrl: string
const cards: Record<string, number> = {}

type Res = { status: number; json: Record<string, any> }

function token(as: number): string {
  const role = as === ADMIN ? 'admin' : 'member'
  return jwt.sign({ id: as, username: `user${as}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
const asUser = (id: number) => ({ Cookie: `token=${token(id)}` })
const asBearer = (id: number) => ({ Authorization: `Bearer ${token(id)}` })

async function call(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}

function card(key: string, workspace: string, owner: number, status = 'working', parent: number | null = null) {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, parent_id, updated_at)
       VALUES (?, '', ?, ?, 'task', 'general', ?, ?, 'manual', ?, datetime('now'))`,
    )
    .run(key, workspace, status, owner, owner, parent)
  cards[key] = Number(r.lastInsertRowid)
  return cards[key]
}

function key(label: string, workspaces: string[] | null, scopes?: string[]): string {
  const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label, workspaces, ...(scopes ? { scopes } : {}) })
  if (!issued.ok) throw new Error(issued.error)
  return issued.key.token
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

async function startLoop(as: Record<string, string>, body: Record<string, unknown>): Promise<Res> {
  return call('POST', '/api/loops', as, { workspace: A, owner_bot: 'dev-bot', goal: 'Every part is done', ...body })
}

let keyA: string
let _keyB: string
let _keyAll: string
let _keyReadOnly: string

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const [id, role] of [[ADMIN, 'admin'], [WS_ADMIN, 'member'], [MEMBER, 'member'], [OWN, 'member'], [ONLY_B, 'member']] as const) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, role)
  }
  for (const ws of [A, B]) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  const member = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, ?, ?)`)
  member.run(WS_ADMIN, A, 'admin', 'all')
  member.run(MEMBER, A, 'member', 'all')
  member.run(OWN, A, 'member', 'own')
  member.run(ONLY_B, B, 'member', 'all')

  setLoopBotDepsForTest({
    installedBotSlugs: () => Object.keys(BOT_LISTS),
    botWorkspaceAllowlist: slug => (slug in BOT_LISTS ? BOT_LISTS[slug] : []),
    botMayUseWorkspace: (slug, ws) => {
      const l = slug in BOT_LISTS ? BOT_LISTS[slug] : []
      return l === null || l.includes(ws)
    },
  })

  keyA = key('alpha connector', [A])
  _keyB = key('bravo connector', [B])
  _keyAll = key('no list', null)
  _keyReadOnly = key('reader', [A], ['board:read'])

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


async function enable(): Promise<void> {
  getDb().prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('loops_enabled', '1')`).run()
}

describe('GET /api/loops/by-card', () => {
  let loopId: number
  let ownCard: number
  beforeAll(async () => {
    await enable()
    const parent = card('by-card parent', A, MEMBER)
    ownCard = card('by-card own', A, OWN)
    card('by-card free', A, MEMBER)
    const r = await startLoop(asUser(MEMBER), { title: 'Chip loop', card_ids: [parent, ownCard] })
    expect(r.status).toBe(201)
    loopId = r.json.loop.id
  })

  it('answers the loop of each visible card and leaves out cards in no loop', async () => {
    const r = await call('GET', `/api/loops/by-card?ids=${cards['by-card parent']},${cards['by-card free']}`, asUser(MEMBER))
    expect(r.status).toBe(200)
    const entry = r.json.cards[String(cards['by-card parent'])]
    expect(entry).toMatchObject({ id: loopId, ref: `L-${loopId}`, title: 'Chip loop', state: 'open' })
    expect(typeof entry.display_status).toBe('string')
    expect(typeof entry.status_label).toBe('string')
    expect(r.json.cards[String(cards['by-card free'])]).toBeUndefined()
  })

  it('an own-cards member sees the chip only on a card they can open', async () => {
    const r = await call('GET', `/api/loops/by-card?ids=${cards['by-card parent']},${ownCard}`, asUser(OWN))
    expect(r.status).toBe(200)
    expect(Object.keys(r.json.cards)).toEqual([String(ownCard)])
  })

  it('a person outside the workspace gets nothing back, not a refusal', async () => {
    const r = await call('GET', `/api/loops/by-card?ids=${cards['by-card parent']}`, asUser(ONLY_B))
    expect(r.status).toBe(200)
    expect(r.json.cards).toEqual({})
  })

  it('bad ids are a 400; more than the cap is a 400; unknown params are a 400', async () => {
    expect((await call('GET', '/api/loops/by-card?ids=abc', asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', '/api/loops/by-card', asUser(MEMBER))).status).toBe(400)
    const many = Array.from({ length: 201 }, (_, i) => i + 1).join(',')
    expect((await call('GET', `/api/loops/by-card?ids=${many}`, asUser(MEMBER))).status).toBe(400)
    expect((await call('GET', `/api/loops/by-card?ids=1&card=2`, asUser(MEMBER))).json.code).toBe('unknown_params')
  })

  it('is not on the agent-key surface', async () => {
    expect(requiredScope('GET', '/api/loops/by-card', undefined)).toEqual({ kind: 'off_surface' })
    const r = await call('GET', `/api/loops/by-card?ids=${cards['by-card parent']}`, bearer(keyA))
    expect(r.status).toBe(403)
  })
})

describe('GET /api/loops/:id for the loop page', () => {
  let loopId: number
  beforeAll(async () => {
    await enable()
    const done = card('page done card', A, MEMBER, 'done')
    getDb().prepare('UPDATE objectives SET last_session_summary = ? WHERE id = ?').run('Shipped the importer in PR 12.', done)
    card('page working card', A, MEMBER)
    const r = await startLoop(asUser(MEMBER), { title: 'Page loop', goal: 'First goal', card_ids: [done, cards['page working card']] })
    expect(r.status).toBe(201)
    loopId = r.json.loop.id
  })

  it('the person who asked may close in the browser; a bearer token or a plain member may not', async () => {
    const mine = await call('GET', `/api/loops/${loopId}`, asUser(MEMBER))
    expect(mine.json.viewer).toEqual({ can_close: true, can_edit: true })
    const wsAdmin = await call('GET', `/api/loops/${loopId}`, asUser(WS_ADMIN))
    expect(wsAdmin.json.viewer).toEqual({ can_close: true, can_edit: true })
    const bearerToken = await call('GET', `/api/loops/${loopId}`, asBearer(MEMBER))
    expect(bearerToken.json.viewer.can_close).toBe(false)
    const key = await call('GET', `/api/loops/${loopId}`, bearer(keyA))
    expect(key.status).toBe(200)
    expect(key.json.viewer.can_close).toBe(false)
  })

  it('carries every goal change with the old and new goal', async () => {
    const p = await call('PATCH', `/api/loops/${loopId}`, asUser(MEMBER), { goal: 'Second goal' })
    expect(p.status).toBe(200)
    const r = await call('GET', `/api/loops/${loopId}`, asUser(MEMBER))
    expect(r.json.goal).toBe('Second goal')
    expect(r.json.goal_changes).toHaveLength(1)
    expect(r.json.goal_changes[0]).toMatchObject({ old_goal: 'First goal', new_goal: 'Second goal', actor_type: 'person' })
  })

  it('a finished card carries its final summary; a running one does not', async () => {
    const r = await call('GET', `/api/loops/${loopId}`, asUser(MEMBER))
    const byId = new Map((r.json.cards as Array<Record<string, any>>).map(c => [c.id, c]))
    expect(byId.get(cards['page done card'])?.final_summary).toBe('Shipped the importer in PR 12.')
    expect(byId.get(cards['page working card'])?.final_summary).toBeNull()
  })

  it('a card waiting in review carries its summary too (obj 902848); it goes again when the card is back at work', async () => {
    const id = cards['page working card']
    getDb().prepare("UPDATE objectives SET status = 'review', last_session_summary = 'Opened PR 13, ready for sign-off.' WHERE id = ?").run(id)
    const inReview = await call('GET', `/api/loops/${loopId}`, asUser(MEMBER))
    expect((inReview.json.cards as Array<Record<string, any>>).find(c => c.id === id)?.final_summary).toBe('Opened PR 13, ready for sign-off.')
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    const back = await call('GET', `/api/loops/${loopId}`, asUser(MEMBER))
    expect((back.json.cards as Array<Record<string, any>>).find(c => c.id === id)?.final_summary).toBeNull()
  })
})
