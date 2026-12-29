/**
 * obj 905104 (L-57) — the missed-merge catch-up for a merged-PR webhook
 * delivery GitHub gave up on.
 *
 * Real sqlite, real `collectFromMergedPR` / `shipDevItemsForMergedPr` /
 * `runAutoDeployForMergedPr`. Only `gh` is faked (a plain async function
 * returning canned `gh pr list` JSON) — no network, no card/session token.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-merged-pr-catchup-'))
process.env.HARNESS_REPO = 'your-org/operationkit'
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-merged-pr-catchup'
delete process.env.ANTHROPIC_API_KEY
delete process.env.CC_MERGED_PR_CATCHUP

const { initDb, getDb } = await import('../db/index.js')
const { runMergedPrCatchup, catchupSkipReason, MIN_MERGE_AGE_MS } = await import('./merged-pr-catchup.js')
const { runAutoDeployForMergedPr } = await import('./merged-pr-finish.js')

const REPO = 'your-org/operationkit'

beforeAll(() => {
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  db.exec('DELETE FROM dev_ops_deploys')
  db.exec('DELETE FROM changelog_entries')
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  db.prepare("DELETE FROM settings WHERE key = 'merged_pr_catchup_enabled'").run()
})

interface Row { id: number; bot_slug: string; status: string; to_sha: string | null; detail: string | null; finished_at: string | null }
const rows = () => getDb().prepare('SELECT * FROM dev_ops_deploys ORDER BY id').all() as Row[]

/** `gh pr list --json ...` output for one merged PR, old enough to not be
 *  treated as possibly-still-in-flight on the real webhook path. */
function ghPr(opts: { number: number; sha?: string; baseRefName?: string; mergedAt?: string; title?: string; labels?: string[] }) {
  return {
    number: opts.number,
    mergeCommit: { oid: opts.sha ?? `sha-${opts.number}` },
    mergedAt: opts.mergedAt ?? new Date(Date.now() - MIN_MERGE_AGE_MS - 60_000).toISOString(),
    title: opts.title ?? 'Ship the thing',
    body: '',
    baseRefName: opts.baseRefName ?? 'main',
    headRefName: `feature/${opts.number}`,
    author: { login: 'ava637' },
    mergedBy: { login: 'ava637' },
    labels: (opts.labels ?? []).map((name) => ({ name })),
  }
}

function fakeGh(prs: Array<ReturnType<typeof ghPr>>) {
  return async (_args: string[]) => JSON.stringify(prs)
}

