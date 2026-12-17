// obj 902838 — a review card whose PR is merged AND contained in the live commit
// closes as done; a starred card, one with an open decision, a merge that is
// not live yet, a fail verdict and another repo's PR are left alone.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-merged-live-close-'))
process.env.JWT_SECRET = 'test-secret-merged-live-close-xxx'
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { initDb, getDb } = await import('../db/index.js')
const { raiseDecision } = await import('./decisions.js')
const { closeMergedLiveReviewCards, mergedLiveCandidates, resetMergedLiveClose, liveContains } = await import('./merged-live-close.js')

const REPO = 'acme/app'
const LIVE = 'f'.repeat(40)
const MERGED_LIVE = '1'.repeat(40) // contained in LIVE
const MERGED_NOT_LIVE = '2'.repeat(40) // merged after the live commit

/** GitHub as a table: PR number → state + merge commit; compare answers by the merge sha. */
const prs = new Map<number, { state: string; merge: string | null }>()
const ghCalls: string[][] = []
async function gh(args: string[]): Promise<string> {
  ghCalls.push(args)
  if (args[0] === 'pr' && args[1] === 'view') {
    const p = prs.get(Number(args[2]))
    if (!p) throw new Error('not found')
    return JSON.stringify({ state: p.state, mergeCommit: p.merge ? { oid: p.merge } : null })
  }
  if (args[0] === 'api' && args[1].startsWith(`repos/${REPO}/compare/`)) {
    const merge = args[1].split('/compare/')[1].split('...')[0]
    return JSON.stringify({ status: merge === MERGED_LIVE ? 'ahead' : 'behind' })
  }
  throw new Error(`unexpected gh ${args.join(' ')}`)
}

function card(pr: number, opts: { repo?: string; status?: string; verdict?: string | null; strategy?: boolean } = {}): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, workspace, status, type, category, pr_number, pr_url, ai_review_verdict, is_strategy, updated_at)
     VALUES (?, 'operationkit', ?, 'task', 'general', ?, ?, ?, ?, datetime('now'))`,
  ).run(`Card for PR ${pr}`, opts.status ?? 'review', pr, `https://github.com/${opts.repo ?? REPO}/pull/${pr}`, opts.verdict ?? 'pass', opts.strategy ? 1 : 0).lastInsertRowid)
}

const closed: number[] = []
const close = async (id: number) => {
  closed.push(id)
  getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(id)
  return { ok: true }
}
const run = () => closeMergedLiveReviewCards(getDb(), { gh, repo: REPO, liveSha: LIVE, close, reserved: [] })
const status = (id: number) => (getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as { status: string }).status

beforeAll(() => {
  initDb()
  getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('operator', 'x', 'admin')").run()
})
afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => {
  getDb().prepare('DELETE FROM decisions').run()
  getDb().prepare('DELETE FROM objectives').run()
  prs.clear()
  ghCalls.length = 0
  closed.length = 0
  resetMergedLiveClose()
})

