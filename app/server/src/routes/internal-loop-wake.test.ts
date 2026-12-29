// obj 902224 — a High Agency wake works the loops ITS bot owns (docs/design/LOOPS.md §5.2, §8.5).
//
// Mounts the REAL gate and the REAL internal routers exactly as index.ts does, fakes a
// jail peer (x-test-peer), and proves:
//   1. a jailed wake lists, starts, reads, updates, links its own cards to, adds helpers to,
//      completes and hands off a loop its bot owns
//   2. 403 on another bot's loop (also one it only helps on), another workspace's loop,
//      a list aimed at another bot, a start in another workspace; a card it does not own
//      cannot be linked
//   3. a normal card session and a look-alike wake get nothing; close / drop / reopen are
//      never reachable; loopback without a wake token is refused by the handler
//   4. everything answers 403 loops_disabled while loops are off
//   5. the brief: step 2 "Close your loops" and step 4 "start one loop" only while loops are on
//   6. a wake starts at most ONE new loop and files its first card straight into it
//      (`POST /objectives` with `loop_id`); off switch, a non-wake and another bot's loop refuse
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available here') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-wake-routes-'))
const AGENTS = path.join(TMP, 'agents')
fs.mkdirSync(AGENTS, { recursive: true })
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.INTERNAL_API_SECRET = 'test-internal-secret-902224'
process.env.TRANSCRIPT_DIR = TMP
process.env.OBJECTIVE_MEMORY_ROOT = path.join(TMP, 'memory')
process.env.INTERNAL_TRUSTED_PEER_CIDRS = '172.30.250.0/24'
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
delete process.env.INTERNAL_API_REQUIRE_SECRET
delete process.env.CC_INTERNAL_BOARD_REQUIRE_PRINCIPAL

function writeBot(slug: string, yaml: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(AGENTS, slug, 'agent.yaml'), yaml)
}
writeBot('opsbot', 'name: Ops Bot\nsystem_prompt: You own operations.\n')
writeBot('sdr', 'name: SDR\nsystem_prompt: You own outbound.\n')

