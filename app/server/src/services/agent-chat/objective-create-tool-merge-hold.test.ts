// obj 904725 (loop L-47) — create_objective (chat tool) accepts merge_hold.
//
// Through the real chat tool (runChatTool) on a real (temp) SQLite DB:
//   - merge_hold: true files the card held, auditable, actor_kind 'bot'
//   - absent merge_hold files an ordinary, unheld card (unchanged behaviour)
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-merge-hold-chat-xxxx'
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-merge-hold-chat-'))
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
vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { initDb, getDb } = await import('../../db/index.js')
const { runChatTool } = await import('./tools.js')
const { grantBotWorkspace } = await import('./bot-workspaces.js')
const { createWorkspace } = await import('../workspaces.js')
type Agent = import('./agent-defs.js').ChatAgent
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const ADMIN = 1
const WS = 'ops-mh'
const NOW = new Date('2026-12-17T12:00:00Z')

function bot(): Agent {
  return {
    slug: 'dev', name: 'Operation Kit Dev', description: 'Builds things', avatar: '', colour: 'blue', system_prompt: 'You help.',
    knowledge_folders: ['shared'], tools: ['create_objective'], model: null, provider: null, schedules: [],
    version: null, author: null, how_to_use: '', example_prompts: [], source: 'file', file: '/dev/null',
  }
}
const host = {
  async startCard() { return { ok: true, status: 'working' } },
  async messageCard() { return { ok: true, status: 'working' } },
}
const ctx = () => ({ userId: ADMIN, username: 'jordan', workspace: WS, agent: bot(), kbRoot: TMP_KB, connectors: { mail: null, calendar: null }, now: () => NOW, fullAccessHost: host })
const create = (args: Loose) => runChatTool(ctx(), 'create_objective', args).then(r => r as Loose)

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'jordan', 'x', 'admin')`).run(ADMIN)
  createWorkspace({ slug: WS, name: 'Ops MH', default_agent_pool: ['general'] })
  grantBotWorkspace('dev', WS, 'jordan')
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('create_objective: merge_hold', () => {
  it('merge_hold: true files the card already held, audited as a bot', async () => {
    const r = await create({ title: 'PR only work', description: 'no merge, no deploy', merge_hold: true })
    expect(r.result.filed).toBe(true)
    const id = r.result.id as number
    const row = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
    expect(!!row.merge_hold).toBe(true)
    expect(row.merge_hold_set_by).toBe('bot:dev')
    const audit = getDb().prepare('SELECT * FROM merge_hold_audit WHERE objective_id = ?').all(id) as Array<Record<string, unknown>>
    expect(audit).toMatchObject([{ action: 'set', actor_kind: 'bot' }])
  })

  it('no merge_hold files an ordinary, unheld card', async () => {
    const r = await create({ title: 'ordinary work', description: 'normal' })
    expect(r.result.filed).toBe(true)
    const id = r.result.id as number
    const row = getDb().prepare('SELECT merge_hold FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
    expect(!!row.merge_hold).toBe(false)
  })
})
