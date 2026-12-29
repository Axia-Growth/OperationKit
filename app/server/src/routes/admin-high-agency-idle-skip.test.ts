/**
 * obj 904851 — admin switch for the High Agency idle-wake skip
 * (settings.high_agency_skip_idle_wakes_enabled, L-51 / obj 904788).
 *
 *  1. Off by default; GET/PUT read and write the setting admins can see from
 *     `highAgencyIdleSkipEnabled`.
 *  2. Every change is recorded with recordSettingChange (setting_changes row).
 *  3. A member, an agent key and a bare session-style token are all refused;
 *     only a cookie admin may read or write it.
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

const TMP_DB = path.join(os.tmpdir(), `cc-admin-hais-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-admin-high-agency-idle-skip'

// No pty needed; keep this suite light like admin-queue-autostart.test.ts.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { HIGH_AGENCY_IDLE_SKIP_SETTING, highAgencyIdleSkipEnabled } = await import('../services/high-agency-idle-skip.js')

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
  const res = await fetch(`${baseUrl}/api/admin/high-agency-idle-skip`, {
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

beforeEach(() => {
  const db = getDb()
  db.prepare('DELETE FROM settings WHERE key = ?').run(HIGH_AGENCY_IDLE_SKIP_SETTING)
  db.prepare('DELETE FROM setting_changes').run()
})

describe('GET /api/admin/high-agency-idle-skip', () => {
  it('reports off when no row exists', async () => {
    const res = await call('GET')
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ enabled: false })
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
  })

  it('a member cannot read it', async () => {
    const res = await call('GET', { role: 'member' })
    expect(res.status).toBe(403)
  })

  it('an agent key cannot read it', async () => {
    const res = await call('GET', { bearer: agentKey })
    expect(res.status).toBe(403)
  })

  it('a session-style token (no cookie, no bearer) is refused', async () => {
    const res = await call('GET', { sessionToken: 'cc-fake-session-token' })
    expect(res.status).toBe(401)
  })
})

describe('PUT /api/admin/high-agency-idle-skip', () => {
  it('an admin turns it on; the value highAgencyIdleSkipEnabled reads changes; an audit row is written', async () => {
    const on = await call('PUT', { body: { enabled: true } })
    expect(on.status).toBe(200)
    expect(on.json).toEqual({ enabled: true })
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(true)
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(HIGH_AGENCY_IDLE_SKIP_SETTING) as { value: string }
    expect(row.value).toBe('1')

    const changes = getDb().prepare('SELECT * FROM setting_changes WHERE key = ?').all(HIGH_AGENCY_IDLE_SKIP_SETTING) as Array<Record<string, unknown>>
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      key: HIGH_AGENCY_IDLE_SKIP_SETTING,
      old_value: null,
      new_value: '1',
      via: 'PUT /api/admin/high-agency-idle-skip',
    })

    const off = await call('PUT', { body: { enabled: false } })
    expect(off.status).toBe(200)
    expect(off.json).toEqual({ enabled: false })
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
    const changes2 = getDb().prepare('SELECT * FROM setting_changes WHERE key = ?').all(HIGH_AGENCY_IDLE_SKIP_SETTING) as Array<Record<string, unknown>>
    expect(changes2).toHaveLength(2)
  })

  it('rejects a non-boolean body with a 400 and writes nothing', async () => {
    const res = await call('PUT', { body: { enabled: 'yes' } })
    expect(res.status).toBe(400)
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
    const changes = getDb().prepare('SELECT * FROM setting_changes WHERE key = ?').all(HIGH_AGENCY_IDLE_SKIP_SETTING)
    expect(changes).toHaveLength(0)
  })

  it('a member cannot write it', async () => {
    const res = await call('PUT', { role: 'member', body: { enabled: true } })
    expect(res.status).toBe(403)
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
  })

  it('an agent key cannot write it', async () => {
    const res = await call('PUT', { bearer: agentKey, body: { enabled: true } })
    expect(res.status).toBe(403)
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
  })

  it('a session-style token cannot write it', async () => {
    const res = await call('PUT', { sessionToken: 'cc-fake-session-token', body: { enabled: true } })
    expect(res.status).toBe(401)
    expect(highAgencyIdleSkipEnabled(getDb())).toBe(false)
  })
})
