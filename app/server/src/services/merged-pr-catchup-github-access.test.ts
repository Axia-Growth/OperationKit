/**
 * obj 905318 (L-57) — the missed-merge sweep on an install whose container has
 * NO `gh` login (no GH_TOKEN, no hosts.yml, no /etc/gh folder at all) and whose
 * deploy setting still holds the shipped placeholder repo.
 *
 * Real sqlite, real `resolveLoopGithubAuth`, real `collectFromMergedPR` /
 * `runAutoDeployForMergedPr`. Faked: the credential STORE read (one workspace
 * GitHub integration token) and the `gh` child it is handed to. The deploy
 * trigger is a spy that must never be called.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { format } from 'util'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-catchup-gh-access-'))
// A neutral mixed-case name: the public-tree build rewrites this install's real repo name.
const OWN_REPO = 'Acme-Org/Harness-App'
const PLACEHOLDER = 'your-org/operationkit'
const WORKSPACE = 'own-code'
const STORE_TOKEN = 'test-only-stored-credential-905318'

process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-catchup-gh-access'
// The deploy setting names the placeholder; the server's own checkout is a clone of OWN_REPO.
process.env.HARNESS_REPO = PLACEHOLDER
process.env.CC_REPO_DIR = path.join(TMP, 'checkout')
fs.mkdirSync(path.join(TMP, 'checkout', '.git'), { recursive: true })
fs.writeFileSync(path.join(TMP, 'checkout', '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${OWN_REPO}.git\n`)
// No gh login anywhere: no token in the env, and the gh config folder does not exist.
delete process.env.GH_TOKEN
delete process.env.GITHUB_TOKEN
process.env.GH_CONFIG_DIR = path.join(TMP, 'no-such-gh-config-dir')
delete process.env.CC_MERGED_PR_CATCHUP
delete process.env.CC_AUTO_DEPLOY
delete process.env.ANTHROPIC_API_KEY

const triggerAutoDeploy = vi.fn()
vi.mock('./auto-deploy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auto-deploy.js')>()),
  triggerAutoDeploy: (...a: unknown[]) => triggerAutoDeploy(...a),
}))

const { initDb, getDb } = await import('../db/index.js')
const {
  runMergedPrCatchup, resolveCatchupGh, sweptRepos, ghFailureReason, MIN_MERGE_AGE_MS, MAX_MERGE_AGE_MS,
} = await import('./merged-pr-catchup.js')
type CatchupGhDeps = import('./merged-pr-catchup.js').CatchupGhDeps

interface Row { id: number; bot_slug: string; status: string; to_sha: string | null; detail: string | null; notified_at: string | null }
const rows = () => getDb().prepare('SELECT * FROM dev_ops_deploys ORDER BY id').all() as Row[]
const count = (table: string) => (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
/** Everything that could carry a notice about a deploy record: alert rows, and deploy rows claimed for a notice. */
const notifications = () => count('alerts') + (getDb().prepare('SELECT COUNT(*) AS n FROM dev_ops_deploys WHERE notified_at IS NOT NULL').get() as { n: number }).n
const printed = (spies: Array<{ mock: { calls: unknown[][] } }>) => spies.flatMap((s) => s.mock.calls.map((c) => format(...c))).join('\n')

const HOUR = 60 * 60_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function ghPr(number: number, mergedAt: string, sha = `${String(number).padStart(8, '0')}${'a'.repeat(32)}`) {
  return {
    number, mergeCommit: { oid: sha }, mergedAt, title: `Change ${number}`, body: '', baseRefName: 'main',
    headRefName: `feature/${number}`, author: { login: 'ava637' }, mergedBy: { login: 'ava637' }, labels: [],
  }
}

/** The store holds ONE workspace GitHub integration token; `gh` is a recorder that answers like GitHub. */
function storeAccess(prs: Array<ReturnType<typeof ghPr>>) {
  const calls: Array<{ file: string; args: string[]; token: string }> = []
  const serverGh = vi.fn(async (_args: string[]): Promise<string> => { throw new Error('To get started with GitHub CLI, please run:  gh auth login') })
  const ghDeps: CatchupGhDeps = {
    serverGh,
    loop: {
      workspaceToken: (ws) => (ws === WORKSPACE ? STORE_TOKEN : null),
      tokenExec: (token) => async (file, args) => {
        calls.push({ file, args, token })
        if (args[0] === 'repo' && args[1] === 'view') return OWN_REPO
        if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(prs)
        throw new Error(`unexpected gh call: ${args.slice(0, 2).join(' ')}`)
      },
    },
  }
  return { calls, serverGh, ghDeps }
}

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(WORKSPACE, 'Own code')
  db.prepare('INSERT INTO workspace_repos (workspace, name, github) VALUES (?, ?, ?)').run(WORKSPACE, 'harness-app', OWN_REPO)
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

