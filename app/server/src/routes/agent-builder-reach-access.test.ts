/**
 * Multiplayer agents (obj 903131): GET /api/agent-builder/agents/:slug/reach takes
 * the phase 2 agent-level guard (`agentForUserOr404`, metadata path), over real HTTP.
 *
 *   - switch off: every caller gets byte-for-byte the old answer (the summary
 *     JSON, or the old 404 body for an unknown slug);
 *   - switch on: a person with no access to the agent gets the SAME 404 as an
 *     unknown agent (Private agent of someone else, Team agent they are not in);
 *   - switch on: the owner, a Team member and an install admin get the summary.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-builder-reach-access'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-builder-reach-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59962' // a dead port: nothing here may reach a live install
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-builder-reach-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-builder.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { findAgent } = await import('../services/agent-chat/engine.js')
const { agentReachSummary } = await import('../services/agent-reach.js')

const ADMIN = 1
const OWNER = 2
const MEMBER = 3
const STRANGER = 4

let server: http.Server
let baseUrl: string

const roleOf = (id: number) => (id === ADMIN ? 'admin' : 'member')
function tokenFor(id: number) {
  return jwt.sign({ id, username: `u${id}`, role: roleOf(id) }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
async function reach(as: number, slug: string) {
  const res = await fetch(`${baseUrl}/api/agent-builder/agents/${slug}/reach?workspace=ops`, {
    headers: { Cookie: `token=${tokenFor(as)}` },
  })
  return { status: res.status, text: noClock(await res.text()) }
}
/** The summary carries the time it was read; everything else must match byte for byte. */
const noClock = (text: string) => text.replace(/"checked_at":"[^"]*"/, '"checked_at":"T"')

function setFlag(v: string | null) {
  const db = getDb()
  db.prepare("DELETE FROM settings WHERE key = 'multiplayer_agents_enabled'").run()
  if (v !== null) db.prepare("INSERT INTO settings (key, value) VALUES ('multiplayer_agents_enabled', ?)").run(v)
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  for (const id of [ADMIN, OWNER, MEMBER, STRANGER]) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `u${id}`, roleOf(id))
  }
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'Ops')`).run()
  for (const id of [OWNER, MEMBER, STRANGER]) {
    db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ops', 'member', 'all')`).run(id)
  }
  for (const slug of ['mine', 'crew']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: Bot ${slug}\nsystem_prompt: You help.\ntools: [list_objectives]\n`)
    grantBotWorkspace(slug, 'ops', 'test')
  }
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('mine', 'private', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('crew', 'team', ?)`).run(OWNER)
  db.prepare(`INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('crew', ?, 'member')`).run(MEMBER)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-builder', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => setFlag(null))

/** What the route answered before this change: the summary, straight from the service. */
function oldAnswer(as: number, slug: string): string {
  return noClock(JSON.stringify(agentReachSummary(findAgent(slug)!, { id: as, role: roleOf(as) }, 'ops')))
}
const missingBody = (slug: string) => JSON.stringify({ error: `No agent "${slug}" on this install` })

describe('switch off: unchanged for every caller', () => {
  it('every caller gets the same summary as before, byte for byte', async () => {
    for (const as of [ADMIN, OWNER, MEMBER, STRANGER]) {
      for (const slug of ['mine', 'crew']) {
        const r = await reach(as, slug)
        expect(r.status).toBe(200)
        expect(r.text).toBe(oldAnswer(as, slug))
      }
    }
  })
  it('an unknown slug is the old 404 body', async () => {
    const r = await reach(STRANGER, 'nope')
    expect(r.status).toBe(404)
    expect(r.text).toBe(missingBody('nope'))
  })
  it("'0' is off too", async () => {
    setFlag('0')
    const r = await reach(STRANGER, 'mine')
    expect(r.status).toBe(200)
    expect(r.text).toBe(oldAnswer(STRANGER, 'mine'))
  })
})

describe('switch on', () => {
  beforeEach(() => setFlag('1'))

  it('a non-member gets the same 404 as an unknown agent (Private and Team)', async () => {
    for (const slug of ['mine', 'crew']) {
      const r = await reach(STRANGER, slug)
      expect(r.status).toBe(404)
      expect(r.text).toBe(missingBody(slug))
    }
    // A Team member is still a stranger to someone else's Private agent.
    const p = await reach(MEMBER, 'mine')
    expect(p.status).toBe(404)
    expect(p.text).toBe(missingBody('mine'))
  })

  it('the owner gets the summary', async () => {
    const r = await reach(OWNER, 'mine')
    expect(r.status).toBe(200)
    expect(r.text).toBe(oldAnswer(OWNER, 'mine'))
  })

  it('a Team member gets the summary', async () => {
    const r = await reach(MEMBER, 'crew')
    expect(r.status).toBe(200)
    expect(r.text).toBe(oldAnswer(MEMBER, 'crew'))
  })

  it('an install admin gets the summary, Private agents included', async () => {
    for (const slug of ['mine', 'crew']) {
      const r = await reach(ADMIN, slug)
      expect(r.status).toBe(200)
      expect(r.text).toBe(oldAnswer(ADMIN, slug))
    }
  })

  it('an unknown slug is the same 404', async () => {
    for (const as of [ADMIN, OWNER, STRANGER]) {
      const r = await reach(as, 'nope')
      expect(r.status).toBe(404)
      expect(r.text).toBe(missingBody('nope'))
    }
  })
})
