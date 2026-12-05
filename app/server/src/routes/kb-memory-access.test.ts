import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// Memory page data (obj 902314): GET /api/kb-wiki/graph/access (who can see
// what, read-only) and GET /api/kb-wiki/notes (bounded notes list), over real
// HTTP + SQLite. Access follows folders; bots get their knowledge folders.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-kbmem-'))
process.env.DB_PATH = path.join(TMP, 'test.db')
process.env.JWT_SECRET = 'test-secret-kbmem'
process.env.AI_WORKSPACE_DIR = path.join(TMP, 'ai-workspace')
const ROOT = path.join(TMP, 'vault')
const KB = path.join(ROOT, 'workspaces', 'acme')

const { initDb, getDb } = await import('../db/index.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { PACK_ID } = await import('../services/doc-ingest/service.js')
const { settingKey } = await import('../services/starter-packs.js')
const { stopWikiLintScheduler } = await import('../services/kb-wiki/scheduler.js')
const { clearGraphCache } = await import('../services/kb-wiki/graph.js')
const { memoryAccess, botPrefixes, botToolMode, MAX_NOTES_PAGE } = await import('../services/kb-wiki/memory-access.js')
const { default: kbWikiRouter } = await import('./kb-wiki.js')

const cookie = (role: 'admin' | 'member', id: number) => `token=${jwt.sign({ id, username: `u${id}`, role }, 'test-secret-kbmem', { expiresIn: '1h' })}`
const ADMIN = cookie('admin', 1)
const MEMBER = cookie('member', 2)
const OUTSIDER = cookie('member', 99)
let server: http.Server
let base: string

function write(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(KB, rel)), { recursive: true })
  fs.writeFileSync(path.join(KB, rel), text)
}

async function get<T = Record<string, unknown>>(url: string, who = ADMIN): Promise<{ status: number; body: T }> {
  const r = await fetch(`${base}${url}`, { headers: { cookie: who } })
  return { status: r.status, body: (await r.json()) as T }
}

interface Role { key: string; kind: string; label: string; people?: number; grants: Array<{ prefix: string; mode: string }> }
interface NotesBody { notes: Array<{ rel: string; title: string; updated: string | null }>; total: number; offset: number; limit: number }

beforeAll(async () => {
  initDb()
  clearGraphCache()
  const db = getDb()
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '1')").run(settingKey(PACK_ID))
  createWorkspace({ slug: 'acme', name: 'Acme', vault_path: KB })
  const user = db.prepare('INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, ?, ?, ?)')
  user.run(1, 'u1', 'x', 'admin')
  user.run(2, 'u2', 'x', 'member')
  user.run(3, 'u3', 'x', 'member')
  user.run(99, 'u99', 'x', 'member')
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (2, 'acme', 'member'), (3, 'acme', 'admin')").run()
  write('decisions/2026-01-05-pricing.md', '---\ndate: 2026-01-05\n---\n# Pricing decisions\n\nSee [[plan-limits]].\n')
  write('topics/plan-limits.md', '---\ndate: 2026-02-01\n---\n# Plan limits\n\nLimits per plan.\n')
  write('runbooks/release-checklist.md', '# Release checklist\n\n50% done_ok.\n')
  for (let i = 0; i < 5; i++) write(`notes/n${i}.md`, `---\ndate: 2025-12-0${i + 1}\n---\n# Note ${i}\n`)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/kb-wiki', kbWikiRouter)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  stopWikiLintScheduler()
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('botPrefixes / botToolMode', () => {
  it('maps knowledge folders to prefixes inside one workspace folder', () => {
    expect(botPrefixes(['workspaces/acme'], ROOT, KB)).toEqual([''])
    expect(botPrefixes(['workspaces'], ROOT, KB)).toEqual([''])
    expect(botPrefixes(['workspaces/acme/decisions', 'workspaces/acme/decisions/old', 'workspaces/acme/topics'], ROOT, KB)).toEqual(['decisions/', 'topics/'])
    expect(botPrefixes(['workspaces/other', '../escape', 'workspaces/acme-two'], ROOT, KB)).toEqual([])
  })
  it('write_doc or all tools edit; reading tools read; nothing else reaches notes', () => {
    expect(botToolMode(['search', 'write_doc'])).toBe('edit')
    expect(botToolMode(['all'])).toBe('edit')
    expect(botToolMode(['read_file'])).toBe('read')
    expect(botToolMode(['email', 'calendar'])).toBeNull()
  })
  it('lists owner, members, card workers, then each bot with its folders', () => {
    const agents = () => [
      { slug: 'writer', name: 'Writer', tools: ['write_doc'], knowledge_folders: ['workspaces/acme'] },
      { slug: 'decider', name: 'Decider', tools: ['read_file'], knowledge_folders: ['workspaces/acme/decisions'] },
      { slug: 'mailer', name: 'Mailer', tools: ['email'], knowledge_folders: ['workspaces/acme'] },
      { slug: 'stranger', name: 'Stranger', tools: ['write_doc'], knowledge_folders: ['workspaces/acme'] },
    ] as never
    // A bot works in a workspace only when granted it (obj 900797); 'other' has no grant here.
    getDb().prepare("INSERT OR IGNORE INTO agent_chat_bot_workspaces (slug, workspace) VALUES ('writer','acme'),('decider','acme'),('mailer','acme')").run()
    getDb().prepare("INSERT OR IGNORE INTO agent_chat_bot_access (slug, mode) VALUES ('stranger', 'restricted')").run()
    const r = memoryAccess(getDb(), 'acme', KB, { agents, kbRoot: ROOT })
    expect(r.roles.map(x => x.key)).toEqual(['owner', 'member', 'worker', 'bot:decider', 'bot:mailer', 'bot:writer'])
    const by = Object.fromEntries(r.roles.map(x => [x.key, x]))
    expect(by.owner.people).toBe(1)
    expect(by.member.people).toBe(3 - 1) // two workspace people; the install admin is counted as owner
    expect(by.worker.grants).toEqual([{ prefix: '', mode: 'edit' }])
    expect(by['bot:decider'].grants).toEqual([{ prefix: 'decisions/', mode: 'read' }])
    expect(by['bot:writer'].grants).toEqual([{ prefix: '', mode: 'edit' }])
    expect(by['bot:mailer'].grants).toEqual([])
  })
  it('card workers lose access when session knowledge access is off', () => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('session_kb_access', '0')").run()
    try {
      const r = memoryAccess(getDb(), 'acme', KB, { agents: () => [], kbRoot: ROOT })
      expect(r.roles.find(x => x.key === 'worker')!.grants).toEqual([])
    } finally {
      getDb().prepare("DELETE FROM settings WHERE key = 'session_kb_access'").run()
    }
  })
})

