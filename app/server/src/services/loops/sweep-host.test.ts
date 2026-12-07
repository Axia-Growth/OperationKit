// obj 902224: the host wiring re-renders High Agency wake briefs when loops_enabled flips
// (design §8.5), once per flip, and never on the first record after boot.
import { describe, it, expect, vi, beforeAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available here') } }))
const resync = vi.fn(() => ({ synced: 2, disabled: 0 }))
vi.mock('../agent-chat/high-agency.js', () => ({ resyncHighAgencyRoutines: resync }))
vi.mock('../agent-chat/engine.js', () => ({ listAgents: () => ({ agents: [] }) }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loop-sweep-host-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loop-sweep-host'
process.env.TRANSCRIPT_DIR = TMP

const { getDb, initDb } = await import('../../db/index.js')
const { refreshHighAgencyBriefsOnLoopsSwitch, HA_BRIEF_LOOPS_STATE } = await import('./sweep-host.js')

function setLoops(v: string) {
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(v)
}

beforeAll(() => initDb())

describe('refreshHighAgencyBriefsOnLoopsSwitch', () => {
  it('records the boot state without a resync, then re-renders once per flip', () => {
    setLoops('0')
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(HA_BRIEF_LOOPS_STATE)
    expect(refreshHighAgencyBriefsOnLoopsSwitch()).toBe(true)
    expect(resync).not.toHaveBeenCalled()
    expect(refreshHighAgencyBriefsOnLoopsSwitch()).toBe(false)

    setLoops('1')
    expect(refreshHighAgencyBriefsOnLoopsSwitch()).toBe(true)
    expect(resync).toHaveBeenCalledTimes(1)
    expect(refreshHighAgencyBriefsOnLoopsSwitch()).toBe(false)
    expect(resync).toHaveBeenCalledTimes(1)

    setLoops('0')
    expect(refreshHighAgencyBriefsOnLoopsSwitch()).toBe(true)
    expect(resync).toHaveBeenCalledTimes(2)
  })
})
