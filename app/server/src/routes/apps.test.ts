/**
 * Apps platform v1 (obj 905401): app folders (apps/<slug>/ with app.json and a
 * static UI), serving at /apps/<slug>/, and the App API. Drives the real
 * routers over HTTP with real session cookies. The example app in the repo's
 * apps/hello-app/ is copied into a throwaway apps folder next to a second app
 * and a few broken ones. Outbound HTTP goes to a fake fetch, so the test sees
 * exactly what would have left the server.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { fileURLToPath } from 'url'
import express from 'express'
import cookieParser from 'cookie-parser'
import bcrypt from 'bcrypt'

const TMP_DB = path.join(os.tmpdir(), `cc-apps-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-apps-xxxxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
process.env.CC_SECRETS_BROKER_RATE_PER_MIN = '1000'

const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-apps-')))
const APPS = path.join(BASE, 'apps')
const DATA = path.join(BASE, 'data')
const REPO_APPS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../apps')
process.env.CC_APPS_DIR = APPS
process.env.CC_APPS_DATA_DIR = DATA

const WS_A = 'operationkit'
const WS_B = 'northwind'
const AGENT = 'operation-kit-dev'
// Fake values assembled at runtime; only the NAMES appear in any app.json.
const HELLO_VALUE = ['hello', 'app', 'value', '0123456789abcdef'].join('_')
const OTHER_VALUE = ['other', 'ws', 'value', 'fedcba9876543210'].join('_')
const UNLISTED_VALUE = ['unlisted', 'value', '0011223344556677'].join('_')

function write(p: string, data: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, data)
}

fs.mkdirSync(APPS, { recursive: true })
fs.cpSync(path.join(REPO_APPS, 'hello-app'), path.join(APPS, 'hello-app'), { recursive: true })
write(path.join(APPS, 'two-ws', 'app.json'), JSON.stringify({
  name: 'Two Workspaces', icon: 'T', workspaces: [WS_A, WS_B], agents: [AGENT],
  secrets: ['HELLO_APP_API_KEY'], allowed_hosts: ['api.example.com'],
}))
write(path.join(APPS, 'two-ws', 'index.html'), '<!doctype html><title>Two</title>')
write(path.join(APPS, 'two-ws', '.hidden.html'), 'hidden')
write(path.join(APPS, 'two-ws', 'notes.exe'), 'binary')
// Broken apps: each must be skipped with a log line and never served.
write(path.join(APPS, 'Bad_Slug', 'app.json'), JSON.stringify({ name: 'Bad', workspaces: [WS_A] }))
write(path.join(APPS, 'Bad_Slug', 'index.html'), 'bad slug')
write(path.join(APPS, 'broken-json', 'app.json'), '{ not json')
write(path.join(APPS, 'broken-json', 'index.html'), 'broken json')
write(path.join(APPS, 'no-workspaces', 'app.json'), JSON.stringify({ name: 'No workspaces', workspaces: [] }))
write(path.join(APPS, 'bad-host', 'app.json'), JSON.stringify({ name: 'Bad host', workspaces: [WS_A], allowed_hosts: ['https://api.example.com/x'] }))
write(path.join(APPS, 'wild-host', 'app.json'), JSON.stringify({ name: 'Wild host', workspaces: [WS_A], allowed_hosts: ['*.example.com'] }))
write(path.join(APPS, 'secret-value', 'app.json'), JSON.stringify({ name: 'Secret value', workspaces: [WS_A], secrets: ['not-a-name-but-a-value'] }))
write(path.join(APPS, 'extra-field', 'app.json'), JSON.stringify({ name: 'Extra', workspaces: [WS_A], server: 'server.js' }))
write(path.join(APPS, 'no-manifest', 'index.html'), 'no manifest')
// A file outside every app folder that traversal must never reach.
write(path.join(BASE, 'outside.html'), 'OUTSIDE')
fs.symlinkSync(path.join(BASE, 'outside.html'), path.join(APPS, 'two-ws', 'link.html'))

const { initDb, getDb } = await import('../db/index.js')
const { generateToken } = await import('../middleware/auth.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { setSecret } = await import('../services/secrets-store.js')
const { resetRateLimits } = await import('../services/file-access.js')
const { setBrokerFetchForTests } = await import('../services/secrets-broker.js')
const { setBotWorkspaces } = await import('../services/agent-chat/bot-workspaces.js')
const { findAgent } = await import('../services/agent-chat/engine.js')
const appsPlatform = await import('../services/apps-platform.js')
const { appsApiRouter, appsStaticRouter } = await import('./apps.js')

let server: http.Server
let baseUrl: string
let memberA: string   // member of operationkit only
let memberB: string   // member of the second workspace only
let memberAB: string  // member of both
let outsider: string  // member of an unrelated workspace
let memberAKey: string
let memberAId: number

interface Sent { url: string; init: RequestInit }
let sent: Sent[] = []
let reply: () => Response

async function call(method: string, p: string, cookie?: string, body?: unknown, extra: Record<string, string> = {}) {
  return fetch(`${baseUrl}${p}`, {
    method,
    redirect: 'manual',
    headers: { ...(cookie ? { Cookie: `token=${cookie}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

/** A raw request: fetch() would normalise `..` out of the path before sending. */
function rawGet(p: string, cookie: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl)
    const req = http.request({ host: u.hostname, port: u.port, method: 'GET', path: p, headers: { Cookie: `token=${cookie}` } }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
const log = vi.spyOn(console, 'log').mockImplementation(() => {})
const error = vi.spyOn(console, 'error').mockImplementation(() => {})

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  setSecret({ scope: { scopeType: 'workspace', workspace: WS_A }, key: 'HELLO_APP_API_KEY', value: HELLO_VALUE })
  setSecret({ scope: { scopeType: 'workspace', workspace: WS_B }, key: 'HELLO_APP_API_KEY', value: OTHER_VALUE })
  setSecret({ scope: { scopeType: 'workspace', workspace: WS_A }, key: 'UNLISTED_KEY', value: UNLISTED_VALUE })
  process.env.CC_SECRETS_BROKER_POLICY = JSON.stringify({
    HELLO_APP_API_KEY: { hosts: ['api.example.com', 'other.example.com'] },
    UNLISTED_KEY: { hosts: ['api.example.com'] },
  })

  const db = getDb()
  for (const w of [WS_A, WS_B]) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name, archived) VALUES (?, ?, 0)').run(w, w)
  const hash = bcrypt.hashSync('pw', 4)
  const mk = (username: string, workspaces: string[]) => {
    const id = Number(db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(username, hash, 'member').lastInsertRowid)
    for (const w of workspaces) db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(id, w)
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Parameters<typeof generateToken>[0]
    return { id, token: generateToken(user) }
  }
  const a = mk('anna', [WS_A])
  memberA = a.token
  memberAId = a.id
  memberAKey = issueApiKey(a.id).token
  memberB = mk('ben', [WS_B]).token
  memberAB = mk('cara', [WS_A, WS_B]).token
  outsider = mk('dan', ['elsewhere']).token
  // The agent may work in operationkit only.
  setBotWorkspaces(AGENT, [WS_A], 'test')

  setBrokerFetchForTests(async (url, init) => {
    sent.push({ url, init })
    return reply()
  })

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/apps', appsApiRouter)
  app.use('/apps', appsStaticRouter)
  // Stand-in for the app shell fallback: nothing under /apps may fall through to it.
  app.use((_req, res) => { res.status(200).send('SPA-SHELL') })
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  setBrokerFetchForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch {}
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(`${TMP_DB}${s}`) } catch {} }
  fs.rmSync(BASE, { recursive: true, force: true })
})

