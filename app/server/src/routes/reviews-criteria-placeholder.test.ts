/**
 * obj 901972 — a placeholder or near-empty rubric is never locked as the grading bar, and a
 * card gets exactly ONE re-lock. Real router + real migrated DB.
 *
 * The incident shape (#719986, #900613, #901466, #901519): a criterion `test1` reading
 * "simple test" was locked, and three of those four cards then PASSED against it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP_DB = path.join(os.tmpdir(), `cc-reviews-placeholder-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { initDb, getDb } = await import('../db/index.js')
const { internalReviewsRouter } = await import('./reviews.js')

let server: http.Server
let baseUrl: string

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const app = express()
  app.use(express.json())
  app.use('/api/internal/reviews', internalReviewsRouter)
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

beforeEach(() => {
  getDb().prepare('DELETE FROM activity_log').run()
  getDb().prepare('DELETE FROM objectives').run()
})

const TITLE = 'Leads page: add a CSV export button'
const DESCRIPTION = [
  'Change: add an Export CSV button to the leads page that downloads the filtered leads.',
  'Done: the downloaded CSV has one row per visible lead with name, email and status columns.',
].join('\n')

const PLACEHOLDER = [{ id: 'test1', criterion: 'simple test', type: 'functional', method: 'doc' }]
const REAL = [
  { id: 'export-button', criterion: 'The leads page shows an Export CSV button above the table', type: 'functional', method: 'browser' },
  { id: 'csv-rows', criterion: 'The downloaded CSV has one row per visible lead with name, email and status', type: 'data', method: 'api' },
]
const REAL_2 = [
  { id: 'csv-filtered', criterion: 'Exporting with a status filter only includes the filtered leads in the CSV', type: 'data', method: 'api' },
]

function insert(id: number, criteria: unknown = null) {
  getDb().prepare(
    `INSERT INTO objectives (id, title, description, status, workspace, project, acceptance_criteria, ai_review_iteration)
     VALUES (?, ?, ?, 'ai_review', 'operationkit', 'operationkit', ?, 1)`,
  ).run(id, TITLE, DESCRIPTION, criteria === null ? null : JSON.stringify(criteria))
}
const row = (id: number) =>
  getDb().prepare('SELECT acceptance_criteria, acceptance_criteria_relocks FROM objectives WHERE id = ?').get(id) as
    { acceptance_criteria: string | null; acceptance_criteria_relocks: number }
const post = (id: number, body: Record<string, unknown>) => fetch(`${baseUrl}/api/internal/reviews/${id}/criteria`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
const relockAudit = (id: number) =>
  getDb().prepare(
    `SELECT detail, metadata FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'rubric_relocked'`,
  ).all(id) as Array<{ detail: string; metadata: string }>

describe('POST /criteria — a placeholder or near-empty rubric is refused', () => {
  it('refuses the incident rubric {test1: "simple test"} with 400 + problems, and locks nothing', async () => {
    insert(1)
    const res = await post(1, { criteria: PLACEHOLDER })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string; problems: Array<{ id?: string; problem: string }> }
    expect(body.error).toMatch(/placeholder or near-empty rubric refused/)
    expect(body.problems[0].id).toBe('test1')
    expect(body.problems[0].problem).toMatch(/placeholder/)
    expect(row(1).acceptance_criteria).toBeNull()
  })

  it.each([
    ['TODO', 'todo'],
    ['too short', 'it works'],
    ['template marker', 'The [TBD] flow works for the leads page export'],
    ['echo of the id', 'csv export'],
  ])('refuses a %s criterion', async (_label, text) => {
    insert(2)
    const res = await post(2, { criteria: [REAL[0], { id: 'csv-export', criterion: text, type: 'functional', method: 'api' }] })
    expect(res.status).toBe(400)
    expect(row(2).acceptance_criteria).toBeNull()
  })

  it('refuses a rubric that shares no word with the card (not taken from the card)', async () => {
    insert(3)
    const res = await post(3, { criteria: [{ id: 'unrelated', criterion: 'The billing invoice totals include tax for Canadian provinces', type: 'data', method: 'api' }] })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { detail: string }).detail).toMatch(/no criterion uses any word from the card/)
  })

  it('locks a real rubric taken from the card (201), and the usual 409 holds after that', async () => {
    insert(4)
    const res = await post(4, { criteria: REAL })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ ok: true, relocked: false, relock_available: true })
    expect(JSON.parse(row(4).acceptance_criteria!)).toEqual(REAL)

    const again = await post(4, { criteria: REAL_2 })
    expect(again.status).toBe(409)
    expect(((await again.json()) as { criteria: unknown }).criteria).toEqual(REAL)
    expect(row(4).acceptance_criteria_relocks).toBe(0)
  })
})

describe('POST /criteria — exactly one re-lock', () => {
  it('a stored placeholder is not a lock: a real rubric replaces it, using the one re-lock (audited)', async () => {
    insert(10, PLACEHOLDER)
    const res = await post(10, { criteria: REAL })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ relocked: true, relock_available: false })
    expect(JSON.parse(row(10).acceptance_criteria!)).toEqual(REAL)
    expect(row(10).acceptance_criteria_relocks).toBe(1)

    const audit = relockAudit(10)
    expect(audit).toHaveLength(1)
    expect(audit[0].detail).toMatch(/placeholder/)
    expect(JSON.parse(audit[0].metadata)).toMatchObject({ by: 'reviewer', previous: PLACEHOLDER, next: REAL })
  })

  it('a placeholder still cannot replace a placeholder', async () => {
    insert(11, PLACEHOLDER)
    const res = await post(11, { criteria: [{ id: 'test2', criterion: 'another test', type: 'functional', method: 'doc' }] })
    expect(res.status).toBe(400)
    expect(JSON.parse(row(11).acceptance_criteria!)).toEqual(PLACEHOLDER)
    expect(row(11).acceptance_criteria_relocks).toBe(0)
  })

  it('a real rubric can be re-locked ONCE with relock:true + reason; a second re-lock is 409', async () => {
    insert(12, REAL)
    const first = await post(12, { criteria: REAL_2, relock: true, reason: 'The locked rubric missed the status filter the card asks for' })
    expect(first.status).toBe(201)
    expect(JSON.parse(row(12).acceptance_criteria!)).toEqual(REAL_2)
    expect(row(12).acceptance_criteria_relocks).toBe(1)
    expect(relockAudit(12)[0].detail).toMatch(/status filter/)

    const second = await post(12, { criteria: REAL, relock: true, reason: 'changed my mind' })
    expect(second.status).toBe(409)
    const body = await second.json() as { error: string; criteria: unknown; relock_available: boolean }
    expect(body.error).toMatch(/one re-lock is used/)
    expect(body.criteria).toEqual(REAL_2)
    expect(body.relock_available).toBe(false)
    expect(JSON.parse(row(12).acceptance_criteria!)).toEqual(REAL_2)
  })

  it('re-locking a real rubric without a reason is refused and does not use the re-lock', async () => {
    insert(13, REAL)
    expect((await post(13, { criteria: REAL_2, relock: true })).status).toBe(400)
    expect(row(13).acceptance_criteria_relocks).toBe(0)
    expect(JSON.parse(row(13).acceptance_criteria!)).toEqual(REAL)
  })

  it('a re-lock to a placeholder is refused and does not use the re-lock', async () => {
    insert(14, REAL)
    expect((await post(14, { criteria: PLACEHOLDER, relock: true, reason: 'simpler' })).status).toBe(400)
    expect(row(14).acceptance_criteria_relocks).toBe(0)
  })

  it('after the re-lock, a stored placeholder (legacy) cannot be replaced again: 409', async () => {
    insert(15, PLACEHOLDER)
    getDb().prepare('UPDATE objectives SET acceptance_criteria_relocks = 1 WHERE id = 15').run()
    const res = await post(15, { criteria: REAL })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { rubric_problems: unknown[] }).rubric_problems.length).toBeGreaterThan(0)
  })
})

describe('GET /criteria — never hands out a placeholder as the bar', () => {
  it('a stored placeholder is replaced by the rubric derived from the card (rubric_source=relocked)', async () => {
    insert(20, PLACEHOLDER)
    const body = await (await fetch(`${baseUrl}/api/internal/reviews/20/criteria`)).json() as
      { criteria: Array<{ id: string; criterion: string }>; rubric_source: string }
    expect(body.rubric_source).toBe('relocked')
    expect(body.criteria.map((c) => c.id)).not.toContain('test1')
    expect(body.criteria.some((c) => /CSV/.test(c.criterion))).toBe(true)
    expect(row(20).acceptance_criteria_relocks).toBe(1)
    expect(JSON.parse(relockAudit(20)[0].metadata)).toMatchObject({ by: 'server', previous: PLACEHOLDER })

    // The next iteration reads the SAME (now real) lock.
    const again = await (await fetch(`${baseUrl}/api/internal/reviews/20/criteria`)).json() as { criteria: unknown; rubric_source: string }
    expect(again.rubric_source).toBe('locked')
    expect(again.criteria).toEqual(body.criteria)
  })

  it('a stored placeholder with the re-lock already used answers criteria:null + reason (blocks, never passes)', async () => {
    insert(21, PLACEHOLDER)
    getDb().prepare('UPDATE objectives SET acceptance_criteria_relocks = 1 WHERE id = 21').run()
    const body = await (await fetch(`${baseUrl}/api/internal/reviews/21/criteria`)).json() as
      { criteria: unknown; rubric_source: string; reason: string }
    expect(body.criteria).toBeNull()
    expect(body.rubric_source).toBe('none')
    expect(body.reason).toMatch(/placeholder.*re-lock is already used/)
    expect(JSON.parse(row(21).acceptance_criteria!)).toEqual(PLACEHOLDER)
  })

  it('a real locked rubric is returned untouched (no re-lock used)', async () => {
    insert(22, REAL)
    const body = await (await fetch(`${baseUrl}/api/internal/reviews/22/criteria`)).json() as { criteria: unknown; rubric_source: string }
    expect(body.rubric_source).toBe('locked')
    expect(body.criteria).toEqual(REAL)
    expect(row(22).acceptance_criteria_relocks).toBe(0)
  })
})