describe('GET /api/kb-wiki/graph/access', () => {
  it('a member of the workspace gets the roles (read-only)', async () => {
    const r = await get<{ root: string; roles: Role[] }>('/api/kb-wiki/graph/access?workspace=acme', MEMBER)
    expect(r.status).toBe(200)
    expect(r.body.root).toBe(KB)
    expect(r.body.roles.slice(0, 3).map(x => x.kind)).toEqual(['owner', 'member', 'worker'])
  })
  it('carries the folder table over every indexed note, per role', async () => {
    const r = await get<{ total: number; folders: Array<{ folder: string; notes: number; access: Record<string, { mode: string; open: number }> }> }>('/api/kb-wiki/graph/access?workspace=acme', MEMBER)
    expect(r.body.total).toBe(8)
    expect(r.body.folders.map(f => [f.folder, f.notes])).toEqual([['decisions', 1], ['notes', 5], ['runbooks', 1], ['topics', 1]])
    const decisions = r.body.folders[0]
    expect(decisions.access.owner).toEqual({ mode: 'edit', open: 1 })
    expect(r.body.folders[1].access.worker).toEqual({ mode: 'edit', open: 5 })
  })
  it('someone outside the workspace gets a 403', async () => {
    const r = await get('/api/kb-wiki/graph/access?workspace=acme', OUTSIDER)
    expect(r.status).toBe(403)
  })
})

describe('GET /api/kb-wiki/notes', () => {
  it('pages notes newest first, bounded by limit', async () => {
    const r = await get<NotesBody>('/api/kb-wiki/notes?workspace=acme&limit=3', MEMBER)
    expect(r.status).toBe(200)
    expect(r.body.total).toBe(8)
    expect(r.body.limit).toBe(3)
    expect(r.body.notes.map(n => n.title)).toEqual(['Plan limits', 'Pricing decisions', 'Note 4'])
    const next = await get<NotesBody>('/api/kb-wiki/notes?workspace=acme&limit=3&offset=6', MEMBER)
    // Undated notes come last.
    expect(next.body.notes.map(n => n.title)).toEqual(['Note 0', 'Release checklist'])
  })
  it('filters by title or path, typed characters matched literally', async () => {
    const r = await get<NotesBody>('/api/kb-wiki/notes?workspace=acme&q=pricing', MEMBER)
    expect(r.body.notes.map(n => n.rel)).toEqual(['decisions/2026-01-05-pricing.md'])
    const pct = await get<NotesBody>('/api/kb-wiki/notes?workspace=acme&q=%25', MEMBER)
    expect(pct.body.total).toBe(0)
  })
  it('caps the page size', async () => {
    const r = await get<NotesBody>('/api/kb-wiki/notes?workspace=acme&limit=99999', MEMBER)
    expect(r.body.limit).toBe(MAX_NOTES_PAGE)
  })
  it('someone outside the workspace gets a 403', async () => {
    expect((await get('/api/kb-wiki/notes?workspace=acme', OUTSIDER)).status).toBe(403)
  })
})
