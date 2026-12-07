// obj 902379 (audit #900936 finding 6): the Work tab decides "my cards" with
// the shared ownership rule (cardOwnerBot in services/bots/card-owner.ts):
// owner_bot when set (by name, alias or slug), else agent_context.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-work-owner-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-bot-work-owner-xxxx'
const AGENTS = path.join(TMP, 'agents')
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { buildBotWork } = await import('./bot-work.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')
const { createWorkspace } = await import('../workspaces.js')
const { seedExistingBotsOnce } = await import('./bot-workspaces.js')

function writeBot(slug: string, body: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(AGENTS, slug, 'agent.yaml'), `${body}\nsystem_prompt: test\n`)
}

const ids: Record<string, number> = {}
function card(key: string, agent: string, ownerBot: string | null) {
  const r = getDb()
    .prepare(
      `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, agent_context, owner_bot, updated_at)
       VALUES (?, 'b', 'growth', 'working', 'task', 'general', 1, 1, ?, ?, datetime('now'))`,
    )
    .run(key, agent, ownerBot)
  ids[key] = Number(r.lastInsertRowid)
}

function workIds(slug: string, name: string): number[] {
  const view = buildBotWork(getDb(), { slug, name }, { viewer: { id: 1, role: 'admin' } })
  return Object.values(view.groups).flat().map(c => (c as { id: number }).id)
}

beforeAll(() => {
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'jordan', 'x', 'admin')`).run()
  createWorkspace({ slug: 'growth', name: 'Growth', default_agent_pool: ['general'] })
  writeBot('shipwright', 'name: Shipwright Dev')
  // Aliases come from the bot registry (the app's "Register this bot" row).
  getDb().prepare(`INSERT INTO settings (key, value) VALUES ('bot_registry_additions', ?)`)
    .run(JSON.stringify([{ id: 'Shipwright Dev', name: 'Shipwright Dev', aliases: ['Old Shipwright'], agent_slugs: ['shipwright'] }]))
  writeBot('scout', 'name: Scout')
  clearInstalledChatBotCache()
  seedExistingBotsOnce(['shipwright', 'scout'])
  card('by-name', 'general', 'Shipwright Dev')
  card('by-alias', 'general', 'Old Shipwright')
  card('by-slug', 'shipwright', null)
  // Worked under shipwright's slug, owned by scout: listed under scout only.
  card('split', 'shipwright', 'Scout')
})

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Work tab ownership uses the shared cardOwnerBot rule (obj 902379)', () => {
  it('lists a card whose owner_bot holds the bot\'s display name or alias', () => {
    const mine = workIds('shipwright', 'Shipwright Dev')
    expect(mine).toEqual(expect.arrayContaining([ids['by-name'], ids['by-alias'], ids['by-slug']]))
  })

  it('a card whose owner_bot and agent_context differ is attributed by owner_bot', () => {
    expect(workIds('shipwright', 'Shipwright Dev')).not.toContain(ids.split)
    expect(workIds('scout', 'Scout')).toContain(ids.split)
  })
})
