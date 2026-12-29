/**
 * obj 904732 — a PR card with no GitHub push access or no git identity is
 * blocked BEFORE any spawn, on every path, and unblocks when access is fixed.
 *
 * The incident: 12 your-org website cards (create_pr, worked as "cto",
 * owned by Example SEO, whose pack has no GitHub) restarted 5 to 30 times each
 * through follow-ups, card wakes and decision restarts (~$34): the start guard
 * ran only in startSession. These tests drive the REAL startSession,
 * sendFollowUp, sendFollowUpHeld, reopenObjective and the production-shaped
 * respawn callers (stall watchdog → startSession, abnormal-end retry and
 * decision restart → sendFollowUp), with only tmux / seats / prompt mocked.
 * Each asserts: no tmux spawn, no session_starts row, the card blocked with
 * "needs GitHub access for <owner/repo>", ONE decision with no "start without
 * it" option.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gh-guard-904732-'))
const TRANSCRIPTS = path.join(TMP, 'transcripts')
const WORKDIR = path.join(TMP, 'workdir')
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
fs.mkdirSync(WORKDIR, { recursive: true })
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-gh-guard-904732-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TRANSCRIPTS
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 5).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 6).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
delete process.env.OK_FALLBACK_GIT_NAME
delete process.env.OK_FALLBACK_GIT_EMAIL
delete process.env.CC_CARD_ACCESS_PREFLIGHT

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
vi.mock('../ws/index.js', () => ({ broadcast: () => {} }))
const spawnInTmux = vi.fn((_o: Record<string, unknown>) => 'tmux-test')
vi.mock('./session-tmux.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  spawnInTmux: (o: Record<string, unknown>) => spawnInTmux(o),
  invalidateSessionLivenessCache: () => {},
  tmuxSessionAlive: () => false,
}))
const SEAT = { id: 'seat-1', label: 'Seat 1', homeDir: path.join(TMP, 'seat'), activeSessions: [] as string[] }
vi.mock('./account-router.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recordSessionStart: () => {},
  enqueueSession: () => {},
  getAccountForSession: () => null,
  getRouterStatus: () => ({ accounts: [{ ...SEAT, available: true }], queue: [], earliestReset: null }),
  chooseFollowUpAccount: () => ({ account: SEAT, rerouted: false }),
  getAccountById: () => SEAT,
  seatCount: () => 1,
}))
vi.mock('./seat-pool.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), seatKind: () => 'claude' }))
vi.mock('./seat-assign.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), recordSessionSeat: () => {}, seatSignIn: () => ({ env: {}, mount: null }) }))
vi.mock('./prompt-builder.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  buildPrompt: () => 'BASE PROMPT',
  buildObjectiveHistory: () => 'HISTORY',
  assembleFlattenedFollowUpPrompt: (b: string, _h: string, m: string) => `${b}\n${m}`,
  resolveWorkdir: () => WORKDIR,
}))
vi.mock('./session-worktree.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), computeIsolation: () => null, ensureWorktree: () => null, ensureWorktreeHookAssets: () => undefined }))
vi.mock('./session-spawn-env.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), buildSpawnEnv: () => ({}) }))
vi.mock('./session-control.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), isSessionActive: () => false }))
// The installed chat bots of this board: Example SEO (its pack has no GitHub) and Example CTO.
vi.mock('./agent-chat/agent-defs.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  loadChatAgents: () => ({ agents: [{ slug: 'example-seo', name: 'Example SEO', aliases: [] }, { slug: 'example-cto', name: 'Example CTO', aliases: [] }] }),
}))
vi.mock('./agent-chat/bot-config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), allBotConfigs: () => new Map(), applyBotConfig: (a: unknown) => a }))
vi.mock('./objective-session-claim.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), claimObjectiveSession: () => ({ outcome: 'claimed' }) }))

const { initDb, getDb } = await import('../db/index.js')
const githubTokens = await import('./user-github-tokens.js')
const pf = await import('./card-access-preflight.js')
const guard = await import('./card-github-guard.js')
const { startSession } = await import('./session-start.js')
const { sendFollowUp, sendFollowUpHeld, reopenObjective } = await import('./session-followup.js')
const { handleAbnormalEnd } = await import('./abnormal-end-retry.js')
const { liveDecisionApplyDeps } = await import('./decision-live-deps.js')

const OWNER = 41
const PAT = 'github_pat_11GUARD_ownerSecret_0000000000000'
const WS = 'your-org'
const PROJECT = 'example-website'
const REPO = 'your-org/example-website'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

function addCard(over: Record<string, unknown> = {}): number {
  const row = {
    title: 'SEO page', status: 'review', workspace: WS, project: PROJECT, create_pr: 1, created_by: OWNER,
    agent_context: 'cto', owner_bot: 'Example SEO', ...over,
  }
  const cols = Object.keys(row)
  const id = Number(getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => (row as Record<string, unknown>)[c])).lastInsertRowid)
  const sid = `cc-${id}-1700000000000`
  getDb().prepare('UPDATE objectives SET session_id = ? WHERE id = ?').run(sid, id)
  return id
}
const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Loose
const sessionStarts = (id: number) => (getDb().prepare('SELECT COUNT(*) AS n FROM session_starts WHERE objective_id = ?').get(id) as { n: number }).n
const openDecisions = () => getDb().prepare("SELECT * FROM decisions WHERE state = 'open' ORDER BY id").all() as Loose[]

function expectBlocked(err: unknown, id: number, before: number) {
  expect(err).toBeInstanceOf(pf.CardAccessBlockedError)
  expect((err as Error).message).toContain(`needs GitHub access for ${REPO}`)
  expect(spawnInTmux).not.toHaveBeenCalled()
  expect(sessionStarts(id)).toBe(before)
  const c = card(id)
  expect(Number(c.has_blockers)).toBe(1)
  expect(c.blocked_reason).toBe(guard.GITHUB_BLOCKED_REASON)
}

async function catchErr(fn: () => unknown): Promise<unknown> {
  try { await fn() } catch (err) { return err }
  return null
}

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })

beforeEach(() => {
  spawnInTmux.mockClear()
  guard.setGithubPushProbe(null)
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM users; DELETE FROM workspace_repos; DELETE FROM decisions;
           DELETE FROM session_starts; DELETE FROM session_intel; DELETE FROM activity_log; DELETE FROM settings WHERE key IN ('connector_access_default_deny', '${pf.PREFLIGHT_SETTING}');`)
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  pf.ensureAccessGapSchema(db)
  db.exec('DELETE FROM card_access_gaps; DELETE FROM card_access_waits;')
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(WS, WS)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES (?, ?, ?)`).run(WS, PROJECT, REPO)
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'm1keluka', githubUserId: 1, email: '1+m1keluka@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
})

describe('replay of the your-org SEO cards (agent "cto", owner Example SEO, no fallback identity)', () => {
  it('the check names the repo and the cause: bot_scope, and no git identity', () => {
    const c = guard.checkGithubAccess(getDb(), card(addCard()), () => false)
    expect(c?.repo).toBe(REPO)
    expect(c?.causes.map(x => x.code)).toEqual(['bot_scope', 'no_git_identity'])
  })

  it('after the fix (agent_context example-cto) the same card passes and behaves as before', async () => {
    const id = addCard({ agent_context: 'example-cto' })
    expect(guard.checkGithubAccess(getDb(), card(id), () => false)?.causes).toEqual([])
    sendFollowUp(card(id).session_id, 'continue', card(id))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
    expect(card(id).blocked_reason).toBeNull()
  })
})

describe('every spawn path is blocked before it spawns', () => {
  it('start: startSession (also the stall watchdog restart and the queue drain)', async () => {
    const id = addCard({ status: 'queue' })
    const before = sessionStarts(id)
    expectBlocked(await catchErr(() => startSession(card(id))), id, before)
    expect(card(id).status).toBe('queue')
  })

  it('follow-up: sendFollowUp (owner or bot message, usage-limit / overload resume)', async () => {
    const id = addCard({ status: 'working' })
    const before = sessionStarts(id)
    expectBlocked(await catchErr(() => sendFollowUp(card(id).session_id, 'please continue', card(id))), id, before)
    // It was about to run: it ends queued and blocked, never `working` with no session.
    expect(card(id).status).toBe('queue')
  })

  it('card wake / queued redelivery / boot resume: sendFollowUpHeld', async () => {
    const id = addCard({ status: 'working' })
    const before = sessionStarts(id)
    expectBlocked(await catchErr(() => sendFollowUpHeld(card(id).session_id, '[card wake] check your card', card(id))), id, before)
  })

  it('abnormal-end retry, production-shaped resume (status → working, then sendFollowUp)', async () => {
    const id = addCard({ status: 'working', stall_restarts: 0 })
    const before = sessionStarts(id)
    let resumeErr: unknown = 'resume never called'
    await catchErr(() => handleAbnormalEnd(card(id), {
      db: getDb(),
      now: () => Date.now(),
      // A segment that died mid-turn: a tool call with no result.
      readLines: () => [JSON.stringify({ type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } })],
      resume: (obj, message) => {
        getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(obj.id)
        resumeErr = null
        try { sendFollowUp(obj.session_id!, message, obj) } catch (e) { resumeErr = e; throw e }
      },
      noteStartReason: () => {},
      notify: () => {},
      broadcast: () => {},
    }))
    expectBlocked(resumeErr, id, before)
    expectBlocked(await catchErr(() => sendFollowUp(card(id).session_id, 'retry', card(id))), id, before)
  })

  it('stall watchdog restart: its start dep is startSession', async () => {
    const id = addCard({ status: 'working' })
    const before = sessionStarts(id)
    expectBlocked(await catchErr(() => startSession(card(id))), id, before)
  })

  it('reopen of a done card: reopenObjective', async () => {
    const id = addCard({ status: 'done' })
    getDb().prepare("INSERT INTO session_intel (session_id, objective_id, started_at, ended_at) VALUES (?, ?, datetime('now'), datetime('now'))").run(card(id).session_id, id)
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    const before = sessionStarts(id)
    expectBlocked(await catchErr(() => reopenObjective(card(id))), id, before)
  })

  it('decision restart: the production decision deps deliver through sendFollowUp, which refuses', async () => {
    const id = addCard({ status: 'working' })
    const before = sessionStarts(id)
    const deps = liveDecisionApplyDeps(OWNER)
    expectBlocked(await catchErr(() => deps.sendFollowUp(card(id).session_id, '[decision #1] You chose A', card(id), { kind: 'system', label: 'decision' } as never)), id, before)
  })
})

describe('repeated attempts spawn nothing, note once, ask once', () => {
  it('ten follow-ups and wakes: zero spawns, ONE decision, ONE blocked note, no "start without" option', async () => {
    const a = addCard({ status: 'working' })
    const b = addCard({ status: 'working' })
    for (let i = 0; i < 5; i++) {
      await catchErr(() => sendFollowUp(card(a).session_id, `nudge ${i}`, card(a)))
      await catchErr(() => sendFollowUpHeld(card(b).session_id, `wake ${i}`, card(b)))
    }
    await catchErr(() => startSession(card(a)))
    expect(spawnInTmux).not.toHaveBeenCalled()
    expect(sessionStarts(a) + sessionStarts(b)).toBe(0)
    const open = openDecisions()
    expect(open).toHaveLength(1)
    const briefing = JSON.stringify(open[0])
    expect(briefing).toContain('GitHub')
    expect(briefing).not.toMatch(/Start the waiting cards without/i)
    expect(briefing).toContain('Keep the cards blocked')
    const notes = getDb().prepare("SELECT objective_id FROM activity_log WHERE json_extract(metadata, '$.kind') = 'card_access_wait'").all() as Loose[]
    expect(notes.map(n => n.objective_id).sort()).toEqual([a, b].sort())
    // Option B on this decision does NOT waive it: the next attempt is still blocked.
    getDb().prepare("UPDATE decisions SET state = 'decided', chosen = 'B' WHERE id = ?").run(open[0].id)
    const r = await pf.syncAccessGaps(getDb(), {})
    expect(r.waived).toEqual([])
    expect(await catchErr(() => sendFollowUp(card(a).session_id, 'again', card(a)))).toBeInstanceOf(pf.CardAccessBlockedError)
    expect(spawnInTmux).not.toHaveBeenCalled()
  })

  it('no secret value in any decision, gap row, note or error', async () => {
    const id = addCard({ status: 'working' })
    const err = await catchErr(() => sendFollowUp(card(id).session_id, 'go', card(id)))
    const everything = JSON.stringify([
      (err as Error).message,
      getDb().prepare('SELECT * FROM decisions').all(),
      getDb().prepare('SELECT * FROM card_access_gaps').all(),
      getDb().prepare('SELECT * FROM activity_log').all(),
    ])
    expect(everything).not.toContain(PAT)
  })
})

describe('other causes', () => {
  it('no GitHub connection and no fallback identity: not_connected + no_git_identity', () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const c = guard.checkGithubAccess(getDb(), card(addCard({ agent_context: 'general', owner_bot: null })), () => false)
    expect(c?.causes.map(x => x.code)).toEqual(['not_connected', 'no_git_identity'])
  })

  it('connected but the install has no fallback identity is fine: the owner identity is used', () => {
    const c = guard.checkGithubAccess(getDb(), card(addCard({ agent_context: 'general', owner_bot: null })), () => false)
    expect(c?.causes).toEqual([])
  })

  it('a GH_TOKEN secret the card holds is auth, but a missing identity still blocks', () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const holds = (n: string) => n === 'GH_TOKEN'
    expect(guard.checkGithubAccess(getDb(), card(addCard({ agent_context: 'general', owner_bot: null })), holds)?.causes.map(x => x.code)).toEqual(['no_git_identity'])
    process.env.OK_FALLBACK_GIT_NAME = 'Install Bot'
    process.env.OK_FALLBACK_GIT_EMAIL = 'bot@example.com'
    try {
      expect(guard.checkGithubAccess(getDb(), card(addCard({ agent_context: 'general', owner_bot: null })), holds)?.causes).toEqual([])
    } finally {
      delete process.env.OK_FALLBACK_GIT_NAME
      delete process.env.OK_FALLBACK_GIT_EMAIL
    }
  })

  it('the repo is linked only to another workspace: repo_not_linked', () => {
    getDb().prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('other', 'other')`).run()
    const c = guard.checkGithubAccess(getDb(), card(addCard({ workspace: 'other', agent_context: 'general', owner_bot: null })), () => false)
    expect(c?.causes.map(x => x.code)).toEqual(['repo_not_linked'])
  })

  it('the live push check says no push: push_denied blocks the follow-up; unknown never blocks', async () => {
    const id = addCard({ status: 'working', agent_context: 'general', owner_bot: null })
    guard.setGithubPushProbe(async () => ({ push: null }))
    await guard.refreshGithubPush(getDb(), card(id))
    sendFollowUp(card(id).session_id, 'go', card(id))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
    spawnInTmux.mockClear()
    guard.setGithubPushProbe(async () => ({ push: false, code: 'push_denied' }))
    await guard.refreshGithubPush(getDb(), card(id))
    expectBlocked(await catchErr(() => sendFollowUp(card(id).session_id, 'go', card(id))), id, sessionStarts(id))
    expect(card(id).status).toBe('queue')
  })
})

describe('not affected', () => {
  it('a card without create_pr spawns as before, even with no GitHub at all', () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const id = addCard({ status: 'working', create_pr: 0 })
    sendFollowUp(card(id).session_id, 'go', card(id))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
  })

  it('a planner respawn is not held (it writes no commits)', () => {
    const id = addCard({ status: 'planning' })
    sendFollowUp(`cc-plan-${id}-1`, 'revise the plan', card(id))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
  })

  it('the kill switch respawns as before', () => {
    getDb().prepare(`INSERT INTO settings (key, value) VALUES (?, '0')`).run(pf.PREFLIGHT_SETTING)
    const id = addCard({ status: 'working' })
    sendFollowUp(card(id).session_id, 'go', card(id))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
  })
})

describe('unblock when access is fixed', () => {
  it('the tick clears the block, withdraws the decision and restarts the queued card; a review card is unblocked, not restarted', async () => {
    const queued = addCard({ status: 'working' })
    const inReview = addCard({ status: 'review' })
    await catchErr(() => sendFollowUp(card(queued).session_id, 'go', card(queued)))
    await catchErr(() => startSession(card(inReview)))
    expect(card(queued).status).toBe('queue')
    expect(card(inReview).status).toBe('review')
    const [d] = openDecisions()
    expect(d).toBeTruthy()

    // Nothing fixed: the tick restarts nothing and the block stays.
    const started: number[] = []
    const startCard = async (cid: number) => {
      try { await startSession(card(cid)) } catch { return false }
      started.push(cid)
      return true
    }
    await pf.syncAccessGaps(getDb(), { startCard })
    expect(started).toEqual([])
    expect(card(queued).blocked_reason).toBe(guard.GITHUB_BLOCKED_REASON)

    // The fix from the incident: the cards move to the example-cto agent (GitHub on its pack).
    getDb().prepare("UPDATE objectives SET agent_context = 'example-cto' WHERE id IN (?, ?)").run(queued, inReview)
    const r = await pf.syncAccessGaps(getDb(), { startCard: async (cid) => { started.push(cid); return true } })
    expect(r.resolved).toHaveLength(1)
    expect(started).toEqual([queued])
    for (const cid of [queued, inReview]) {
      expect(card(cid).blocked_reason).toBeNull()
      expect(Number(card(cid).has_blockers)).toBe(0)
    }
    expect((getDb().prepare('SELECT state FROM decisions WHERE id = ?').get(d.id) as Loose).state).toBe('withdrawn')
    // And the next follow-up spawns.
    sendFollowUp(card(inReview).session_id, 'go', card(inReview))
    expect(spawnInTmux).toHaveBeenCalledTimes(1)
  })

  it('a blocked_reason set by something else is never overwritten or cleared', async () => {
    const id = addCard({ status: 'working' })
    getDb().prepare("UPDATE objectives SET blocked_reason = 'spend-guard' WHERE id = ?").run(id)
    await catchErr(() => sendFollowUp(card(id).session_id, 'go', card(id)))
    expect(card(id).blocked_reason).toBe('spend-guard')
    pf.clearGithubBlock(getDb(), id)
    expect(card(id).blocked_reason).toBe('spend-guard')
  })
})
