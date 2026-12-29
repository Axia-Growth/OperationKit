import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * obj 905146: GET /agents/:slug/messages by page.
 *
 * The chat page opens on the newest `limit` messages and reads older ones with
 * `before=<oldest id on screen>`. Asserted here: the pages are the right rows
 * in the right order with no overlap and no gap, `has_older` is true exactly
 * while something older exists, a call without `limit` answers what it always
 * did, and a page never crosses into another lane.
 */
process.env.JWT_SECRET = 'test-secret-agent-chat-paging-xxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-chat-paging-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acp-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acp-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
// No AI account in this test: every turn runs on the scripted demo provider.
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')

const OWNER = 2
const SLUG = 'librarian'

let server: http.Server
let baseUrl: string

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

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
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}


beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(OWNER)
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
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})


const { addMessage } = await import('../services/agent-chat/engine.js')

function seed(n: number): number[] {
  const ids: number[] = []
  for (let i = 1; i <= n; i++) {
    ids.push(addMessage(OWNER, SLUG, { role: i % 2 ? 'user' : 'assistant', content: `message ${i}`, provider: null, model: null, tool_name: null, meta: null }).id)
  }
  return ids
}
const idsOf = (r: Loose): number[] => (r.json.messages as { id: number }[]).map(m => m.id)
const get = (q = '') => call('GET', `/agents/${SLUG}/messages${q}`, { as: OWNER })

describe('reading a conversation by page', () => {
  it('limit=50 answers the newest 50 in order and says older ones exist', async () => {
    const ids = seed(260)
    const r = await get('?limit=50')
    expect(r.status).toBe(200)
    expect(idsOf(r)).toEqual(ids.slice(-50))
    expect(r.json.has_older).toBe(true)
    // The newest page still carries what the page needs to draw the lane.
    expect(r.json.turn).toBeDefined()
    expect(r.json.reply_threads).toBeDefined()
    expect(r.json.thread_activity).toBeDefined()
  })

  it('before=<id> walks back page by page with no overlap and no gap, and has_older ends false', async () => {
    const ids = seed(130)
    const seen: number[] = []
    let r = await get('?limit=50')
    seen.unshift(...idsOf(r))
    let pages = 1
    while (r.json.has_older) {
      r = await get(`?limit=50&before=${seen[0]}`)
      expect(r.status).toBe(200)
      expect(idsOf(r).every(id => id < seen[0])).toBe(true)
      seen.unshift(...idsOf(r))
      pages++
      expect(pages).toBeLessThan(10)
    }
    expect(pages).toBe(3)
    expect(seen).toEqual(ids)
    expect(r.json.has_older).toBe(false)
    expect(idsOf(r).length).toBe(30)
  })

  it('has_older is false when the whole conversation fits in one page', async () => {
    const ids = seed(50)
    const r = await get('?limit=50')
    expect(idsOf(r)).toEqual(ids)
    expect(r.json.has_older).toBe(false)
  })

  it('without limit the answer is unchanged: the newest 200', async () => {
    const ids = seed(230)
    const r = await get()
    expect(idsOf(r)).toEqual(ids.slice(-200))
    expect(r.json.has_older).toBe(true)
  })

  it('a silly limit is clamped, never an error', async () => {
    const ids = seed(210)
    expect(idsOf(await get('?limit=99999')).length).toBe(200)
    expect(idsOf(await get('?limit=-3'))).toEqual(ids.slice(-200))
    expect(idsOf(await get('?limit=abc')).length).toBe(200)
  })

  it('an older page stays inside its lane', async () => {
    const main = seed(60)
    const t = await call('POST', `/agents/${SLUG}/threads`, { as: OWNER, body: { title: 'Side' } })
    const threadId = t.json.thread.id as number
    getDb().prepare('UPDATE agent_chat_messages SET thread_id = ? WHERE id IN (?, ?)').run(threadId, main[3], main[4])
    const r = await get(`?limit=50&before=${main[10]}`)
    expect(idsOf(r)).toEqual(main.slice(0, 10).filter(id => id !== main[3] && id !== main[4]))
    expect(r.json.has_older).toBe(false)
  })
})