describe('runMergedPrCatchup', () => {
  it('a missed merge with no deploy record is caught up: one skipped row, no deploy', async () => {
    const pr = 9001
    const gh = fakeGh([ghPr({ number: pr })])
    const r = await runMergedPrCatchup({ gh, repo: REPO })
    expect(r).toEqual({ checked: 1, handled: 1 })
    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ bot_slug: 'auto-deploy', status: 'skipped', to_sha: `sha-${pr}` })
    expect(all[0].finished_at, 'a skipped row is finished when written').toBeTruthy()
    expect(all[0].detail).toContain('merge event from GitHub for this PR was missed')
    expect(all[0].detail).toContain(String(pr))
    expect(all[0].detail).toContain('caught up later')
    expect(all[0].detail).toMatch(/not live until a person deploys/)

    // It also ran the normal (idempotent) changelog + dev-item bookkeeping.
    const entry = getDb().prepare('SELECT * FROM changelog_entries WHERE repo = ? AND pr_number = ?').get(REPO, pr) as { merged_by: string } | undefined
    expect(entry?.merged_by).toBe('ava637')
  })

  it('a merge that already has ANY deploy record is left alone (idempotent: a second pass writes nothing more)', async () => {
    const pr = 9002
    const gh = fakeGh([ghPr({ number: pr })])
    const first = await runMergedPrCatchup({ gh, repo: REPO })
    expect(first.handled).toBe(1)
    const second = await runMergedPrCatchup({ gh, repo: REPO })
    expect(second).toEqual({ checked: 1, handled: 0 })
    expect(rows()).toHaveLength(1)
  })

  it('a merge the real webhook already recorded (started or skipped, any reason) is never caught up again', async () => {
    const pr = 9003
    // Simulate the real webhook having already handled this merge (e.g. a
    // dry-run skip because the switch was off at merge time).
    runAutoDeployForMergedPr({ repo: REPO, prNumber: pr, baseRef: 'main', mergeCommitSha: `sha-${pr}` })
    expect(rows()).toHaveLength(1)
    const gh = fakeGh([ghPr({ number: pr })])
    const r = await runMergedPrCatchup({ gh, repo: REPO })
    expect(r).toEqual({ checked: 1, handled: 0 })
    expect(rows()).toHaveLength(1) // still just the one, unchanged
  })

  it('a late REAL delivery after catch-up already recorded the merge writes no second record', async () => {
    const pr = 9004
    const sha = `sha-${pr}`
    const gh = fakeGh([ghPr({ number: pr, sha })])
    await runMergedPrCatchup({ gh, repo: REPO })
    expect(rows()).toHaveLength(1)
    expect(rows()[0].status).toBe('skipped')

    // The real webhook's own auto-deploy decision runs later for the exact
    // same commit (a restart emptied the delivery-id dedupe, so it was not
    // caught as a plain duplicate) — it must write nothing more.
    runAutoDeployForMergedPr({ repo: REPO, prNumber: pr, baseRef: 'main', mergeCommitSha: sha })
    expect(rows()).toHaveLength(1)
  })

  it('a merge still within the race window (just merged) is left for a later pass', async () => {
    const pr = 9005
    const gh = fakeGh([ghPr({ number: pr, mergedAt: new Date().toISOString() })])
    const r = await runMergedPrCatchup({ gh, repo: REPO })
    expect(r).toEqual({ checked: 1, handled: 0 })
    expect(rows()).toHaveLength(0)
  })

  it('a merge to a different branch, or in a different repo, is never touched', async () => {
    const gh = fakeGh([
      ghPr({ number: 9006, baseRefName: 'release' }),
      ghPr({ number: 9007 }),
    ])
    const r = await runMergedPrCatchup({ gh, repo: 'someone/else' })
    expect(r).toEqual({ checked: 0, handled: 0 })
    expect(rows()).toHaveLength(0)
  })

  it('with no self repo configured, the sweep is a no-op', async () => {
    const gh = fakeGh([ghPr({ number: 9008 })])
    const r = await runMergedPrCatchup({ gh, repo: '' })
    expect(r).toEqual({ checked: 0, handled: 0 })
  })

  it('catch-up does nothing extra when auto-deploy is switched off: the same skipped record, never a deploy', async () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'auto_deploy_enabled'").run()
    const pr = 9009
    const gh = fakeGh([ghPr({ number: pr })])
    const r = await runMergedPrCatchup({ gh, repo: REPO })
    expect(r).toEqual({ checked: 1, handled: 1 })
    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).toBe('skipped')
    expect(all[0].detail).toContain('caught up later')
  })

  it('the kill switch turns the sweep off entirely', async () => {
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('merged_pr_catchup_enabled', '0')").run()
    const pr = 9010
    const gh = fakeGh([ghPr({ number: pr })])
    const r = await runMergedPrCatchup({ gh, repo: REPO })
    expect(r).toEqual({ checked: 0, handled: 0 })
    expect(rows()).toHaveLength(0)
  })

  it('a gh failure is logged and treated as nothing to catch up this pass', async () => {
    const r = await runMergedPrCatchup({ gh: async () => { throw new Error('gh: rate limited') }, repo: REPO })
    expect(r).toEqual({ checked: 0, handled: 0 })
  })

  it('catchupSkipReason names the PR and carries the marker runAutoDeployForMergedPr greps for', () => {
    const reason = catchupSkipReason(REPO, 42)
    expect(reason).toContain('merge event from GitHub for this PR was missed')
    expect(reason).toContain(`${REPO}#42`)
  })
})
