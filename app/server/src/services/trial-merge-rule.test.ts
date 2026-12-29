/**
 * obj 905106 — trial merge rule (owner decisions #2230 and #2233).
 *
 *  1. Off by default: no row = off; an install with the switch off is unchanged
 *     (no GitHub call, no audit row, no card line, no prompt line, the raise gate
 *     settles a merge ask exactly as it did before).
 *  2. Switch on + a bot-owned PR meeting all seven conditions = squash-merged
 *     pinned to the checked head, ONE card line (PR, sha, time of the CI read,
 *     "merged under the trial rule") and an audit row; never a deploy.
 *  3. Each single failing condition refuses with its reason and merges nothing.
 *  4. The rule is a 14-day trial: past its end date nothing merges until renewed.
 *  5. Only an admin signed in in the browser can switch it on or edit the list.
 *
 * The merge is the REAL `mergeUnderGrant` over a fake `gh`, so the CI / head /
 * hold-label / mergeability walls are the production code, not a stub.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trial-merge-rule-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-trial-merge-rule'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_DECISION_RULES_ENABLED = '1'
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'vault')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')
process.env.HARNESS_REPO = 'acme/app' // this install's own code repo
delete process.env.CC_DECISION_AUTO_MERGE_SAFE
delete process.env.CC_DECISION_CONTEXT_FILTER
delete process.env.CC_GRANT_MERGE_RESERVED_PRS

vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
const closeCardsForMergedPr = vi.hoisted(() => vi.fn(async (_i: { repo: string; prNumber: number }) => [] as unknown[]))
vi.mock('./merged-pr-close.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./merged-pr-close.js')>()),
  closeCardsForMergedPr,
}))

const { getDb, initDb } = await import('../db/index.js')
const rule = await import('./trial-merge-rule.js')
const { mergeUnderGrant } = await import('./grant-merge.js')
const { clearRequiredChecksCache } = await import('./ci-green-gate-github.js')
const { decideMergeAutoDeploy } = await import('./merge-deploy-gate.js')
const { raiseDecision, trialMergeTasks } = await import('./decisions.js')
const { undoRefusal } = await import('./decision-policy-audit.js')
const { default: adminRouter } = await import('../routes/admin.js')

const WS = 'operationkit'
const BOT = 'dev-bot'
const SHA = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const ADMIN = { userId: 1, username: 'operator' }
const NOW = new Date('2026-12-27T12:00:00.000Z')
const db = () => getDb()

interface FakePr {
  state: string
  mergeStateStatus: string
  headSha: string
  labels: string[]
  rollup: Array<{ name: string; status: string; conclusion: string }> | null
  required: string[] | 'unreadable'
  files: string[] | 'unreadable'
}
const green = () => [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }]
let pr: FakePr
let calls: string[][]
const exec = async (file: string, args: string[]): Promise<string> => {
  calls.push([file, ...args])
  if (file !== 'gh') throw new Error(`unexpected exec ${file}`)
  if (args[0] === 'api' && /\/commits\//.test(String(args[1]))) {
    // The head is an ordinary commit (not a GitHub update-branch merge).
    return JSON.stringify({ sha: pr.headSha, parents: [{ sha: 'c'.repeat(40) }], commit: { message: 'more work', committer: { name: 'someone' } } })
  }
  if (args[0] === 'api') {
    if (pr.required === 'unreadable') throw new Error('HTTP 500 boom')
    if (String(args[1]).endsWith('/protection')) throw new Error('HTTP 404 Not Found')
    return JSON.stringify(pr.required.length ? [{ type: 'required_status_checks', parameters: { required_status_checks: pr.required.map(c => ({ context: c })) } }] : [])
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const fields = args[args.indexOf('--json') + 1]
    if (fields === 'state,mergeStateStatus,labels') return JSON.stringify({ state: pr.state, mergeStateStatus: pr.mergeStateStatus, labels: pr.labels.map(name => ({ name })) })
    if (fields === 'files') {
      if (pr.files === 'unreadable') throw new Error('HTTP 502')
      return JSON.stringify({ files: pr.files.map(f => ({ path: f })) })
    }
    return JSON.stringify({ number: Number(args[2]), url: `https://github.com/acme/app/pull/${args[2]}`, headRefOid: pr.headSha, baseRefName: 'main', statusCheckRollup: pr.rollup, state: pr.state })
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    pr.state = 'MERGED'
    return ''
  }
  throw new Error(`unexpected gh ${args.join(' ')}`)
}
const mergeCalls = () => calls.filter(c => c[1] === 'pr' && c[2] === 'merge')
const mutatingCalls = () => calls.filter(c => (c[1] === 'pr' && c[2] !== 'view') || (c[1] === 'api' && c.some(a => /update-branch|-X|--method|deploy/i.test(a))))

interface CardOpts {
  workspace?: string; verdict?: string | null; headSha?: string | null; prNumber?: number; repo?: string
  agent?: string; ownerBot?: string | null; mergeHold?: boolean; origin?: string; status?: string; type?: string
}
function card(o: CardOpts = {}): number {
  const n = o.prNumber ?? 12
  return Number(db().prepare(
    `INSERT INTO objectives (title, agent_context, owner_bot, workspace, created_by, status, type, project, pr_number, pr_url, ai_review_verdict, ai_review_head_sha, origin, merge_hold)
     VALUES (?, ?, ?, ?, 1, ?, ?, 'operationkit', ?, ?, ?, ?, ?, ?)`,
  ).run(
    `Card ${Math.random().toString(36).slice(2, 8)}`, o.agent ?? BOT, o.ownerBot ?? null, o.workspace ?? WS, o.status ?? 'review', o.type ?? 'task', n,
    `https://github.com/${o.repo ?? 'acme/app'}/pull/${n}`,
    o.verdict === undefined ? 'pass' : o.verdict, o.headSha === undefined ? SHA : o.headSha, o.origin ?? 'manual', o.mergeHold ? 1 : 0,
  ).lastInsertRowid)
}
/** The real merge path; only the re-review side effect of a stale pass is stubbed. */
const merge: NonNullable<import('./trial-merge-rule.js').TrialMergeDeps['merge']> = (c, d) =>
  mergeUnderGrant(c, { ...d, onStaleReview: async () => ({ reviewerSessionId: null }) })
