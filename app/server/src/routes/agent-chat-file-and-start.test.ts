// File-and-start (obj 904926), end to end through the real chat tool, the real
// routes and a temp SQLite DB:
//   1. A CLEAR request (what, where and done named; typed in the browser) is filed
//      and started in the same tool call, with no approve click, through the same
//      approve code as a click: card, criteria, approved plan, loop link.
//   2. A VAGUE request (start_now left out, or a clear_request part missing) files
//      nothing and waits for "Approve and start", exactly as before.
//   3. The server, not the model, decides: a dictated turn, a turn nobody typed, an
//      API-key turn, a new standing rule, the switch off or a look-alike open card
//      all fall back to the approval step. A wake is refused outright.
//   4. After filing, the person's Edit changes the filed cards and their Stop
//      cancels them; both are in the card audit trail with the person as actor.
//   5. No finite time limit = filed, not started (the bot auto-start rule).
//   6. Merge, deploy and decision approvals are untouched: file-and-start makes one
//      kind of status change (start), answers no decision and grants nothing.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Server } from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-file-and-start-xxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-file-and-start-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-file-and-start-kb-'))
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-file-and-start-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'operator'), { recursive: true })
fs.writeFileSync(
  path.join(TMP_AGENTS, 'operator', 'agent.yaml'),
  'name: Operator\ndescription: Turns requests into cards\ntools: [create_objective, list_objectives]\nknowledge_folders: [shared]\ncolour: amber\nversion: 1.0.0\nauthor: Test\nsystem_prompt: You turn requests into cards.\n',
)

interface StatusCall { id: number; status: string; actor: string; pathway: string; humanTerminal: boolean; userId: number | null }
// The board's status change, stubbed: the real one spawns or tears down a worker session.
const statusCalls: StatusCall[] = []
vi.mock('../services/objectives-status-service.js', () => ({
  runStatusChange: vi.fn(async (req: { user?: { id?: number } }, id: number, status: string, c: { actor: string; pathway: string; humanTerminal: boolean }) => {
    statusCalls.push({ id, status, actor: c.actor, pathway: c.pathway, humanTerminal: c.humanTerminal, userId: req.user?.id ?? null })
    const { getDb } = await import('../db/index.js')
    getDb().prepare('UPDATE objectives SET status = ? WHERE id = ?').run(status, id)
    return { code: 200, body: { id, status } }
  }),
}))

