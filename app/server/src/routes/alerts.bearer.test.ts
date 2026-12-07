// POST /api/alerts service-token parse (obj 902541): the case-SENSITIVE
// `/^Bearer\s+(.+)$/` match is now parseBearerToken({ caseSensitive: true })
// (CodeQL js/polynomial-redos). Same accept/refuse set, linear time.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import alertsRouter from './alerts.js'
import { parseBearerToken } from '../middleware/objectives-token.js'

const TOKEN = 'alerts-test-token-123'
let server: Server
let base: string
const prev = process.env.ALERTS_API_TOKEN

beforeAll(async () => {
  process.env.ALERTS_API_TOKEN = TOKEN
  const app = express()
  app.use(express.json())
  app.use('/api/alerts', alertsRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/alerts`
})
afterAll(async () => {
  if (prev === undefined) delete process.env.ALERTS_API_TOKEN
  else process.env.ALERTS_API_TOKEN = prev
  await new Promise<void>(r => server.close(() => r()))
})

const post = (authorization: string) =>
  fetch(base, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}' })

describe('POST /api/alerts bearer token', () => {
  it('accepts `Bearer <token>` (past auth: the empty body is the 400)', async () => {
    expect((await post(`Bearer ${TOKEN}`)).status).toBe(400)
    expect((await post(`Bearer \t ${TOKEN}`)).status).toBe(400)
  })

  it('stays case-sensitive on the scheme and refuses wrong tokens', async () => {
    expect((await post(`bearer ${TOKEN}`)).status).toBe(401)
    expect((await post(`BEARER ${TOKEN}`)).status).toBe(401)
    expect((await post(`Bearer ${TOKEN}x`)).status).toBe(401)
    expect((await post(`Bearer${TOKEN}`)).status).toBe(401)
    expect((await post('Bearer' + ' '.repeat(5_000) + 'x')).status).toBe(401)
  })

  it('parses the hostile shape in linear time (no line break reaches here over HTTP)', () => {
    const t0 = performance.now()
    expect(parseBearerToken('Bearer' + ' '.repeat(100_000) + 'x\ny', { caseSensitive: true })).toBeNull()
    expect(performance.now() - t0).toBeLessThan(200)
  })
})
