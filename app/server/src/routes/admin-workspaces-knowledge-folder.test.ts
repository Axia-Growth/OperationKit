// GET /api/admin/workspaces/:slug/knowledge-folder (obj 902160) — shows an
// admin the folder a card session in this workspace actually reaches, warns
// when a stored vault_path/doc root does not exist on this server, and gives
// the default folder a "reset to default" button (the existing PATCH route)
// can target.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-kb-folder-route-')))
const TMP_DB = path.join(TMP, 'cc.db')
const VAULT = path.join(TMP, 'vault')

process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-kb-folder-route'
process.env.SECOND_BRAIN_ROOT = VAULT

const { initDb, getDb } = await import('../db/index.js')
const { default: adminWorkspacesRouter } = await import('./admin-workspaces.js')
const { invalidateWorkspacesCache } = await import('../services/workspaces.js')

let server: http.Server
let baseUrl: string
const tok = (role: 'admin' | 'member') =>
  jwt.sign({ id: 1, username: 'tester', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

beforeAll(async () => {
  initDb()
  getDb().prepare('INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, ?, ?, ?)').run('tester', 'x', 'admin')
  invalidateWorkspacesCache()
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin/workspaces', adminWorkspacesRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

async function call(method: string, p: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: `token=${tok('admin')}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

describe('GET /api/admin/workspaces/:slug/knowledge-folder', () => {
  it('404s an unknown workspace', async () => {
    expect((await call('GET', '/api/admin/workspaces/nope/knowledge-folder')).status).toBe(404)
  })

  it('reports the default folder when no vault_path/doc roots are stored', async () => {
    await call('POST', '/api/admin/workspaces', { slug: 'acme', name: 'Acme Co' })
    const res = await call('GET', '/api/admin/workspaces/acme/knowledge-folder')
    expect(res.status).toBe(200)
    const expected = path.join(VAULT, 'workspaces', 'acme')
    expect(res.json.effective_path).toBe(expected)
    expect(res.json.default_path).toBe(expected)
    expect(res.json.using_default).toBe(true)
    expect(res.json.missing_stored_paths).toEqual([])
  })

  it('warns when the stored vault_path does not exist on this server, and still resolves the default', async () => {
    const missing = path.join(TMP, 'does-not-exist-on-this-host')
    await call('POST', '/api/admin/workspaces', { slug: 'stale', name: 'Stale Co' })
    await call('PATCH', '/api/admin/workspaces/stale', { vault_path: missing })
    const res = await call('GET', '/api/admin/workspaces/stale/knowledge-folder')
    expect(res.status).toBe(200)
    expect(res.json.vault_path).toBe(missing)
    expect(res.json.missing_stored_paths).toEqual([missing])
    const defaultDir = path.join(VAULT, 'workspaces', 'stale')
    fs.mkdirSync(defaultDir, { recursive: true })
    const after = await call('GET', '/api/admin/workspaces/stale/knowledge-folder')
    expect(after.json.effective_path).toBe(defaultDir)
    expect(after.json.using_default).toBe(true)
    expect(after.json.effective_path_exists).toBe(true)
  })

  it('warns when the stored folder AND the default folder both exist and differ (obj 902160 follow-up)', async () => {
    // Regression: a stored vault_path that was missing when the admin last
    // looked can later appear on disk (a stray write, a mount showing up) —
    // workspaceKbRoot() then prefers it over the default on purpose, so the
    // old "missing_stored_paths" warning goes silent even though the
    // workspace is no longer using its default folder, which still exists.
    const customDir = path.join(TMP, 'dual-custom-folder')
    fs.mkdirSync(customDir, { recursive: true })
    fs.writeFileSync(path.join(customDir, 'note.md'), '# hi\n')
    const defaultDir = path.join(VAULT, 'workspaces', 'dual')
    fs.mkdirSync(defaultDir, { recursive: true })
    fs.writeFileSync(path.join(defaultDir, 'a.md'), '# a\n')
    fs.writeFileSync(path.join(defaultDir, 'b.md'), '# b\n')

    await call('POST', '/api/admin/workspaces', { slug: 'dual', name: 'Dual Co' })
    await call('PATCH', '/api/admin/workspaces/dual', { vault_path: customDir })

    const res = await call('GET', '/api/admin/workspaces/dual/knowledge-folder')
    expect(res.status).toBe(200)
    expect(res.json.missing_stored_paths).toEqual([])
    expect(res.json.using_default).toBe(false)
    expect(res.json.effective_path).toBe(customDir)
    expect(res.json.default_path_exists).toBe(true)
    expect(res.json.dual_folders_exist).toBe(true)
    expect(res.json.effective_path_markdown_count).toBe(1)
    expect(res.json.default_path_markdown_count).toBe(2)
  })

  it('does not flag dual_folders_exist when the default folder does not exist on this server', async () => {
    const customDir = path.join(TMP, 'custom-only-folder')
    fs.mkdirSync(customDir, { recursive: true })
    await call('POST', '/api/admin/workspaces', { slug: 'custom-only', name: 'Custom Only' })
    await call('PATCH', '/api/admin/workspaces/custom-only', { vault_path: customDir })
    const res = await call('GET', '/api/admin/workspaces/custom-only/knowledge-folder')
    expect(res.json.using_default).toBe(false)
    expect(res.json.default_path_exists).toBe(false)
    expect(res.json.dual_folders_exist).toBe(false)
    expect(res.json.effective_path_markdown_count).toBeNull()
    expect(res.json.default_path_markdown_count).toBeNull()
  })

  it('reset to default (PATCH vault_path: null) clears the warning', async () => {
    const missing = path.join(TMP, 'another-missing-folder')
    await call('POST', '/api/admin/workspaces', { slug: 'reset-me', name: 'Reset Me' })
    await call('PATCH', '/api/admin/workspaces/reset-me', { vault_path: missing, doc_read_roots: [missing], doc_write_roots: [missing] })
    expect((await call('GET', '/api/admin/workspaces/reset-me/knowledge-folder')).json.missing_stored_paths).toEqual([missing])

    const reset = await call('PATCH', '/api/admin/workspaces/reset-me', { vault_path: null, doc_read_roots: [], doc_write_roots: [] })
    expect(reset.status).toBe(200)
    const after = await call('GET', '/api/admin/workspaces/reset-me/knowledge-folder')
    expect(after.json.vault_path).toBeNull()
    expect(after.json.missing_stored_paths).toEqual([])
    expect(after.json.using_default).toBe(true)
  })
})
