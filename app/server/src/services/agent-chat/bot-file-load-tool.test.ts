// obj 903014 — bot_load_file: Operation Kit Dev loads a reviewed bot file from the
// knowledge base (create, or update in place), through the paste path's own
// parser and install.
//
// Through the real chat tool entry (`runChatTool`), the real Full access gate, the
// real agent-file parser / installer and a temp SQLite DB + temp folders. Proves:
//   - only `operation-kit-dev` is offered the tool, and only while its Full access
//     counts; every other bot, a non-admin, a bot-to-bot wake and a workspace with
//     no Full access are refused, each with one `ability_refused` audit row;
//   - a dry run validates, reports the diff (tools and folders added / removed,
//     name, version, description) and changes nothing;
//   - a real load creates the bot, or replaces it in place when the slug exists;
//   - an invalid file is refused with the paste validator's own message, a file
//     with a secret-looking value by the parser's own secret check;
//   - it cannot load `operation-kit-dev` itself, takes one path per call, and
//     refuses to create a bot whose slug already has workspace access saved;
//   - after a create the new bot has no workspace and no use of workspace
//     secrets; after an update, secret access, High Agency, grants, connector
//     rules, Full access and workspace access are byte-for-byte what they were;
//   - every dry run and load is an audit row naming who, the path, the slug and
//     the before/after version.
// No secret value exists in this file: the "secret-looking" text is assembled
// from harmless pieces at run time.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-only-bot-file-load'
const TMP_DB = path.join(os.tmpdir(), `cc-bot-file-load-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-file-load-kb-'))
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-file-load-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { runChatTool, toolSpecsForContext, ToolUseError } = await import('./tools.js')
const { buildTurn } = await import('./engine.js')
const { grantBotWorkspace, botMayUseWorkspace, getBotWorkspaceAccess } = await import('./bot-workspaces.js')
const { setFullAccess, listFullAccessAudit } = await import('./bot-full-access.js')
const { botHasSecretsAccessInWorkspace, botSecretGrants, setBotSecretsSwitch } = await import('./bot-secret-access.js')
const { loadChatAgents } = await import('./agent-defs.js')
const { installAgentFromText } = await import('../agent-templates.js')
const { createWorkspace } = await import('../workspaces.js')
const { invalidateAgentsCache } = await import('../agent-registry.js')
const { BOT_LOAD_FILE_TOOL: TOOL, BOT_FILE_LOAD_BOT_SLUG: DEV, botFileDiff } = await import('./bot-file-load-tool.js')
type Agent = import('./agent-defs.js').ChatAgent
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const MEMBER = 2
const GROWTH = 'growth'
const OTHER = 'ops'
const NOW = new Date('2026-12-15T17:00:00Z')
const ACTOR = { id: ADMIN, username: 'jordan' }

function bot(slug = DEV): Agent {
  return {
    slug, name: slug === DEV ? 'Operation Kit Dev' : 'Other Bot', description: 'Builds things', avatar: '', colour: 'blue', system_prompt: 'You help.',
    knowledge_folders: [], tools: ['search'], model: null, provider: null, schedules: [], version: null, author: null,
    how_to_use: '', example_prompts: [], source: 'file', file: '/dev/null',
  }
}
function ctx(over: Record<string, unknown> = {}): Loose {
  return { userId: ADMIN, username: 'jordan', workspace: GROWTH, agent: bot(), kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, now: () => NOW, ...over }
}

function botFile(o: { slug?: string; name?: string; version?: string; tools?: string[]; folders?: string[]; body?: string; extra?: string } = {}): string {
  return [
    '---',
    `name: ${o.name ?? 'Sales Follow-up'}`,
    `slug: ${o.slug ?? 'sales-follow-up'}`,
    'description: Drafts follow-up emails for open deals.',
    'colour: green',
    `version: ${o.version ?? '1.0.0'}`,
    'author: Test Co',
    'knowledge_folders:',
    ...(o.folders ?? ['organizations']).map(f => `  - ${f}`),
    'tools:',
    ...(o.tools ?? ['search', 'read_file']).map(t => `  - ${t}`),
    ...(o.extra ? [o.extra] : []),
    '---',
    o.body ?? 'You help the team follow up with open deals.',
    '',
  ].join('\n')
}

/** Save a bot file in a workspace's knowledge folder; returns its knowledge-base path. */
function save(text: string, name = 'sales-follow-up', workspace = GROWTH): string {
  const rel = `workspaces/${workspace}/bots/${name}/agent-file.md`
  const abs = path.join(TMP_KB, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return rel
}

const live = (slug: string) => loadChatAgents({}).agents.find(a => a.slug === slug) ?? null
const audit = (slug = DEV) => listFullAccessAudit(slug, { limit: 200 }).filter(r => r.ability === TOOL)
/** Every row of a table. A table an install creates on first use (connector rules) reads 'absent' until then. */
const dump = (table: string): string => {
  try { return JSON.stringify(getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()) } catch { return 'absent' }
}
/** Every table that says what a bot may reach. None of them may change on a load. */
const ACCESS_TABLES = [
  'agent_chat_bot_secret_grants', 'agent_chat_bot_secret_all', 'agent_chat_bot_secret_switch', 'agent_chat_secret_hosts',
  'secrets', 'secret_env_allowlist',
  'agent_chat_high_agency', 'delegation_grants', 'connector_access',
  'agent_chat_bot_access', 'agent_chat_bot_workspaces', 'agent_chat_bot_full_access',
]
const accessState = () => Object.fromEntries(ACCESS_TABLES.map(t => [t, dump(t)]))

async function refused(c: Loose, args: Record<string, unknown>, pattern: RegExp): Promise<void> {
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
  fs.mkdirSync(path.join(TMP_KB, 'workspaces', GROWTH), { recursive: true })
  fs.mkdirSync(path.join(TMP_KB, 'workspaces', OTHER), { recursive: true })
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_KB, { recursive: true, force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of [...ACCESS_TABLES.filter(t => t !== 'secrets'), 'agent_chat_bot_full_access_audit', 'activity_log', 'agent_files', 'routines']) { try { db.prepare(`DELETE FROM ${t}`).run() } catch { /* created on first use */ } }
  db.prepare("DELETE FROM agents WHERE slug NOT IN ('general')").run()
  invalidateAgentsCache()
  for (const e of fs.readdirSync(TMP_AGENTS)) fs.rmSync(path.join(TMP_AGENTS, e), { recursive: true, force: true })
  fs.rmSync(path.join(TMP_KB, 'workspaces', GROWTH, 'bots'), { recursive: true, force: true })
  fs.rmSync(path.join(TMP_KB, 'workspaces', OTHER, 'bots'), { recursive: true, force: true })
  grantBotWorkspace(DEV, GROWTH, 'jordan')
  setFullAccess(DEV, GROWTH, { enabled: true }, ACTOR, NOW)
})

describe('bot_load_file — who may call it', () => {
  it('is offered only to operation-kit-dev while its Full access counts, with its prompt line', () => {
    expect(toolSpecsForContext(ctx()).map((s: Loose) => s.function.name)).toContain(TOOL)
    expect(buildTurn(ctx()).system).toMatch(/bot_load_file loads a REVIEWED bot file/)
    expect(buildTurn(ctx()).system).toMatch(/never changes secret access/)

    // Another bot with Full access in the same workspace: never offered.
    grantBotWorkspace('other-bot', GROWTH, 'jordan')
    setFullAccess('other-bot', GROWTH, { enabled: true }, ACTOR, NOW)
    const other = ctx({ agent: bot('other-bot') })
    expect(toolSpecsForContext(other).map((s: Loose) => s.function.name)).not.toContain(TOOL)
    expect(buildTurn(other).system).not.toMatch(/bot_load_file/)

    // A member, a bot-to-bot wake, and Full access switched off: not offered.
    expect(toolSpecsForContext(ctx({ userId: MEMBER, username: 'alice' })).map((s: Loose) => s.function.name)).not.toContain(TOOL)
    expect(toolSpecsForContext(ctx({ botWake: { conversationId: 1, depth: 1 } })).map((s: Loose) => s.function.name)).not.toContain(TOOL)
    setFullAccess(DEV, GROWTH, { enabled: false }, ACTOR, NOW)
    expect(toolSpecsForContext(ctx()).map((s: Loose) => s.function.name)).not.toContain(TOOL)
    expect(buildTurn(ctx()).system).not.toMatch(/bot_load_file/)
  })

  it('refuses another bot, even one with Full access, and logs the refusal', async () => {
    const rel = save(botFile())
    grantBotWorkspace('other-bot', GROWTH, 'jordan')
    setFullAccess('other-bot', GROWTH, { enabled: true }, ACTOR, NOW)
    await refused(ctx({ agent: bot('other-bot') }), { path: rel, dry_run: false }, /Only the Operation Kit Dev bot can load a bot file/)
    expect(live('sales-follow-up')).toBeNull()
    const rows = audit('other-bot')
    expect(rows).toHaveLength(1)
    expect(rows[0].event).toBe('ability_refused')
    expect(rows[0].detail).toContain(rel)
  })

  it('refuses a non-admin, a bot-to-bot wake, and a workspace with no Full access; each is logged and nothing is loaded', async () => {
    const rel = save(botFile())
    await refused(ctx({ userId: MEMBER, username: 'alice' }), { path: rel, dry_run: false }, /applies only when it is working for an admin/)
    await refused(ctx({ botWake: { conversationId: 1, depth: 1 } }), { path: rel, dry_run: false }, /never loaded because another bot asked/)
    // A file in a workspace where Dev has no Full access.
    grantBotWorkspace(DEV, OTHER, 'jordan')
    const relOther = save(botFile(), 'sales-follow-up', OTHER)
    await refused(ctx(), { path: relOther, dry_run: false }, /outside this agent's knowledge folders|not inside the knowledge folder/)
    await refused(ctx(), { path: rel, workspace: OTHER, dry_run: false }, /has no Full access in "ops"/)
    setFullAccess(DEV, GROWTH, { enabled: false }, ACTOR, NOW)
    await refused(ctx(), { path: rel, dry_run: false }, /has no Full access/)
    expect(live('sales-follow-up')).toBeNull()
    expect(audit().map(r => r.event)).toEqual(Array(5).fill('ability_refused'))
  })
})

describe('bot_load_file — dry run', () => {
  it('validates, reports what would be created, changes nothing, and is audited', async () => {
    const rel = save(botFile())
    const before = accessState()
    const out = await runChatTool(ctx(), TOOL, { path: rel }) // dry_run defaults to true
    const r = out.result as Loose
    expect(r).toMatchObject({ ok: true, dry_run: true, changed_nothing: true, valid: true, would: 'create', slug: 'sales-follow-up', name: 'Sales Follow-up', version: '1.0.0', before_version: null, workspace: GROWTH })
    expect(r.diff.exists).toBe(false)
    expect(r.diff.tools.added).toEqual(['search', 'read_file'])
    expect(live('sales-follow-up')).toBeNull()
    expect(fs.readdirSync(TMP_AGENTS)).toEqual([])
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agents WHERE slug = 'sales-follow-up'").get()).toEqual({ n: 0 })
    expect(accessState()).toEqual(before)
    const rows = audit()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ event: 'ability_used', workspace: GROWTH, actor: `bot:${DEV}` })
    expect(rows[0].detail).toMatch(/dry run for jordan: workspaces\/growth\/bots\/sales-follow-up\/agent-file\.md → slug sales-follow-up \(would be created\), version \(none\) → 1\.0\.0/)
  })

  it('reports the diff against the live bot: tools and folders added and removed, name, version, description', async () => {
    installAgentFromText(botFile(), undefined, { origin: 'import' })
    const rel = save(botFile({ name: 'Sales Desk', version: '1.1.0', tools: ['search', 'email', 'flag_knowledge'], folders: ['projects'], body: 'New instructions.' }))
    const fileBefore = fs.readFileSync(path.join(TMP_AGENTS, 'sales-follow-up', 'agent.yaml'), 'utf8')
    const r = (await runChatTool(ctx(), TOOL, { path: rel, dry_run: true })).result as Loose
    expect(r.would).toBe('update_in_place')
    expect(r.before_version).toBe('1.0.0')
    expect(r.diff).toMatchObject({
      exists: true,
      name: { before: 'Sales Follow-up', after: 'Sales Desk', changed: true },
      version: { before: '1.0.0', after: '1.1.0', changed: true },
      description: { changed: false },
      instructions_changed: true,
      tools: { added: ['email', 'flag_knowledge'], removed: ['read_file'], gives_all_tools: false },
      knowledge_folders: { added: ['projects'], removed: ['organizations'] },
    })
    expect(r.note).toMatch(/ADDS tools \(email, flag_knowledge\)/)
    expect(fs.readFileSync(path.join(TMP_AGENTS, 'sales-follow-up', 'agent.yaml'), 'utf8')).toBe(fileBefore)
    expect(live('sales-follow-up')?.version).toBe('1.0.0')
  })

  it('flags a file that gives All tools', () => {
    const parsedLike = { name: 'X', slug: 'x1', description: '', avatar: null, colour: null, system_prompt: 'p', knowledge_folders: [], tools: ['all'], model: null, provider: null, schedules: [], version: '1.0.0', author: 'a' }
    expect(botFileDiff(null, parsedLike as Loose).tools.gives_all_tools).toBe(true)
  })
})

describe('bot_load_file — load', () => {
  it('creates the bot; the new bot has no workspace and no use of workspace secrets', async () => {
    const rel = save(botFile())
    const before = accessState()
    const out = await runChatTool(ctx(), TOOL, { path: rel, dry_run: false })
    expect(out.result).toMatchObject({ ok: true, dry_run: false, action: 'created', name: 'Sales Follow-up', slug: 'sales-follow-up', version: '1.0.0', before_version: null })
    const made = live('sales-follow-up')
    expect(made).toMatchObject({ name: 'Sales Follow-up', version: '1.0.0', tools: ['search', 'read_file'], knowledge_folders: ['organizations'] })
    expect(made?.system_prompt).toContain('follow up with open deals')
    // Safest default: no workspace at all, so no workspace secret is reachable.
    expect(getBotWorkspaceAccess('sales-follow-up')).toMatchObject({ mode: 'restricted', workspaces: [] })
    expect(botMayUseWorkspace('sales-follow-up', GROWTH)).toBe(false)
    expect(botHasSecretsAccessInWorkspace(made!, GROWTH)).toBe(false)
    expect(botSecretGrants('sales-follow-up', GROWTH)).toEqual({})
    expect(accessState()).toEqual(before)
    const rows = audit()
    expect(rows).toHaveLength(1)
    expect(rows[0].event).toBe('ability_used')
    expect(rows[0].detail).toMatch(/loaded for jordan: workspaces\/growth\/bots\/sales-follow-up\/agent-file\.md → slug sales-follow-up created, version \(none\) → 1\.0\.0/)
    const line = getDb().prepare("SELECT title, metadata FROM activity_log WHERE metadata LIKE '%bot_file_loaded%'").get() as Loose
    expect(JSON.parse(line.metadata)).toMatchObject({ kind: 'bot_file_loaded', loaded_slug: 'sales-follow-up', action: 'created', before_version: null, after_version: '1.0.0', acting_for_user_id: ADMIN })
  })

  it('updates an existing bot in place; secret access, High Agency, grants, connectors and workspace access are unchanged', async () => {
    installAgentFromText(botFile(), undefined, { origin: 'import' })
    const db = getDb()
    // The live bot has settings of every kind.
    grantBotWorkspace('sales-follow-up', GROWTH, 'jordan')
    setBotSecretsSwitch({ slug: 'sales-follow-up', name: 'Sales Follow-up' }, GROWTH, false, ACTOR)
    db.prepare("INSERT INTO agent_chat_bot_secret_all (slug, workspace, mode) VALUES ('sales-follow-up', ?, 'read')").run(GROWTH)
    db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, run_as_user_id, updated_by) VALUES ('sales-follow-up', 1, 3, ?, ?, 'jordan')").run(GROWTH, ADMIN)
    db.prepare("INSERT INTO delegation_grants (granting_user_id, bot_name, agent_slug, workspace, allow_merge, expires_at, created_by) VALUES (?, 'Sales Follow-up', 'sales-follow-up', ?, 1, '2027-01-01 00:00:00', 'jordan')").run(ADMIN, GROWTH)
    setFullAccess('sales-follow-up', GROWTH, { enabled: true }, ACTOR, NOW)
    db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'sales-follow-up', 'user', 'hello from before')").run(ADMIN)
    const before = accessState()
    const chatBefore = dump('agent_chat_messages')

    const rel = save(botFile({ name: 'Sales Desk', version: '1.1.0', tools: ['search', 'email'], body: 'New instructions.' }))
    const out = await runChatTool(ctx(), TOOL, { path: rel, dry_run: false })
    expect(out.result).toMatchObject({ ok: true, action: 'updated', name: 'Sales Desk', slug: 'sales-follow-up', version: '1.1.0', before_version: '1.0.0' })
    expect((out.result as Loose).diff.tools).toMatchObject({ added: ['email'], removed: ['read_file'] })

    expect(live('sales-follow-up')).toMatchObject({ name: 'Sales Desk', version: '1.1.0', tools: ['search', 'email'], system_prompt: 'New instructions.' })
    expect(accessState()).toEqual(before)
    expect(dump('agent_chat_messages')).toBe(chatBefore)
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agents WHERE slug = 'sales-follow-up'").get()).toEqual({ n: 1 })
    expect(audit().at(0)?.detail).toMatch(/slug sales-follow-up updated, version 1\.0\.0 → 1\.1\.0/)
  })

  it('matches the paste path for a tool outside the built-in list: accepted with the paste warning', async () => {
    const rel = save(botFile({ tools: ['search', 'acme_crm'] }))
    const r = (await runChatTool(ctx(), TOOL, { path: rel, dry_run: false })).result as Loose
    expect(r.action).toBe('created')
    expect(r.warnings.map((w: Loose) => w.message).join(' ')).toMatch(/"acme_crm" is not a built-in tool; it only works if a connector with that name is installed/)
    expect(live('sales-follow-up')?.tools).toEqual(['search', 'acme_crm'])
  })
})

describe('bot_load_file — refusals on the file', () => {
  it('refuses an invalid file with the paste validator\'s own messages', async () => {
    const rel = save(botFile({ slug: 'Bad Slug', version: 'one', folders: ['../secrets'], tools: ['Not A Tool'] }))
    await refused(ctx(), { path: rel, dry_run: false },
      /nothing was changed:[\s\S]*slug: must be 2–41 characters[\s\S]*knowledge_folders\[0\]: "\.\.\/secrets" is not a valid folder name[\s\S]*tools\[0\]: "Not A Tool" is not a valid tool name[\s\S]*version: "one" must look like 1\.0\.0/)
    await refused(ctx(), { path: rel, dry_run: true }, /nothing was changed/)
    expect(fs.readdirSync(TMP_AGENTS)).toEqual([])
    expect(audit().map(r => r.event)).toEqual(['ability_refused', 'ability_refused'])
  })

  it('refuses a file with a secret-looking value (the parser\'s own check)', async () => {
    // Assembled at run time so no secret-shaped literal sits in the repo.
    const fake = ['sk', 'ant', 'api03', 'A'.repeat(95)].join('-')
    const rel = save(botFile({ body: `You help. Use the key ${fake} when calling the API.` }))
    await refused(ctx(), { path: rel, dry_run: false }, /appears to contain a secret value/)
    await refused(ctx(), { path: rel }, /appears to contain a secret value/)
    expect(live('sales-follow-up')).toBeNull()
    for (const row of audit()) expect(row.detail ?? '').not.toContain(fake)
  })

  it('refuses to load operation-kit-dev itself, a wildcard or list, a path outside the knowledge base, and a missing file', async () => {
    const self = save(botFile({ slug: DEV, name: 'Operation Kit Dev' }), 'dev')
    await refused(ctx(), { path: self, dry_run: false }, /cannot load a file for operation-kit-dev itself/)
    await refused(ctx(), { path: self }, /cannot load a file for operation-kit-dev itself/)
    save(botFile())
    await refused(ctx(), { path: 'workspaces/growth/bots/*/agent-file.md', dry_run: false }, /exactly one file path per call/)
    await refused(ctx(), { path: 'workspaces/growth/bots/a/agent-file.md,workspaces/growth/bots/b/agent-file.md', dry_run: false }, /exactly one file path per call/)
    await refused(ctx(), { path: '../../etc/passwd', dry_run: false }, /outside this agent's knowledge folders/)
    await refused(ctx(), { path: 'workspaces/growth/bots/nope/agent-file.md', dry_run: false }, /does not exist/)
    await refused(ctx(), { path: 'workspaces/growth/bots/sales-follow-up/agent-file.txt', dry_run: false }, /\.md file with front matter, or a \.yaml file/)
    expect(fs.readdirSync(TMP_AGENTS)).toEqual([])
    expect(audit().every(r => r.event === 'ability_refused')).toBe(true)
  })

  it('refuses to CREATE a bot whose slug already has workspace access saved (it would start with that workspace\'s secrets)', async () => {
    grantBotWorkspace('sales-follow-up', GROWTH, 'jordan')
    const rel = save(botFile())
    await refused(ctx(), { path: rel, dry_run: false }, /already has workspace access saved \(growth\)[\s\S]*Nothing was changed/)
    expect(live('sales-follow-up')).toBeNull()
  })

  it('refuses a slug that belongs to a worker agent, not a chat bot', async () => {
    const rel = save(botFile({ slug: 'general', name: 'General' }), 'general')
    const before = dump('agents')
    await refused(ctx(), { path: rel, dry_run: false }, /already the slug of a worker agent/)
    expect(dump('agents')).toBe(before)
  })
})
