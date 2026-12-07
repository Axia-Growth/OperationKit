import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'

let mockDb: Database.Database
const mockLogActivity = vi.fn()
const mockListAgents = vi.fn<() => { agents: { slug: string }[] }>(() => ({
  agents: [{ slug: 'sales-bot' }],
}))

vi.mock('../db/index.js', () => ({
  getDb: () => mockDb,
}))

vi.mock('./activity-log.js', () => ({
  logActivity: (...args: unknown[]) => mockLogActivity(...args),
}))

vi.mock('./agent-chat/engine.js', () => ({
  listAgents: () => mockListAgents(),
}))

const {
  DEFAULT_SUPERVISOR_HOUR,
  dueNow,
  installedBots,
  runSupervisorNow,
  startHighAgencySupervisor,
  supervisorEnabled,
  supervisorHour,
} = await import('./high-agency-supervisor-scheduler.js')
const { listSupervisorRuns } = await import('./high-agency-supervisor.js')

function createSchedulerDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, role TEXT NOT NULL DEFAULT 'member');
    CREATE TABLE routines (
      id INTEGER PRIMARY KEY, name TEXT, cron_expr TEXT, objective_template TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      max_queue_depth INTEGER, kind TEXT, last_run_at TEXT, auto_paused_at TEXT, auto_pause_reason TEXT
    );
    CREATE TABLE agent_chat_high_agency (
      slug TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, times_per_day INTEGER NOT NULL DEFAULT 1,
      first_hour INTEGER NOT NULL DEFAULT 9, workspace TEXT, allow_cards INTEGER NOT NULL DEFAULT 1,
      allow_workflows INTEGER NOT NULL DEFAULT 1, run_as_user_id INTEGER, routine_id INTEGER,
      updated_by TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE objectives (
      id INTEGER PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'working', workspace TEXT,
      agent_context TEXT, parent_id INTEGER, routine_id INTEGER, source_job_id INTEGER, session_id TEXT,
      has_blockers INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT, ai_review_verdict TEXT, needs_secret TEXT,
      deleted_at TEXT, created_at TEXT, updated_at TEXT
    );
  `)
  db.prepare("INSERT INTO users (id, username, role) VALUES (1, 'owner', 'admin')").run()
  db.prepare("INSERT INTO routines (id, name, enabled) VALUES (10, 'high-agency:sales-bot', 1)").run()
  db.prepare(
    `INSERT INTO agent_chat_high_agency (slug, enabled, workspace, run_as_user_id, routine_id)
     VALUES ('sales-bot', 1, 'operationkit', 1, 10)`,
  ).run()
  return db
}

function setSetting(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value)
}

function seedOrphanedCard(db: Database.Database, now: Date): void {
  const ts = now.toISOString()
  db.prepare(
    `INSERT INTO objectives (id, title, status, workspace, agent_context, routine_id, created_at, updated_at)
     VALUES (50, 'Sales: High Agency check', 'done', 'operationkit', 'sales-bot', 10, ?, ?)`,
  ).run(ts, ts)
  db.prepare(
    `INSERT INTO objectives (id, title, status, workspace, agent_context, source_job_id, created_at, updated_at)
     VALUES (51, 'Orphaned follow-up', 'working', 'operationkit', NULL, 50, ?, ?)`,
  ).run(ts, ts)
}

beforeEach(() => {
  mockDb = createSchedulerDb()
  mockLogActivity.mockReset()
  mockListAgents.mockReset()
  mockListAgents.mockReturnValue({ agents: [{ slug: 'sales-bot' }] })
})

afterEach(() => {
  try { mockDb.close() } catch { /* closed */ }
})

describe('supervisorEnabled (kill switch)', () => {
  it('defaults to enabled when neither DB setting nor env var is set', () => {
    expect(supervisorEnabled(mockDb, {})).toBe(true)
  })

  it.each(['0', 'false', 'off', 'no', ' FALSE ', 'Off', 'NO'])(
    'turns off when DB setting high_agency_supervisor_enabled is %j',
    (val) => {
      setSetting(mockDb, 'high_agency_supervisor_enabled', val)
      expect(supervisorEnabled(mockDb, {})).toBe(false)
    },
  )

  it('stays enabled for truthy DB values and lets DB setting override env kill switch', () => {
    for (const val of ['1', 'true', 'on', 'yes']) {
      setSetting(mockDb, 'high_agency_supervisor_enabled', val)
      expect(supervisorEnabled(mockDb, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: '0' })).toBe(true)
    }
  })

  it('falls back to CC_HIGH_AGENCY_SUPERVISOR_ENABLED when DB setting is absent', () => {
    expect(supervisorEnabled(mockDb, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: '0' })).toBe(false)
    expect(supervisorEnabled(mockDb, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: 'off' })).toBe(false)
    expect(supervisorEnabled(mockDb, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: '1' })).toBe(true)
    expect(supervisorEnabled(mockDb, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: '   ' })).toBe(true)
  })

  it('falls back cleanly when the settings table does not exist', () => {
    const bare = new Database(':memory:')
    try {
      expect(supervisorEnabled(bare, {})).toBe(true)
      expect(supervisorEnabled(bare, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: 'false' })).toBe(false)
    } finally {
      bare.close()
    }
  })
})

describe('supervisorHour (hour setting)', () => {
  it('defaults to DEFAULT_SUPERVISOR_HOUR (6) when unset', () => {
    expect(DEFAULT_SUPERVISOR_HOUR).toBe(6)
    expect(supervisorHour(mockDb)).toBe(6)
  })

  it.each([
    ['0', 0],
    ['6', 6],
    ['14', 14],
    ['23', 23],
  ])('parses valid hour %j as %d', (raw, expected) => {
    setSetting(mockDb, 'high_agency_supervisor_hour', raw)
    expect(supervisorHour(mockDb)).toBe(expected)
  })

  it.each(['-1', '24', '99', '6.5', 'not-a-number', 'NaN'])(
    'falls back to default hour 6 for invalid value %j',
    (raw) => {
      setSetting(mockDb, 'high_agency_supervisor_hour', raw)
      expect(supervisorHour(mockDb)).toBe(DEFAULT_SUPERVISOR_HOUR)
    },
  )
})

describe('dueNow', () => {
  // November is EST (UTC-5): 10:59Z = 05:59 ET, 11:00Z = 06:00 ET, 18:59Z = 13:59 ET, 19:00Z = 14:00 ET
  const ET_0559 = new Date('2026-11-14T10:59:00.000Z')
  const ET_0600 = new Date('2026-11-14T11:00:00.000Z')
  const ET_1359 = new Date('2026-11-14T18:59:00.000Z')
  const ET_1400 = new Date('2026-11-14T19:00:00.000Z')

  it('is false before the default hour (6:00 America/New_York) and true at/after', () => {
    expect(dueNow(mockDb, ET_0559, {})).toBe(false)
    expect(dueNow(mockDb, ET_0600, {})).toBe(true)
    expect(dueNow(mockDb, ET_1400, {})).toBe(true)
  })

  it('honours custom high_agency_supervisor_hour', () => {
    setSetting(mockDb, 'high_agency_supervisor_hour', '14')
    expect(dueNow(mockDb, ET_0600, {})).toBe(false)
    expect(dueNow(mockDb, ET_1359, {})).toBe(false)
    expect(dueNow(mockDb, ET_1400, {})).toBe(true)

    setSetting(mockDb, 'high_agency_supervisor_hour', '0')
    expect(dueNow(mockDb, new Date('2026-11-14T05:00:00.000Z'), {})).toBe(true) // 00:00 ET
  })

  it('returns false when kill switch is off via DB or env even past the scheduled hour', () => {
    expect(dueNow(mockDb, ET_1400, { CC_HIGH_AGENCY_SUPERVISOR_ENABLED: '0' })).toBe(false)
    setSetting(mockDb, 'high_agency_supervisor_enabled', 'off')
    expect(dueNow(mockDb, ET_1400, {})).toBe(false)
  })
})

describe('installedBots', () => {
  it('returns bot slugs when agents exist, or undefined on empty/error', () => {
    mockListAgents.mockReturnValue({ agents: [{ slug: 'sales-bot' }, { slug: 'ops-bot' }] })
    expect(installedBots()).toEqual(['sales-bot', 'ops-bot'])

    mockListAgents.mockReturnValue({ agents: [] })
    expect(installedBots()).toBeUndefined()

    mockListAgents.mockImplementation(() => { throw new Error('ENOENT') })
    expect(installedBots()).toBeUndefined()
  })
})

describe('runSupervisorNow and once-a-day rule', () => {
  const DAY1_AM = new Date('2026-11-14T11:05:00.000Z') // 06:05 ET
  const DAY1_PM = new Date('2026-11-14T19:00:00.000Z') // 14:00 ET
  const DAY2_AM = new Date('2026-11-15T11:00:00.000Z') // 06:00 ET next day

  it('fires once per operator day for scheduled runs, skips duplicates, and allows manual runs', () => {
    seedOrphanedCard(mockDb, DAY1_AM)

    const first = runSupervisorNow('schedule', DAY1_AM)
    expect('error' in first).toBe(false)
    if ('error' in first) return
    expect(first.skipped).toBeUndefined()
    expect(first.run_date).toBe('2026-11-14')
    expect(first.filed).toBe(1)
    expect(mockLogActivity).toHaveBeenCalledTimes(1)
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'decision',
        metadata: expect.objectContaining({ kind: 'high_agency_supervisor_review', filed: 1 }),
      }),
    )

    // Same operator day, later hour → skipped, no second row, no extra activity log.
    const second = runSupervisorNow('schedule', DAY1_PM)
    expect('error' in second).toBe(false)
    if ('error' in second) return
    expect(second.skipped).toMatch(/already ran for 2026-11-14/)
    expect(listSupervisorRuns(mockDb)).toHaveLength(1)
    expect(mockLogActivity).toHaveBeenCalledTimes(1)

    // Manual trigger on the same day is NOT blocked by the once-a-day schedule rule.
    const manual = runSupervisorNow('manual', DAY1_PM)
    expect('error' in manual).toBe(false)
    if ('error' in manual) return
    expect(manual.skipped).toBeUndefined()
    expect(manual.trigger).toBe('manual')
    expect(listSupervisorRuns(mockDb)).toHaveLength(2)

    // Next operator day → scheduled run executes again.
    const nextDay = runSupervisorNow('schedule', DAY2_AM)
    expect('error' in nextDay).toBe(false)
    if ('error' in nextDay) return
    expect(nextDay.skipped).toBeUndefined()
    expect(nextDay.run_date).toBe('2026-11-15')
    expect(listSupervisorRuns(mockDb)).toHaveLength(3)
  })

  it('stays quiet in the activity feed when nothing was filed or withdrawn', () => {
    const r = runSupervisorNow('schedule', DAY1_AM)
    expect('error' in r).toBe(false)
    if ('error' in r) return
    expect(r.filed).toBe(0)
    expect(r.withdrawn).toBe(0)
    expect(mockLogActivity).not.toHaveBeenCalled()
  })

  it('never throws on DB failure and records a failed supervisor_runs row', () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      seedOrphanedCard(mockDb, DAY1_AM)
      // Initialize supervisor + review_items schemas, then make filing a flag fail.
      listSupervisorRuns(mockDb)
      mockDb.exec(`
        CREATE TRIGGER fail_review_insert BEFORE INSERT ON review_items
        BEGIN SELECT RAISE(ABORT, 'simulated review_items failure'); END;
      `)
      const r = runSupervisorNow('schedule', DAY1_AM)
      expect('error' in r).toBe(true)
      if ('error' in r) expect(r.error).toMatch(/simulated review_items failure/)
      const runs = listSupervisorRuns(mockDb)
      expect(runs).toHaveLength(1)
      expect(runs[0].status).toBe('failed')
      expect(runs[0].error).toMatch(/simulated review_items failure/)
    } finally {
      consoleErr.mockRestore()
    }
  })
})

describe('startHighAgencySupervisor tick loop', () => {
  const FIVE_MIN = 5 * 60_000

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('waits until the configured hour, fires once per day, and stops when killed', () => {
    vi.useFakeTimers()
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      // 05:50 America/New_York on 2026-11-14 (EST = UTC-5)
      vi.setSystemTime(new Date('2026-11-14T10:50:00.000Z'))
      startHighAgencySupervisor()
      // Second call is a no-op (singleton timer).
      startHighAgencySupervisor()

      // 05:55 ET → before default hour 6, does not fire.
      vi.advanceTimersByTime(FIVE_MIN)
      expect(listSupervisorRuns(mockDb)).toHaveLength(0)

      // 06:00 ET → fires once.
      vi.advanceTimersByTime(FIVE_MIN)
      expect(listSupervisorRuns(mockDb)).toHaveLength(1)
      expect(listSupervisorRuns(mockDb)[0].run_date).toBe('2026-11-14')

      // 06:05 ET → same day, once-a-day guard skips it.
      vi.advanceTimersByTime(FIVE_MIN)
      expect(listSupervisorRuns(mockDb)).toHaveLength(1)

      // Flip kill switch OFF before day 2; tick at 06:00 ET next day must not fire.
      setSetting(mockDb, 'high_agency_supervisor_enabled', '0')
      vi.setSystemTime(new Date('2026-11-15T10:55:00.000Z'))
      vi.advanceTimersByTime(FIVE_MIN) // 06:00 ET on 2026-11-15
      expect(listSupervisorRuns(mockDb)).toHaveLength(1)

      // Flip kill switch back ON; next tick fires for 2026-11-15.
      setSetting(mockDb, 'high_agency_supervisor_enabled', '1')
      vi.advanceTimersByTime(FIVE_MIN) // 06:05 ET on 2026-11-15
      const runs = listSupervisorRuns(mockDb)
      expect(runs).toHaveLength(2)
      expect(runs[0].run_date).toBe('2026-11-15')
    } finally {
      consoleLog.mockRestore()
    }
  })
})
