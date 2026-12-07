import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import http from 'http'
import express from 'express'
import { asyncHandler } from './async-handler.js'

// A real listed route (routes/n8n.ts) whose service rejects: before F10 the
// request hung; with asyncHandler it is a 500.
vi.mock('../services/n8n-watchdog.js', () => ({
  getN8nHealth: () => null,
  refreshN8nHealth: async () => { throw new Error('docker socket unavailable') },
  manualRestart: () => ({ ok: false }),
}))
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}))
const { default: n8nRouter } = await import('../routes/n8n.js')

// F10 (obj 902474): Express 4 does not catch a rejected async handler, so the
// socket hung. asyncHandler turns the rejection into a clean JSON 500.
let server: http.Server
let baseUrl: string
const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

beforeAll(async () => {
  const app = express()
  app.get('/rejects', asyncHandler(async () => {
    await Promise.resolve()
    throw new Error('secret detail that must not reach the client')
  }))
  app.get('/throws-sync', asyncHandler(() => {
    throw new Error('sync boom')
  }))
  app.get('/ok', asyncHandler(async (_req, res) => {
    await Promise.resolve()
    res.json({ ok: true })
  }))
  app.get('/rejects-after-send', asyncHandler(async (_req, res) => {
    res.status(200).write('partial')
    await Promise.resolve()
    throw new Error('late boom')
  }))
  app.use('/api/n8n', n8nRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  errorLog.mockRestore()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

async function get(p: string) {
  const res = await fetch(`${baseUrl}${p}`, { signal: AbortSignal.timeout(5000) })
  return { status: res.status, text: await res.text() }
}

describe('asyncHandler', () => {
  it('answers a rejected async handler with a JSON 500 instead of hanging', async () => {
    const r = await get('/rejects')
    expect(r.status).toBe(500)
    expect(JSON.parse(r.text)).toEqual({ error: 'Internal server error' })
    expect(r.text).not.toContain('secret detail')
    expect(errorLog).toHaveBeenCalled()
  })

  it('also catches a synchronous throw', async () => {
    const r = await get('/throws-sync')
    expect(r.status).toBe(500)
    expect(JSON.parse(r.text)).toEqual({ error: 'Internal server error' })
  })

  it('leaves a successful handler alone', async () => {
    const r = await get('/ok')
    expect(r.status).toBe(200)
    expect(JSON.parse(r.text)).toEqual({ ok: true })
  })

  it('a wrapped production route (POST /api/n8n/refresh) returns 500 when its service rejects', async () => {
    const res = await fetch(`${baseUrl}/api/n8n/refresh`, { method: 'POST', signal: AbortSignal.timeout(5000) })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Internal server error' })
  })

  it('a rejection after the response started closes the connection instead of hanging', async () => {
    // Express ends/destroys the response once next(err) runs with headers sent;
    // either way the client gets an answer well inside the timeout.
    const outcome = await fetch(`${baseUrl}/rejects-after-send`, { signal: AbortSignal.timeout(5000) })
      .then(r => r.text().then(() => 'ended', () => 'closed'), () => 'closed')
    expect(['ended', 'closed']).toContain(outcome)
  })
})
