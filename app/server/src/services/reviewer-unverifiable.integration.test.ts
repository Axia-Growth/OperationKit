/**
 * obj 901973 — a reviewer `pass` it could not back up is recorded as `blocked`
 * and the card waits in review. Runs the real `pollAIReviewSessions` against a
 * real database and real reviewer transcripts (same harness as
 * reviewer-pass-contradiction.integration.test.ts).
 *
 * obj 902430 — the first such result starts ONE automatic re-review; the
 * re-review's own unverifiable result is handed to the card's owner bot
 * (never a person). obj 902852: a card with NO owner bot is the person's
 * instead (nobody else would ever be woken for it), and either kind may be
 * reviewed again on the same commit. The reviewer spawn is mocked: it writes the re-review's
 * transcript (by default the same tool calls again, so it is unverifiable too).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reviewer-unverifiable-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-unverifiable'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
process.env.CC_OBJECTIVE_MEMORY_ROOT = path.join(TMP, 'objective-memory')
// obj 902428 cards carry a PR; the completion CI gate is a separate check (its own tests).
process.env.CI_GREEN_GATE_ENABLED = '0'

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
vi.mock('./session-control.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, getSessionState: () => 'dead', killTmuxByName: () => false }
})
// obj 902430: the re-review spawn. Writes the new reviewer's transcript from
// `retryTranscripts` (default: the first review's events again) and returns its id.
const { spawnReviewer, retryTranscripts, firstEvents } = vi.hoisted(() => ({
  spawnReviewer: vi.fn(),
  retryTranscripts: new Map<number, Record<string, unknown>[]>(),
  firstEvents: new Map<number, Record<string, unknown>[]>(),
}))
vi.mock('./session-manager.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, spawnReviewerSession: spawnReviewer }
})

// obj 902428: the GitHub read is faked; the test sets what CI says.
const ciEvidence = vi.hoisted(() => ({ next: null as null | { accepted: boolean; summary: string }, calls: [] as Array<{ id: number; ai_review_head_sha?: string | null }> }))
vi.mock('./reviewer-ci-evidence.js', () => ({
  readCiTestEvidence: async (card: { id: number; ai_review_head_sha?: string | null }) => {
    ciEvidence.calls.push({ id: card.id, ai_review_head_sha: card.ai_review_head_sha })
    return ciEvidence.next ?? { accepted: false, summary: 'CI not accepted as test evidence: not set by the test' }
  },
}))

const { getDb, initDb } = await import('../db/index.js')
const { pollAIReviewSessions } = await import('./poller-ai-review.js')
const { mapObjective } = await import('./objectives-helpers.js')
const { classifyNeed } = await import('./agent-webhooks.js')
const { reviewStageOf, needsYouReasons } = await import('@operationkit/shared')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

const RUBRIC = [{ id: 'crit-1', criterion: 'Export includes the totals row', type: 'functional', method: 'api' }]
const PASS_TEXT = '<verdict>pass</verdict>\n<findings>\n# AI Review Findings\n\n- [PASS] crit-1: export.csv ends with the totals row\n</findings>'

type Event = Record<string, unknown>
let toolSeq = 0
/** A tool call and its result as stream-json events. */
function tool(name: string, input: Record<string, unknown>, result: string): Event[] {
  const id = `toolu_${++toolSeq}`
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result }] } },
  ]
}

