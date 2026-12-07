import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Server } from 'http'

// Gemini 4 Neon on a Google AI subscription seat (obj 901948), end to end on
// fake data: the seat routes, the picker gate, "a Neon card never runs on
// Claude", jail isolation of the seat's login dir, and that no API key, no
// other seat's login and no other workspace's secret reaches a Neon session.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agy-seat-'))
process.env.CC_ACCOUNT_ROUTER_STATE_FILE = path.join(TMP, 'state.json')
process.env.CC_RATE_LIMIT_LOG = path.join(TMP, 'rate-limit.jsonl')
process.env.CC_SEAT_HOME_ROOT = path.join(TMP, 'seats')
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.CC_LEGACY_CODEX_HOME = path.join(TMP, 'no-legacy-codex')
process.env.GROK_HOME_DIR = path.join(TMP, 'no-legacy-grok')
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-antigravity-seat-xx'
process.env.CC_VERIFIED_SENDER_STAMPS = '0'
process.env.CC_SESSION_KB_ACCESS = '0'
delete process.env.SESSION_ISOLATION
delete process.env.SESSION_JAIL_CLAUDE_OAUTH_TOKEN
delete process.env.SESSION_JAIL_ANTHROPIC_API_KEY

const FAKE_TOKEN_FILE = JSON.stringify({ fake: 'agy-oauth-token-file-for-tests-0000' })

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
// `agy models` after sign-in: answer like a signed-in Ultra seat without running agy.
vi.mock('child_process', async (orig) => {
  const real = await orig<typeof import('child_process')>()
  return {
    ...real,
    spawnSync: (cmd: string, args: readonly string[] = [], opts?: unknown) => {
      if (cmd === 'agy' || (cmd === 'runuser' && args.includes('agy'))) {
        return { status: 0, stdout: 'gemini-4-neon-high\ngemini-4-neon-xhigh\ngemini-3.8-flash-medium\n', stderr: '', pid: 1, output: [], signal: null }
      }
      return real.spawnSync(cmd, args as string[], opts as never)
    },
  }
})

const { initDb, getDb } = await import('../db/index.js')
const router = await import('./account-router.js')
const registry = await import('./model-registry.js')
const assign = await import('./seat-assign.js')
const creds = await import('./seat-credentials.js')
const store = await import('./secrets-store.js')
const { buildJailRunArgv } = await import('./session-jail.js')
const { applyAntigravitySessionEnv } = await import('./antigravity-engine.js')
const { buildSpawnEnv } = await import('./session-spawn-env.js')
const express = (await import('express')).default
const cookieParser = (await import('cookie-parser')).default
const jwt = (await import('jsonwebtoken')).default
const { requireAuth, requireAdmin } = await import('../middleware/auth.js')
const seatsRouter = (await import('../routes/admin-seats.js')).default

const ADMIN_ID = 1
const MEMBER_ID = 2
let server: Server
let baseUrl = ''
const sign = (id: number, role: string) => jwt.sign({ id, username: role, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function call(method: string, url: string, body?: unknown, as: 'admin' | 'member' = 'admin'): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${as === 'admin' ? sign(ADMIN_ID, 'admin') : sign(MEMBER_ID, 'member')}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

function resetPool(): void {
  for (const s of [...router.listSeatRecords()]) {
    s.activeSessions = []
    router.removeSeat(s.id)
  }
  fs.writeFileSync(process.env.CC_ACCOUNT_ROUTER_STATE_FILE!, JSON.stringify({ accounts: [], queue: [], lastResetDate: new Date().toISOString().slice(0, 10) }))
  // Seat ids are reused across tests here; never inherit a previous test's login files.
  fs.rmSync(process.env.CC_SEAT_HOME_ROOT!, { recursive: true, force: true })
}

/** What agy leaves behind after a successful Google sign-in (file token storage). */
function signIn(homeDir: string): void {
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), FAKE_TOKEN_FILE)
}

