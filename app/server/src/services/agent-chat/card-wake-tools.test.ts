// obj 902472 (F8): my_cards is capped at MY_CARDS_LIMIT and now says so
// (`truncated` + `total`) instead of silently hiding the older cards.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-wake-tools-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'card-wake-tools-test-secret-0123456789'
process.env.AGENT_FILES_DIR = path.join(TMP, 'agents')
process.env.AGENT_CHAT_BUILTINS = '0'

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent } = await import('./engine.js')
const { runCardWakeTool, MY_CARDS_LIMIT } = await import('./card-wake-tools.js')
const { clearInstalledChatBotCache } = await import('../bots/card-owner.js')

const SLUG = 'f8-owner'

function writeBot(slug: string) {
  fs.mkdirSync(path.join(process.env.AGENT_FILES_DIR!, slug), { recursive: true })
  fs.writeFileSync(path.join(process.env.AGENT_FILES_DIR!, slug, 'agent.yaml'), `name: ${slug}\nsystem_prompt: hi\ntools: [board]\nversion: 1.0.0\nauthor: Test\n`)
}

function cards(n: number, ws: string) {
  const ins = getDb().prepare(`INSERT INTO objectives (title, description, agent_context, workspace, created_by, status, origin) VALUES (?, 'd', ?, ?, 1, 'working', 'manual')`)
  for (let i = 0; i < n; i++) ins.run(`Card ${ws} ${i}`, SLUG, ws)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ctx = (ws: string): any => ({ userId: 1, username: 'operator', workspace: ws, agent: findAgent(SLUG)!, cardWake: { wakeId: 1, objectiveId: 0, workspace: ws } })

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('big', 'Big'), ('small', 'Small')`).run()
  writeBot(SLUG)
  clearInstalledChatBotCache()
  cards(60, 'big')
  cards(3, 'small')
})
afterAll(() => { try { getDb().close() } catch { /* noop */ } fs.rmSync(TMP, { recursive: true, force: true }) })

describe('my_cards truncation (obj 902472)', () => {
  it('60 owned cards: returns the cap with truncated: true, total: 60', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await runCardWakeTool(ctx('big'), 'my_cards', {})).result as any
    expect(MY_CARDS_LIMIT).toBe(50)
    expect(r.cards).toHaveLength(MY_CARDS_LIMIT)
    expect(r).toMatchObject({ count: MY_CARDS_LIMIT, total: 60, truncated: true })
  })

  it('under the cap: truncated: false and total = count', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await runCardWakeTool(ctx('small'), 'my_cards', {})).result as any
    expect(r).toMatchObject({ count: 3, total: 3, truncated: false })
  })
})