beforeEach(() => {
  resetRateLimits()
  sent = []
  reply = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
})

const ALL_VALUES = [HELLO_VALUE, OTHER_VALUE, UNLISTED_VALUE]
const noValues = (s: string) => { for (const v of ALL_VALUES) expect(s).not.toContain(v) }

describe('1. app folders and app.json', () => {
  it('the example app in the repo is a valid app', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_APPS, 'hello-app', 'app.json'), 'utf8'))
    const m = appsPlatform.validateManifest('hello-app', raw, path.join(REPO_APPS, 'hello-app'))
    expect(m).toMatchObject({ slug: 'hello-app', name: 'Hello App', workspaces: [WS_A], agents: [AGENT], secrets: ['HELLO_APP_API_KEY'], allowed_hosts: ['api.example.com'] })
    expect(fs.existsSync(path.join(REPO_APPS, 'hello-app', 'index.html'))).toBe(true)
  })

  it('loads the valid apps and skips each invalid one with a clear log line', () => {
    appsPlatform.resetAppsLogForTests()
    warn.mockClear()
    expect(appsPlatform.loadApps().map(a => a.slug)).toEqual(['hello-app', 'two-ws'])
    const lines = warn.mock.calls.map(c => String(c[0]))
    for (const [folder, reason] of [
      ['Bad_Slug', 'lowercase letters, digits and dashes'],
      ['broken-json', 'not valid JSON'],
      ['no-workspaces', 'workspaces must name at least one entry'],
      ['bad-host', 'allowed_hosts has an entry that is not allowed'],
      ['wild-host', 'allowed_hosts has an entry that is not allowed'],
      ['secret-value', 'secrets has an entry that is not allowed'],
      ['extra-field', 'unknown field: server'],
      ['no-manifest', 'app.json is missing'],
    ]) {
      expect(lines.some(l => l.startsWith('[apps] skipped app folder') && l.includes(`"${folder}"`) && l.includes(reason)), `${folder}: ${reason}`).toBe(true)
    }
    // Logged once, not on every request.
    appsPlatform.loadApps()
    expect(warn.mock.calls.length).toBe(lines.length)
  })

  it('accepts only lowercase letters, digits and dashes as a slug', () => {
    for (const ok of ['a', 'hello-app', 'app2', 'content-studio']) expect(appsPlatform.isValidAppSlug(ok)).toBe(true)
    for (const bad of ['', 'Hello', 'a_b', '-a', 'a-', 'a--b', '..', 'a/b', 'a.b', 'a b', '%2e%2e', 'x'.repeat(65), 5, null]) expect(appsPlatform.isValidAppSlug(bad)).toBe(false)
  })
})

