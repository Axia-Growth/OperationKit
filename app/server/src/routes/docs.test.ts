/**
 * Audit F23 (Dec 4 finding #14):
 * - Non-blocking KB frontmatter validation warnings on PUT /api/docs/file,
 *   chat `write_doc`, and MCP `write_doc`.
 * - Optimistic concurrency (`expected_mtime_ms` and `If-Unmodified-Since`)
 *   returning 409 Conflict without overwriting when the file changed on disk.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcrypt'

// agent-mcp.ts transitively reaches ws/index.ts (node-pty); nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-docs-f23-')))
const KB = path.join(TMP, 'kb')
const WS_DIR = path.join(KB, 'workspaces', 'acme')
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-docs-f23-xxxxx'
process.env.SECOND_BRAIN_ROOT = KB

const { initDb, getDb } = await import('../db/index.js')
const { createWorkspace, invalidateWorkspacesCache } = await import('../services/workspaces.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { agentKeyGuard } = await import('../middleware/agent-key-guard.js')
const { default: docsRouter } = await import('./docs.js')
const { default: agentMcpRouter } = await import('./agent-mcp.js')
const { runWriteDocTool, runReadFileTool } = await import('../services/agent-chat/kb-tools.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { ToolUseError } = await import('../services/agent-chat/tool-types.js')
import type { ChatAgent } from '../services/agent-chat/agent-defs.js'
import type { ToolContext } from '../services/agent-chat/tool-types.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const VALID_DOC = [
  '---',
  'title: Pricing Guide',
  'type: topic',
  'workspace: acme',
  '---',
  '',
  '# Pricing Guide',
  '',
  'Current rates.',
].join('\n')

let server: http.Server
let baseUrl: string
let adminId: number
let adminCookie: string
let mcpToken: string

function notePath(name: string): string {
  return path.join(WS_DIR, name)
}

async function reqJson(
  method: string,
  urlPath: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = {
    Cookie: adminCookie,
    ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers ?? {}),
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const json = await res.json() as Loose
  return { status: res.status, headers: res.headers, json }
}

let rpcId = 1
async function mcpCall(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  const payload = await res.json() as Loose
  const result = payload.result as { content: { text: string }[]; isError?: boolean }
  const text = result.content[0]?.text ?? ''
  let parsed: Loose = text
  try { parsed = JSON.parse(text) } catch { /* plain error string */ }
  return { isError: !!result.isError, text, data: parsed }
}

