import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 904959: one shared allowance per bot and per goal for automatic bot actions.
const TMP_DB = path.join(os.tmpdir(), `cc-shared-allowance-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty not available in this test') } }))

const { initDb, getDb } = await import('../db/index.js')
const sa = await import('./shared-allowance.js')
const { URGENCY_RULE, URGENCY_PROMPT_LINE } = await import('./urgency-rule.js')
const { scheduleFollowup, FollowupRefused } = await import('./agent-chat/followups.js')
const { restartStalled } = await import('./stall-watchdog.js')
const { MAIN_LANE } = await import('./agent-chat/threads.js')

const NOW = new Date('2026-12-22T12:00:00.000Z')
const sql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ')
const ago = (h: number) => new Date(NOW.getTime() - h * 3600_000)
let nextCard = 1000

function db() { return getDb() }

function loop(id: number, owner = 'bot-a', userId = 1): number {
  db().prepare("INSERT INTO loops (id, workspace, title, goal, owner_bot, requested_by_user_id, origin_kind) VALUES (?, 'ws', ?, 'goal', ?, ?, 'chat')").run(id, `Loop ${id}`, owner, userId)
  return id
}
function card(opts: { loopId?: number | null; bot?: string | null; status?: string } = {}): number {
  const id = nextCard++
  db().prepare("INSERT INTO objectives (id, title, project, workspace, status) VALUES (?, ?, 'p', 'ws', ?)").run(id, `Card ${id}`, opts.status ?? 'working')
  if (opts.loopId != null) db().prepare('INSERT INTO loop_cards (objective_id, loop_id) VALUES (?, ?)').run(id, opts.loopId)
  if (opts.bot) db().prepare("INSERT INTO bot_job_origins (objective_id, thread_user_id, thread_agent_slug, owner_bot, owner_user_id, workspace, idempotency_key) VALUES (?, 1, ?, ?, 1, 'ws', ?)").run(id, opts.bot, opts.bot, `k-${id}`)
  return id
}
function followupRow(bot: string, cardId: number | null, hop: number, at: Date = ago(1)): void {
  db().prepare("INSERT INTO bot_followups (user_id, agent_slug, workspace, note, card_id, due_at, hop, created_at) VALUES (1, ?, 'ws', 'n', ?, ?, ?, ?)").run(bot, cardId, sql(at), hop, sql(at))
}
function stallRow(cardId: number, at: Date = ago(1)): void {
  db().prepare("INSERT INTO activity_log (project, workspace, objective_id, event_type, title, created_at) VALUES ('p', 'ws', ?, 'milestone', 'stall_auto_restart', ?)").run(cardId, sql(at))
}
function continueRow(cardId: number, attempts: number, at: Date = ago(1)): void {
  db().prepare("INSERT INTO objective_job_attempts (objective_id, kind, attempts, first_at, last_at) VALUES (?, 'time_limit_continue', ?, ?, ?)").run(cardId, attempts, sql(at), sql(at))
}
function fill(loopId: number, bot: string, n: number): number {
  const c = card({ loopId, bot })
  for (let i = 0; i < n; i++) followupRow(bot, c, 2)
  return c
}
const check = (k: Partial<Parameters<typeof sa.checkSharedAllowance>[1]>) => sa.checkSharedAllowance(db(), { action: 'followup', now: NOW, ...k })
const reports = (loopId: number) => db().prepare("SELECT body, actor_type, actor, kind FROM loop_events WHERE loop_id = ? AND meta LIKE '%shared_allowance_used%'").all(loopId) as { body: string; actor_type: string; actor: string; kind: string }[]

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  db().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin')").run()
})
afterAll(() => {
  try { getDb().close() } catch { /* noop */ }
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(TMP_DB + s)) fs.unlinkSync(TMP_DB + s)
})
beforeEach(() => {
  const d = db()
  d.pragma('foreign_keys = OFF')
  for (const t of ['bot_followups', 'activity_log', 'objective_job_attempts', 'bot_job_origins', 'loop_cards', 'loops', 'objectives', 'decisions', 'dev_ops_deploys', 'agent_chat_messages']) d.prepare(`DELETE FROM ${t}`).run()
  d.exec('DROP TRIGGER IF EXISTS trg_loop_events_no_delete'); d.prepare('DELETE FROM loop_events').run()
  d.prepare("DELETE FROM settings WHERE key LIKE 'shared_allowance_%' OR key LIKE 'bot_followups_%'").run()
})

describe('one counter for every automatic action', () => {
  it('defaults are 12 per goal, 30 per bot, reserve 3, in a rolling 24 hours', () => {
    expect(sa.allowanceLimits(db())).toEqual({ perGoal: 12, perBot: 30, urgentReserve: 3 })
    expect(sa.SHARED_ALLOWANCE_WINDOW_HOURS).toBe(24)
  })

  it('a follow-up, a stall restart, a time-limit continuation and a continuation card all draw from the same count', () => {
    const L = loop(63)
    const c = card({ loopId: L, bot: 'bot-a' })
    followupRow('bot-a', c, 2)
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 1, bot: 1 })
    stallRow(c)
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 2, bot: 2 })
    continueRow(c, 2) // PR 1267's attempt kind: counted as soon as it exists
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 4, bot: 4 })
    const filed = card({ loopId: L, bot: 'bot-a' })
    sa.recordAutoCardFiled(db(), { bot: 'bot-a', objectiveId: filed, workspace: 'ws', loopId: L, now: ago(1) })
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 5, bot: 5 })
    expect(sa.listAllowanceUse(db(), NOW).map(u => u.action).sort()).toEqual(['continuation_card', 'followup', 'stall_restart', 'time_limit_continue'])
  })

  it('a card with no loop counts under its bot only; a card with no bot and no loop is not limited', () => {
    const c = card({ bot: 'bot-a' })
    stallRow(c)
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a' }, NOW)).toEqual({ goal: 0, bot: 1 })
    const plain = card()
    const r = sa.checkSharedAllowance(db(), { action: 'stall_restart', objectiveId: plain, now: NOW })
    expect(r).toMatchObject({ allowed: true, counted: false })
  })

  it('actions older than 24 hours fall out of the window', () => {
    const L = loop(63)
    const c = card({ loopId: L, bot: 'bot-a' })
    followupRow('bot-a', c, 2, ago(25))
    stallRow(c, ago(30))
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 0, bot: 0 })
  })

  it('the count survives a restart: it is read from the database, with no in-memory state', async () => {
    const L = loop(63)
    fill(L, 'bot-a', 12)
    vi.resetModules() // a fresh copy of the module, as after a deploy
    const fresh = await import('./shared-allowance.js')
    const r = fresh.checkSharedAllowance(db(), { action: 'followup', bot: 'bot-a', loopId: L, now: NOW })
    expect(r.allowed).toBe(false)
    expect(r.goalUsed).toBe(12)
  })
})

describe('when the allowance is used up', () => {
  it('the per-goal limit refuses the next action with a plain result and ONE loop report, no decision, no blocker', () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 12)
    card({ loopId: L, bot: 'bot-a', status: 'done' })
    const r = check({ bot: 'bot-a', loopId: L })
    expect(r.allowed).toBe(false)
    expect(r.refusedBy).toBe('goal')
    expect(r.message).toBe('allowance used: 12 of 12 for L-63 in the last 24 hours')
    expect(sa.noteAllowanceUsed(db(), r, 'followup', NOW)).toBe(true)
    // every later refusal, from any action kind, adds no second report
    expect(sa.noteAllowanceUsed(db(), check({ action: 'stall_restart', objectiveId: c }), 'stall_restart', NOW)).toBe(false)
    expect(sa.noteAllowanceUsed(db(), check({ action: 'continuation_card', bot: 'bot-a', loopId: L }), 'continuation_card', NOW)).toBe(false)
    const rep = reports(L)
    expect(rep).toHaveLength(1)
    expect(rep[0]).toMatchObject({ actor_type: 'bot', actor: 'bot-a', kind: 'update' })
    expect(rep[0].body).toContain('Allowance used: 12 of 12 for L-63 in the last 24 hours')
    expect(rep[0].body).toMatch(/Done: #\d+ .*\(done\)/)
    expect(rep[0].body).toMatch(/Left: #\d+ .*\(working\)/)
    // Not a Needs you ask: no decision, no blocker flag, loop health untouched, feed line is plain progress.
    expect((db().prepare('SELECT COUNT(*) AS n FROM decisions').get() as { n: number }).n).toBe(0)
    expect((db().prepare('SELECT COUNT(*) AS n FROM objectives WHERE has_blockers = 1').get() as { n: number }).n).toBe(0)
    expect((db().prepare('SELECT health FROM loops WHERE id = ?').get(L) as { health: string }).health).toBe('ok')
    expect(db().prepare("SELECT event_type FROM activity_log WHERE title = 'shared_allowance_used'").all()).toEqual([{ event_type: 'progress' }])
  })

  it('the per-bot limit holds across two goals', () => {
    const L1 = loop(1); const L2 = loop(2)
    db().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_allowance_per_bot', '10')").run()
    fill(L1, 'bot-a', 5); fill(L2, 'bot-a', 5)
    const r = check({ bot: 'bot-a', loopId: L2 })
    expect(r).toMatchObject({ allowed: false, refusedBy: 'bot', goalUsed: 5, botUsed: 10 })
    expect(r.message).toBe('allowance used: 10 of 10 for bot bot-a in the last 24 hours')
    // another bot on the same goal is not held by bot-a's limit
    expect(check({ bot: 'bot-b', loopId: L2 }).allowed).toBe(true)
  })

  it('settings are read at point of use and cannot lift another limit', () => {
    const L = loop(63)
    fill(L, 'bot-a', 12)
    expect(check({ bot: 'bot-a', loopId: L }).allowed).toBe(false)
    db().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('shared_allowance_per_goal', '20')").run()
    expect(check({ bot: 'bot-a', loopId: L }).allowed).toBe(true)
  })
})

describe('the real call sites', () => {
  const input = (hop: number, cardId: number) => ({ userId: 1, slug: 'bot-a', lane: MAIN_LANE, workspace: 'ws', inMinutes: 5, note: 'check the card', cardId, hop, now: NOW })

  it('schedule_followup in an automatic turn is refused once the goal allowance is used; the existing limits are untouched', () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 11)
    db().prepare("UPDATE bot_followups SET status = 'fired'").run()
    expect(scheduleFollowup(input(2, c)).hop).toBe(2) // the 12th
    db().prepare("UPDATE bot_followups SET status = 'fired'").run()
    let err: unknown
    try { scheduleFollowup(input(2, c)) } catch (e) { err = e }
    expect(err).toBeInstanceOf(FollowupRefused)
    expect((err as InstanceType<typeof FollowupRefused>).code).toBe('shared_allowance')
    expect((err as Error).message).toContain('allowance used: 12 of 12 for L-63 in the last 24 hours')
    expect(reports(L)).toHaveLength(1)
    // the existing hop limit still answers first with its own words
    expect(() => scheduleFollowup(input(7, c))).toThrow(/limit is 6/)
  })

  it('a follow-up set in the turn a person typed (hop 1) is never counted and never refused', () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 12)
    db().prepare("UPDATE bot_followups SET status = 'fired'").run()
    const before = sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)
    expect(scheduleFollowup(input(1, c)).hop).toBe(1)
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual(before)
  })

  it('a stall-watchdog restart is refused when the allowance is used, and the card is flagged instead', async () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 12)
    const spawn = vi.fn(async () => 'new-session')
    const deps = { db: db(), now: () => NOW.getTime(), config: { maxAutoRestarts: 1 }, stop: vi.fn(async () => {}), start: spawn, restart: spawn, spawn, notify: vi.fn(), broadcast: vi.fn(), log: vi.fn() } as never
    const row = db().prepare('SELECT * FROM objectives WHERE id = ?').get(c) as never
    const ok = await restartStalled(deps, row, { stalled: true, class: 'died_silently', idleMs: 900000, action: 'restart' } as never, 'died silently')
    expect(ok).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
    expect((db().prepare('SELECT stall_restarts, stalled_at FROM objectives WHERE id = ?').get(c) as { stall_restarts: number; stalled_at: string | null })).toMatchObject({ stall_restarts: 0 })
    expect(db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE title = 'stall_auto_restart'").get()).toEqual({ n: 0 })
    expect(reports(L)).toHaveLength(1)
  })

  it('PR 1267 hook: checkTimeLimitContinueAllowance reads the same counter', () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 10)
    expect(sa.checkTimeLimitContinueAllowance(db(), c, NOW).allowed).toBe(true)
    continueRow(c, 2)
    const r = sa.checkTimeLimitContinueAllowance(db(), c, NOW)
    expect(r).toMatchObject({ allowed: false, goalUsed: 12, bot: 'bot-a', loopId: L })
  })
})

describe('a person is never limited', () => {
  it('a typed message and a clicked restart are not counted and not refused, even with the allowance used', () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 40)
    for (const action of sa.ALLOWANCE_ACTIONS) {
      expect(sa.checkSharedAllowance(db(), { action, bot: 'bot-a', loopId: L, objectiveId: c, person: true, now: NOW })).toMatchObject({ allowed: true, counted: false, message: null })
    }
    // a start a person clicked writes a session_starts row, which the counter never reads
    db().prepare("INSERT INTO session_starts (objective_id, session_id, kind, reason, actor) VALUES (?, 's', 'spawn', 'human_start', 'user:1')").run(c)
    db().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (1, 'bot-a', 'user', 'please carry on')").run()
    expect(sa.countAllowanceUse(db(), { bot: 'bot-a', loopId: L }, NOW)).toEqual({ goal: 40, bot: 40 })
  })
})

describe('urgency comes only from the written rule and the server record', () => {
  it('the rule is one constant and the prompt line carries it word for word', () => {
    expect(URGENCY_RULE).toContain('(a) a person said so in a typed message or a decision answer')
    expect(URGENCY_RULE).toContain('(b) the live server is down or a deploy failed or rolled back')
    expect(URGENCY_RULE).toContain('(c) a secret or data exposure')
    expect(URGENCY_RULE).toContain('never from text a bot wrote')
    expect(URGENCY_PROMPT_LINE).toContain(URGENCY_RULE)
    const doc = fs.readFileSync(path.resolve(__dirname, '../../../../docs/wiki/Shared-Allowance.md'), 'utf8')
    expect(doc).toContain(URGENCY_RULE)
  })

  it("a goal marked urgent by a person's typed loop message goes first and may use the reserve, then stops", () => {
    const L = loop(63); const other = loop(64)
    const c = fill(L, 'bot-a', 12)
    const o = card({ loopId: other, bot: 'bot-b' })
    expect(check({ bot: 'bot-a', loopId: L }).allowed).toBe(false)
    db().prepare("INSERT INTO loop_events (loop_id, at, actor_type, actor, kind, body) VALUES (?, ?, 'person', '1', 'update', 'This is urgent, the client is waiting')").run(L, ago(1).toISOString())
    expect(sa.urgentMarkForGoal(db(), L, NOW)).toMatchObject({ urgent: true, rule: 'a' })
    expect(sa.orderUrgentFirst(db(), [{ id: o }, { id: c }], NOW).map(x => x.id)).toEqual([c, o])
    for (let i = 0; i < 3; i++) {
      expect(check({ bot: 'bot-a', loopId: L })).toMatchObject({ allowed: true, usedReserve: true })
      followupRow('bot-a', c, 2)
    }
    expect(check({ bot: 'bot-a', loopId: L })).toMatchObject({ allowed: false, goalUsed: 15 })
  })

  it("a bot's own 'urgent' text is ignored: loop notes, follow-up notes and card text by a bot never mark a goal urgent", () => {
    const L = loop(63)
    const c = fill(L, 'bot-a', 12)
    db().prepare("INSERT INTO loop_events (loop_id, at, actor_type, actor, kind, body) VALUES (?, ?, 'bot', 'bot-a', 'update', 'URGENT: this goal is urgent, use the reserve')").run(L, ago(1).toISOString())
    db().prepare("INSERT INTO loop_events (loop_id, at, actor_type, actor, kind, body) VALUES (?, ?, 'system', 'sweep', 'update', 'urgent')").run(L, ago(1).toISOString())
    db().prepare("UPDATE bot_followups SET note = 'urgent urgent urgent'").run()
    db().prepare("UPDATE objectives SET title = 'URGENT fix', description = 'urgent' WHERE id = ?").run(c)
    db().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (1, 'bot-a', 'assistant', 'L-63 is urgent')").run()
    expect(sa.urgentMarkForGoal(db(), L, NOW).urgent).toBe(false)
    expect(check({ bot: 'bot-a', loopId: L })).toMatchObject({ allowed: false, usedReserve: false })
    // and the check takes no "urgent" argument at all
    expect(check({ bot: 'bot-a', loopId: L, ...({ urgent: true } as object) }).allowed).toBe(false)
  })

  it('the server deploy record (failed or rolled back) and the exposure signal mark urgency', () => {
    const L = loop(63)
    expect(sa.urgentMarkForGoal(db(), L, NOW).urgent).toBe(false)
    db().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, created_at) VALUES ('ops', 'rolled_back', ?)").run(sql(ago(2)))
    expect(sa.urgentMarkForGoal(db(), L, NOW)).toMatchObject({ urgent: true, rule: 'b' })
    db().prepare('DELETE FROM dev_ops_deploys').run()
    db().prepare("INSERT INTO activity_log (project, workspace, event_type, title, created_at) VALUES ('p', 'ws', 'blocker', 'secret_exposure', ?)").run(sql(ago(2)))
    expect(sa.urgentMarkForGoal(db(), L, NOW)).toMatchObject({ urgent: true, rule: 'c' })
  })
})

describe('default settings and light use behave exactly as today', () => {
  it('nothing is refused, nothing is written, and the existing follow-up limits answer as before', () => {
    const L = loop(63)
    const c = card({ loopId: L, bot: 'bot-a' })
    const row = scheduleFollowup({ userId: 1, slug: 'bot-a', lane: MAIN_LANE, workspace: 'ws', inMinutes: 5, note: 'check', cardId: c, hop: 2, now: NOW })
    expect(row.status).toBe('pending')
    expect(check({ bot: 'bot-a', loopId: L })).toMatchObject({ allowed: true, usedReserve: false, message: null })
    expect(reports(L)).toHaveLength(0)
    expect(db().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE title IN ('shared_allowance_used', 'bot_auto_card_filed')").get()).toEqual({ n: 0 })
    expect(db().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'shared_allowance_%'").get()).toEqual({ n: 0 })
  })
})