let nextId = 9401100
/** Seeds a routine task under review (a pass would close it with nobody looking). */
function seed(events: Event[], opts: { description?: string; artifact?: string; ownerBot?: string; assignee?: number; text?: string; pr?: { number: number; headSha: string } } = {}): number {
  const id = nextId++
  const sid = `cc-${id}-reviewer`
  getDb().prepare(
    `INSERT INTO objectives (id, title, description, type, status, effort, project, workspace, ai_review_session_id, ai_review_iteration, routine_id, acceptance_criteria, owner_bot, assigned_user_id)
     VALUES (?, ?, ?, 'task', 'ai_review', 'normal', 'operationkit', 'operationkit', ?, 1, 4242, ?, ?, ?)`,
  ).run(id, `obj ${id}`, opts.description ?? 'Build the export.', sid, JSON.stringify(RUBRIC), opts.ownerBot ?? null, opts.assignee ?? null)
  if (opts.assignee != null) {
    getDb().prepare('INSERT INTO objective_assignees (objective_id, user_id) VALUES (?, ?)').run(id, opts.assignee)
  }
  if (opts.pr) {
    getDb().prepare('UPDATE objectives SET pr_url = ?, pr_number = ?, ai_review_head_sha = ? WHERE id = ?')
      .run(`https://github.com/acme-co/widget-app/pull/${opts.pr.number}`, opts.pr.number, opts.pr.headSha, id)
  }
  firstEvents.set(id, events)
  if (opts.artifact !== undefined) {
    const dir = path.join(process.env.CC_OBJECTIVE_MEMORY_ROOT!, String(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'ARTIFACT.md'), opts.artifact)
  }
  writeTranscript(sid, events, opts.text ?? PASS_TEXT)
  return id
}