beforeAll(async () => {
  fs.mkdirSync(WS_DIR, { recursive: true })
  fs.writeFileSync(notePath('existing.md'), VALID_DOC, 'utf-8')

  initDb()
  const db = getDb()
  db.prepare('DELETE FROM workspaces').run()
  invalidateWorkspacesCache()
  createWorkspace({
    slug: 'acme',
    name: 'Acme',
    doc_read_roots: [WS_DIR],
    doc_write_roots: [WS_DIR],
  })

  const hash = bcrypt.hashSync('pw', 4)
  adminId = Number(db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run('owner', hash, 'admin').lastInsertRowid)
  grantBotWorkspace('librarian', 'acme', 'owner')
  const keyRes = createAgentKey({ id: adminId, role: 'admin' }, { label: 'f23-mcp', scopes: ['vault:read', 'vault:write'], workspaces: ['acme'] })
  if (!keyRes.ok) throw new Error(keyRes.error)
  mcpToken = keyRes.key.token

  adminCookie = `token=${jwt.sign({ id: adminId, username: 'owner', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/docs', docsRouter)
  app.use('/api', agentMcpRouter)

  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch {}
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('PUT /api/docs/file — frontmatter validation warnings (F23)', () => {
  it('returns { ok: true, warnings: [...] } and still writes when frontmatter is missing', async () => {
    const target = notePath('no-frontmatter.md')
    const content = '# Loose Note\n\nWritten without YAML frontmatter.\n'
    const res = await reqJson('PUT', '/api/docs/file', { body: { path: target, content } })

    expect(res.status).toBe(200)
    expect(res.json.ok).toBe(true)
    expect(Array.isArray(res.json.warnings)).toBe(true)
    expect(res.json.warnings.length).toBeGreaterThan(0)
    expect(res.json.warnings[0]).toMatch(/frontmatter/i)
    expect(typeof res.json.mtime_ms).toBe('number')
    expect(fs.readFileSync(target, 'utf-8')).toBe(content)
  })

  it('lists missing fields when frontmatter is incomplete', async () => {
    const target = notePath('partial-frontmatter.md')
    const content = '---\ntitle: Draft Only\n---\n\nBody.\n'
    const res = await reqJson('PUT', '/api/docs/file', { body: { path: target, content } })

    expect(res.status).toBe(200)
    expect(res.json.ok).toBe(true)
    expect(res.json.warnings).toEqual([
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])
    expect(fs.readFileSync(target, 'utf-8')).toBe(content)
  })

  it('returns empty warnings array when title, type, and workspace are present', async () => {
    const target = notePath('valid-frontmatter.md')
    const res = await reqJson('PUT', '/api/docs/file', { body: { path: target, content: VALID_DOC } })

    expect(res.status).toBe(200)
    expect(res.json.ok).toBe(true)
    expect(res.json.warnings).toEqual([])
  })
})

describe('PUT /api/docs/file — optimistic concurrency 409 (F23)', () => {
  it('returns 409 Conflict without overwriting when expected_mtime_ms is stale', async () => {
    const target = notePath('concurrent.md')
    const v1 = '---\ntitle: V1\ntype: note\nworkspace: acme\n---\n\nVersion 1\n'
    const v2 = '---\ntitle: V2\ntype: note\nworkspace: acme\n---\n\nVersion 2 (concurrent writer)\n'
    const staleWrite = '---\ntitle: Stale\ntype: note\nworkspace: acme\n---\n\nShould NOT overwrite\n'

    fs.writeFileSync(target, v1, 'utf-8')
    const t1 = new Date('2026-12-01T10:00:00.000Z')
    fs.utimesSync(target, t1, t1)

    // Reader 1 reads the file and gets its mtime_ms.
    const read1 = await reqJson('GET', `/api/docs/file?path=${encodeURIComponent(target)}`)
    expect(read1.status).toBe(200)
    expect(typeof read1.json.mtime_ms).toBe('number')
    expect(read1.headers.get('last-modified')).toBe(t1.toUTCString())

    // Concurrent writer updates the file on disk (advancing mtime).
    fs.writeFileSync(target, v2, 'utf-8')
    const t2 = new Date('2026-12-01T10:05:00.000Z')
    fs.utimesSync(target, t2, t2)

    // Reader 1 attempts to write with the stale expected_mtime_ms → 409, disk untouched.
    const conflict = await reqJson('PUT', '/api/docs/file', {
      body: { path: target, content: staleWrite, expected_mtime_ms: read1.json.mtime_ms },
    })
    expect(conflict.status).toBe(409)
    expect(conflict.json.code).toBe('conflict')
    expect(conflict.json.current_mtime_ms).toBe(t2.getTime())
    expect(conflict.json.current_modified_at).toBe(t2.toISOString())
    expect(fs.readFileSync(target, 'utf-8')).toBe(v2)

    // Writing with the fresh mtime_ms succeeds.
    const okRes = await reqJson('PUT', '/api/docs/file', {
      body: { path: target, content: VALID_DOC, expected_mtime_ms: conflict.json.current_mtime_ms },
    })
    expect(okRes.status).toBe(200)
    expect(okRes.json.ok).toBe(true)
    expect(fs.readFileSync(target, 'utf-8')).toBe(VALID_DOC)
  })

  it('supports expected_mtime_ms=0 as create-if-absent and returns 409 if file already exists or disappeared', async () => {
    const fresh = notePath('create-once.md')
    const createOk = await reqJson('PUT', '/api/docs/file', {
      body: { path: fresh, content: VALID_DOC, expected_mtime_ms: 0 },
    })
    expect(createOk.status).toBe(200)

    const createConflict = await reqJson('PUT', '/api/docs/file', {
      body: { path: fresh, content: '# overwrite', expected_mtime_ms: 0 },
    })
    expect(createConflict.status).toBe(409)
    expect(fs.readFileSync(fresh, 'utf-8')).toBe(VALID_DOC)

    const deleted = notePath('gone-since-read.md')
    const goneConflict = await reqJson('PUT', '/api/docs/file', {
      body: { path: deleted, content: VALID_DOC, expected_mtime_ms: Date.now() },
    })
    expect(goneConflict.status).toBe(409)
    expect(goneConflict.json.current_mtime_ms).toBeNull()
    expect(fs.existsSync(deleted)).toBe(false)
  })

  it('rejects non-numeric or negative expected_mtime_ms with 400', async () => {
    const res1 = await reqJson('PUT', '/api/docs/file', {
      body: { path: notePath('existing.md'), content: VALID_DOC, expected_mtime_ms: 'not-a-number' },
    })
    expect(res1.status).toBe(400)

    const res2 = await reqJson('PUT', '/api/docs/file', {
      body: { path: notePath('existing.md'), content: VALID_DOC, expected_mtime_ms: -5 },
    })
    expect(res2.status).toBe(400)
  })

  it('enforces If-Unmodified-Since header and returns 409 Conflict when stale', async () => {
    const target = notePath('header-concurrency.md')
    const initial = '---\ntitle: Header Test\ntype: note\nworkspace: acme\n---\n\nInitial\n'
    fs.writeFileSync(target, initial, 'utf-8')
    const t1 = new Date('2026-12-02T12:00:00.000Z')
    fs.utimesSync(target, t1, t1)

    // Matching Last-Modified HTTP-date succeeds.
    const updated1 = '---\ntitle: Header Test\ntype: note\nworkspace: acme\n---\n\nUpdated 1\n'
    const okRes = await reqJson('PUT', '/api/docs/file', {
      body: { path: target, content: updated1 },
      headers: { 'If-Unmodified-Since': t1.toUTCString() },
    })
    expect(okRes.status).toBe(200)
    expect(fs.readFileSync(target, 'utf-8')).toBe(updated1)

    // Advance file mtime well past t1, then send stale t1 header → 409 without overwriting.
    const t2 = new Date('2026-12-02T12:10:00.000Z')
    fs.utimesSync(target, t2, t2)
    const conflict = await reqJson('PUT', '/api/docs/file', {
      body: { path: target, content: '# stale overwrite' },
      headers: { 'If-Unmodified-Since': t1.toUTCString() },
    })
    expect(conflict.status).toBe(409)
    expect(conflict.json.code).toBe('conflict')
    expect(fs.readFileSync(target, 'utf-8')).toBe(updated1)
  })
})

describe('write_doc — chat tool and MCP tool warnings + optimistic concurrency (F23)', () => {
  const agent = {
    slug: 'librarian',
    name: 'Librarian',
    role: 'KB keeper',
    description: 'Maintains notes',
    system_prompt: 'Keep notes clean.',
    knowledge_folders: ['workspaces/acme'],
    tools: ['read_file', 'write_doc'],
    colour: 'blue',
  } as unknown as ChatAgent

  it('chat write_doc returns frontmatter warnings on .md files and checks expected_mtime_ms', () => {
    const ctx: ToolContext = {
      userId: adminId,
      username: 'owner',
      workspace: 'acme',
      agent,
      kbRoot: KB,
      connectors: { mail: null, calendar: null },
    }
    const rel = 'workspaces/acme/chat-note.md'
    const first = runWriteDocTool(ctx, { path: rel, content: '# Missing frontmatter\n' })
    expect(first.summary).toBe(`Saved ${rel}`)
    const r1 = first.result as { saved: string; warnings: string[]; mtime_ms: number }
    expect(r1.saved).toBe(rel)
    expect(r1.warnings.length).toBeGreaterThan(0)
    expect(r1.warnings[0]).toMatch(/frontmatter/i)
    expect(typeof r1.mtime_ms).toBe('number')

    // read_file returns matching mtime_ms.
    const read = runReadFileTool(ctx, { path: rel }).result as { mtime_ms: number }
    expect(read.mtime_ms).toBe(r1.mtime_ms)

    // External update advances mtime; stale expected_mtime_ms throws ToolUseError without overwriting.
    const abs = path.join(KB, rel)
    const external = '---\ntitle: External\ntype: note\nworkspace: acme\n---\n\nExternal edit\n'
    fs.writeFileSync(abs, external, 'utf-8')
    const newer = new Date(Date.now() + 60_000)
    fs.utimesSync(abs, newer, newer)

    expect(() => runWriteDocTool(ctx, { path: rel, content: '# Clobber', expected_mtime_ms: r1.mtime_ms })).toThrow(ToolUseError)
    expect(fs.readFileSync(abs, 'utf-8')).toBe(external)

    // Valid frontmatter with fresh expected_mtime_ms succeeds with warnings: [].
    const ok = runWriteDocTool(ctx, { path: rel, content: VALID_DOC, expected_mtime_ms: newer.getTime() })
    expect((ok.result as { warnings: string[] }).warnings).toEqual([])
    expect(fs.readFileSync(abs, 'utf-8')).toBe(VALID_DOC)

    // Non-markdown files (.txt) do not emit frontmatter warnings.
    const txt = runWriteDocTool(ctx, { path: 'workspaces/acme/plain.txt', content: 'hello' })
    expect((txt.result as { warnings: string[] }).warnings).toEqual([])
  })

  it('MCP write_doc returns warnings and surfaces 409 on stale expected_mtime_ms', async () => {
    const target = notePath('mcp-note.md')
    const writeMissing = await mcpCall('write_doc', { path: target, content: '# MCP note without frontmatter\n' })
    expect(writeMissing.isError).toBe(false)
    expect(Array.isArray(writeMissing.data.warnings)).toBe(true)
    expect(writeMissing.data.warnings.length).toBeGreaterThan(0)
    expect(typeof writeMissing.data.mtime_ms).toBe('number')

    const read = await mcpCall('read_file', { path: target })
    expect(read.isError).toBe(false)
    expect(read.data.mtime_ms).toBe(writeMissing.data.mtime_ms)

    // Advance mtime on disk, then try stale MCP write_doc.
    const t2 = new Date(Date.now() + 120_000)
    fs.utimesSync(target, t2, t2)
    const stale = await mcpCall('write_doc', {
      path: target,
      content: VALID_DOC,
      expected_mtime_ms: writeMissing.data.mtime_ms,
    })
    expect(stale.isError).toBe(true)
    expect(stale.text).toMatch(/409|modified|conflict/i)
    expect(fs.readFileSync(target, 'utf-8')).toBe('# MCP note without frontmatter\n')
  })
})
