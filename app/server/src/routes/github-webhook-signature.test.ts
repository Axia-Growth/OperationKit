/**
 * obj 902230 — /api/webhooks/github fails CLOSED when GITHUB_WEBHOOK_SECRET is
 * missing. Unset or empty secret = every delivery refused 503 (signed or not),
 * outside the explicit dev/test opt-in. With a secret: no signature or a wrong
 * one = 401, a valid one = 200. All values here are placeholders.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ghwebhook-signature-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-ghwebhook-signature'
process.env.PREVIEW_SPOOL_DIR = path.join(TMP, 'spool')
process.env.PREVIEW_SPOOL_HOST_KICK = '0'

const PLACEHOLDER = 'placeholder-webhook-secret-not-real'
const { initDb, getDb } = await import('../db/index.js')
const { default: githubWebhookRouter, resetDeliveryDedupe, unsignedWebhooksAllowed } = await import('./github-webhook.js')

const SAVED = {
  secret: process.env.GITHUB_WEBHOOK_SECRET,
  allow: process.env.GITHUB_WEBHOOK_ALLOW_UNSIGNED,
  nodeEnv: process.env.NODE_ENV,
}
function restore(key: string, v: string | undefined) {
  if (v === undefined) delete process.env[key]
  else process.env[key] = v
}

let server: http.Server
let baseUrl: string

beforeAll(async () => {
  initDb()
  const app = express()
  app.use('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), githubWebhookRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server has no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetDeliveryDedupe()
  delete process.env.GITHUB_WEBHOOK_SECRET
  delete process.env.GITHUB_WEBHOOK_ALLOW_UNSIGNED
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  restore('GITHUB_WEBHOOK_SECRET', SAVED.secret)
  restore('GITHUB_WEBHOOK_ALLOW_UNSIGNED', SAVED.allow)
  restore('NODE_ENV', SAVED.nodeEnv)
})

let seq = 0
const BODY = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 })
function sign(secret: string, raw = BODY): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex')
}
async function post(signature?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-github-event': 'ping',
    'x-github-delivery': `sig-${++seq}`,
  }
  if (signature !== undefined) headers['x-hub-signature-256'] = signature
  const res = await fetch(`${baseUrl}/api/webhooks/github`, { method: 'POST', headers, body: BODY })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe('github webhook — no secret configured fails closed (503)', () => {
  it('secret unset → 503, unsigned delivery rejected and logged', async () => {
    const r = await post()
    expect(r.status).toBe(503)
    expect(r.body).toEqual({ ok: false, error: 'webhook secret not configured' })
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('REJECTED delivery'))
  })

  it('secret unset → 503 even with a signature header', async () => {
    const r = await post(sign('anything'))
    expect(r.status).toBe(503)
    expect(r.body.error).toBe('webhook secret not configured')
  })

  it('empty-string secret → 503', async () => {
    process.env.GITHUB_WEBHOOK_SECRET = ''
    const r = await post()
    expect(r.status).toBe(503)
    expect(r.body).toEqual({ ok: false, error: 'webhook secret not configured' })
  })

  it('production ignores the unsigned opt-in → 503', async () => {
    process.env.NODE_ENV = 'production'
    process.env.GITHUB_WEBHOOK_ALLOW_UNSIGNED = '1'
    const r = await post()
    expect(r.status).toBe(503)
  })

  it('NODE_ENV=test alone (no opt-in) still → 503', async () => {
    process.env.NODE_ENV = 'test'
    const r = await post()
    expect(r.status).toBe(503)
  })

  it('dev/test opt-in (NODE_ENV=test + GITHUB_WEBHOOK_ALLOW_UNSIGNED=1) accepts unsigned', async () => {
    process.env.NODE_ENV = 'test'
    process.env.GITHUB_WEBHOOK_ALLOW_UNSIGNED = '1'
    const r = await post()
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
  })
})

describe('github webhook — secret configured', () => {
  beforeEach(() => { process.env.GITHUB_WEBHOOK_SECRET = PLACEHOLDER })

  it('no signature → 401', async () => {
    const r = await post()
    expect(r.status).toBe(401)
    expect(r.body).toEqual({ ok: false, error: 'invalid signature' })
  })

  it('wrong signature (same length) → 401', async () => {
    const r = await post(sign('some-other-placeholder'))
    expect(r.status).toBe(401)
    expect(r.body).toEqual({ ok: false, error: 'invalid signature' })
  })

  it('malformed signature (wrong length) → 401', async () => {
    const r = await post('sha256=deadbeef')
    expect(r.status).toBe(401)
  })

  it('valid signature → 200 {ok:true}', async () => {
    const r = await post(sign(PLACEHOLDER))
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true })
  })

  it('the unsigned opt-in never bypasses a configured secret', async () => {
    process.env.NODE_ENV = 'test'
    process.env.GITHUB_WEBHOOK_ALLOW_UNSIGNED = '1'
    const r = await post()
    expect(r.status).toBe(401)
  })
})

describe('unsignedWebhooksAllowed', () => {
  it('only dev/test with the explicit opt-in', () => {
    expect(unsignedWebhooksAllowed({ NODE_ENV: 'test', GITHUB_WEBHOOK_ALLOW_UNSIGNED: '1' })).toBe(true)
    expect(unsignedWebhooksAllowed({ NODE_ENV: 'development', GITHUB_WEBHOOK_ALLOW_UNSIGNED: '1' })).toBe(true)
    expect(unsignedWebhooksAllowed({ NODE_ENV: 'production', GITHUB_WEBHOOK_ALLOW_UNSIGNED: '1' })).toBe(false)
    expect(unsignedWebhooksAllowed({ GITHUB_WEBHOOK_ALLOW_UNSIGNED: '1' })).toBe(false)
    expect(unsignedWebhooksAllowed({ NODE_ENV: 'test' })).toBe(false)
    expect(unsignedWebhooksAllowed({ NODE_ENV: 'development', GITHUB_WEBHOOK_ALLOW_UNSIGNED: 'true' })).toBe(false)
  })
})
