import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

/*
 * obj 904928 — in a bot chat a message a PERSON typed always runs before a
 * background turn (a scheduled follow-up, a wake), and the bot's own follow-up
 * note is never what the person is shown.
 *
 * Real database, real engine (runTurn / submitMessage), real follow-up drain.
 * Only the AI provider's HTTP call is stubbed: a GATE that holds each request
 * until the test releases it and records the body, so the tests read the exact
 * order the turns reached the model in.
 *
 *   1. ORDER    a person's message waiting in the lane runs before a follow-up
 *               that is due, as its own turn (not folded into the follow-up).
 *   2. ONCE     the follow-up that stood aside is not lost and not doubled: it
 *               fires exactly once afterwards, with no attempt spent on the yield.
 *   3. NEXT     with a follow-up turn already running, the person's message is
 *               the next turn, ahead of every other follow-up that is due.
 *   4. DISPLAY  what a client is sent for a follow-up line is a short status
 *               ("Checking on card #N", "Follow-up scheduled for HH:MM"), while
 *               the stored row, the bot's later context and the audit trail keep
 *               the full note.
 */
process.env.JWT_SECRET = 'test-secret-person-first-xxxxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 35).toString('base64')
const TMP_DB = path.join(os.tmpdir(), `cc-person-first-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-person-first-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-person-first-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, listMessages, runTurn, submitMessage, whenLaneIdle, laneTurnState, backgroundTurnMustYield, ChatYieldError, ChatBusyError } = await import('./engine.js')
const { grantBotWorkspace } = await import('./bot-workspaces.js')
const { MAIN_LANE } = await import('./threads.js')
const wake = await import('./followup-wake.js')
const { chatRowsForDisplay, followupForChat } = await import('./chat-display.js')
const { followupsByIds, serverClock } = await import('./followups.js')

const OPERATOR = 1
const SLUG = 'ok-dev'
const WS = 'operationkit'
const ENV = { ...process.env, ANTHROPIC_API_KEY: 'k', AGENT_CHAT_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv
const T0 = new Date('2026-12-22T10:00:00Z')
const at = (minutes: number) => () => new Date(T0.getTime() + minutes * 60_000)
const NOTE = 'card_read #CARD; if it is in review restart the card once and tell Operator'

/** The columns these tests read back from a table row. */
type Row = { id: number; hop: number; status: string; attempts: number; note: string; due_at: string }
type Body = { system?: unknown; messages: { role: string; content: unknown }[] }

const textReply = (t: string) => ({ content: [{ type: 'text', text: t }] })
const toolCall = (name: string, input: Record<string, unknown>) => ({ content: [{ type: 'tool_use', id: `tu-${name}-${Math.random()}`, name, input }] })
const json = (r: unknown) => new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } })

/** Answers at once from a script. */
function scripted(bodies: Body[], replies: unknown[]) {
  let i = 0
  return (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body)
    return json(replies[Math.min(i++, replies.length - 1)])
  }) as unknown as typeof fetch
}

/** Holds every request until `release()`. `arrived(n)` resolves when the nth request is inside. */
const gates: { release: () => void }[] = []
function gated() {
  const bodies: Body[] = []
  const waiters: { n: number; resolve: () => void }[] = []
  let open: (() => void)[] = []
  const self = { release: () => { const o = open; open = []; o.forEach(r => r()) } }
  gates.push(self)
  const f = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body)
    const n = bodies.length
    for (const w of waiters.filter(x => n >= x.n)) w.resolve()
    await new Promise<void>(resolve => { open.push(resolve) })
    return json(textReply(`answer ${n}`))
  }) as unknown as typeof fetch
  return { fetch: f, bodies, release: self.release, arrived: (n: number) => new Promise<void>(resolve => (bodies.length >= n ? resolve() : waiters.push({ n, resolve }))) }
}

const agent = () => ({ ...findAgent(SLUG, ENV)!, provider: 'anthropic' as const })
const rows = (sql: string, ...params: unknown[]) => getDb().prepare(sql).all(...params) as Row[]
const one = (sql: string, ...params: unknown[]) => getDb().prepare(sql).get(...params) as Row
const followup = (id: number) => one('SELECT * FROM bot_followups WHERE id = ?', id)
const isFollowupTurn = (b: Body) => JSON.stringify(b.system ?? '').includes('This turn is a FOLLOW-UP you scheduled')
const lastUser = (b: Body) => JSON.stringify(b.messages.filter(m => m.role === 'user').slice(-1)[0])
/** The lane as one short tag per row, oldest first. */
const laneShape = () =>
  listMessages(OPERATOR, SLUG).map(m => (m.role === 'tool' ? `tool:${m.tool_name}${m.meta?.followup_id ? `#${m.meta.followup_id}` : ''}` : `${m.role}:${m.content.slice(0, 40)}`))

function card(): number {
  const r = getDb()
    .prepare(`INSERT INTO objectives (title, description, agent_context, workspace, created_by, status, origin) VALUES ('Fix the chat queue', 'desc', 'general', ?, ?, 'working', 'manual')`)
    .run(WS, OPERATOR)
  return Number(r.lastInsertRowid)
}

/** The person asks; the bot schedules one follow-up and answers. Returns the follow-up's id. */
async function schedule(args: Record<string, unknown>): Promise<number> {
  await runTurn({
    userId: OPERATOR, username: 'operator', agent: agent(), text: 'start the card and check back', lane: MAIN_LANE, env: ENV, now: at(0),
    deps: { fetch: scripted([], [toolCall('schedule_followup', args), textReply('I will check back.')]) },
  })
  return one('SELECT id FROM bot_followups ORDER BY id DESC LIMIT 1').id
}

/** A message the person sent that is still waiting in an idle lane: what a restart mid-turn leaves behind. */
function leaveQueued(text: string): void {
  getDb().prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, ?, 'user', ?, '{"queued":true}')`).run(OPERATOR, SLUG, text)
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OPERATOR)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('operationkit', 'Operation Kit')`).run()
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace) VALUES (?, 'operationkit')`).run(OPERATOR)
  fs.mkdirSync(path.join(TMP_AGENTS, SLUG), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, SLUG, 'agent.yaml'), 'name: Operation Kit Dev\nsystem_prompt: You are Operation Kit Dev.\nknowledge_folders: []\ntools: [create_objective, get_objective, list_objectives]\nversion: 1.0.0\nauthor: Test\n')
})

