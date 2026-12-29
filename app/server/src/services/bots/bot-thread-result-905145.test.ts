/**
 * obj 905145 — the "job finished" chat message states the card's REAL result.
 *
 * Before: `buildThreadBody` looked only at `objectives.last_session_summary`.
 * A card stopped by its time limit and then closed by sign-off has no summary,
 * so the chat said "reached done but reported NO output" although the card's
 * pull request had merged and a continuation card had passed review (cards
 * #904926, #904930, #904932, #904934).
 *
 * Driven against a real migrated SQLite database and the real delivery tick.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-thread-result-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-905145'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
process.env.KNOWLEDGE_BASE_DIR = path.join(TMP, 'kb')

vi.mock('../../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('../notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))

const { getDb, initDb } = await import('../../db/index.js')
const { createBotJob } = await import('./bot-jobs.js')
const { enqueueBotThreadDeliveries, runBotThreadDeliveryTick, buildThreadBody, resolveCardResult } = await import('./bot-thread-delivery.js')
const { answeredByMeta } = await import('../decision-delivery.js')
const { withAnsweredBy } = await import('../agent-chat/engine.js')

const PERSON = 9051
const WS = 'operationkit'
const AGENT = 'operation-kit'
const PR_URL = 'https://github.com/your-org/operationkit/pull/1277'

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'thread-result-person', 'x', 'member')").run(PERSON)
  db.prepare('INSERT OR IGNORE INTO user_workspaces (user_id, workspace) VALUES (?, ?)').run(PERSON, WS)
  enqueueBotThreadDeliveries(db) // anchor the cursor: only later events are delivered
})

afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

let seq = 0
function fileJob(title: string): number {
  const r = createBotJob(getDb(), {
    userId: PERSON,
    agentSlug: AGENT,
    ownerBot: 'Operation Kit',
    workspace: WS,
    title: `${title} ${++seq}-${Date.now()}`,
    description: 'PR only.',
    idempotencyKey: `idem-905145-${seq}-${Date.now()}`,
  })
  if (!r.ok) throw new Error(`could not file the test job: ${r.error}`)
  return r.objectiveId
}

function finish(objectiveId: number, from: string): void {
  const db = getDb()
  db.prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(objectiveId)
  db.prepare("INSERT INTO objective_events (objective_id, workspace, kind, from_value, to_value) VALUES (?, ?, 'status', ?, 'done')").run(objectiveId, WS, from)
}

function messageFor(objectiveId: number): string {
  const rows = getDb()
    .prepare("SELECT content, meta FROM agent_chat_messages WHERE user_id = ? AND agent_slug = ? AND role = 'assistant' ORDER BY id")
    .all(PERSON, AGENT) as { content: string; meta: string | null }[]
  const mine = rows.filter(r => (r.meta ?? '').includes(`"bot_job":${objectiveId}`))
  expect(mine).toHaveLength(1)
  return mine[0].content
}

describe('obj 905145 — a done card is reported with its real result', () => {
  it('c1: closed by sign-off after a time-limit stop, with a merged PR and a continuation card that passed review: names the PR and the result, no "reported NO output"', () => {
    const db = getDb()
    const id = fileJob('Trust table')
    // The run was ended by the time limit: no summary was ever written.
    db.prepare("UPDATE objectives SET status = 'review', last_session_summary = NULL, last_end_reason = 'time_limit', pr_url = ?, pr_number = 1277 WHERE id = ?").run(PR_URL, id)
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'your-org/operationkit', 1277, ?, 'merged')").run(id, PR_URL)
    // The continuation card that finished the work and passed review.
    const cont = Number(
      db.prepare(
        `INSERT INTO objectives (title, description, workspace, type, status, created_by, parent_id, last_session_summary, ai_review_verdict)
         VALUES ('Finish the trust table', '', ?, 'task', 'done', ?, ?, 'Style checks, server tests and screenshots are done. CI is green on PR 1277.', 'pass')`,
      ).run(WS, PERSON, id).lastInsertRowid,
    )
    // The owner signs the card off.
    finish(id, 'review')
    runBotThreadDeliveryTick(db)

    const body = messageFor(id)
    expect(body).not.toMatch(/reported NO output/)
    expect(body).not.toMatch(/Nothing was produced/)
    expect(body).toMatch(/^Your job finished — card #/)
    expect(body).toContain('Pull request #1277 is merged.')
    expect(body).toContain(`[card #${cont}](`)
    expect(body).toContain('"Finish the trust table", which finished and passed review.')
    expect(body).toContain('Style checks, server tests and screenshots are done. CI is green on PR 1277.')
    expect(body).toContain(`[Open pull request](${PR_URL})`)
    expect(body).toMatch(new RegExp(`\\[Open card #${id}\\]\\(https?://`))
  })

  it('c1: a merged PR alone (no summary, no continuation) is a result', () => {
    const db = getDb()
    const id = fileJob('PR only')
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'your-org/operationkit', 1278, 'https://github.com/your-org/operationkit/pull/1278', 'merged')").run(id)
    finish(id, 'review')
    runBotThreadDeliveryTick(db)
    const body = messageFor(id)
    expect(body).not.toMatch(/reported NO output/)
    expect(body).toContain('Pull request #1278 is merged.')
    expect(body).toContain('[Open pull request](https://github.com/your-org/operationkit/pull/1278)')
  })

  it('c1: a continuation found through the same pull request (not a child card) counts too', () => {
    const db = getDb()
    const id = fileJob('Same PR')
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'your-org/operationkit', 1290, 'https://github.com/your-org/operationkit/pull/1290', 'open')").run(id)
    const cont = Number(
      db.prepare("INSERT INTO objectives (title, description, workspace, type, status, created_by, last_session_summary, ai_review_verdict) VALUES ('Carry on PR 1290', '', ?, 'task', 'done', ?, 'Finished.', 'pass')").run(WS, PERSON).lastInsertRowid,
    )
    db.prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, 'your-org/operationkit', 1290, 'https://github.com/your-org/operationkit/pull/1290', 'open')").run(cont)
    const result = resolveCardResult(db, { objective_id: id }, { hasArtifact: () => false })
    expect(result.continuation?.id).toBe(cont)
    expect(result.continuation?.ai_review_verdict).toBe('pass')
  })

  it('c2: no result text, no PR, no artifact and no continuation still gets the no-output warning', () => {
    const db = getDb()
    const id = fileJob('Silent job')
    db.prepare('UPDATE objectives SET last_session_summary = NULL, pr_url = NULL, pr_number = NULL, branch_name = NULL WHERE id = ?').run(id)
    const result = resolveCardResult(db, { objective_id: id })
    expect(result).toEqual({ pr: null, continuation: null, hasArtifact: false })
    finish(id, 'working')
    runBotThreadDeliveryTick(db)
    const body = messageFor(id)
    expect(body).toMatch(/reached done but reported NO output\. Nothing was produced to show you\./)
    expect(body).not.toMatch(/Your job finished/)
    // The standing rule: never "open the card" without a tappable link.
    expect(body).not.toMatch(/open the card/i)
    expect(body).toMatch(new RegExp(`\\[Open card #${id}\\]\\(https?://`))
  })

  it('c2: the pure builder keeps the warning with an empty result and drops it for an artifact', () => {
    const row = { objective_id: 7, title: 'Silent job', status: 'done', pr_url: null, summary: null }
    expect(buildThreadBody('completed', row)).toMatch(/reported NO output/)
    expect(buildThreadBody('completed', row, { pr: null, continuation: null, hasArtifact: true })).not.toMatch(/reported NO output/)
  })
})

describe('obj 905145 — who answered a decision', () => {
  it('the name on the decision record goes into the chat line; no record = no field', () => {
    expect(answeredByMeta({ decided_by: 'operator' })).toEqual({ answered_by: 'operator' })
    expect(answeredByMeta({ decided_by: 'operator via key Grok: Assistant' })).toEqual({ answered_by: 'operator via key Grok: Assistant' })
    expect(answeredByMeta({ decided_by: null })).toEqual({})
    expect(answeredByMeta({ decided_by: '   ' })).toEqual({})
  })

  it('a decision line stored before the name was saved gets it from decisions.decided_by at read time', () => {
    const row = (id: number, decisionId: number) => ({
      id, role: 'assistant' as const, content: `Decision #${decisionId} answered: Merge it\nmore`, provider: null, model: null, tool_name: null,
      meta: { kind: 'decision_delivered', decision_id: decisionId }, images: [], created_at: '2026-12-27 00:00:00',
    })
    const fake = { prepare: () => ({ all: () => [{ id: 11, decided_by: 'operator' }, { id: 12, decided_by: null }] }) }
    const out = withAnsweredBy([row(1, 11), row(2, 12)] as never, fake as never)
    expect(out[0].meta?.answered_by).toBe('operator')
    expect(out[1].meta?.answered_by).toBeUndefined()
  })
})
