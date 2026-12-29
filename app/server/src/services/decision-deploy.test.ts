// obj 902838 — an approved deploy decision actually starts the deploy.
//
// Decision #484 (2026-12-10): Operator chose "Deploy now" on a decision an
// Operation Kit Dev wake raised; the wake had no deploy tool, so nothing ran.
// Pinned here:
//   - a "Deploy now" answer by an admin in the browser writes ONE
//     deploy-request.json the host deploy watcher accepts (same validator, same
//     host-status cross-check), whoever raised the decision (bot or worker);
//   - re-applying the answer, or a second deploy-now answer while it runs,
//     never writes a second deploy; the refusal is said plainly;
//   - the settled outcome is posted back (obj 902811 notifier);
//   - an agent-key answer, a non-admin, a deferred "Deploy tomorrow" or a merge
//     option keep the old path and queue nothing.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decision-deploy-'))
const DATA_DIR = path.join(TMP, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })
process.env.JWT_SECRET = 'test-secret-decision-deploy-xxxxx'
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.CC_DEV_OPS_DATA_DIR = DATA_DIR
process.env.CC_DEV_OPS_HOST_DATA_DIR = '/srv/ok/state/data'
process.env.CC_DEV_OPS_HEALTH_URL = 'https://ai.example.test/api/health'
process.env.CC_DEV_DEPLOY_WAIT_MS = '0'
process.env.AGENT_CHAT_BUILTINS = '0'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { initDb, getDb } = await import('../db/index.js')
const { raiseDecision, recordChoice } = await import('./decisions.js')
const { applyDecision } = await import('./decision-apply.js')
const { isDeployNowAnswer, queueDeployForDecision, postDeployQueuedToBotChat } = await import('./decision-deploy.js')
const { settleDeploys } = await import('./dev-ops/deploy.js')
const { setDevOpsSwitch } = await import('./dev-ops/switch.js')
const { watcherRequestPath, watcherRequestError, WATCHER_DIR, WATCHER_HEARTBEAT_FILE } = await import('./delivery-loop/host-watcher.js')
const { devDeployFacts } = await import('../routes/internal-delivery-loop.js')
const { setDeploySourceReaderForTests } = await import('./dev-ops/deploy-source.js')
// obj 904890: the deploy first reads GitHub main into the app checkout; no network here.
setDeploySourceReaderForTests(() => ({ ok: true, source: { target: 'a'.repeat(40), checkout: '/opt/app-checkout', repo: 'acme/private' } }))
type ApplyDeps = import('./decision-apply.js').ApplyDeps
type MessageSender = import('@operationkit/shared').MessageSender

const OWNER: MessageSender = { kind: 'owner', verified: true, label: 'Operator', username: 'operator' }
const DEPLOY_BRIEFING = {
  context: 'Four merged PRs are on main and not live yet.',
  question: 'Deploy main now?',
  options: [
    { key: 'A', label: 'Deploy now', pros: ['Fixes go live'], cons: ['App restarts briefly'], next: 'The server queues the deploy for the host deploy watcher.' },
    { key: 'B', label: 'Hold until tomorrow', pros: ['No restart today'], cons: ['Fixes wait'], next: 'Nothing runs.' },
  ],
  recommended: 'A',
  recommended_why: 'Every check on main is green.',
}

let ADMIN = 0
let MEMBER = 0

function writeHeartbeat(overrides: Record<string, unknown> = {}): void {
  const dir = path.join(DATA_DIR, WATCHER_DIR)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, WATCHER_HEARTBEAT_FILE), JSON.stringify({
    v: 1, at: new Date().toISOString(), enabled: true, head: '0e7efcbc7b5e90b879670c1ffb466b7ee4ceca5e', origin_repo: 'acme/app',
    update_running: false, next_allowed_at: new Date(Date.now() - 60_000).toISOString(), last: null, ...overrides,
  }))
}

function deps() {
  const calls = { followUps: 0, toChat: 0, posted: [] as string[] }
  const d: ApplyDeps = {
    getSessionState: () => 'dead',
    resolveSessionId: (_db, o) => o.session_id || `sess-${o.id}`,
    recordInJsonl: () => {},
    enqueue: () => {},
    sendFollowUp: () => { calls.followUps++ },
    audit: () => {},
    broadcast: () => {},
    noteStart: () => {},
    defer: fn => fn(),
    deliverToChat: () => { calls.toChat++; return { name: 'Operation Kit Dev' } },
    queueDeploy: (db, dec, q) => queueDeployForDecision(db, dec, q),
    postDeployResult: (_db, _dec, r) => { calls.posted.push(r.kind) },
  }
  return { d, calls }
}

