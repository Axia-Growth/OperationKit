/**
 * js/cors-permissive-configuration (obj 905254): the credentialed CORS policy
 * in index.ts echoes an origin only when it is an http(s) origin on the
 * allowlist. Legitimate origins get exactly the headers they got before.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'http'
import express from 'express'
import cors from 'cors'
import { corsOriginAllowlist, httpOriginsOnly } from './cors-allowlist.js'

// A misconfigured CORS_ORIGINS: two real origins plus entries that must never be honoured.
const CONFIGURED = ['https://board.example.com', 'http://localhost:5173', 'null', '*']

let fixed: http.Server
let legacy: http.Server
let fixedBase = ''
let legacyBase = ''

function listen(app: express.Express): Promise<http.Server> {
  return new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
}
function baseOf(s: http.Server): string {
  const a = s.address()
  if (!a || typeof a === 'string') throw new Error('no address')
  return `http://127.0.0.1:${a.port}`
}

beforeAll(async () => {
  const a = express()
  a.use(cors({ origin: corsOriginAllowlist(CONFIGURED), credentials: true }))
  a.get('/x', (_req, res) => { res.json({ ok: true }) })
  fixed = await listen(a)
  fixedBase = baseOf(fixed)
  // What index.ts did before: the configured list handed to cors() as-is.
  const b = express()
  b.use(cors({ origin: CONFIGURED, credentials: true }))
  b.get('/x', (_req, res) => { res.json({ ok: true }) })
  legacy = await listen(b)
  legacyBase = baseOf(legacy)
})

afterAll(async () => {
  await new Promise(r => fixed.close(r))
  await new Promise(r => legacy.close(r))
})

const CORS_HEADERS = ['access-control-allow-origin', 'access-control-allow-credentials', 'vary', 'access-control-allow-methods', 'access-control-allow-headers']
async function probe(base: string, origin: string | undefined, method = 'GET') {
  const headers: Record<string, string> = {}
  if (origin !== undefined) headers.Origin = origin
  if (method === 'OPTIONS') { headers['Access-Control-Request-Method'] = 'POST'; headers['Access-Control-Request-Headers'] = 'content-type' }
  const r = await fetch(`${base}/x`, { method, headers })
  return { status: r.status, headers: Object.fromEntries(CORS_HEADERS.map(h => [h, r.headers.get(h)])) }
}

describe('credentialed CORS allowlist (codeql 905254)', () => {
  it('never reflects a hostile Origin, including null and * entries that slipped into the configured list', async () => {
    for (const hostile of ['null', '*', 'https://evil.example', 'https://board.example.com.evil.example', 'https://board.example.com:444', 'http://board.example.com', 'HTTPS://BOARD.EXAMPLE.COM']) {
      for (const method of ['GET', 'OPTIONS']) {
        const r = await probe(fixedBase, hostile, method)
        expect(r.headers['access-control-allow-origin'], `${method} ${hostile}`).toBeNull()
      }
    }
    // The old wiring did reflect `Origin: null` with credentials for this list.
    expect((await probe(legacyBase, 'null')).headers['access-control-allow-origin']).toBe('null')
    expect(httpOriginsOnly(CONFIGURED)).toEqual(['https://board.example.com', 'http://localhost:5173'])
  })

  it('answers allowlisted, unlisted and origin-less requests exactly as the array form did', async () => {
    for (const origin of ['https://board.example.com', 'http://localhost:5173', 'https://evil.example', undefined]) {
      for (const method of ['GET', 'OPTIONS']) {
        expect(await probe(fixedBase, origin, method), `${method} ${origin}`).toEqual(await probe(legacyBase, origin, method))
      }
    }
    const ok = await probe(fixedBase, 'https://board.example.com')
    expect(ok.headers['access-control-allow-origin']).toBe('https://board.example.com')
    expect(ok.headers['access-control-allow-credentials']).toBe('true')
    expect(ok.headers.vary).toBe('Origin')
  })
})
