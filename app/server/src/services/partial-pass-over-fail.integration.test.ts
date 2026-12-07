/**
 * obj 901975 — a reconcile/re-review pass that did not re-check what an earlier
 * review FAILED cannot overwrite that fail (#719987). Runs the real
 * `pollAIReviewSessions` against a real database and a real reviewer transcript.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-partial-pass-over-fail-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-partial-pass'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
// The reviewer session is over; nothing here should reach tmux or the network.
vi.mock('./session-control.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, getSessionState: () => 'dead', killTmuxByName: () => false }
})

const { getDb, initDb } = await import('../db/index.js')
const { pollAIReviewSessions } = await import('./poller-ai-review.js')
const { insertAlert } = await import('./notifier.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

const RUBRIC = [
  { id: 'crit-1', criterion: 'Backend persists results', type: 'functional', method: 'api' },
  { id: 'crit-2', criterion: 'Export includes the totals row', type: 'functional', method: 'api' },
]

let nextId = 9401900
/** A routine task (skips human review, so a pass would close it) now in its
 *  `iteration`th review, with an earlier review row already on file. */
function seed(reviewerText: string, prior: { verdict: string; rows: Array<[string, string]> } | null, iteration = 4): number {
  const id = nextId++
  const sid = `cc-${id}-reviewer`
  getDb().prepare(
    `INSERT INTO objectives (id, title, type, status, effort, project, workspace, ai_review_session_id, ai_review_iteration, routine_id, acceptance_criteria)
     VALUES (?, ?, 'task', 'ai_review', 'normal', 'operationkit', 'operationkit', ?, ?, 4242, ?)`,
  ).run(id, `obj ${id}`, sid, iteration, JSON.stringify(RUBRIC))
  if (prior) {
    getDb().prepare(
      `INSERT INTO objective_reviews (objective_id, iteration, reviewer_session_id, mode, verdict, criteria_results)
       VALUES (?, ?, 'earlier', 'api', ?, ?)`,
    ).run(id, iteration - 1, prior.verdict, JSON.stringify(prior.rows.map(([criterion_id, status]) => ({ criterion_id, status }))))
  }
  fs.writeFileSync(path.join(TMP, `${sid}.jsonl`), [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reviewerText }] } }),
    JSON.stringify({ type: 'result', subtype: 'success' }),
  ].join('\n') + '\n')
  return id
}

const cardOf = (id: number) => getDb().prepare('SELECT status, ai_review_verdict, ai_review_findings FROM objectives WHERE id = ?').get(id) as {
  status: string; ai_review_verdict: string | null; ai_review_findings: string | null
}
const rowOf = (id: number, iteration: number) => getDb().prepare(
  'SELECT verdict, markdown_body FROM objective_reviews WHERE objective_id = ? AND iteration = ?',
).get(id, iteration) as { verdict: string; markdown_body: string }

const PARTIAL = '<verdict>pass</verdict>\n<findings>\n- [PASS] crit-1: re-checked the backend, results persist\n</findings>'
const FULL = '<verdict>pass</verdict>\n<findings>\n- [PASS] crit-1: results persist\n- [PASS] crit-2: export ends with the totals row\n</findings>'

describe('a pass after a fail (obj 901975)', () => {
  it('a partial pass keeps the fail, parks the card in review and raises an alert', async () => {
    vi.mocked(insertAlert).mockClear()
    const id = seed(PARTIAL, { verdict: 'fail', rows: [['crit-1', 'pass'], ['crit-2', 'fail']] })
    await pollAIReviewSessions()

    const card = cardOf(id)
    expect(card.status).toBe('review')
    expect(card.ai_review_verdict).toBe('fail')
    expect(card.ai_review_findings).toContain('partial pass')
    expect(card.ai_review_findings).toContain('`crit-2`')
    expect(card.ai_review_findings).toContain('re-checked the backend') // reviewer evidence kept
    const row = rowOf(id, 4)
    expect(row.verdict).toBe('fail')
    expect(row.markdown_body).toContain('partial pass')
    expect(vi.mocked(insertAlert)).toHaveBeenCalledWith(expect.objectContaining({
      severity: 'high', dedup_key: `partial-pass-over-fail:${id}:cc-${id}-reviewer`,
    }))
    const line = getDb().prepare(
      "SELECT event_type FROM activity_log WHERE objective_id = ? AND metadata LIKE '%partial_pass_over_fail%'",
    ).get(id) as { event_type: string } | undefined
    expect(line?.event_type).toBe('decision')
  })

  it('a full re-review that passes the failed criterion closes the card as before', async () => {
    const id = seed(FULL, { verdict: 'fail', rows: [['crit-1', 'pass'], ['crit-2', 'fail']] })
    await pollAIReviewSessions()
    expect(cardOf(id)).toMatchObject({ status: 'done', ai_review_verdict: 'pass' })
    expect(rowOf(id, 4).verdict).toBe('pass')
  })

  it('the same partial pass after an earlier PASS is untouched (only a fail is sticky)', async () => {
    const id = seed(PARTIAL, { verdict: 'pass', rows: [['crit-1', 'pass'], ['crit-2', 'pass']] })
    await pollAIReviewSessions()
    expect(cardOf(id)).toMatchObject({ status: 'done', ai_review_verdict: 'pass' })
  })

  it('a first review (no earlier row) is untouched', async () => {
    const id = seed(PARTIAL, null, 1)
    await pollAIReviewSessions()
    expect(cardOf(id)).toMatchObject({ status: 'done', ai_review_verdict: 'pass' })
  })
})
