/**
 * obj 901975 — a reconcile/re-review pass that did not re-check what an earlier
 * review FAILED cannot overwrite that fail (#719987). Runs the real
 * `pollAIReviewSessions` against a real database and a real reviewer transcript.
 *
 * obj 902852 — the held fail is no longer a dead end: one automatic FULL
 * re-review starts by itself (once), the held review row carries the unchecked
 * criteria forward as fails, and when the card does park it may be reviewed
 * again on the same commit. Nothing here passes a card without a review that
 * marks every failed criterion PASS. The reviewer spawn is mocked: it writes
 * the re-review's transcript from `retryText`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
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

const { spawnReviewer, retryText } = vi.hoisted(() => ({ spawnReviewer: vi.fn(), retryText: new Map<number, string>() }))
vi.mock('./session-manager.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, spawnReviewerSession: spawnReviewer }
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
  writeTranscript(sid, reviewerText)
  return id
}

function writeTranscript(sid: string, reviewerText: string): void {
  fs.writeFileSync(path.join(TMP, `${sid}.jsonl`), [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reviewerText }] } }),
    JSON.stringify({ type: 'result', subtype: 'success' }),
  ].join('\n') + '\n')
}

// By default the re-review cannot start (as in a test with no spawn stack):
// the card parks at once, which is the pre-902852 path with a next step on it.
beforeEach(() => {
  spawnReviewer.mockReset()
  spawnReviewer.mockRejectedValue(new Error('no seat free'))
})
/** Let the automatic re-review start; it answers with `text`. */
function reReviewAnswers(text: string): void {
  spawnReviewer.mockImplementation(async (o: { id: number; ai_review_iteration: number }) => {
    const sid = `cc-${o.id}-reviewer-r${o.ai_review_iteration}`
    writeTranscript(sid, retryText.get(o.id) ?? text)
    return sid
  })
}
const fullCard = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
const criteriaOf = (id: number, iteration: number) => JSON.parse((getDb().prepare(
  'SELECT criteria_results FROM objective_reviews WHERE objective_id = ? AND iteration = ?',
).get(id, iteration) as { criteria_results: string }).criteria_results) as Array<{ criterion_id: string; status: string; carried_over?: boolean }>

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

// ── obj 902852: the held fail has a way forward, and still is not a pass ─────
const PRIOR_FAIL = { verdict: 'fail', rows: [['crit-1', 'pass'], ['crit-2', 'fail']] as Array<[string, string]> }
const FAIL_AGAIN = '<verdict>fail</verdict>\n<findings>\n- [PASS] crit-1: results persist\n- [FAIL] crit-2: export still has no totals row\n</findings>'

