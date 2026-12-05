/**
 * obj 902256 — a fresh AI review when the PR head moved since the stored verdict.
 *
 *  - service: `requestAiReview` re-reviews a card whose stored verdict read an
 *    older commit (`ai_review_head_sha`), and still refuses the same head;
 *  - route: `POST /api/objectives/:id/request-review` (the agent surface, scope
 *    board:start), agent keys held to the review cap;
 *  - Shared connector: the MCP tool `request_ai_review` calls exactly that route.
 *
 * Real migrated DB; only the reviewer spawn and the GitHub reads are injected.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP_DB = path.join(os.tmpdir(), `cc-request-review-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { initDb, getDb } = await import('../db/index.js')
const { requestAiReview, reviewRequestRefusal } = await import('../services/ai-review-backfill.js')
const { registerObjectiveRequestReviewRoutes } = await import('./objectives-request-review.js')
const { requiredScope } = await import('../middleware/agent-key-guard.js')
const { MCP_TOOLS } = await import('./agent-mcp.js')
const { AI_REVIEW_ITERATION_CAP } = await import('../services/poller-decisions.js')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const OLD = '8c25cdaa1111111111111111111111111111aaaa'
const NEW = '69ec8bcd2222222222222222222222222222bbbb'

const spawnReviewer = vi.fn(async (o: Loose) => `reviewer-${o.id}-${o.ai_review_iteration}`)
const stopSession = vi.fn(async () => {})
const prState = vi.fn(async () => 'OPEN')
let head: string | null = NEW
const prHead = vi.fn(async () => head)
const deps = () => ({ spawnReviewer, stopSession, prState, prHead })

let server: http.Server
let baseUrl: string
/** Who the fake auth layer says is calling: a person, or a bot on a named agent key. */
let caller: 'admin' | 'key' = 'admin'

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const app = express()
  app.use(express.json())
  const router = express.Router()
  router.use((req: Loose, _res, next) => {
    req.user = { id: 1, username: 'admin', role: 'admin' }
    if (caller === 'key') { req.agentKey = { label: 'Operation Kit' }; req.authVia = 'agent_api_key' }
    next()
  })
  registerObjectiveRequestReviewRoutes(router, deps)
  app.use('/api/objectives', router)
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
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
  getDb().prepare('DELETE FROM objectives').run()
  spawnReviewer.mockClear()
  stopSession.mockClear()
  prHead.mockClear()
  head = NEW
  caller = 'admin'
})

/** A card like #902235: in review, PR open, a `blocked` verdict stored against OLD. */
function card(over: Record<string, unknown> = {}): number {
  const f = {
    title: 'stale verdict', workspace: 'operationkit', status: 'review', type: 'task', origin: 'agent_chat',
    create_pr: 1, pr_number: 984, pr_url: 'https://github.com/your-org/operationkit/pull/984',
    ai_review_verdict: 'blocked', ai_review_head_sha: OLD, ai_review_findings: 'old findings',
    ai_review_iteration: 1, session_id: 'worker-sess', ...over,
  } as Record<string, unknown>
  const cols = Object.keys(f)
  const r = getDb()
    .prepare(`INSERT INTO objectives (${cols.join(', ')}, description, category) VALUES (${cols.map(() => '?').join(', ')}, '', 'general')`)
    .run(...cols.map((c) => f[c] as never))
  return Number(r.lastInsertRowid)
}
const row = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Loose