describe('2. serving at /apps/<slug>/', () => {
  it('serves the static UI to a signed-in member of the app workspace', async () => {
    const res = await call('GET', '/apps/hello-app/', memberA)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toContain('<h1>Hello App</h1>')
    const js = await call('GET', '/apps/hello-app/app.js', memberA)
    expect(js.status).toBe(200)
    expect(js.headers.get('content-type')).toContain('text/javascript')
    expect((await call('GET', '/apps/hello-app/style.css', memberA)).headers.get('content-type')).toContain('text/css')
  })

  it('redirects /apps/<slug> to /apps/<slug>/', async () => {
    const res = await call('GET', '/apps/hello-app', memberA)
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe('/apps/hello-app/')
  })

  it('not signed in: no app and no App API', async () => {
    for (const p of ['/apps/hello-app/', '/apps/hello-app/app.js', '/api/apps', '/api/apps/hello-app', `/api/apps/hello-app/storage?workspace=${WS_A}`]) {
      const res = await call('GET', p)
      expect(res.status, p).toBe(401)
      expect(await res.text()).not.toContain('Hello App')
    }
    expect((await call('POST', '/api/apps/hello-app/http', undefined, { workspace: WS_A, url: 'https://api.example.com/' })).status).toBe(401)
    expect(sent).toHaveLength(0)
  })

  it('an API key is not a signed-in person', async () => {
    const res = await fetch(`${baseUrl}/api/apps`, { headers: { Authorization: `Bearer ${memberAKey}` } })
    expect(res.status).toBe(403)
    const page = await fetch(`${baseUrl}/apps/hello-app/`, { headers: { Authorization: `Bearer ${memberAKey}` } })
    expect(page.status).toBe(403)
  })

  it('signed in but not a member of one of the app workspaces: 404, same as no such app', async () => {
    for (const cookie of [memberB, outsider]) {
      const page = await call('GET', '/apps/hello-app/', cookie)
      expect(page.status).toBe(404)
      expect(await page.text()).not.toContain('Hello App')
      expect((await call('GET', '/api/apps/hello-app', cookie)).status).toBe(404)
      expect((await call('GET', `/api/apps/hello-app/storage?workspace=${WS_A}`, cookie)).status).toBe(404)
    }
    expect((await call('GET', '/apps/nope/', memberA)).status).toBe(404)
  })

  it('an invalid app is never served', async () => {
    for (const slug of ['Bad_Slug', 'broken-json', 'no-workspaces', 'bad-host', 'extra-field', 'no-manifest']) {
      const res = await call('GET', `/apps/${slug}/index.html`, memberA)
      expect(res.status, slug).toBe(404)
      expect(await res.text()).not.toContain('SPA-SHELL')
    }
  })

  it('refuses path traversal, dotfiles, app.json, symlinks out of the folder and unknown file types', async () => {
    for (const p of [
      '/apps/two-ws/../../outside.html',
      '/apps/two-ws/%2e%2e/%2e%2e/outside.html',
      '/apps/two-ws/..%2f..%2foutside.html',
      '/apps/two-ws/%2e%2e%5c%2e%2e%5coutside.html',
      '/apps/two-ws/../hello-app/app.json',
      '/apps/two-ws/%00.html',
      '/apps/two-ws/.hidden.html',
      '/apps/two-ws/app.json',
      '/apps/two-ws/link.html',
      '/apps/two-ws/notes.exe',
      '/apps/two-ws/missing.html',
      '/apps/../outside.html',
      '/apps/%2e%2e/outside.html',
      '/apps/..%2f..%2fetc%2fpasswd',
    ]) {
      const res = await rawGet(p, memberAB)
      expect(res.body, p).not.toContain('OUTSIDE')
      expect(res.body, p).not.toContain('"workspaces"')
      expect(res.body, p).not.toContain('hidden')
      expect([400, 404], p).toContain(res.status)
    }
    expect(appsPlatform.resolveAppFile(appsPlatform.findApp('two-ws')!, '/../../outside.html')).toBeNull()
    expect(appsPlatform.resolveAppFile(appsPlatform.findApp('two-ws')!, '/index.html')).toBe(path.join(APPS, 'two-ws', 'index.html'))
  })
})

