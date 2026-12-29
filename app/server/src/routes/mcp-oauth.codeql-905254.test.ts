/**
 * js/missing-rate-limiting (obj 905254): every public MCP OAuth route — the
 * well-known metadata, the CORS preflights, register, token, revoke — sits
 * behind an express-rate-limit flood ceiling keyed by client IP.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

// SAFETY: temp DB bound before db/index is imported — never the live board.
const TMP_DB = path.join(os.tmpdir(), `cc-mcp-oauth-codeql-routes-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
delete process.env.CC_PUBLIC_URL
delete process.env.APP_BASE_URL
delete process.env.OK_DOMAIN
process.env.CC_MCP_OAUTH_ENABLED = '1'
process.env.CC_MCP_OAUTH_DEV_REQUEST_ORIGIN = '1'

// No DB is opened: the switch is pinned by env, and every request below is
// answered (metadata, preflight, or a 4xx for an empty body) before any query.
const { createMcpOAuthRouter, PUBLIC_LIMIT_PER_MIN } = await import('./mcp-oauth.js')

const servers: http.Server[] = []
async function serve(opts: Parameters<typeof createMcpOAuthRouter>[0]): Promise<string> {
  const app = express()
  app.set('trust proxy', 'loopback')
  app.use(createMcpOAuthRouter({ registerLimitPerMin: 10_000, tokenLimitPerMin: 10_000, maxPendingPerIp: 10_000, ...opts }))
  const server = await new Promise<http.Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  servers.push(server)
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  return `http://127.0.0.1:${addr.port}`
}

afterAll(async () => {
  for (const s of servers) await new Promise(r => s.close(r))
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
})

const json = { 'Content-Type': 'application/json' }
const ROUTES: Array<{ name: string; method: string; path: string; init?: RequestInit }> = [
  { name: 'OPTIONS metadata preflight', method: 'OPTIONS', path: '/.well-known/oauth-authorization-server' },
  { name: 'GET protected-resource metadata', method: 'GET', path: '/.well-known/oauth-protected-resource' },
  { name: 'GET protected-resource metadata for /api/mcp', method: 'GET', path: '/.well-known/oauth-protected-resource/api/mcp' },
  { name: 'GET authorization-server metadata', method: 'GET', path: '/.well-known/oauth-authorization-server' },
  { name: 'OPTIONS /oauth/* preflight', method: 'OPTIONS', path: '/oauth/token' },
  { name: 'POST /oauth/register', method: 'POST', path: '/oauth/register', init: { headers: json, body: '[]' } },
  { name: 'POST /oauth/token', method: 'POST', path: '/oauth/token', init: { headers: json, body: '{}' } },
  { name: 'POST /oauth/revoke', method: 'POST', path: '/oauth/revoke', init: { headers: json, body: '{}' } },
]

describe('MCP OAuth public routes are rate limited (codeql 905254)', () => {
  for (const route of ROUTES) {
    it(`${route.name}: a flood past the ceiling is refused with 429, calls under it are served`, async () => {
      const base = await serve({ publicLimitPerMin: 5 })
      const statuses: number[] = []
      for (let i = 0; i < 40; i++) {
        const r = await fetch(`${base}${route.path}`, { method: route.method, ...route.init })
        statuses.push(r.status)
        if (i === 39) {
          expect(r.headers.get('retry-after')).toBe('60')
          expect(await r.json()).toMatchObject({ code: 'rate_limited' })
        } else await r.arrayBuffer()
      }
      expect(statuses.slice(0, 5).every(s => s !== 429 && s < 500), JSON.stringify(statuses.slice(0, 5))).toBe(true)
      expect(statuses.slice(5).every(s => s === 429)).toBe(true)
    })
  }

  it('the default ceiling leaves a normal burst alone and sends the metadata unchanged', async () => {
    expect(PUBLIC_LIMIT_PER_MIN).toBeGreaterThanOrEqual(600)
    const base = await serve({})
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${base}/.well-known/oauth-authorization-server`)
      expect(r.status).toBe(200)
      expect(r.headers.get('ratelimit-limit')).toBeNull()
      expect(((await r.json()) as { issuer: string }).issuer).toBe(base)
    }
  })

  it('while MCP OAuth is off, a flood still sees only the plain 404', async () => {
    const base = await serve({ publicLimitPerMin: 2 })
    process.env.CC_MCP_OAUTH_ENABLED = '0'
    try {
      for (let i = 0; i < 10; i++) {
        const r = await fetch(`${base}/.well-known/oauth-authorization-server`)
        expect(r.status).toBe(404)
        expect(r.headers.get('retry-after')).toBeNull()
        expect(await r.json()).toEqual({ error: 'not_found' })
      }
    } finally {
      process.env.CC_MCP_OAUTH_ENABLED = '1'
    }
  })
})
