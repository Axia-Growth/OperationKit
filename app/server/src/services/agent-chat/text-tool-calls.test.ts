/**
 * obj 902839: a bot action written as TEXT is never silently dropped.
 *
 * On 2026-12-10 Operation Kit Dev answered Operator with `<tool_calls>` start_loop
 * "Live, two-way voice chat with agents" as plain text (and two raise_decision
 * calls on L-21 / L-25). PR #1169 hid the text; the actions were still lost.
 *
 * These run the REAL chat loop (`runModelLoop`), real tools, a real database,
 * with a provider that parses each scripted reply exactly the way the Claude
 * CLI provider does (`translateRequest` tool names → `parseAssistantOutput`).
 * Cases:
 *   - a text-form start_loop the strict parser drops runs ONCE through the real
 *     tool path; no row the person sees carries the raw text;
 *   - a text-form raise_decision (mangled tag) raises exactly one decision;
 *   - the same text call written again later in the turn does not run twice;
 *   - unreadable text: one retry; if that fails, a plain note in the chat AND on
 *     the loop, never the raw envelope;
 *   - a native-tool provider that returns the envelope in its text content gets
 *     the same treatment.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

process.env.JWT_SECRET = 'test-secret-text-tool-calls-xxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-text-tool-calls-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-text-tool-calls-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-text-tool-calls-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, runModelLoop } = await import('./engine.js')
const { toolSpecsForContext } = await import('./tools.js')
const { resolveConnectors } = await import('./connectors.js')
const { MAIN_LANE } = await import('./threads.js')
const { setBotWorkspaces } = await import('./bot-workspaces.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')
const { parseAssistantOutput, readTextToolCalls, translateRequest } = await import('../llm-gateway/translate.js')

const OPERATOR = 1
const WS = 'operationkit'
type LoopParams = Parameters<typeof runModelLoop>[0]
type Provider = LoopParams['provider']
type ProviderRequest = Parameters<Provider['complete']>[0]
type Seen = ProviderRequest['messages']
type Rec = Parameters<LoopParams['record']>[0]
/** The columns these tests read back from the database. */
interface DbRow { n: number; body: string }

