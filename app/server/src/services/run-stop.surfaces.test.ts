/**
 * obj 904958 — a runner stop (time limit, cost limit) is stored and shown with
 * its own plain reason, never as an AI review verdict.
 *
 * One real database (initDb), no GitHub:
 *  - the runner write (`applyTruthfulOutcome`) records `blocked_reason` +
 *    `stop_detail` and no verdict / findings; a real earlier `fail` stays;
 *  - an OLD row (verdict `blocked` + the runner's ceiling text in the findings)
 *    reads as the same stop and is not rewritten;
 *  - a real reviewer `blocked` (reviewer-unverifiable, or one that only QUOTES
 *    the ceiling text) and a real `fail` are unchanged;
 *  - every server surface shows the plain reason: card read (`mapObjective`),
 *    `list_objectives` / `get_objective` rows, `card_read`'s fields, the
 *    verification strip, loop close, the needs_agent wake line;
 *  - a limit stop is bots handling and never in Needs you; a decision, a secret
 *    or another runner stop on the card keeps today's behaviour;
 *  - the merge gates (`precheckGrantMerge` = `merge_approved_pr`, standing and
 *    quiet merges; `precheckLoopCard` = the delivery loop) still refuse it.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-run-stop-surfaces-${process.pid}-${Date.now()}.db`)
vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { initDb, getDb } = await import('../db/index.js')
const { applyTruthfulOutcome, stopReasonFor } = await import('./session-outcome.js')
const { mapObjective } = await import('./objectives-helpers.js')
const { CARD_SELECT, cardSignals } = await import('./agent-chat/bot-work.js')
const { toBoardCard } = await import('./agent-chat/board-read-tools.js')
const { precheckGrantMerge } = await import('./grant-merge.js')
const { precheckLoopCard } = await import('./delivery-loop/merge.js')
const { classifyNeed, statusSummary } = await import('./agent-webhooks.js')
const { buildCardVerification } = await import('./card-verification.js')
const { loopCloseCards } = await import('./loops/close-cards.js')
const { reviewText } = await import('../../../shared/card-verification.js')
const { reviewStateLabel, reviewVerdictShown, runStopOf } = await import('../../../shared/run-stop.js')
const { reviewHandledByBots, reviewStageOf } = await import('../../../shared/bot-work.js')
const { cardOwner } = await import('../../../shared/ownership.js')
import type { CardRow } from './agent-chat/bot-work.js'
import type { RunStopInput } from '../../../shared/run-stop.js'
import type { BoardRow } from './agent-chat/board-read-tools.js'
import type { BotsHandlingInput } from '../../../shared/bot-work.js'
type StageIn = BotsHandlingInput

const REPO = 'your-org/operationkit'
const TIME_TEXT = 'Wall-clock ceiling reached: 1806s used against a 1800s ceiling. The card was stopped. Raise the limit or split the work.'
const COST_TEXT = 'Cost ceiling reached: $5.20 spent against a $5.00 ceiling. The card was stopped.'
const TIME_SHOWN = 'Stopped at the 30-minute limit (1806s of 1800s). Not reviewed.'
const COST_SHOWN = 'Stopped at the $5 cost limit ($5.2 of $5 spent). Not reviewed.'

type Row = RunStopInput & Record<string, unknown> & { id: number }
let nextId = 904000
function add(over: Record<string, unknown> = {}): number {
  const id = nextId++
  const row: Record<string, unknown> = {
    id, title: `Card ${id}`, description: 'small fix', status: 'working', type: 'task', workspace: 'ops', project: 'operationkit',
    pr_url: `https://github.com/${REPO}/pull/${id - 903000}`, pr_number: id - 903000, create_pr: 1, session_id: null, ...over,
  }
  const cols = Object.keys(row)
  getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row) as never[])
  return id
}
const read = (id: number): Row => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Row
const boardCard = (r: Row) => toBoardCard({ ...r, mine: 0 } as unknown as BoardRow)
const sigRow = (id: number): CardRow => getDb().prepare(`SELECT ${CARD_SELECT} FROM objectives WHERE id = ?`).get(id) as CardRow
const signals = (id: number, botOwned = false) => cardSignals(getDb(), [sigRow(id)], { allBotOwned: botOwned }).get(id)!
const stopOutcome = (reason: string) => ({ kind: 'ceiling-stopped' as const, blocked: true, reason, code: 'ceiling-stopped' })

/** A card the runner stops now (new write path). */
function stopNow(reason: string, over: Record<string, unknown> = {}): number {
  const id = add(over)
  expect(applyTruthfulOutcome(getDb(), { id, workspace: 'ops', session_id: `s-${id}` }, stopOutcome(reason))).toBe(true)
  return id
}
/** A row as the runner wrote it BEFORE this card: `blocked` + its own text in the findings. */
const legacyStop = (text = TIME_TEXT, over: Record<string, unknown> = {}) =>
  add({ status: 'review', ai_review_verdict: 'blocked', ai_review_findings: text, has_blockers: 1, ...over })

