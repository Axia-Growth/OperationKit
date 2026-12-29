/**
 * iPhone app push for Needs-you decisions (obj 902334): wired, and OFF until an
 * operator switches it on AND gives the server an APNs key.
 *
 * Boots the real /api/native-push router on a throwaway DB and checks: off by
 * default (the switch alone is not enough), no phone is stored while off, only a
 * person signed in to the app may register one, agent keys never reach it, and a
 * decision push goes only to people who could answer that decision, carrying
 * nothing but the question and the page to open.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-native-push-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-native-push'
for (const k of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_KEY_P8', 'APNS_BUNDLE_ID', 'CC_NATIVE_PUSH_ENABLED']) delete process.env[k]

const { getDb, initDb } = await import('../db/index.js')
const { nativePushRouter } = await import('./native-push.js')
const push = await import('../services/native-push.js')
const { raiseDecision } = await import('../services/decisions.js')
const { requiredScope } = await import('../middleware/agent-key-guard.js')

const OWNER = 1
const SAM = 2
const TOKEN_A = 'a'.repeat(64)
const TOKEN_B = 'b'.repeat(64)
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
const P8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const APNS_ENV = { APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_KEY_P8: P8 } as const

let server: http.Server
let base = ''
let ownerCookie = ''
let samCookie = ''
let ownerBearer = ''

const briefing = {
  context: 'The release notes are drafted and the PR is green. Publishing them is the last step before the changelog goes out.',
  question: 'Publish the December release notes now?',
  options: [
    { label: 'Publish now', pros: ['Customers see it today'], cons: ['No second read'], next: 'I publish and post the link.' },
    { label: 'Hold a day', pros: ['Time for a second read'], cons: ['Changelog slips'], next: 'I ask for a review first.' },
  ],
  recommended: 'A',
  recommended_why: 'The notes match the merged PRs one to one.',
}

async function call(method: string, url: string, opts: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: Record<string, unknown> | null = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json }
}

function switchOn(on: boolean) {
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('native_push_enabled', ?)").run(on ? '1' : '0')
}

function setApnsEnv(on: boolean) {
  for (const [k, v] of Object.entries(APNS_ENV)) {
    if (on) process.env[k] = v
    else delete process.env[k]
  }
}

function card(createdBy: number): number {
  const r = getDb().prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES (?, 'general', 'ws', ?, 'working')`)
    .run(`Release notes ${Math.random().toString(36).slice(2, 7)}`, createdBy)
  return Number(r.lastInsertRowid)
}

function raise(objectiveId: number): number {
  const r = raiseDecision(getDb(), { objective_id: objectiveId, workspace: 'ws', source: 'worker', briefing })
  if (!r.ok) throw new Error(JSON.stringify(r))
  return r.decision.id
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'sam', 'x', 'member')`).run(SAM)
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/native-push', nativePushRouter)
  server = http.createServer(app)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const secret = process.env.JWT_SECRET as string
  ownerCookie = `token=${jwt.sign({ id: OWNER, username: 'owner', role: 'admin' }, secret, { expiresIn: '1h' })}`
  samCookie = `token=${jwt.sign({ id: SAM, username: 'sam', role: 'member' }, secret, { expiresIn: '1h' })}`
  ownerBearer = `Bearer ${jwt.sign({ id: OWNER, username: 'owner', role: 'admin' }, secret, { expiresIn: '1h' })}`
})

afterAll(async () => {
  setApnsEnv(false)
  await new Promise<void>(r => server.close(() => r()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  setApnsEnv(false)
  getDb().prepare("DELETE FROM settings WHERE key = 'native_push_enabled'").run()
  getDb().prepare('DELETE FROM native_push_devices').run()
})

describe('push is off until switched on with an APNs key', () => {
  it('no switch, no key: off', async () => {
    const r = await call('GET', '/api/native-push/status', { cookie: ownerCookie })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ enabled: false, reason: 'switched_off' })
  })

  it('the switch alone does nothing without the key', async () => {
    switchOn(true)
    expect((await call('GET', '/api/native-push/status', { cookie: ownerCookie })).json).toEqual({ enabled: false, reason: 'no_apns_key' })
  })

  it('the key alone does nothing without the switch', async () => {
    setApnsEnv(true)
    expect((await call('GET', '/api/native-push/status', { cookie: ownerCookie })).json).toEqual({ enabled: false, reason: 'switched_off' })
  })

  it('both: on', async () => {
    switchOn(true)
    setApnsEnv(true)
    expect((await call('GET', '/api/native-push/status', { cookie: ownerCookie })).json).toEqual({ enabled: true, reason: 'on' })
  })

  it('status needs a sign-in', async () => {
    expect((await call('GET', '/api/native-push/status')).status).toBe(401)
  })

  it('while off a phone is never stored', async () => {
    const r = await call('POST', '/api/native-push/devices', { cookie: ownerCookie, body: { token: TOKEN_A, platform: 'ios' } })
    expect(r.status).toBe(409)
    expect(r.json?.code).toBe('push_off')
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM native_push_devices').get() as { n: number }).n).toBe(0)
  })

  it('while off a raised decision sends nothing', async () => {
    const id = raise(card(OWNER))
    const sent: string[] = []
    const r = await push.notifyDecisionRaised(getDb(), id, { env: {}, sender: { send: async d => { sent.push(d.token); return { ok: true } } } })
    expect(r).toEqual({ sent: 0, failed: 0, skipped: 'switched_off' })
    expect(sent).toEqual([])
  })
})

describe('registering a phone (push on)', () => {
  beforeEach(() => { switchOn(true); setApnsEnv(true) })

  it('a signed-in person registers, lists and forgets their phone; the list never shows the token', async () => {
    const r = await call('POST', '/api/native-push/devices', {
      cookie: ownerCookie,
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone) OKNativeShell/1 (iOS)' },
      body: { token: TOKEN_A.toUpperCase(), platform: 'ios' },
    })
    expect(r.status).toBe(201)
    const list = await call('GET', '/api/native-push/devices', { cookie: ownerCookie })
    const devices = list.json?.devices as Array<Record<string, unknown>>
    expect(devices).toHaveLength(1)
    expect(devices[0].label).toBe('iPhone')
    expect(devices[0]).not.toHaveProperty('token')
    expect((getDb().prepare('SELECT token FROM native_push_devices').get() as { token: string }).token).toBe(TOKEN_A)
    // Another person cannot forget it.
    expect((await call('DELETE', `/api/native-push/devices/${devices[0].id}`, { cookie: samCookie })).status).toBe(404)
    expect((await call('DELETE', `/api/native-push/devices/${devices[0].id}`, { cookie: ownerCookie })).status).toBe(200)
    expect(((await call('GET', '/api/native-push/devices', { cookie: ownerCookie })).json?.devices as unknown[]).length).toBe(0)
  })

  it('refuses a token that is not an APNs token, and any platform but ios', async () => {
    for (const body of [{ token: 'xyz' }, { token: 'a'.repeat(63) }, { token: TOKEN_A, platform: 'android' }, { token: TOKEN_A, environment: 'staging' }]) {
      expect((await call('POST', '/api/native-push/devices', { cookie: ownerCookie, body })).status, JSON.stringify(body)).toBe(400)
    }
  })

  it('a token that moves to another person follows the person now signed in on that phone', async () => {
    await call('POST', '/api/native-push/devices', { cookie: ownerCookie, body: { token: TOKEN_A } })
    await call('POST', '/api/native-push/devices', { cookie: samCookie, body: { token: TOKEN_A } })
    const rows = getDb().prepare('SELECT user_id FROM native_push_devices WHERE revoked_at IS NULL').all() as Array<{ user_id: number }>
    expect(rows).toEqual([{ user_id: SAM }])
  })

  it('only a person in the app: a Bearer token (agent, script) is refused', async () => {
    const r = await call('POST', '/api/native-push/devices', { headers: { Authorization: ownerBearer }, body: { token: TOKEN_A } })
    expect([401, 403]).toContain(r.status)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM native_push_devices').get() as { n: number }).n).toBe(0)
  })

  it('agent keys: every native-push route is off the agent API surface', () => {
    for (const [m, p] of [['GET', '/api/native-push/status'], ['GET', '/api/native-push/devices'], ['POST', '/api/native-push/devices'], ['DELETE', '/api/native-push/devices/1']]) {
      expect(requiredScope(m, p, {}).kind, `${m} ${p}`).toBe('off_surface')
    }
  })
})

describe('who gets a decision push, and what it says', () => {
  // Push stays OFF in the process env here, so raising a decision never reaches
  // the real APNs sender; each send below passes its own env and a stub sender.

  it('goes to people who may answer it; a member never sees a decision on a card that is not theirs', async () => {
    push.registerDevice(getDb(), OWNER, { token: TOKEN_A })
    push.registerDevice(getDb(), SAM, { token: TOKEN_B })
    const ownersCard = raise(card(OWNER))
    const samsCard = raise(card(SAM))
    expect(await push.decisionPushRecipients(getDb(), ownersCard)).toEqual([OWNER])
    // obj 905148: a push follows the person's own Needs you; sam's card is not the admin's.
    expect(await push.decisionPushRecipients(getDb(), samsCard)).toEqual([SAM])

    const sent: Array<{ token: string; body: string; path: string }> = []
    const sender: import('../services/native-push.js').PushSender = {
      send: async (d, m) => { sent.push({ token: d.token, body: m.body, path: m.path }); return { ok: true } },
    }
    const r = await push.notifyDecisionRaised(getDb(), ownersCard, { env: { ...APNS_ENV, CC_NATIVE_PUSH_ENABLED: '1' }, sender })
    expect(r).toEqual({ sent: 1, failed: 0 })
    const objectiveId = (getDb().prepare('SELECT objective_id FROM decisions WHERE id = ?').get(ownersCard) as { objective_id: number }).objective_id
    expect(sent).toEqual([{ token: TOKEN_A, body: briefing.question, path: `/o/${objectiveId}` }])
  })

  it('a phone Apple says is gone is retired; other failures are kept with the reason', async () => {
    push.registerDevice(getDb(), OWNER, { token: TOKEN_A })
    push.registerDevice(getDb(), OWNER, { token: TOKEN_B })
    const id = raise(card(OWNER))
    const sender: import('../services/native-push.js').PushSender = {
      send: async d => (d.token === TOKEN_A ? { ok: false, gone: true, reason: 'Unregistered' } : { ok: false, gone: false, reason: 'TooManyRequests' }),
    }
    expect(await push.notifyDecisionRaised(getDb(), id, { env: { ...APNS_ENV, CC_NATIVE_PUSH_ENABLED: '1' }, sender })).toEqual({ sent: 0, failed: 2 })
    const rows = getDb().prepare('SELECT token, revoked_at IS NOT NULL AS gone, last_error FROM native_push_devices ORDER BY token').all()
    expect(rows).toEqual([
      { token: TOKEN_A, gone: 1, last_error: 'Unregistered' },
      { token: TOKEN_B, gone: 0, last_error: 'TooManyRequests' },
    ])
  })

  it('the message is the question (cut short) and a same-origin page; an unbriefed or closed ask is not pushed', () => {
    const id = raise(card(OWNER))
    const long = 'Q'.repeat(400)
    getDb().prepare('UPDATE decisions SET question = ? WHERE id = ?').run(long, id)
    const m = push.decisionPushMessage(getDb(), id)!
    expect(m.title).toBe('Needs you')
    expect(m.body.length).toBeLessThanOrEqual(140)
    expect(m.path).toMatch(/^\/o\/\d+$/)
    expect(push.apnsPayload(m)).toEqual({
      aps: { alert: { title: 'Needs you', body: m.body }, sound: 'default', 'thread-id': 'needs-you' },
      path: m.path,
      decision_id: id,
    })
    getDb().prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(id)
    expect(push.decisionPushMessage(getDb(), id)).toBeNull()
  })

  it('the APNs provider token is an ES256 JWT that verifies with the key', () => {
    const t = push.apnsProviderToken({ keyId: 'KEY1234567', teamId: 'TEAM123456', keyP8: P8 }, 1_765_000_000)
    const [h, c, s] = t.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY1234567' })
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toEqual({ iss: 'TEAM123456', iat: 1_765_000_000 })
    expect(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true)
  })

  it('kickDecisionPush does nothing at all while off', () => {
    const id = raise(card(OWNER))
    switchOn(false)
    expect(() => push.kickDecisionPush(getDb(), id, {})).not.toThrow()
    expect(push.nativePushStatus(getDb(), {}).enabled).toBe(false)
  })
})