beforeEach(async () => {
  await whenLaneIdle(OPERATOR, SLUG)
  getDb().exec('DELETE FROM bot_followups; DELETE FROM agent_chat_messages; DELETE FROM agent_chat_threads; DELETE FROM activity_log; DELETE FROM agent_chat_bot_workspaces;')
  grantBotWorkspace(SLUG, WS, 'test')
})

// A failed assertion must not leave a turn parked in a gate for the next case.
afterEach(async () => {
  for (const g of gates.splice(0)) g.release()
  await whenLaneIdle(OPERATOR, SLUG)
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe('1 + 2. a waiting message of the person runs before a follow-up that is due', () => {
  it('the person\'s message is its own turn, first; the follow-up stands aside and fires exactly once afterwards', async () => {
    const id = await schedule({ in_minutes: 5, note: NOTE })
    leaveQueued('approved, go ahead and merge')
    expect(laneTurnState(OPERATOR, SLUG)).toEqual({ running: false, queued: 1, held: 0 })

    // The follow-up is due, and so is the person's message. The person goes first.
    const first: Body[] = []
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted(first, [textReply('Merging now.')]) }, now: at(5) })).toMatchObject({ fired: 0, busy: 1 })
    await whenLaneIdle(OPERATOR, SLUG)
    // Exactly one turn ran, and it was the PERSON's: an ordinary turn, not a follow-up turn.
    expect(first).toHaveLength(1)
    expect(isFollowupTurn(first[0])).toBe(false)
    expect(lastUser(first[0])).toContain('approved, go ahead and merge')
    expect(JSON.stringify(first[0].messages)).not.toContain('[Follow-up #')
    expect(laneTurnState(OPERATOR, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
    // The follow-up is still waiting. Standing aside did not spend an attempt, and nothing fired.
    expect(followup(id)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(listMessages(OPERATOR, SLUG).filter(m => m.meta?.kind === 'followup_fired')).toHaveLength(0)

    // Its next tick: it fires, once.
    const second: Body[] = []
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted(second, [textReply('The card is in review.')]) }, now: at(6) })).toMatchObject({ fired: 1, busy: 0 })
    expect(second).toHaveLength(1)
    expect(isFollowupTurn(second[0])).toBe(true)
    expect(followup(id)).toMatchObject({ status: 'fired', attempts: 1 })
    // Later ticks find nothing left: it is not run a second time.
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted(second, [textReply('x')]) }, now: at(60) })).toMatchObject({ fired: 0, busy: 0 })
    expect(second).toHaveLength(1)
    expect(listMessages(OPERATOR, SLUG).filter(m => m.meta?.kind === 'followup_fired')).toHaveLength(1)

    // The lane reads in that order: the person's message and its answer, THEN the follow-up and its answer.
    expect(laneShape().slice(-4)).toEqual([
      'user:approved, go ahead and merge',
      'assistant:Merging now.',
      `tool:followup_wake#${id}`,
      'assistant:The card is in review.',
    ])
    expect(rows("SELECT * FROM activity_log WHERE json_extract(metadata, '$.kind') = 'bot_followup_fired'")).toHaveLength(1)
  })

  it('the engine itself refuses a background turn while a person\'s message waits (any caller, not only the follow-up drain)', async () => {
    leaveQueued('are you there?')
    const bodies: Body[] = []
    const background = runTurn({
      userId: OPERATOR, username: 'operator', agent: agent(), text: '', lane: MAIN_LANE, env: ENV, now: at(1),
      deps: { fetch: scripted(bodies, [textReply('Yes.')]) },
      followup: { id: 0, hop: 1, triggerLine: 'a background check-in', brief: () => 'check in', rules: '' },
    })
    await expect(background).rejects.toBeInstanceOf(ChatYieldError)
    await expect(background).rejects.toBeInstanceOf(ChatBusyError)
    await whenLaneIdle(OPERATOR, SLUG)
    // The person's message was answered, and the background turn left no line behind.
    expect(bodies).toHaveLength(1)
    expect(lastUser(bodies[0])).toContain('are you there?')
    expect(laneShape()).toEqual(['user:are you there?', 'assistant:Yes.'])
  })

  it('a message held after a Stop waits for the person, not for the bot: it does not block a background turn', () => {
    getDb().prepare(`INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, ?, 'user', 'held one', '{"queued":true,"held":true}')`).run(OPERATOR, SLUG)
    expect(backgroundTurnMustYield({ userId: OPERATOR, username: 'operator', agent: agent(), lane: MAIN_LANE, env: ENV })).toBeNull()
    expect(laneTurnState(OPERATOR, SLUG)).toEqual({ running: false, queued: 1, held: 1 })
  })

  it('a follow-up that fires after the person spoke starts a new chain (hop 1), as when their message was delivered inside it', async () => {
    const id = await schedule({ in_minutes: 5, note: 'check 1' })
    getDb().prepare('UPDATE bot_followups SET hop = 3 WHERE id = ?').run(id)
    leaveQueued('any news?')
    await wake.drainFollowups({ env: ENV, deps: { fetch: scripted([], [textReply('Not yet.')]) }, now: at(5) })
    await whenLaneIdle(OPERATOR, SLUG)
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted([], [toolCall('schedule_followup', { in_minutes: 5, note: 'check 2' }), textReply('Still running.')]) }, now: at(6) })).toMatchObject({ fired: 1 })
    expect(one('SELECT hop FROM bot_followups ORDER BY id DESC LIMIT 1').hop).toBe(1)
  })

  it('with no message from the person in between, the chain still counts up', async () => {
    const id = await schedule({ in_minutes: 5, note: 'check 1' })
    getDb().prepare('UPDATE bot_followups SET hop = 3 WHERE id = ?').run(id)
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted([], [toolCall('schedule_followup', { in_minutes: 5, note: 'check 2' }), textReply('Still running.')]) }, now: at(5) })).toMatchObject({ fired: 1 })
    expect(one('SELECT hop FROM bot_followups ORDER BY id DESC LIMIT 1').hop).toBe(4)
  })
})

