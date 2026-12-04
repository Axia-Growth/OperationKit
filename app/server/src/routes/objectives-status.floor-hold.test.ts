/**
 * Audit N12 (29 Nov 2026) — the deterministic floor FAILS CLOSED on the
 * self-claim path. A person (owner cookie) PATCHing a `working` card straight to
 * `done` on a floor-active project whose floor cannot run (malformed config) is
 * refused with 409, and the card is parked in `review` with verdict `blocked`
 * and the hold note. It is never marked done on an unknown floor.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-status-floor-hold-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-status-floor-hold'
process.env.TRANSCRIPT_DIR = TMP

vi.mock('../services/worktree-reaper.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, scheduleObjectiveWorktreeReap: () => {} }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const OWNER = 1
let server: http.Server
let baseUrl: string

const ownerCookie = () =>
  `token=${jwt.sign({ id: OWNER, username: 'operator', role: 'admin' }, process.env.JWT_SECRET!, { expiresIn: '1h' })}`

async function patchDone(id: number) {
  const res = await fetch(`${baseUrl}/api/objectives/${id}/status`, {
    method: 'PATCH',
    headers: { Cookie: ownerCookie(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'done' }),
  })
  const text = await res.text()
  let json: Loose = null
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json }
}

function workingCard(project: string): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, project, type)
     VALUES ('floor hold fixture', 'cto', 'growth', ?, 'working', ?, 'task')`,
  ).run(OWNER, project).lastInsertRowid)
}

const row = (id: number) =>
  getDb().prepare('SELECT status, ai_review_verdict, ai_review_findings FROM objectives WHERE id = ?').get(id) as Loose

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('growth', 'Growth')`).run()
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (1, 'growth', 'admin')`).run()
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('ci_green_gate_enabled', '0')`).run()
  // A per-project opt-in row that is present (so the floor is ACTIVE) but malformed.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('floor_config:broken-floor', '{not valid json')`).run()

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('self-claimed working→done with a floor that cannot run', () => {
  it('is refused (409) and the card is held in review with verdict blocked — never done', async () => {
    const id = workingCard('broken-floor')
    const r = await patchDone(id)
    expect(r.status).toBe(409)
    expect(r.json.error).toMatch(/Deterministic floor could not run/)
    expect(r.json.floor).toMatchObject({ held: true, reason: 'cfg-error' })
    const after = row(id)
    expect(after.status).toBe('review')
    expect(after.ai_review_verdict).toBe('blocked')
    expect(after.ai_review_findings).toMatch(/could not run — held for a person/)
    const held = getDb().prepare(
      "SELECT COUNT(*) AS n FROM activity_log WHERE objective_id = ? AND title = 'floor_held'",
    ).get(id) as { n: number }
    expect(held.n).toBe(1)
  })

  it('a project with no floor opt-in still completes as before', async () => {
    const id = workingCard('no-floor-here')
    const r = await patchDone(id)
    expect(r.status).toBe(200)
    expect(row(id).status).toBe('done')
  })
})