describe('a held partial pass is not a dead end (obj 902852)', () => {
  it('one full new review starts by itself; the fail is kept on the review row while it runs', async () => {
    reReviewAnswers(FULL)
    const id = seed(PARTIAL, PRIOR_FAIL)
    await pollAIReviewSessions()

    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    const mid = fullCard(id)
    // A reviewer is on it: not parked, not passed, not done.
    expect(mid).toMatchObject({ status: 'ai_review', ai_review_verdict: null, ai_review_session_id: `cc-${id}-reviewer-r5`, ai_review_iteration: 5 })
    // The held review is on file as a FAIL that still names crit-2 as failed.
    const held = rowOf(id, 4)
    expect(held.verdict).toBe('fail')
    expect(held.markdown_body).toContain('Next step: one full new AI review has started by itself.')
    expect(criteriaOf(id, 4)).toEqual(expect.arrayContaining([
      expect.objectContaining({ criterion_id: 'crit-1', status: 'pass' }),
      expect.objectContaining({ criterion_id: 'crit-2', status: 'fail', carried_over: true }),
    ]))
    const line = getDb().prepare(
      "SELECT title FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'partial_pass_review_retry'",
    ).get(id) as { title: string }
    expect(line.title).toBe('AI review started again: the last pass did not re-check what had failed')

    // The full re-review marks both PASS: now, and only now, the card passes.
    await pollAIReviewSessions()
    expect(fullCard(id)).toMatchObject({ status: 'done', ai_review_verdict: 'pass' })
    expect(rowOf(id, 5).verdict).toBe('pass')
  })

  it('the re-review is partial too: fail kept, parked with the next step, never retried again', async () => {
    vi.mocked(insertAlert).mockClear()
    reReviewAnswers(PARTIAL)
    const id = seed(PARTIAL, PRIOR_FAIL)
    await pollAIReviewSessions() // starts the one re-review
    await pollAIReviewSessions() // judges it: partial again
    await pollAIReviewSessions() // nothing more happens
    expect(spawnReviewer).toHaveBeenCalledTimes(1)

    const card = fullCard(id)
    expect(card).toMatchObject({ status: 'review', ai_review_verdict: 'fail' })
    expect(String(card.ai_review_findings)).toContain('`crit-2`')
    expect(String(card.ai_review_findings)).toContain('Next step: ask for a new AI review of this card')
    expect(rowOf(id, 5).verdict).toBe('fail')
    expect(criteriaOf(id, 5)).toEqual(expect.arrayContaining([expect.objectContaining({ criterion_id: 'crit-2', status: 'fail' })]))
    expect(vi.mocked(insertAlert)).toHaveBeenCalledWith(expect.objectContaining({ dedup_key: `partial-pass-over-fail:${id}:cc-${id}-reviewer-r5` }))
  })

  it('the re-review finds it still failing: an ordinary fail is recorded, never a pass', async () => {
    reReviewAnswers(FAIL_AGAIN)
    const id = seed(PARTIAL, PRIOR_FAIL)
    await pollAIReviewSessions()
    await pollAIReviewSessions()
    const card = fullCard(id)
    // What a fail does next (worker bounce, or the cap-out route) is the
    // poller's ordinary fail handling, unchanged here.
    expect(card.ai_review_verdict).toBe('fail')
    expect(rowOf(id, 5).verdict).toBe('fail')
  })

  it('parked sticky fail, same commit: a new review may be asked for (was same_head), and a partial answer still cannot pass it', async () => {
    const { requestAiReview, recheckKindFor } = await import('./ai-review-backfill.js')
    const HEAD = 'a'.repeat(40)
    const id = seed(PARTIAL, PRIOR_FAIL)
    await pollAIReviewSessions() // the automatic re-review cannot start (default mock) → parked at once
    const parked = fullCard(id)
    expect(parked).toMatchObject({ status: 'review', ai_review_verdict: 'fail' })
    expect(String(parked.ai_review_findings)).toContain('Next step: ask for a new AI review of this card')
    // The card has a pull request whose head is the commit the review read (a
    // scheduled-task run is refused for other reasons, so this one is not one).
    getDb().prepare("UPDATE objectives SET routine_id = NULL, pr_number = 1301, pr_url = 'https://github.com/acme-co/widget-app/pull/1301', ai_review_head_sha = ? WHERE id = ?").run(HEAD, id)
    expect(recheckKindFor(getDb(), fullCard(id) as never)).toBe('partial_pass')

    const deps = {
      spawnReviewer: async (o: { id: number; ai_review_iteration: number }) => {
        const sid = `cc-${o.id}-asked-r${o.ai_review_iteration}`
        writeTranscript(sid, PARTIAL) // the asked-for review is partial as well
        return sid
      },
      prHead: async () => HEAD, prState: async () => 'OPEN', headExec: async () => '',
    }
    const r = await requestAiReview(getDb(), id, deps as never, { requestedBy: 'agent-key:test', maxIteration: 2 })
    expect(r).toMatchObject({ ok: true, recheck: { kind: 'partial_pass', verdict: 'fail' }, iteration: 5 })
    expect(fullCard(id)).toMatchObject({ status: 'ai_review', ai_review_verdict: null })

    // The poller judges the asked-for review. It was partial: the fail stands.
    // (It gets its own one automatic re-review first, which cannot start here.)
    await pollAIReviewSessions()
    const after = fullCard(id)
    expect(after).toMatchObject({ status: 'review', ai_review_verdict: 'fail' })
    expect(after.status).not.toBe('done')
    expect(rowOf(id, 5).verdict).toBe('fail')
    expect(criteriaOf(id, 5)).toEqual(expect.arrayContaining([expect.objectContaining({ criterion_id: 'crit-2', status: 'fail' })]))
  })

  it('a genuine fail on the same commit is still refused same_head: only the held partial pass is a recheck', async () => {
    const { requestAiReview } = await import('./ai-review-backfill.js')
    const HEAD = 'b'.repeat(40)
    const id = seed(PARTIAL, null, 1)
    getDb().prepare("UPDATE objectives SET routine_id = NULL, status = 'review', ai_review_verdict = 'fail', pr_number = 1302, pr_url = 'https://github.com/acme-co/widget-app/pull/1302', ai_review_head_sha = ? WHERE id = ?").run(HEAD, id)
    const r = await requestAiReview(getDb(), id, { spawnReviewer: async () => 'never', prHead: async () => HEAD, prState: async () => 'OPEN' })
    expect(r).toMatchObject({ ok: false, code: 'same_head' })
    expect(fullCard(id)).toMatchObject({ status: 'review', ai_review_verdict: 'fail' })
  })
})
