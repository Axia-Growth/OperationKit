import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * obj 905392: emoji reactions on a chat message, and message links.
 *
 * Reactions: add shows a count of 1, a fresh read still has it (it is stored),
 * remove clears it, only the fixed set is accepted. A reaction is only a
 * reaction: no table other than the reactions table changes, so no message is
 * stored, no bot turn starts and no decision or approval record appears.
 * Links: `location` + `anchor=<id>` load a recent and an old message; a person
 * who cannot see the chat gets 404 and none of its text.
 */
process.env.JWT_SECRET = 'test-secret-agent-chat-reactions-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-chat-reactions-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acr-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acr-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
// No AI account in this test: every turn runs on the scripted demo provider.
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')

const OWNER = 2
/** Another signed-in person: it is not their chat. */
const STRANGER = 3
const SLUG = 'librarian'

let server: http.Server
let baseUrl: string

/** The fields these tests read from a response body. Which ones are present depends on the route. */
interface Body {
  messages: { id: number }[]
  reactions: unknown
  turn: { running: boolean }
  has_older: boolean
  thread: { id: number }
}
type Reply = { status: number; json: Body | null }

function tokenFor(id: number, role = 'member') {
  return jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(method: string, p: string, opts: { as?: number; role?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.as) headers.Cookie = `token=${tokenFor(opts.as, opts.role)}`
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: Body | null = null
  try { json = text ? (JSON.parse(text) as Body | null) : null } catch { /* not json */ }
  return { status: res.status, json }
}


beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'member')`).run(STRANGER)
  for (const slug of [SLUG, 'second-bot']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug))
    fs.writeFileSync(
      path.join(TMP_AGENTS, slug, 'agent.yaml'),
      'name: Librarian\nsystem_prompt: You keep notes.\nknowledge_folders: []\ntools: []\ncolour: blue\nversion: 1.0.0\nauthor: Test\n',
    )
  }

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

beforeEach(() => {
  const db = getDb()
  db.prepare('DELETE FROM agent_chat_messages').run()
  db.prepare('DELETE FROM agent_chat_threads').run()
  db.prepare('DELETE FROM agent_chat_message_reactions').run()
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})


const { addMessage } = await import('../services/agent-chat/engine.js')

function seed(n: number, user = OWNER): number[] {
  const ids: number[] = []
  for (let i = 1; i <= n; i++) {
    ids.push(addMessage(user, SLUG, { role: i % 2 ? 'user' : 'assistant', content: `secret note ${i}`, provider: null, model: null, tool_name: null, meta: null }).id)
  }
  return ids
}
const idsOf = (r: Reply): number[] => (r.json?.messages ?? []).map(m => m.id)
const get = (q = '', as = OWNER) => call('GET', `/agents/${SLUG}/messages${q}`, { as })
const react = (id: number, emoji: string, as = OWNER) => call('PUT', `/agents/${SLUG}/messages/${id}/reactions`, { as, body: { emoji } })
const unreact = (id: number, emoji: string, as = OWNER) => call('DELETE', `/agents/${SLUG}/messages/${id}/reactions?emoji=${encodeURIComponent(emoji)}`, { as })
const UP = '👍'
const PARTY = '🎉'

/** Row count of every table in the database, to prove what a reaction does NOT write. */
function tableCounts(): Record<string, number> {
  const db = getDb()
  const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map(t => t.name)
  const out: Record<string, number> = {}
  for (const n of names) {
    try { out[n] = (db.prepare(`SELECT COUNT(*) AS n FROM "${n}"`).get() as { n: number }).n } catch { /* a virtual table that cannot be counted */ }
  }
  return out
}

describe('emoji reactions on a message', () => {
  it('add shows a count of 1, it is still there on a fresh read, and remove clears it', async () => {
    const ids = seed(4)
    const target = ids[1]
    const added = await react(target, UP)
    expect(added.status).toBe(200)
    expect(added.json?.reactions).toEqual([{ emoji: UP, count: 1, mine: true }])

    // Persistence: a new read of the conversation (what a page reload does) carries it.
    const reread = await get('?limit=50')
    expect(reread.json?.reactions).toEqual({ [String(target)]: [{ emoji: UP, count: 1, mine: true }] })
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_message_reactions WHERE message_id = ?').get(target) as { n: number }).n).toBe(1)

    const removed = await unreact(target, UP)
    expect(removed.status).toBe(200)
    expect(removed.json?.reactions).toEqual([])
    expect((await get('?limit=50')).json?.reactions).toEqual({})
  })

  it('adding the same reaction twice still counts once; two emoji are counted apart', async () => {
    const [id] = seed(1)
    await react(id, UP)
    expect((await react(id, UP)).json?.reactions).toEqual([{ emoji: UP, count: 1, mine: true }])
    expect((await react(id, PARTY)).json?.reactions).toEqual([{ emoji: UP, count: 1, mine: true }, { emoji: PARTY, count: 1, mine: true }])
    expect((await unreact(id, UP)).json?.reactions).toEqual([{ emoji: PARTY, count: 1, mine: true }])
  })

  it('only the fixed set is accepted', async () => {
    const [id] = seed(1)
    for (const bad of ['🦄', 'approve', '', 'A']) expect((await react(id, bad)).status).toBe(400)
    expect((await call('PUT', `/agents/${SLUG}/messages/${id}/reactions`, { as: OWNER, body: {} })).status).toBe(400)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_message_reactions').get() as { n: number }).n).toBe(0)
  })

  it('reactions on an older page come with that page', async () => {
    const ids = seed(120)
    await react(ids[5], PARTY)
    const newest = await get('?limit=50')
    expect(newest.json?.reactions).toEqual({})
    const older = await get(`?limit=50&before=${ids[50]}`)
    expect(older.json?.reactions).toEqual({ [String(ids[5])]: [{ emoji: PARTY, count: 1, mine: true }] })
  })

  it('a reaction is only a reaction: no bot run, no message, no decision or approval record', async () => {
    const ids = seed(6)
    const before = tableCounts()
    const turnBefore = (await get('?limit=50')).json?.turn
    const afterRead = tableCounts()
    expect((await react(ids[5], '✅')).status).toBe(200)
    expect((await react(ids[4], UP)).status).toBe(200)
    const after = tableCounts()

    // Exactly one table changed, by exactly the two reactions.
    const changed = Object.keys(after).filter(t => after[t] !== afterRead[t])
    expect(changed).toEqual(['agent_chat_message_reactions'])
    expect(after.agent_chat_message_reactions - before.agent_chat_message_reactions).toBe(2)
    // Named, so the claim is explicit: no message, no turn job, no decision.
    expect(after.agent_chat_messages).toBe(before.agent_chat_messages)
    expect(after.agent_chat_turn_jobs).toBe(before.agent_chat_turn_jobs)
    expect(after.decisions).toBe(before.decisions)
    for (const t of Object.keys(after).filter(n => /approval|decision|wake|followup|objective/i.test(n))) expect(after[t], t).toBe(before[t])

    const lane = await get('?limit=50')
    expect(lane.json?.turn).toEqual(turnBefore)
    expect(lane.json?.turn.running).toBe(false)
    expect(idsOf(lane)).toEqual(ids)
  })

  it('clearing the conversation takes its reactions with it', async () => {
    const ids = seed(3)
    await react(ids[0], UP)
    expect((await call('DELETE', `/agents/${SLUG}/messages`, { as: OWNER })).status).toBe(200)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_message_reactions').get() as { n: number }).n).toBe(0)
  })
})

describe('a link to one message', () => {
  it('a recent message: location says main, and the anchored page is the normal newest page', async () => {
    const ids = seed(120)
    const target = ids[110]
    const loc = await call('GET', `/agents/${SLUG}/messages/${target}/location`, { as: OWNER })
    expect(loc.status).toBe(200)
    expect(loc.json).toEqual({ message_id: target, thread_id: null, parent_message_id: null })
    const r = await get(`?limit=50&anchor=${target}`)
    expect(r.status).toBe(200)
    expect(idsOf(r)).toEqual(ids.slice(-50))
    expect(idsOf(r)).toContain(target)
    expect(r.json?.has_older).toBe(true)
  })

  it('an old message, far above the first page, is loaded with everything newer and a little context', async () => {
    const ids = seed(400)
    const target = ids[20]
    expect(idsOf(await get('?limit=50'))).not.toContain(target)
    const r = await get(`?limit=50&anchor=${target}`)
    expect(r.status).toBe(200)
    const got = idsOf(r)
    // One unbroken run: ten rows of context above the target, then every row down to the newest.
    expect(got).toEqual(ids.slice(10))
    expect(got).toContain(target)
    expect(r.json?.has_older).toBe(true)
    expect(r.json?.turn).toBeDefined()
    // Paging carries on above it.
    const above = await get(`?limit=50&before=${got[0]}`)
    expect(idsOf(above)).toEqual(ids.slice(0, 10))
    expect(above.json?.has_older).toBe(false)
  })

  it('the very first message of a long conversation is reachable', async () => {
    const ids = seed(700)
    const r = await get(`?limit=50&anchor=${ids[0]}`)
    expect(idsOf(r)).toEqual(ids)
    expect(r.json?.has_older).toBe(false)
  })

  it('a message in a side thread is located in that thread', async () => {
    const ids = seed(5)
    const t = await call('POST', `/agents/${SLUG}/threads`, { as: OWNER, body: { title: 'Side' } })
    const threadId = t.json?.thread.id as number
    getDb().prepare('UPDATE agent_chat_messages SET thread_id = ? WHERE id = ?').run(threadId, ids[2])
    const loc = await call('GET', `/agents/${SLUG}/messages/${ids[2]}/location`, { as: OWNER })
    expect(loc.json).toEqual({ message_id: ids[2], thread_id: threadId, parent_message_id: null })
    // It is not in the main lane, so a main-lane anchor does not find it.
    expect((await get(`?limit=50&anchor=${ids[2]}`)).status).toBe(404)
    expect(idsOf(await get(`?thread_id=${threadId}&anchor=${ids[2]}`))).toEqual([ids[2]])
  })

  it('a person without access to the chat does not see the message', async () => {
    const ids = seed(80)
    const target = ids[3]
    const asStranger = [
      await call('GET', `/agents/${SLUG}/messages/${target}/location`, { as: STRANGER }),
      await get(`?limit=50&anchor=${target}`, STRANGER),
      await react(target, UP, STRANGER),
      await unreact(target, UP, STRANGER),
    ]
    for (const r of asStranger) {
      expect(r.status).toBe(404)
      expect(JSON.stringify(r.json)).not.toContain('secret note')
    }
    // Their own read of the same bot holds none of the owner's messages.
    const own = await get('?limit=50', STRANGER)
    expect(JSON.stringify(own.json ?? {})).not.toContain('secret note')
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_message_reactions').get() as { n: number }).n).toBe(0)

    // Not signed in at all: nothing either.
    const anon = await call('GET', `/agents/${SLUG}/messages/${target}/location`)
    expect(anon.status).toBeGreaterThanOrEqual(401)
    expect(JSON.stringify(anon.json ?? {})).not.toContain('secret note')
    // A message id that does not exist looks the same as someone else's.
    expect((await call('GET', `/agents/${SLUG}/messages/99999999/location`, { as: OWNER })).status).toBe(404)
  })
})
