// obj 905168 (L-57): a merged PR to main that is ignored because the install
// does not know its own repo leaves a 'skipped' deploy record and a log line,
// instead of nothing. No rule about WHEN a deploy starts changes.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Database } from 'better-sqlite3'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-unknown-self-repo-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-unknown-self-repo'
delete process.env.HARNESS_REPO
// The server's own checkout: a folder with no git config, so only the deploy setting names the own repo.
process.env.CC_REPO_DIR = TMP
delete process.env.CC_AUTO_DEPLOY
delete process.env.CC_MERGED_PR_CATCHUP
delete process.env.ANTHROPIC_API_KEY

const { initDb, getDb } = await import('../db/index.js')
const { shouldAutoDeploy, selfRepo, selfRepoMismatch, recordAutoDeploySkip, AUTO_DEPLOY_BOT_SLUG } = await import('./auto-deploy.js')
const { runAutoDeployForMergedPr } = await import('./merged-pr-finish.js')
const { runMergedPrCatchup, NO_SELF_REPO_LOG_INTERVAL_MS } = await import('./merged-pr-catchup.js')

// A neutral mixed-case name: the public-tree build rewrites this install's real repo name.
const PAYLOAD_REPO = 'Acme-Org/Harness-App'
const SHA = '5f157e94d568aaaaaaaaaaaaaaaaaaaaaaaaaaaa'

interface Row { id: number; bot_slug: string; status: string; step: string | null; to_sha: string | null; detail: string | null }
const rows = () => getDb().prepare('SELECT * FROM dev_ops_deploys ORDER BY id').all() as Row[]
const printed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c.map(String).join(' '))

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
  // The auto-deploy switch is ON: if any of these paths could start a deploy, it would.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  db.prepare("DELETE FROM settings WHERE key IN ('install_harness_repo', 'merged_pr_catchup_enabled')").run()
  delete process.env.HARNESS_REPO
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('merged PR to main, install does not know its own repo', () => {
  it('writes ONE skipped record with the reason, merge commit and PR number, and logs the repo and commit', () => {
    expect(selfRepo()).toBe('')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1295, baseRef: 'main', mergeCommitSha: SHA })

    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].bot_slug).toBe(AUTO_DEPLOY_BOT_SLUG)
    expect(all[0].status).toBe('skipped')
    expect(all[0].to_sha).toBe(SHA)
    expect(all[0].detail).toContain('PR #1295')
    expect(all[0].detail).toContain('this install does not know its own repo (install_harness_repo / HARNESS_REPO not set)')
    const lines = printed(warn).filter((l) => l.includes('[auto-deploy]'))
    expect(lines).toHaveLength(1)
    // Format arguments are passed separately; both the repo and the commit are among them.
    expect(lines[0]).toContain(PAYLOAD_REPO)
    expect(lines[0]).toContain(SHA)
  })

  it('a second delivery of the same merge writes no second record (same de-duplication as every skipped record)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1295, baseRef: 'main', mergeCommitSha: SHA })
    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1295, baseRef: 'main', mergeCommitSha: SHA })
    expect(rows()).toHaveLength(1)
  })

  it('a merge to another branch stays silent: no record, no line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1296, baseRef: 'release', mergeCommitSha: SHA })
    expect(rows()).toHaveLength(0)
    expect(printed(warn).concat(printed(log)).filter((l) => l.includes('[auto-deploy]'))).toHaveLength(0)
  })
})

describe('merged PR to main, own repo is set but does not equal the repo in the event', () => {
  it('differs only by letter case: one skipped record whose reason shows both values, and one log line', () => {
    process.env.HARNESS_REPO = 'acme-org/HARNESS-app'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1299, baseRef: 'main', mergeCommitSha: SHA })

    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).toBe('skipped')
    expect(all[0].to_sha).toBe(SHA)
    expect(all[0].detail).toContain('PR #1299')
    expect(all[0].detail).toContain(`"${PAYLOAD_REPO}"`)
    expect(all[0].detail).toContain('"acme-org/HARNESS-app"')
    const lines = printed(warn).filter((l) => l.includes('[auto-deploy]'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(SHA)
  })

  it('differs only by surrounding spaces: also a skipped record', () => {
    process.env.HARNESS_REPO = PAYLOAD_REPO
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    runAutoDeployForMergedPr({ repo: ` ${PAYLOAD_REPO} `, prNumber: 1300, baseRef: 'main', mergeCommitSha: SHA })
    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).toBe('skipped')
    expect(all[0].detail).toContain('PR #1300')
  })

  it('plainly another repo: NO record, and exactly one log line', () => {
    process.env.HARNESS_REPO = PAYLOAD_REPO
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    runAutoDeployForMergedPr({ repo: 'Acme-Org/some-other-repo', prNumber: 77, baseRef: 'main', mergeCommitSha: SHA })

    expect(rows()).toHaveLength(0)
    const lines = printed(warn).concat(printed(log)).filter((l) => l.includes('[auto-deploy]'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Acme-Org/some-other-repo')
    expect(lines[0]).toContain(SHA)
  })
})