const closeCard = vi.fn()
const run = (id: number, botSlug: string | null = BOT, at: Date = NOW) =>
  rule.runTrialMerge(db(), { objectiveId: id, botSlug, via: 'test' }, { exec, merge, closeCard, now: () => at })
const auditRows = () => db().prepare("SELECT * FROM decision_policy_audit WHERE action = 'trial_merge_rule' ORDER BY id").all() as Array<{ outcome: string; repo: string; pr_number: number; objective_id: number; text: string; agent_slug: string }>
const cardLines = (id: number) => (db().prepare("SELECT title, detail, metadata FROM activity_log WHERE objective_id = ? ORDER BY id").all(id) as Array<{ title: string; detail: string; metadata: string }>)
  .map(r => ({ ...r, meta: JSON.parse(r.metadata || '{}') as Record<string, unknown> }))
  .filter(r => r.meta.kind === 'trial_merge_rule')
const switchOn = (ws = WS, at: Date = NOW) => rule.setTrialRule(db(), ws, true, ADMIN, at)

beforeAll(() => {
  initDb()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (2, 'member', 'x', 'member')").run()
  // Two chat bots (a slug that was given High Agency is a bot's chat slug).
  db().prepare("INSERT OR IGNORE INTO agent_chat_high_agency (slug, enabled) VALUES (?, 0)").run(BOT)
  db().prepare("INSERT OR IGNORE INTO agent_chat_high_agency (slug, enabled) VALUES ('other-bot', 0)").run()
})
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))
beforeEach(() => {
  for (const t of ['decisions', 'decision_policy_audit', 'objectives', 'activity_log', 'setting_changes']) db().prepare(`DELETE FROM ${t}`).run()
  db().prepare("DELETE FROM settings WHERE key LIKE 'trial_merge_rule%'").run()
  pr = { state: 'OPEN', mergeStateStatus: 'CLEAN', headSha: SHA, labels: [], rollup: green(), required: ['gate'], files: ['app/client/src/x.tsx', 'app/server/src/services/y.ts'] }
  calls = []
  closeCard.mockClear()
  trialMergeTasks.length = 0
  clearRequiredChecksCache()
})