const { initDb, getDb } = await import('../db/index.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { internalApiGate } = await import('../middleware/internal-api-gate.js')
const { default: internalRouter } = await import('./internal.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { createLoop, addHelper, listLoopEvents, requireLoop } = await import('../services/loops/index.js')
const { buildHighAgencyBrief } = await import('../services/agent-chat/high-agency.js')

const JAIL = '172.30.250.9'
const WS = 'ws-a'
let server: http.Server
let baseUrl: string
let admin: number
let wake: number
let wakeToken: string
let jobToken: string
let lookAlikeToken: string
let ownCard: number
let ownRunning: number
let sdrCard: number
let foreignCard: number
let opsLoop: number
let sdrLoop: number
let helpLoop: number
let foreignLoop: number

const insert = (sql: string, ...args: unknown[]): number => Number(getDb().prepare(sql).run(...args).lastInsertRowid)
const OPS = { type: 'bot' as const, slug: 'opsbot' }
const SDR = { type: 'bot' as const, slug: 'sdr' }

async function call(method: string, p: string, opts: { body?: unknown; tok?: string | null; peer?: string } = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-test-peer': opts.peer ?? JAIL }
  const tok = opts.tok === undefined ? wakeToken : opts.tok
  if (tok) headers['X-CC-Session-Token'] = tok
  const res = await fetch(`${baseUrl}/api/internal${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  return { status: res.status, json: await res.json().catch(() => null) }
}
function setLoops(on: boolean) {
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(on ? '1' : '0')
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  createWorkspace({ slug: WS, name: 'WS A' })
  createWorkspace({ slug: 'ws-b', name: 'WS B' })
  grantBotWorkspace('opsbot', WS, 'test')
  grantBotWorkspace('opsbot', 'ws-b', 'test')
  grantBotWorkspace('sdr', WS, 'test')
  admin = insert("INSERT INTO users (username, password_hash, role) VALUES ('owner', 'x', 'admin')")

  const haRoutine = insert("INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:opsbot', '5 7 * * *', ?, 0, 1)", JSON.stringify({ workspace: WS }))
  db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id, run_as_user_id) VALUES ('opsbot', 1, 3, ?, ?, ?)").run(WS, haRoutine, admin)
  wake = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('High Agency: Ops Bot', ?, 'working', 'opsbot', ?)", WS, haRoutine)
  wakeToken = mintSessionToken({ objectiveId: wake, workspace: WS, actingUserId: null })
  const jobRoutine = insert("INSERT INTO routines (name, cron_expr, objective_template, enabled) VALUES ('job-902224', '0 3 * * *', '{}', 0)")
  const job = insert("INSERT INTO objectives (title, workspace, status, routine_id, agent_context) VALUES ('ordinary job', ?, 'working', ?, 'opsbot')", WS, jobRoutine)
  jobToken = mintSessionToken({ objectiveId: job, workspace: WS, actingUserId: null })
  const lookAlike = insert("INSERT INTO objectives (title, workspace, status, agent_context) VALUES ('High Agency: Ops Bot (hand-made)', ?, 'working', 'opsbot')", WS)
  lookAlikeToken = mintSessionToken({ objectiveId: lookAlike, workspace: WS, actingUserId: null })

  ownCard = insert("INSERT INTO objectives (title, workspace, status, owner_bot) VALUES ('ops card', ?, 'done', 'opsbot')", WS)
  ownRunning = insert("INSERT INTO objectives (title, workspace, status, owner_bot) VALUES ('ops running card', ?, 'working', 'opsbot')", WS)
  sdrCard = insert("INSERT INTO objectives (title, workspace, status, owner_bot) VALUES ('sdr card', ?, 'done', 'sdr')", WS)
  foreignCard = insert("INSERT INTO objectives (title, workspace, status, owner_bot) VALUES ('ops card in ws-b', 'ws-b', 'done', 'opsbot')")

  opsLoop = createLoop(db, { actor: OPS, workspace: WS, title: 'Ops loop', goal: 'Ops is tidy', originKind: 'chat' }).loop.id
  sdrLoop = createLoop(db, { actor: SDR, workspace: WS, title: 'SDR loop', goal: 'Pipeline full', originKind: 'chat' }).loop.id
  helpLoop = createLoop(db, { actor: SDR, workspace: WS, title: 'SDR loop opsbot helps on', goal: 'Shared', originKind: 'chat' }).loop.id
  addHelper(db, helpLoop, 'opsbot', { actor: SDR, checkBot: () => null })
  foreignLoop = createLoop(db, { actor: OPS, workspace: 'ws-b', title: 'Ops loop in ws-b', goal: 'Elsewhere', originKind: 'chat' }).loop.id

  const app = express()
  app.set('trust proxy', 'loopback, uniquelocal')
  app.use((req, _res, next) => {
    const peer = req.header('x-test-peer')
    if (peer) Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
    next()
  })
  app.use(express.json({ limit: '2mb' }))
  app.use('/api/internal', internalApiGate)
  app.use('/api/internal', internalRouter)
  app.all('/api/internal/*', (_req, res) => { res.status(200).json({ reached: true }) })
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

beforeEach(() => setLoops(true))

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('1. a jailed wake works the loops its bot owns', () => {
  it('lists only its own bot\'s loops in its workspace', async () => {
    const r = await call('GET', '/loops?owned_by_bot=opsbot')
    expect(r.status).toBe(200)
    const ids = r.json.loops.map((l: { id: number }) => l.id)
    expect(ids).toContain(opsLoop)
    expect(ids).not.toContain(sdrLoop)
    expect(ids).not.toContain(helpLoop)
    expect(ids).not.toContain(foreignLoop)
  })

  it('reads one of its loops in full', async () => {
    const r = await call('GET', `/loops/${opsLoop}`)
    expect(r.status).toBe(200)
    expect(r.json.loop?.id ?? r.json.id).toBe(opsLoop)
  })

  it('starts a loop: owned by its bot, origin wake, the wake person as requester (obj 905164), its own card linked; a retry with the same key is the same loop', async () => {
    const body = { title: 'Weekly ops report', goal: 'A report lands every Friday', context: 'Saves an hour a week', card_ids: [ownCard], idempotency_key: 'wake-1' }
    const r = await call('POST', '/loops', { body })
    expect(r.status).toBe(201)
    const id = r.json.loop.loop?.id ?? r.json.loop.id
    const row = requireLoop(getDb(), id)
    expect(row).toMatchObject({ owner_bot: 'opsbot', workspace: WS, origin_kind: 'wake', origin_ref: `wake:${wake}` })
    // obj 905164: the goal keeps the person from the wake card (its assignee, else its starter), else who the wake acts for.
    const wakeRow = getDb().prepare('SELECT assigned_user_id, created_by FROM objectives WHERE id = ?').get(wake) as { assigned_user_id: number | null; created_by: number | null }
    expect(row.requested_by_user_id).not.toBeNull()
    expect(row.requested_by_user_id).toBe(wakeRow.assigned_user_id ?? wakeRow.created_by ?? admin)
    expect(getDb().prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(ownCard)).toEqual({ loop_id: id })
    const again = await call('POST', '/loops', { body })
    expect(again.status).toBe(200)
    expect(again.json.reused).toBe(true)
  })

  it('posts an update, links its own card, adds and removes a helper — each written as the bot', async () => {
    const up = await call('POST', `/loops/${opsLoop}/updates`, { body: { body: 'Done: audit. Next: fixes.' } })
    expect(up.status).toBe(201)
    const link = await call('POST', `/loops/${opsLoop}/cards`, { body: { card_ids: [ownRunning] } })
    expect(link.status).toBe(200)
    expect((await call('POST', `/loops/${opsLoop}/helpers`, { body: { bot: 'sdr' } })).status).toBe(200)
    expect((await call('DELETE', `/loops/${opsLoop}/helpers/sdr`)).status).toBe(200)
    const ev = listLoopEvents(getDb(), opsLoop, { limit: 50 })
    const update = ev.find(e => e.kind === 'update')!
    expect(update).toMatchObject({ actor_type: 'bot', actor: 'opsbot', body: 'Done: audit. Next: fixes.' })
    expect(JSON.parse(update.meta ?? '{}').acts_for_user_id).toBe(admin)
    expect(ev.some(e => e.kind === 'card_linked' && e.objective_id === ownRunning)).toBe(true)
  })

  it('complete is refused while a linked card is working, then allowed; it never closes', async () => {
    const outcomes = [{ criterion: 'Ops is tidy', evidence: `card #${ownRunning}` }]
    const refused = await call('POST', `/loops/${opsLoop}/complete`, { body: { summary: 'Done', outcomes } })
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('cards_running')
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(ownRunning)
    const ok = await call('POST', `/loops/${opsLoop}/complete`, { body: { summary: 'Done', outcomes } })
    expect(ok.status).toBe(200)
    expect(requireLoop(getDb(), opsLoop).state).toBe('review')
  })

  it('unlinks a card from its loop', async () => {
    const r = await call('DELETE', `/loops/${opsLoop}/cards/${ownRunning}`)
    expect(r.status).toBe(200)
    expect(getDb().prepare('SELECT 1 FROM loop_cards WHERE objective_id = ?').get(ownRunning)).toBeUndefined()
  })
})