beforeAll(() => {
  initDb()
  getDb().prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
})

describe('the runner write: a stop reason of its own, no review verdict', () => {
  it('a time-limit stop records blocked_reason = time-limit + stop_detail, and no verdict or findings', () => {
    const r = read(stopNow(TIME_TEXT))
    expect(r).toMatchObject({ status: 'review', blocked_reason: 'time-limit', stop_detail: TIME_TEXT, ai_review_verdict: null, ai_review_findings: null })
    expect(Number(r.has_blockers)).toBe(1)
    expect(runStopOf(r)).toMatchObject({ kind: 'time_limit', legacy: false, text: TIME_SHOWN })
  })

  it('a cost-limit stop records cost-limit with its own wording', () => {
    const r = read(stopNow(COST_TEXT))
    expect(r).toMatchObject({ blocked_reason: 'cost-limit', stop_detail: COST_TEXT, ai_review_verdict: null, ai_review_findings: null })
    expect(runStopOf(r)?.text).toBe(COST_SHOWN)
  })

  it('any other runner stop records runner-stop, never a verdict', () => {
    expect(stopReasonFor({ kind: 'no-output', reason: 'The session ended without producing any output.' } as never)).toBe('runner-stop')
    const id = add()
    applyTruthfulOutcome(getDb(), { id, session_id: 's' }, { kind: 'no-output', blocked: true, reason: 'The session ended without producing any output.', code: 'no-output' } as never)
    expect(read(id)).toMatchObject({ blocked_reason: 'runner-stop', ai_review_verdict: null })
  })

  it('leaves what a real review last recorded: a fail and its findings stay, and it still reads as fail', () => {
    const r = read(stopNow(TIME_TEXT, { ai_review_verdict: 'fail', ai_review_findings: '- [FAIL] c1: broken' }))
    expect(r).toMatchObject({ ai_review_verdict: 'fail', ai_review_findings: '- [FAIL] c1: broken', blocked_reason: 'time-limit' })
    expect(reviewVerdictShown(r)).toBe('fail')
  })

  it('an earlier pass does not survive a stop (the stopped run was never reviewed)', () => {
    const r = read(stopNow(TIME_TEXT, { ai_review_verdict: 'pass', ai_review_findings: '- [PASS] c1' }))
    expect(r.ai_review_verdict).toBeNull()
    expect(reviewVerdictShown(r)).toBeNull()
  })
})

describe('old rows are derived at read time, not rewritten', () => {
  it('a blocked verdict whose findings are the ceiling text reads as the time-limit stop; the stored row is untouched', () => {
    const id = legacyStop()
    const before = JSON.stringify(read(id))
    const o = mapObjective(read(id) as never) as unknown as Row & { run_stop: { kind: string; text: string; legacy: boolean } | null }
    expect(o.run_stop).toMatchObject({ kind: 'time_limit', text: TIME_SHOWN, legacy: true })
    expect(reviewStateLabel(read(id))).toBe(TIME_SHOWN)
    signals(id); boardCard(read(id))
    expect(JSON.stringify(read(id))).toBe(before)
    expect(read(id)).toMatchObject({ ai_review_verdict: 'blocked', ai_review_findings: TIME_TEXT, blocked_reason: null })
  })

  it('an old cost-limit row reads as the cost-limit stop', () => {
    expect(runStopOf(read(legacyStop(COST_TEXT)))).toMatchObject({ kind: 'cost_limit', text: COST_SHOWN, legacy: true })
  })
})

