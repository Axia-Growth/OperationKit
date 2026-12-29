/**
 * obj 904961 — admin API for the shared allowance (governance lesson 4):
 * GET/PUT /api/admin/shared-allowance.
 *
 *  1. An admin reads the three numbers, the defaults, the usage lists and the
 *     urgency rule word for word.
 *  2. An admin saves a number; the helper's own reader sees it; null puts the
 *     default back; every change writes a setting_changes row.
 *  3. A bad number is a 400 and writes nothing.
 *  4. A member, an agent key and a bare session-style token are all refused.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import { vi } from 'vitest'

const TMP_DB = path.join(os.tmpdir(), `cc-admin-shared-allowance-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-admin-shared-allowance'

// No pty needed; keep this suite light like admin-high-agency-idle-skip.test.ts.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { ALLOWANCE_PER_GOAL_SETTING, ALLOWANCE_PER_BOT_SETTING, URGENT_RESERVE_SETTING, allowanceLimits } = await import('../services/shared-allowance.js')
const { URGENCY_RULE } = await import('../services/urgency-rule.js')

const ADMIN_ID = 1
const MEMBER_ID = 2

let server: http.Server
let baseUrl = ''
let agentKey = ''

function token(role: 'admin' | 'member'): string {
  const id = role === 'admin' ? ADMIN_ID : MEMBER_ID
  return jwt.sign({ id, username: role, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(method: string, opts: { role?: 'admin' | 'member'; bearer?: string; sessionToken?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  else if (opts.sessionToken) headers['X-CC-Session-Token'] = opts.sessionToken
  else headers.Cookie = `token=${token(opts.role ?? 'admin')}`
  const res = await fetch(`${baseUrl}/api/admin/shared-allowance`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, any>) : {} }
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(ADMIN_ID, 'admin', 'admin')
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(MEMBER_ID, 'member', 'member')
  const k = createAgentKey({ id: ADMIN_ID, role: 'admin' }, { label: 'outside bot' }) as { ok: boolean; key?: { token: string }; error?: string }
  if (!k.ok || !k.key) throw new Error(k.error ?? 'could not mint agent key')
  agentKey = k.key.token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(TMP_DB + s)) fs.unlinkSync(TMP_DB + s)
})

const KEYS = [ALLOWANCE_PER_GOAL_SETTING, ALLOWANCE_PER_BOT_SETTING, URGENT_RESERVE_SETTING]
const DEFAULTS = { perGoal: 12, perBot: 30, urgentReserve: 3 }

beforeEach(() => {
  const db = getDb()
  for (const k of KEYS) db.prepare('DELETE FROM settings WHERE key = ?').run(k)
  db.prepare('DELETE FROM setting_changes').run()
})

describe('GET /api/admin/shared-allowance', () => {
  it('an admin reads the defaults, empty usage and the urgency rule word for word', async () => {
    const res = await call('GET')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      window_hours: 24,
      limits: { per_goal: 12, per_bot: 30, urgent_reserve: 3 },
      defaults: { per_goal: 12, per_bot: 30, urgent_reserve: 3 },
      bots: [],
      goals: [],
      urgency_rule: URGENCY_RULE,
    })
  })

  it('a member cannot read it', async () => {
    expect((await call('GET', { role: 'member' })).status).toBe(403)
  })

  it('an agent key cannot read it', async () => {
    expect((await call('GET', { bearer: agentKey })).status).toBe(403)
  })

  it('a session-style token (no cookie, no bearer) is refused', async () => {
    expect((await call('GET', { sessionToken: 'cc-fake-session-token' })).status).toBe(401)
  })
})

describe('PUT /api/admin/shared-allowance', () => {
  it('an admin saves one number; the helper reads it; null puts the default back; each change is recorded', async () => {
    const saved = await call('PUT', { body: { per_goal: 6 } })
    expect(saved.status).toBe(200)
    expect(saved.json.limits).toEqual({ per_goal: 6, per_bot: 30, urgent_reserve: 3 })
    expect(allowanceLimits(getDb())).toEqual({ ...DEFAULTS, perGoal: 6 })

    const changes = getDb().prepare('SELECT * FROM setting_changes WHERE key = ?').all(ALLOWANCE_PER_GOAL_SETTING) as Array<Record<string, unknown>>
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ old_value: null, new_value: '6', via: 'PUT /api/admin/shared-allowance' })

    const reset = await call('PUT', { body: { per_goal: null } })
    expect(reset.status).toBe(200)
    expect(reset.json.limits.per_goal).toBe(12)
    expect(allowanceLimits(getDb())).toEqual(DEFAULTS)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM setting_changes').get()).toEqual({ n: 2 })
  })

  it('saves all three together, and the urgent reserve may be 0', async () => {
    const res = await call('PUT', { body: { per_goal: 5, per_bot: 9, urgent_reserve: 0 } })
    expect(res.status).toBe(200)
    expect(allowanceLimits(getDb())).toEqual({ perGoal: 5, perBot: 9, urgentReserve: 0 })
  })

  it('rejects a bad number or an empty body with a 400 and writes nothing', async () => {
    for (const body of [{ per_goal: 0 }, { per_bot: 1.5 }, { urgent_reserve: -1 }, { per_goal: '6' }, { per_bot: 1001 }, {}]) {
      expect((await call('PUT', { body })).status).toBe(400)
    }
    expect(allowanceLimits(getDb())).toEqual(DEFAULTS)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM setting_changes').get()).toEqual({ n: 0 })
  })

  it('a member, an agent key and a session-style token cannot write it', async () => {
    expect((await call('PUT', { role: 'member', body: { per_goal: 500 } })).status).toBe(403)
    expect((await call('PUT', { bearer: agentKey, body: { per_goal: 500 } })).status).toBe(403)
    expect((await call('PUT', { sessionToken: 'cc-fake-session-token', body: { per_goal: 500 } })).status).toBe(401)
    expect(allowanceLimits(getDb())).toEqual(DEFAULTS)
  })
})
