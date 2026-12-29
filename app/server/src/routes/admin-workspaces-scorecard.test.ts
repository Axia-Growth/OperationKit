// GET /api/admin/workspaces/:slug/scorecard (obj 904923): admin only, read-only,
// 404 for an unknown workspace. The numbers themselves are tested in
// services/workspace-scorecard.test.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ws-scorecard-route-')))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-ws-scorecard-route'
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'vault')

const { initDb, getDb } = await import('../db/index.js')
const { default: adminWorkspacesRouter } = await import('./admin-workspaces.js')
const { invalidateWorkspacesCache } = await import('../services/workspaces.js')

describe('GET /api/admin/workspaces/:slug/scorecard', () => {
  let server: http.Server
  let baseUrl = ''
  const call = async (p: string, role: 'admin' | 'member' = 'admin') => {
    const token = jwt.sign({ id: 1, username: 'tester', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
    const res = await fetch(`${baseUrl}${p}`, { headers: { Cookie: `token=${token}` } })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  beforeAll(async () => {
    initDb()
    getDb().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'tester', 'x', 'admin')").run()
    invalidateWorkspacesCache()
    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api/admin/workspaces', adminWorkspacesRouter)
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')
    baseUrl = `http://127.0.0.1:${addr.port}`
    await fetch(`${baseUrl}/api/admin/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `token=${jwt.sign({ id: 1, username: 'tester', role: 'admin' }, process.env.JWT_SECRET as string)}` },
      body: JSON.stringify({ slug: 'acme', name: 'Acme Co' }),
    })
  })
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    try { getDb().close() } catch { /* closed */ }
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('404s an unknown workspace and refuses a non-admin', async () => {
    expect((await call('/api/admin/workspaces/nope/scorecard')).status).toBe(404)
    expect((await call('/api/admin/workspaces/acme/scorecard', 'member')).status).toBe(403)
  })

  it('returns the scorecard for a workspace, empty metrics as null', async () => {
    const res = await call('/api/admin/workspaces/acme/scorecard')
    expect(res.status).toBe(200)
    expect(res.json.workspace).toBe('acme')
    expect(res.json.window_days).toBe(7)
    expect(res.json.rollback_rate.current).toBeNull()
  })
})