describe('3. the Apps list', () => {
  it('lists only the apps the signed-in person may use, with their own workspaces', async () => {
    const a = await (await call('GET', '/api/apps', memberA)).json()
    expect(a.apps.map((x: { slug: string }) => x.slug)).toEqual(['hello-app', 'two-ws'])
    expect(a.apps[1]).toMatchObject({ name: 'Two Workspaces', url: '/apps/two-ws/', workspaces: [WS_A] })
    const b = await (await call('GET', '/api/apps', memberB)).json()
    expect(b.apps).toEqual([{ slug: 'two-ws', name: 'Two Workspaces', icon: 'T', description: '', url: '/apps/two-ws/', workspaces: [WS_B] }])
    expect((await (await call('GET', '/api/apps', outsider)).json()).apps).toEqual([])
  })

  it('app details carry names only and no server path', async () => {
    const text = await (await call('GET', '/api/apps/hello-app', memberA)).text()
    expect(JSON.parse(text)).toEqual({
      slug: 'hello-app', name: 'Hello App', icon: '👋', description: '', url: '/apps/hello-app/',
      workspaces: [WS_A], agents: [AGENT], secrets: ['HELLO_APP_API_KEY'], allowed_hosts: ['api.example.com'],
    })
    expect(text).not.toContain(APPS)
    noValues(text)
  })
})

