// obj 902874 — a Full access bot withdraws a stale "Needs secret" request by name.
//
// Through the real chat tool (`card_withdraw_secret_request`), the real Full access
// gate and a temp SQLite DB. Proves:
//   - the tool is offered only while Full access counts, and is a self action;
//   - it removes exactly the named pending requests on a card in a workspace where
//     Full access is on, and logs it (one audit row, one card line, names only);
//   - a name that is not pending, something that is not a NAME, a card in another
//     workspace and a bot acting for a non-admin are refused, and nothing changes;
//   - it never reads, saves or changes a secret or secret access: the store, the
//     bot's secret grants and its Secrets switch are untouched, and the result
//     carries names only.
// Names only. No secret value exists anywhere in this file.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-only-fa-withdraw'
const TMP_DB = path.join(os.tmpdir(), `cc-fa-withdraw-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fa-withdraw-kb-'))
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fa-withdraw-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
fs.mkdirSync(path.join(TMP_AGENTS, 'dev'), { recursive: true })
fs.writeFileSync(path.join(TMP_AGENTS, 'dev', 'agent.yaml'), 'name: Operation Kit Dev\ndescription: Builds things\ntools: [web_search]\nknowledge_folders: [shared]\nsystem_prompt: You help.\n')

const { initDb, getDb } = await import('../../db/index.js')
const { runChatTool, toolSpecsForContext, ToolUseError } = await import('./tools.js')
const { grantBotWorkspace } = await import('./bot-workspaces.js')
const { setFullAccess, listFullAccessAudit } = await import('./bot-full-access.js')
const { SELF_ACTION_TOOLS } = await import('./card-wake-routing.js')
const { createWorkspace } = await import('../workspaces.js')
type Agent = import('./agent-defs.js').ChatAgent
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const MEMBER = 2
const GROWTH = 'growth'
const OTHER = 'ops'
const TOOL = 'card_withdraw_secret_request'
const NOW = new Date('2026-12-11T17:00:00Z')

function bot(): Agent {
  return {
    slug: 'dev', name: 'Operation Kit Dev', description: 'Builds things', avatar: '', colour: 'blue', system_prompt: 'You help.',
    knowledge_folders: ['shared'], tools: ['web_search'], model: null, provider: null, schedules: [], version: null, author: null,
    how_to_use: '', example_prompts: [], source: 'file', file: '/dev/null',
  }
}
const host = { async startCard() { return { ok: true } }, async messageCard() { return { ok: true } } }
function ctx(userId = ADMIN, username = 'jordan') {
  return { userId, username, workspace: GROWTH, agent: bot(), kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, now: () => NOW, fullAccessHost: host }
}

/** A card in review that still lists requests: another agent's card, another person's. */
function card(names: string[], workspace = GROWTH): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, project, needs_secret, updated_at)
     VALUES (?, 'brief', ?, 'review', 'task', 'general', ?, ?, 'general', 'crm-reports', ?, datetime('now'))`,
  ).run(`card ${Math.random()}`, workspace, ADMIN, ADMIN, JSON.stringify(names.map(name => ({ name, reason: 'asked earlier', requested_at: '2026-12-10T00:00:00Z' })))).lastInsertRowid)
}
const row = (id: number) => getDb().prepare('SELECT status, session_id, needs_secret FROM objectives WHERE id = ?').get(id) as Loose
const pendingNames = (id: number): string[] => (JSON.parse(row(id).needs_secret ?? '[]') as Loose[]).map(i => i.name)
const audit = () => listFullAccessAudit('dev', { limit: 200 }).filter(r => r.ability === TOOL)
const count = (table: string) => (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Loose).n as number
const STORE_TABLES = ['secrets', 'secret_versions', 'secret_access_log', 'agent_chat_bot_secret_grants', 'agent_chat_bot_secret_all', 'agent_chat_bot_secret_switch', 'agent_chat_secret_hosts']
const storeRows = () => Object.fromEntries(STORE_TABLES.map(t => [t, count(t)]))

async function refused(c: ReturnType<typeof ctx>, args: Record<string, unknown>, pattern: RegExp) {
  let err: unknown
  try { await runChatTool(c, TOOL, args) } catch (e) { err = e }
  expect(err, 'expected the tool to refuse').toBeInstanceOf(ToolUseError)
  expect((err as Error).message).toMatch(pattern)
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'jordan', 'x', 'admin')`).run(ADMIN)
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'alice', 'x', 'member')`).run(MEMBER)
  createWorkspace({ slug: GROWTH, name: 'Growth', default_agent_pool: ['general'] })
  createWorkspace({ slug: OTHER, name: 'Ops', default_agent_pool: ['general'] })
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_KB, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['agent_chat_bot_access', 'agent_chat_bot_workspaces', 'agent_chat_bot_full_access', 'agent_chat_bot_full_access_audit', 'objectives', 'activity_log']) db.prepare(`DELETE FROM ${t}`).run()
  grantBotWorkspace('dev', GROWTH, 'jordan')
  setFullAccess('dev', GROWTH, { enabled: true }, { id: ADMIN, username: 'jordan' }, NOW)
})

