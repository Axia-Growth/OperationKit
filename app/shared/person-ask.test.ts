// obj 902432 — Needs you is for real decisions only. The ask-side rule, as a table.
import { describe, it, expect } from 'vitest'
import { classifyPersonAsk, hiccupKindInText, isPersonAsk, realDecisionKindInText, REAL_DECISION_KINDS } from './person-ask'
import { reviewHandledByBots, botsHandlingOf, needsYouReasons } from './bot-work'

const opt = (label: string, next = 'I carry on.') => ({ key: label[0], label, pros: ['ok'], cons: ['slower'], next })

/** One genuine decision of every kind Operator listed. Each must stay in Needs you. */
const REAL: Array<[(typeof REAL_DECISION_KINDS)[number], Parameters<typeof classifyPersonAsk>[0]]> = [
  ['money', { context: 'The scraper needs a paid Apify plan to finish the list.', question: 'Do we upgrade to the $49/month plan?', options: [opt('Upgrade'), opt('Stay on free')] }],
  ['legal', { context: 'The vendor sent their terms for the data feed.', question: 'Do we sign the vendor contract as written?', options: [opt('Sign'), opt('Ask for changes')] }],
  ['direction', { context: 'Two ways to build the importer are open.', question: 'Which approach do we take for the importer?', options: [opt('Batch import'), opt('Live sync')] }],
  ['sign_in', { context: 'Google asks for a person to finish the OAuth consent screen.', question: 'Can you sign in to Google so the connector works?', options: [opt('I will sign in now'), opt('Later')] }],
  ['destructive', { context: 'Old leads clutter the table.', question: 'Should I delete the 4,000 stale leads permanently?', options: [opt('Delete'), opt('Keep')] }],
  ['deploy', { context: 'PR 1060 is merged to main.', question: 'Do we deploy it to production tonight?', options: [opt('Deploy tonight'), opt('Wait for Monday')] }],
]

describe('classifyPersonAsk — real decisions are never hidden', () => {
  it.each(REAL)('%s stays in Needs you', (kind, ask) => {
    const v = classifyPersonAsk(ask)
    expect(v.person).toBe(true)
    expect(v.kind).toBe(kind)
  })

  it('every one of the six kinds is covered above', () => {
    expect(new Set(REAL.map(r => r[0]))).toEqual(new Set(REAL_DECISION_KINDS))
  })

  it('a real decision wins even when the same text also names a hiccup', () => {
    const v = classifyPersonAsk({
      context: 'The reviewer could not verify the work (vitest missing in the reviewer sandbox).',
      question: 'Do we deploy anyway on the green CI?',
      options: [opt('Deploy'), opt('Wait')],
    })
    expect(v).toMatchObject({ person: true, kind: 'deploy' })
  })

  it('an ask that names neither a real kind nor a hiccup is shown (direction by default), never guessed away', () => {
    const v = classifyPersonAsk({ context: 'The importer PR is open.', question: 'Should the importer pull request be merged today?', options: [opt('Merge'), opt('Hold')] })
    expect(v).toMatchObject({ person: true, kind: 'direction', basis: 'default' })
  })

  it('emailing real people is a real decision (the outreach batch)', () => {
    expect(isPersonAsk({ context: 'The weekly outreach batch is drafted.', question: 'Should we send the 40-lead batch today?', options: [opt('Send today', 'I send it.'), opt('Hold a day')] })).toBe(true)
  })
})

describe('classifyPersonAsk — bot hiccups are bots handling', () => {
  it('the #902416 shape: the reviewer could not verify the work (missing vitest)', () => {
    const v = classifyPersonAsk({
      context: 'Card #902416 is in review. The AI reviewer could not run vitest in its sandbox (command not found), so it recorded blocked (reviewer-unverifiable). CI is green on the same commit.',
      question: 'How should the review of PR 1053 continue?',
      options: [opt('Re-run the review once the sandbox has vitest'), opt('Accept on the green CI for the same commit')],
    })
    expect(v).toMatchObject({ person: false, kind: 'reviewer_unverifiable' })
  })

  it('the CI-cost / push-batch note, word for word as session-telemetry writes it now (obj 902431)', () => {
    // pushBatchNote(2) in server/src/lib/push-batching.ts
    const note = 'Note for the worker (CI cost, no action needed from a person): this session ran `git push` 2 times. Each push to a branch with an open PR starts the full gate suite (~40 billed minutes). Next time, commit locally as often as you need and push once at the end of the session.'
    expect(classifyPersonAsk({ raw_note: note })).toMatchObject({ person: false, kind: 'ci_cost_warning' })
    expect(classifyPersonAsk({ context: note, question: 'Should the worker push less?', options: [opt('Yes'), opt('No')] }).person).toBe(false)
  })

  it('the older CI-cost / push-batch warning text, still in stored rows', () => {
    // the pre-902431 pushBatchWarning(2) text
    const warning = '⚠️ CI cost: this session ran `git push` 2 times. Each push to a branch with an open PR starts the full gate suite (~40 billed minutes). Commit locally and push once at the end of the session.'
    expect(classifyPersonAsk({ raw_note: warning })).toMatchObject({ person: false, kind: 'ci_cost_warning' })
    expect(classifyPersonAsk({ context: warning, question: 'Should the worker push less?', options: [opt('Yes'), opt('No')] }).person).toBe(false)
  })

  it('a review retry', () => {
    expect(classifyPersonAsk({ context: 'The AI review failed on two findings.', question: 'Re-run the review after the fix?', options: [opt('Retry the review'), opt('Leave it')] }))
      .toMatchObject({ person: false, kind: 'review_retry' })
  })

  it("the owner bot's own independent review", () => {
    expect(classifyPersonAsk({ context: 'The worker is done.', question: "Let the owner bot's independent review decide?", options: [opt('Yes'), opt('No')] }))
      .toMatchObject({ person: false, kind: 'owner_bot_review' })
  })

  it('the text helpers agree with the classifier', () => {
    expect(realDecisionKindInText('')).toBeNull()
    expect(hiccupKindInText('a preview deploy is down')).toBeNull()
    expect(realDecisionKindInText('the preview deploy is down')).toBeNull()
    expect(realDecisionKindInText('deploy to production')).toBe('deploy')
  })
})

