import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// F10 (obj 902474) — two card-route bugs from the 2026-12-06 audit:
//  - POST /:id/message flipped the card to `working` BEFORE writing the
//    follow-up to the transcript, so a disk error left it stuck in `working`
//    with no worker;
//  - POST /:id/stop on a `cancelled` card moved it back to `review`.
// Real SQLite + real router; only the process-level session calls are stubbed.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f10-routes-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-f10-routes'
process.env.TRANSCRIPT_DIR = TMP

const jsonlFail = vi.hoisted(() => ({ code: null as string | null }))
const sendFollowUp = vi.hoisted(() => vi.fn((sid: string) => sid))
const stopSession = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../services/session-manager.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/session-manager.js')>()
  return {
    ...real,
    // The turn has ended, so a message restarts the worker (not the queue path).
    getSessionState: () => 'review',
    sendFollowUp,
    stopSession,
    recordFollowUpInJsonl: (...args: Parameters<typeof real.recordFollowUpInJsonl>) => {
      if (jsonlFail.code) {
        const err = new Error(`${jsonlFail.code}: simulated disk error`) as NodeJS.ErrnoException
        err.code = jsonlFail.code
        throw err
      }
      return real.recordFollowUpInJsonl(...args)
    },
  }
})

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { getDb, initDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { enqueueFollowUp, listPendingFollowUps } = await import('../services/followup-queue.js')

let server: http.Server
let baseUrl: string
let cookie: string
let objId: number
let sessionId: string

async function post(pathname: string, body: unknown = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/objectives/${objId}${pathname}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}
const tick = () => new Promise(r => setTimeout(r, 20))
const row = () =>
  getDb().prepare('SELECT status, session_id FROM objectives WHERE id = ?').get(objId) as { status: string; session_id: string | null }

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'tester', 'x', 'admin')`).run()
  const r = db.prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('f10 card', 'general', 'ws', 1, 'review')`,
  ).run()
  objId = Number(r.lastInsertRowid)
  sessionId = `cc-${objId}-1794250000000`

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  cookie = `token=${jwt.sign({ id: 1, username: 'tester', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  sendFollowUp.mockClear()
  stopSession.mockClear()
  jsonlFail.code = null
  const db = getDb()
  db.prepare("UPDATE objectives SET status = 'review', session_id = ? WHERE id = ?").run(sessionId, objId)
  db.prepare('DELETE FROM followup_queue').run()
  fs.writeFileSync(path.join(TMP, `${sessionId}.jsonl`), JSON.stringify({ type: 'result', subtype: 'success' }) + '\n')
})

describe('POST /:id/message — transcript write failure (F10)', () => {
  it('a disk error answers 500 and leaves the card where it was (not stuck in working)', async () => {
    jsonlFail.code = 'EACCES'
    const r = await post('/message', { message: 'please continue' })
    expect(r.status).toBe(500)
    expect(r.json.error).toBe('Failed to record message')
    await tick()
    expect(row().status).toBe('review')
    expect(sendFollowUp).not.toHaveBeenCalled()
  })

  it('ENOSPC answers 507, the status is unchanged, and carried queued messages go back to the queue', async () => {
    enqueueFollowUp(getDb(), objId, sessionId, 'an earlier queued message')
    expect(listPendingFollowUps(getDb(), objId)).toHaveLength(1)
    jsonlFail.code = 'ENOSPC'
    const r = await post('/message', { message: 'retry later' })
    expect(r.status).toBe(507)
    await tick()
    expect(row().status).toBe('review')
    expect(sendFollowUp).not.toHaveBeenCalled()
    expect(listPendingFollowUps(getDb(), objId).map(q => q.message)).toEqual(['an earlier queued message'])
  })

  it('a successful write still flips the card to working and restarts the worker', async () => {
    const r = await post('/message', { message: 'go on' })
    expect(r.status).toBe(200)
    expect(r.json.status).toBe('working')
    expect(row().status).toBe('working')
    await tick()
    expect(sendFollowUp).toHaveBeenCalledTimes(1)
  })
})

describe('POST /:id/stop on a cancelled card (F10)', () => {
  it('returns 409 and does not move the card back to review', async () => {
    getDb().prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(objId)
    const r = await post('/stop')
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('objective_cancelled')
    expect(row().status).toBe('cancelled')
    expect(stopSession).not.toHaveBeenCalled()
  })

  it('still stops a working card', async () => {
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(objId)
    const r = await post('/stop')
    expect(r.status).toBe(200)
    expect(row().status).toBe('review')
  })
})