describe('card_withdraw_secret_request (obj 902874)', () => {
  it('is offered only while Full access counts, and is bracketed as a self action', () => {
    expect(toolSpecsForContext(ctx()).map(s => s.function.name)).toContain(TOOL)
    expect(SELF_ACTION_TOOLS.has(TOOL)).toBe(true)
    setFullAccess('dev', GROWTH, { enabled: false }, { id: ADMIN, username: 'jordan' }, NOW)
    expect(toolSpecsForContext(ctx()).map(s => s.function.name)).not.toContain(TOOL)
  })

  it('withdraws the named requests on a card in the workspace, keeps the rest, and logs names only', async () => {
    const id = card(['CRM_PIT', 'CRM_LOCATION', 'MAILER_LOGIN'])
    const store = storeRows()
    const before = row(id)
    const r = await runChatTool(ctx(), TOOL, { id, names: ['CRM_PIT', 'CRM_LOCATION'], note: 'saved under another name' })
    expect(r.result).toMatchObject({ id, withdrawn: ['CRM_PIT', 'CRM_LOCATION'], not_pending: [], still_pending: ['MAILER_LOGIN'] })
    expect(pendingNames(id)).toEqual(['MAILER_LOGIN'])
    // The card is not restarted or moved.
    expect(row(id)).toMatchObject({ status: before.status, session_id: before.session_id })

    const used = audit().filter(a => a.event === 'ability_used')
    expect(used).toHaveLength(1)
    expect(used[0]).toMatchObject({ objective_id: id, workspace: GROWTH, actor: 'bot:dev' })
    expect(used[0].detail).toBe(`withdrew secret request CRM_PIT, CRM_LOCATION on card #${id} — saved under another name`)
    const line = getDb().prepare("SELECT title, metadata FROM activity_log WHERE objective_id = ? AND metadata LIKE '%secret_request_withdrawn%'").get(id) as Loose
    expect(line.title).toBe('Secret request CRM_PIT, CRM_LOCATION withdrawn as not needed (bot:dev for jordan)')
    expect(JSON.parse(line.metadata)).toEqual({ kind: 'secret_request_withdrawn', secret_names: ['CRM_PIT', 'CRM_LOCATION'], by: 'bot:dev for jordan' })

    // No secret, grant, switch or address row was read into the result or written.
    expect(storeRows()).toEqual(store)
    expect(Object.keys(r.result as object).sort()).toEqual(['id', 'not_pending', 'note', 'still_pending', 'withdrawn'])
  })

  it('removes the last request, so the card no longer waits on a secret', async () => {
    const id = card(['MAILER_LOGIN'])
    const r = await runChatTool(ctx(), TOOL, { id, names: ['MAILER_LOGIN'] })
    expect(r.result).toMatchObject({ withdrawn: ['MAILER_LOGIN'], still_pending: [] })
    expect(row(id).needs_secret).toBeNull()
  })

  it('no name guessing: a name that is not pending is refused and nothing changes', async () => {
    const id = card(['CRM_PIT'])
    await refused(ctx(), { id, names: ['CRM_PIT_TOKEN'] }, /None of CRM_PIT_TOKEN is pending on card #\d+\. Pending there now: CRM_PIT\. Nothing was changed\./)
    expect(pendingNames(id)).toEqual(['CRM_PIT'])
    expect(audit().filter(a => a.event === 'ability_used')).toEqual([])
    // A mixed call withdraws the exact match and reports the other as not pending.
    const r = await runChatTool(ctx(), TOOL, { id, names: ['CRM_PIT', 'CRM_PIT_TOKEN'] })
    expect(r.result).toMatchObject({ withdrawn: ['CRM_PIT'], not_pending: ['CRM_PIT_TOKEN'] })
  })

  it('takes names, never a value: anything that is not a NAME is refused before the card is touched', async () => {
    const id = card(['CRM_PIT'])
    await refused(ctx(), { id, names: ['not a name'] }, /is not a secret NAME/)
    await refused(ctx(), { id, names: [] }, /names must list 1 to 10/)
    await refused(ctx(), { id }, /names must list 1 to 10/)
    expect(pendingNames(id)).toEqual(['CRM_PIT'])
  })

  it('refuses a card outside the workspaces where Full access is on, and logs the refusal', async () => {
    const id = card(['CRM_PIT'], OTHER)
    await refused(ctx(), { id, names: ['CRM_PIT'] }, /not in a workspace where Operation Kit Dev has Full access/)
    expect(pendingNames(id)).toEqual(['CRM_PIT'])
    expect(audit().filter(a => a.event === 'ability_refused')).toHaveLength(1)
  })

  it('does nothing for a bot acting for someone who is not an admin', async () => {
    const id = card(['CRM_PIT'])
    expect(toolSpecsForContext(ctx(MEMBER, 'alice')).map(s => s.function.name)).not.toContain(TOOL)
    let err: unknown
    try { await runChatTool(ctx(MEMBER, 'alice'), TOOL, { id, names: ['CRM_PIT'] }) } catch (e) { err = e }
    expect(err).toBeInstanceOf(Error)
    expect(pendingNames(id)).toEqual(['CRM_PIT'])
  })
})