function reviewCard(): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, workspace, status, type, category, updated_at)
     VALUES ('Ship fixes', 'operationkit', 'review', 'task', 'general', datetime('now'))`,
  ).run().lastInsertRowid)
}

function answered(objectiveId: number, opts: { source?: 'bot' | 'worker'; choice?: string; briefing?: typeof DEPLOY_BRIEFING } = {}) {
  const r = raiseDecision(getDb(), {
    objective_id: objectiveId, workspace: 'operationkit', source: opts.source ?? 'bot',
    agent_slug: (opts.source ?? 'bot') === 'bot' ? 'operation-kit-dev' : null, briefing: opts.briefing ?? DEPLOY_BRIEFING,
  })
  if (!r.ok) throw new Error(r.errors.join('; '))
  return recordChoice(getDb(), r.decision.id, { choice: opts.choice ?? 'A', by: 'operator' })
}

const deployCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM dev_ops_deploys').get() as { n: number }).n

beforeAll(() => {
  initDb()
  ADMIN = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('operator', 'x', 'admin')").run().lastInsertRowid)
  MEMBER = Number(getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('luka', 'x', 'member')").run().lastInsertRowid)
  setDevOpsSwitch('operation-kit-dev', true, ADMIN)
})
afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
beforeEach(() => {
  getDb().prepare('DELETE FROM dev_ops_deploys').run()
  fs.rmSync(path.join(DATA_DIR, WATCHER_DIR), { recursive: true, force: true })
  fs.rmSync(path.join(DATA_DIR, 'dev-ops'), { recursive: true, force: true })
  try { fs.rmSync('/tmp/cc-auto-deploy.lock', { force: true }) } catch { /* not ours */ }
  writeHeartbeat()
})

describe('isDeployNowAnswer', () => {
  const d = (label: string, next = 'Nothing.', chosen = 'A') => ({ chosen, briefing: { ...DEPLOY_BRIEFING, options: [{ ...DEPLOY_BRIEFING.options[0], label, next }, DEPLOY_BRIEFING.options[1]] } })
  it('reads a deploy-now option and nothing else', () => {
    expect(isDeployNowAnswer(d('Deploy now'))).toBe(true)
    expect(isDeployNowAnswer(d('Yes, deploy the four now'))).toBe(true)
    expect(isDeployNowAnswer(d('Deploy tomorrow morning'))).toBe(false)
    expect(isDeployNowAnswer(d('Deploy after PR 812 merges'))).toBe(false)
    expect(isDeployNowAnswer(d('Merge and deploy'))).toBe(false)
    expect(isDeployNowAnswer(d('Hold'))).toBe(false)
    expect(isDeployNowAnswer(d('Deploy now', 'Nothing.', 'deny'))).toBe(false)
    expect(isDeployNowAnswer(d('Deploy now', 'Nothing.', 'B'))).toBe(false)
  })
})

describe('a "Deploy now" answer queues the host-watcher deploy (obj 902838)', () => {
  it('writes ONE deploy request the watcher accepts, does not restart the card, and posts the outcome back', () => {
    const card = reviewCard()
    const dec = answered(card)
    const { d, calls } = deps()
    const r = applyDecision(getDb(), dec, { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(r.outcome).toBe('deploy_queued')
    const row = getDb().prepare('SELECT * FROM dev_ops_deploys').get() as { id: number; status: string; bot_slug: string; decision_id: number; workspace: string; user_id: number }
    expect(row).toMatchObject({ status: 'started', bot_slug: 'operation-kit-dev', decision_id: dec.id, workspace: 'operationkit', user_id: ADMIN })
    expect(r.outcome_text).toContain(`queued deploy #${row.id}`)
    // The watcher's own validator and host-status cross-check accept it.
    const req = JSON.parse(fs.readFileSync(watcherRequestPath(DATA_DIR), 'utf8')) as Record<string, unknown>
    expect(req).toEqual({ v: 1, kind: 'dev_deploy', deploy_id: row.id, requested_at: expect.any(String) })
    expect(watcherRequestError(req)).toBeNull()
    expect(devDeployFacts(getDb(), row.id)).toEqual({ id: row.id, state: 'started', by_admin: true })
    // No card restart (a card session has no deploy tool), no "type deploy" detour.
    expect(calls.followUps).toBe(0)
    expect(calls.toChat).toBe(0)
    expect(calls.posted).toEqual(['queued'])
    expect((getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(card) as { status: string }).status).toBe('review')

    // No duplicates: applying the same answer again writes nothing new.
    const again = applyDecision(getDb(), dec, { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(again.outcome).toBe('deploy_refused')
    expect(deployCount()).toBe(1)
    // A second deploy-now answer while it runs: refused plainly, nothing written.
    const other = applyDecision(getDb(), answered(reviewCard()), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(other.outcome).toBe('deploy_refused')
    expect(other.outcome_text).toMatch(/could not queue a deploy: .*still running.*Nothing was deployed/)
    expect(deployCount()).toBe(1)
    expect((JSON.parse(fs.readFileSync(watcherRequestPath(DATA_DIR), 'utf8')) as { deploy_id: number }).deploy_id).toBe(row.id)

    // The host finishes: the outcome is settled and posted back once, to the deciding admin's Dev chat.
    fs.mkdirSync(path.join(DATA_DIR, 'dev-ops'), { recursive: true })
    fs.writeFileSync(path.join(DATA_DIR, 'dev-ops', `deploy-${row.id}.json`), JSON.stringify({
      id: row.id, state: 'deployed', step: 'done', message: 'deployed', from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40),
    }))
    settleDeploys()
    settleDeploys()
    const posts = getDb().prepare("SELECT content FROM agent_chat_messages WHERE agent_slug = 'operation-kit-dev' AND user_id = ? AND meta LIKE '%dev_deploy_settled%'").all(ADMIN) as Array<{ content: string }>
    expect(posts).toHaveLength(1)
    expect(posts[0].content).toContain(`Deploy #${row.id}`)
  })

  it('works whoever raised the decision: a worker decision queues the deploy too', () => {
    const { d } = deps()
    const r = applyDecision(getDb(), answered(reviewCard(), { source: 'worker' }), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(r.outcome).toBe('deploy_queued')
    expect(deployCount()).toBe(1)
  })

  it('an agent-key answer, a non-admin, or a non-deploy option queue nothing and keep the old path', () => {
    const { d, calls } = deps()
    const viaKey = applyDecision(getDb(), answered(reviewCard()), {
      sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN, via: { keyId: 1, keyLabel: 'k', noteForAudit: 'deploy', line: 'x' },
    }, d)
    expect(viaKey.outcome).toBe('to_chat')
    const member = applyDecision(getDb(), answered(reviewCard()), { sender: OWNER, actor: 'luka', reopen: false, userId: MEMBER }, d)
    expect(member.outcome).toBe('to_chat')
    const hold = applyDecision(getDb(), answered(reviewCard(), { choice: 'B' }), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(hold.outcome).toBe('sent')
    expect(calls.toChat).toBe(2)
    expect(deployCount()).toBe(0)
    expect(fs.existsSync(watcherRequestPath(DATA_DIR))).toBe(false)
  })

  it('says plainly when it cannot queue right now (watcher stale, switch off) and writes no request', () => {
    writeHeartbeat({ at: '2026-12-08T10:00:00.000Z' })
    const { d, calls } = deps()
    const r = applyDecision(getDb(), answered(reviewCard()), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(r.outcome).toBe('deploy_refused')
    expect(r.outcome_text).toContain('Nothing was deployed')
    expect(calls.posted).toEqual(['refused'])
    setDevOpsSwitch('operation-kit-dev', false, ADMIN)
    try {
      writeHeartbeat()
      const off = applyDecision(getDb(), answered(reviewCard()), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
      expect(off.outcome).toBe('deploy_refused')
      expect(off.outcome_text).toContain('operator switch is off')
    } finally {
      setDevOpsSwitch('operation-kit-dev', true, ADMIN)
    }
    expect(deployCount()).toBe(0)
    expect(fs.existsSync(watcherRequestPath(DATA_DIR))).toBe(false)
  })

  it('an install with no deploy watcher keeps the old path (chat line), never a dead end', () => {
    fs.rmSync(path.join(DATA_DIR, WATCHER_DIR), { recursive: true, force: true })
    const { d, calls } = deps()
    const r = applyDecision(getDb(), answered(reviewCard()), { sender: OWNER, actor: 'operator', reopen: false, userId: ADMIN }, d)
    expect(r.outcome).toBe('to_chat')
    expect(calls.toChat).toBe(1)
    expect(calls.posted).toEqual([])
    expect(deployCount()).toBe(0)
  })

  it('posts what the server did in the chat of the bot that raised it', () => {
    const dec = answered(reviewCard())
    postDeployQueuedToBotChat(getDb(), dec, ADMIN, { kind: 'queued', deployId: 77, message: 'x' })
    const m = getDb().prepare("SELECT content, meta FROM agent_chat_messages WHERE meta LIKE '%decision_deploy%' ORDER BY id DESC LIMIT 1").get() as { content: string; meta: string }
    expect(m.content).toContain('queued deploy #77')
    expect(JSON.parse(m.meta)).toMatchObject({ kind: 'decision_deploy', decision_id: dec.id, deploy_id: 77 })
  })
})