describe('reviewHandledByBots — the card-side half', () => {
  const PR = { has_pr: true }
  it('reviewer could not verify: bots handling on any card (the #902416 shape)', () => {
    const unverifiable = { status: 'review', ...PR, ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable' }
    expect(reviewHandledByBots(unverifiable)).toBe('reviewer_unverifiable')
    expect(reviewHandledByBots({ ...unverifiable, bot_owned: true })).toBe('reviewer_unverifiable')
  })

  it('obj 902452: any other blocked review on a BOT\'s card goes back to the owner bot (no answerable question)', () => {
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'blocked', blocked_reason: 'preview-infra', bot_owned: true })).toBe('owner_bot_review')
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'blocked', bot_owned: true })).toBe('owner_bot_review')
  })

  it('a person\'s own card with a blocked review stays that person\'s: there is no bot to hand it to', () => {
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'blocked', blocked_reason: 'preview-infra', bot_owned: false })).toBeNull()
  })

  it("a bot's own card: a parked fail is a review retry, a pass / no review is the owner bot's review", () => {
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'fail', bot_owned: true })).toBe('review_retry')
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'pass', bot_owned: true })).toBe('owner_bot_review')
    expect(reviewHandledByBots({ status: 'review', bot_owned: true })).toBe('owner_bot_review')
  })

  it("a person's own card keeps its sign-off and its failed review", () => {
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'pass' })).toBeNull()
    expect(reviewHandledByBots({ status: 'review', ...PR, ai_review_verdict: 'fail' })).toBeNull()
  })

  it('not a review the person would get anyway: null (agent on it, waiting on AI review, not in review)', () => {
    expect(reviewHandledByBots({ status: 'review', session_id: 's', ai_review_verdict: 'blocked', bot_owned: true })).toBeNull()
    expect(reviewHandledByBots({ status: 'review', ...PR, bot_owned: true })).toBeNull()
    expect(reviewHandledByBots({ status: 'working', bot_owned: true })).toBeNull()
  })
})

describe('needsYouReasons / botsHandlingOf (obj 902432)', () => {
  const base = { spent_usd: 0, ceiling_usd: null as number | null, has_pr: true }
  it('the #902416 card: not needs you, bots handling', () => {
    const c = { ...base, status: 'review', ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable', bot_owned: true }
    expect(needsYouReasons(c)).toEqual([])
    expect(botsHandlingOf(c)).toBe('reviewer_unverifiable')
  })

  it('a real ask on the same card still needs you, and wins the group', () => {
    const c = { ...base, status: 'review', ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable', bot_owned: true }
    expect(needsYouReasons({ ...c, open_decision: true })).toEqual(['decision'])
    expect(needsYouReasons({ ...c, needs_secret_count: 1 })).toEqual(['blocker'])
    expect(needsYouReasons({ ...c, spent_usd: 9, ceiling_usd: 5 })).toEqual(['over_ceiling'])
    expect(needsYouReasons({ ...c, approval_denied: true })).toEqual(['approval_beyond_grant'])
    expect(botsHandlingOf({ ...c, open_decision: true })).toBeNull()
  })

  it('a job that ended asking only through a bots-handling ask is not a person ask; a real one is', () => {
    const job = { ...base, status: 'review', session_id: 'live', job_disposition: 'needs_review' }
    expect(needsYouReasons({ ...job, open_bots_ask: 'ci_cost_warning' })).toEqual([])
    expect(botsHandlingOf({ ...job, open_bots_ask: 'ci_cost_warning' })).toBe('ci_cost_warning')
    expect(needsYouReasons({ ...job, open_bots_ask: 'ci_cost_warning', open_decision: true })).toEqual(['decision'])
    expect(needsYouReasons(job)).toEqual(['decision'])
  })

  it('a finished card is never bots handling', () => {
    expect(botsHandlingOf({ ...base, status: 'done', ai_review_verdict: 'blocked' })).toBeNull()
  })
})
