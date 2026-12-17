import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 902837 — the same question never reaches the person twice, and asks that
// are not the person's never reach them: a repeat attaches to the open decision,
// review rounds used up go back to the card's owner bot, and "close this card"
// for a merged PR is closed through the normal flow. The raise gate is OFF for
// the rest of the suite (vitest.setup.ts); it is switched on here.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-repeats-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decision-repeats'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_DECISION_RULES_ENABLED = '1'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-repeats-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'dev-bot'), { recursive: true })
fs.writeFileSync(path.join(TMP_AGENTS, 'dev-bot', 'agent.yaml'), 'name: Dev Bot\nsystem_prompt: You are Dev Bot.\nknowledge_folders: []\ntools: [list_objectives]\nversion: 1.0.0\nauthor: Test\n')

vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
const sendTelegram = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./notifier.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./notifier.js')>()),
  sendTelegram,
}))

// The merged-PR close itself (webhook path, CI gate, status service) has its own
// tests; here we prove the ask is routed into it.
const closeCardsForMergedPr = vi.hoisted(() => vi.fn(async (_i: { repo: string; prNumber: number }) => [] as unknown[]))
vi.mock('./merged-pr-close.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./merged-pr-close.js')>()),
  closeCardsForMergedPr,
}))

const { getDb, initDb } = await import('../db/index.js')
const { raiseDecision, getDecision, recordChoice, closedMergedTasks } = await import('./decisions.js')
const { sweepStaleDecisions } = await import('./decision-queue.js')
const { attachedTargets } = await import('./decision-attachments.js')
const { handBackReviewToOwnerBot, REVIEW_HANDBACK_NEED } = await import('./review-handback.js')
const { escalateCapOut } = await import('./poller-ai-review.js')
const { grantBotWorkspace } = await import('./agent-chat/bot-workspaces.js')
const { clearInstalledChatBotCache } = await import('./bots/card-owner.js')
const { blockerKey, sameBlocker, questionSimilarity, isReviewExhaustedAsk, isCloseCardAsk } = await import('@operationkit/shared')

const WS = 'operationkit'
const db = () => getDb()
const opts = (a: string, b: string) => [
  { key: 'A', label: a, pros: ['p'], cons: ['c'], next: `I do ${a}.` },
  { key: 'B', label: b, pros: ['p'], cons: ['c'], next: `I do ${b}.` },
]

/** The same GitHub blocker, worded differently from each card. */
const githubAsk = (cardId: number, n: number) => ({
  context: `Run ${n}: card #${cardId} cannot push its branch. The GitHub connection is missing for this workspace.`,
  question: [
    `Connect GitHub for card #${cardId}?`,
    `Can you grant GitHub access so card ${cardId} can push?`,
    `GitHub access is missing on #${cardId} — reconnect GitHub?`,
    `Should we connect the GitHub account for obj ${cardId}?`,
    `Grant GitHub access for card #${cardId} so the run can go on?`,
  ][n % 5],
  options: opts('Connect GitHub', 'Skip the push'),
  recommended: 'A',
  recommended_why: 'Nothing can ship without it.',
})

function card(o: { routine?: number | null; ownerBot?: string | null; status?: string; type?: string; title?: string } = {}): number {
  return Number(db().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, routine_id, owner_bot, type, project)
     VALUES (?, 'general', ?, 1, ?, ?, ?, ?, 'operationkit')`,
  ).run(o.title ?? `Card ${Math.random().toString(36).slice(2, 7)}`, WS, o.status ?? 'working', o.routine ?? null, o.ownerBot ?? null, o.type ?? 'task').lastInsertRowid)
}
const raise = (cardId: number, briefing: unknown, slug: string | null = 'worker-bot', source: 'worker' | 'bot' | 'job_disposition' = 'worker') =>
  raiseDecision(db(), { objective_id: cardId, workspace: WS, source, agent_slug: slug, briefing: briefing as never })
const openDecisions = () => db().prepare("SELECT id, objective_id FROM decisions WHERE state = 'open' AND workspace = ?").all(WS) as { id: number; objective_id: number }[]
const wakesFor = (id: number) => db().prepare('SELECT * FROM bot_card_wakes WHERE objective_id = ? ORDER BY id').all(id) as { need_kind: string; status: string; slug: string; need_why: string }[]

beforeAll(() => {
  initDb()
  db().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db().prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')`).run(WS)
  db().prepare('INSERT INTO user_workspaces (user_id, workspace) VALUES (1, ?)').run(WS)
  clearInstalledChatBotCache()
  grantBotWorkspace('dev-bot', WS, 'test')
})