describe('3. with a background turn already running, the person\'s message is next', () => {
  it('runs after the running follow-up and before the other follow-up that is due; both follow-ups fire once', async () => {
    const f1 = await schedule({ in_minutes: 5, note: 'first check' })
    const f2 = await schedule({ in_minutes: 5, note: 'second check' })
    const p = gated()
    // Both follow-ups are due. The drain starts the first; it sits inside the provider.
    const draining = wake.drainFollowups({ env: ENV, deps: { fetch: p.fetch }, now: at(5) })
    await p.arrived(1)
    expect(isFollowupTurn(p.bodies[0])).toBe(true)
    expect(followup(f1).status).toBe('running')

    // The person writes while it runs: stored at once, queued behind the running turn.
    const sent = await submitMessage({ userId: OPERATOR, username: 'operator', agent: agent(), text: 'approved', lane: MAIN_LANE, env: ENV, deps: { fetch: p.fetch } })
    expect(sent.queued).toBe(true)
    expect(laneTurnState(OPERATOR, SLUG)).toEqual({ running: true, queued: 1, held: 0 })

    // The first follow-up ends. The NEXT turn is the person's, not the second follow-up.
    p.release()
    await p.arrived(2)
    expect(isFollowupTurn(p.bodies[1])).toBe(false)
    expect(lastUser(p.bodies[1])).toContain('approved')
    expect(await draining).toMatchObject({ fired: 1, busy: 1 })
    expect(followup(f1)).toMatchObject({ status: 'fired', attempts: 1 })
    expect(followup(f2)).toMatchObject({ status: 'pending', attempts: 0 })

    // A tick while the person's turn is still running: the second follow-up keeps waiting.
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: p.fetch }, now: at(6) })).toMatchObject({ fired: 0, busy: 1 })
    expect(p.bodies).toHaveLength(2)
    p.release()
    await whenLaneIdle(OPERATOR, SLUG)

    // Then it fires, once.
    const later = wake.drainFollowups({ env: ENV, deps: { fetch: p.fetch }, now: at(7) })
    await p.arrived(3)
    expect(isFollowupTurn(p.bodies[2])).toBe(true)
    p.release()
    expect(await later).toMatchObject({ fired: 1, busy: 0 })
    expect(followup(f2)).toMatchObject({ status: 'fired', attempts: 1 })
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: p.fetch }, now: at(60) })).toMatchObject({ fired: 0, busy: 0 })
    expect(p.bodies).toHaveLength(3)

    expect(laneShape().slice(-6)).toEqual([
      `tool:followup_wake#${f1}`,
      'assistant:answer 1',
      'user:approved',
      'assistant:answer 2',
      `tool:followup_wake#${f2}`,
      'assistant:answer 3',
    ])
    for (const id of [f1, f2]) expect(listMessages(OPERATOR, SLUG).filter(m => m.meta?.kind === 'followup_fired' && m.meta.followup_id === id)).toHaveLength(1)
  })
})