describe('2. never another bot\'s loop, another workspace, or a card it does not own', () => {
  it('another bot\'s loop and a loop it only helps on → 403 (gate) on read and write', async () => {
    for (const id of [sdrLoop, helpLoop]) {
      expect((await call('GET', `/loops/${id}`)).status).toBe(403)
      expect((await call('POST', `/loops/${id}/updates`, { body: { body: 'x' } })).status).toBe(403)
      expect((await call('POST', `/loops/${id}/complete`, { body: { summary: 's', outcomes: [] } })).status).toBe(403)
    }
    expect(listLoopEvents(getDb(), sdrLoop, { limit: 50 }).some(e => e.kind === 'update')).toBe(false)
  })

  it('a loop its bot owns in ANOTHER workspace → 403', async () => {
    expect((await call('GET', `/loops/${foreignLoop}`)).status).toBe(403)
  })

  it('a list aimed at another bot, or with no bot, and a start in another workspace → 403', async () => {
    expect((await call('GET', '/loops?owned_by_bot=sdr')).status).toBe(403)
    expect((await call('GET', '/loops')).status).toBe(403)
    expect((await call('GET', '/loops?owned_by_bot=opsbot&workspace=ws-b')).status).toBe(403)
    expect((await call('POST', '/loops', { body: { title: 'Elsewhere', goal: 'g', workspace: 'ws-b' } })).status).toBe(403)
  })

  it('linking a card another bot owns, or one in another workspace → 404, nothing linked', async () => {
    const fresh = createLoop(getDb(), { actor: OPS, workspace: WS, title: 'Link test', goal: 'g', originKind: 'chat' }).loop.id
    for (const c of [sdrCard, foreignCard]) {
      const r = await call('POST', `/loops/${fresh}/cards`, { body: { card_ids: [c] } })
      expect(r.status).toBe(404)
      expect(getDb().prepare('SELECT 1 FROM loop_cards WHERE objective_id = ?').get(c)).toBeUndefined()
    }
    expect((await call('POST', '/loops', { body: { title: 'With a foreign card', goal: 'g', card_ids: [sdrCard] } })).status).toBe(404)
  })

  it('hands a loop off: the new owner is the other bot, and the wake loses it', async () => {
    const l = createLoop(getDb(), { actor: OPS, workspace: WS, title: 'Turned out to be sales', goal: 'g', originKind: 'chat' }).loop.id
    const r = await call('POST', `/loops/${l}/handoff`, { body: { to_bot: 'sdr', note: 'Sales work' } })
    expect(r.status).toBe(200)
    expect(requireLoop(getDb(), l).owner_bot).toBe('sdr')
    expect((await call('GET', `/loops/${l}`)).status).toBe(403)
  })
})