afterAll(() => {
  try { db().close() } catch { /* noop */ }
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  db().exec(`DELETE FROM decision_messages; DELETE FROM decisions; DELETE FROM decision_attachments; DELETE FROM decision_rules; DELETE FROM bot_card_wakes;
    DELETE FROM settings WHERE key LIKE 'bot_card_wake%';`)
  // No debounce / window so a queued wake is visible as 'pending' at once.
  db().prepare("INSERT INTO settings (key, value) VALUES ('bot_card_wake_debounce_seconds', '0'), ('bot_card_wake_window_minutes', '0')").run()
  sendTelegram.mockClear()
})

describe('the core question: blocker type + subject, card ids ignored', () => {
  it('asks about one blocker from different cards in different words have one key', () => {
    const keys = [0, 1, 2, 3, 4].map(n => blockerKey(githubAsk(902800 + n, n)))
    for (const k of keys) expect(k).toEqual({ type: 'github_access', subject: 'github' })
    expect(blockerKey({ question: 'Unblock public PR 159 (CodeQL alerts)?' })).toEqual({ type: 'pr_blocked', subject: 'public#159' })
    expect(sameBlocker(blockerKey({ question: 'How should we unblock public PR 159?' }), blockerKey({ question: 'Public PR #159 is still blocked by CodeQL — dismiss or fix?' }))).toBe(true)
    expect(sameBlocker(blockerKey({ question: 'Unblock public PR 159?' }), blockerKey({ question: 'Unblock public PR 160?' }))).toBe(false)
    expect(blockerKey({ question: 'The card needs Gmail read access: add it, then re-run?' })).toEqual({ type: 'google_access', subject: 'gmail' })
    expect(blockerKey({ question: 'gh is not logged in on this card: reconnect GitHub?' })).toEqual({ type: 'github_access', subject: 'github' })
    expect(blockerKey({ question: 'The card cannot see secret APIFY_API_TOKEN: grant it to this workspace?' })).toEqual({ type: 'secret', subject: 'APIFY_API_TOKEN' })
    expect(blockerKey({ question: 'Which date format should the report use?' })).toBeNull()
  })

  it('asks to widen rights, rotate or delete a secret, send, spend or sign in as the person have no blocker key', () => {
    const missing = { context: 'The card has no GitHub login and cannot push.' }
    for (const question of [
      'Should Dev get merge rights on GitHub?',
      'Give Dev Full access on GitHub for this workspace?',
      'Give Dev a merge grant for GitHub PRs?',
      'Rotate GITHUB_WEBHOOK_SECRET token?',
      'Delete the GITHUB_WEBHOOK_SECRET secret?',
      'Gmail access: allow send, not just drafts?',
      'Spend on more GitHub Actions minutes so the card can push?',
      'Sign in to GitHub with your password and 2FA code?',
    ]) {
      expect(blockerKey({ question, ...missing }), question).toBeNull()
    }
    // Access words with nothing missing are not a blocker either.
    expect(blockerKey({ question: 'Connect GitHub for the new repo?' })).toBeNull()
  })

  it('a widen-rights ask never attaches to, or is answered from, a missing-access ask', () => {
    const c1 = card()
    const a = raise(c1, githubAsk(c1, 0))
    if (!a.ok) throw new Error('raise failed')
    const c2 = card()
    const widen = raise(c2, {
      context: 'Dev merges its own green PRs by hand today; the card has no GitHub login problem.',
      question: 'Should Dev get merge rights on GitHub?',
      options: opts('Grant merge rights', 'Keep asking'),
      recommended: 'B',
      recommended_why: 'Merges stay with a person.',
    }, 'dev-bot', 'bot')
    expect(widen.ok && widen.policy?.action).not.toBe('merged')
    expect(widen.ok && widen.decision.id).not.toBe(a.decision.id)
    expect(attachedTargets(db(), a.decision.id)).toHaveLength(0)
    // Answer the access ask; a later rotate-secret ask is not settled by that answer.
    recordChoice(db(), a.decision.id, { choice: 'A', by: 'operator' })
    const c3 = card()
    const rotate = raise(c3, {
      context: 'The GitHub token on this card was refused (401). The webhook secret is old.',
      question: 'Rotate GITHUB_WEBHOOK_SECRET token and revoke the old GitHub access?',
      options: opts('Rotate now', 'Keep it'),
      recommended: 'A',
      recommended_why: 'It is old.',
    })
    expect(rotate.ok && rotate.policy?.action).not.toBe('answered_before')
    expect(rotate.ok && rotate.policy?.action).not.toBe('remembered')
  })

  it('a deploy approval and a money ask with the same blocker words stay separate and reach Needs you', () => {
    const c1 = card()
    const c2 = card()
    const deploy = raise(c1, {
      context: 'Public PR 159 is blocked by CodeQL alerts; the fix is merged on private main.',
      question: 'Deploy the fix now to unblock public PR 159?',
      options: opts('Deploy now', 'Wait'),
      recommended: 'A',
      recommended_why: 'It unblocks the sync.',
    })
    const money = raise(c2, {
      context: 'Public PR 159 is blocked: GitHub Actions ran out of minutes.',
      question: 'Pay for more Actions minutes to unblock public PR 159?',
      options: opts('Pay $20', 'Wait for the reset'),
      recommended: 'B',
      recommended_why: 'The reset is soon.',
    })
    expect(deploy.ok && money.ok).toBe(true)
    if (!deploy.ok || !money.ok) return
    expect(deploy.policy).toBeUndefined()
    expect(money.policy).toBeUndefined()
    expect(money.decision.id).not.toBe(deploy.decision.id)
    expect(openDecisions().map(d => d.id).sort()).toEqual([deploy.decision.id, money.decision.id].sort())
    expect(attachedTargets(db(), deploy.decision.id)).toHaveLength(0)
    // Answering the deploy one sends no answer line to the money card.
    recordChoice(db(), deploy.decision.id, { choice: 'A', by: 'operator' })
    const lines = db().prepare("SELECT title FROM activity_log WHERE objective_id = ? AND title LIKE 'Shared decision%'").all(c2)
    expect(lines).toHaveLength(0)
    // A second deploy ask with other words is a new ask, not reused from the answer.
    const c3 = card()
    const again = raise(c3, {
      context: 'Public PR 159 is still blocked by CodeQL.',
      question: 'Release the CodeQL fix to production so public PR 159 unblocks — deploy?',
      options: opts('Deploy now', 'Wait'),
      recommended: 'A',
      recommended_why: 'Same fix.',
    })
    expect(again.ok && again.policy?.action).not.toBe('answered_before')
  })

  it('a card number never makes two questions different; a PR number still does', () => {
    expect(questionSimilarity('Close out card #902801 and its loop?', 'Close out card #902805 and its loop?')).toBe(1)
    expect(questionSimilarity('Merge PR 12 now?', 'Merge PR 13 now?')).toBe(0)
  })

  it('reads review-rounds asks and close-card asks, not look-alikes', () => {
    expect(isReviewExhaustedAsk({ question: 'Card #902433 is out of AI review rounds. Merge anyway?' })).toBe(true)
    expect(isReviewExhaustedAsk({ question: 'Merge PR #1158 without a verified review?' })).toBe(true)
    expect(isReviewExhaustedAsk({ question: 'Ship the sitemap fix today?' })).toBe(false)
    // The context alone never makes it a review-rounds ask.
    expect(isReviewExhaustedAsk({ question: 'Deploy main now?', context: 'The AI review is blocked and could not verify the tests.' })).toBe(false)
    expect(isCloseCardAsk({ question: 'PR #1158 is merged and live. Close the card?' })).toBe(true)
    expect(isCloseCardAsk({ question: 'Close PR 1161 and merge 1162?' })).toBe(false)
  })
})