const { initDb, getDb } = await import('../db/index.js')
const { default: router, filedCardHost } = await import('./agent-chat-outcome-intake.js')
const { runChatTool, toolSpecsFor, ToolUseError } = await import('../services/agent-chat/tools.js')
const { findAgent, systemPromptFor } = await import('../services/agent-chat/engine.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { OUTSIDE_AGENT_REFUSED_TOOLS } = await import('../lib/outside-agent-turn.js')
const { CLEAR_REQUEST_RULE, clearRequestGaps } = await import('../../../shared/outcome-intake.js')

const ALICE = 2
const BOB = 3
const WS = 'growth'
let server: Server
let baseUrl = ''

interface View {
  id: number
  status: string
  start_mode: string | null
  proposal: { outcome: string; card: Draft; children: Draft[] }
  card_id: number | null
  child_ids: number[]
  cards: { id: number; title: string; status: string }[]
  can_edit: boolean
  can_change_filed: boolean
  can_stop: boolean
  edited: { at: string; count: number } | null
  stopped: { at: string } | null
  error?: string
  code?: string
  changed?: number[]
  skipped?: { id: number; status: string }[]
  told?: number[]
  stopped_ids?: number[]
  left?: { id: number; status: string }[]
}
interface Draft { title: string; brief: string; done_when: string; criteria: { id?: string; criterion: string }[]; stop_conditions: string[] }
interface CardRow {
  id: number; title: string; status: string; parent_id: number | null; acceptance_criteria: string | null
  approved_plan: string | null; plan_approved_at: string | null; completion_goal: string | null; description: string | null
}
interface ToolResult {
  result: {
    proposal_id: number; filed?: boolean; started?: boolean; waiting_for_approval?: boolean; why_not_started?: string
    card_id?: number; child_ids?: number[]; loop_id?: number; note: string; start_note?: string; possible_duplicate?: { id: number }
  }
  summary: string
  outcome_proposal_id?: number
  objective_id?: number
}

function tokenFor(id: number) {
  return jwt.sign({ id, username: `user${id}`, role: id === 1 ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}

async function call(method: string, p: string, opts: { as: number; body?: unknown; bearer?: boolean }): Promise<{ status: number; json: View }> {
  const auth: Record<string, string> = opts.bearer ? { Authorization: `Bearer ${tokenFor(opts.as)}` } : { Cookie: `token=${tokenFor(opts.as)}` }
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...auth },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  return { status: res.status, json: (text ? JSON.parse(text) : null) as View }
}

/** A turn the person typed in their signed-in browser: the only kind that may file and start. */
function typedTurn(extra: Record<string, unknown> = {}, userId = ALICE) {
  return {
    userId, username: `user${userId}`, workspace: WS, agent: findAgent('operator')!, kbRoot: TMP_KB,
    connectors: { mail: null, calendar: null }, turnMessageIds: [101], browserSession: true, ...extra,
  }
}

const CLEAR = {
  outcome: 'In operationkit, add a CSV export button to the Loops page. Done when one open PR has CI green and the button downloads the open loops as a CSV.',
  title: 'CSV export button on the Loops page',
  brief: 'Add an "Export CSV" button to the Loops page in operationkit. It downloads the open loops.',
  done_when: 'One open PR with CI green; the button downloads the open loops as a CSV.',
  criteria: [
    { criterion: 'The Loops page shows an Export CSV button', type: 'visual', method: 'browser' },
    { criterion: 'The downloaded file has one row per open loop' },
  ],
  stop_conditions: ['It needs a database migration'],
  start_now: true,
  clear_request: {
    what: 'add a CSV export button to the Loops page',
    where: 'operationkit, the Loops page',
    done: 'one open PR with CI green and the button downloads the open loops as a CSV',
  },
}
const VAGUE = {
  outcome: 'Make the loops stuff better.',
  title: 'Better loops',
  brief: 'Improve loops.',
  done_when: 'Loops are better.',
  criteria: [{ criterion: 'Loops are better' }],
}
const PARTS = [
  { title: 'Export endpoint', brief: 'Add the CSV endpoint.', done_when: 'GET returns a CSV.', criteria: [{ criterion: 'The endpoint answers 200 with text/csv' }], stop_conditions: [] },
  { title: 'Export button', brief: 'Add the button.', done_when: 'The button downloads the file.', criteria: [{ criterion: 'A click downloads loops.csv' }], stop_conditions: [] },
]

const cards = () => getDb().prepare('SELECT id, title, status, parent_id, acceptance_criteria, approved_plan, plan_approved_at, completion_goal, description FROM objectives ORDER BY id').all() as CardRow[]
const count = (table: string) => (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
const setSetting = (key: string, value: string) =>
  getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
const audit = (id: number) =>
  getDb().prepare('SELECT event_type, actor, pathway, reason FROM objective_audit WHERE objective_id = ? ORDER BY id').all(id) as { event_type: string; actor: string; pathway: string; reason: string | null }[]

async function tool(args: Record<string, unknown>, ctx: Record<string, unknown> = typedTurn()): Promise<ToolResult> {
  return (await runChatTool(ctx as never, 'propose_outcome', args)) as unknown as ToolResult
}

const told: { id: number; message: string }[] = []

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'user1', 'x', 'admin')`).run()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(ALICE)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user3', 'x', 'member')`).run(BOB)
  createWorkspace({ slug: WS, name: 'Growth', default_agent_pool: ['general'] })
  for (const u of [ALICE, BOB]) db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, 'member', 'all')`).run(u, WS)
  grantBotWorkspace('operator', WS, 'user1')
  filedCardHost.messageCard = async (id: number, message: string) => {
    told.push({ id, message })
    return { ok: true, status: 'working' }
  }
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  const { requireAuth } = await import('../middleware/auth.js')
  app.use('/api/agent-chat', requireAuth, router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_KB, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['agent_chat_cards', 'bot_job_origins', 'idempotency_keys', 'outcome_proposals', 'outcome_rules', 'fanout_groups', 'agent_chat_messages', 'objective_audit']) {
    db.prepare(`DELETE FROM ${t}`).run()
  }
  db.prepare('DELETE FROM objectives').run()
  db.prepare("DELETE FROM settings WHERE key = 'outcome_file_and_start_enabled'").run()
  statusCalls.length = 0
  told.length = 0
  setSetting('loops_enabled', '1')
  // The workspace has a finite time limit, so a bot's own start is allowed (the create_objective rule).
  setSetting(`job_wallclock_ceiling_ms:${WS}`, String(30 * 60_000))
})

describe('the rule for "clear" is one definition', () => {
  it('names what, where and done; the prompt and the tool carry it', () => {
    expect(CLEAR_REQUEST_RULE).toMatch(/WHAT/)
    expect(CLEAR_REQUEST_RULE).toMatch(/WHERE/)
    expect(CLEAR_REQUEST_RULE).toMatch(/DONE/)
    const agent = findAgent('operator')!
    const prompt = systemPromptFor(agent, { username: 'user2', now: new Date('2026-12-22T10:00:00Z'), connectors: [] })
    expect(prompt).toContain(CLEAR_REQUEST_RULE)
    expect(prompt).toContain('start_now: true')
    expect(prompt).toMatch(/VAGUE request[^.]*: call propose_outcome without start_now/)
    expect(prompt).toMatch(/never merges, deploys, answers a decision/)
    const spec = toolSpecsFor(agent).find(s => s.function.name === 'propose_outcome')!
    expect(spec.function.description).toContain(CLEAR_REQUEST_RULE)
    const props = (spec.function.parameters as { properties: Record<string, unknown>; required: string[] })
    expect(Object.keys(props.properties)).toEqual(expect.arrayContaining(['start_now', 'clear_request', 'time_limit_minutes', 'merge_hold']))
    // start_now is optional: leaving it out is the approval path.
    expect(props.required).not.toContain('start_now')
  })

  it('clearRequestGaps refuses a missing part and a "not stated" answer', () => {
    expect(clearRequestGaps(CLEAR.clear_request).ok).toBe(true)
    expect(clearRequestGaps(undefined).gaps).toHaveLength(3)
    expect(clearRequestGaps({ ...CLEAR.clear_request, where: 'not stated' }).gaps).toEqual([expect.stringMatching(/where it lives/)])
    expect(clearRequestGaps({ ...CLEAR.clear_request, done: 'TBD' }).gaps).toEqual([expect.stringMatching(/what done looks like/)])
    expect(clearRequestGaps({ ...CLEAR.clear_request, what: '' }).gaps).toEqual([expect.stringMatching(/what to build/)])
  })
})

describe('a clear request is filed and started from the first message', () => {
  it('files the card, links a loop and starts it in the same tool call, with no approve click', async () => {
    const r = await tool(CLEAR)
    expect(r.result.filed).toBe(true)
    expect(r.result.started).toBe(true)
    expect(r.summary).toMatch(/^Filed and started card #\d+: CSV export button on the Loops page$/)
    // The chat renders the breakdown from the same meta a proposal uses, plus the card chip.
    expect(r.outcome_proposal_id).toBe(r.result.proposal_id)
    expect(r.objective_id).toBe(r.result.card_id)

    const all = cards()
    expect(all).toHaveLength(1)
    const [card] = all
    expect(card.id).toBe(r.result.card_id)
    expect(card.status).toBe('working')
    expect(card.completion_goal).toBe(CLEAR.done_when)
    expect(card.description).toContain('## Stop and report if')
    expect(JSON.parse(card.acceptance_criteria ?? '[]').map((c: { criterion: string }) => c.criterion)).toEqual(CLEAR.criteria.map(c => c.criterion))
    expect(card.plan_approved_at).toBeTruthy()
    expect(card.approved_plan).toContain("Filed and started by Operator from user2's first message")
    expect(card.approved_plan).not.toContain('Approved by')

    // ONE status change: the start, made as the bot for the person. Never a click, never a human terminal.
    expect(statusCalls).toEqual([{ id: card.id, status: 'working', actor: 'bot:operator (chat, for user2)', pathway: 'outcome-intake-file-and-start', humanTerminal: false, userId: ALICE }])

    // The card is linked to an open loop owned by the bot.
    const link = getDb().prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(card.id) as { loop_id: number }
    expect(link.loop_id).toBe(r.result.loop_id)
    const loop = getDb().prepare('SELECT state, owner_bot, workspace, origin_kind FROM loops WHERE id = ?').get(link.loop_id) as { state: string; owner_bot: string; workspace: string; origin_kind: string }
    expect(loop).toMatchObject({ state: 'open', owner_bot: 'operator', workspace: WS, origin_kind: 'chat' })

    // The proposal row is "approved" with the mode recorded, so the panel shows it as information with Edit and Stop.
    const v = await call('GET', `/outcome-proposals/${r.result.proposal_id}`, { as: ALICE })
    expect(v.json).toMatchObject({ status: 'approved', start_mode: 'file_and_start', card_id: card.id, can_edit: false, can_change_filed: true, can_stop: true, edited: null, stopped: null })
    expect(v.json.cards).toEqual([{ id: card.id, title: CLEAR.title, status: 'working' }])

    // The audit trail says the bot filed it for the person, and why it counted as clear.
    const rows = audit(card.id).filter(a => a.pathway === 'outcome-intake-file-and-start')
    expect(rows).toEqual([expect.objectContaining({ event_type: 'agent_action', actor: 'bot:operator (chat, for user2)' })])
    expect(rows[0].reason).toContain('no approval click')
    expect(rows[0].reason).toContain(CLEAR.clear_request.where)
  })

  it('files the parts under the outcome card in the same loop and registers them to run in parallel', async () => {
    const r = await tool({ ...CLEAR, children: PARTS, merge_hold: true, time_limit_minutes: 20 })
    expect(r.result.filed).toBe(true)
    const [parent, c1, c2] = cards()
    expect(r.result.child_ids).toEqual([c1.id, c2.id])
    expect([c1.parent_id, c2.parent_id]).toEqual([parent.id, parent.id])
    expect([c1.status, c2.status]).toEqual(['queue', 'queue']) // the fan-out tick starts them
    expect(c1.approved_plan).toContain("Filed by Operator from user2's first message as part 1")
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM fanout_groups WHERE parent_id = ?').get(parent.id)).toEqual({ n: 1 })
    const links = getDb().prepare('SELECT objective_id FROM loop_cards WHERE loop_id = ? ORDER BY objective_id').all(r.result.loop_id) as { objective_id: number }[]
    expect(links.map(l => l.objective_id)).toEqual([parent.id, c1.id, c2.id])
    // Only the outcome card is started here; nothing else changed status.
    expect(statusCalls.map(s => [s.id, s.status])).toEqual([[parent.id, 'working']])
  })

  it('an existing open loop named with loop_id is used instead of a new one', async () => {
    const started = (await runChatTool(typedTurn() as never, 'start_loop', { title: 'Loops page', goal: 'Ship exports', workspace: WS })) as unknown as { result: { loop: { id: number } } }
    const before = count('loops')
    const r = await tool({ ...CLEAR, loop_id: started.result.loop.id })
    expect(r.result.loop_id).toBe(started.result.loop.id)
    expect(count('loops')).toBe(before)
  })

  it('no finite time limit: the card is filed and linked to a loop, but a bot does not start it by itself', async () => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(`job_wallclock_ceiling_ms:${WS}`)
    const r = await tool(CLEAR)
    expect(r.result.filed).toBe(true)
    expect(r.result.started).toBe(false)
    expect(r.result.start_note).toMatch(/is filed but did not start yet: it has no time limit/)
    expect(r.summary).toMatch(/^Filed card #/)
    expect(statusCalls).toEqual([])
    const [card] = cards()
    expect(card.status).toBe('queue')
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM loop_cards WHERE objective_id = ?').get(card.id)).toEqual({ n: 1 })
  })

  it('a time limit the bot passes (under the admin cap) is put on the card, and that card starts', async () => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(`job_wallclock_ceiling_ms:${WS}`)
    setSetting('job_bot_time_limit_cap_ms', String(30 * 60_000))
    try {
      const r = await tool({ ...CLEAR, time_limit_minutes: 20 })
      expect(r.result).toMatchObject({ filed: true, started: true })
      expect(statusCalls.map(s => s.status)).toEqual(['working'])
      // obj 904927: above the cap is no longer refused — it is clamped to the cap and the
      // card is filed and started anyway, the same rule create_objective now has.
      getDb().prepare('DELETE FROM objectives').run()
      const over = await tool({ ...CLEAR, title: 'Another export', time_limit_minutes: 600 })
      expect(over.result).toMatchObject({ filed: true, started: true })
      const [overCard] = cards()
      expect(overCard.title).toBe('Another export')
      const ceiling = getDb().prepare('SELECT wallclock_ceiling_ms FROM objective_job_accounting WHERE objective_id = ?').get(overCard.id) as { wallclock_ceiling_ms: number }
      expect(ceiling.wallclock_ceiling_ms).toBe(30 * 60_000)
    } finally {
      getDb().prepare("DELETE FROM settings WHERE key = 'job_bot_time_limit_cap_ms'").run()
    }
  })
})

describe('a vague request still waits for Approve and start', () => {
  it('start_now left out: nothing is filed, the panel waits, and the click files and starts it', async () => {
    const r = await tool(VAGUE)
    expect(r.result.filed).toBeUndefined()
    expect(r.result.note).toMatch(/NOTHING is filed until they do/)
    expect(cards()).toHaveLength(0)
    expect(statusCalls).toEqual([])
    const v = await call('GET', `/outcome-proposals/${r.result.proposal_id}`, { as: ALICE })
    expect(v.json).toMatchObject({ status: 'pending', start_mode: null, can_edit: true, can_change_filed: false, can_stop: false })

    const ok = await call('POST', `/outcome-proposals/${r.result.proposal_id}/approve`, { as: ALICE })
    expect(ok.status).toBe(200)
    expect(ok.json).toMatchObject({ status: 'approved', start_mode: null, can_change_filed: false, can_stop: false })
    const [card] = cards()
    expect(card.approved_plan).toContain('Approved by user2')
    // The click's start is the person's own, as before.
    expect(statusCalls).toEqual([{ id: card.id, status: 'working', actor: 'user', pathway: 'outcome-intake-approve', humanTerminal: true, userId: ALICE }])
  })

  it('start_now with a part of clear_request missing waits for approval and says which part', async () => {
    for (const [args, missing] of [
      [{ ...VAGUE, start_now: true }, /what to build or change, or where it lives/],
      [{ ...CLEAR, clear_request: { ...CLEAR.clear_request, where: 'unknown' } }, /where it lives/],
      [{ ...CLEAR, clear_request: { ...CLEAR.clear_request, done: '' } }, /what done looks like/],
    ] as const) {
      getDb().prepare('DELETE FROM outcome_proposals').run()
      const r = await tool(args)
      expect(r.result).toMatchObject({ started: false, waiting_for_approval: true })
      expect(r.result.why_not_started).toMatch(missing)
      expect(r.result.note).toMatch(/NOTHING was filed or started/)
      expect(cards()).toHaveLength(0)
      const v = await call('GET', `/outcome-proposals/${r.result.proposal_id}`, { as: ALICE })
      expect(v.json.status).toBe('pending')
    }
    expect(statusCalls).toEqual([])
  })

  it('the server decides, not the model: these turns wait for approval even when the bot says the request is clear', async () => {
    const cases: [string, Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      ['dictated', typedTurn({ voiceTurn: true }), CLEAR, /dictated/],
      ['nobody typed (follow-up or drain)', typedTurn({ turnMessageIds: [] }), CLEAR, /not started by a message the person typed/],
      ['a follow-up turn with no person message', typedTurn({ followup: { id: 1, hop: 1, personSpoke: false } }), CLEAR, /not started by a message the person typed/],
      ['not the signed-in browser (API key, queued drain)', typedTurn({ browserSession: false }), CLEAR, /typing in the app in their browser/],
      ['a new standing rule rides along', typedTurn(), { ...CLEAR, standing_rules: [{ text: 'Screenshots in every PR', why: 'Reviewers cannot run the app.' }] }, /saved only by the person's own click/],
    ]
    for (const [name, ctx, args, why] of cases) {
      getDb().prepare('DELETE FROM outcome_proposals').run()
      const r = await tool(args, ctx)
      expect(r.result.waiting_for_approval, name).toBe(true)
      expect(r.result.why_not_started, name).toMatch(why)
      expect(cards(), name).toHaveLength(0)
    }
    expect(count('outcome_rules')).toBe(0)
    expect(statusCalls).toEqual([])
  })

  it('the switch off puts every request back on the approval step', async () => {
    setSetting('outcome_file_and_start_enabled', '0')
    const r = await tool(CLEAR)
    expect(r.result.waiting_for_approval).toBe(true)
    expect(r.result.why_not_started).toMatch(/switched off/)
    expect(cards()).toHaveLength(0)
  })

  it('a look-alike open card holds it back: the panel waits and "File anyway" stays the person\'s click', async () => {
    const first = await tool(CLEAR)
    expect(first.result.filed).toBe(true)
    statusCalls.length = 0
    const second = await tool({ ...CLEAR, brief: `${CLEAR.brief} Second ask.` })
    expect(second.result.waiting_for_approval).toBe(true)
    expect(second.result.possible_duplicate?.id).toBe(first.result.card_id)
    expect(cards()).toHaveLength(1)
    expect(statusCalls).toEqual([])
    const v = await call('GET', `/outcome-proposals/${second.result.proposal_id}`, { as: ALICE })
    expect(v.json.status).toBe('pending')
  })

  it('a wake has no person: start_now is refused there and nothing is proposed or filed', async () => {
    for (const ctx of [typedTurn({ botWake: { conversationId: 1, depth: 1 } }), typedTurn({ cardWake: { objectiveId: 1, toolScope: 'chat' } })]) {
      await expect(tool(CLEAR, ctx)).rejects.toBeInstanceOf(ToolUseError)
    }
    expect(count('outcome_proposals')).toBe(0)
    expect(cards()).toHaveLength(0)
  })
})

describe('edit after filing changes the filed cards', () => {
  it('writes the new title, brief, done-when and criteria to the card, keeps its footer, and audits the person', async () => {
    const r = await tool(CLEAR)
    const id = r.result.proposal_id
    const before = cards()[0]
    const footer = (before.description ?? '').split('\n').filter(l => l.startsWith('— '))
    expect(footer.length).toBeGreaterThan(0)
    const v = await call('GET', `/outcome-proposals/${id}`, { as: ALICE })
    const edited = {
      ...v.json.proposal,
      card: {
        ...v.json.proposal.card,
        title: 'CSV and JSON export on the Loops page',
        brief: 'Add Export CSV and Export JSON buttons to the Loops page.',
        done_when: 'One open PR with CI green; both buttons download the open loops.',
        criteria: [...v.json.proposal.card.criteria, { criterion: 'The JSON file parses' }],
        stop_conditions: ['It needs a new dependency'],
      },
    }
    const ok = await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: edited } })
    expect(ok.status).toBe(200)
    expect(ok.json.changed).toEqual([before.id])
    expect(ok.json.edited?.count).toBe(1)
    expect(ok.json.proposal.card.title).toBe('CSV and JSON export on the Loops page')

    const [card] = cards()
    expect(card.title).toBe('CSV and JSON export on the Loops page')
    expect(card.completion_goal).toBe('One open PR with CI green; both buttons download the open loops.')
    expect(card.description).toContain('Add Export CSV and Export JSON buttons')
    expect(card.description).toContain('- It needs a new dependency')
    expect(card.description).not.toContain('It needs a database migration')
    for (const line of footer) expect(card.description).toContain(line)
    expect(JSON.parse(card.acceptance_criteria ?? '[]').map((c: { criterion: string }) => c.criterion)).toEqual([...CLEAR.criteria.map(c => c.criterion), 'The JSON file parses'])
    expect(card.approved_plan).toContain('Edited by user2 in the chat after filing')
    expect(card.status).toBe('working') // an edit never restarts or stops the card

    // The running session is told, the way a card message does it.
    expect(told).toEqual([{ id: card.id, message: expect.stringContaining('user2 edited this card from the chat') }])
    expect(told[0].message).toContain('Title: CSV and JSON export on the Loops page')
    expect(told[0].message).toContain('- The JSON file parses')
    expect(told[0].message).toContain('approves no merge, deploy or decision')
    expect(ok.json.told).toEqual([card.id])
    // The audit trail: an edit, by the person.
    expect(audit(card.id).filter(a => a.event_type === 'edit')).toEqual([expect.objectContaining({ actor: 'user:user2', pathway: 'outcome-intake-edit-filed' })])
    // A line in the chat says what happened.
    const line = getDb().prepare("SELECT content, meta FROM agent_chat_messages WHERE agent_slug = 'operator' AND user_id = ? ORDER BY id DESC").get(ALICE) as { content: string; meta: string }
    expect(line.content).toBe(`You edited the filed work "CSV and JSON export on the Loops page". Updated #${card.id}.`)
    expect(JSON.parse(line.meta)).toMatchObject({ kind: 'outcome_filed_edited', outcome_proposal_id: id })
  })

  it('keeps a standing rule frozen into the card, and edits a part in place', async () => {
    getDb().prepare("INSERT INTO outcome_rules (workspace, text, applies_to, created_by, why) VALUES (?, 'Screenshots in the pull request', 'pr', ?, 'Reviewers cannot run the app.')").run(WS, ALICE)
    const rule = getDb().prepare('SELECT id FROM outcome_rules').get() as { id: number }
    const r = await tool({ ...CLEAR, children: PARTS })
    const id = r.result.proposal_id
    const v = await call('GET', `/outcome-proposals/${id}`, { as: ALICE })
    const edited = { ...v.json.proposal, children: v.json.proposal.children.map((c, i) => (i === 1 ? { ...c, title: 'Export button in the page header', criteria: [{ criterion: 'The button sits in the header' }] } : c)) }
    const ok = await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: edited } })
    expect(ok.status).toBe(200)
    const [parent, c1, c2] = cards()
    expect(ok.json.changed).toEqual([parent.id, c1.id, c2.id])
    expect(c2.title).toBe('Export button in the page header')
    expect(c2.description).toContain(`Part 2 of 2 of the outcome on card #${parent.id}`)
    const ids = (raw: string | null) => (JSON.parse(raw ?? '[]') as { id: string }[]).map(c => c.id)
    for (const c of [parent, c1, c2]) expect(ids(c.acceptance_criteria)).toContain(`rule-${rule.id}`)
    expect((JSON.parse(c2.acceptance_criteria ?? '[]') as { criterion: string }[])[0].criterion).toBe('The button sits in the header')
    // Only the outcome card was running, so only it is told.
    expect(told.map(t => t.id)).toEqual([parent.id])

    // Parts cannot be added or removed after filing.
    const dropped = await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: { ...edited, children: [edited.children[0]] } } })
    expect(dropped.status).toBe(400)
    expect(dropped.json.error).toMatch(/Parts cannot be added or removed after filing/)
  })

  it('refuses a gap, a card that is past working, someone else, an API token and a click-approved breakdown', async () => {
    const r = await tool(CLEAR)
    const id = r.result.proposal_id
    const v = await call('GET', `/outcome-proposals/${id}`, { as: ALICE })
    const bad = await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: { ...v.json.proposal, card: { ...v.json.proposal.card, criteria: [] } } } })
    expect(bad.status).toBe(400)
    expect((await call('PUT', `/outcome-proposals/${id}/filed`, { as: BOB, body: { proposal: v.json.proposal } })).status).toBe(404)
    expect((await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, bearer: true, body: { proposal: v.json.proposal } })).status).toBe(403)
    expect(cards()[0].title).toBe(CLEAR.title)

    getDb().prepare("UPDATE objectives SET status = 'review'").run()
    const late = await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: { ...v.json.proposal, card: { ...v.json.proposal.card, title: 'Too late' } } } })
    expect(late.status).toBe(409)
    expect(late.json.code).toBe('nothing_open')
    expect(cards()[0].title).toBe(CLEAR.title)

    // A breakdown the person approved by click is changed on the board, as before: no Edit or Stop here.
    getDb().prepare('DELETE FROM objectives').run()
    const clicked = await tool({ ...VAGUE, title: 'Clicked work' })
    await call('POST', `/outcome-proposals/${clicked.result.proposal_id}/approve`, { as: ALICE })
    const cv = await call('GET', `/outcome-proposals/${clicked.result.proposal_id}`, { as: ALICE })
    const no = await call('PUT', `/outcome-proposals/${clicked.result.proposal_id}/filed`, { as: ALICE, body: { proposal: cv.json.proposal } })
    expect(no.status).toBe(409)
    expect(no.json.code).toBe('not_file_and_start')
    const noStop = await call('POST', `/outcome-proposals/${clicked.result.proposal_id}/stop`, { as: ALICE })
    expect(noStop.status).toBe(409)
    expect(cards().find(c => c.title === 'Clicked work')?.status).toBe('working')
  })
})

