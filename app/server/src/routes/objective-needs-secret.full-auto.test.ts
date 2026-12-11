/**
 * obj 901865 — Full Auto and the worker's `request_secret`, over the real router.
 * obj 902836 — a name this card's session already holds is NEVER asked again,
 * Full Auto or not (the value is already in its env or the broker):
 *
 *  - Full Auto OFF (default): a held name is answered "already available"
 *    (no `full_auto` flag), no owner prompt, one activity line (never a value).
 *  - Full Auto ON: the same, flagged `full_auto`.
 *  - A missing name still asks the owner.
 *  - A held bank / payment or DNS / Cloudflare name is not asked again either.
 *  - Mixed request: held names drop out, the rest ask.
 *  - Enforce-mode D4: a name saved for the workspace that this session may NOT
 *    carry is not a new paste: it joins ONE access decision (`saved_not_allowed`).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-needs-secret-fa-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-needs-secret-fa'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''

vi.mock('../services/session-manager.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, sendFollowUp: (s: string) => s }
})

const { initDb, getDb } = await import('../db/index.js')
const { setSecret } = await import('../services/secrets-store.js')
const trust = await import('../lib/session-trust.js')
const { setBotFullAuto } = await import('../services/full-auto.js')
const { setSessionEnvMode } = await import('../services/secret-env-policy.js')
const { default: needsSecretRouter } = await import('./objective-needs-secret.js')

const WS = 'opsws'
const OTHER = 'otherws'
const VALUE = 'held_value_never_echoed_91x'
let server: http.Server
let baseUrl = ''
let objId = 0

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

async function request(names: string[]) {
  const token = trust.mintSessionToken({ objectiveId: objId, workspace: WS, actingUserId: 1 })
  const res = await fetch(`${baseUrl}/api/objectives/${objId}/needs-secret`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Session-Token': token },
    body: JSON.stringify({ secrets: names.map(name => ({ name, reason: 'needed for the card' })) }),
  })
  const text = await res.text()
  expect(text).not.toContain(VALUE)
  return { status: res.status, json: JSON.parse(text) as Loose }
}

const pendingNames = () => {
  const raw = (getDb().prepare('SELECT needs_secret FROM objectives WHERE id = ?').get(objId) as { needs_secret: string | null }).needs_secret
  return raw ? (JSON.parse(raw) as { name: string }[]).map(i => i.name) : []
}
// The card is worked by the bot `dev`; Full Auto is per bot.
const fullAuto = (workspace: string, enabled: boolean, slug = 'dev') => setBotFullAuto(getDb(), { workspace, slug, enabled, actor: 'operator', userId: 1 })

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  objId = Number(
    db.prepare(`INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('enrich', 'dev', ?, 1, 'working')`).run(WS).lastInsertRowid,
  )
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', needsSecretRouter)
  server = http.createServer(app)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')").run(trust.SESSION_SECRET_ACCESS_FLAG)
  db.prepare('UPDATE objectives SET needs_secret = NULL WHERE id = ?').run(objId)
  db.prepare('DELETE FROM secrets').run()
  db.prepare('DELETE FROM bot_full_auto').run()
  db.prepare("UPDATE objectives SET agent_context = 'dev' WHERE id = ?").run(objId)
  db.prepare("DELETE FROM activity_log WHERE json_extract(metadata, '$.kind') IN ('full_auto_secret_available', 'secret_already_held')").run()
  setSessionEnvMode('migration', null)
  for (const key of ['APIFY_API_TOKEN', 'STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN']) {
    setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key, value: VALUE, actorUserId: 1 })
  }
})

describe('Full Auto off (default)', () => {
  it('obj 902836: a held name is answered without asking the owner', async () => {
    const r = await request(['APIFY_API_TOKEN'])
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ already_available: ['APIFY_API_TOKEN'], request_ids: [] })
    expect(r.json.full_auto).toBeUndefined()
    expect(pendingNames()).toEqual([])
    const line = getDb().prepare("SELECT * FROM activity_log WHERE json_extract(metadata, '$.kind') = 'secret_already_held'").get() as Loose
    expect(line.title).toContain('APIFY_API_TOKEN')
    expect(JSON.stringify(line)).not.toContain(VALUE)
  })
})

describe('Full Auto on', () => {
  it('a held name is answered without asking the owner', async () => {
    fullAuto(WS, true)
    const r = await request(['APIFY_API_TOKEN'])
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ already_available: ['APIFY_API_TOKEN'], full_auto: true, request_ids: [] })
    expect(r.json.message).toContain('the owner was not asked')
    expect(pendingNames()).toEqual([])
    const line = getDb().prepare("SELECT * FROM activity_log WHERE json_extract(metadata, '$.kind') = 'full_auto_secret_available'").get() as Loose
    expect(line.title).toContain('APIFY_API_TOKEN')
    expect(JSON.stringify(line)).not.toContain(VALUE)
  })

  it('a missing name still asks', async () => {
    fullAuto(WS, true)
    const r = await request(['HUNTER_API_KEY'])
    expect(r.json.request_ids).toEqual([`sr-${objId}-HUNTER_API_KEY`])
    expect(pendingNames()).toEqual(['HUNTER_API_KEY'])
  })

  it('obj 902836: a held payment credential is not asked again either', async () => {
    fullAuto(WS, true)
    const r = await request(['STRIPE_SECRET_KEY'])
    expect(r.json.request_ids).toEqual([])
    expect(r.json.already_available).toEqual(['STRIPE_SECRET_KEY'])
    expect(pendingNames()).toEqual([])
  })

  it('obj 902836: a held Cloudflare / DNS credential is not asked again either', async () => {
    fullAuto(WS, true)
    await request(['CLOUDFLARE_API_TOKEN'])
    expect(pendingNames()).toEqual([])
  })

  it('a mixed request: held names drop out, the missing one asks', async () => {
    fullAuto(WS, true)
    const r = await request(['APIFY_API_TOKEN', 'HUNTER_API_KEY', 'STRIPE_SECRET_KEY'])
    expect(r.json.already_available).toEqual(['APIFY_API_TOKEN', 'STRIPE_SECRET_KEY'])
    expect(r.json.request_ids).toEqual([`sr-${objId}-HUNTER_API_KEY`])
    expect(pendingNames()).toEqual(['HUNTER_API_KEY'])
  })

  it('a secret held only in ANOTHER workspace is not "held" for this card', async () => {
    fullAuto(WS, true)
    setSecret({ scope: { scopeType: 'workspace', workspace: OTHER }, key: 'OTHER_ONLY_KEY', value: VALUE, actorUserId: 1 })
    await request(['OTHER_ONLY_KEY'])
    expect(pendingNames()).toEqual(['OTHER_ONLY_KEY'])
  })

  it('enforce-mode D4: a saved name this session may not carry joins ONE access decision, no paste asked', async () => {
    fullAuto(WS, true)
    setSessionEnvMode('enforce', null)
    const r = await request(['APIFY_API_TOKEN'])
    expect(pendingNames()).toEqual([])
    expect(r.json.request_ids).toEqual([])
    expect(r.json.saved_not_allowed).toHaveLength(1)
    expect(r.json.saved_not_allowed[0].name).toBe('APIFY_API_TOKEN')
    expect(typeof r.json.saved_not_allowed[0].decision_id).toBe('number')
    // Asking again attaches to the same decision.
    const again = await request(['APIFY_API_TOKEN'])
    expect(again.json.saved_not_allowed[0].decision_id).toBe(r.json.saved_not_allowed[0].decision_id)
    const open = getDb().prepare("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open' AND question LIKE '%APIFY_API_TOKEN%'").get() as { n: number }
    expect(open.n).toBe(1)
  })
})

describe('Full Auto on in another workspace only', () => {
  it('obj 902836: this card is not asked either (the name is held); no Full Auto flag', async () => {
    fullAuto(OTHER, true)
    const r = await request(['APIFY_API_TOKEN'])
    expect(pendingNames()).toEqual([])
    expect(r.json.full_auto).toBeUndefined()
  })
})

describe('Full Auto on for ANOTHER bot in this workspace only', () => {
  it('obj 902836: this card (worked by dev) is not asked for a held name either', async () => {
    fullAuto(WS, true, 'sales')
    const r = await request(['APIFY_API_TOKEN'])
    expect(pendingNames()).toEqual([])
    expect(r.json.full_auto).toBeUndefined()
  })

  it('a card no bot works (general) is not asked for a held name either', async () => {
    fullAuto(WS, true)
    getDb().prepare("UPDATE objectives SET agent_context = 'general' WHERE id = ?").run(objId)
    const r = await request(['APIFY_API_TOKEN'])
    expect(pendingNames()).toEqual([])
    expect(r.json.full_auto).toBeUndefined()
  })
})