describe('real verdicts are unchanged', () => {
  it('a reviewer-unverifiable blocked is not a stop, even when its findings start with the ceiling text', () => {
    const id = add({ status: 'review', ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable', ai_review_findings: TIME_TEXT })
    const r = read(id)
    expect(runStopOf(r)).toBeNull()
    expect(reviewVerdictShown(r)).toBe('blocked')
    expect(reviewStageOf({ ...r, has_pr: true } as StageIn)).toBe('bot_review')
    expect((mapObjective(r as never) as unknown as { run_stop: unknown }).run_stop).toBeNull()
    expect(boardCard(r)).toMatchObject({ ai_review_verdict: 'blocked', review_state: 'blocked', stopped: null })
  })

  it('a reviewer blocked that QUOTES the ceiling text mid-findings stays a reviewer blocked, a person ask', () => {
    const findings = `# AI Review Findings\n- [BLOCKED] c1: the worker log says "${TIME_TEXT}" and I could not run the checks`
    const id = add({ status: 'review', ai_review_verdict: 'blocked', ai_review_findings: findings, has_blockers: 1 })
    expect(runStopOf(read(id))).toBeNull()
    expect(signals(id).review_stage).toBe('review_escalated')
    expect(signals(id).needs_you).toEqual(expect.arrayContaining(['decision']))
    expect(signals(id).bots_handling).toBeNull()
    expect(statusSummary(read(id) as never)).toContain('AI review blocked')
  })

  it('a real fail is a fail: shown, a person ask on a person\'s card, and a failed_review wake', () => {
    const id = add({ status: 'review', ai_review_verdict: 'fail', ai_review_findings: '- [FAIL] c1: broken' })
    expect(runStopOf(read(id))).toBeNull()
    expect(boardCard(read(id))).toMatchObject({ ai_review_verdict: 'fail', review_state: 'fail', stopped: null })
    expect(signals(id).needs_you).toContain('decision')
    expect(classifyNeed(read(id) as never)).toMatchObject({ kind: 'failed_review' })
  })
})

describe('every surface shows the plain reason, not "blocked"', () => {
  for (const [name, make] of [['a new row', () => stopNow(TIME_TEXT)], ['an old row', () => legacyStop()]] as const) {
    it(`${name}: card read, tool rows, verification strip, wake line`, async () => {
      const id = make()
      const r = read(id)
      // GET /api/objectives/:id and the board list (card page, board card, drawer).
      const o = mapObjective(r as never) as unknown as { run_stop: { text: string } | null }
      expect(o.run_stop?.text).toBe(TIME_SHOWN)
      // list_objectives / get_objective / the follow-up wake line.
      const b = boardCard(r)
      expect(b).toMatchObject({ ai_review_verdict: null, review_state: TIME_SHOWN, stopped: TIME_SHOWN })
      expect(JSON.stringify(b)).not.toContain('blocked')
      // card_read's review fields come from the same three shared calls.
      expect(reviewVerdictShown(r)).toBeNull()
      expect(reviewStateLabel(r)).toBe(TIME_SHOWN)
      // The verification strip (decision pop-up, loop review panel, card drawer).
      const v = await buildCardVerification(getDb(), { ...r, pr_url: null, pr_number: null } as never)
      expect(v.review).toMatchObject({ verdict: null, stop: TIME_SHOWN })
      expect(reviewText(v.review)).toBe(TIME_SHOWN)
      // needs_agent wake + its status line.
      const need = classifyNeed(r as never)
      expect(need).toMatchObject({ kind: 'blocked', category: 'waiting_on_agent' })
      expect(need!.why).toContain('Stopped at the 30-minute limit (1806s of 1800s)')
      expect(need!.why).not.toMatch(/Reviewer could not verify/)
      expect(statusSummary(r as never)).toMatch(/stopped at the 30-minute limit .* · not reviewed/)
      expect(statusSummary(r as never)).not.toMatch(/AI review blocked/)
    })
  }

  it('loop close holds a stopped card with the stop as its reason, not "its AI review could not check the work"', () => {
    const id = legacyStop()
    getDb().prepare("INSERT INTO loops (id, workspace, title, goal, owner_bot, state, origin_kind) VALUES (9001, 'ops', 'L', 'g', 'dev', 'open', 'manual')").run()
    getDb().prepare("INSERT INTO loop_cards (loop_id, objective_id, linked_by) VALUES (9001, ?, 'test')").run(id)
    const held = loopCloseCards(getDb() as never, 9001).held.find(c => c.id === id)!
    expect(held.reasons.join(' | ')).toContain('it was stopped before any review (Stopped at the 30-minute limit (1806s of 1800s))')
    expect(held.reasons.join(' | ')).not.toContain('could not check the work')
  })
})

describe('a limit stop is bots handling, never in Needs you', () => {
  for (const [name, make] of [['new row', () => stopNow(TIME_TEXT)], ['old row', () => legacyStop()], ['cost limit', () => stopNow(COST_TEXT)]] as const) {
    it(`${name}: no needs-you reason, bots_handling = limit_stop, on a person's card and on a bot's card`, () => {
      const id = make()
      for (const botOwned of [false, true]) {
        const s = signals(id, botOwned)
        expect(s.review_stage).toBe('limit_stopped')
        expect(s.needs_you).toEqual([])
        expect(s.bots_handling).toBe('limit_stop')
        expect(s.review_only).toBe(false)
      }
      expect(reviewHandledByBots({ ...read(id), has_pr: true, bot_owned: false } as StageIn)).toBe('limit_stop')
    })
  }

  it('a limit-stopped card is never "needs you" on its owner tag (bot-owned stays the bot\'s); a real blocked goes to the person', () => {
    const stopped = cardOwner({ ...read(legacyStop()), bot_owner: 'operation-kit-dev', created_by_username: 'admin' } as never)
    expect(stopped).toMatchObject({ needs_human: false, bot: 'operation-kit-dev' })
    expect(cardOwner({ ...read(legacyStop()), created_by_username: 'admin' } as never).needs_human).toBe(false)
    const realBlocked = cardOwner({ status: 'review', ai_review_verdict: 'blocked', ai_review_findings: 'Preview would not load', bot_owner: 'operation-kit-dev', created_by_username: 'admin' } as never)
    expect(realBlocked.needs_human).toBe(true)
  })

  it('a secret request on a limit-stopped card still reaches the person', () => {
    const id = stopNow(TIME_TEXT)
    getDb().prepare('UPDATE objectives SET needs_secret = ? WHERE id = ?').run(JSON.stringify([{ name: 'ACME_KEY', reason: 'x' }]), id)
    expect(signals(id).needs_you).toContain('blocker')
  })

  it('another runner stop (no output) keeps today\'s behaviour: an escalated review the person sees', () => {
    const id = add()
    applyTruthfulOutcome(getDb(), { id, session_id: 's' }, { kind: 'no-output', blocked: true, reason: 'The session ended without producing any output.', code: 'no-output' } as never)
    const s = signals(id)
    expect(s.review_stage).toBe('review_escalated')
    expect(s.needs_you.length).toBeGreaterThan(0)
    expect(s.bots_handling).toBeNull()
  })
})

describe('review gates do not loosen', () => {
  const settings = { repo: REPO, excluded: [], workspaces: ['ops'] }
  for (const [name, make] of [
    ['new time-limit stop', () => stopNow(TIME_TEXT)],
    ['new cost-limit stop', () => stopNow(COST_TEXT)],
    ['old row', () => legacyStop()],
    ['a stop over an earlier pass', () => stopNow(TIME_TEXT, { ai_review_verdict: 'pass' })],
  ] as const) {
    it(`${name}: merge_approved_pr's precheck and the delivery loop refuse it as not reviewed`, () => {
      const r = read(make())
      const grant = precheckGrantMerge(r as never, [])
      expect(grant).toMatchObject({ ok: false, code: 'review_not_passed' })
      expect(grant!.error).toContain('Not reviewed.')
      expect(precheckLoopCard(r as never, settings, [])).toMatchObject({ code: 'review_not_passed' })
    })
  }

  it('a stored pass with a stop reason forced onto the row (no code path writes this) is still refused', () => {
    const id = add({ status: 'review', ai_review_verdict: 'pass', blocked_reason: 'time-limit', stop_detail: TIME_TEXT })
    expect(precheckGrantMerge(read(id) as never, [])).toMatchObject({ code: 'review_not_passed' })
  })

  it('a fail under a stop is refused as a fail, and a real pass with no stop still passes the precheck', () => {
    const failed = read(stopNow(TIME_TEXT, { ai_review_verdict: 'fail' }))
    expect(precheckGrantMerge(failed as never, [])!.error).toContain('verdict: fail')
    const passed = add({ status: 'review', ai_review_verdict: 'pass' })
    expect(precheckGrantMerge(read(passed) as never, [])).toBeNull()
  })

  it('no gate reads the stop as a pass: SQL that asks for ai_review_verdict = pass finds no stopped card', () => {
    const ids = [stopNow(TIME_TEXT), stopNow(COST_TEXT, { ai_review_verdict: 'pass' }), legacyStop()]
    const n = getDb().prepare(`SELECT COUNT(*) AS n FROM objectives WHERE ai_review_verdict = 'pass' AND id IN (${ids.join(',')})`).get() as { n: number }
    expect(n.n).toBe(0)
  })
})
