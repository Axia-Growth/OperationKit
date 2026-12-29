// A bot gives a card a time limit when it files it (obj 902644).
//
// Through the real chat tools (runChatTool), the real start guard, the real
// queue auto-starter tick and the real runner stop, on a real (temp) SQLite DB:
//   1. a limit within the admin's cap is put on the card and the card starts
//   2. a limit above the cap is refused, naming the cap; nothing is filed
//   3. no limit anywhere: the card is filed, does not start, and the result
//      says why in one line and names the setting
//   4. a workspace limit alone still lets the card start (no per-card row)
//   5. the runner stops the card at the bot-set limit
//   6. a retry that adds a limit puts it on the card already filed
//   7. repo_session_start takes the same parameter under the same cap
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-card-time-limit-xxxx'
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-time-limit-'))
const TMP_DB = path.join(TMP, 'db.sqlite')
process.env.DB_PATH = TMP_DB
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
const TMP_KB = path.join(TMP, 'kb')
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
const TMP_AGENTS = path.join(TMP, 'agents')
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'dev'), { recursive: true })
fs.writeFileSync(path.join(TMP_AGENTS, 'dev', 'agent.yaml'), 'name: Operation Kit Dev\ndescription: Builds things\ntools: [create_objective]\nknowledge_folders: [shared]\nsystem_prompt: You help.\n')

