/**
 * obj 905106 — the chat door of the trial merge rule: `merge_approved_pr` with
 * NO merge grant.
 *
 *  - Switch off: the tool is not offered and a direct call is refused exactly as
 *    before (`no_active_grant`), with no GitHub call.
 *  - Switch on for the workspace: the tool is offered to a bot that may work
 *    there, the bot's own green, reviewed PR is merged by the server, and
 *    another bot's card is still refused.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trial-merge-tool-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.GH_TOKEN = 'test-server-login' // the server has its own (faked) GitHub login
process.env.JWT_SECRET = 'test-secret-trial-merge-tool'
process.env.TRANSCRIPT_DIR = TMP
process.env.CC_REDACT_ENV_FILES = ''
process.env.HARNESS_REPO = 'acme/app'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trial-merge-tool-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
process.env.AGENT_CHAT_PROVIDER = 'demo'
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-trial-merge-tool-kb-'))

const SHA = 'a'.repeat(40)
const fake = { labels: [] as string[], calls: [] as string[][], state: 'OPEN' }
async function fakeExec(file: string, args: string[]): Promise<string> {
  fake.calls.push([file, ...args])
  if (args[0] === 'api') return String(args[1]).endsWith('/protection') ? Promise.reject(new Error('HTTP 404 Not Found')) : JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }])
  if (args[0] === 'pr' && args[1] === 'view') {
    const fields = args[args.indexOf('--json') + 1]
    if (fields === 'state,mergeStateStatus,labels') return JSON.stringify({ state: fake.state, mergeStateStatus: 'CLEAN', labels: fake.labels.map(name => ({ name })) })
    if (fields === 'files') return JSON.stringify({ files: [{ path: 'app/client/src/x.tsx' }] })
    return JSON.stringify({ number: Number(args[2]), url: `https://github.com/acme/app/pull/${args[2]}`, headRefOid: SHA, baseRefName: 'main', statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }], state: fake.state })
  }
  if (args[0] === 'pr' && args[1] === 'merge') { fake.state = 'MERGED'; return '' }
  throw new Error(`unexpected gh ${args.join(' ')}`)
}
vi.mock('node-pty', () => ({ default: { spawn: vi.fn() }, spawn: vi.fn() }))
vi.mock('../ci-green-gate-github.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, defaultExec: (f: string, a: string[]) => fakeExec(f, a) }
})
vi.mock('../worktree-reaper.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, scheduleObjectiveWorktreeReap: () => {} }
})
vi.mock('../session-manager.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, sendFollowUp: (s: string) => s }
})
vi.mock('../merged-pr-close.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  closeCardsForMergedPr: async () => [],
}))

const { initDb, getDb } = await import('../../db/index.js')
const { clearRequiredChecksCache } = await import('../ci-green-gate-github.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')
const { runChatTool, toolSpecsForContext } = await import('./tools.js')
const { GRANT_MERGE_FN } = await import('./grant-merge-tool.js')
const { seedExistingBotsOnce } = await import('./bot-workspaces.js')
const { createWorkspace } = await import('../workspaces.js')
const rule = await import('../trial-merge-rule.js')

type Agent = import('./agent-defs.js').ChatAgent
type Ctx = import('./tools.js').ToolContext
/** A tool's `result` is `unknown`: narrow it to a plain object before reading its fields. */
function fields(result: unknown): Record<string, unknown> {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) throw new Error(`expected an object result, got ${JSON.stringify(result)}`)
  return Object.fromEntries(Object.entries(result))
}
const WS = 'operationkit'

function bot(slug: string): Agent {
  return {
    slug, name: slug, description: '', avatar: '', colour: 'blue', system_prompt: 'You help.',
    knowledge_folders: [], tools: ['get_objective', 'list_objectives'], model: null, provider: null, schedules: [],
    version: null, author: null, how_to_use: '', example_prompts: [], source: 'file', file: '/dev/null',
  }
}
const DEV = bot('dev')
const ctx = (agent: Agent = DEV, extra: Partial<Ctx> = {}): Ctx =>
  ({ userId: 1, username: 'operator', workspace: WS, agent, kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, ...extra })

