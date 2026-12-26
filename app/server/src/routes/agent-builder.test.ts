/**
 * Agent builder (L-27 B4, obj 902853), over real HTTP against a temp DB, a temp
 * agents folder and a temp knowledge base.
 *
 *   - create from the form writes a valid agent file and lists the agent;
 *   - validation problems come back in plain words, per field;
 *   - a secret-looking value is refused and nothing is written;
 *   - edit keeps every field the form does not show, and front matter fields
 *     this release does not know word for word;
 *   - a built-in agent opens in the form and saves as this install's own copy;
 *   - a member, an agent key and an admin's Bearer token can neither read the
 *     edit form nor create or save;
 *   - the reach summary is live: each section with and without access, and it
 *     never returns a secret value (names only for an admin, counts for a member).
 */
import { setBotSecretsSwitch } from '../services/agent-chat/bot-secret-access.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-builder-routes-x'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-builder-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.PORT = '59961' // a dead port: nothing here may reach a live install
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
delete process.env.CC_SECRETS_BROKER_POLICY
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client.apps.googleusercontent.com'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret-value'
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-builder-agents-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.AGENT_CHAT_PROVIDER = 'demo'
delete process.env.AGENT_CHAT_BUILTINS // built-ins on: the Dev agent must open in the form
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-builder-kb-'))
process.env.SECOND_BRAIN_ROOT = TMP_KB

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-builder.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { parseAgentFile } = await import('../services/agent-file.js')
const { findAgent } = await import('../services/agent-chat/engine.js')
const { setBotWorkspaces, seedExistingBotsOnce } = await import('../services/agent-chat/bot-workspaces.js')
const { setBotConfig, getBotConfig } = await import('../services/agent-chat/bot-config.js')
const { setSecret } = await import('../services/secrets-store.js')
const { setFullAccess } = await import('../services/agent-chat/bot-full-access.js')
const google = await import('../services/user-google-connections.js')
const github = await import('../services/user-github-tokens.js')
const { setAccess } = await import('../connectors/access.js')
const { otherFieldBlocks, plainProblem } = await import('../services/agent-builder.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const MEMBER = 2
const SECRET_VALUE = 'value_acme_0123456789_never_shown'

let server: http.Server
let baseUrl: string
let agentKey = ''

function tokenFor(id: number, role: string) {
  return jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
}
async function call(method: string, p: string, opts: { as?: number; role?: string; body?: unknown; key?: string; bearer?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.key) headers.Authorization = `Bearer ${opts.key}`
  else if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  else if (opts.as) headers.Cookie = `token=${tokenFor(opts.as, opts.role ?? 'member')}`
  const res = await fetch(`${baseUrl}/api/agent-builder${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json, text }
}
const admin = (method: string, p: string, body?: unknown) => call(method, p, { as: ADMIN, role: 'admin', body })
const member = (method: string, p: string, body?: unknown) => call(method, p, { as: MEMBER, role: 'member', body })

const fileOf = (slug: string) => path.join(TMP_AGENTS, slug, 'agent.yaml')
const readAgentFile = (slug: string) => fs.readFileSync(fileOf(slug), 'utf8')
const section = (r: Loose, key: string) => r.json.sections.find((s: Loose) => s.key === key)
const reach = async (slug: string, ws?: string, as: typeof admin = admin) => as('GET', `/agents/${slug}/reach${ws ? `?workspace=${ws}` : ''}`)

const FORM = {
  name: 'Sales Follow-up',
  slug: 'sales-follow-up',
  description: 'Drafts follow-up emails for open deals.',
  avatar: 'SF',
  colour: 'green',
  instructions: 'You help the team follow up with open deals.\n\nNever send anything yourself: "drafts" only.',
  knowledge_folders: ['workspaces/ops', 'clients'],
}

const HAND_WRITTEN = `---
name: Legacy Helper
description: An older agent written by hand.
avatar: LH
colour: pink
version: 2.3.1
author: Dana Ops
model: claude-opus-5
provider: anthropic
tools:
  - search
  - read_file
  - mcp
knowledge_folders:
  - workspaces/ops
schedules:
  - name: Monday digest
    cron: "0 9 * * 1"
    prompt: Write the weekly digest.
example_prompts:
  - What changed this week?
how_to_use: |
  Ask for the digest.
# a field a newer release understands
escalation_contact: "ops@example.test"
review_policy:
  - never auto approve
  - ask twice
---
You are the legacy helper. Answer briefly.
`

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'user1', 'x', 'admin')`).run()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (2, 'user2', 'x', 'member')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ops', 'Ops'), ('sales', 'Sales')`).run()
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (1, 'ops', 'admin'), (1, 'sales', 'admin'), (2, 'ops', 'member')`).run()
  fs.mkdirSync(path.join(TMP_KB, 'workspaces', 'ops'), { recursive: true })
  fs.mkdirSync(path.join(TMP_KB, 'workspaces', 'sales'), { recursive: true })
  fs.mkdirSync(path.join(TMP_KB, 'clients'), { recursive: true })
  fs.mkdirSync(path.join(TMP_AGENTS, 'legacy-helper'), { recursive: true })
  fs.writeFileSync(path.join(TMP_AGENTS, 'legacy-helper', 'agent.md'), HAND_WRITTEN)
  const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'outside-bot' })
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token

  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use(cookieParser())
  app.use('/api/agent-builder', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(p, { force: true })
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe('create an agent from the form', () => {
  it('writes a valid agent file, lists the agent, and the edit form reads the same fields back', async () => {
    const r = await admin('POST', '/agents', FORM)
    expect(r.status).toBe(201)
    expect(r.json).toMatchObject({ slug: 'sales-follow-up', action: 'created' })

    // The file is the same format the paste path accepts.
    const parsed = parseAgentFile(readAgentFile('sales-follow-up'), { filename: fileOf('sales-follow-up') })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.agent).toMatchObject({
      name: 'Sales Follow-up', slug: 'sales-follow-up', avatar: 'SF', colour: 'green',
      description: FORM.description, system_prompt: FORM.instructions, knowledge_folders: FORM.knowledge_folders,
      version: '1.0.0', author: 'user1', schedules: [],
    })
    // A new agent starts with read-only tools: nothing that sends, spends or uses a secret.
    expect(parsed.agent.tools).toEqual(['search', 'list_folders', 'read_file', 'list_objectives', 'get_objective', 'board_briefing'])

    expect(findAgent('sales-follow-up')?.name).toBe('Sales Follow-up')
    expect(getDb().prepare('SELECT label FROM agents WHERE slug = ?').get('sales-follow-up')).toEqual({ label: 'Sales Follow-up' })
    // It was given no workspace: a new agent is fail closed until an admin grants one.
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_chat_bot_workspaces WHERE slug = ?').get('sales-follow-up')).toEqual({ n: 0 })

    const edit = await admin('GET', '/agents/sales-follow-up')
    expect(edit.status).toBe(200)
    expect(edit.json.source).toBe('file')
    expect(edit.json.form).toEqual(FORM)
    expect(edit.json.kept.other_fields).toEqual([])
  })

  it('says what is wrong in plain words, per field, and writes nothing', async () => {
    const r = await admin('POST', '/agents', { ...FORM, slug: 'Bad Slug!', name: '', instructions: '', knowledge_folders: ['../etc'] })
    expect(r.status).toBe(400)
    const by = Object.fromEntries((r.json.problems as Loose[]).map(p => [p.field, p.message]))
    expect(by.name).toMatch(/^Name is required/)
    expect(by.slug).toMatch(/^Agent ID must be/)
    expect(by.instructions).toMatch(/^Instructions is required/)
    expect(by.knowledge_folders).toMatch(/^Memory folders: "\.\.\/etc" is not a valid folder name/)
    // No file-format words and no dash used as punctuation.
    for (const m of Object.values(by)) expect(m).not.toMatch(/system_prompt|YAML|front matter| — /)
    expect(fs.existsSync(path.join(TMP_AGENTS, 'bad slug!'))).toBe(false)
  })

  it('refuses an ID that is taken (an install agent, or a built-in one)', async () => {
    const again = await admin('POST', '/agents', FORM)
    expect(again.status).toBe(409)
    expect(again.json.code).toBe('exists')
    const builtin = await admin('POST', '/agents', { ...FORM, slug: 'operation-kit-dev' })
    expect(builtin.status).toBe(409)
    expect(fs.existsSync(path.join(TMP_AGENTS, 'operation-kit-dev'))).toBe(false)
  })

  it('refuses a secret value in the instructions and writes no file', async () => {
    // The key-shaped value is built at run time (as in agent-file.test.ts), so no key-shaped literal sits in the repo.
    const r = await admin('POST', '/agents', { ...FORM, slug: 'leaky', instructions: `Use the key sk-ant-api03-${'a'.repeat(40)} to call the API.` })
    expect(r.status).toBe(400)
    expect(r.json.problems[0].message).toMatch(/appears to contain a secret value/)
    expect(r.json.problems[0].message).toMatch(/Settings, Secrets/)
    expect(fs.existsSync(path.join(TMP_AGENTS, 'leaky'))).toBe(false)
    expect(r.text).not.toContain('sk-ant-api03')
  })
})

describe('edit an agent from the form', () => {
  it('opens a hand-written agent file and lists what it will keep', async () => {
    const edit = await admin('GET', '/agents/legacy-helper')
    expect(edit.status).toBe(200)
    expect(edit.json.form).toEqual({
      name: 'Legacy Helper', slug: 'legacy-helper', description: 'An older agent written by hand.', avatar: 'LH', colour: 'pink',
      instructions: 'You are the legacy helper. Answer briefly.', knowledge_folders: ['workspaces/ops'],
    })
    expect(edit.json.kept).toEqual({
      tools: ['search', 'read_file', 'mcp'], model: 'claude-opus-5', provider: 'anthropic', schedules: 1,
      version: '2.3.1', author: 'Dana Ops', how_to_use: true, example_prompts: 1,
      other_fields: ['escalation_contact', 'review_policy'],
    })
  })

  it('saves the form fields and keeps every other field, unknown ones word for word', async () => {
    // An admin renamed it in the sidebar earlier; the form's name must win after a save.
    setBotConfig('legacy-helper', { name: 'Old Nickname' }, 'user1')
    const r = await admin('PUT', '/agents/legacy-helper', {
      name: 'Ops Helper', slug: 'legacy-helper', description: 'Keeps ops moving.', avatar: 'OH', colour: 'blue',
      instructions: 'You are the ops helper.\nKeep answers to three lines.', knowledge_folders: ['workspaces/ops', 'clients'],
    })
    expect(r.json?.error ?? '').toBe('')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ slug: 'legacy-helper', action: 'updated' })

    // One file per agent: the .md became agent.yaml.
    expect(fs.existsSync(path.join(TMP_AGENTS, 'legacy-helper', 'agent.md'))).toBe(false)
    const text = readAgentFile('legacy-helper')
    expect(text).toContain('# a field a newer release understands\nescalation_contact: "ops@example.test"\nreview_policy:\n  - never auto approve\n  - ask twice')
    const parsed = parseAgentFile(text, { filename: fileOf('legacy-helper') })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.agent).toMatchObject({
      name: 'Ops Helper', description: 'Keeps ops moving.', avatar: 'OH', colour: 'blue',
      system_prompt: 'You are the ops helper.\nKeep answers to three lines.', knowledge_folders: ['workspaces/ops', 'clients'],
      // untouched by the form
      tools: ['search', 'read_file', 'mcp'], model: 'claude-opus-5', provider: 'anthropic', version: '2.3.1', author: 'Dana Ops',
      schedules: [{ name: 'Monday digest', cron: '0 9 * * 1', prompt: 'Write the weekly digest.' }],
      example_prompts: ['What changed this week?'], how_to_use: 'Ask for the digest.',
    })
    expect(parsed.warnings.map(w => w.field)).toEqual(expect.arrayContaining(['escalation_contact', 'review_policy']))
    expect(findAgent('legacy-helper')?.name).toBe('Ops Helper')
    expect(getBotConfig('legacy-helper')?.name ?? null).toBeNull()

    // A second save with no change is a no-op for the kept fields.
    const edit = await admin('GET', '/agents/legacy-helper')
    expect(edit.json.kept.other_fields).toEqual(['escalation_contact', 'review_policy'])
    const again = await admin('PUT', '/agents/legacy-helper', edit.json.form)
    expect(again.status).toBe(200)
    expect(readAgentFile('legacy-helper')).toBe(text)
  })

  it('the ID cannot change, and an unknown agent is a 404', async () => {
    const moved = await admin('PUT', '/agents/legacy-helper', { ...FORM, slug: 'other-id' })
    expect(moved.status).toBe(400)
    expect(moved.json.problems[0]).toMatchObject({ field: 'slug' })
    expect((await admin('GET', '/agents/nobody-here')).status).toBe(404)
    expect((await admin('PUT', '/agents/nobody-here', FORM)).status).toBe(404)
  })

  it('a built-in agent opens in the form and saves as this install\'s own copy, nothing lost', async () => {
    const before = findAgent('operation-kit-dev')!
    expect(before.source).toBe('builtin')
    const edit = await admin('GET', '/agents/operation-kit-dev')
    expect(edit.status).toBe(200)
    expect(edit.json.source).toBe('builtin')
    expect(edit.json.form.instructions).toBe(before.system_prompt)
    expect(edit.json.form.instructions).not.toContain('{brand}')

    const r = await admin('PUT', '/agents/operation-kit-dev', { ...edit.json.form, description: 'Our own setup helper.' })
    expect(r.status).toBe(200)
    const after = findAgent('operation-kit-dev')!
    expect(after.source).toBe('file')
    expect(after.description).toBe('Our own setup helper.')
    for (const k of ['name', 'system_prompt', 'tools', 'knowledge_folders', 'avatar', 'colour', 'version', 'author', 'how_to_use', 'example_prompts', 'model', 'provider'] as const) {
      expect(after[k], k).toEqual(before[k])
    }
    // Deleting the copy brings the built-in back (the existing reset path).
    fs.rmSync(path.join(TMP_AGENTS, 'operation-kit-dev'), { recursive: true, force: true })
    expect(findAgent('operation-kit-dev')?.source).toBe('builtin')
  })

  it('otherFieldBlocks keeps only fields the canonical file does not write', () => {
    const o = otherFieldBlocks('name: A\n# note\nextra: 1\ntools:\n  - search\nzeta:\n  - a\n\nsystem_prompt: |\n  hi\n')
    expect(o.keys).toEqual(['extra', 'zeta'])
    expect(o.text).toBe('# note\nextra: 1\nzeta:\n  - a')
  })

  it('plainProblem turns a file checker message into a form sentence', () => {
    expect(plainProblem({ field: 'system_prompt', message: 'is required — these are the agent\'s instructions' }))
      .toEqual({ field: 'instructions', message: 'Instructions is required. These are the agent\'s instructions.' })
    expect(plainProblem({ field: 'knowledge_folders[1]', message: '"/abs" must be a folder inside the knowledge base' }).field).toBe('knowledge_folders')
  })
})

describe('who may create and edit', () => {
  const writes: Array<[string, string, unknown?]> = [
    ['GET', '/options'],
    ['GET', '/agents/legacy-helper'],
    ['POST', '/agents', { ...FORM, slug: 'sneaky' }],
    ['PUT', '/agents/legacy-helper', { ...FORM, slug: 'legacy-helper', name: 'Hijacked' }],
  ]

  it('a member, an agent key and an admin Bearer token are refused and change nothing', async () => {
    const before = readAgentFile('legacy-helper')
    for (const [method, p, body] of writes) {
      expect((await member(method, p, body)).status, `member ${method} ${p}`).toBe(403)
      expect((await call(method, p, { key: agentKey, body })).status, `key ${method} ${p}`).toBe(403)
      expect((await call(method, p, { bearer: tokenFor(ADMIN, 'admin'), body })).status, `bearer ${method} ${p}`).toBe(403)
      expect((await call(method, p, { body })).status, `anonymous ${method} ${p}`).toBe(401)
    }
    expect(readAgentFile('legacy-helper')).toBe(before)
    expect(fs.existsSync(path.join(TMP_AGENTS, 'sneaky'))).toBe(false)
  })

  it('the reach summary is for a person in the browser: never an agent key or a Bearer token', async () => {
    expect((await call('GET', '/agents/legacy-helper/reach', { key: agentKey })).status).toBe(403)
    expect((await call('GET', '/agents/legacy-helper/reach', { bearer: tokenFor(ADMIN, 'admin') })).status).toBe(403)
    expect((await reach('nobody-here')).status).toBe(404)
  })

  it('an admin gets the workspaces and memory folders the form offers', async () => {
    const r = await admin('GET', '/options')
    expect(r.status).toBe(200)
    expect(r.json.workspaces.map((w: Loose) => w.slug)).toEqual(expect.arrayContaining(['ops', 'sales']))
    expect(r.json.folders).toEqual(['workspaces/ops', 'workspaces/sales', 'clients'])
    expect(r.json.default_tools).toContain('search')
  })
})

describe('What it can reach: live, with and without each kind of access', () => {
  it('a new agent with nothing granted reaches nothing', async () => {
    const r = await reach('sales-follow-up')
    expect(r.status).toBe(200)
    expect(r.json.workspace).toBeNull()
    expect(section(r, 'workspaces')).toMatchObject({ status: 'not_set', fix: { tab: 'workspaces' } })
    expect(section(r, 'workspaces').items.map((i: Loose) => i.status)).toEqual(['not_set', 'not_set'])
    expect(section(r, 'accounts')).toMatchObject({ status: 'not_set' })
    expect(section(r, 'accounts').items.map((i: Loose) => [i.label, i.status])).toEqual([['Google', 'not_set'], ['GitHub', 'not_set']])
    expect(section(r, 'mcp').status).toBe('not_set')
    expect(section(r, 'secrets').status).toBe('not_set')
    // Its two folders exist in Memory, but it may work in no workspace yet.
    expect(section(r, 'memory').items.map((i: Loose) => [i.label, i.status])).toEqual([['workspaces/ops', 'ok'], ['clients', 'ok']])
  })

  it('workspaces: granted ones are OK, the rest are not set; a member sees only their own', async () => {
    setBotWorkspaces('sales-follow-up', ['ops'], 'user1')
    setBotWorkspaces('legacy-helper', ['ops', 'sales'], 'user1')
    const r = await reach('sales-follow-up')
    expect(r.json.workspace).toBe('ops')
    expect(r.json.workspace_options).toEqual([{ slug: 'ops', name: 'Ops' }])
    expect(section(r, 'workspaces')).toMatchObject({ status: 'ok', summary: 'Can work in 1 workspace of yours.' })
    expect(section(r, 'workspaces').items).toEqual([
      { label: 'Ops', status: 'ok', detail: 'Can read, write and be woken here.' },
      { label: 'Sales', status: 'not_set', detail: 'Not granted to this agent.' },
    ])
    // A workspace the agent may not use is never checked, whatever is asked for.
    expect((await reach('sales-follow-up', 'sales')).json.workspace).toBe('ops')

    const m = await reach('legacy-helper', 'sales', member)
    expect(m.status).toBe(200)
    expect(m.json.workspace).toBe('ops')
    expect(section(m, 'workspaces').items.map((i: Loose) => i.label)).toEqual(['Ops'])
    expect(m.text).not.toContain('Sales')
  })

  it('an agent that predates workspace lists is reported as working everywhere', async () => {
    fs.mkdirSync(path.join(TMP_AGENTS, 'old-timer'), { recursive: true })
    fs.writeFileSync(path.join(TMP_AGENTS, 'old-timer', 'agent.yaml'), 'name: Old Timer\nsystem_prompt: You help.\n')
    getDb().prepare("DELETE FROM settings WHERE key = 'bot_workspace_access_seeded_at'").run()
    seedExistingBotsOnce(['old-timer'])
    const r = await reach('old-timer')
    expect(section(r, 'workspaces')).toMatchObject({ status: 'ok' })
    expect(section(r, 'workspaces').summary).toMatch(/every workspace/)
    expect(section(r, 'memory')).toMatchObject({ status: 'not_set' })
  })

  it('connected accounts: Google and GitHub follow the person\'s own connection and "Who can use it" rule', async () => {
    google.upsert(ADMIN, {
      googleEmail: 'owner@example.test', googleSub: 'sub-1', refreshToken: 'refresh-token-value-never-shown',
      scopes: 'openid https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.compose',
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID as string,
    })
    // A made-up value built at run time: no key-shaped literal in the source for the publish gate to read.
    const FAKE_GH_TOKEN = ['ghp', 'fixture'.repeat(3)].join('_')
    github.upsert(ADMIN, { rawToken: FAKE_GH_TOKEN, login: 'owner-gh', githubUserId: 7, email: 'o@example.test', scopes: 'repo', tokenType: 'pat_classic' })

    // sales-follow-up has no email tool: Google is connected but not in reach.
    let r = await reach('sales-follow-up')
    const item = (res: Loose, label: string) => section(res, 'accounts').items.find((i: Loose) => i.label === label)
    expect(item(r, 'Google')).toMatchObject({ status: 'not_set' })
    expect(item(r, 'Google').detail).toMatch(/email and calendar tools are off/)
    expect(item(r, 'GitHub')).toMatchObject({ status: 'ok' })
    expect(item(r, 'GitHub').detail).toMatch(/owner-gh/)

    // With the email and calendar tools on: email is in reach, calendar was never granted by Google.
    setBotConfig('sales-follow-up', { tools: ['search', 'email'] }, 'user1')
    r = await reach('sales-follow-up')
    expect(item(r, 'Google')).toMatchObject({ status: 'ok' })
    expect(item(r, 'Google').detail).toMatch(/owner@example\.test: email \(drafts only/)
    setBotConfig('sales-follow-up', { tools: ['search', 'email', 'calendar'] }, 'user1')
    r = await reach('sales-follow-up')
    expect(item(r, 'Google')).toMatchObject({ status: 'missing' })
    expect(item(r, 'Google').detail).toMatch(/has not granted: calendar permission/)
    expect(section(r, 'accounts').status).toBe('missing')

    // The owner's rule names another agent only: connected, but this agent is refused.
    setAccess('google-workspace', ADMIN, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    setAccess('github', ADMIN, { agents: null, workspaces: ['sales'], allow_delegated: false })
    r = await reach('sales-follow-up')
    expect(item(r, 'Google')).toMatchObject({ status: 'missing' })
    expect(item(r, 'GitHub')).toMatchObject({ status: 'missing' })
    expect(item(r, 'GitHub').detail).toMatch(/does not cover this agent here/)

    // Another person's accounts are never reported: the member has none.
    const m = await reach('legacy-helper', undefined, member)
    expect(section(m, 'accounts').items.map((i: Loose) => i.status)).toEqual(['not_set', 'not_set'])
    expect(r.text + m.text).not.toMatch(/refresh-token-value|ghp_fixture/)
  })

  it('MCP tools: no server, a server the agent cannot use, and tools really offered', async () => {
    const db = getDb()
    expect(section(await reach('legacy-helper'), 'mcp')).toMatchObject({ status: 'not_set', summary: 'No MCP server is set up in this workspace.' })
    db.prepare(
      `INSERT INTO workspace_mcp_servers (workspace, slug, name, url, status, tools_json, disabled_tools_json, enabled)
       VALUES ('ops', 'crm', 'CRM', 'https://mcp.example.test', 'connected', ?, '["delete_lead"]', 1)`,
    ).run(JSON.stringify([{ name: 'find_lead' }, { name: 'add_note' }, { name: 'delete_lead' }]))
    db.prepare(
      `INSERT INTO workspace_mcp_servers (workspace, slug, name, url, status, tools_json, disabled_tools_json, enabled)
       VALUES ('ops', 'billing', 'Billing', 'https://mcp2.example.test', 'error', '[]', '[]', 1)`,
    ).run()

    // legacy-helper lists `mcp` in its tools: the two enabled tools of the connected server are offered.
    const on = section(await reach('legacy-helper', 'ops'), 'mcp')
    expect(on).toMatchObject({ status: 'ok', summary: 'Can call 2 tools from 1 MCP server.' })
    expect(on.items).toEqual([
      { label: 'Billing', status: 'missing', detail: 'Not connected.' },
      { label: 'CRM', status: 'ok', detail: '2 tools offered to this agent.' },
    ])
    // sales-follow-up has no Integrations tool: the servers exist, it reaches none.
    const off = section(await reach('sales-follow-up'), 'mcp')
    expect(off).toMatchObject({ status: 'not_set', fix: { tab: 'model' } })
    expect(off.items.find((i: Loose) => i.label === 'CRM')).toMatchObject({ status: 'not_set' })
    // Another workspace has no server.
    expect(section(await reach('legacy-helper', 'sales'), 'mcp').status).toBe('not_set')
  })

  it('workspace secrets: names for an admin, counts for a member, never a value; the secret access switch, not Full access, turns them off', async () => {
    expect(section(await reach('legacy-helper', 'ops'), 'secrets')).toMatchObject({ status: 'not_set', summary: 'This workspace has no secrets yet.' })
    setSecret({ scope: { scopeType: 'workspace', workspace: 'ops' }, key: 'APIFY_API_TOKEN', value: SECRET_VALUE })
    setSecret({ scope: { scopeType: 'workspace', workspace: 'ops' }, key: 'CUSTOM_VENDOR_KEY', value: `${SECRET_VALUE}_2` })

    const a = await reach('legacy-helper', 'ops')
    const s = section(a, 'secrets')
    // APIFY has a known vendor address, so it is usable; the custom key has none yet.
    expect(s).toMatchObject({ status: 'ok', summary: 'Can use 1 of 2 workspace secrets by name. It never sees a value.' })
    expect(s.items.map((i: Loose) => [i.label, i.status])).toEqual(expect.arrayContaining([['APIFY_API_TOKEN', 'ok'], ['CUSTOM_VENDOR_KEY', 'missing']]))
    expect(a.text).not.toContain(SECRET_VALUE)

    const m = await reach('legacy-helper', 'ops', member)
    expect(section(m, 'secrets')).toMatchObject({ status: 'ok', items: [] })
    expect(m.text).not.toMatch(/APIFY_API_TOKEN|CUSTOM_VENDOR_KEY/)
    expect(m.text).not.toContain(SECRET_VALUE)

    // The other workspace has none of these secrets.
    expect(section(await reach('legacy-helper', 'sales'), 'secrets').status).toBe('not_set')

    // obj 902855: Full access no longer changes what the agent can reach here.
    setFullAccess('legacy-helper', 'ops', { enabled: true }, { id: ADMIN, username: 'user1' })
    expect(section(await reach('legacy-helper', 'ops'), 'secrets')).toMatchObject({ status: 'ok', summary: 'Can use 1 of 2 workspace secrets by name. It never sees a value.' })
    expect(section(await reach('legacy-helper', 'ops'), 'autonomy')).toMatchObject({ status: 'ok' })
    expect(section(await reach('legacy-helper', 'ops'), 'autonomy').summary).toMatch(/^Custom/)
    // The agent's own secret access switch is what turns it off, and the summary says so.
    setBotSecretsSwitch({ slug: 'legacy-helper', name: 'Legacy helper' }, 'ops', false, { id: ADMIN, username: 'user1' })
    const off = section(await reach('legacy-helper', 'ops'), 'secrets')
    expect(off).toMatchObject({ status: 'not_set', items: [], fix: { tab: 'autonomy' } })
    expect(off.summary).toMatch(/Secret access is switched off/)
    setFullAccess('legacy-helper', 'ops', { enabled: false }, { id: ADMIN, username: 'user1' })
    expect(section(await reach('legacy-helper', 'ops'), 'autonomy')).toMatchObject({ status: 'not_set' })
    expect(section(await reach('legacy-helper', 'ops'), 'autonomy').summary).toMatch(/^Ask first/)
  })

  it('memory folders: a folder that exists is OK, one that does not is missing', async () => {
    const ok = section(await reach('legacy-helper'), 'memory')
    expect(ok).toMatchObject({ status: 'ok', summary: 'Reaches 2 memory folders.' })
    await admin('PUT', '/agents/sales-follow-up', { ...FORM, knowledge_folders: ['workspaces/ops', 'workspaces/ops/gone'] })
    const bad = section(await reach('sales-follow-up'), 'memory')
    expect(bad).toMatchObject({ status: 'missing', summary: '1 of 2 memory folders cannot be found.' })
    expect(bad.items).toEqual([
      { label: 'workspaces/ops', status: 'ok', detail: 'Can read notes here.' },
      { label: 'workspaces/ops/gone', status: 'missing', detail: 'This folder does not exist in Memory yet.' },
    ])
  })

  it('the summary changes nothing: no grant, config or audit row is written by reading it', async () => {
    const db = getDb()
    const count = () => ['agent_chat_bot_workspaces', 'agent_chat_bot_config', 'connector_access', 'agent_chat_bot_secret_grants', 'secret_access_log']
      .map(t => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n)
    const before = count()
    for (const slug of ['legacy-helper', 'sales-follow-up', 'old-timer']) for (const ws of ['ops', 'sales']) await reach(slug, ws)
    expect(count()).toEqual(before)
  })
})
