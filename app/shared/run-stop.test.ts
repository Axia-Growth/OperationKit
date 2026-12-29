import { describe, it, expect } from 'vitest'
import { runStopOf, reviewVerdictShown, reviewStateLabel, isLimitStop, isTimeLimitStop, STOP_TIME_LIMIT, STOP_COST_LIMIT, STOP_RUNNER } from './run-stop'
import { reviewStageOf, reviewStageNeedsPerson, reviewHandledByBots, needsYouReasons, botsHandlingOf } from './bot-work'

const WALL = 'Wall-clock ceiling reached: 1806s used against a 1800s ceiling (source: workspace). Measured cumulatively across every session this card has had (1806s total).'
const COST = 'Cost ceiling reached: $5.0123 spent against a $5 ceiling (source: card).'
const base = { status: 'review', session_id: null, has_pr: true, spent_usd: 0, ceiling_usd: null }

describe('runStopOf (obj 904958): a runner stop is not a review verdict', () => {
  it('new row: a time-limit stop reads in plain words and shows no verdict', () => {
    const c = { ...base, ai_review_verdict: null, blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL }
    expect(runStopOf(c)).toMatchObject({ kind: 'time_limit', legacy: false, text: 'Stopped at the 30-minute limit (1806s of 1800s). Not reviewed.' })
    expect(reviewVerdictShown(c)).toBeNull()
    expect(reviewStateLabel(c)).not.toContain('blocked')
    expect(isTimeLimitStop(c)).toBe(true)
  })

  it('new row: a cost-limit stop has its own wording', () => {
    const c = { ...base, ai_review_verdict: null, blocked_reason: STOP_COST_LIMIT, stop_detail: COST }
    expect(runStopOf(c)?.text).toBe('Stopped at the $5 cost limit ($5.01 of $5 spent). Not reviewed.')
    expect(isLimitStop(c)).toBe(true)
    expect(isTimeLimitStop(c)).toBe(false)
  })

  it('old row: a stored blocked verdict with the ceiling text is shown as the limit stop, row untouched', () => {
    const row = Object.freeze({ ...base, ai_review_verdict: 'blocked', ai_review_findings: WALL, blocked_reason: null })
    expect(runStopOf(row)).toMatchObject({ kind: 'time_limit', legacy: true })
    expect(reviewVerdictShown(row)).toBeNull()
    expect(reviewStateLabel(row)).toBe('Stopped at the 30-minute limit (1806s of 1800s). Not reviewed.')
    expect(row.ai_review_verdict).toBe('blocked')
  })

  it('a real reviewer blocked and a real fail are unchanged', () => {
    const blocked = { ...base, ai_review_verdict: 'blocked', ai_review_findings: 'Could not run vitest in the sandbox.', blocked_reason: null }
    const unverifiable = { ...base, ai_review_verdict: 'blocked', ai_review_findings: WALL, blocked_reason: 'reviewer-unverifiable' }
    const quoted = { ...base, ai_review_verdict: 'blocked', ai_review_findings: `The card notes say "${WALL}" but the tests fail.`, blocked_reason: null }
    const fail = { ...base, ai_review_verdict: 'fail', ai_review_findings: 'Criterion 2 not met.', blocked_reason: null }
    for (const c of [blocked, unverifiable, quoted]) {
      expect(runStopOf(c)).toBeNull()
      expect(reviewVerdictShown(c)).toBe('blocked')
    }
    expect(runStopOf(fail)).toBeNull()
    expect(reviewVerdictShown(fail)).toBe('fail')
    expect(reviewStageOf(blocked)).toBe('review_escalated')
    expect(reviewStageOf(unverifiable)).toBe('bot_review')
    expect(reviewStageOf(fail)).toBe('review_escalated')
    expect(needsYouReasons(blocked)).toContain('decision')
    expect(needsYouReasons(fail)).toContain('decision')
  })

  it('a fail recorded before a limit stop still shows as fail', () => {
    const c = { ...base, ai_review_verdict: 'fail', blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL }
    expect(reviewVerdictShown(c)).toBe('fail')
    expect(reviewStateLabel(c)).toContain('The last AI review failed.')
  })

  it('a pass under a stop never counts as a passing review', () => {
    const c = { ...base, ai_review_verdict: 'pass', blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL }
    expect(reviewVerdictShown(c)).toBeNull()
    expect(reviewStageOf(c)).not.toBe('sign_off')
  })

  it('a limit stop is bots handling and not in Needs you, on a bot card and on a person card', () => {
    for (const bot_owned of [true, false]) {
      for (const c of [
        { ...base, bot_owned, has_blockers: 1, ai_review_verdict: null, blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL },
        { ...base, bot_owned, has_blockers: 1, ai_review_verdict: 'blocked', ai_review_findings: WALL, blocked_reason: null },
        { ...base, bot_owned, has_blockers: 1, ai_review_verdict: null, blocked_reason: STOP_COST_LIMIT, stop_detail: COST },
      ]) {
        expect(reviewStageOf(c)).toBe('limit_stopped')
        expect(reviewStageNeedsPerson(reviewStageOf(c))).toBe(false)
        expect(reviewHandledByBots(c)).toBe('limit_stop')
        expect(needsYouReasons(c)).toEqual([])
        expect(botsHandlingOf(c)).toBe('limit_stop')
      }
    }
  })

  it('a real ask on a limit-stopped card still reaches Needs you', () => {
    const c = { ...base, has_blockers: 1, ai_review_verdict: null, blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL }
    expect(needsYouReasons({ ...c, open_decision: true })).toContain('decision')
    expect(needsYouReasons({ ...c, needs_secret_count: 1 })).toContain('blocker')
  })

  it('any other runner stop keeps today\'s behaviour (escalated, a blocker) but is worded as a stop', () => {
    const c = { ...base, has_blockers: 1, ai_review_verdict: null, blocked_reason: STOP_RUNNER, stop_detail: 'Session produced no output: the process exited. Nothing was delivered.' }
    expect(reviewStageOf(c)).toBe('review_escalated')
    expect(needsYouReasons(c)).toEqual(['decision', 'blocker'])
    expect(runStopOf(c)?.text).toMatch(/^Stopped by the runner before any review: .*Not reviewed\.$/)
  })

  it('a card that left review carries no stop', () => {
    expect(runStopOf({ status: 'working', blocked_reason: STOP_TIME_LIMIT, stop_detail: WALL })).toBeNull()
  })
})