let seq = 0
function card(owner = 'dev'): number {
  seq += 1
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, created_by, status, ai_review_verdict, ai_review_head_sha, type, pr_url, pr_number)
     VALUES (?, ?, ?, 1, 'review', 'pass', ?, 'task', ?, ?)`,
  ).run(`trial chat merge fixture ${seq}`, owner, WS, SHA, `https://github.com/acme/app/pull/${400 + seq}`, 400 + seq).lastInsertRowid)
}
const merges = () => fake.calls.filter(c => c[1] === 'pr' && c[2] === 'merge')
const offered = (c: Ctx) => toolSpecsForContext(c).some(s => s.function.name === GRANT_MERGE_FN)
const merge = (id: number, c: Ctx = ctx()) => runChatTool(c, GRANT_MERGE_FN, { id })

beforeAll(() => {
  for (const slug of ['dev', 'other-bot']) {
    fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${slug}\nsystem_prompt: You are ${slug}.\nknowledge_folders: []\ntools: [get_objective, list_objectives]\nversion: 1.0.0\nauthor: Test\n`)
  }
  clearInstalledChatBotCache()
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  createWorkspace({ slug: WS, name: 'Operation Kit', default_agent_pool: ['general'] })
  seedExistingBotsOnce(['dev', 'other-bot'])
})
afterAll(() => {
  for (const d of [TMP, TMP_AGENTS, TMP_KB]) fs.rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  clearRequiredChecksCache()
  fake.calls = []
  fake.labels = []
  fake.state = 'OPEN'
  getDb().prepare('DELETE FROM delegation_grants').run()
  getDb().prepare("DELETE FROM settings WHERE key LIKE 'trial_merge_rule%'").run()
  getDb().prepare('DELETE FROM decision_policy_audit').run()
})

describe('merge_approved_pr with no grant', () => {
  it('switch off: not offered, a direct call is refused as before, GitHub is never called', async () => {
    const id = card()
    expect(offered(ctx())).toBe(false)
    const r = fields((await merge(id)).result)
    expect(r).toMatchObject({ merged: false, code: 'no_active_grant' })
    expect(r.trial_merge_rule).toBeUndefined()
    expect(fake.calls).toHaveLength(0)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM decision_policy_audit').get()).toEqual({ n: 0 })
  })

  it('switch on: offered, and the bot merges its own green, reviewed PR without a grant or a typed "merge"', async () => {
    rule.setTrialRule(getDb(), WS, true, { userId: 1, username: 'operator' })
    const id = card()
    expect(offered(ctx())).toBe(true)
    const out = await merge(id)
    const r = fields(out.result)
    expect(r).toMatchObject({ merged: true, trial_merge_rule: true, head_sha: SHA })
    expect(r.line).toContain('merged under the trial rule')
    expect(merges()).toHaveLength(1)
    expect(merges()[0]).toEqual(expect.arrayContaining(['--squash', '--match-head-commit', SHA]))
    expect(getDb().prepare("SELECT outcome, agent_slug FROM decision_policy_audit WHERE action = 'trial_merge_rule'").get()).toEqual({ outcome: 'merged', agent_slug: 'dev' })
    // no grant was created or used
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM delegation_grants').get()).toEqual({ n: 0 })
  })

  it('switch on: a failing condition comes back with its reason and nothing is merged', async () => {
    rule.setTrialRule(getDb(), WS, true, { userId: 1, username: 'operator' })
    fake.labels = ['hold']
    const r = fields((await merge(card())).result)
    expect(r).toMatchObject({ merged: false, trial_merge_rule: true, code: 'pr_on_hold' })
    expect(r.error).toMatch(/"hold" label/)
    expect(merges()).toHaveLength(0)
  })

  it("switch on: another bot's card is still refused before any GitHub call", async () => {
    rule.setTrialRule(getDb(), WS, true, { userId: 1, username: 'operator' })
    const r = fields((await merge(card('other-bot'))).result)
    expect(r).toMatchObject({ merged: false, code: 'not_owned' })
    expect(fake.calls).toHaveLength(0)
  })

  it('switch on: a bot-to-bot wake is never offered the tool', () => {
    rule.setTrialRule(getDb(), WS, true, { userId: 1, username: 'operator' })
    expect(offered(ctx(DEV, { botWake: { conversationId: 1, depth: 1 } }))).toBe(false)
  })

  it('past its end date: not offered, and a direct call is refused (trial_ended)', async () => {
    rule.setTrialRule(getDb(), WS, true, { userId: 1, username: 'operator' }, new Date(Date.now() - 15 * 86_400_000))
    expect(offered(ctx())).toBe(false)
    const r = fields((await merge(card())).result)
    expect(r).toMatchObject({ merged: false, trial_merge_rule: true, code: 'trial_ended' })
    expect(fake.calls).toHaveLength(0)
  })
})