describe('3. nobody else gets in', () => {
  it('a normal card session and a look-alike wake → 403 on every loop route', async () => {
    for (const tok of [jobToken, lookAlikeToken]) {
      expect((await call('GET', '/loops?owned_by_bot=opsbot', { tok })).status).toBe(403)
      expect((await call('GET', `/loops/${opsLoop}`, { tok })).status).toBe(403)
      expect((await call('POST', '/loops', { tok, body: { title: 't', goal: 'g' } })).status).toBe(403)
    }
  })

  it('close, send back, drop and reopen are never reachable for a wake', async () => {
    for (const action of ['close', 'send-back', 'drop', 'reopen']) {
      expect((await call('POST', `/loops/${opsLoop}/${action}`, { body: { note: 'n' } })).status).toBe(403)
    }
  })

  it('on loopback (tmux mode) the handler still needs a wake token', async () => {
    expect((await call('GET', '/loops?owned_by_bot=opsbot', { peer: '127.0.0.1', tok: null })).status).toBe(401)
    const job = await call('GET', '/loops?owned_by_bot=opsbot', { peer: '127.0.0.1', tok: jobToken })
    expect(job.status).toBe(403)
    expect(job.json.code).toBe('not_high_agency_wake')
    expect((await call('GET', '/loops?owned_by_bot=opsbot', { peer: '127.0.0.1' })).status).toBe(200)
  })
})

describe('4. off switch', () => {
  it('403 loops_disabled while loops are off', async () => {
    setLoops(false)
    const r = await call('GET', '/loops?owned_by_bot=opsbot')
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('loops_disabled')
    expect((await call('POST', `/loops/${opsLoop}/updates`, { body: { body: 'x' } })).json.code).toBe('loops_disabled')
  })
})

describe('5. the High Agency brief (design §8.5)', () => {
  const agent = { slug: 'opsbot', name: 'Ops Bot', description: 'Operations', system_prompt: 'You own operations.', knowledge_folders: [] as string[] }
  const s = { level: 3 as const, workspace: WS, allow_cards: true, allow_workflows: false }

  it('loops on: step 2 is "Close your loops", step 4 starts one loop and its first card; the activation prompt is unchanged', () => {
    const on = buildHighAgencyBrief(agent, s, 'Operator', [], { loops: true })
    expect(on).toContain('**2. Close your loops.**')
    expect(on).toContain('/api/internal/loops?owned_by_bot=opsbot')
    expect(on).toContain('/api/internal/loops/<id>/complete')
    expect(on).toContain('"loop_id":<id>')
    expect(on).toContain('**4. Start at most one new loop and its first card**')
    expect(on).toContain('curl -s -X POST http://localhost:3002/api/internal/loops -H')
    expect(on).toContain('/api/internal/loops/<id>/cards')
    expect(on).toContain('"type":"task","loop_id":<id>,"source_job_id"')
    expect(on).toContain('wake_loop_limit')
    expect(on).toContain('You never close, drop or reopen a loop')
    expect(on).not.toContain('**2. Close the loop.** Only on cards you own:')
    expect(on).toContain('2. Close the loop first.') // the verbatim activation prompt
  })

  it('loops off: byte-identical to the brief without the option', () => {
    const off = buildHighAgencyBrief(agent, s, 'Operator', ['OPEN-LOOPS-SECTION'], { loops: false })
    expect(off).toBe(buildHighAgencyBrief(agent, s, 'Operator', ['OPEN-LOOPS-SECTION']))
    expect(off).toContain('**2. Close the loop.** Only on cards you own:')
    expect(off).not.toContain('/api/internal/loops')
    expect(off).not.toContain('loop_id')
  })

  it('loops on with filing switched off: no loop and no card is started', () => {
    const on = buildHighAgencyBrief(agent, { ...s, allow_cards: false }, 'Operator', [], { loops: true })
    expect(on).toContain('Do not start a loop, and do not file or start any card')
    expect(on).not.toContain('**4. Start at most one new loop')
  })
})