describe('a repeat attaches to the open decision', () => {
  it('a job that reruns 5 times with the same blocker leaves exactly one open decision', () => {
    const routine = 4242
    const ids: number[] = []
    for (let n = 0; n < 5; n++) {
      const c = card({ routine })
      const out = raise(c, githubAsk(c, n), 'job-bot', 'job_disposition')
      expect(out.ok).toBe(true)
      if (out.ok) ids.push(out.decision.id)
      // The run ends BY asking, as a job does; the sweep runs after every run.
      db().prepare("UPDATE objectives SET status = 'done', job_disposition = 'needs_review' WHERE id = ?").run(c)
      sweepStaleDecisions(db(), { adopt: false })
    }
    const open = openDecisions()
    expect(open).toHaveLength(1)
    expect(new Set(ids)).toEqual(new Set([open[0].id]))
    // The other four runs wait on it.
    expect(attachedTargets(db(), open[0].id).map(a => a.objective_id)).toHaveLength(4)
    expect(getDecision(db(), open[0].id)!.state).toBe('open')
  })

  it('two cards hitting the same blocker share one decision, and it survives the first card ending', () => {
    const c1 = card()
    const c2 = card()
    const a = raise(c1, githubAsk(c1, 0))
    const b = raise(c2, githubAsk(c2, 2), 'other-bot')
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(b.policy?.action).toBe('merged')
    expect(b.decision.id).toBe(a.decision.id)
    expect(openDecisions()).toHaveLength(1)
    expect(attachedTargets(db(), a.decision.id).map(a2 => a2.objective_id)).toEqual([c2])

    // The first card is cancelled: card 2 still waits, so the decision moves to it.
    db().prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(c1)
    sweepStaleDecisions(db(), { objectiveId: c1, adopt: false })
    const d = getDecision(db(), a.decision.id)!
    expect(d.state).toBe('open')
    expect(d.objective_id).toBe(c2)
    expect(attachedTargets(db(), a.decision.id).map(x => x.objective_id)).toEqual([c1])

    // The person answers once; the other card gets a line with the answer.
    recordChoice(db(), a.decision.id, { choice: 'A', by: 'operator' })
    const lines = db().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND event_type = 'decision' ORDER BY id DESC").all(c1) as { title: string; metadata: string }[]
    expect(lines[0].title).toMatch(/Shared decision #\d+ was answered: Chose A: Connect GitHub/)
  })

  it('a re-ask after the answer is not asked again, and the recorded answer is untouched', () => {
    const c1 = card()
    const a = raise(c1, githubAsk(c1, 0))
    if (!a.ok) throw new Error('raise failed')
    recordChoice(db(), a.decision.id, { choice: 'A', by: 'operator' })
    const before = getDecision(db(), a.decision.id)!
    const c2 = card()
    const b = raise(c2, githubAsk(c2, 3))
    expect(b.ok && b.policy?.action).toBe('answered_before')
    expect(openDecisions()).toHaveLength(0)
    const after = getDecision(db(), a.decision.id)!
    expect(after.state).toBe('decided')
    expect(after.chosen).toBe(before.chosen)
    expect(after.decided_by).toBe('operator')
    // Nothing was decided by the system: every decided row was the person's.
    const decided = db().prepare("SELECT decided_by FROM decisions WHERE state = 'decided'").all() as { decided_by: string }[]
    expect(decided.every(r => r.decided_by === 'operator')).toBe(true)
  })
})

describe('review rounds used up go back to the owner bot', () => {
  const reviewAsk = (cardId: number) => ({
    context: `Card #${cardId} used both AI review rounds and the last review could not verify the tests.`,
    question: `Card #${cardId} is out of AI review rounds. Merge anyway, or close it?`,
    options: opts('Merge anyway', 'Close it'),
    recommended: 'B',
    recommended_why: 'No verified review.',
  })

  it('a card out of AI review rounds wakes its owner bot and raises no decision to Operator', () => {
    const c = card({ ownerBot: 'Dev Bot', status: 'ai_review', type: 'project' })
    const obj = db().prepare('SELECT * FROM objectives WHERE id = ?').get(c) as never
    escalateCapOut(obj, 'iteration-cap', { iteration: 2, spend: 3, ceiling: 30, findings: 'tests not run' })
    const w = wakesFor(c)
    expect(w).toHaveLength(1)
    expect(w[0]).toMatchObject({ need_kind: REVIEW_HANDBACK_NEED, status: 'pending', slug: 'dev-bot' })
    expect(w[0].need_why).toMatch(/do not ask the person about review rounds/)
    expect(sendTelegram).not.toHaveBeenCalled()

    // The worker then asks the person about it anyway: handed to the owner bot, not raised.
    const out = raise(c, reviewAsk(c))
    expect(out.ok && out.policy?.action).toBe('to_owner_bot')
    expect(out.ok && out.decision.state).toBe('withdrawn')
    expect(openDecisions()).toHaveLength(0)
    expect(wakesFor(c).filter(x => x.need_kind === REVIEW_HANDBACK_NEED).length).toBeGreaterThanOrEqual(1)
  })

  const rerunAsk = (cardId: number) => ({
    context: `Card #${cardId} used both AI review rounds.`,
    question: `Card #${cardId} is out of AI review rounds. Re-run the worker or close it?`,
    options: opts('Re-run', 'Close it'),
    recommended: 'A',
    recommended_why: 'The findings are small.',
  })

  it('the owner bot raising it itself is told to review it, unless it is a real business call', () => {
    const c = card({ ownerBot: 'Dev Bot', status: 'review' })
    const out = raise(c, rerunAsk(c), 'dev-bot', 'bot')
    expect(out.ok && out.policy?.action).toBe('not_a_person_call')
    expect(out.ok && out.policy?.text).toMatch(/independent review/)
    expect(openDecisions()).toHaveLength(0)
  })

  it('a deploy / money ask whose context only mentions a blocked review is not handed back', () => {
    const c = card({ ownerBot: 'Dev Bot', status: 'review' })
    const out = raise(c, {
      context: 'The AI review is blocked and could not verify the tests, but the fix is urgent.',
      question: 'Deploy the hotfix to production now?',
      options: opts('Deploy now', 'Wait'),
      recommended: 'B',
      recommended_why: 'Wait for a verified review.',
    })
    expect(out.ok && out.policy).toBeUndefined()
    expect(openDecisions()).toHaveLength(1)
    const money = raise(card({ ownerBot: 'Dev Bot', status: 'review' }), {
      context: 'x',
      question: 'Out of AI review rounds: pay $40 for an outside review?',
      options: opts('Pay $40', 'No'),
      recommended: 'B',
      recommended_why: 'The owner bot can review.',
    })
    expect(money.ok && money.policy).toBeUndefined()
    expect(openDecisions()).toHaveLength(2)
    expect(wakesFor(c)).toHaveLength(0)
  })

  it('no wakeable owner bot keeps today\'s path: the ask is not handed back', () => {
    db().prepare("INSERT INTO settings (key, value) VALUES ('bot_card_wakes_enabled', '0')").run()
    try {
      const c = card({ ownerBot: 'Dev Bot', status: 'review' })
      const out = raise(c, rerunAsk(c))
      expect(out.ok && out.policy?.action).not.toBe('to_owner_bot')
      expect(wakesFor(c)).toHaveLength(0)
    } finally {
      db().prepare("DELETE FROM settings WHERE key = 'bot_card_wakes_enabled'").run()
    }
  })

  it('merge without a verified review goes back once, then reaches the person after the owner bot reviewed', () => {
    const c = card({ ownerBot: 'Dev Bot', status: 'review' })
    const ask = {
      context: 'The reviewer could not start vitest.',
      question: 'Merge PR #1158 without a verified review?',
      options: opts('Merge', 'Hold'),
      recommended: 'B',
      recommended_why: 'Not verified.',
    }
    const first = raise(c, ask)
    expect(first.ok && first.policy?.action).toBe('to_owner_bot')
    // The owner bot's hand-back wake runs to the end: its own review has run.
    db().prepare("UPDATE bot_card_wakes SET status = 'done' WHERE objective_id = ?").run(c)
    const second = raise(c, ask)
    expect(second.ok && second.policy).toBeUndefined()
    expect(second.ok && second.decision.state).toBe('open')
    // The owner bot asking it itself also reaches the person.
    const c2 = card({ ownerBot: 'Dev Bot', status: 'review' })
    const own = raise(c2, { ...ask, question: 'Merge PR #1159 without a verified review?' }, 'dev-bot', 'bot')
    expect(own.ok && own.policy).toBeUndefined()
  })

  it('a card with no owner bot keeps today\'s path (cap-out escalates, the owner of the card is the person)', () => {
    const c = card({ status: 'ai_review', type: 'project' })
    expect(handBackReviewToOwnerBot(c, 'x', { db: db() }).woken).toBe(false)
  })
})

describe('closing a card whose PR is merged is not a decision', () => {
  it('hands it to the merged-PR close flow and raises nothing', async () => {
    const c = card({ status: 'review' })
    db().prepare("UPDATE objectives SET pr_number = 7001, pr_url = 'https://github.com/acme/app/pull/7001' WHERE id = ?").run(c)
    db().prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'acme/app', 7001, 'https://github.com/acme/app/pull/7001', 'merged')").run(c)
    const out = raise(c, {
      context: 'PR #7001 is merged and live.',
      question: `PR #7001 is merged. Close card #${c}?`,
      options: opts('Close it', 'Leave it open'),
      recommended: 'A',
      recommended_why: 'The work shipped.',
    })
    expect(out.ok && out.policy?.action).toBe('closed_merged')
    expect(openDecisions()).toHaveLength(0)
    await Promise.all(closedMergedTasks)
    expect(closeCardsForMergedPr).toHaveBeenCalledWith({ repo: 'acme/app', prNumber: 7001 })
    expect(out.ok && out.policy?.text).toMatch(/closed through the normal merged-PR flow/)
  })
})
