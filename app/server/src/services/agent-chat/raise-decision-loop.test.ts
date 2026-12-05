/**
 * obj 902219 (docs/design/LOOPS.md §5.3, §7) — the chat tool `raise_decision`
 * takes an optional `loop_id`:
 *   - with card_id: the card must be in that loop (a card in a loop gets the
 *     loop filled in even without it);
 *   - alone: a decision on the loop as a whole, only for a loop this bot owns or
 *     helps on, in a workspace both the person and the bot may use;
 *   - refused while loops are switched off.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-raise-decision-loop-xx'
const TMP_DB = path.join(os.tmpdir(), `cc-raise-decision-loop-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-raise-decision-loop-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-raise-decision-loop-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent } = await import('./engine.js')
const { runChatTool } = await import('./tools.js')
const { resolveConnectors } = await import('./connectors.js')
const { MAIN_LANE } = await import('./threads.js')
const { getDecision } = await import('../decisions.js')
const { setBotWorkspaces } = await import('./bot-workspaces.js')

const OPERATOR = 1
const WS = 'operationkit'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(
    path.join(TMP_AGENTS, slug, 'agent.yaml'),
    `name: ${name}\nsystem_prompt: You are ${name}.\nknowledge_folders: []\ntools: [create_objective]\nversion: 1.0.0\nauthor: Test\n`,
  )
}

function ctx(slug = 'dev') {
  const agent = findAgent(slug)
  if (!agent) throw new Error(`no agent ${slug}`)
  return { userId: OPERATOR, username: 'operator', workspace: WS, agent, kbRoot: TMP_KB, connectors: resolveConnectors({ demo: false }), now: () => new Date(), lane: MAIN_LANE } as Loose
}

const briefing = {
  context: 'Half the knowledge base is migrated. The old notes are still in the vault.',
  question: 'Should we migrate the old notes too?',
  options: [
    { key: 'A', label: 'Migrate them', pros: ['One place'], cons: ['Two more days'], next: 'I file a card to migrate them.' },
    { key: 'B', label: 'Leave them', pros: ['Done sooner'], cons: ['Split notes'], next: 'I note it on the loop and move on.' },
  ],
  recommended: 'B',
  recommended_why: 'Nobody reads them.',
}

function loop(owner = 'dev', state = 'open'): number {
  return Number(getDb().prepare(
    "INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, state) VALUES (?, 'KB update', 'The KB is current', ?, 'manual', ?)",
  ).run(WS, owner, state).lastInsertRowid)
}
function card(): number {
  return Number(getDb().prepare("INSERT INTO objectives (title, agent_context, workspace, created_by, status) VALUES ('A card', 'general', ?, ?, 'working')").run(WS, OPERATOR).lastInsertRowid)
}
const setLoops = (v: '0' | '1') =>
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(v)

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')").run(WS)
  writeBot('dev', 'Dev')
  writeBot('legal', 'Legal')
  // A bot added after the first boot works in no workspace until granted (obj 900797).
  setBotWorkspaces('dev', [WS], 'test')
  setBotWorkspaces('legal', [WS], 'test')
})

afterAll(() => {
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(p)) fs.unlinkSync(p)
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

beforeEach(() => setLoops('1'))

describe('raise_decision with loop_id', () => {
  it('raises a loop-only decision for the owner bot; the loop timeline records it', async () => {
    const l = loop('dev')
    const out = await runChatTool(ctx('dev'), 'raise_decision', { loop_id: l, ...briefing })
    const r = out.result as Loose
    expect(r.loop_id).toBe(l)
    expect(r.card).toBeUndefined()
    expect(out.summary).toContain(`loop L-${l}`)
    expect(getDecision(getDb(), r.decision_id)).toMatchObject({ objective_id: null, loop_id: l, source: 'bot', agent_slug: 'dev' })
    const ev = getDb().prepare("SELECT kind, actor_type, actor, meta FROM loop_events WHERE loop_id = ? AND kind = 'decision_raised'").get(l) as Loose
    expect(ev).toMatchObject({ actor_type: 'bot', actor: 'dev' })
    expect(JSON.parse(ev.meta)).toMatchObject({ acts_for_user_id: OPERATOR, scope: 'loop' })
  })

  it('a helper bot may raise one; a bot that neither owns nor helps reads the loop as not found', async () => {
    const l = loop('dev')
    await expect(runChatTool(ctx('legal'), 'raise_decision', { loop_id: l, ...briefing })).rejects.toThrow(/not one you work on/)
    getDb().prepare("INSERT INTO loop_bots (loop_id, bot_slug, added_by) VALUES (?, 'legal', 'bot:dev')").run(l)
    const ok = await runChatTool(ctx('legal'), 'raise_decision', { loop_id: l, ...briefing })
    expect((ok.result as Loose).loop_id).toBe(l)
  })

  it('a closed loop takes no new decision', async () => {
    const l = loop('dev', 'closed')
    await expect(runChatTool(ctx('dev'), 'raise_decision', { loop_id: l, ...briefing })).rejects.toThrow(/closed/)
  })

  it('with card_id the card must be in that loop; a linked card gets the loop without asking', async () => {
    const l = loop('dev')
    const c = card()
    await expect(runChatTool(ctx('dev'), 'raise_decision', { card_id: c, loop_id: l, ...briefing })).rejects.toThrow(/not in loop/)
    getDb().prepare("INSERT INTO loop_cards (objective_id, loop_id, linked_by) VALUES (?, ?, 'bot:dev')").run(c, l)
    const out = await runChatTool(ctx('dev'), 'raise_decision', { card_id: c, ...briefing })
    expect(out.result).toMatchObject({ card: c, loop_id: l })
  })

  it('needs card_id or loop_id, and loop_id is refused while loops are off', async () => {
    await expect(runChatTool(ctx('dev'), 'raise_decision', { ...briefing })).rejects.toThrow(/card_id .* or loop_id/)
    setLoops('0')
    await expect(runChatTool(ctx('dev'), 'raise_decision', { loop_id: loop('dev'), ...briefing })).rejects.toThrow(/switched off/)
  })
})
