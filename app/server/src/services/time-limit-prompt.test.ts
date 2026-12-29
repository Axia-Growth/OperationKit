/**
 * obj 904927 — the worker is told its card's time limit in the server's numbers.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { initJobAccountingSchema } from '../db/schema/job-accounting.js'
import { bumpAttempt, observeSessionElapsed, setObjectiveCeiling } from './job-accounting.js'
import { buildTimeLimitBlock, timeLimitNearMinutes, TIME_LIMIT_PROMPT_HEADING } from './time-limit-prompt.js'

const MIN = 60_000
const NOW = new Date('2026-12-22T14:26:00Z')
let db: InstanceType<typeof Database>

beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  initJobAccountingSchema(db)
})

describe('buildTimeLimitBlock', () => {
  it('says nothing for a card with no time limit', () => {
    expect(buildTimeLimitBlock(db, { id: 1, workspace: 'growth' }, NOW)).toBe('')
  })

  it('a first run of a 30-minute card: 30 in total, 0 used, 30 left, measured from the start time', () => {
    setObjectiveCeiling(db, 1, { wallclockMs: 30 * MIN, costUsd: null, source: 'bot:dev' })
    const block = buildTimeLimitBlock(db, { id: 1, workspace: 'growth' }, NOW)
    expect(block.startsWith(TIME_LIMIT_PROMPT_HEADING)).toBe(true)
    expect(block).toContain('may run for 30 minutes in total, counted across every run')
    expect(block).toContain('Earlier runs used 0 minutes, so about 30 minutes are left as this run starts (14:26 UTC)')
    expect(block).toContain('run `date -u` and compare it with 14:26 UTC')
    expect(block).toContain('"The time limit is near" means 3 minutes or less are left by that clock')
  })

  it('a restart after 6 minutes of running has the rest of the 30 minutes left (about 23), not 0', () => {
    setObjectiveCeiling(db, 1, { wallclockMs: 30 * MIN, costUsd: null, source: 'bot:dev' })
    observeSessionElapsed(db, 1, 'cc-1-a', 6 * MIN + 20_000)
    expect(buildTimeLimitBlock(db, { id: 1 }, NOW)).toContain('Earlier runs used 6 minutes, so about 23 minutes are left')
  })

  it('counts a continuation the server granted: one more allowance of the card\'s own limit', () => {
    setObjectiveCeiling(db, 1, { wallclockMs: 30 * MIN, costUsd: null, source: 'bot:dev' })
    observeSessionElapsed(db, 1, 'cc-1-a', 30 * MIN)
    bumpAttempt(db, 1, 'time_limit_continue')
    const block = buildTimeLimitBlock(db, { id: 1 }, NOW)
    expect(block).toContain('may run for 60 minutes in total')
    expect(block).toContain('Earlier runs used 30 minutes, so about 30 minutes are left')
  })

  it('uses the workspace limit when the card has none of its own', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('job_wallclock_ceiling_ms:growth', ?)").run(String(120 * MIN))
    const block = buildTimeLimitBlock(db, { id: 1, workspace: 'growth' }, NOW)
    expect(block).toContain('may run for 120 minutes in total')
    expect(block).toContain('means 12 minutes or less are left')
  })

  it('"near" is the last tenth of the limit, never under 3 minutes', () => {
    expect([10, 30, 60, 240].map(timeLimitNearMinutes)).toEqual([3, 3, 6, 24])
  })
})