describe('6. one new loop per wake, and its first card filed straight into it', () => {
  let wake2: number
  let wake2Token: string
  const fileCard = (body: Record<string, unknown>, tok: string | null = wake2Token) =>
    call('POST', '/objectives', { tok, body: [{ title: 'First card', description: 'd', agent_context: 'opsbot', workspace: WS, type: 'task', source_job_id: wake2, ...body }] })
  const countTitled = (t: string) => (getDb().prepare('SELECT COUNT(*) AS n FROM objectives WHERE title = ?').get(t) as { n: number }).n

  beforeAll(() => {
    const routine = (getDb().prepare("SELECT id FROM routines WHERE name = 'high-agency:opsbot'").get() as { id: number }).id
    wake2 = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('High Agency: Ops Bot (wake 2)', ?, 'working', 'opsbot', ?)", WS, routine)
    wake2Token = mintSessionToken({ objectiveId: wake2, workspace: WS, actingUserId: null })
  })

  it('off switch: a card with loop_id is refused (403 loops_disabled) and nothing is filed; no loop starts', async () => {
    setLoops(false)
    const r = await fileCard({ title: 'Off-switch card', loop_id: opsLoop })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('loops_disabled')
    expect(countTitled('Off-switch card')).toBe(0)
    const start = await call('POST', '/loops', { tok: wake2Token, body: { title: 'Off loop', goal: 'g' } })
    expect(start.status).toBe(403)
    expect(start.json.code).toBe('loops_disabled')
    expect(getDb().prepare('SELECT 1 FROM loops WHERE origin_ref = ?').get(`wake:${wake2}`)).toBeUndefined()
  })

  it('a wake starts one loop and files its first card linked to it, as the wake\'s bot', async () => {
    const start = await call('POST', '/loops', { tok: wake2Token, body: { title: 'Invoice chasing', goal: 'Every overdue invoice is chased weekly', idempotency_key: `wake-${wake2}` } })
    expect(start.status).toBe(201)
    const loopId = start.json.loop.loop?.id ?? start.json.loop.id
    const r = await fileCard({ title: 'Chase the 3 oldest invoices', loop_id: `L-${loopId}` })
    expect(r.status).toBe(201)
    const card = r.json.objectives[0]
    expect(card.loop_id).toBe(loopId)
    expect(getDb().prepare('SELECT loop_id, linked_by FROM loop_cards WHERE objective_id = ?').get(card.id)).toMatchObject({ loop_id: loopId })
    const ev = listLoopEvents(getDb(), loopId, { limit: 50 }).find(e => e.kind === 'card_linked' && e.objective_id === card.id)!
    expect(ev).toMatchObject({ actor_type: 'bot', actor: 'opsbot' })
    expect(JSON.parse(ev.meta ?? '{}').acts_for_user_id).toBe(admin)
  })

  it('a second new loop in the same wake is refused (409 wake_loop_limit); a replay of the first is not', async () => {
    const second = await call('POST', '/loops', { tok: wake2Token, body: { title: 'A different project', goal: 'Something else', file_anyway: true } })
    expect(second.status).toBe(409)
    expect(second.json.code).toBe('wake_loop_limit')
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM loops WHERE origin_ref = ?').get(`wake:${wake2}`) as { n: number }).n).toBe(1)
    const replay = await call('POST', '/loops', { tok: wake2Token, body: { title: 'Invoice chasing', goal: 'Every overdue invoice is chased weekly', idempotency_key: `wake-${wake2}` } })
    expect(replay.status).toBe(200)
    expect(replay.json.reused).toBe(true)
  })

  it('refuses a loop its bot does not own, a card not filed by this wake, and a caller that is not a wake; nothing is filed', async () => {
    const other = await fileCard({ title: 'Into the SDR loop', loop_id: sdrLoop })
    expect(other.status).toBe(403)
    expect(other.json.code).toBe('not_owned')
    const notThisWake = await fileCard({ title: 'Linked elsewhere', loop_id: opsLoop, source_job_id: undefined, parent_id: ownRunning }, null)
    expect([401, 403]).toContain(notThisWake.status)
    const job = await call('POST', '/objectives', { tok: jobToken, body: [{ title: 'Job card into a loop', agent_context: 'opsbot', workspace: WS, type: 'task', loop_id: opsLoop }] })
    expect(job.status).toBe(403)
    expect(job.json.code).toBe('loop_link_needs_wake')
    for (const t of ['Into the SDR loop', 'Linked elsewhere', 'Job card into a loop']) expect(countTitled(t)).toBe(0)
  })
})