describe('the deploy decision itself is unchanged', () => {
  it('shouldAutoDeploy returns the same answer in every repo-name case', () => {
    expect(shouldAutoDeploy({ repo: PAYLOAD_REPO, baseRef: 'main' })).toBe(false) // own repo unknown
    process.env.HARNESS_REPO = 'acme-org/HARNESS-app'
    expect(shouldAutoDeploy({ repo: PAYLOAD_REPO, baseRef: 'main' })).toBe(false) // case differs
    process.env.HARNESS_REPO = PAYLOAD_REPO
    expect(shouldAutoDeploy({ repo: ` ${PAYLOAD_REPO} `, baseRef: 'main' })).toBe(false) // spaces differ
    expect(shouldAutoDeploy({ repo: 'Acme-Org/some-other-repo', baseRef: 'main' })).toBe(false)
    expect(shouldAutoDeploy({ repo: PAYLOAD_REPO, baseRef: 'release' })).toBe(false)
    expect(shouldAutoDeploy({ repo: PAYLOAD_REPO, baseRef: 'main' })).toBe(true)
  })

  it('selfRepoMismatch only describes: unknown / near-miss / other-repo / match', () => {
    expect(selfRepoMismatch(PAYLOAD_REPO, '')).toBe('self-repo-unknown')
    expect(selfRepoMismatch(PAYLOAD_REPO.toLowerCase(), PAYLOAD_REPO)).toBe('near-miss')
    expect(selfRepoMismatch('a/b', PAYLOAD_REPO)).toBe('other-repo')
    expect(selfRepoMismatch(PAYLOAD_REPO, PAYLOAD_REPO)).toBeNull()
  })

  it('none of the new paths ever writes anything but a skipped row (no deploy is started)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 1, baseRef: 'main', mergeCommitSha: 'sha-a' })
    process.env.HARNESS_REPO = PAYLOAD_REPO.toLowerCase()
    runAutoDeployForMergedPr({ repo: PAYLOAD_REPO, prNumber: 2, baseRef: 'main', mergeCommitSha: 'sha-b' })
    runAutoDeployForMergedPr({ repo: 'x/y', prNumber: 3, baseRef: 'main', mergeCommitSha: 'sha-c' })
    expect(rows().map((r) => r.status)).toEqual(['skipped', 'skipped'])
  })
})

describe('missed-merge catch-up with no own repo', () => {
  it('logs one line saying it did nothing and why, then stays quiet for an hour', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const gh = vi.fn(async (_args: string[]) => '[]')
    const t0 = 1_800_000_000_000
    const lines = () => printed(warn).filter((l) => l.includes('[merged-pr-catchup]'))

    expect(await runMergedPrCatchup({ gh, now: () => t0 })).toEqual({ checked: 0, handled: 0 })
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toContain('did nothing')
    expect(lines()[0]).toContain('install_harness_repo / HARNESS_REPO not set')

    await runMergedPrCatchup({ gh, now: () => t0 + 5 * 60_000 })
    await runMergedPrCatchup({ gh, now: () => t0 + NO_SELF_REPO_LOG_INTERVAL_MS - 1 })
    expect(lines()).toHaveLength(1)

    await runMergedPrCatchup({ gh, now: () => t0 + NO_SELF_REPO_LOG_INTERVAL_MS })
    expect(lines()).toHaveLength(2)
    expect(gh).not.toHaveBeenCalled()
    expect(rows()).toHaveLength(0)
  })
})

describe('a skipped record that cannot be written', () => {
  it('logs an error that names the merge commit and the PR number', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const brokenDb = { prepare: () => { throw new Error('disk I/O error') } } as unknown as Database

    expect(recordAutoDeploySkip(brokenDb, { prNumber: 1295, toSha: SHA, reason: 'any reason' })).toBeNull()

    const lines = printed(error).filter((l) => l.includes('could not write the skipped deploy record'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(SHA)
    expect(lines[0]).toContain('PR #1295')
    expect(lines[0]).toContain('disk I/O error')
  })
})
