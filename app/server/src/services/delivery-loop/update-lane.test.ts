/**
 * obj 905436 (loop L-95) — the sweep brings only ONE behind PR per repo up to
 * date with main at a time: the next in line.
 *  - three eligible BEHIND PRs: one sweep calls update-branch on exactly one
 *    (the oldest card); the other two wait as `queued_behind`, untouched;
 *  - while that PR's CI runs, later sweeps update nothing;
 *  - after it merges, the next sweep updates the next one, and only that one;
 *  - a PR with a hold label, a card with merge_hold and a PR with red CI are
 *    never updated, and never block the PRs behind them;
 *  - the Dev bot's merge queue wins: while it has a head PR, the loop never
 *    updates a different PR;
 *  - a one-card kick never updates a branch.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import os from 'os'
import path from 'path'

process.env.DB_PATH = path.join(os.tmpdir(), `cc-delivery-loop-lane-${process.pid}-${Date.now()}.db`)

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
vi.mock('../agent-chat/engine.js', () => ({ findAgent: () => null }))
vi.mock('../agent-chat/sidebar-live.js', () => ({ notifyBotMessage: () => undefined }))

const { initDb, getDb } = await import('../../db/index.js')
const m = await import('./merge.js')
const rv = await import('./review.js')
const { runDeliveryLoopSweep } = await import('./sweep.js')
import type { BackendResult } from '../llm-gateway/claude-cli-backend.js'

const REPO = 'your-org/operationkit'
const sha = (n: number, gen = 0) => (n.toString(16) + gen.toString(16)).padStart(40, 'a')

interface FakePr { mergeState: string; ci: 'green' | 'pending' | 'red'; hold?: boolean; state?: string; gen: number }

function fakeGh(prs: Record<number, FakePr>) {
  const updates: number[] = []
  const merges: number[] = []
  const exec = async (_file: string, args: string[]) => {
    const a = args.join(' ')
    if (a.includes('/rules/branches/')) return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
    const n = Number(args[0] === 'pr' ? args[2] : (/\/pulls\/(\d+)/.exec(a)?.[1] ?? NaN))
    const pr = prs[n]
    if (!pr) throw new Error(`unexpected gh ${a}`)
    const head = sha(n, pr.gen)
    if (a.includes('update-branch')) {
      if (!a.includes(`expected_head_sha=${head}`)) throw new Error('update-branch not pinned to the head read')
      updates.push(n)
      // GitHub merges main into the branch: a new head, CI starts again.
      pr.gen++; pr.ci = 'pending'; pr.mergeState = 'BLOCKED'
      return '{}'
    }
    const gate = pr.ci === 'green' ? { status: 'COMPLETED', conclusion: 'SUCCESS' } : pr.ci === 'red' ? { status: 'COMPLETED', conclusion: 'FAILURE' } : { status: 'IN_PROGRESS', conclusion: '' }
    if (a.includes('--json number,url,headRefOid')) {
      return JSON.stringify({ number: n, url: `https://github.com/${REPO}/pull/${n}`, headRefOid: head, baseRefName: 'main', state: pr.state ?? 'OPEN', statusCheckRollup: [{ name: 'gate', ...gate }] })
    }
    if (a.includes('--json state,mergeStateStatus,labels')) return JSON.stringify({ state: pr.state ?? 'OPEN', mergeStateStatus: pr.mergeState, labels: pr.hold ? [{ name: 'hold' }] : [], isDraft: false, baseRefName: 'main', headRefOid: head })
    if (a.includes('--json labels')) return JSON.stringify({ labels: pr.hold ? [{ name: 'hold' }] : [] })
    if (args[0] === 'pr' && args[1] === 'edit') { pr.hold = true; return '' }
    if (a.includes('/files?')) return JSON.stringify([{ filename: 'app/server/src/x.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }])
    if (a.startsWith('pr merge')) { merges.push(n); pr.state = 'MERGED'; return '' }
    if (a.includes('--json state,mergeCommit')) return JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) } })
    throw new Error(`unexpected gh ${a}`)
  }
  return { exec, updates, merges }
}

function card(id: number, pr: number, over: { merge_hold?: boolean } = {}): void {
  getDb().prepare(`INSERT INTO objectives (id, title, description, status, type, workspace, project, pr_url, pr_number, ai_review_verdict)
    VALUES (?, 'Fix x', 'small fix', 'review', 'task', 'ops', 'operationkit', ?, ?, 'pass')`).run(id, `https://github.com/${REPO}/pull/${pr}`, pr)
  if (over.merge_hold) getDb().prepare('UPDATE objectives SET merge_hold = 1 WHERE id = ?').run(id)
}
const sweep = (exec: ReturnType<typeof fakeGh>['exec'], onlyCardId?: number) => runDeliveryLoopSweep({ exec, skipDeploy: true, skipCleanup: true, onlyCardId })
const byPr = (r: Awaited<ReturnType<typeof sweep>>) => Object.fromEntries(r.cards.map(c => [c.pr_number, `${c.outcome}/${c.code}`]))

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("UPDATE settings SET value = '1' WHERE key = 'delivery_loop_enabled'").run()
  db.prepare("UPDATE settings SET value = 'ops' WHERE key = 'delivery_loop_workspaces'").run()
  rv.setDeliveryLoopReviewBackendForTests(async () => ({ text: '{"verdict":"PASS","reasons":["fine"]}', usage: { inputTokens: 0, outputTokens: 0 }, stopReason: null, slot: 's', costUsd: 0, ttftMs: null, attempts: 1 }) as unknown as BackendResult)
})
afterEach(() => {
  const db = getDb()
  db.prepare("UPDATE objectives SET status = 'done' WHERE status = 'review'").run()
  db.prepare("UPDATE dev_ops_pending_merges SET status = 'failed' WHERE status = 'waiting'").run()
})

describe('createUpdateLane (pure)', () => {
  it('the first card on its way to a merge takes the place; skipped, refused and queued cards never do', () => {
    const lane = m.createUpdateLane()
    expect(lane.blocked(REPO, 3)).toBeNull()
    lane.note({ outcome: 'skipped', code: 'merge_held', repo: REPO, pr_number: 1 })
    lane.note({ outcome: 'refused', code: 'pr_on_hold', repo: REPO, pr_number: 2 })
    lane.note({ outcome: 'waiting', code: m.QUEUED_BEHIND_CODE, repo: REPO, pr_number: 2 })
    expect(lane.blocked(REPO, 3)).toBeNull()
    lane.note({ outcome: 'updated', code: 'behind', repo: REPO, pr_number: 3 })
    lane.note({ outcome: 'waiting', code: 'ci_pending', repo: REPO, pr_number: 4 })
    expect(lane.blocked(REPO, 3)).toBeNull()
    expect(lane.blocked(REPO.toLowerCase(), 4)).toMatch(/PR #3 is next in line/)
    expect(lane.blocked('other/repo', 4)).toBeNull()
  })
  it('the Dev merge queue head wins over the sweep order; a closed lane updates nothing', () => {
    const lane = m.createUpdateLane({ devQueueHead: repo => (repo === REPO ? 7 : null) })
    expect(lane.blocked(REPO, 5)).toMatch(/PR #7 is at the front of the merge queue/)
    expect(lane.blocked(REPO, 7)).toBeNull()
    expect(m.createUpdateLane({ closed: 'full sweep only' }).blocked(REPO, 7)).toBe('full sweep only')
  })
})

describe('the sweep updates one behind PR at a time (obj 905436)', () => {
  it('three eligible BEHIND PRs: one update per tick, the next only after the first merged; held PRs never', async () => {
    const behind = (): FakePr => ({ mergeState: 'BEHIND', ci: 'green', gen: 0 })
    const prs: Record<number, FakePr> = {
      14: { ...behind(), hold: true }, // hold label on the PR
      15: behind(), //                    card carries merge_hold
      16: { ...behind(), ci: 'red' }, //  red CI
      11: behind(), 12: behind(), 13: behind(),
    }
    // The never-eligible cards are the OLDEST, so they would be first in line if they counted.
    card(1001, 14); card(1002, 15, { merge_hold: true }); card(1003, 16)
    card(1011, 11); card(1012, 12); card(1013, 13)
    const gh = fakeGh(prs)

    // Tick 1: exactly one update-branch, on the oldest eligible card's PR.
    const t1 = await sweep(gh.exec)
    expect(gh.updates).toEqual([11])
    expect(byPr(t1)).toEqual({
      14: 'refused/pr_on_hold', 15: 'skipped/merge_held', 16: 'refused/ci_not_green',
      11: 'updated/behind', 12: 'waiting/queued_behind', 13: 'waiting/queued_behind',
    })
    expect(t1.cards.find(c => c.pr_number === 12)?.detail).toMatch(/PR #11 is next in line/)

    // Ticks while PR 11's CI runs: nothing else is touched.
    const t2 = await sweep(gh.exec)
    await sweep(gh.exec)
    expect(gh.updates).toEqual([11])
    expect(byPr(t2)).toMatchObject({ 11: 'waiting/ci_pending', 12: 'waiting/queued_behind', 13: 'waiting/queued_behind' })

    // PR 11 goes green and CLEAN: it merges; the tick that merges it updates nothing.
    prs[11].ci = 'green'; prs[11].mergeState = 'CLEAN'
    const t3 = await sweep(gh.exec)
    expect(byPr(t3)).toMatchObject({ 11: 'merged/merged', 12: 'waiting/queued_behind', 13: 'waiting/queued_behind' })
    expect(gh.merges).toEqual([11])
    expect(gh.updates).toEqual([11])
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = 1011").run() // the merged-PR webhook

    // Next tick: the next in line (PR 12) is updated, and only that one.
    const t4 = await sweep(gh.exec)
    expect(gh.updates).toEqual([11, 12])
    expect(byPr(t4)).toMatchObject({ 12: 'updated/behind', 13: 'waiting/queued_behind' })

    // PR 12 merges, then PR 13 gets its turn.
    prs[12].ci = 'green'; prs[12].mergeState = 'CLEAN'
    await sweep(gh.exec)
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = 1012").run()
    await sweep(gh.exec)
    expect(gh.merges).toEqual([11, 12])
    expect(gh.updates).toEqual([11, 12, 13])

    // The held PR, the merge_hold card and the red PR were never updated or merged.
    for (const n of [14, 15, 16]) {
      expect(gh.updates).not.toContain(n)
      expect(gh.merges).not.toContain(n)
    }
    expect(prs[15].mergeState).toBe('BEHIND')
  })

  it('the Dev merge queue head is the only PR the loop updates while that queue has one', async () => {
    const prs: Record<number, FakePr> = { 21: { mergeState: 'BEHIND', ci: 'green', gen: 0 }, 22: { mergeState: 'BEHIND', ci: 'green', gen: 0 } }
    card(1021, 21); card(1022, 22)
    getDb().prepare(`INSERT INTO dev_ops_pending_merges (objective_id, repo, pr_number, previous_head_sha, bot_slug, status) VALUES (1022, ?, 22, ?, 'dev', 'waiting')`).run(REPO, sha(22))
    const gh = fakeGh(prs)
    const t = await sweep(gh.exec)
    expect(gh.updates).toEqual([22])
    expect(byPr(t)).toEqual({ 21: 'waiting/queued_behind', 22: 'updated/behind' })
    expect(t.cards[0].detail).toMatch(/PR #22 is at the front of the merge queue/)
  })

  it('a one-card kick never updates a branch; the full sweep does', async () => {
    const prs: Record<number, FakePr> = { 31: { mergeState: 'BEHIND', ci: 'green', gen: 0 } }
    card(1031, 31)
    const gh = fakeGh(prs)
    const kick = await sweep(gh.exec, 1031)
    expect(byPr(kick)).toEqual({ 31: 'waiting/queued_behind' })
    expect(gh.updates).toEqual([])
    await sweep(gh.exec)
    expect(gh.updates).toEqual([31])
  })
})