function claudeSeat(label: string) {
  const seat = router.addAccountSlot({ kind: 'claude', label })
  fs.mkdirSync(path.join(seat.homeDir, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(seat.homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fake', refreshToken: 'fake', expiresAt: Date.now() + 3600_000 } }))
  return seat
}

const neonIds = () => registry.listEnabledModels().filter(m => m.engine === 'antigravity').map(m => m.id)
const neonCard = (workspace = 'ws-a') => ({ id: 901948, workspace, model: 'gemini-4-neon-high', title: 'Neon card', project: 'operationkit', session_id: null })

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN_ID)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'member', 'x', 'member')`).run(MEMBER_ID)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', requireAuth, requireAdmin, seatsRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  vi.restoreAllMocks()
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  delete process.env.SESSION_ISOLATION
  resetPool()
})

describe('registry: Neon is its own engine, never coerced to claude', () => {
  it('the seeded Neon rows are engine antigravity, and so is a Neon id whose row was removed', () => {
    const rows = registry.listModels().filter(m => m.id.startsWith('gemini-4-neon'))
    expect(rows.map(r => r.id).sort()).toEqual(['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-xhigh'])
    expect(rows.every(r => r.engine === 'antigravity')).toBe(true)
    expect(registry.getModelEngine('gemini-4-neon-high')).toBe('antigravity')
    expect(registry.getModelEngine('gemini-4-neon-some-future-id')).toBe('antigravity')
  })

  it('Neon cannot become the board default or planner (it has one seat and no failover)', () => {
    expect(() => registry.setDefaultModel('gemini-4-neon-high')).toThrow(/cannot be the default/)
    expect(() => registry.setPlannerModel('gemini-4-neon-high')).toThrow(/cannot be the planner/)
  })
})

describe('model picker shows Neon only after a Google AI seat is signed in', () => {
  it('hidden with no seat, hidden with an unsigned seat, shown once signed in, hidden again in API-key mode', async () => {
    expect(neonIds()).toEqual([])

    const { status, json } = await call('POST', '/api/admin/seats', { kind: 'antigravity', label: 'Operator Ultra' })
    expect(status).toBe(201)
    expect(json.seat.kind).toBe('antigravity')
    expect(neonIds()).toEqual([]) // added but not signed in

    const seat = router.getAccountById(json.seat.id)!
    signIn(seat.homeDir)
    expect(neonIds()).toEqual(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])

    fs.writeFileSync(path.join(seat.homeDir, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }))
    expect(neonIds()).toEqual([])
  })

  it('a disabled seat does not count as connected', () => {
    const seat = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    signIn(seat.homeDir)
    expect(neonIds().length).toBeGreaterThan(0)
    router.updateSeat(seat.id, { enabled: false })
    expect(neonIds()).toEqual([])
  })
})

describe('a card on Neon cannot run unless the Google AI seat is connected, and never on Claude', () => {
  it('no Google seat → no assignment, even with workspace failover ON and a healthy Claude seat', () => {
    claudeSeat('Claude 1')
    assign.setWorkspaceFailover('ws-a', { enabled: true, order: ['claude', 'codex', 'grok'] })
    expect(assign.assignSeatForStart(neonCard(), 'antigravity')).toBeNull()

    // An added but signed-out Google seat changes nothing.
    router.addAccountSlot({ kind: 'antigravity', label: 'Ultra (signed out)' })
    expect(assign.assignSeatForStart(neonCard(), 'antigravity')).toBeNull()
  })

  it('a card that pins failover to include antigravity still never leaves Neon', () => {
    claudeSeat('Claude 1')
    expect(assign.assignSeatForStart({ ...neonCard(), engine_failover: JSON.stringify(['antigravity', 'claude']) }, 'antigravity')).toBeNull()
  })

  it('a Claude card never fails over ONTO Neon', () => {
    const agy = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    signIn(agy.homeDir)
    assign.setWorkspaceFailover('ws-b', { enabled: true, order: ['claude', 'antigravity' as never] })
    const card = { id: 5, workspace: 'ws-b', model: 'claude-opus-5-5', title: 't', project: 'p', session_id: null }
    expect(assign.assignSeatForStart(card, 'claude')).toBeNull()
  })

  it('a signed-in Google seat → the session runs on antigravity with that seat, no API key in its sign-in env', () => {
    claudeSeat('Claude 1')
    const agy = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    signIn(agy.homeDir)
    const a = assign.assignSeatForStart(neonCard(), 'antigravity')!
    expect(a.engine).toBe('antigravity')
    expect(a.seat.id).toBe(agy.id)
    expect(a.model).toBe('gemini-4-neon-high')
    expect(a.fellBackFrom).toBeNull()
    expect(a.env).toEqual({})
  })
})

describe('isolation: one seat login dir per jail, never shared, never a path outside it', () => {
  it('a sandboxed Neon session mounts only its own seat ~/.gemini, and two sessions never share one login', () => {
    process.env.SESSION_ISOLATION = 'docker'
    const s1 = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra 1' })
    const s2 = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra 2' })
    signIn(s1.homeDir)
    signIn(s2.homeDir)
    const first = router.pickSeatOfKind('antigravity')!
    router.recordSessionStart(first.id, 'neon-one')
    const second = router.pickSeatOfKind('antigravity')!
    router.recordSessionStart(second.id, 'neon-two')
    expect(new Set([first.id, second.id])).toEqual(new Set([s1.id, s2.id]))
    expect(router.pickSeatOfKind('antigravity')).toBeNull() // both busy → queue, never shared

    const mount = creds.seatJailMount(first)!
    // obj 902436: the session binds a jail-owned copy of this dir (jail-seat-login.ts), never the live one.
    expect(mount).toEqual({ source: path.join(first.homeDir, '.gemini'), target: '/home/jailuser/.gemini', copyForJailUser: true })
    const argv = buildJailRunArgv({ objectiveId: 7, sessionId: 'neon-one', worktreePath: '/tmp/wt-7', homePath: '/tmp/home-7', image: 'img', seatMount: mount })
    const mounts = argv.filter((_, i, all) => all[i - 1] === '--mount')
    expect(mounts).toHaveLength(3)
    expect(mounts[2]).toContain('target=/home/jailuser/.gemini')
    expect(mounts.join(' ')).not.toContain(second.homeDir)
    for (const target of ['/home/jailuser/.gemini-x', '/home/jailuser', '/home/jailuser/.gemini/../.ssh', '/root/.gemini']) {
      expect(() => buildJailRunArgv({ objectiveId: 7, sessionId: 's', worktreePath: '/tmp/a', homePath: '/tmp/b', image: 'img', seatMount: { source: '/tmp/x', target } })).toThrow(/seatMount.target/)
    }
  })

  it("a Neon card's session env holds its own workspace's secrets only, never GEMINI_API_KEY, never the seat token", () => {
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'ws-a' }, key: 'GEMINI_API_KEY', value: 'fake-gemini-key-ws-a-000000', actorUserId: ADMIN_ID })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'ws-a' }, key: 'WS_A_ONLY', value: 'fake-ws-a-value-0000000000', actorUserId: ADMIN_ID })
    store.setSecret({ scope: { scopeType: 'workspace', workspace: 'ws-b' }, key: 'WS_B_ONLY', value: 'fake-ws-b-value-0000000000', actorUserId: ADMIN_ID })
    const agy = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    signIn(agy.homeDir)
    const objective = { ...neonCard('ws-a'), created_by: ADMIN_ID } as never
    const env = applyAntigravitySessionEnv({ ...buildSpawnEnv({ objective, homeDir: agy.homeDir, sessionKind: 'worker' }), ...assign.seatSignIn(agy).env })
    expect(env.WS_A_ONLY).toBe('fake-ws-a-value-0000000000')
    expect(env.WS_B_ONLY).toBeUndefined()
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain('agy-oauth-token-file-for-tests')
    expect(JSON.stringify(env)).not.toContain('fake-gemini-key')
  })
})

describe('seat routes (admin only, code flow, no pasted token, nothing secret echoed)', () => {
  it('a member cannot add a Google seat or send a sign-in code', async () => {
    expect((await call('POST', '/api/admin/seats', { kind: 'antigravity' }, 'member')).status).toBe(403)
    const seat = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    expect((await call('POST', `/api/admin/seats/${seat.id}/login/code`, { code: '4/0Aab' }, 'member')).status).toBe(403)
  })

  it('a Google seat never takes a pasted token or API key', async () => {
    const { status, json } = await call('POST', '/api/admin/seats', { kind: 'antigravity', credential: 'AIzaSy-fake-api-key-0000000000000' })
    expect(status).toBe(400)
    expect(json.error).toMatch(/CLI login flow/)
  })

  it('the code route refuses a non-Google seat, a malformed code and a sign-in that is not running', async () => {
    const claude = claudeSeat('Claude 1')
    expect((await call('POST', `/api/admin/seats/${claude.id}/login/code`, { code: '4/0Aab' })).json.code).toBe('not_antigravity')
    const seat = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    const bad = await call('POST', `/api/admin/seats/${seat.id}/login/code`, { code: '$(touch /tmp/pwned)' })
    expect(bad.status).toBe(400)
    expect(bad.json.code).toBe('bad_code')
    const idle = await call('POST', `/api/admin/seats/${seat.id}/login/code`, { code: '4/0Aab' })
    expect(idle.status).toBe(409)
    expect(idle.json.code).toBe('login_not_running')
  })

  it('Test now on a signed-in Google seat reads the models the subscription lists, and never echoes the token', async () => {
    const seat = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    signIn(seat.homeDir)
    const { status, json } = await call('POST', `/api/admin/seats/${seat.id}/test`)
    expect(status).toBe(200)
    expect(json.outcome).toBe('healthy')
    expect(json.models.listed).toEqual(['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-3.8-flash-medium'])
    // Seeded rows the subscription does not list are switched off; a listed non-Neon id is filed disabled.
    expect(json.models.disabled.sort()).toEqual(['gemini-4-neon-low', 'gemini-4-neon-medium'])
    expect(json.models.added).toEqual(['gemini-3.8-flash-medium'])
    expect(neonIds()).toEqual(['gemini-4-neon-high', 'gemini-4-neon-xhigh'])
    expect(JSON.stringify(json)).not.toContain('agy-oauth-token-file-for-tests')
    expect(JSON.stringify(json)).not.toContain(seat.homeDir)
  })

  it('a seat with no sign-in tests as parked with a reason, not as healthy', async () => {
    const seat = router.addAccountSlot({ kind: 'antigravity', label: 'Ultra' })
    const { json } = await call('POST', `/api/admin/seats/${seat.id}/test`)
    expect(json.outcome).toBe('parked')
    expect(json.models).toBeUndefined()
  })
})