let spies: Array<ReturnType<typeof vi.spyOn>> = []
let notificationsBefore = 0
beforeEach(() => {
  const db = getDb()
  db.exec('DELETE FROM dev_ops_deploys')
  db.exec('DELETE FROM changelog_entries')
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  db.prepare("DELETE FROM settings WHERE key IN ('install_harness_repo', 'merged_pr_catchup_enabled')").run()
  triggerAutoDeploy.mockClear()
  notificationsBefore = notifications()
  spies = [
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ]
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('missed-merge sweep with no gh login in the container (obj 905318)', () => {
  it('reads the own code repo\'s merged PRs through the stored GitHub access, and never asks about the placeholder repo', async () => {
    expect(fs.existsSync(process.env.GH_CONFIG_DIR as string)).toBe(false)
    expect(sweptRepos(getDb())).toEqual([OWN_REPO.toLowerCase()])
    const pr = ghPr(2001, ago(10 * 60_000))
    const { calls, serverGh, ghDeps } = storeAccess([pr])

    const r = await runMergedPrCatchup({ ghDeps })

    expect(r).toEqual({ checked: 1, handled: 1 })
    // GitHub was reached with the stored credential, on the gh child only; the login-less server gh was never run.
    expect(serverGh).not.toHaveBeenCalled()
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((c) => c.file === 'gh' && c.token === STORE_TOKEN)).toBe(true)
    expect(calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'list' && c.args.includes(OWN_REPO))).toBe(true)
    // The placeholder repo is not asked about, and the token is in no argv and no log line.
    const argv = calls.flatMap((c) => c.args).join(' ')
    expect(argv.toLowerCase()).not.toContain(PLACEHOLDER)
    expect(argv).not.toContain(STORE_TOKEN)
    expect(printed(spies)).not.toContain(STORE_TOKEN)
    expect(printed(spies)).not.toContain('gh repo view failed')
    expect(printed(spies)).not.toContain('gh pr list failed')
  })

  it('is record-only: one skipped row for the missed merge, the deploy trigger is never called', async () => {
    const pr = ghPr(2002, ago(10 * 60_000))
    const { ghDeps } = storeAccess([pr])

    await runMergedPrCatchup({ ghDeps })

    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).toBe('skipped')
    expect(all[0].to_sha).toBe(pr.mergeCommit.oid)
    expect(all[0].detail).toContain('PR #2002')
    expect(all[0].detail).toContain(`"${OWN_REPO}"`)
    expect(all[0].detail).toContain('Merged, not live until a person deploys')
    expect(triggerAutoDeploy).not.toHaveBeenCalled()
    expect(all.filter((x) => x.status !== 'skipped')).toEqual([])
  })

  it('first successful pass over a history of old merges writes nothing: no duplicate records, no changelog, no notifications', async () => {
    const db = getDb()
    const recorded = ghPr(1309, ago(5 * HOUR))
    // Already handled: the webhook wrote a 'skipped' row for 1309, then a deploy of main ran (the live #37 / #38 shape).
    db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, to_sha, detail, created_at, finished_at) VALUES ('auto-deploy', 'skipped', 'skipped', ?, 'webhook', datetime('now', '-5 hours'), datetime('now', '-5 hours'))").run(recorded.mergeCommit.oid)
    db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, from_sha, to_sha, detail, created_at, finished_at) VALUES ('host-update', 'deployed', 'done', 'e53123ac4f26', ?, 'host update', datetime('now', '-4 hours'), datetime('now', '-4 hours'))").run(recorded.mergeCommit.oid)
    const history = [
      recorded,
      // Already live: merged before that deploy, no row of their own (the 28 older merges on the live server).
      ...Array.from({ length: 27 }, (_, i) => ghPr(1308 - i, ago(6 * HOUR + i * 4 * HOUR))),
      // Far outside the look-back window.
      ghPr(1200, ago(MAX_MERGE_AGE_MS + 30 * 24 * HOUR)),
      ghPr(1199, 'not-a-date'),
    ]
    expect(history).toHaveLength(30)
    const before = rows()
    const { calls, ghDeps } = storeAccess(history)

    const first = await runMergedPrCatchup({ ghDeps })
    const second = await runMergedPrCatchup({ ghDeps })

    expect(calls.some((c) => c.args[1] === 'list')).toBe(true) // GitHub really was read
    expect(first).toEqual({ checked: 30, handled: 0 })
    expect(second).toEqual({ checked: 30, handled: 0 })
    expect(rows()).toEqual(before)
    expect(count('changelog_entries')).toBe(0)
    expect(notifications()).toBe(notificationsBefore)
    expect(triggerAutoDeploy).not.toHaveBeenCalled()
  })

  it('look-back window with no deploy on record: only merges inside MAX_MERGE_AGE_MS are caught up, once', async () => {
    const inside = ghPr(3001, ago(MAX_MERGE_AGE_MS - HOUR))
    const outside = ghPr(3000, ago(MAX_MERGE_AGE_MS + HOUR))
    const inFlight = ghPr(3002, ago(MIN_MERGE_AGE_MS / 2))
    const { ghDeps } = storeAccess([inFlight, inside, outside])

    expect(await runMergedPrCatchup({ ghDeps })).toEqual({ checked: 3, handled: 1 })
    expect(await runMergedPrCatchup({ ghDeps })).toEqual({ checked: 3, handled: 0 })

    expect(rows().map((x) => [x.status, x.to_sha])).toEqual([['skipped', inside.mergeCommit.oid]])
    expect(notifications()).toBe(notificationsBefore)
    expect(triggerAutoDeploy).not.toHaveBeenCalled()
  })

  it('a merge after the last deploy is still caught up (the guard does not hide a real missed merge)', async () => {
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, step, to_sha, created_at, finished_at) VALUES ('dev', 'deployed', 'done', 'f8bf5da2b2c3', datetime('now', '-4 hours'), datetime('now', '-4 hours'))").run()
    const missed = ghPr(3010, ago(HOUR))
    const { ghDeps } = storeAccess([missed, ghPr(3009, ago(5 * HOUR))])

    expect(await runMergedPrCatchup({ ghDeps })).toEqual({ checked: 2, handled: 1 })
    expect(rows().filter((x) => x.status === 'skipped').map((x) => x.to_sha)).toEqual([missed.mergeCommit.oid])
  })

  it('no stored access and no gh login: gh is not run, and one line names the repo and the reason only', async () => {
    const serverGh = vi.fn(async () => '[]')
    const ghDeps: CatchupGhDeps = { serverGh, loop: { workspaceToken: () => null, personToken: () => ({ token: null, reason: 'not_connected' }) } }

    const access = await resolveCatchupGh(getDb(), OWN_REPO.toLowerCase(), ghDeps)
    expect(access.ok).toBe(false)
    expect(await runMergedPrCatchup({ ghDeps, now: () => Date.now() + 10 * 24 * HOUR })).toEqual({ checked: 0, handled: 0 })

    expect(serverGh).not.toHaveBeenCalled()
    expect(rows()).toEqual([])
    const out = printed(spies)
    expect(out).toContain(`${OWN_REPO.toLowerCase()} is not swept: no usable GitHub credential`)
    expect(out.toLowerCase()).not.toContain(PLACEHOLDER)
  })

  it('a failing gh logs the repo and a fixed reason, never the raw error text or a token', async () => {
    const leaky = `Command failed: gh pr list\nHTTP 401: Bad credentials (token ${STORE_TOKEN})`
    const { ghDeps } = storeAccess([])
    ghDeps.loop = { ...ghDeps.loop, tokenExec: () => async () => { throw new Error(leaky) } }

    expect(await runMergedPrCatchup({ ghDeps })).toEqual({ checked: 0, handled: 0 })

    const out = printed(spies)
    expect(out).toContain(`gh repo view failed for ${OWN_REPO.toLowerCase()}: GitHub rejected the credential`)
    expect(out).not.toContain(STORE_TOKEN)
    expect(out).not.toContain('Command failed')
    expect(ghFailureReason(new Error('To get started with GitHub CLI, please run:  gh auth login'))).toBe('gh has no GitHub login')
    expect(ghFailureReason(new Error(`something odd ${STORE_TOKEN}`))).toBe('gh failed')
  })
})