describe('4a. own storage and files, per app and per workspace', () => {
  const s = (slug: string, ws: string, key = '') => `/api/apps/${slug}/storage${key ? `/${key}` : ''}?workspace=${ws}`
  const f = (slug: string, ws: string, name = '') => `/api/apps/${slug}/files${name ? `/${name}` : ''}?workspace=${ws}`

  it('reads back what it wrote, in its own workspace only', async () => {
    expect((await call('PUT', s('two-ws', WS_A, 'note'), memberAB, { value: { text: 'for A' } })).status).toBe(200)
    expect((await call('PUT', s('two-ws', WS_B, 'note'), memberAB, { value: { text: 'for B' } })).status).toBe(200)
    expect(await (await call('GET', s('two-ws', WS_A, 'note'), memberAB)).json()).toEqual({ key: 'note', value: { text: 'for A' } })
    expect(await (await call('GET', s('two-ws', WS_B, 'note'), memberAB)).json()).toEqual({ key: 'note', value: { text: 'for B' } })
    expect(await (await call('GET', s('two-ws', WS_A), memberA)).json()).toEqual({ keys: ['note'] })
    // On disk the two workspaces are two folders under the app's own folder.
    expect(fs.existsSync(path.join(DATA, 'two-ws', WS_A, 'storage.json'))).toBe(true)
    expect(fs.existsSync(path.join(DATA, 'two-ws', WS_B, 'storage.json'))).toBe(true)
  })

  it('never another app: hello-app does not see two-ws data in the same workspace', async () => {
    expect((await call('GET', s('hello-app', WS_A, 'note'), memberA)).status).toBe(404)
    expect(await (await call('GET', s('hello-app', WS_A), memberA)).json()).toEqual({ keys: [] })
    await call('PUT', s('hello-app', WS_A, 'note'), memberA, { value: 'hello own' })
    expect((await (await call('GET', s('two-ws', WS_A, 'note'), memberA)).json()).value).toEqual({ text: 'for A' })
  })

  it('wrong workspace: a member of A cannot read or write the app data of B', async () => {
    for (const [method, p, body] of [
      ['GET', s('two-ws', WS_B, 'note'), undefined],
      ['GET', s('two-ws', WS_B), undefined],
      ['PUT', s('two-ws', WS_B, 'note'), { value: 'overwritten' }],
      ['DELETE', s('two-ws', WS_B, 'note'), undefined],
      ['GET', f('two-ws', WS_B), undefined],
      ['PUT', f('two-ws', WS_B, 'a.txt'), { text: 'x' }],
    ] as const) {
      const res = await call(method, p, memberA, body)
      expect(res.status, `${method} ${p}`).toBe(403)
      expect(await res.text()).not.toContain('for B')
    }
    expect((await (await call('GET', s('two-ws', WS_B, 'note'), memberB)).json()).value).toEqual({ text: 'for B' })
    // A workspace the person is in but the app is not: refused too.
    expect((await call('GET', s('hello-app', WS_B, 'note'), memberAB)).status).toBe(403)
    // The body cannot override the workspace in the query, and a missing or doubled one is refused.
    expect((await call('PUT', s('two-ws', WS_B, 'note'), memberA, { value: 'x', workspace: WS_A })).status).toBe(403)
    expect((await call('GET', '/api/apps/two-ws/storage', memberA)).status).toBe(400)
    expect((await call('GET', `/api/apps/two-ws/storage?workspace=${WS_A}&workspace=${WS_B}`, memberA)).status).toBe(400)
  })

  it('refuses keys and file names that are not plain names', async () => {
    for (const key of ['..', '%2e%2e', '..%2f..%2fstorage.json', '.env', 'a%2fb', 'a%5cb', '%00']) {
      expect((await call('PUT', s('two-ws', WS_A, key), memberA, { value: 1 })).status, key).toBeGreaterThanOrEqual(400)
      expect((await call('PUT', f('two-ws', WS_A, key), memberA, { text: 'x' })).status, key).toBeGreaterThanOrEqual(400)
    }
    expect(fs.readdirSync(path.join(DATA, 'two-ws', WS_A)).sort()).toEqual(['storage.json'])
    // The platform's own bookkeeping file is not reachable as a key or a file name.
    expect((await call('GET', s('two-ws', WS_A, '_threads.json'), memberA)).status).toBe(400)
    expect((await call('PUT', f('two-ws', WS_A, '_threads.json'), memberA, { text: '[]' })).status).toBe(400)
    expect(fs.readdirSync(DATA).sort()).toEqual(['hello-app', 'two-ws'])
  })

  it('files: write, list, read and delete in its own workspace only', async () => {
    expect((await call('PUT', f('two-ws', WS_A, 'report.txt'), memberA, { text: 'report for A' })).status).toBe(200)
    expect((await call('PUT', f('two-ws', WS_A, 'pixel.bin'), memberA, { content_base64: Buffer.from([1, 2, 3]).toString('base64') })).status).toBe(200)
    const list = await (await call('GET', f('two-ws', WS_A), memberA)).json()
    expect(list.files.map((x: { name: string; size: number }) => [x.name, x.size])).toEqual([['pixel.bin', 3], ['report.txt', 12]])
    const got = await (await call('GET', f('two-ws', WS_A, 'report.txt'), memberA)).json()
    expect(Buffer.from(got.content_base64, 'base64').toString()).toBe('report for A')
    // Other workspace of the same app, and other app in the same workspace: nothing.
    expect(await (await call('GET', f('two-ws', WS_B), memberB)).json()).toEqual({ files: [] })
    expect((await call('GET', f('two-ws', WS_B, 'report.txt'), memberB)).status).toBe(404)
    expect(await (await call('GET', f('hello-app', WS_A), memberA)).json()).toEqual({ files: [] })
    expect((await call('DELETE', f('two-ws', WS_A, 'pixel.bin'), memberA)).status).toBe(200)
    expect((await call('GET', f('two-ws', WS_A, 'pixel.bin'), memberA)).status).toBe(404)
    expect((await call('PUT', f('two-ws', WS_A, 'big.bin'), memberA, { content_base64: Buffer.alloc(1024 * 1024 + 1).toString('base64') })).status).toBe(413)
  })
})