describe('requestAiReview — stale verdict (PR head moved)', () => {
  it('re-reviews a card whose stored verdict read an older commit, and never re-runs the worker', async () => {
    const id = card()
    const r = await requestAiReview(getDb(), id, deps(), { requestedBy: 'test' })
    expect(r).toMatchObject({
      ok: true, iteration: 2,
      stale_verdict: { verdict: 'blocked', reviewed_head_sha: OLD, pr_head_sha: NEW },
    })
    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    expect(row(id)).toMatchObject({
      status: 'ai_review', ai_review_session_id: `reviewer-${id}-2`, ai_review_iteration: 2,
      ai_review_verdict: null, ai_review_findings: null, ai_review_head_sha: null, session_id: 'worker-sess',
    })
    const log = getDb().prepare(`SELECT title, detail, metadata FROM activity_log WHERE objective_id = ?`).all(id) as Loose[]
    const hit = log.find((l) => l.title === 'ai_review_requested')
    expect(hit.detail).toContain(OLD.slice(0, 12))
    expect(hit.detail).toContain(NEW.slice(0, 12))
    expect(JSON.parse(hit.metadata).stale_verdict).toMatchObject({ verdict: 'blocked', pr_head_sha: NEW })
  })

  it('refuses a re-request of the same head (full or abbreviated SHA) and starts nothing', async () => {
    for (const h of [OLD, OLD.slice(0, 8)]) {
      getDb().prepare('DELETE FROM objectives').run()
      head = h
      const id = card()
      const r = await requestAiReview(getDb(), id, deps())
      expect(r).toMatchObject({ ok: false, code: 'same_head' })
      expect(row(id)).toMatchObject({ status: 'review', ai_review_verdict: 'blocked', ai_review_head_sha: OLD })
    }
    expect(spawnReviewer).not.toHaveBeenCalled()
  })

  it('a verdict with no recorded commit stays has_verdict (nothing to compare)', async () => {
    const id = card({ ai_review_head_sha: null })
    const r = await requestAiReview(getDb(), id, deps())
    expect(r).toMatchObject({ ok: false, code: 'has_verdict' })
    expect(spawnReviewer).not.toHaveBeenCalled()
  })

  it('an unreadable PR head is refused head_unreadable, never treated as moved', async () => {
    head = null
    const id = card()
    const r = await requestAiReview(getDb(), id, deps())
    expect(r).toMatchObject({ ok: false, code: 'head_unreadable' })
    expect(spawnReviewer).not.toHaveBeenCalled()
    // No prHead dep at all (an older caller) behaves the same.
    const r2 = await requestAiReview(getDb(), id, { spawnReviewer })
    expect(r2).toMatchObject({ ok: false, code: 'head_unreadable' })
  })

  it('the other eligibility rules still apply before the head is read', async () => {
    const id = card({ status: 'working' })
    expect(await requestAiReview(getDb(), id, deps())).toMatchObject({ ok: false, code: 'not_in_review' })
    expect(prHead).not.toHaveBeenCalled()
    // The pure rule (and so the stranded-review drain) is unchanged.
    expect(reviewRequestRefusal(row(card()))).toBe('has_verdict')
  })

  it('a verdict rewritten while the reviewer spawned wins; the stray reviewer is stopped', async () => {
    const id = card()
    spawnReviewer.mockImplementationOnce(async (o: Loose) => {
      getDb().prepare(`UPDATE objectives SET ai_review_verdict = 'pass', ai_review_head_sha = ? WHERE id = ?`).run(NEW, o.id)
      return 'stray'
    })
    const r = await requestAiReview(getDb(), id, deps())
    expect(r).toMatchObject({ ok: false, code: 'raced' })
    expect(stopSession).toHaveBeenCalledWith('stray')
    expect(row(id)).toMatchObject({ status: 'review', ai_review_verdict: 'pass' })
  })

  it('dry_run reports the stale verdict and writes nothing', async () => {
    const id = card()
    const r = await requestAiReview(getDb(), id, deps(), { dryRun: true })
    expect(r).toMatchObject({ ok: true, dry_run: true, stale_verdict: { pr_head_sha: NEW } })
    expect(spawnReviewer).not.toHaveBeenCalled()
    expect(row(id)).toMatchObject({ status: 'review', ai_review_verdict: 'blocked' })
  })
})