describe('4. the chat shows a short status line, never the follow-up note', () => {
  it('scheduled and fired lines carry no note text for the person; the bot and the audit trail keep all of it', async () => {
    const cardId = card()
    const note = NOTE.replace('#CARD', `#${cardId}`)
    const id = await schedule({ in_minutes: 5, note, card_id: cardId, when_card_changes: true })
    getDb().prepare("UPDATE objectives SET status = 'review' WHERE id = ?").run(cardId)
    expect(await wake.drainFollowups({ env: ENV, deps: { fetch: scripted([], [textReply('It is in review.')]) }, now: at(1) })).toMatchObject({ fired: 1 })

    // STORED (the bot's context and the lane's own record): the full text, unchanged.
    const stored = listMessages(OPERATOR, SLUG)
    const storedFired = stored.find(m => m.meta?.kind === 'followup_fired')!
    const storedSet = stored.find(m => m.tool_name === 'schedule_followup')!
    expect(storedFired.content).toBe(`Follow-up #${id} fired early (card #${cardId} changed): ${note}`)
    expect(storedSet.content).toContain(note)

    // SHOWN (what every client is sent): a short status, the card to link, no note anywhere.
    const shown = chatRowsForDisplay(stored)
    const fired = shown.find(m => m.meta?.kind === 'followup_fired')!
    expect(fired.content).toBe(`Checking on card #${cardId}`)
    expect(fired.meta?.objective_id).toBe(cardId)
    const due = new Date(`${followup(id).due_at.replace(' ', 'T')}Z`)
    expect(shown.find(m => m.tool_name === 'schedule_followup')!.content).toBe(`Follow-up scheduled for ${serverClock(due)}`)
    const live = followupsByIds(OPERATOR, SLUG, [id]).map(followupForChat)
    expect(live).toEqual([expect.objectContaining({ id, card_id: cardId, status: 'fired' })])
    expect(JSON.stringify({ shown, live })).not.toContain('restart the card once')
    expect(JSON.stringify({ shown, live })).not.toContain('card_read')
    // Nothing was rewritten in place.
    expect(listMessages(OPERATOR, SLUG).find(m => m.meta?.kind === 'followup_fired')!.content).toBe(storedFired.content)

    // The bot still has the note: in the follow-up turn itself (the framed brief) and in later turns' history.
    const next: Body[] = []
    await runTurn({ userId: OPERATOR, username: 'operator', agent: agent(), text: 'what did you check?', lane: MAIN_LANE, env: ENV, now: at(2), deps: { fetch: scripted(next, [textReply('The card.')]) } })
    expect(JSON.stringify(next[0].messages)).toContain('restart the card once')
    // The audit trail still has it: the row, and the activity log entries for it.
    expect(followup(id).note).toBe(note)
    expect(rows("SELECT * FROM activity_log WHERE json_extract(metadata, '$.kind') IN ('bot_followup_scheduled', 'bot_followup_fired') AND json_extract(metadata, '$.followup_id') = ?", id)).toHaveLength(2)
  })

  it('a follow-up about no card reads "Running a scheduled check"; other tool lines are left alone', async () => {
    const id = await schedule({ in_minutes: 5, note: 'look at the inbox and summarise it' })
    await wake.drainFollowups({ env: ENV, deps: { fetch: scripted([], [textReply('Nothing new.')]) }, now: at(5) })
    const stored = listMessages(OPERATOR, SLUG)
    const shown = chatRowsForDisplay(stored)
    const fired = shown.find(m => m.meta?.kind === 'followup_fired')!
    expect(fired.content).toBe('Running a scheduled check')
    expect(fired.meta?.objective_id).toBeUndefined()
    expect(fired.meta?.followup_id).toBe(id)
    expect(JSON.stringify(shown)).not.toContain('summarise it')
    // Every other row is the same object, untouched.
    for (const [i, m] of stored.entries()) if (m.role !== 'tool') expect(shown[i]).toBe(m)
  })
})
