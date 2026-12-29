import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'

// obj 904930 — the Agents page sat on its loading skeleton because
// GET /api/agent-chat/agents worked out "which providers are set up" once PER
// BOT. Each of those answers reads the seat pool, and every seat-pool read
// loaded, parsed and wrote back the whole seat state file. With 20 bots and 10
// accounts that was 50 file round trips for one page load (measured: about
// 380 ms on a fast local disk, against 36 ms with no accounts).
//
// The guard: the number of seat state file reads for one list request does not
// grow with the number of bots, and an unchanged state file is not rewritten.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agents-list-perf-'))
const STATE = path.join(TMP, 'state.json')
process.env.CC_ACCOUNT_ROUTER_STATE_FILE = STATE
process.env.CC_RATE_LIMIT_LOG = path.join(TMP, 'rate-limit.jsonl')
process.env.CC_SEAT_HOME_ROOT = path.join(TMP, 'seats')
process.env.CC_LEGACY_CODEX_HOME = path.join(TMP, 'no-legacy-codex')
process.env.GROK_HOME_DIR = path.join(TMP, 'no-legacy-grok')
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.JWT_SECRET = 'test-secret-agents-list-perf-xxxx'
process.env.AGENT_FILES_DIR = path.join(TMP, 'agents')
process.env.KNOWLEDGE_BASE_DIR = path.join(TMP, 'kb')
delete process.env.AGENT_CHAT_PROVIDER
delete process.env.AGENT_CHAT_CLAUDE_OAUTH_TOKEN
delete process.env.ANTHROPIC_API_KEY
delete process.env.OPENAI_API_KEY
delete process.env.XAI_API_KEY

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
for (const fn of ['log', 'warn', 'info'] as const) vi.spyOn(console, fn).mockImplementation(() => {})

const express = (await import('express')).default
const cookieParser = (await import('cookie-parser')).default
const jwt = (await import('jsonwebtoken')).default
const { initDb, getDb } = await import('../db/index.js')
const seatRouter = await import('../services/account-router.js')
const creds = await import('../services/seat-credentials.js')
const { default: chatRouter } = await import('./agent-chat.js')

const ADMIN = 1
let server: http.Server
let baseUrl = ''
let stateReads = 0
let stateWrites = 0

function addBots(from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const slug = `perf-bot-${String(i).padStart(2, '0')}`
    fs.mkdirSync(path.join(process.env.AGENT_FILES_DIR!, slug), { recursive: true })
    fs.writeFileSync(
      path.join(process.env.AGENT_FILES_DIR!, slug, 'agent.yaml'),
      `name: Perf bot ${i}\nsystem_prompt: You help.\nknowledge_folders:\n  - notes\ntools:\n  - search\nversion: 1.0.0\nauthor: Test\n`,
    )
  }
}

async function list(): Promise<{ agents: { slug: string; answered_by: { id: string } }[]; providers: Record<string, boolean>; reads: number; writes: number }> {
  const t = jwt.sign({ id: ADMIN, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  stateReads = 0
  stateWrites = 0
  const res = await fetch(`${baseUrl}/api/agent-chat/agents`, { headers: { Cookie: `token=${t}` } })
  expect(res.status).toBe(200)
  const json = await res.json()
  return { ...json, reads: stateReads, writes: stateWrites }
}

beforeAll(async () => {
  initDb()
  getDb().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')").run(ADMIN)
  fs.mkdirSync(path.join(process.env.KNOWLEDGE_BASE_DIR!, 'notes'), { recursive: true })
  for (let i = 0; i < 4; i++) {
    const { ref, hint } = creds.storeSeatCredential(`s${i + 1}`, `fake-setup-token-for-tests-${String(i).padStart(24, '0')}`)
    seatRouter.addAccountSlot({ label: `Seat ${i + 1}`, credentialKind: 'setup_token', credentialRef: ref, credentialHint: hint })
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', chatRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`

  const read = fs.readFileSync
  const write = fs.writeFileSync
  vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === STATE) stateReads++
    return (read as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof fs.readFileSync)
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === STATE) stateWrites++
    return (write as (...a: unknown[]) => unknown)(p, ...rest)
  }) as typeof fs.writeFileSync)
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* closed */ }
  vi.restoreAllMocks()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('GET /api/agent-chat/agents reads the seat pool once per request, not once per bot (obj 904930)', () => {
  it('the seat state file is read the same small number of times for 3 bots and for 28 bots', async () => {
    addBots(0, 3)
    await list() // first read may bring the state file up to date
    const few = await list()
    addBots(3, 28)
    const many = await list()
    const mine = (r: typeof few) => r.agents.filter(a => a.slug.startsWith('perf-bot-'))
    expect(mine(few)).toHaveLength(3)
    expect(mine(many)).toHaveLength(28)
    expect(few.reads).toBeGreaterThan(0)
    expect(many.reads).toBe(few.reads)
    expect(many.reads).toBeLessThanOrEqual(8)
  })

  it('what the list says is unchanged: every bot is answered by the connected Claude accounts', async () => {
    const r = await list()
    expect(r.providers.claude).toBe(true)
    for (const a of r.agents.filter(x => x.slug.startsWith('perf-bot-'))) expect(a.answered_by.id).toBe('claude')
  })

  it('a list request does not write the seat state file back when nothing changed', async () => {
    await list()
    const r = await list()
    expect(r.writes).toBe(0)
    // A real change is still saved.
    stateWrites = 0
    const seat = seatRouter.listSeatRecords()[0]
    seatRouter.setAccountLabel(seat.id, 'Renamed seat')
    expect(stateWrites).toBeGreaterThan(0)
    expect(JSON.parse(fs.readFileSync(STATE, 'utf8')).accounts.some((a: { customLabel?: string }) => a.customLabel === 'Renamed seat')).toBe(true)
  })
})
