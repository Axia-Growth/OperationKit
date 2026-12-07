/**
 * obj 902547 — no demo bot on any install. The Bots (now Agents) page lost its
 * demo switch, so the demo assistant must be OFF by default on a fresh install,
 * and an install that had it on is switched off ONCE at boot. A later deliberate
 * admin setting (PUT /api/agent-chat/settings) is not overruled on the next boot.
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type Database from 'better-sqlite3'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-demo-off-'))
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* gone */ } })

async function boot(dbPath: string) {
  process.env.DB_PATH = dbPath
  vi.resetModules()
  const { initDb } = await import('./index.js')
  return initDb()
}

const demoSetting = (db: Database.Database) =>
  (db.prepare("SELECT value FROM settings WHERE key = 'agent_chat_demo'").get() as { value: string } | undefined)?.value ?? null

describe('demo bot defaults off (obj 902547)', () => {
  it('a fresh install has no demo bot', async () => {
    const db = await boot(path.join(tmp, 'fresh.db'))
    expect(demoSetting(db)).not.toBe('1')
    const { demoEnabled } = await import('../services/agent-chat/agent-defs.js')
    expect(demoEnabled({}, demoSetting(db))).toBe(false)
    db.close()
  })

  it('an install that had the demo on is switched off once; a later admin choice is kept', async () => {
    const file = path.join(tmp, 'old.db')
    let db = await boot(file)
    // Simulate an install from before this change: the marker is absent and the demo is on.
    db.prepare("DELETE FROM schema_migrations WHERE name = 'agent_chat_demo_off_v1'").run()
    db.prepare("INSERT INTO settings (key, value) VALUES ('agent_chat_demo', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
    db.close()
    db = await boot(file)
    expect(demoSetting(db)).toBe('0')
    // An admin deliberately turns it back on: the next boot leaves it alone.
    db.prepare("UPDATE settings SET value = '1' WHERE key = 'agent_chat_demo'").run()
    db.close()
    db = await boot(file)
    expect(demoSetting(db)).toBe('1')
    db.close()
  })
})