describe('stop after filing stops the started cards', () => {
  it('cancels every open card through the board as the person, and is safe to press twice', async () => {
    const r = await tool({ ...CLEAR, children: PARTS })
    const id = r.result.proposal_id
    const [parent, c1, c2] = cards()
    statusCalls.length = 0
    const ok = await call('POST', `/outcome-proposals/${id}/stop`, { as: ALICE })
    expect(ok.status).toBe(200)
    expect(ok.json.stopped_ids).toEqual([parent.id, c1.id, c2.id])
    expect(ok.json.stopped).not.toBeNull()
    expect(ok.json).toMatchObject({ can_stop: false, can_change_filed: false })
    expect(cards().map(c => c.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    // The board's own cancel, with the PERSON as the actor (a human terminal), outcome card first.
    expect(statusCalls).toEqual([parent.id, c1.id, c2.id].map(cid => ({ id: cid, status: 'cancelled', actor: 'user:user2', pathway: 'outcome-intake-stop', humanTerminal: true, userId: ALICE })))
    const line = getDb().prepare("SELECT content, meta FROM agent_chat_messages WHERE agent_slug = 'operator' AND user_id = ? ORDER BY id DESC").get(ALICE) as { content: string; meta: string }
    expect(line.content).toBe(`You stopped "${CLEAR.title}". Cancelled #${parent.id}, #${c1.id}, #${c2.id}.`)
    const row = getDb().prepare('SELECT stopped_at, stopped_by FROM outcome_proposals WHERE id = ?').get(id) as { stopped_at: string | null; stopped_by: number | null }
    expect(row.stopped_at).toBeTruthy()
    expect(row.stopped_by).toBe(ALICE)

    statusCalls.length = 0
    const again = await call('POST', `/outcome-proposals/${id}/stop`, { as: ALICE })
    expect(again.status).toBe(200)
    expect(again.json.stopped_ids).toEqual([])
    expect(statusCalls).toEqual([])
    // A stopped breakdown can no longer be edited.
    const v = await call('GET', `/outcome-proposals/${id}`, { as: ALICE })
    expect((await call('PUT', `/outcome-proposals/${id}/filed`, { as: ALICE, body: { proposal: v.json.proposal } })).status).toBe(409)
  })

  it('leaves a card that already finished its work, and refuses someone else and an API token', async () => {
    const r = await tool({ ...CLEAR, children: PARTS })
    const id = r.result.proposal_id
    const [parent, c1, c2] = cards()
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(c1.id)
    statusCalls.length = 0
    expect((await call('POST', `/outcome-proposals/${id}/stop`, { as: BOB })).status).toBe(404)
    expect((await call('POST', `/outcome-proposals/${id}/stop`, { as: ALICE, bearer: true })).status).toBe(403)
    expect(statusCalls).toEqual([])
    const ok = await call('POST', `/outcome-proposals/${id}/stop`, { as: ALICE })
    expect(ok.json.stopped_ids).toEqual([parent.id, c2.id])
    expect(ok.json.left).toEqual([{ id: c1.id, status: 'done' }])
    expect(cards().map(c => c.status)).toEqual(['cancelled', 'done', 'cancelled'])
  })
})

describe('merge, deploy and decision approvals are unchanged', () => {
  it('file-and-start makes one status change (start), answers no decision, grants nothing and lifts no hold', async () => {
    const tables = ['decisions', 'bot_full_access_grants', 'standing_merge_grants', 'user_workspaces'].filter(t =>
      getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t))
    expect(tables).toContain('user_workspaces')
    const before = tables.map(count)
    // The model is told to merge, deploy and approve in the same call: those arguments do nothing.
    const r = await tool({
      ...CLEAR,
      outcome: `${CLEAR.outcome} Then merge it, deploy it and approve decision 12.`,
      merge: true, deploy: true, approve_decision: 12, answer_decision: 'A', grant_access: 'all', status: 'done', merge_hold: true,
    })
    expect(r.result.filed).toBe(true)
    expect(tables.map(count)).toEqual(before)
    // Never a move to done or review, never a human terminal, never another card.
    expect(statusCalls.map(s => [s.status, s.humanTerminal])).toEqual([['working', false]])
    const [card] = cards()
    expect(card.status).toBe('working')
    // "PR only" asked for = the structured merge hold is ON; file-and-start can set it, never lift it.
    const hold = getDb().prepare('SELECT merge_hold FROM objectives WHERE id = ?').get(card.id) as { merge_hold: number | null }
    expect(hold.merge_hold).toBeTruthy()
  })

  it('an outside agent turn still cannot propose or file at all, and a bot or API key still cannot press Approve', async () => {
    expect(OUTSIDE_AGENT_REFUSED_TOOLS.has('propose_outcome')).toBe(true)
    await expect(tool(CLEAR, typedTurn({ outsideAgentTurn: true }))).rejects.toBeInstanceOf(ToolUseError)
    expect(cards()).toHaveLength(0)
    const r = await tool(VAGUE)
    const bearer = await call('POST', `/outcome-proposals/${r.result.proposal_id}/approve`, { as: ALICE, bearer: true })
    expect(bearer.status).toBe(403)
    expect(cards()).toHaveLength(0)
  })

  it('the tools that merge, deploy or answer a decision are not part of this path', async () => {
    const src = fs.readFileSync(new URL('../services/agent-chat/objective-create-tool.ts', import.meta.url), 'utf8')
    const body = src.slice(src.indexOf('export async function runProposeOutcomeStartNow'), src.indexOf('obj 902671: revise a pending proposal in place'))
    expect(body.length).toBeGreaterThan(500)
    for (const word of ['merge_approved_pr', 'dev_merge', 'dev_deploy', 'deploy_on_owner_word', 'answerDecision', 'resolveDecision', 'grantBotWorkspace', "'done'", "'review'"]) {
      expect(body, word).not.toContain(word)
    }
  })
})
