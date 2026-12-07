/**
 * Audit F4 (obj 902468): session-token routes and fail-open public routes.
 *
 * One app mounts the real routers on a throwaway DB and checks each case the
 * card's acceptance test names:
 *   - a card session token presented from off the box is refused (403) on the
 *     secrets broker, card browser sign-in, needs-secret, decisions and the
 *     internal full-access routes;
 *   - a reviewer's read-only token cannot use secrets or write;
 *   - a token whose acting user was deleted is 403 `user_revoked`;
 *   - a private `/changelog/feed.json` is 401/403 and never CORS-open;
 *   - the UptimeRobot webhook is 503 in production with no token configured;
 *   - `GET /api/admin/file` refuses a sibling-prefix path and a symlink escape;
 *   - an unauthenticated `/api/memory/calls/upload` is refused before the body
 *     is read;
 *   - `/api/alerts` is admin-only.
 *
 * "Off the box" = a request carrying proxy forwarding headers, which is how
 * every request through the public proxy arrives (lib/is-localhost.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express, { Router } from 'express'
import cookieParser from 'cookie-parser'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f4-hardening-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.CC_SECRETS_BROKER_RATE_PER_MIN = '1000'
process.env.CC_SESSION_KB_ACCESS = '1'
const AI_WS = path.join(TMP, 'ai-workspace')
const SIBLING = path.join(TMP, 'ai-workspace-private')
process.env.AI_WORKSPACE_DIR = AI_WS

vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp: vi.fn((sid: string) => sid),
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))

const { initDb, getDb } = await import('../db/index.js')
const { generateToken } = await import('../middleware/auth.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { sessionFileAuth } = await import('../middleware/session-file-access.js')
const { default: brokerRouter } = await import('./secrets-broker.js')
const { createCardBrowserSessionRouter } = await import('./card-browser-session.js')
const { default: needsSecretRouter } = await import('./objective-needs-secret.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { registerInternalFullAccessRoutes } = await import('./internal-full-access.js')
const { default: changelogRouter, changelogAccess } = await import('./changelog.js')
const { default: webhooksRouter, webhookTokenCheck } = await import('./webhooks.js')
const { default: adminOpsRouter, resolveWorkspaceFile } = await import('./admin-ops.js')
const { default: alertsRouter } = await import('./alerts.js')
const { default: memoryCallsRouter } = await import('./memory-calls.js')

const ADMIN_ID = 1
const MEMBER_ID = 2
const GONE_ID = 99
const WS = 'operationkit'
const OFF_BOX = { 'X-Forwarded-For': '203.0.113.9' }

let server: http.Server
let base: string
let port: number
let workerCard: number
let otherCard: number
let adminCookie: string
let memberCookie: string

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

async function call(method: string, url: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json, headers: res.headers }
}

function tok(objectiveId: number, opts: { user?: number | null; readOnly?: boolean } = {}) {
  return {
    'X-CC-Session-Token': mintSessionToken({
      objectiveId,
      workspace: WS,
      actingUserId: opts.user === undefined ? ADMIN_ID : opts.user,
      ...(opts.readOnly ? { readOnly: true } : {}),
    }),
  }
}

function setSetting(key: string, value: string): void {
  getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

function seedCard(createdBy = ADMIN_ID, workspace = WS): number {
  return Number(getDb()
    .prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('f4 card', 'general', ?, ?, 'working')`)
    .run(workspace, createdBy).lastInsertRowid)
}

beforeAll(async () => {
  fs.mkdirSync(AI_WS, { recursive: true })
  fs.mkdirSync(SIBLING, { recursive: true })
  fs.writeFileSync(path.join(AI_WS, 'ok.md'), 'inside the workspace')
  fs.writeFileSync(path.join(SIBLING, 'leak.md'), 'PRIVATE sibling content')
  fs.symlinkSync(path.join(SIBLING, 'leak.md'), path.join(AI_WS, 'link.md'))

  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(ADMIN_ID)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'sam', 'x', 'member')`).run(MEMBER_ID)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(MEMBER_ID, WS)
  setSetting('session_secret_access', '1')
  setSetting('memory_call_ingest_enabled', '1')
  workerCard = seedCard()
  otherCard = seedCard(ADMIN_ID, 'your-org')
  adminCookie = `token=${generateToken({ id: ADMIN_ID, username: 'operator', role: 'admin' } as Loose)}`
  memberCookie = `token=${generateToken({ id: MEMBER_ID, username: 'sam', role: 'member' } as Loose)}`

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/secrets-broker', brokerRouter)
  app.use('/api/card-browser', createCardBrowserSessionRouter({
    publicUrl: () => 'https://ai.example-install.test',
    exchange: async () => ({ status: 'not_configured', reason: 'unset' }),
  }))
  app.use('/api/objectives', needsSecretRouter)
  app.use('/api/decisions', decisionsRouter)
  const internal = Router()
  registerInternalFullAccessRoutes(internal)
  app.use('/api/internal', internal)
  app.get('/api/docs/probe', sessionFileAuth, (req: Loose, res) => { res.json({ sessionFile: req.sessionFile ?? null }) })
  app.use('/changelog', changelogRouter)
  app.use('/api/webhooks', webhooksRouter)
  app.use('/api/admin', adminOpsRouter) // the admin facade's auth is not under test here
  app.use('/api/alerts', alertsRouter)
  app.use('/api/memory', memoryCallsRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  port = addr.port
  base = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('off-box X-CC-Session-Token is refused (403)', () => {
  const cases: Array<[string, string, string, unknown?]> = [
    ['secrets broker list', 'GET', '/api/secrets-broker/list'],
    ['secrets broker http', 'POST', '/api/secrets-broker/http', { method: 'GET', url: 'https://api.example.test/' }],
    ['card browser sign-in', 'POST', '/api/card-browser/session', {}],
    ['needs-secret raise', 'POST', '/api/objectives/:id/needs-secret', { secrets: [{ name: 'SOME_KEY', reason: 'r' }] }],
    ['request-secret', 'POST', '/api/objectives/:id/request-secret', { name: 'SOME_KEY', reason: 'r' }],
    ['decisions list', 'GET', '/api/decisions?objective_id=:id'],
    ['decision raise', 'POST', '/api/decisions', {}],
    ['full-access status', 'GET', '/api/internal/full-access'],
    ['full-access take-over', 'POST', '/api/internal/full-access/cards/:other/take-over', {}],
  ]
  for (const [label, method, url, body] of cases) {
    it(label, async () => {
      const u = url.replace(':id', String(workerCard)).replace(':other', String(otherCard))
      const r = await call(method, u, { ...tok(workerCard), ...OFF_BOX }, body)
      expect(r.status).toBe(403)
      expect(r.json.code).toBe('session_token_off_box')
    })
  }

  it('the same token on-box still reaches the route', async () => {
    const list = await call('GET', '/api/secrets-broker/list', tok(workerCard))
    expect(list.status).toBe(200)
    const fa = await call('GET', '/api/internal/full-access', tok(workerCard))
    expect(fa.status).toBe(200)
    expect(fa.json.card).toBe(workerCard)
    const browser = await call('POST', '/api/card-browser/session', tok(workerCard), {})
    expect(browser.status).toBe(200)
  })
})

describe('a reviewer read-only token cannot use secrets or write', () => {
  const ro = () => tok(workerCard, { readOnly: true })

  it('secrets broker list and http', async () => {
    for (const [method, url, body] of [
      ['GET', '/api/secrets-broker/list', undefined],
      ['POST', '/api/secrets-broker/http', { method: 'GET', url: 'https://api.example.test/' }],
    ] as const) {
      const r = await call(method, url, ro(), body)
      expect(r.status).toBe(403)
      expect(r.json.code).toBe('session_token_read_only')
    }
  })

  it('needs-secret raise, request and clear', async () => {
    for (const [method, url, body] of [
      ['POST', `/api/objectives/${workerCard}/needs-secret`, { secrets: [{ name: 'SOME_KEY', reason: 'r' }] }],
      ['POST', `/api/objectives/${workerCard}/request-secret`, { name: 'SOME_KEY', reason: 'r' }],
      ['DELETE', `/api/objectives/${workerCard}/needs-secret/SOME_KEY`, undefined],
    ] as const) {
      const r = await call(method, url, ro(), body)
      expect(r.status).toBe(403)
      expect(r.json.code).toBe('session_token_read_only')
    }
  })

  it('decision raise and withdraw', async () => {
    const raise = await call('POST', '/api/decisions', ro(), { objective_id: workerCard })
    expect(raise.status).toBe(403)
    expect(raise.json.code).toBe('session_token_read_only')
    const withdraw = await call('POST', '/api/decisions/1/withdraw', ro(), { reason: 'x' })
    expect(withdraw.status).toBe(403)
    expect(withdraw.json.code).toBe('session_token_read_only')
  })

  it('full-access take-over (a write) is refused, the status read is not', async () => {
    const take = await call('POST', `/api/internal/full-access/cards/${otherCard}/take-over`, ro(), {})
    expect(take.status).toBe(403)
    expect(take.json.code).toBe('session_token_read_only')
    const read = await call('GET', '/api/internal/full-access', ro())
    expect(read.status).toBe(200)
  })

  it('a read-only token may still read decisions on its own card', async () => {
    const r = await call('GET', `/api/decisions?objective_id=${workerCard}`, ro())
    expect(r.status).toBe(200)
  })
})

describe('deleted acting user = 403', () => {
  it('knowledge-base session token: user_revoked instead of an anonymous principal', async () => {
    const r = await call('GET', '/api/docs/probe', tok(workerCard, { user: GONE_ID }))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('user_revoked')
    const ok = await call('GET', '/api/docs/probe', tok(workerCard))
    expect(ok.status).toBe(200)
    expect(ok.json.sessionFile.workspace).toBe(WS)
  })

  it('a card with no acting user is unaffected', async () => {
    const ok = await call('GET', '/api/docs/probe', tok(workerCard, { user: null }))
    expect(ok.status).toBe(200)
  })

  it('secrets broker: user_revoked', async () => {
    const r = await call('GET', '/api/secrets-broker/list', tok(workerCard, { user: GONE_ID }))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('user_revoked')
  })
})

describe('secrets broker scopes by the LIVE card and user, not the claims', () => {
  it('a token whose claim names another workspace is scoped to the card\'s live workspace', async () => {
    const stale = { 'X-CC-Session-Token': mintSessionToken({ objectiveId: workerCard, workspace: 'your-org', actingUserId: ADMIN_ID }) }
    const own = await call('GET', `/api/secrets-broker/list?workspace=${WS}`, stale)
    expect(own.status).toBe(200)
    const claimed = await call('GET', '/api/secrets-broker/list?workspace=your-org', stale)
    expect(claimed.status).toBe(403)
  })

  it('a deleted card is refused', async () => {
    const gone = seedCard()
    getDb().prepare("UPDATE objectives SET deleted_at = datetime('now') WHERE id = ?").run(gone)
    const r = await call('GET', '/api/secrets-broker/list', tok(gone))
    expect(r.status).toBe(401)
  })

  it('a member who is no longer in the card\'s workspace is refused', async () => {
    const elsewhere = seedCard(MEMBER_ID, 'your-org')
    const r = await call('GET', '/api/secrets-broker/list', tok(elsewhere, { user: MEMBER_ID }))
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('workspace_forbidden')
  })
})

describe('needs-secret secret-requests is not a card-existence oracle', () => {
  it('a card the member cannot see answers like a missing one', async () => {
    const hidden = await call('GET', `/api/objectives/${otherCard}/secret-requests`, { Cookie: memberCookie })
    const missing = await call('GET', '/api/objectives/987654/secret-requests', { Cookie: memberCookie })
    expect(hidden.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(hidden.json).toEqual(missing.json)
    const own = await call('GET', `/api/objectives/${otherCard}/secret-requests`, { Cookie: adminCookie })
    expect(own.status).toBe(200)
  })
})

describe('/changelog fails closed', () => {
  const saved = { ...process.env }
  const restore = () => {
    for (const k of ['NODE_ENV', 'CHANGELOG_PUBLIC', 'CHANGELOG_TOKEN']) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }

  it('private feed.json with a token configured: 401 without it, never CORS-open', async () => {
    try {
      delete process.env.CHANGELOG_PUBLIC
      process.env.CHANGELOG_TOKEN = 'cl-secret-token'
      const r = await call('GET', '/changelog/feed.json')
      expect(r.status).toBe(401)
      expect(r.headers.get('access-control-allow-origin')).toBeNull()
      const wrong = await call('GET', '/changelog/feed.json?token=cl-secret-tokem')
      expect(wrong.status).toBe(401)
      const ok = await call('GET', '/changelog/feed.json?token=cl-secret-token')
      expect(ok.status).toBe(200)
      expect(ok.headers.get('access-control-allow-origin')).toBeNull()
      expect(ok.headers.get('cache-control')).toBe('private, no-store')
      const page = await call('GET', '/changelog')
      expect(page.status).toBe(401)
    } finally {
      restore()
    }
  })

  it('production with no gate configured: feed and page are 403', async () => {
    try {
      delete process.env.CHANGELOG_PUBLIC
      delete process.env.CHANGELOG_TOKEN
      process.env.NODE_ENV = 'production'
      const feed = await call('GET', '/changelog/feed.json')
      expect(feed.status).toBe(403)
      expect(feed.headers.get('access-control-allow-origin')).toBeNull()
      const page = await call('GET', '/changelog')
      expect(page.status).toBe(403)
    } finally {
      restore()
    }
  })

  it('a public changelog stays CORS-open', async () => {
    try {
      process.env.CHANGELOG_PUBLIC = '1'
      process.env.NODE_ENV = 'production'
      const feed = await call('GET', '/changelog/feed.json')
      expect(feed.status).toBe(200)
      expect(feed.headers.get('access-control-allow-origin')).toBe('*')
    } finally {
      restore()
    }
  })

  it('changelogAccess: dev with nothing set is open with a banner', () => {
    const req = { query: {} } as Loose
    expect(changelogAccess(req, { NODE_ENV: 'test' })).toEqual({ ok: true, public: false, devOpen: true })
    expect(changelogAccess(req, {})).toEqual({ ok: false, status: 403 })
  })
})

describe('UptimeRobot webhook fails closed in production', () => {
  it('unset UPTIMEROBOT_WEBHOOK_TOKEN returns 503 in prod', async () => {
    const savedEnv = process.env.NODE_ENV
    const savedTok = process.env.UPTIMEROBOT_WEBHOOK_TOKEN
    try {
      process.env.NODE_ENV = 'production'
      delete process.env.UPTIMEROBOT_WEBHOOK_TOKEN
      const r = await call('POST', '/api/webhooks/uptimerobot', {}, { monitorID: '1', alertType: 1 })
      expect(r.status).toBe(503)
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM uptime_events').get()).toEqual({ n: 0 })
    } finally {
      process.env.NODE_ENV = savedEnv
      if (savedTok === undefined) delete process.env.UPTIMEROBOT_WEBHOOK_TOKEN
      else process.env.UPTIMEROBOT_WEBHOOK_TOKEN = savedTok
    }
  })

  it('webhookTokenCheck: unset NODE_ENV counts as production; dev/test stay open', () => {
    const req = { query: {}, headers: {} } as Loose
    expect(webhookTokenCheck(req, {})).toBe('not_configured')
    expect(webhookTokenCheck(req, { NODE_ENV: 'production' })).toBe('not_configured')
    expect(webhookTokenCheck(req, { NODE_ENV: 'test' })).toBe('ok')
    expect(webhookTokenCheck(req, { NODE_ENV: 'production', UPTIMEROBOT_WEBHOOK_TOKEN: 't' })).toBe('unauthorized')
    expect(webhookTokenCheck({ query: { token: 't' }, headers: {} } as Loose, { NODE_ENV: 'production', UPTIMEROBOT_WEBHOOK_TOKEN: 't' })).toBe('ok')
  })
})

describe('GET /api/admin/file stays inside ai-workspace', () => {
  it('serves a file inside', async () => {
    const r = await call('GET', '/api/admin/file?path=ok.md')
    expect(r.status).toBe(200)
    expect(r.json.content).toBe('inside the workspace')
  })

  it('sibling-prefix path is 403', async () => {
    const r = await call('GET', `/api/admin/file?path=${encodeURIComponent('../ai-workspace-private/leak.md')}`)
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.json)).not.toContain('PRIVATE')
  })

  it('a symlink that points outside is 403', async () => {
    const r = await call('GET', '/api/admin/file?path=link.md')
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.json)).not.toContain('PRIVATE')
  })

  it('a repeated ?path= is a 400, not a crash', async () => {
    const r = await call('GET', '/api/admin/file?path=ok.md&path=ok.md')
    expect(r.status).toBe(400)
  })

  it('resolveWorkspaceFile', () => {
    expect(resolveWorkspaceFile(AI_WS, 'ok.md')).toBe(fs.realpathSync(path.join(AI_WS, 'ok.md')))
    expect(resolveWorkspaceFile(AI_WS, `${SIBLING}/leak.md`)).toBeNull()
    expect(resolveWorkspaceFile(AI_WS, 'nope.md')).toBe('missing')
    expect(resolveWorkspaceFile(AI_WS, '.')).toBeNull()
  })
})

describe('/api/alerts is admin-only', () => {
  it('a member gets 403 on list, ack and ack-all; an admin gets 200', async () => {
    expect((await call('GET', '/api/alerts', { Cookie: memberCookie })).status).toBe(403)
    expect((await call('POST', '/api/alerts/1/ack', { Cookie: memberCookie })).status).toBe(403)
    expect((await call('POST', '/api/alerts/ack-all', { Cookie: memberCookie })).status).toBe(403)
    expect((await call('GET', '/api/alerts', { Cookie: adminCookie })).status).toBe(200)
  })

  it('ingest compares the service token exactly', async () => {
    const saved = process.env.ALERTS_API_TOKEN
    try {
      process.env.ALERTS_API_TOKEN = 'alerts-token'
      const wrong = await call('POST', '/api/alerts', { Authorization: 'Bearer alerts-tokem' }, { severity: 'normal', source: 's', title: 't', message: 'm' })
      expect(wrong.status).toBe(401)
      const short = await call('POST', '/api/alerts', { Authorization: 'Bearer alerts' }, { severity: 'normal', source: 's', title: 't', message: 'm' })
      expect(short.status).toBe(401)
    } finally {
      if (saved === undefined) delete process.env.ALERTS_API_TOKEN
      else process.env.ALERTS_API_TOKEN = saved
    }
  })
})

describe('/api/memory/calls/upload authenticates before buffering', () => {
  it('an unauthenticated upload is answered 401 before its body is sent', async () => {
    // Announce a 5 MB multipart body, send only the headers and a first chunk,
    // and wait: the 401 must arrive while the rest of the body was never sent.
    const boundary = 'f4boundary'
    const result = await new Promise<{ status: number; bodySent: boolean }>((resolve, reject) => {
      let bodySent = false
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/memory/calls/upload',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(5 * 1024 * 1024) },
      }, res => {
        res.resume()
        resolve({ status: res.statusCode ?? 0, bodySent })
        req.destroy()
      })
      req.on('error', err => { if (!(err as NodeJS.ErrnoException).code?.startsWith('ECONNRESET')) reject(err) })
      req.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.vtt"\r\nContent-Type: text/vtt\r\n\r\nWEBVTT\r\n`)
      setTimeout(() => { bodySent = true }, 5_000)
    })
    expect(result.status).toBe(401)
    expect(result.bodySent).toBe(false)
  })

  it('a bad intake token is refused before buffering too', async () => {
    const r = await fetch(`${base}/api/memory/calls/upload`, { method: 'POST', headers: { 'X-Intake-Token': 'mci_not_a_real_token' }, body: new FormData() })
    expect(r.status).toBe(401)
  })
})