describe('closeMergedLiveReviewCards', () => {
  it('closes a review card whose merged PR is in the live commit, and writes a card line', async () => {
    prs.set(10, { state: 'MERGED', merge: MERGED_LIVE })
    const id = card(10)
    const out = await run()
    expect(out).toEqual([{ objectiveId: id, outcome: 'closed', reason: 'PR #10 merged and live' }])
    expect(status(id)).toBe('done')
    const line = getDb().prepare("SELECT metadata FROM activity_log WHERE objective_id = ? ORDER BY id DESC LIMIT 1").get(id) as { metadata: string }
    expect(JSON.parse(line.metadata)).toMatchObject({ kind: 'merged_live_close', pr_number: 10, merge_sha: MERGED_LIVE, live_sha: LIVE })
  })

  it('never closes a card with an open decision', async () => {
    prs.set(11, { state: 'MERGED', merge: MERGED_LIVE })
    const id = card(11)
    const r = raiseDecision(getDb(), {
      objective_id: id, workspace: 'operationkit', source: 'worker', agent_slug: null,
      // The guard is about any OPEN decision; skip the raise policy so the
      // ask is stored open whatever the decision-rules settings say.
      skipPolicy: true,
      briefing: {
        context: 'The PR merged; one follow-up is open.', question: 'Should we deploy the follow-up fix to production today?',
        options: [{ key: 'A', label: 'Close', pros: ['Clean'], cons: ['None'], next: 'Closed.' }, { key: 'B', label: 'Keep', pros: ['Safe'], cons: ['Noise'], next: 'Kept.' }],
        recommended: 'A', recommended_why: 'Merged.',
      },
    })
    expect(r.ok).toBe(true)
    const open = getDb().prepare("SELECT COUNT(*) AS n FROM decisions WHERE objective_id = ? AND state = 'open'").get(id) as { n: number }
    expect(open.n).toBe(1)
    expect(mergedLiveCandidates(getDb(), REPO)).toEqual([])
    expect(await run()).toEqual([])
    expect(status(id)).toBe('review')
    expect(ghCalls).toEqual([])
  })

  it('never closes a starred card (when the board has a starred column)', async () => {
    const cols = (getDb().prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>).map(c => c.name)
    if (!cols.includes('starred')) getDb().exec('ALTER TABLE objectives ADD COLUMN starred INTEGER')
    prs.set(12, { state: 'MERGED', merge: MERGED_LIVE })
    const id = card(12)
    getDb().prepare('UPDATE objectives SET starred = 1 WHERE id = ?').run(id)
    expect(await run()).toEqual([])
    expect(status(id)).toBe('review')
    getDb().prepare('UPDATE objectives SET starred = 0 WHERE id = ?').run(id)
    expect((await run())[0]).toMatchObject({ objectiveId: id, outcome: 'closed' })
  })

  it('leaves a merge that is not live yet, an open PR, a fail verdict, a strategy, a non-review card and another repo alone', async () => {
    prs.set(20, { state: 'MERGED', merge: MERGED_NOT_LIVE })
    prs.set(21, { state: 'OPEN', merge: null })
    prs.set(22, { state: 'MERGED', merge: MERGED_LIVE })
    prs.set(23, { state: 'MERGED', merge: MERGED_LIVE })
    prs.set(24, { state: 'MERGED', merge: MERGED_LIVE })
    prs.set(25, { state: 'MERGED', merge: MERGED_LIVE })
    const notLive = card(20)
    const open = card(21)
    const failed = card(22, { verdict: 'fail' })
    const strategy = card(23, { strategy: true })
    const working = card(24, { status: 'working' })
    const other = card(25, { repo: 'acme/other' })
    const out = await run()
    expect(out.find(r => r.objectiveId === notLive)).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('not live yet') })
    expect(out.find(r => r.objectiveId === open)).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('not merged') })
    expect(out.find(r => r.objectiveId === failed)).toMatchObject({ outcome: 'skipped', reason: 'latest AI review is fail' })
    expect(closed).toEqual([])
    for (const id of [notLive, open, failed, strategy, working, other]) expect(status(id)).not.toBe('done')
  })

  it('does nothing without a known live commit, a repo, or with the kill switch', async () => {
    prs.set(30, { state: 'MERGED', merge: MERGED_LIVE })
    const id = card(30)
    expect(await closeMergedLiveReviewCards(getDb(), { gh, repo: REPO, liveSha: null, close })).toEqual([])
    expect(await closeMergedLiveReviewCards(getDb(), { gh, repo: '', liveSha: LIVE, close })).toEqual([])
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('merged_live_close_enabled', '0')").run()
    expect(await run()).toEqual([])
    getDb().prepare("DELETE FROM settings WHERE key = 'merged_live_close_enabled'").run()
    expect(status(id)).toBe('review')
    expect(ghCalls).toEqual([])
  })

  it('asks GitHub about a card at most once per recheck window', async () => {
    prs.set(40, { state: 'MERGED', merge: MERGED_NOT_LIVE })
    card(40)
    await run()
    const n = ghCalls.length
    await run()
    expect(ghCalls.length).toBe(n)
  })

  it('the real close goes through the status handler, so every completion gate still applies', async () => {
    // No GitHub in this test: the handler's CI-green gate cannot read the PR, so it
    // holds the card for a person. The sweep reports that and changes nothing.
    prs.set(50, { state: 'MERGED', merge: MERGED_LIVE })
    const id = card(50)
    const out = await closeMergedLiveReviewCards(getDb(), { gh, repo: REPO, liveSha: LIVE, reserved: [] })
    expect(out).toEqual([{ objectiveId: id, outcome: 'refused', reason: expect.stringContaining('CI-green gate') }])
    expect(status(id)).toBe('review')
  })

  it('an unreadable compare is never read as live', async () => {
    expect(await liveContains(async () => { throw new Error('502') }, REPO, MERGED_LIVE, LIVE)).toBe(false)
    expect(await liveContains(gh, REPO, LIVE, LIVE)).toBe(true)
  })
})