describe('the switch', () => {
  it('is off by default: no row = off, for both trial workspaces', () => {
    for (const ws of rule.TRIAL_RULE_WORKSPACES) {
      expect(rule.readTrialRule(db(), ws, NOW)).toMatchObject({ eligible: true, on: false, active: false, repos: [] })
    }
    expect(db().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'trial_merge_rule%'").get()).toEqual({ n: 0 })
  })

  it('exists only for operationkit and your-org; a forged row for another workspace is ignored', () => {
    expect([...rule.TRIAL_RULE_WORKSPACES]).toEqual(['operationkit', 'your-org'])
    expect(() => rule.setTrialRule(db(), 'alpha', true, ADMIN, NOW)).toThrow()
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(rule.trialRuleKey('alpha'), JSON.stringify({ on: true, by: 'x', switched_on_at: NOW.toISOString(), ends_at: '2099-01-01T00:00:00.000Z' }))
    expect(rule.readTrialRule(db(), 'alpha', NOW)).toMatchObject({ eligible: false, on: false, active: false })
  })

  it('switching on carries its author, its why (decision #2230) and an end date 14 days later; it is recorded', () => {
    const s = switchOn()
    expect(s).toMatchObject({ on: true, active: true, expired: false, by: 'operator', by_user_id: 1, switched_on_at: NOW.toISOString(), ends_at: '2027-01-10T12:00:00.000Z' })
    expect(s.why).toContain('#2230')
    expect(rule.readTrialRule(db(), 'your-org', NOW).on).toBe(false) // one workspace at a time
    const change = db().prepare('SELECT key, actor, workspace FROM setting_changes').get()
    expect(change).toMatchObject({ key: 'trial_merge_rule:operationkit', actor: 'operator', workspace: WS })
  })

  it('a row with no readable dates is off (fail closed)', () => {
    db().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(rule.trialRuleKey(WS), JSON.stringify({ on: true, by: 'x' }))
    expect(rule.readTrialRule(db(), WS, NOW).on).toBe(false)
    db().prepare('UPDATE settings SET value = ? WHERE key = ?').run('1', rule.trialRuleKey(WS))
    expect(rule.readTrialRule(db(), WS, NOW).on).toBe(false)
  })

  it('never reads or writes auto_merge_enabled, a grant or a deploy switch', () => {
    const before = db().prepare("SELECT key, value FROM settings WHERE key IN ('auto_merge_enabled', 'auto_deploy_enabled', 'dev_auto_deploy_enabled', 'delivery_loop_enabled') ORDER BY key").all()
    const grants = db().prepare('SELECT COUNT(*) AS n FROM delegation_grants').get()
    switchOn()
    rule.setTrialRuleRepos(db(), WS, 'acme/docs', ADMIN)
    rule.setTrialRule(db(), WS, false, ADMIN, NOW)
    expect(db().prepare("SELECT key, value FROM settings WHERE key IN ('auto_merge_enabled', 'auto_deploy_enabled', 'dev_auto_deploy_enabled', 'delivery_loop_enabled') ORDER BY key").all()).toEqual(before)
    expect(db().prepare('SELECT COUNT(*) AS n FROM delegation_grants').get()).toEqual(grants)
    const src = fs.readFileSync(new URL('./trial-merge-rule.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(src).not.toMatch(/auto_merge_enabled|delegation_grants|auto_deploy_enabled/)
  })
})

describe('switch on: a bot-owned PR meeting all seven conditions', () => {
  it('is squash-merged pinned to the checked head, with one card line and an audit row, and never deploys', async () => {
    switchOn()
    const id = card()
    const out = await run(id)
    expect(out).toMatchObject({ outcome: 'merged', repo: 'acme/app', prNumber: 12, headSha: SHA, ciReadAt: NOW.toISOString() })
    // the merge: squash, pinned to the head that was checked, never --admin
    expect(mergeCalls()).toEqual([['gh', 'pr', 'merge', '12', '--squash', '--delete-branch', '--repo', 'acme/app', '--match-head-commit', SHA]])
    expect(calls.flat()).not.toContain('--admin')
    // the CI read was taken before the merge call
    const ciRead = calls.findIndex(c => c.some(a => a.includes('statusCheckRollup')))
    expect(ciRead).toBeGreaterThanOrEqual(0)
    expect(ciRead).toBeLessThan(calls.findIndex(c => c[2] === 'merge'))
    // ONE card line: PR, sha, time of the CI read, "merged under the trial rule"
    const lines = cardLines(id)
    expect(lines).toHaveLength(1)
    expect(lines[0].title).toContain('PR #12 (acme/app)')
    expect(lines[0].title).toContain('merged under the trial rule')
    expect(lines[0].title).toContain(SHA.slice(0, 12))
    expect(lines[0].title).toContain(`CI read ${NOW.toISOString()}`)
    expect(lines[0].title).toContain('not deployed')
    expect(lines[0].meta).toMatchObject({ outcome: 'merged', repo: 'acme/app', pr_number: 12, head_sha: SHA, ci_read_at: NOW.toISOString(), bot: BOT, live: false })
    expect(lines[0].detail).toContain('#2230')
    // the audit row
    expect(auditRows()).toEqual([expect.objectContaining({ outcome: 'merged', repo: 'acme/app', pr_number: 12, objective_id: id, agent_slug: BOT })])
    expect(undoRefusal(db().prepare('SELECT * FROM decision_policy_audit').get() as import('./decision-policy-audit.js').PolicyAuditRow)).toMatchObject({ code: 'merged_cannot_undo' })
    // merged is not deployed: the merged-PR webhook will not auto-deploy it, and nothing here called a deploy
    expect(decideMergeAutoDeploy(db(), 'acme/app', 12)).toEqual({ deploy: false, reason: 'quiet_policy_merge' })
    expect(mutatingCalls()).toEqual(mergeCalls())
    expect(closeCard).toHaveBeenCalledWith('acme/app', 12)
  })

  it('works the same in your-org, and for a repo on the admin list', async () => {
    switchOn('your-org')
    rule.setTrialRuleRepos(db(), 'your-org', 'Acme/Docs, https://github.com/acme/notes.git', ADMIN)
    expect(rule.readTrialRule(db(), 'your-org', NOW).repos).toEqual(['acme/docs', 'acme/notes'])
    const id = card({ workspace: 'your-org', repo: 'acme/docs', prNumber: 7 })
    expect(await run(id)).toMatchObject({ outcome: 'merged', repo: 'acme/docs', prNumber: 7 })
    expect(mergeCalls()).toHaveLength(1)
  })

  it('a card whose owner_bot names the bot is the bot\'s own card too', async () => {
    switchOn()
    const id = card({ agent: 'general', ownerBot: BOT })
    expect(await run(id)).toMatchObject({ outcome: 'merged' })
  })
})

describe('each single failing condition refuses with its reason and merges nothing', () => {
  const refusals: Array<{ name: string; code: string; says: RegExp; card?: CardOpts; setup?: () => void; bot?: string | null; at?: Date; on?: boolean; waiting?: boolean }> = [
    // 1. owner + workspace + switch
    { name: 'the switch is off', on: false, code: 'switch_off', says: /switched off/ },
    { name: 'the rule is past its end date', at: new Date('2027-01-10T12:00:00.000Z'), code: 'trial_ended', says: /ended on 2027-01-10/ },
    { name: 'another bot\'s card', bot: 'other-bot', code: 'not_owned', says: /not owned by other-bot/ },
    { name: 'a card no bot owns', card: { agent: 'general' }, code: 'not_owned', says: /not owned/ },
    { name: 'no bot named', bot: null, code: 'not_owned', says: /not owned/ },
    { name: 'a workspace the rule does not exist for', card: { workspace: 'alpha' }, code: 'not_a_trial_workspace', says: /does not exist for workspace "alpha"/ },
    // 2. AI review pass, for the current head
    { name: 'the AI review failed', card: { verdict: 'fail' }, code: 'review_not_passed', says: /no passing AI review \(verdict: fail\)/ },
    { name: 'the AI review was blocked', card: { verdict: 'blocked' }, code: 'review_not_passed', says: /verdict: blocked/ },
    { name: 'there is no AI review', card: { verdict: null }, code: 'review_not_passed', says: /verdict: none/ },
    { name: 'the review passed an older commit', card: { headSha: OLD }, code: 'review_stale', says: /AI review passed commit b{12}, but PR #12 is now at a{12}/ },
    { name: 'the review recorded no commit', card: { headSha: null }, code: 'review_commit_unknown', says: /did not record which commit/ },
    // 3. CI strictly green on a fresh read
    { name: 'CI failed', setup: () => { pr.rollup = [{ name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }] }, code: 'ci_not_green', says: /CI is not green.*gate/ },
    { name: 'CI is pending', setup: () => { pr.rollup = [{ name: 'gate', status: 'IN_PROGRESS', conclusion: '' }] }, code: 'ci_not_green', says: /CI is not green/, waiting: true },
    { name: 'a non-required check is red', setup: () => { pr.rollup = [...green(), { name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' }] }, code: 'ci_not_green', says: /red: e2e/ },
    { name: 'CI is unreadable', setup: () => { pr.required = 'unreadable' }, code: 'ci_not_green', says: /required checks could not be read/ },
    { name: 'there are zero checks', setup: () => { pr.rollup = [] }, code: 'ci_not_green', says: /no CI checks yet/, waiting: true },
    { name: 'the check list is missing', setup: () => { pr.rollup = null }, code: 'ci_not_green', says: /no CI checks yet/, waiting: true },
    // 4. open, clean, mergeable
    { name: 'the PR is closed', setup: () => { pr.state = 'CLOSED' }, code: 'pr_not_open', says: /closed, not open/ },
    { name: 'the PR conflicts', setup: () => { pr.mergeStateStatus = 'DIRTY' }, code: 'pr_not_mergeable', says: /not cleanly mergeable.*DIRTY/ },
    { name: 'the PR is blocked', setup: () => { pr.mergeStateStatus = 'BLOCKED' }, code: 'pr_not_mergeable', says: /BLOCKED/ },
    { name: 'the head commit is unreadable', card: { headSha: SHA }, setup: () => { pr.headSha = '' }, code: 'head_sha_unreadable', says: /readable head commit/ },
    // 5. no database / workflow / protected file
    { name: 'a database schema change', setup: () => { pr.files = ['app/server/src/db/schema/new.ts', 'app/client/src/x.tsx'] }, code: 'protected_change', says: /app\/server\/src\/db\/schema\/new\.ts/ },
    { name: 'a migration', setup: () => { pr.files = ['supabase/migrations/001.sql'] }, code: 'protected_change', says: /migrations\/001\.sql/ },
    { name: 'a workflow change', setup: () => { pr.files = ['.github/workflows/gate.yml'] }, code: 'protected_change', says: /\.github\/workflows\/gate\.yml/ },
    { name: 'CODEOWNERS', setup: () => { pr.files = ['CODEOWNERS'] }, code: 'protected_change', says: /CODEOWNERS/ },
    { name: 'a dependency manifest', setup: () => { pr.files = ['app/package.json'] }, code: 'protected_change', says: /package\.json/ },
    { name: 'a Dockerfile', setup: () => { pr.files = ['app/Dockerfile'] }, code: 'protected_change', says: /Dockerfile/ },
    { name: 'the installer', setup: () => { pr.files = ['install/update.sh'] }, code: 'protected_change', says: /install\/update\.sh/ },
    { name: 'the mobile app (a push to main publishes a build)', setup: () => { pr.files = ['mobile/App.tsx'] }, code: 'protected_change', says: /mobile\/App\.tsx/ },
    { name: 'a site deploy config', setup: () => { pr.files = ['vercel.json'] }, code: 'protected_change', says: /vercel\.json/ },
    { name: 'an unreadable file list', setup: () => { pr.files = 'unreadable' }, code: 'files_unreadable', says: /file list could not be read/ },
    // 6. holds, reserved, production issue
    { name: 'the card carries a merge hold', card: { mergeHold: true }, code: 'merge_hold', says: /merge hold/ },
    { name: 'the PR carries the hold label', setup: () => { pr.labels = ['hold'] }, code: 'pr_on_hold', says: /"hold" label/ },
    { name: 'the PR carries do-not-merge', setup: () => { pr.labels = ['Do-Not-Merge'] }, code: 'pr_on_hold', says: /label/ },
    { name: 'the reserved PR 645', card: { repo: 'your-org/operationkit', prNumber: 645 }, code: 'reserved_pr', says: /PR #645.*reserved/ },
    { name: 'a production-issue fix', card: { origin: 'production-issue' }, code: 'production_issue', says: /production issue/ },
    { name: 'a card not in review', card: { status: 'working' }, code: 'not_in_review', says: /not waiting in review/ },
    // 7. a merge that would deploy production
    { name: 'a deploy-on-merge repo (not the own code repo, not on the admin list)', card: { repo: 'acme/marketing-site' }, code: 'deploys_on_merge', says: /acme\/marketing-site is not a repo the rule covers.*may deploy production/ },
  ]

  for (const r of refusals) {
    it(`${r.name} → ${r.code}`, async () => {
      if (r.on !== false) switchOn()
      const id = card(r.card)
      r.setup?.()
      const out = await run(id, r.bot === undefined ? BOT : r.bot, r.at ?? NOW)
      expect(out.outcome).toBe('refused')
      if (out.outcome !== 'refused') return
      expect(out.code).toBe(r.code)
      expect(out.text).toMatch(r.says)
      expect(out.text).toContain('Nothing was merged')
      expect(out.waiting).toBe(r.waiting === true)
      // merges nothing, changes nothing on GitHub, closes nothing
      expect(mergeCalls()).toEqual([])
      expect(mutatingCalls()).toEqual([])
      expect(pr.state === 'MERGED').toBe(false)
      expect(closeCard).not.toHaveBeenCalled()
      expect(auditRows().filter(a => a.outcome === 'merged' || a.outcome === 'merging')).toEqual([])
      expect(decideMergeAutoDeploy(db(), 'acme/app', 12).reason).not.toBe('quiet_policy_merge')
    })
  }

  it('the base control: the same card with nothing failing does merge', async () => {
    switchOn()
    expect(await run(card())).toMatchObject({ outcome: 'merged' })
  })

  it('a refusal after the switch check is written on the card and in the audit log, with its reason', async () => {
    switchOn()
    const id = card()
    pr.labels = ['hold']
    await run(id)
    expect(auditRows()).toEqual([expect.objectContaining({ outcome: 'refused', pr_number: 12 })])
    const lines = cardLines(id)
    expect(lines).toHaveLength(1)
    expect(lines[0].title).toMatch(/Not merged under the trial rule \(pr_on_hold\)/)
    expect(lines[0].meta).toMatchObject({ outcome: 'refused', code: 'pr_on_hold' })
    expect(undoRefusal(db().prepare('SELECT * FROM decision_policy_audit').get() as import('./decision-policy-audit.js').PolicyAuditRow)).toMatchObject({ code: 'nothing_to_undo' })
  })

  it('a reserved PR, a hold and a deploy-on-merge repo are refused before any GitHub call', async () => {
    switchOn()
    await run(card({ repo: 'your-org/operationkit', prNumber: 645 }))
    await run(card({ mergeHold: true }))
    await run(card({ repo: 'acme/marketing-site' }))
    expect(calls).toEqual([])
  })

  it('the trial ends after 14 days and applies again only after an admin renews it', async () => {
    switchOn()
    const late = new Date('2027-01-11T00:00:00.000Z')
    expect(rule.readTrialRule(db(), WS, late)).toMatchObject({ on: true, active: false, expired: true })
    expect(await run(card(), BOT, late)).toMatchObject({ outcome: 'refused', code: 'trial_ended' })
    expect(mergeCalls()).toEqual([])
    const renewed = rule.setTrialRule(db(), WS, true, ADMIN, late)
    expect(renewed).toMatchObject({ active: true, ends_at: '2027-01-25T00:00:00.000Z' })
    expect(await run(card({ prNumber: 13 }), BOT, late)).toMatchObject({ outcome: 'merged' })
  })

  it('removing a repo from the admin list takes it out of the rule', async () => {
    switchOn()
    rule.setTrialRuleRepos(db(), WS, 'acme/docs', ADMIN)
    rule.setTrialRuleRepos(db(), WS, '', ADMIN)
    expect(await run(card({ repo: 'acme/docs' }))).toMatchObject({ outcome: 'refused', code: 'deploys_on_merge' })
  })
})

describe('protectedPaths', () => {
  it('ordinary source, tests and docs are not protected', () => {
    expect(rule.protectedPaths(['app/server/src/services/x.ts', 'app/client/src/y.tsx', 'docs/wiki/Z.md', 'app/server/src/db/x.test.ts', 'scripts/tool.mjs'])).toEqual([])
  })
  it('database, workflow, CodeQL, ruleset, rebuild, install, mobile and site deploy files are', () => {
    const files = ['app/server/src/db/schema/a.ts', 'x/migrations/1.sql', '.github/workflows/a.yml', '.github/codeql/config.yml', 'ops/branch-protection.json', 'codeql-config.yml',
      'Dockerfile', 'docker-compose.yml', 'package-lock.json', 'install/lib.sh', 'config/caddy/Caddyfile', 'CODEOWNERS', 'mobile/app.json', 'netlify.toml', 'site/vercel.json']
    expect(rule.protectedPaths(files).sort()).toEqual([...files].sort())
  })
})

describe('the raise gate: bots stop raising a merge decision for a PR the rule covers', () => {
  const ask = (n = 12) => ({
    context: `PR #${n} is reviewed and every check is green. It is ready to land on main.`,
    question: `Should we merge PR #${n}?`,
    options: [
      { key: 'A', label: 'Merge it', pros: ['p'], cons: ['c'], next: 'I merge it.' },
      { key: 'B', label: 'Hold', pros: ['p'], cons: ['c'], next: 'I wait.' },
    ],
    recommended: 'A',
    recommended_why: 'It passed review.',
  })
  const raise = (id: number, slug: string | null = BOT, workspace = WS) => raiseDecision(db(), { objective_id: id, workspace, source: 'worker', agent_slug: slug, briefing: ask() as never })

  it('switch off: the ask is settled exactly as before; no trial audit row, card line or GitHub call', () => {
    const before = raise(card())
    expect(before.ok && before.policy?.action).not.toBe('trial_merge_rule')
    expect(trialMergeTasks).toHaveLength(0)
    expect(auditRows()).toEqual([])
    expect(db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE metadata LIKE '%trial_merge_rule%'").get()).toEqual({ n: 0 })
    // and it is the same answer a workspace the rule does not exist for gets
    const other = raiseDecision(db(), { objective_id: card({ workspace: 'alpha' }), workspace: 'alpha', source: 'worker', agent_slug: BOT, briefing: ask() as never })
    expect(before.ok && other.ok && before.policy?.action).toBe(other.ok && other.policy?.action)
  })

  it('switch on, covered PR: not asked; the server is the one that merges; nobody is asked', async () => {
    switchOn(WS, new Date())
    const id = card()
    const r = raise(id)
    expect(r.ok && r.policy?.action).toBe('trial_merge_rule')
    expect(r.ok && r.decision.state).toBe('withdrawn')
    expect(r.ok && r.policy?.text).toMatch(/Not asked.*trial merge rule/)
    expect(trialMergeTasks).toHaveLength(1)
    expect(db().prepare("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open'").get()).toEqual({ n: 0 })
    await Promise.all(trialMergeTasks) // no GitHub credential in the test: the server-side merge refuses, never throws
    expect(auditRows()).toHaveLength(1)
  })

  it('switch on, PR the rule does not cover: asked as before, with one card line naming the condition', () => {
    const off = raise(card({ repo: 'acme/marketing-site' }))
    db().prepare('DELETE FROM decisions').run()
    switchOn(WS, new Date())
    const id = card({ repo: 'acme/marketing-site' })
    const on = raise(id)
    expect(on.ok && on.policy?.action).toBe(off.ok && off.policy?.action)
    expect(on.ok && on.policy?.action).not.toBe('trial_merge_rule')
    expect(trialMergeTasks).toHaveLength(0)
    const lines = cardLines(id)
    expect(lines).toHaveLength(1)
    expect(lines[0].title).toMatch(/does not cover this merge \(deploys_on_merge\).*asked as before/)
    expect(lines[0].detail).toMatch(/acme\/marketing-site is not a repo the rule covers.*may deploy production/)
  })

  it('another bot asking about this bot\'s card is not covered', () => {
    switchOn(WS, new Date())
    const r = raise(card(), 'other-bot')
    expect(r.ok && r.policy?.action).not.toBe('trial_merge_rule')
    expect(trialMergeTasks).toHaveLength(0)
  })

  it('a "merge and deploy" ask is never settled by the rule (a deploy is the owner\'s call)', () => {
    switchOn(WS, new Date())
    const b = { ...ask(), question: 'Should we merge PR #12 and deploy it to production now?' }
    const r = raiseDecision(db(), { objective_id: card(), workspace: WS, source: 'worker', agent_slug: BOT, briefing: b as never })
    expect(r.ok && r.policy?.action).not.toBe('trial_merge_rule')
    expect(trialMergeTasks).toHaveLength(0)
  })
})

describe('bot instructions', () => {
  it('nothing is added while the switch is off, ended, or in another workspace', () => {
    expect(rule.trialMergeRulePromptLines(db(), WS, NOW)).toEqual([])
    switchOn()
    expect(rule.trialMergeRulePromptLines(db(), 'your-org', NOW)).toEqual([])
    expect(rule.trialMergeRulePromptLines(db(), 'alpha', NOW)).toEqual([])
    expect(rule.trialMergeRulePromptLines(db(), WS, new Date('2027-02-01T00:00:00Z'))).toEqual([])
  })
  it('while it is on: merge your own PR through the server, do not ask; what stays with the owner', () => {
    switchOn()
    const text = rule.trialMergeRulePromptLines(db(), WS, NOW).join('\n')
    expect(text).toContain('until 2027-01-10')
    expect(text).toContain('#2230')
    expect(text).toMatch(/do not ask a person to merge/)
    expect(text).toMatch(/asked exactly as before/)
    expect(text).toMatch(/never deploys/)
    expect(text).toMatch(/Deploys, spending, sending messages to people, secrets and keys, legal and direction calls, and any merge that deploys production stay with the owner/)
  })
})

describe('admin route: only an admin signed in in the browser switches it', () => {
  let server: http.Server
  let base = ''
  const tokenFor = (id: number, role: string) => jwt.sign({ id, username: id === 1 ? 'operator' : 'member', role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  const call = async (method: string, p: string, o: { cookieAs?: [number, string]; bearer?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (o.bearer) headers.Authorization = `Bearer ${o.bearer}`
    if (o.cookieAs) headers.Cookie = `token=${tokenFor(o.cookieAs[0], o.cookieAs[1])}`
    const res = await fetch(`${base}/api/admin${p}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try { json = JSON.parse(text) as Record<string, unknown> } catch { /* not json */ }
    return { status: res.status, json }
  }
  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api/admin', adminRouter)
    server = http.createServer(app)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  afterAll(async () => { await new Promise(r => server.close(r)) })

  it('GET shows both workspaces off by default', async () => {
    const r = await call('GET', '/trial-merge-rule', { cookieAs: [1, 'admin'] })
    expect(r.status).toBe(200)
    expect((r.json.workspaces as Array<{ workspace: string; on: boolean }>).map(w => [w.workspace, w.on])).toEqual([['operationkit', false], ['your-org', false]])
    expect(r.json.trial_days).toBe(14)
  })

  it('a member, an admin bearer token and no login cannot switch it on', async () => {
    expect((await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [2, 'member'], body: { enabled: true } })).status).toBe(403)
    expect((await call('PUT', '/trial-merge-rule/operationkit', { bearer: tokenFor(1, 'admin'), body: { enabled: true } })).status).toBe(403)
    expect((await call('PUT', '/trial-merge-rule/operationkit', { body: { enabled: true } })).status).toBe(401)
    expect(rule.readTrialRule(db(), WS).on).toBe(false)
  })

  it('an admin in the browser switches one workspace on (14 days), keeps the repo list, and switches it off', async () => {
    const on = await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [1, 'admin'], body: { enabled: true } })
    expect(on.status).toBe(200)
    const ws = (on.json.workspaces as Array<Record<string, unknown>>)
    expect(ws[0]).toMatchObject({ workspace: 'operationkit', on: true, active: true, by: 'operator' })
    expect(Date.parse(String(ws[0].ends_at)) - Date.parse(String(ws[0].switched_on_at))).toBe(14 * 24 * 60 * 60 * 1000)
    expect(ws[1]).toMatchObject({ workspace: 'your-org', on: false })
    const repos = await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [1, 'admin'], body: { repos: 'acme/docs\nacme/notes' } })
    expect((repos.json.workspaces as Array<{ repos: string[] }>)[0].repos).toEqual(['acme/docs', 'acme/notes'])
    const bad = await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [1, 'admin'], body: { repos: 'acme/docs, not a repo' } })
    expect(bad.status).toBe(400)
    expect(rule.readTrialRule(db(), WS).repos).toEqual(['acme/docs', 'acme/notes'])
    const off = await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [1, 'admin'], body: { enabled: false } })
    expect((off.json.workspaces as Array<{ on: boolean }>)[0].on).toBe(false)
  })

  it('another workspace has no switch', async () => {
    expect((await call('PUT', '/trial-merge-rule/alpha', { cookieAs: [1, 'admin'], body: { enabled: true } })).status).toBe(404)
    expect((await call('PUT', '/trial-merge-rule/operationkit', { cookieAs: [1, 'admin'], body: {} })).status).toBe(400)
  })
})