async function post(id: number, body: unknown = {}) {
  const res = await fetch(`${baseUrl}/api/objectives/${id}/request-review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as Loose }
}

describe('POST /api/objectives/:id/request-review', () => {
  it('is on the agent surface with scope board:start (it spawns a reviewer)', () => {
    expect(requiredScope('POST', '/api/objectives/902235/request-review', {})).toEqual({ kind: 'scope', scope: 'board:start' })
    expect(requiredScope('POST', '/api/objectives/902235/Request-Review/', {})).toEqual({ kind: 'scope', scope: 'board:start' })
  })

  it('starts a fresh review on a moved head and says which verdict it replaced', async () => {
    caller = 'key'
    const id = card()
    const r = await post(id)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      ok: true, id, status: 'ai_review', review_round: 2, review_cap: AI_REVIEW_ITERATION_CAP,
      replaced_stale_verdict: { verdict: 'blocked', reviewed_head_sha: OLD, pr_head_sha: NEW },
    })
    expect(row(id).status).toBe('ai_review')
    const meta = getDb().prepare(`SELECT metadata FROM activity_log WHERE objective_id = ? AND title = 'ai_review_requested'`).get(id) as Loose
    expect(JSON.parse(meta.metadata).requested_by).toBe('agent-key:Operation Kit')
  })

  it('refuses the same head with 409 same_head and a plain reason', async () => {
    head = OLD
    const id = card()
    const r = await post(id)
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ ok: false, code: 'same_head' })
    expect(r.json.error).toContain(`card #${id}`)
    expect(spawnReviewer).not.toHaveBeenCalled()
  })

  it('holds an agent key to the review cap; a person is not', async () => {
    caller = 'key'
    const id = card({ ai_review_iteration: AI_REVIEW_ITERATION_CAP })
    const r = await post(id)
    expect(r.status).toBe(409)
    expect(r.json.code).toBe('iteration_cap')
    caller = 'admin'
    const r2 = await post(id)
    expect(r2.status).toBe(200)
    expect(r2.json).not.toHaveProperty('review_cap')
  })

  it('dry_run writes nothing; an unknown card is 404', async () => {
    const id = card()
    const r = await post(id, { dry_run: true })
    expect(r.json).toMatchObject({ ok: true, dry_run: true, status: 'review' })
    expect(row(id).status).toBe('review')
    expect((await post(999999)).status).toBe(404)
  })
})

describe('Shared connector MCP tool request_ai_review', () => {
  const tool = MCP_TOOLS.find((t) => t.name === 'request_ai_review')!

  it('is a write tool needing board:start', () => {
    expect(tool).toBeDefined()
    expect(tool).toMatchObject({ access: 'write', scope: 'board:start' })
    expect((tool.inputSchema as Loose).required).toEqual(['id'])
  })

  it('calls exactly POST /api/objectives/:id/request-review and passes the result back', async () => {
    const calls: Loose[] = []
    const rest = vi.fn(async (method: string, p: string, body?: unknown) => {
      calls.push({ method, p, body })
      return { ok: true, id: 902235, status: 'ai_review', review_round: 2, replaced_stale_verdict: { verdict: 'blocked', reviewed_head_sha: OLD, pr_head_sha: NEW } }
    })
    const r = (await tool.run({ id: 902235 }, rest as Loose)) as Loose
    expect(calls).toEqual([{ method: 'POST', p: '/api/objectives/902235/request-review', body: {} }])
    expect(r.confirmation).toContain('card #902235')
    expect(r.confirmation).toContain(NEW.slice(0, 12))
    expect(r.url).toContain('902235')

    await tool.run({ id: 902235, dry_run: true }, rest as Loose)
    expect(calls[1]).toEqual({ method: 'POST', p: '/api/objectives/902235/request-review', body: { dry_run: true } })
  })

  it('end to end: the tool over the real route re-reviews a moved head and refuses the same head', async () => {
    const rest = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
      const json = await res.json()
      if (!res.ok) throw Object.assign(new Error((json as Loose).error), { status: res.status, body: json })
      return json
    }
    const id = card()
    const r = (await tool.run({ id }, rest as Loose)) as Loose
    expect(r).toMatchObject({ ok: true, status: 'ai_review' })

    head = OLD
    const id2 = card()
    await expect(tool.run({ id: id2 }, rest as Loose)).rejects.toMatchObject({ status: 409, body: { code: 'same_head' } })
  })
})
