/**
 * obj 902469 (audit F5) — GET /api/objectives/:id/intel over the REAL reviews
 * router: the owner-level check (checkObjectiveAccess) now guards it. Before,
 * it only checked workspace membership, so any member could read another
 * member's session intel; the stricter handler in index.ts was shadowed by
 * this router and never ran.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-reviews-intel-access'
const TMP_DB = path.join(os.tmpdir(), `cc-reviews-intel-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { initDb, getDb } = await import('../db/index.js')
const { reviewsRouter } = await import('./reviews.js')

const ADMIN = 1
const OWNER = 2
const ASSIGNEE = 3
const OTHER = 4
const OUTSIDER = 5
const WS = 'opsws'

let server: http.Server
let baseUrl = ''

const tokenFor = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
const intel = (id: number | string, as: [number, string]) =>
  fetch(`${baseUrl}/api/objectives/${id}/intel`, { headers: { Cookie: `token=${tokenFor(as[0], as[1])}` } })

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  const user = db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`)
  user.run(ADMIN, 'user1', 'admin')
  user.run(OWNER, 'user2', 'member')
  user.run(ASSIGNEE, 'user3', 'member')
  user.run(OTHER, 'user4', 'member')
  user.run(OUTSIDER, 'user5', 'member')
  const member = db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`)
  for (const id of [OWNER, ASSIGNEE, OTHER]) member.run(id, WS)
  member.run(OUTSIDER, 'elsewhere')
  db.prepare(`INSERT INTO objectives (id, title, status, workspace, created_by) VALUES (700, 'Owned card', 'working', ?, ?)`).run(WS, OWNER)
  db.prepare(`INSERT INTO objective_assignees (objective_id, user_id) VALUES (700, ?)`).run(ASSIGNEE)

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', reviewsRouter)
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
      resolve()
    })
  })
})

afterAll(() => {
  try { server?.close() } catch { /* ignore */ }
  try { getDb().close() } catch { /* ignore */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
})

describe('GET /api/objectives/:id/intel — owner-level access', () => {
  it('admin, the creator and a listed assignee read it', async () => {
    for (const as of [[ADMIN, 'admin'], [OWNER, 'member'], [ASSIGNEE, 'member']] as Array<[number, string]>) {
      const res = await intel(700, as)
      expect(res.status, `user ${as[0]}`).toBe(200)
      expect(Array.isArray(await res.json())).toBe(true)
    }
  })

  it('a member of the same workspace who does not own the card is refused (was 200)', async () => {
    const res = await intel(700, [OTHER, 'member'])
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('No access to this objective')
  })

  it('a member of another workspace is refused', async () => {
    expect((await intel(700, [OUTSIDER, 'member'])).status).toBe(403)
  })

  it('a missing card is 404 for everyone, a non-numeric id is 400', async () => {
    expect((await intel(999999, [ADMIN, 'admin'])).status).toBe(404)
    expect((await intel(999999, [OTHER, 'member'])).status).toBe(404)
    expect((await intel('abc', [ADMIN, 'admin'])).status).toBe(400)
  })
})