const briefing = {
  context: 'Live voice is researched. Two vendors fit; both need a paid account.',
  question: 'Which voice vendor should we build on first?',
  options: [
    { key: 'A', label: 'Vendor A', pros: ['Cheaper'], cons: ['Fewer voices'], next: 'I file the build card on vendor A.' },
    { key: 'B', label: 'Vendor B', pros: ['Better voices'], cons: ['Costs more'], next: 'I file the build card on vendor B.' },
  ],
  recommended: 'A',
  recommended_why: 'It is half the monthly cost.',
}

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(TMP_AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: You are ${name}.\nknowledge_folders: []\ntools: [create_objective]\nversion: 1.0.0\nauthor: Test\n`)
}
function userMessage(text: string): number {
  return Number(getDb().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'dev', 'user', ?)").run(OPERATOR, text).lastInsertRowid)
}
function ctx(msg: number) {
  const agent = findAgent('dev')
  if (!agent) throw new Error('no agent')
  return { userId: OPERATOR, username: 'operator', workspace: WS, agent, kbRoot: TMP_KB, connectors: resolveConnectors({ demo: false }), now: () => new Date(), lane: MAIN_LANE, turnMessageIds: [msg] } as LoopParams['ctx']
}
const one = (sql: string, ...p: unknown[]) => getDb().prepare(sql).get(...p) as DbRow

/** A provider that parses each scripted raw reply the way the Claude CLI provider does. */
function cliLike(replies: string[]) {
  const seen: Seen[] = []
  const provider: Provider = {
    id: 'claude', model: 'stub', label: 'Claude', supportsImages: false,
    complete: async (req: ProviderRequest) => {
      seen.push(req.messages.map(m => ({ ...m })))
      const t = translateRequest({ model: 'stub', messages: [{ role: 'system', content: req.system }, ...req.messages], tools: req.tools })
      const parsed = parseAssistantOutput(replies.shift() ?? 'Done.', t.toolNames)
      return { content: parsed.content, toolCalls: parsed.toolCalls, ...(parsed.droppedToolText !== undefined ? { droppedToolText: parsed.droppedToolText } : {}) }
    },
  }
  return { seen, provider }
}

async function run(replies: string[], provider?: Provider, ask = 'Research and build live, two-way voice chat with each agent, not tied to one provider.') {
  const msg = userMessage(ask)
  const c = ctx(msg)
  const script = cliLike(replies)
  const records: Rec[] = []
  const result = await runModelLoop({
    provider: provider ?? script.provider,
    system: 'sys',
    convo: [{ role: 'user', content: ask }],
    tools: toolSpecsForContext(c),
    agent: c.agent,
    ctx: c,
    mcpTools: { specs: [], targets: new Map() },
    record: m => { records.push(m) },
  })
  return { result, records, seen: script.seen }
}

/** Nothing a person reads carries the raw envelope or its JSON. */
function expectNoRawText(records: Rec[], resultText?: string) {
  for (const r of records) {
    expect(String(r.content)).not.toMatch(/calls>/)
    expect(String(r.content)).not.toMatch(/"arguments"/)
  }
  if (resultText !== undefined) expect(resultText).not.toMatch(/calls>|"arguments"/)
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')").run(WS)
  writeBot('dev', 'Dev')
  clearInstalledChatBotCache()
  setBotWorkspaces('dev', [WS], 'test')
})
beforeEach(() => {
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
})
afterAll(() => {
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(p)) fs.unlinkSync(p)
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

const VOICE = 'Live, two-way voice chat with agents'
// The incident shape: an envelope with no close tag and prose after the JSON,
// which the strict parser cannot read, so #1169 dropped it (and the action).
const START_LOOP_AS_TEXT = `On it.\n<tool_calls>[{"name": "start_loop", "arguments": {"title": "${VOICE}", "goal": "A person can talk to any agent by voice, both ways, on any provider."}}]\nStarted the loop and will track it there.`

describe('a tool call written as text runs once through the real tool path (obj 902839)', () => {
  it('the strict parser alone drops the incident reply (the bug this fixes)', () => {
    const parsed = parseAssistantOutput(START_LOOP_AS_TEXT, ['start_loop'])
    expect(parsed.toolCalls).toEqual([])
    expect(parsed.content).toBe('On it.')
    expect(readTextToolCalls(parsed.droppedToolText!)).toEqual([{ name: 'start_loop', arguments: { title: VOICE, goal: expect.any(String) } }])
  })

  it('text-form start_loop: the loop is started exactly once and no raw text is shown', async () => {
    const before = one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', VOICE).n
    const { result, records, seen } = await run([START_LOOP_AS_TEXT, 'Started a loop for live voice chat; I will track it there.'])
    expect(result.kind).toBe('answered')
    expect(one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', VOICE).n).toBe(before + 1)
    const tool = records.filter(r => r.role === 'tool' && r.tool_name === 'start_loop')
    expect(tool).toHaveLength(1)
    expect(tool[0].meta).toMatchObject({ ok: true, from_text: true })
    // The model saw a real call + its result, so its next answer reports it.
    expect(seen).toHaveLength(2)
    expect(seen[1].some(m => m.role === 'assistant' && m.tool_calls?.[0]?.function?.name === 'start_loop')).toBe(true)
    expectNoRawText(records, (result.kind === 'answered' ? result.text : undefined))
  })

  it('text-form raise_decision (mangled tag) raises exactly one decision', async () => {
    const l = Number(getDb().prepare("INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, state) VALUES (?, 'Voice vendor pick', 'A vendor is chosen', 'dev', 'manual', 'open')").run(WS).lastInsertRowid)
    const before = one('SELECT COUNT(*) AS n FROM decisions WHERE loop_id = ?', l).n
    const raw = `_calls>[{"name":"raise_decision","arguments":${JSON.stringify({ loop_id: l, ...briefing })}}] Asked you on the loop.`
    const { records, result } = await run([raw, 'I asked you which voice vendor to use on the loop.'], undefined, `Ask me about the vendor on L-${l}`)
    expect(one('SELECT COUNT(*) AS n FROM decisions WHERE loop_id = ?', l).n).toBe(before + 1)
    expect(records.filter(r => r.role === 'tool' && r.tool_name === 'raise_decision')).toHaveLength(1)
    expectNoRawText(records, (result.kind === 'answered' ? result.text : undefined))
  })

  it('the same call written as text again later in the turn does not run a second time', async () => {
    const title = 'Voice transcripts saved to memory'
    const asText = `<tool_calls>[{"name":"start_loop","arguments":{"title":"${title}","goal":"Transcripts are saved."}}] ok`
    const { records } = await run([asText, asText, 'Done: one loop for voice transcripts.'], undefined, 'Save voice transcripts to memory')
    expect(one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', title).n).toBe(1)
    expect(records.filter(r => r.role === 'tool' && r.tool_name === 'start_loop')).toHaveLength(1)
    expectNoRawText(records)
  })

  it('unreadable text: one retry, then a plain note in the chat and on the loop, never the raw text', async () => {
    const l = Number(getDb().prepare("INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, state) VALUES (?, 'Phone voice', 'Voice on phones', 'dev', 'manual', 'open')").run(WS).lastInsertRowid)
    // A name this bot does not have, aimed at the loop: never runnable.
    const bad = `<tool_calls>[{"name":"voice_ship_it","arguments":{"loop_id":${l},"title":"Ship voice on phones"}}]</tool_calls>`
    const { result, records, seen } = await run([bad, bad])
    expect(seen).toHaveLength(2)
    const nudge = seen[1][seen[1].length - 1]
    expect(nudge.role).toBe('user')
    expect(String(nudge.content)).toMatch(/NOTHING ran/)
    const note = records.find(r => r.meta?.kind === 'text_tool_not_run')
    expect(note).toBeTruthy()
    expect(note?.content).toMatch(/Dev tried to run voice_ship_it \("Ship voice on phones"\).*did not happen/)
    expect(note?.meta).toMatchObject({ text_tools: ['voice_ship_it'], loop_id: l })
    const onLoop = one("SELECT body FROM loop_events WHERE loop_id = ? AND kind = 'update' ORDER BY id DESC LIMIT 1", l)
    expect(onLoop.body).toMatch(/did not happen/)
    expect(result.kind).toBe('answered')
    expectNoRawText(records, (result.kind === 'answered' ? result.text : undefined))
  })

  it('a native-tool provider that writes the envelope in its text content is handled the same way', async () => {
    const title = 'Voice chat latency budget'
    const replies = [
      { content: `<tool_calls>[{"name":"start_loop","arguments":{"title":"${title}","goal":"Replies under one second."}}]</tool_calls>`, toolCalls: [] },
      { content: 'Started it.', toolCalls: [] },
    ]
    const provider: Provider = { id: 'openai', model: 'stub', label: 'OpenAI', supportsImages: false, complete: async () => replies.shift() ?? { content: 'Done.', toolCalls: [] } }
    const { records } = await run([], provider, 'Keep voice replies fast')
    expect(one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', title).n).toBe(1)
    expectNoRawText(records)
  })

  it('an ordinary answer is untouched: one model call, no note', async () => {
    const { records, seen } = await run(['Voice chat is not built yet; L-21 tracks it.'])
    expect(seen).toHaveLength(1)
    expect(records.filter(r => r.meta?.kind === 'text_tool_not_run')).toEqual([])
    expect(records.find(r => r.role === 'assistant')?.content).toBe('Voice chat is not built yet; L-21 tracks it.')
  })
})