vi.mock('../../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('../notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('../session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
const killedTmux: string[] = []
vi.mock('../session-control.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, killTmuxByName: (name: string) => { killedTmux.push(name); return true } }
})

const { initDb, getDb } = await import('../../db/index.js')
const { runChatTool } = await import('./tools.js')
const { grantBotWorkspace } = await import('./bot-workspaces.js')
const { setFullAccess } = await import('./bot-full-access.js')
const { createWorkspace } = await import('../workspaces.js')
const { resolveConfiguredCeiling } = await import('../job-accounting.js')
const { enforceRunningCeiling, timeLimitContinueHooks } = await import('../poller-loop.js')
const { MAX_TIME_LIMIT_CONTINUES, TIME_LIMIT_AUTO_CONTINUE_KEY, timeLimitAutoContinueKey, timeLimitContinuesUsed, decideTimeLimitContinue } = await import('../time-limit-continue.js')
const { recordSessionSpawn } = await import('../session-spawn-clock.js')
const { getJobOrigin } = await import('../bots/bot-jobs.js')
const { runQueueAutostartTick, parseWorkspaceList, ENABLED_AT_PREFIX, WORKSPACES_KEY } = await import('../queue-autostart.js')
const { resolveBotTimeLimitCap, botTimeLimitCapKey, JOB_TIME_LIMIT_SETTING_PATH } = await import('../bot-time-limit.js')
type Agent = import('./agent-defs.js').ChatAgent

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const WS = 'growth'
const MIN = 60_000
const NOW = new Date('2026-12-08T12:00:00Z')

function bot(): Agent {
  return {
    slug: 'dev', name: 'Operation Kit Dev', description: 'Builds things', avatar: '', colour: 'blue', system_prompt: 'You help.',
    knowledge_folders: ['shared'], tools: ['create_objective', 'get_objective', 'list_objectives'], model: null, provider: null, schedules: [],
    version: null, author: null, how_to_use: '', example_prompts: [], source: 'file', file: '/dev/null',
  }
}

const starts: number[] = []
const host = {
  async startCard(id: number) {
    starts.push(id)
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    return { ok: true, status: 'working' }
  },
  async messageCard() { return { ok: true, status: 'working' } },
}
const ctx = () => ({ userId: ADMIN, username: 'jordan', workspace: WS, agent: bot(), kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, now: () => NOW, fullAccessHost: host })

const create = (args: Loose) => runChatTool(ctx(), 'create_objective', args).then(r => r as Loose)
const repo = (args: Loose) => runChatTool(ctx(), 'repo_session_start', { project: 'growth-site', ...args }).then(r => r as Loose)
const cards = () => getDb().prepare("SELECT id, title, status FROM objectives WHERE title != 'seed repo card' ORDER BY id").all() as { id: number; title: string; status: string }[]
const setSetting = (key: string, value: string) =>
  getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
const workspaceLimit = (minutes: number) => setSetting(`job_wallclock_ceiling_ms:${WS}`, String(minutes * MIN))
const defaultCap = (minutes: number) => setSetting('job_bot_time_limit_cap_ms', String(minutes * MIN))
const botCap = (minutes: number) => setSetting(botTimeLimitCapKey(WS), String(minutes * MIN))
const pinned = (id: number) =>
  getDb().prepare('SELECT wallclock_ceiling_ms, cost_ceiling_usd, ceiling_source FROM objective_job_accounting WHERE objective_id = ?').get(id) as
    | { wallclock_ceiling_ms: number | null; cost_ceiling_usd: number | null; ceiling_source: string | null }
    | undefined

/** Switch queue auto-start on for the workspace, an hour ago. */
function enableQueueAutostart() {
  const db = getDb()
  const cur = parseWorkspaceList((db.prepare('SELECT value FROM settings WHERE key = ?').get(WORKSPACES_KEY) as { value?: string } | undefined)?.value)
  if (!cur.includes(WS)) setSetting(WORKSPACES_KEY, [...cur, WS].join(','))
  db.prepare("INSERT INTO settings (key, value) VALUES (?, datetime('now', '-60 minutes')) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(ENABLED_AT_PREFIX + WS)
}
const queueStart = vi.fn(async (o: { id: number }) => `sess-${o.id}`)
const tick = () =>
  runQueueAutostartTick({ db: getDb(), env: { CC_QUEUE_AUTOSTART_GRACE_MIN: '0' }, start: queueStart as never, seatCheck: () => ({ ok: true, engine: 'claude' }) as never })

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'jordan', 'x', 'admin')`).run(ADMIN)
  createWorkspace({ slug: WS, name: 'Growth', default_agent_pool: ['general'] })
  db.prepare(
    `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, project)
     VALUES ('seed repo card', 'x', ?, 'done', 'task', 'general', ?, ?, 'general', 'growth-site')`,
  ).run(WS, ADMIN, ADMIN)
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['objective_job_attempts', 'decisions', 'agent_chat_cards', 'bot_job_origins', 'idempotency_keys', 'agent_chat_bot_access', 'agent_chat_bot_workspaces', 'agent_chat_bot_full_access', 'agent_chat_bot_full_access_audit', 'objective_job_accounting']) {
    db.prepare(`DELETE FROM ${t}`).run()
  }
  db.prepare("DELETE FROM objectives WHERE title != 'seed repo card'").run()
  db.prepare("DELETE FROM settings WHERE key LIKE 'job_%' OR key LIKE 'queue_autostart%' OR key = 'duplicate_guard_enabled'").run()
  starts.length = 0
  killedTmux.length = 0
  queueStart.mockClear()
  grantBotWorkspace('dev', WS, 'jordan')
  setFullAccess('dev', WS, { enabled: true }, { id: ADMIN, username: 'jordan' }, NOW)
})

describe('the cap is the admin\'s, and this code holds no number', () => {
  it('nothing saved → no cap; the job time limit stands in; an explicit cap wins', () => {
    expect(resolveBotTimeLimitCap(getDb(), WS)).toEqual({ minutes: null, source: 'none' })
    workspaceLimit(30)
    expect(resolveBotTimeLimitCap(getDb(), WS)).toEqual({ minutes: 30, source: 'time_limit' })
    botCap(90)
    expect(resolveBotTimeLimitCap(getDb(), WS)).toEqual({ minutes: 90, source: 'cap' })
    // Another workspace gets nothing from this one's settings.
    expect(resolveBotTimeLimitCap(getDb(), 'elsewhere')).toEqual({ minutes: null, source: 'none' })
  })

  it('decision #405: the install-wide default cap covers every workspace without its own cap, which overrides it', () => {
    workspaceLimit(30)
    defaultCap(120)
    expect(resolveBotTimeLimitCap(getDb(), WS)).toEqual({ minutes: 120, source: 'default_cap' })
    expect(resolveBotTimeLimitCap(getDb(), 'elsewhere')).toEqual({ minutes: 120, source: 'default_cap' })
    botCap(15)
    expect(resolveBotTimeLimitCap(getDb(), WS)).toEqual({ minutes: 15, source: 'cap' })
    expect(resolveBotTimeLimitCap(getDb(), 'elsewhere')).toEqual({ minutes: 120, source: 'default_cap' })
  })
})

describe('create_objective under the install-wide default cap (decision #405)', () => {
  it('with only the default cap saved, a bot-set limit within it starts the card; above it is capped, filed, and the note names that setting', async () => {
    defaultCap(40) // no workspace cap, no job time limit anywhere
    enableQueueAutostart()
    const over = await create({ title: 'Check the ad budget', description: 'd', time_limit_minutes: 41 })
    expect(over.result).toMatchObject({ filed: true, will_start: true, time_limit_minutes: 40, time_limit_requested_minutes: 41 })
    expect(over.result.note).toMatch(
      /asked for 41, capped at 40.*most a bot may set in growth \(the admin's cap for bots in all workspaces\).*Tell the person.*Longest limit a bot may set, all workspaces \(minutes\)/,
    )
    expect(pinned(over.result.id)).toMatchObject({ wallclock_ceiling_ms: 40 * MIN, ceiling_source: 'bot:dev' })
    getDb().prepare('DELETE FROM objectives WHERE id = ?').run(over.result.id)
    const r = await create({ title: 'Check the ad spend', description: 'd', time_limit_minutes: 40 })
    expect(r.result).toMatchObject({ filed: true, will_start: true })
    // Within the cap nothing changes: no clamp note, no "requested" field.
    expect(r.result.note).not.toMatch(/capped/)
    expect(r.result.time_limit_requested_minutes).toBeUndefined()
    expect(pinned(r.result.id)).toMatchObject({ wallclock_ceiling_ms: 40 * MIN, ceiling_source: 'bot:dev' })
    expect((await tick()).started).toEqual([r.result.id])
  })

  it('a workspace cap below the default wins', async () => {
    defaultCap(120)
    botCap(20)
    const r = await create({ title: 'Check the ad spend', description: 'd', time_limit_minutes: 21 })
    expect(r.result.note).toMatch(/asked for 21, capped at 20.*\(the admin's cap for bots in this workspace\)/)
    expect(pinned(r.result.id)?.wallclock_ceiling_ms).toBe(20 * MIN)
  })
})

describe('create_objective with time_limit_minutes', () => {
  it('a limit within the cap is put on the card, the card is cleared to start and the queue auto-starter starts it', async () => {
    botCap(60) // no workspace job time limit at all
    enableQueueAutostart()
    const r = await create({ title: 'Pull the weekly stats', description: 'Read-only pull.', time_limit_minutes: 45 })
    expect(r.result).toMatchObject({ filed: true, reused: false, will_start: true })
    expect(r.result.note).toMatch(/45-minute time limit and cleared to start/)
    const id = r.result.id as number
    expect(pinned(id)).toMatchObject({ wallclock_ceiling_ms: 45 * MIN, ceiling_source: 'bot:dev' })
    expect(resolveConfiguredCeiling(getDb(), id, WS)).toMatchObject({ wallclockMs: 45 * MIN, source: 'bot:dev' })
    expect(getJobOrigin(getDb(), id)!.start_mode).toBe('auto')

    const t = await tick()
    expect(t.started).toEqual([id])
    expect(queueStart).toHaveBeenCalledTimes(1)
    expect(cards()[0].status).toBe('working')
  })

  it('obj 904870: filed while queue auto-start is off, the note gives the current click path and does not promise a start after the switch-on', async () => {
    botCap(60)
    // Queue auto-start deliberately NOT switched on for the workspace.
    const r = await create({ title: 'Pull the weekly stats', description: 'Read-only pull.', time_limit_minutes: 5 })
    expect(r.result).toMatchObject({ filed: true, reused: false, will_start: false })
    const note = r.result.note as string
    expect(note).toContain("queue auto-start is OFF for workspace 'growth' (Automations > System > Queue auto-start, admins only)")
    expect(note).toContain('it stays queued even after an admin turns queue auto-start on there')
    expect(note).toContain('a person presses Start on this card, or a new card is filed after the switch-on')
    expect(note).not.toMatch(/Workflows > Runs/)
    expect(note).not.toMatch(/until an admin turns/i)
    expect(note).not.toMatch(/the queue picks it up/i)
    expect(getJobOrigin(getDb(), r.result.id)!.start_mode).toBe('manual')

    // What the wording describes: the switch goes on AFTER the card was filed, and the sweep leaves the card queued.
    const db = getDb()
    setSetting(WORKSPACES_KEY, WS)
    db.prepare("INSERT INTO settings (key, value) VALUES (?, datetime('now', '+60 seconds')) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(ENABLED_AT_PREFIX + WS)
    expect((await tick()).started).toEqual([])
    expect(cards()[0].status).toBe('queue')
  })

  it('a limit above the cap is set to the cap, the card is filed anyway, and the result says so in plain words (obj 904927)', async () => {
    botCap(30)
    const over = await create({ title: 'Rebuild the weekly report', description: 'd', time_limit_minutes: 120 })
    expect(over.result).toMatchObject({ filed: true, reused: false, time_limit_minutes: 30, time_limit_requested_minutes: 120 })
    expect(over.result.note).toMatch(/Card #\d+ EXISTS on the board/)
    expect(over.result.note).toMatch(/You asked for a 120-minute time limit; it was capped at 30 minutes \(asked for 120, capped at 30\).*Tell the person\. Only an admin can raise it/)
    expect(pinned(over.result.id)).toMatchObject({ wallclock_ceiling_ms: 30 * MIN, ceiling_source: 'bot:dev' })
    expect(cards()).toHaveLength(1)
    // With no explicit cap the workspace limit is the cap: a bot may shorten it, never raise it.
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(botTimeLimitCapKey(WS))
    workspaceLimit(30)
    const viaLimit = await create({ title: 'Audit the signup form', description: 'd', time_limit_minutes: 31 })
    expect(viaLimit.result.note).toMatch(/asked for 31, capped at 30.*\(the workspace job time limit\)/)
    expect(pinned(viaLimit.result.id)?.wallclock_ceiling_ms).toBe(30 * MIN)
    // A value that is not a number of minutes is still refused, and nothing is filed for it.
    for (const bad of [0, -5, 1.5, 'soon']) {
      await expect(create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: bad })).rejects.toThrow(/whole number of minutes/)
    }
    expect(cards()).toHaveLength(2)
    const shorter = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 10 })
    expect(pinned(shorter.result.id)?.wallclock_ceiling_ms).toBe(10 * MIN)
  })

  it('with no cap and no workspace limit a bot cannot set one: refused, naming the setting; nothing is filed', async () => {
    await expect(create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 30 })).rejects.toThrow(/cannot set a time limit in growth yet.*Automations > System > Queue auto-start > Job time limit \(minutes\).*NOT filed/)
    expect(cards()).toHaveLength(0)
  })

  it('no limit and no workspace limit: the card is filed, does not start, and the result says why in one line', async () => {
    enableQueueAutostart()
    const r = await create({ title: 'Pull the weekly stats', description: 'd' })
    expect(r.result).toMatchObject({ filed: true, will_start: false, status: 'queue' })
    const note = String(r.result.note)
    expect(note).toContain('It will NOT start by itself: it has no time limit')
    expect(note).toContain(JOB_TIME_LIMIT_SETTING_PATH)
    expect(note).toContain('time_limit_minutes')
    expect(note).not.toMatch(/job_ceiling_policy|settings\./) // no internals in the bot's line
    expect(pinned(r.result.id)?.wallclock_ceiling_ms ?? null).toBeNull()
    // The queue auto-starter refuses it too, so it stays queued for a person.
    const t = await tick()
    expect(t.started).toEqual([])
    expect(queueStart).not.toHaveBeenCalled()
    expect(cards()[0].status).toBe('queue')
  })

  it('a workspace limit alone lets the card start, with no per-card limit written', async () => {
    workspaceLimit(30)
    enableQueueAutostart()
    const r = await create({ title: 'Pull the weekly stats', description: 'd' })
    expect(r.result).toMatchObject({ filed: true, will_start: true })
    expect(pinned(r.result.id)?.wallclock_ceiling_ms ?? null).toBeNull()
    expect(resolveConfiguredCeiling(getDb(), r.result.id, WS)).toMatchObject({ wallclockMs: 30 * MIN, source: `workspace:${WS}` })
    expect((await tick()).started).toEqual([r.result.id])
  })

  it('the runner stops the card at the bot-set limit, not at the longer workspace one', async () => {
    workspaceLimit(60)
    const r = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 20 })
    const id = r.result.id as number
    const db = getDb()
    const run = (sid: string, ms: number) => {
      db.prepare("UPDATE objectives SET status = 'working', session_id = ? WHERE id = ?").run(sid, id)
      db.prepare('INSERT INTO session_leases (lease_key, objective_id, session_id, tmux_name) VALUES (?, ?, ?, ?)').run(`obj:${id}:${sid}`, id, sid, sid)
      recordSessionSpawn(db, sid, Date.now() - ms)
    }
    const row = () => db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as never
    const sid = `cc-${id}-s1`
    run(sid, 19 * MIN)
    expect(await enforceRunningCeiling(row())).toBe(false)
    expect(killedTmux).toEqual([])

    recordSessionSpawn(db, sid, Date.now() - (20 * MIN + 5_000))
    expect(await enforceRunningCeiling(row())).toBe(true)
    const c = db.prepare('SELECT status, ai_review_verdict, ai_review_findings, blocked_reason, stop_detail, session_id FROM objectives WHERE id = ?').get(id) as Loose
    expect(c.status).toBe('review')
    // obj 904958: the time-limit stop records its own stop reason, never an AI review verdict.
    expect(c.ai_review_verdict).toBeNull()
    expect(c.ai_review_findings).toBeNull()
    expect(c.blocked_reason).toBe('time-limit')
    expect(c.stop_detail).toContain('1200s ceiling')
    expect(c.stop_detail).toContain('bot:dev')
    expect(c.session_id).toBeNull()
    expect(killedTmux).toEqual([sid])
  })

  it('a retry that adds a limit puts it on the card already filed: one card, now cleared to start', async () => {
    const first = await create({ title: 'Pull the weekly stats', description: 'd' })
    expect(first.result.will_start).toBe(false)
    workspaceLimit(30) // an admin saves a limit, which is also the cap
    enableQueueAutostart()
    const again = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 15 })
    expect(again.result).toMatchObject({ filed: true, reused: true, id: first.result.id, will_start: true })
    expect(again.result.note).toMatch(/NOTHING new was filed.*15-minute time limit and is cleared to start/)
    expect(pinned(first.result.id)?.wallclock_ceiling_ms).toBe(15 * MIN)
    expect(cards()).toHaveLength(1)
    // A second retry never changes a limit already on the card.
    const third = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 25 })
    expect(third.result).toMatchObject({ reused: true, id: first.result.id })
    expect(pinned(first.result.id)?.wallclock_ceiling_ms).toBe(15 * MIN)
  })

  it('a replay that names ANOTHER workspace is capped by the card\'s own workspace cap, never the other one', async () => {
    const OTHER = 'other'
    try { createWorkspace({ slug: OTHER, name: 'Other', default_agent_pool: ['general'] }) } catch { /* made by an earlier run */ }
    grantBotWorkspace('dev', OTHER, 'jordan')
    botCap(30)
    setSetting(botTimeLimitCapKey(OTHER), String(600 * MIN))
    enableQueueAutostart()
    const first = await create({ title: 'Pull the weekly stats', description: 'd' })
    expect(first.result).toMatchObject({ filed: true, workspace: WS, will_start: false })
    // 600 is fine in OTHER, but the card sits in growth: it gets growth's 30, and the note says so.
    const over = await create({ title: 'Pull the weekly stats', description: 'd', workspace: OTHER, time_limit_minutes: 600 })
    expect(over.result).toMatchObject({ reused: true, id: first.result.id, time_limit_minutes: 30, time_limit_requested_minutes: 600 })
    expect(over.result.note).toMatch(/NOTHING new was filed.*30-minute time limit.*asked for 600, capped at 30.*most a bot may set in growth/)
    expect(pinned(first.result.id)?.wallclock_ceiling_ms).toBe(30 * MIN)
    expect(resolveConfiguredCeiling(getDb(), first.result.id, WS).wallclockMs).toBe(30 * MIN)
    expect(cards()).toHaveLength(1)
  })

  it('a replay that names ANOTHER workspace with a limit within the card\'s own cap pins it under the card\'s workspace', async () => {
    const OTHER = 'other'
    try { createWorkspace({ slug: OTHER, name: 'Other', default_agent_pool: ['general'] }) } catch { /* made by an earlier run */ }
    grantBotWorkspace('dev', OTHER, 'jordan')
    botCap(30)
    setSetting(botTimeLimitCapKey(OTHER), String(600 * MIN))
    enableQueueAutostart()
    const first = await create({ title: 'Pull the weekly stats', description: 'd' })
    const ok = await create({ title: 'Pull the weekly stats', description: 'd', workspace: OTHER, time_limit_minutes: 20 })
    expect(ok.result).toMatchObject({ reused: true, id: first.result.id })
    expect(ok.result.note).not.toMatch(/capped/)
    expect(pinned(first.result.id)?.wallclock_ceiling_ms).toBe(20 * MIN)
    expect(cards()).toHaveLength(1)
  })

  it('a replay pin keeps the card\'s own cost ceiling', async () => {
    const first = await create({ title: 'Pull the weekly stats', description: 'd' })
    getDb().prepare('INSERT INTO objective_job_accounting (objective_id, cost_ceiling_usd) VALUES (?, 7) ON CONFLICT(objective_id) DO UPDATE SET cost_ceiling_usd = 7').run(first.result.id)
    workspaceLimit(30)
    setSetting(`job_cost_ceiling_usd:${WS}`, '12')
    await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 15 })
    expect(pinned(first.result.id)).toMatchObject({ wallclock_ceiling_ms: 15 * MIN, cost_ceiling_usd: 7 })
  })

  it('a replay whose limit is not applied says so', async () => {
    workspaceLimit(30)
    const first = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 15 })
    const again = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 25 })
    expect(again.result.id).toBe(first.result.id)
    expect(again.result.note).toMatch(/The 25-minute time limit you passed was NOT applied/)
    const r1 = await repo({ title: 'Fix the footer', description: 'd', time_limit_minutes: 10 })
    const r2 = await repo({ title: 'Fix the footer', description: 'd', time_limit_minutes: 20 })
    expect(r2.result.id).toBe(r1.result.id)
    expect(r2.result.note).toMatch(/The 20-minute time limit you passed was NOT applied/)
  })

  it('the bot limit keeps the workspace\'s advisory cost ceiling on the card', async () => {
    workspaceLimit(30)
    setSetting(`job_cost_ceiling_usd:${WS}`, '12')
    const r = await create({ title: 'Pull the weekly stats', description: 'd', time_limit_minutes: 10 })
    expect(pinned(r.result.id)).toMatchObject({ wallclock_ceiling_ms: 10 * MIN, cost_ceiling_usd: 12 })
  })
})

describe('repo_session_start with time_limit_minutes', () => {
  it('a limit above the cap is set to the cap: the card is filed and started, and the note says so (obj 904927)', async () => {
    botCap(120)
    const over = await repo({ title: 'Fix the header link', description: 'd', time_limit_minutes: 121 })
    expect(over.result).toMatchObject({ filed: true, started: true, time_limit_minutes: 120, time_limit_requested_minutes: 121 })
    expect(over.result.note).toMatch(/is running in its own checkout.*asked for 121, capped at 120.*Tell the person/)
    expect(pinned(over.result.id)).toMatchObject({ wallclock_ceiling_ms: 120 * MIN, ceiling_source: 'bot:dev' })
    expect(starts).toEqual([over.result.id])
  })

  it('a limit within the cap is put on the card before it starts, with no cap note', async () => {
    botCap(120)

    const r = await repo({ title: 'Fix the footer link', description: 'd', time_limit_minutes: 90 })
    expect(r.result).toMatchObject({ filed: true, started: true, time_limit_minutes: 90 })
    expect(r.result.note).not.toMatch(/capped/)
    expect(r.result.time_limit_requested_minutes).toBeUndefined()
    expect(pinned(r.result.id)).toMatchObject({ wallclock_ceiling_ms: 90 * MIN, ceiling_source: 'bot:dev' })
    expect(starts).toEqual([r.result.id])
  })

  it('without the parameter it behaves as before: started, no per-card limit', async () => {
    const r = await repo({ title: 'Fix the footer link', description: 'd' })
    expect(r.result).toMatchObject({ filed: true, started: true })
    expect(r.result.time_limit_minutes).toBeUndefined()
    expect(pinned(r.result.id)?.wallclock_ceiling_ms ?? null).toBeNull()
  })
})

describe('a run ended by the time limit continues from its branch (obj 904927)', () => {
  const realHooks = { ...timeLimitContinueHooks }
  let branchWork = true
  let restartOk = true
  const restarts: Array<{ id: number; message: string }> = []
  const notes: Array<{ id: number; title: string; kind: unknown }> = []
  let seq = 0

  beforeEach(() => {
    branchWork = true
    restartOk = true
    restarts.length = 0
    notes.length = 0
    timeLimitContinueHooks.branchHasCommits = () => branchWork
    timeLimitContinueHooks.deps = () => ({
      // Stands in for the internal restart route: the card goes back to working, as a real restart does.
      restart: async (id, message) => {
        if (!restartOk) return { ok: false, reason: '409 GitHub access check failed' }
        restarts.push({ id, message })
        getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
        return { ok: true }
      },
      note: (id, title, _detail, metadata) => { notes.push({ id, title, kind: metadata.kind }) },
    })
  })
  afterAll(() => { Object.assign(timeLimitContinueHooks, realHooks) })

  const switchOn = () => setSetting(TIME_LIMIT_AUTO_CONTINUE_KEY, '1')
  const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Loose
  /** File a card with a 20-minute limit. */
  async function file(title: string): Promise<number> {
    workspaceLimit(60)
    const r = await create({ title, description: 'd', time_limit_minutes: 20 })
    return r.result.id as number
  }
  /** One run of `minutes` on a fresh session, then the poller's limit check. Returns whether it stopped the run. */
  async function runFor(id: number, minutes: number): Promise<boolean> {
    const db = getDb()
    const sid = `cc-${id}-c${++seq}`
    db.prepare("UPDATE objectives SET status = 'working', session_id = ? WHERE id = ?").run(sid, id)
    db.prepare('INSERT INTO session_leases (lease_key, objective_id, session_id, tmux_name) VALUES (?, ?, ?, ?)').run(`obj:${id}:${sid}`, id, sid, sid)
    recordSessionSpawn(db, sid, Date.now() - minutes * MIN)
    return enforceRunningCeiling(card(id))
  }

  it('is off until an admin switches it on: the card stops and reports as before', async () => {
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toEqual([])
    // obj 904958: the time-limit stop records its own stop reason, never an AI review verdict.
    expect(card(id)).toMatchObject({ status: 'review', ai_review_verdict: null, blocked_reason: 'time-limit' })
    expect(timeLimitContinuesUsed(getDb(), id)).toBe(0)
  })

  it('a cut-off run with work on its branch is restarted from the branch, with a line on the card', async () => {
    switchOn()
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toHaveLength(1)
    expect(restarts[0].id).toBe(id)
    expect(restarts[0].message).toMatch(/AUTO-CONTINUE 1 of 2: this card's 20-minute time limit ended the last run.*Continue from the card's branch.*not an approval of any merge or deploy/)
    expect(card(id).status).toBe('working')
    expect(timeLimitContinuesUsed(getDb(), id)).toBe(1)
    expect(notes).toEqual([{ id, title: expect.stringMatching(/continued by the server after its time limit \(1 of 2\)/), kind: 'time_limit_continued' }])
    // The continuation has one more allowance of the card's own limit: 10 more minutes do not stop it, 20 do.
    expect(await runFor(id, 10)).toBe(false)
  })

  it('a pull request on the card counts as work even when the worktree shows no commits', async () => {
    switchOn()
    branchWork = false
    const id = await file('Build the pricing page')
    getDb().prepare("UPDATE objectives SET pr_url = 'https://github.com/acme/site/pull/7' WHERE id = ?").run(id)
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toHaveLength(1)
  })

  it('a cut-off run with no work on its branch is not continued', async () => {
    switchOn()
    branchWork = false
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toEqual([])
    // obj 904958: the time-limit stop records its own stop reason, never an AI review verdict.
    expect(card(id)).toMatchObject({ status: 'review', ai_review_verdict: null, blocked_reason: 'time-limit' })
    expect(timeLimitContinuesUsed(getDb(), id)).toBe(0)
    expect(notes).toEqual([{ id, title: expect.stringMatching(/was not continued after its time limit: its branch has no commits/), kind: 'time_limit_continue_skipped' }])
  })

  it('the bound holds: two continuations, then the card stops for a person', async () => {
    switchOn()
    expect(MAX_TIME_LIMIT_CONTINUES).toBe(2)
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true) // 21 of 20 minutes: continuation 1
    expect(await runFor(id, 20)).toBe(true) // 41 of 40: continuation 2
    expect(restarts).toHaveLength(2)
    expect(restarts[1].message).toMatch(/AUTO-CONTINUE 2 of 2.*This is the last automatic continuation/)
    expect(await runFor(id, 20)).toBe(true) // 61 of 60: the bound
    expect(restarts).toHaveLength(2)
    expect(timeLimitContinuesUsed(getDb(), id)).toBe(2)
    const c = card(id)
    // obj 904958: the stop is a time-limit stop with the runner's text in stop_detail, not a review verdict.
    expect(c).toMatchObject({ status: 'review', ai_review_verdict: null, ai_review_findings: null, blocked_reason: 'time-limit', session_id: null })
    expect(c.stop_detail).toContain('3600s ceiling including 2 automatic continuations of 1200s each')
    expect(notes.at(-1)).toMatchObject({ kind: 'time_limit_continue_skipped', title: expect.stringMatching(/already continued 2 times, the most a card gets/) })
  })

  it('a card with an open decision is not continued', async () => {
    switchOn()
    const id = await file('Build the pricing page')
    getDb().prepare("INSERT INTO decisions (objective_id, workspace, source, state, question) VALUES (?, ?, 'worker', 'open', 'Which plan names?')").run(id, WS)
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toEqual([])
    expect(card(id).status).toBe('review')
    expect(notes[0]).toMatchObject({ kind: 'time_limit_continue_skipped', title: expect.stringMatching(/open decision waiting for a person/) })
  })

  it('a card that stopped on a stop condition (the worker reported it; the limit did not end the run) is not continued', async () => {
    switchOn()
    const id = await file('Build the pricing page')
    // The worker ended its own run inside the limit and the card sits in review: the limit check stops nothing and restarts nothing.
    expect(await runFor(id, 6)).toBe(false)
    getDb().prepare("UPDATE objectives SET status = 'review', session_id = NULL WHERE id = ?").run(id)
    expect(await enforceRunningCeiling(card(id))).toBe(false)
    expect(decideTimeLimitContinue(getDb(), card(id), { timeLimitStop: false, branchHasCommits: true })).toMatchObject({ continue: false, code: 'not_time_limit' })
    expect(restarts).toEqual([])
  })

  it('a cost-budget stop is not continued', async () => {
    switchOn()
    const id = await file('Build the pricing page')
    getDb().prepare('UPDATE objective_job_accounting SET cost_ceiling_usd = 5, spent_usd = 6 WHERE objective_id = ?').run(id)
    expect(await runFor(id, 1)).toBe(true)
    expect(restarts).toEqual([])
    expect(card(id).status).toBe('review')
  })

  it('a refused restart (for example the GitHub access check) leaves the card stopped and gives the continuation back', async () => {
    switchOn()
    restartOk = false
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true)
    expect(card(id).status).toBe('review')
    expect(timeLimitContinuesUsed(getDb(), id)).toBe(0)
    expect(notes[0]).toMatchObject({ kind: 'time_limit_continue_skipped', title: expect.stringMatching(/restart was refused: 409 GitHub access check failed/) })
  })

  it('a workspace switch overrides the install-wide one', async () => {
    switchOn()
    setSetting(timeLimitAutoContinueKey(WS), '0')
    const id = await file('Build the pricing page')
    expect(await runFor(id, 21)).toBe(true)
    expect(restarts).toEqual([])
  })
})