describe('4b. side thread with an allowed chat agent', () => {
  it('the test agent exists on this install', () => {
    expect(findAgent(AGENT)?.slug).toBe(AGENT)
    expect(findAgent('kb-setup')).not.toBeNull()
  })

  it('opens a side thread with a listed agent that may work in the workspace', async () => {
    const res = await call('POST', '/api/apps/hello-app/threads', memberA, { workspace: WS_A, agent: AGENT, title: 'Draft a post' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.thread).toMatchObject({ agent: AGENT, title: 'Draft a post' })
    expect(body.messages_url).toBe(`/api/agent-chat/agents/${AGENT}/messages`)
    // It is an ordinary side thread of THIS person with that agent.
    const row = getDb().prepare('SELECT * FROM agent_chat_threads WHERE id = ?').get(body.thread_id) as { user_id: number; agent_slug: string }
    expect(row).toMatchObject({ user_id: memberAId, agent_slug: AGENT })
    const list = await (await call('GET', `/api/apps/hello-app/threads?workspace=${WS_A}`, memberA)).json()
    expect(list.threads.map((t: { id: number }) => t.id)).toEqual([body.thread_id])
    // Another app in the same workspace does not see it; nor does another person.
    expect((await (await call('GET', `/api/apps/two-ws/threads?workspace=${WS_A}`, memberA)).json()).threads).toEqual([])
    expect((await (await call('GET', `/api/apps/hello-app/threads?workspace=${WS_A}`, memberAB)).json()).threads).toEqual([])
  })

  it('agent not listed in app.json: refused, no thread', async () => {
    const before = (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_threads').get() as { n: number }).n
    for (const agent of ['kb-setup', 'no-such-agent', '', undefined, 5]) {
      const res = await call('POST', '/api/apps/hello-app/threads', memberA, { workspace: WS_A, agent })
      expect(res.status, String(agent)).toBe(403)
      expect((await res.json()).code).toBe('app_agent_not_listed')
    }
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_threads').get() as { n: number }).n).toBe(before)
  })

  it('agent listed but not allowed to work in that workspace: refused, no thread', async () => {
    const before = (getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_threads').get() as { n: number }).n
    const res = await call('POST', '/api/apps/two-ws/threads', memberB, { workspace: WS_B, agent: AGENT })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('app_agent_not_available')
    // The same app and agent work in the workspace the agent is allowed in.
    expect((await call('POST', '/api/apps/two-ws/threads', memberAB, { workspace: WS_A, agent: AGENT })).status).toBe(201)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_threads').get() as { n: number }).n).toBe(before + 1)
  })

  it('wrong workspace: refused before any agent check', async () => {
    const res = await call('POST', '/api/apps/two-ws/threads', memberA, { workspace: WS_B, agent: AGENT })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('app_workspace_denied')
  })
})

describe('4c. outbound HTTPS with named workspace secrets', () => {
  const http_ = (slug: string, cookie: string, body: Record<string, unknown>) => call('POST', `/api/apps/${slug}/http`, cookie, body)

  it('fills the secret in on the server, and blanks it out of the reply', async () => {
    reply = () => new Response(JSON.stringify({ echo: `Bearer ${HELLO_VALUE}`, n: 1 }), {
      status: 200, headers: { 'content-type': 'application/json', 'x-request-id': HELLO_VALUE },
    })
    log.mockClear(); warn.mockClear(); error.mockClear()
    const res = await http_('hello-app', memberA, {
      workspace: WS_A, method: 'POST', url: 'https://api.example.com/v1/items?key={{secret:HELLO_APP_API_KEY}}',
      headers: { Authorization: 'Bearer {{secret:HELLO_APP_API_KEY}}' }, body: { token: '{{secret:HELLO_APP_API_KEY}}', q: 'x' },
    })
    const text = await res.text()
    expect(res.status).toBe(200)
    // The upstream got the real value...
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toContain(HELLO_VALUE)
    expect(new Headers(sent[0].init.headers).get('authorization')).toBe(`Bearer ${HELLO_VALUE}`)
    expect(String(sent[0].init.body)).toContain(HELLO_VALUE)
    // ...the browser never does: not in the body, not in a header, not in a log line.
    noValues(text)
    noValues(JSON.stringify([...res.headers.entries()]))
    expect(JSON.parse(text).status).toBe(200)
    noValues(JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls]))
    // The audit row names the secret and the app, never the value.
    const rows = JSON.stringify(getDb().prepare('SELECT * FROM activity_log').all())
    noValues(rows)
    expect(rows).toContain('HELLO_APP_API_KEY')
  })

  it('uses the secret of the current workspace, never another workspace value', async () => {
    await http_('two-ws', memberAB, { workspace: WS_B, url: 'https://api.example.com/', headers: { 'X-Key': '{{secret:HELLO_APP_API_KEY}}' } })
    expect(new Headers(sent[0].init.headers).get('x-key')).toBe(OTHER_VALUE)
    await http_('two-ws', memberAB, { workspace: WS_A, url: 'https://api.example.com/', headers: { 'X-Key': '{{secret:HELLO_APP_API_KEY}}' } })
    expect(new Headers(sent[1].init.headers).get('x-key')).toBe(HELLO_VALUE)
  })

  it('host not allowed: refused, nothing sent', async () => {
    for (const url of [
      'https://other.example.com/',               // the workspace allows this host for the secret; app.json does not
      'https://evil.example.net/',
      'https://api.example.com.evil.example.net/',
      'https://api.example.com@evil.example.net/',
      'https://sub.api.example.com/',
      'http://api.example.com/',                   // https only
      'https://api.example.com:8443/',
      'https://{{secret:HELLO_APP_API_KEY}}.example.com/',
      'https://127.0.0.1/',
      'not a url',
      '',
    ]) {
      const res = await http_('hello-app', memberA, { workspace: WS_A, url, headers: { Authorization: 'Bearer {{secret:HELLO_APP_API_KEY}}' } })
      const text = await res.text()
      expect(res.status, url).toBe(403)
      expect(JSON.parse(text).code).toBe('app_host_not_allowed')
      noValues(text)
    }
    expect(sent).toHaveLength(0)
  })

  it('secret not listed in app.json: refused, nothing sent', async () => {
    for (const body of [
      { headers: { Authorization: 'Bearer {{secret:UNLISTED_KEY}}' } },
      { headers: { A: '{{secret:HELLO_APP_API_KEY}}', B: '{{ secret:UNLISTED_KEY }}' } },
      { body: { deep: [{ k: '{{secret:UNLISTED_KEY}}' }] } },
      { body: 'raw {{secret:UNLISTED_KEY}}' },
    ]) {
      const res = await http_('hello-app', memberA, { workspace: WS_A, method: 'POST', url: 'https://api.example.com/', ...body })
      const text = await res.text()
      expect(res.status).toBe(403)
      expect(JSON.parse(text).code).toBe('app_secret_not_listed')
      noValues(text)
    }
    const inUrl = await http_('hello-app', memberA, { workspace: WS_A, url: 'https://api.example.com/?k={{secret:UNLISTED_KEY}}' })
    expect(inUrl.status).toBe(403)
    expect(sent).toHaveLength(0)
  })

  it('wrong workspace, not a member, not signed in: refused, nothing sent', async () => {
    const body = { workspace: WS_B, url: 'https://api.example.com/', headers: { Authorization: 'Bearer {{secret:HELLO_APP_API_KEY}}' } }
    expect((await http_('two-ws', memberA, body)).status).toBe(403)
    expect((await http_('hello-app', memberB, { ...body, workspace: WS_A })).status).toBe(404)
    expect((await call('POST', '/api/apps/two-ws/http', undefined, body)).status).toBe(401)
    expect(sent).toHaveLength(0)
  })
})
