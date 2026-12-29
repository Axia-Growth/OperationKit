// obj 905241, loop L-57 — GET /api/internal/deploy-records.
//
// A High Agency wake of a bot in the install's own-code workspace (the one
// that owns HARNESS_REPO) reads the newest dev_ops_deploys rows + the live
// commit. A wake in another workspace, an ordinary (non-wake) card session,
// and a sandbox peer with no token at all are each refused — mounted exactly
// as index.ts mounts internalApiGate ahead of the internal router, with a
// faked jail peer the same way middleware/internal-api-gate.high-agency-wake.test.ts does.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-deploy-records-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-deploy-records-905241'
process.env.INTERNAL_API_SECRET = 'test-internal-secret-905241'
process.env.INTERNAL_TRUSTED_PEER_CIDRS = '172.30.251.0/24'
process.env.HARNESS_REPO = 'your-org/operationkit'
process.env.GIT_SHA = 'd8ac1d5ff5c5aaaaaaaaaaaaaaaaaaaaaaaaaaaa'
delete process.env.INTERNAL_API_REQUIRE_SECRET
delete process.env.CC_INTERNAL_BOARD_REQUIRE_PRINCIPAL

const { initDb, getDb } = await import('../db/index.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { internalApiGate, SANDBOX_PEER_REFUSAL } = await import('../middleware/internal-api-gate.js')
const { default: internalRouter } = await import('./internal.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { __resetBuildInfoForTests } = await import('../lib/build-info.js')
__resetBuildInfoForTests()

const JAIL = '172.30.251.9'
const OWN_WS = 'operationkit'
const OTHER_WS = 'ws-other'

let server: http.Server
let baseUrl: string
let ownWakeToken = ''
let otherWakeToken = ''
let plainCardToken = ''

const insert = (sql: string, ...args: unknown[]): number => Number(getDb().prepare(sql).run(...args).lastInsertRowid)

async function call(p: string, opts: { tok?: string | null; peer?: string } = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'x-test-peer': opts.peer ?? JAIL }
  if (opts.tok) headers['X-CC-Session-Token'] = opts.tok
  const res = await fetch(`${baseUrl}/api/internal${p}`, { method: 'GET', headers })
  return { status: res.status, json: await res.json().catch(() => null) }
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  createWorkspace({ slug: OWN_WS, name: 'Operation Kit' })
  createWorkspace({ slug: OTHER_WS, name: 'Other' })
  db.prepare("INSERT INTO workspace_repos (workspace, name, github) VALUES (?, 'Command Center', ?)").run(OWN_WS, 'your-org/operationkit')
  grantBotWorkspace('operation-kit-dev', OWN_WS, 'test')
  grantBotWorkspace('other-bot', OTHER_WS, 'test')

  // The real wake: high-agency:operation-kit-dev, worked by that bot, in the workspace that owns the repo.
  const ownRoutine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:operation-kit-dev', '5 7 * * *', '{}', 0, 1)",
  )
  db.prepare('INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES (?, 1, 3, ?, ?)').run(
    'operation-kit-dev', OWN_WS, ownRoutine,
  )
  const ownWake = insert(
    "INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('High Agency: Dev', ?, 'working', 'operation-kit-dev', ?)",
    OWN_WS, ownRoutine,
  )
  ownWakeToken = mintSessionToken({ objectiveId: ownWake, workspace: OWN_WS, actingUserId: null })

  // A genuine wake, same shape, but its bot's workspace does not own the repo.
  const otherRoutine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:other-bot', '5 7 * * *', '{}', 0, 1)",
  )
  db.prepare('INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES (?, 1, 3, ?, ?)').run(
    'other-bot', OTHER_WS, otherRoutine,
  )
  const otherWake = insert(
    "INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('High Agency: Other', ?, 'working', 'other-bot', ?)",
    OTHER_WS, otherRoutine,
  )
  otherWakeToken = mintSessionToken({ objectiveId: otherWake, workspace: OTHER_WS, actingUserId: null })

  // A plain (non-wake) card worker session in the OWN workspace — no routine_id.
  const plainCard = insert(
    "INSERT INTO objectives (title, workspace, status) VALUES ('ordinary task', ?, 'working')",
    OWN_WS,
  )
  plainCardToken = mintSessionToken({ objectiveId: plainCard, workspace: OWN_WS, actingUserId: null })

  // Seed the row PR 1304's merge should have left.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_ops_deploys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_slug TEXT NOT NULL, user_id INTEGER, username TEXT,
      status TEXT NOT NULL DEFAULT 'started', step TEXT, from_sha TEXT, to_sha TEXT, backup_dir TEXT,
      detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
    );
  `)
  db.prepare(
    "INSERT INTO dev_ops_deploys (bot_slug, status, step, from_sha, to_sha, detail, finished_at) VALUES ('delivery-loop', 'deployed', 'update.sh', 'aaaa1111', 'd8ac1d5ff5c5', 'ok', datetime('now'))",
  ).run()

  const app = express()
  app.set('trust proxy', 'loopback, uniquelocal')
  app.use((req, _res, next) => {
    const peer = req.header('x-test-peer')
    if (peer) Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
    next()
  })
  app.use(express.json())
  app.use('/api/internal', internalApiGate)
  app.use('/api/internal', internalRouter)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('GET /api/internal/deploy-records', () => {
  it('the allowed wake reads the newest rows plus the live commit', async () => {
    const r = await call('/deploy-records', { tok: ownWakeToken })
    expect(r.status).toBe(200)
    expect(r.json.deploys.length).toBeGreaterThan(0)
    expect(r.json.deploys[0]).toMatchObject({ status: 'deployed', to_sha: 'd8ac1d5ff5c5', detail: 'ok' })
    expect(r.json.live_commit).toMatch(/^d8ac1d5ff5c5/)
    // No secret-shaped field anywhere in the payload.
    expect(JSON.stringify(r.json)).not.toMatch(/token|secret|password|api[_-]?key/i)
  })

  it('a wake whose workspace does not own the install repo is refused', async () => {
    const r = await call('/deploy-records', { tok: otherWakeToken })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
  })

  it("an ordinary (non-wake) card session of the own workspace is refused", async () => {
    const r = await call('/deploy-records', { tok: plainCardToken })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
  })

  it('a sandbox peer with no token at all is refused', async () => {
    const r = await call('/deploy-records', { tok: null })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
  })

  it('a bad token is refused the same way', async () => {
    const r = await call('/deploy-records', { tok: 'ccs_garbage' })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
  })

  it('accepts ?limit, capped at 100', async () => {
    const r = await call('/deploy-records?limit=500', { tok: ownWakeToken })
    expect(r.status).toBe(200)
    expect(r.json.limit).toBe(100)
  })
})