function writeTranscript(sid: string, events: Event[], text = PASS_TEXT): void {
  fs.writeFileSync(path.join(TMP, `${sid}.jsonl`), [
    ...events,
    { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success' },
  ].map(e => JSON.stringify(e)).join('\n') + '\n')
}

beforeEach(() => {
  spawnReviewer.mockReset()
  spawnReviewer.mockImplementation(async (o: { id: number; ai_review_iteration: number }) => {
    const sid = `cc-${o.id}-reviewer-r${o.ai_review_iteration}`
    writeTranscript(sid, retryTranscripts.get(o.id) ?? firstEvents.get(o.id) ?? [])
    return sid
  })
})

/** The first poll starts the one re-review; the second judges it. */
async function pollThroughRetry(id: number): Promise<void> {
  await pollAIReviewSessions()
  const mid = getDb().prepare('SELECT status, ai_review_session_id, ai_review_iteration FROM objectives WHERE id = ?').get(id) as {
    status: string; ai_review_session_id: string; ai_review_iteration: number
  }
  expect(mid.status).toBe('ai_review')
  expect(mid.ai_review_session_id).toBe(`cc-${id}-reviewer-r2`)
  expect(mid.ai_review_iteration).toBe(2)
  await pollAIReviewSessions()
}

function cardOf(id: number) {
  return getDb().prepare('SELECT status, ai_review_verdict, ai_review_findings, blocked_reason FROM objectives WHERE id = ?').get(id) as {
    status: string; ai_review_verdict: string | null; ai_review_findings: string | null; blocked_reason: string | null
  }
}
/** The newest review row (the re-review is iteration 2). */
function reviewVerdictOf(id: number): string {
  return (getDb().prepare('SELECT verdict FROM objective_reviews WHERE objective_id = ? ORDER BY iteration DESC LIMIT 1').get(id) as { verdict: string }).verdict
}

function expectBlocked(id: number, kind: string) {
  const card = cardOf(id)
  expect(card.ai_review_verdict).toBe('blocked')
  // Parked for another review, never closed — even though a routine task's
  // blocked verdict would normally close it.
  expect(card.status).toBe('review')
  // obj 902852: these fixtures have no owner bot, so the card is the person's:
  // an ordinary blocked verdict (no bot handoff reason) with the reason on it.
  expect(card.blocked_reason).toBeNull()
  expect(card.ai_review_findings).toContain('Verdict recorded as BLOCKED')
  expect(card.ai_review_findings).toContain(kind)
  // The reviewer's own evidence is kept below the note.
  expect(card.ai_review_findings).toContain('totals row')
  expect(reviewVerdictOf(id)).toBe('blocked')
  // obj 902430: handed on only after exactly one retry.
  expect(card.ai_review_findings).toContain('This card needs you')
  expect(card.ai_review_findings).toContain('ask for another AI review')
  expect(spawnReviewer).toHaveBeenCalledTimes(1)
}

describe('a reviewer pass that could not check the work', () => {
  it('card needs ARTIFACT.md and the worker wrote none → blocked', async () => {
    const id = seed([], { description: 'Build the export and write the results to ARTIFACT.md.' })
    await pollThroughRetry(id)
    expectBlocked(id, 'artifact_missing')
  })

  it('#901888: reviewer got "No such file or directory" and drafted the artifact itself → blocked', async () => {
    const p = '/home/operator/ai-workspace/objective-memory/901888/ARTIFACT.md'
    const id = seed([
      ...tool('Bash', { command: `cat ${p}` }, `cat: ${p}: No such file or directory`),
      ...tool('Write', { file_path: '/tmp/ARTIFACT.md', content: '# draft' }, 'File created successfully'),
    ], { artifact: '# Artifact\nExport ships the totals row.' })
    await pollThroughRetry(id)
    expectBlocked(id, 'artifact_unreadable')
    expect(cardOf(id).ai_review_findings).toContain('reviewer_wrote_artifact')
  })

  it('#709939: Playwright failed to start → blocked', async () => {
    const id = seed(tool('mcp__playwright__browser_navigate', { url: 'https://preview.test' },
      "### Error\nError: browserType.launch: Executable doesn't exist at /ms-playwright/chromium/chrome"))
    await pollThroughRetry(id)
    expectBlocked(id, 'browser_unavailable')
  })

  it('test runner missing → blocked', async () => {
    const id = seed(tool('Bash', { command: 'cd app/server && npx vitest run' }, 'sh: 1: vitest: not found'))
    await pollThroughRetry(id)
    expectBlocked(id, 'tests_unavailable')
  })

  it('a pass that really checked the work still closes the card', async () => {
    const id = seed([
      ...tool('Read', { file_path: '/m/ARTIFACT.md' }, '# Artifact\nExport ships the totals row.'),
      ...tool('Bash', { command: 'cd app/server && npx vitest run' }, ' Test Files  2 passed (2)\n Tests  9 passed (9)'),
    ], { description: 'Write the results to ARTIFACT.md.', artifact: '# Artifact\nExport ships the totals row.' })
    await pollAIReviewSessions()
    const card = cardOf(id)
    expect(card.ai_review_verdict).toBe('pass')
    expect(card.status).toBe('done')
    expect(card.blocked_reason).toBeNull()
    expect(reviewVerdictOf(id)).toBe('pass')
  })
})

// obj 902428 — #902416: the reviewer passed citing CI at the graded head, then
// npx fetched a floating vitest that could not run in its sandbox.
describe('green required CI at the graded commit stands in for tests the reviewer could not run', () => {
  const HEAD = 'a08751ad3c0ffee1234567890abcdef012345678'
  const NPX_FAIL = 'npm warn exec The following package was not found and will be installed: vitest@5.1.2\n'
    + "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vite' imported from /home/jailuser/.npm/_npx/1/node_modules/vitest/dist/cli.js"
  const PASS_WITH_UNVERIFIED = '<verdict>pass</verdict>\n<findings>\n# AI Review Findings\n\nUNVERIFIED: tests — vitest could not run in this sandbox (ERR_MODULE_NOT_FOUND)\n- [PASS] crit-1: export.csv ends with the totals row (CI gate green at a08751ad)\n</findings>'

  it('tests cannot run, CI green at the same head SHA → pass stands (not blocked), findings record the CI evidence', async () => {
    ciEvidence.next = { accepted: true, summary: 'required CI green at the graded commit a08751ad3c0f (gate; 16 check(s), none red or pending)' }
    const id = seed(tool('Bash', { command: 'cd app/server && npx vitest run src/x.test.ts' }, NPX_FAIL),
      { text: PASS_WITH_UNVERIFIED, pr: { number: 1053, headSha: HEAD } })
    await pollAIReviewSessions()
    const card = cardOf(id)
    expect(card.ai_review_verdict).toBe('pass')
    expect(card.blocked_reason).toBeNull()
    expect(card.ai_review_findings).not.toContain('Verdict recorded as BLOCKED')
    expect(card.ai_review_findings).toContain('accepted as test evidence')
    expect(card.ai_review_findings).toContain('a08751ad3c0f')
    expect(card.ai_review_findings).toContain('totals row')
    expect(reviewVerdictOf(id)).toBe('pass')
    // The read was for this card, at the commit the review recorded.
    expect(ciEvidence.calls.at(-1)).toEqual({ id, ai_review_head_sha: HEAD })
    // obj 902430's re-review is only for a result that stayed unverifiable.
    expect(spawnReviewer).not.toHaveBeenCalled()
  })

  it('tests cannot run, CI not green at that SHA (red / pending / skipped / moved head) → still blocked as tests_unavailable', async () => {
    ciEvidence.next = { accepted: false, summary: 'CI not accepted as test evidence: required check(s) not green at a08751ad3c0f: gate: pending' }
    const id = seed(tool('Bash', { command: 'cd app/server && npx vitest run' }, NPX_FAIL), { pr: { number: 1054, headSha: HEAD } })
    await pollThroughRetry(id)
    expectBlocked(id, 'tests_unavailable')
    expect(cardOf(id).ai_review_findings).not.toContain('accepted as test evidence')
  })

  it('green CI does not cover a browser that would not start', async () => {
    ciEvidence.next = { accepted: true, summary: 'required CI green at the graded commit a08751ad3c0f (gate)' }
    const id = seed([
      ...tool('Bash', { command: 'npx vitest run' }, NPX_FAIL),
      ...tool('mcp__playwright__browser_navigate', { url: 'https://preview.test' }, "### Error\nError: browserType.launch: Executable doesn't exist"),
    ], { pr: { number: 1055, headSha: HEAD } })
    await pollThroughRetry(id)
    expectBlocked(id, 'browser_unavailable')
    expect(cardOf(id).ai_review_findings).not.toContain('tests_unavailable')
  })

  it('no PR on the card → GitHub is not read and the #901973 block stands', async () => {
    ciEvidence.next = { accepted: true, summary: 'should not be used' }
    const before = ciEvidence.calls.length
    const id = seed(tool('Bash', { command: 'npx vitest run' }, NPX_FAIL))
    await pollThroughRetry(id)
    expectBlocked(id, 'tests_unavailable')
    expect(ciEvidence.calls.length).toBe(before)
  })

  it('the #902416 warn line followed by a vitest run that worked is not a gap at all (GitHub not read)', async () => {
    const before = ciEvidence.calls.length
    const id = seed(tool('Bash', { command: 'npx vitest run' },
      'npm warn exec The following package was not found and will be installed: vitest@5.1.2\n Test Files  2 passed (2)\n      Tests  9 passed (9)'),
      { pr: { number: 1056, headSha: HEAD } })
    await pollAIReviewSessions()
    expect(cardOf(id).ai_review_verdict).toBe('pass')
    expect(ciEvidence.calls.length).toBe(before)
  })
})

// ── obj 902430: retry once, then the owner bot — never a person ─────────────

const TESTS_MISSING = () => tool('Bash', { command: 'cd app/server && npx vitest run' }, 'npm warn exec The following package was not found and will be installed: vitest\nsh: 1: vitest: not found')
const FAIL_TEXT = '<verdict>fail</verdict>\n<findings>\n# AI Review Findings\n\n- [FAIL] crit-1: export.csv has no totals row\n</findings>'

let adminId = 0
function admin(): number {
  if (!adminId) {
    adminId = Number(getDb().prepare(
      "INSERT INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')",
    ).run().lastInsertRowid)
  }
  return adminId
}

function fullCard(id: number) {
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as import('@operationkit/shared').Objective
}
function needState(c: import('@operationkit/shared').Objective) {
  return { status: c.status, has_blockers: Number(c.has_blockers), ai_review_verdict: c.ai_review_verdict, blocked_reason: c.blocked_reason, needs_secret: null }
}
function activityKinds(id: number): string[] {
  return (getDb().prepare("SELECT json_extract(metadata, '$.kind') AS k FROM activity_log WHERE objective_id = ? ORDER BY id").all(id) as { k: string | null }[])
    .map(r => r.k ?? '')
}

describe('obj 902430: an unverifiable review is retried once, then handed to the owner bot', () => {
  it('first unverifiable result starts exactly one automatic re-review (same head, no loop)', async () => {
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev', assignee: admin() })
    await pollAIReviewSessions()
    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    const mid = fullCard(id)
    expect(mid.status).toBe('ai_review')
    expect(mid.ai_review_session_id).toBe(`cc-${id}-reviewer-r2`)
    expect(mid.ai_review_verdict).toBeNull()
    expect(activityKinds(id)).toEqual(['unverifiable_review_retry'])

    // The re-review is unverifiable again → handed off, never retried a second time.
    await pollAIReviewSessions()
    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    // More polls change nothing: no reviewer is running and nothing respawns.
    await pollAIReviewSessions()
    await pollAIReviewSessions()
    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    expect(activityKinds(id).filter(k => k === 'unverifiable_review_retry')).toHaveLength(1)
  })

  it('second unverifiable result: owner bot owns it, needs_human false, note stored, admin not assigned', async () => {
    const a = admin()
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev', assignee: a })
    await pollThroughRetry(id)

    const card = fullCard(id)
    expect(card.status).toBe('review')
    expect(card.ai_review_verdict).toBe('blocked')
    expect(card.blocked_reason).toBe('reviewer-unverifiable')
    // Nobody was (re)assigned: the assignee is exactly what it was, and it is
    // not who the card belongs to now.
    expect(card.assigned_user_id).toBe(a)

    const owner = mapObjective(card).current_owner!
    expect(owner.kind).not.toBe('human')
    expect(owner.bot).toBe('Operation Kit Dev')
    expect(owner.needs_human).toBe(false)
    expect(owner.humans).toEqual([])
    expect(owner.label).not.toBe('admin')
    expect(owner.handed_off_from_bot).toBeNull()

    // The note asking for an independent review: on the card's findings and its activity line.
    expect(card.ai_review_findings).toContain('Handed back to its owner bot, Operation Kit Dev, for an independent review')
    expect(card.ai_review_findings).toContain('not to a person')
    const handoff = getDb().prepare(
      "SELECT title, detail, metadata FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'unverifiable_review_handoff'",
    ).get(id) as { title: string; detail: string; metadata: string }
    expect(handoff.title).toBe('Independent review requested from Operation Kit Dev')
    expect(handoff.detail).toContain('Do an independent review yourself')
    expect(JSON.parse(handoff.metadata)).toMatchObject({ owner_bot: 'Operation Kit Dev', cause: 'retry_spent', needs_human: false })

    // Not in Needs you: the review stage is the bot's, and no needs-you reason fires.
    const stageInput = { status: card.status, session_id: card.session_id, ai_review_verdict: card.ai_review_verdict, blocked_reason: card.blocked_reason, has_pr: false }
    expect(reviewStageOf(stageInput)).toBe('bot_review')
    expect(needsYouReasons({ ...stageInput, spent_usd: 0, ceiling_usd: null })).toEqual([])
    // The owner bot's wake asks it for the independent review, not for a Operator decision.
    const need = classifyNeed(needState(card))!
    expect(need.category).toBe('waiting_on_agent')
    expect(need.why).toContain('independent review')
    expect(need.why).not.toMatch(/Operator/)
  })

  it('the handoff reason clears once the card goes back to work (no stale bot ownership later)', async () => {
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev' })
    await pollThroughRetry(id)
    expect(fullCard(id).blocked_reason).toBe('reviewer-unverifiable')
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    expect(fullCard(id).blocked_reason).toBeNull()
    // A later blocked verdict from another path (here: a spend-style park) is the person's again.
    getDb().prepare("UPDATE objectives SET status = 'review', ai_review_verdict = 'blocked' WHERE id = ?").run(id)
    expect(mapObjective(fullCard(id)).current_owner!.needs_human).toBe(true)
  })

  // obj 902852: before, this card was `needs_human: false` and Unassigned, so
  // nobody was ever woken for it and it sat in review unseen (the dead end).
  it('card with no owner bot: it is the person\'s, in Needs you, with the reason and the next step', async () => {
    const a = admin()
    const id = seed(TESTS_MISSING(), { assignee: a })
    await pollThroughRetry(id)

    const card = fullCard(id)
    expect(card.status).toBe('review')
    expect(card.ai_review_verdict).toBe('blocked') // still not a pass, still not closed
    expect(card.blocked_reason).toBeNull()
    expect(card.assigned_user_id).toBe(a)
    const owner = mapObjective(card).current_owner!
    expect(owner.kind).toBe('human')
    expect(owner.needs_human).toBe(true)
    expect(owner.humans).toEqual(['admin'])
    expect(card.ai_review_findings).toContain('This card needs you')
    expect(card.ai_review_findings).toContain('no owner agent')
    const stageInput = { status: card.status, session_id: card.session_id, ai_review_verdict: card.ai_review_verdict, blocked_reason: card.blocked_reason, has_pr: false }
    expect(reviewStageOf(stageInput)).toBe('review_escalated')
    expect(needsYouReasons({ ...stageInput, spent_usd: 0, ceiling_usd: null })).not.toEqual([])
    const handoff = getDb().prepare(
      "SELECT title, metadata FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'unverifiable_review_handoff'",
    ).get(id) as { title: string; metadata: string }
    expect(handoff.title).toBe('AI review could not check this card: it needs you')
    expect(JSON.parse(handoff.metadata)).toMatchObject({ owner_bot: null, needs_human: true })
  })

  it.each([['owner bot', 'Operation Kit Dev'], ['no owner bot', undefined]])(
    'way forward (%s): another AI review may be asked for on the same commit, a real reviewer runs, nothing passes by itself',
    async (_label, ownerBot) => {
      const { requestAiReview, recheckKindFor, RECHECK_REQUEST_CAP } = await import('./ai-review-backfill.js')
      const HEAD_SHA = 'c'.repeat(40)
      const id = seed(TESTS_MISSING(), { ownerBot })
      await pollThroughRetry(id)
      // The card has a pull request whose head is the commit the review read (a
      // scheduled-task run is refused for other reasons, so this one is not one).
      getDb().prepare('UPDATE objectives SET routine_id = NULL, pr_number = ?, pr_url = ?, ai_review_head_sha = ? WHERE id = ?')
        .run(1200 + (ownerBot ? 1 : 2), `https://github.com/acme-co/widget-app/pull/${1200 + (ownerBot ? 1 : 2)}`, HEAD_SHA, id)
      const parked = fullCard(id)
      expect(parked).toMatchObject({ status: 'review', ai_review_verdict: 'blocked' })
      expect(recheckKindFor(getDb(), parked as never)).toBe('reviewer_unverifiable')

      const deps = { spawnReviewer: async () => `cc-${id}-recheck`, prHead: async () => HEAD_SHA, prState: async () => 'OPEN', headExec: async () => '' }
      // The card sits at the bounce cap (2 rounds) because of the two unverifiable rounds; a capped caller is still let through.
      const r = await requestAiReview(getDb(), id, deps, { requestedBy: 'bot:operation-kit-dev', maxIteration: 2 })
      expect(r).toMatchObject({ ok: true, recheck: { kind: 'reviewer_unverifiable', verdict: 'blocked' }, iteration: 3 })
      const after = fullCard(id)
      // A reviewer is running: no verdict, not done, not passed.
      expect(after).toMatchObject({ status: 'ai_review', ai_review_verdict: null, ai_review_session_id: `cc-${id}-recheck` })

      // The repeat reviews of one commit are capped for a bot or key.
      getDb().prepare("UPDATE objectives SET status = 'review', ai_review_verdict = 'blocked', blocked_reason = 'reviewer-unverifiable', ai_review_head_sha = ? WHERE id = ?").run(HEAD_SHA, id)
      const second = await requestAiReview(getDb(), id, { ...deps, spawnReviewer: async () => `cc-${id}-recheck2` }, { requestedBy: 'bot:operation-kit-dev', maxIteration: 2 })
      expect(second.ok).toBe(true)
      getDb().prepare("UPDATE objectives SET status = 'review', ai_review_verdict = 'blocked', blocked_reason = 'reviewer-unverifiable', ai_review_head_sha = ? WHERE id = ?").run(HEAD_SHA, id)
      const third = await requestAiReview(getDb(), id, deps, { requestedBy: 'bot:operation-kit-dev', maxIteration: 2 })
      expect(third).toMatchObject({ ok: false, code: 'recheck_cap' })
      expect(RECHECK_REQUEST_CAP).toBe(2)
      // A person (no cap passed) is not held to it.
      expect((await requestAiReview(getDb(), id, deps, { dryRun: true })).ok).toBe(true)
    },
  )

  it('an ordinary blocked verdict on the same commit is still refused (same_head): only the unverifiable one is a recheck', async () => {
    const { requestAiReview } = await import('./ai-review-backfill.js')
    const HEAD_SHA = 'd'.repeat(40)
    const id = seed([], { pr: { number: 1210, headSha: HEAD_SHA } })
    getDb().prepare("UPDATE objectives SET routine_id = NULL, status = 'review', ai_review_verdict = 'blocked', blocked_reason = NULL, ai_review_head_sha = ? WHERE id = ?").run(HEAD_SHA, id)
    const r = await requestAiReview(getDb(), id, { spawnReviewer: async () => 'never', prHead: async () => HEAD_SHA, prState: async () => 'OPEN' })
    expect(r).toMatchObject({ ok: false, code: 'same_head' })
  })

  it('the re-review cannot start → handed to the owner bot at once (no second attempt)', async () => {
    spawnReviewer.mockRejectedValue(new Error('no seat free'))
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev' })
    await pollAIReviewSessions()
    expect(spawnReviewer).toHaveBeenCalledTimes(1)
    const card = fullCard(id)
    expect(card.status).toBe('review')
    expect(card.blocked_reason).toBe('reviewer-unverifiable')
    expect(card.ai_review_findings).toContain('The automatic re-review did not start (reviewer did not start: no seat free)')
    expect(mapObjective(card).current_owner!.needs_human).toBe(false)
  })

  it('the re-review checks the work and passes → the card closes as a normal pass', async () => {
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev' })
    retryTranscripts.set(id, tool('Bash', { command: 'cd app/server && npx vitest run' }, ' Test Files  2 passed (2)\n Tests  9 passed (9)'))
    await pollThroughRetry(id)
    const card = fullCard(id)
    expect(card.ai_review_verdict).toBe('pass')
    expect(card.status).toBe('done')
    expect(card.blocked_reason).toBeNull()
  })

  it('a genuine fail is not retried or rerouted (regression)', async () => {
    const a = admin()
    const id = seed(TESTS_MISSING(), { ownerBot: 'Operation Kit Dev', assignee: a, text: FAIL_TEXT })
    await pollAIReviewSessions()
    expect(spawnReviewer).not.toHaveBeenCalled()
    const card = fullCard(id)
    expect(card.ai_review_verdict).toBe('fail')
    expect(card.status).toBe('review') // no worker session to bounce to: unchanged handling
    expect(card.blocked_reason).toBeNull()
    expect(card.ai_review_findings).not.toContain('independent review')
    expect(activityKinds(id)).not.toContain('unverifiable_review_retry')
    expect(activityKinds(id)).not.toContain('unverifiable_review_handoff')
    // The fail parks with the person exactly as before this card.
    const owner = mapObjective(card).current_owner!
    expect(owner.needs_human).toBe(true)
    expect(owner.kind).toBe('human')
    expect(classifyNeed(needState(card))!.kind).toBe('failed_review')
  })
})
