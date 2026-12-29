import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  HIGH_AGENCY_IDLE_SKIP_SETTING,
  MAX_SKIPS_IN_A_ROW,
  MAX_SKIP_WINDOW_MS,
  computeHighAgencyFingerprint,
  decideHighAgencyWakeSkip,
  highAgencyIdleSkipEnabled,
  previousWakeBlocksSkip,
  recordHighAgencyWakeRun,
  recordHighAgencyWakeSkip,
} from './high-agency-idle-skip.js'

const NOW = new Date('2026-12-19T12:00:00.000Z')
const SLUG = 'ops-bot'
const ROUTINE_ID = 10

let db: Database.Database

function enableSetting(): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run(
    HIGH_AGENCY_IDLE_SKIP_SETTING,
  )
}

/** Insert a non-terminal card the bot owns (via agent_context). */
function addCard(id: number, status = 'working', verdict: string | null = null): void {
  db.prepare(
    `INSERT INTO objectives (id, title, status, agent_context, owner_bot, ai_review_verdict, created_at, updated_at)
     VALUES (?, 'card', ?, ?, NULL, ?, datetime('now'), datetime('now'))`,
  ).run(id, status, SLUG, verdict)
}

function seedPreviousWake(id: number, status = 'done', lastEndReason: string | null = null): void {
  db.prepare(
    `INSERT INTO objectives (id, title, status, agent_context, owner_bot, routine_id, last_end_reason, created_at, updated_at)
     VALUES (?, 'wake', ?, ?, NULL, ?, ?, datetime('now'), datetime('now'))`,
  ).run(id, status, SLUG, ROUTINE_ID, lastEndReason)
}

beforeEach(() => {
  db = new Database(':memory:')
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE objectives (
      id INTEGER PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'working',
      agent_context TEXT, owner_bot TEXT, routine_id INTEGER, ai_review_verdict TEXT,
      last_end_reason TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE activity_log (id INTEGER PRIMARY KEY, objective_id INTEGER, kind TEXT);
    CREATE TABLE objective_prs (id INTEGER PRIMARY KEY, objective_id INTEGER, pr_number INTEGER, state TEXT);
    CREATE TABLE loops (id INTEGER PRIMARY KEY, owner_bot TEXT, state TEXT, health TEXT);
    CREATE TABLE loop_cards (objective_id INTEGER PRIMARY KEY, loop_id INTEGER);
    CREATE TABLE loop_events (id INTEGER PRIMARY KEY, loop_id INTEGER);
    CREATE TABLE decisions (id INTEGER PRIMARY KEY, objective_id INTEGER, loop_id INTEGER, agent_slug TEXT, state TEXT, chosen TEXT);
    CREATE TABLE review_items (id INTEGER PRIMARY KEY, routed_to TEXT, state TEXT);
    CREATE TABLE agent_chat_messages (id INTEGER PRIMARY KEY, agent_slug TEXT, role TEXT);
  `)
})

describe('highAgencyIdleSkipEnabled', () => {
  it('is off with no settings row', () => {
    expect(highAgencyIdleSkipEnabled(db)).toBe(false)
  })
  it('is on only when the row is exactly "1"', () => {
    db.prepare("INSERT INTO settings (key, value) VALUES (?, '0')").run(HIGH_AGENCY_IDLE_SKIP_SETTING)
    expect(highAgencyIdleSkipEnabled(db)).toBe(false)
    enableSetting()
    expect(highAgencyIdleSkipEnabled(db)).toBe(true)
  })
})

describe('decideHighAgencyWakeSkip — switch off', () => {
  it('never skips, even with an identical fingerprint and a fresh baseline', () => {
    seedPreviousWake(1)
    addCard(100)
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/off/)
  })
})

describe('decideHighAgencyWakeSkip — unchanged state', () => {
  it('skips once a baseline exists and nothing changed', () => {
    enableSetting()
    seedPreviousWake(1)
    addCard(100, 'working')
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60 * 60 * 1000))
    expect(decision.skip).toBe(true)
    expect(decision.reason).toMatch(/nothing changed/)
  })

  it('never skips the very first decision (no prior baseline)', () => {
    enableSetting()
    seedPreviousWake(1)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/no prior completed wake/)
  })
})

describe('decideHighAgencyWakeSkip — each input class forces a wake', () => {
  function baseline(): void {
    seedPreviousWake(1)
    addCard(100, 'working')
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
  }

  beforeEach(() => enableSetting())

  it('card status change', () => {
    baseline()
    db.prepare('UPDATE objectives SET status = ? WHERE id = 100').run('review')
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/fingerprint changed/)
  })

  it('card AI review verdict change', () => {
    baseline()
    db.prepare('UPDATE objectives SET ai_review_verdict = ? WHERE id = 100').run('pass')
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
  })

  it('a new non-terminal card owned by the bot', () => {
    baseline()
    addCard(101, 'working')
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
  })

  it('PR state / merge change (cached objective_prs row)', () => {
    baseline()
    db.prepare("INSERT INTO objective_prs (id, objective_id, pr_number, state) VALUES (1, 100, 5, 'open')").run()
    const d1 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(d1.skip).toBe(false)
    recordHighAgencyWakeRun(db, SLUG, d1.fingerprint, new Date(NOW.getTime() + 60_000))
    db.prepare("UPDATE objective_prs SET state = 'merged' WHERE id = 1").run()
    const d2 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 120_000))
    expect(d2.skip).toBe(false)
  })

  it('a decision the bot raised is answered', () => {
    baseline()
    db.prepare("INSERT INTO decisions (id, objective_id, agent_slug, state, chosen) VALUES (1, 100, ?, 'open', NULL)").run(SLUG)
    const d1 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(d1.skip).toBe(false)
    recordHighAgencyWakeRun(db, SLUG, d1.fingerprint, new Date(NOW.getTime() + 60_000))
    db.prepare("UPDATE decisions SET state = 'decided', chosen = 'A' WHERE id = 1").run()
    const d2 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 120_000))
    expect(d2.skip).toBe(false)
  })

  it('a new decision the bot raises', () => {
    baseline()
    db.prepare("INSERT INTO decisions (id, objective_id, agent_slug, state) VALUES (1, 100, ?, 'open')").run(SLUG)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
  })

  it('loop state change', () => {
    baseline()
    db.prepare("INSERT INTO loops (id, owner_bot, state, health) VALUES (1, ?, 'open', 'ok')").run(SLUG)
    const d1 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(d1.skip).toBe(false)
    recordHighAgencyWakeRun(db, SLUG, d1.fingerprint, new Date(NOW.getTime() + 60_000))
    db.prepare("UPDATE loops SET state = 'review' WHERE id = 1").run()
    const d2 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 120_000))
    expect(d2.skip).toBe(false)
  })

  it('supervisor flag for the bot', () => {
    baseline()
    const d0 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 30_000))
    recordHighAgencyWakeRun(db, SLUG, d0.fingerprint, new Date(NOW.getTime() + 30_000))
    db.prepare("INSERT INTO review_items (id, routed_to, state) VALUES (1, ?, 'open')").run(`agent:${SLUG}`)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
  })

  it('a new owner message to the bot', () => {
    baseline()
    const decision0 = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 30_000))
    recordHighAgencyWakeRun(db, SLUG, decision0.fingerprint, new Date(NOW.getTime() + 30_000))
    db.prepare("INSERT INTO agent_chat_messages (id, agent_slug, role) VALUES (1, ?, 'user')").run(SLUG)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(false)
  })
})

describe('decideHighAgencyWakeSkip — ceilings', () => {
  beforeEach(() => enableSetting())

  it('always runs once 24 hours have passed since the last actual run, even if unchanged', () => {
    seedPreviousWake(1)
    addCard(100)
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
    const justUnder = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + MAX_SKIP_WINDOW_MS - 1000))
    expect(justUnder.skip).toBe(true)
    const atCeiling = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + MAX_SKIP_WINDOW_MS))
    expect(atCeiling.skip).toBe(false)
    expect(atCeiling.reason).toMatch(/24 hours/)
  })

  it('always runs after 23 skips in a row, even if unchanged and under 24h', () => {
    seedPreviousWake(1)
    addCard(100)
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
    for (let i = 0; i < MAX_SKIPS_IN_A_ROW; i++) {
      const t = new Date(NOW.getTime() + (i + 1) * 60_000)
      const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, t)
      expect(decision.skip).toBe(true)
      recordHighAgencyWakeSkip(db, SLUG, t)
    }
    const after = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + (MAX_SKIPS_IN_A_ROW + 1) * 60_000))
    expect(after.skip).toBe(false)
    expect(after.reason).toMatch(/skipped in a row/)
  })
})

describe('decideHighAgencyWakeSkip — previous wake blocks a skip', () => {
  beforeEach(() => enableSetting())

  it('runs when the previous wake failed (cancelled)', () => {
    seedPreviousWake(1, 'cancelled')
    addCard(100)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/cancelled/)
  })

  it('runs when the previous wake was cut off (usage limit / timeout / …)', () => {
    seedPreviousWake(1, 'done', 'usage_limit')
    addCard(100)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/cut off/)
  })

  it('runs when the previous wake ended needs_review with an open decision unresolved', () => {
    seedPreviousWake(1, 'review')
    db.prepare("INSERT INTO decisions (id, objective_id, agent_slug, state) VALUES (1, 1, ?, 'open')").run(SLUG)
    addCard(100)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/open decision/)
  })

  it('runs when the previous wake never spawned a session (stranded in queue)', () => {
    seedPreviousWake(1, 'queue')
    addCard(100)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
    expect(decision.reason).toMatch(/never started a session/)
  })

  it('does not block on an ordinary done previous wake', () => {
    seedPreviousWake(1, 'done')
    addCard(100)
    const fp = computeHighAgencyFingerprint(db, SLUG).fingerprint
    recordHighAgencyWakeRun(db, SLUG, fp, NOW)
    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, new Date(NOW.getTime() + 60_000))
    expect(decision.skip).toBe(true)
  })

  it('previousWakeBlocksSkip is unit-testable directly', () => {
    seedPreviousWake(1, 'done')
    expect(previousWakeBlocksSkip(db, ROUTINE_ID).blocks).toBe(false)
  })
})

describe('decideHighAgencyWakeSkip — fingerprint error runs the wake', () => {
  it('runs when the fingerprint cannot be computed', () => {
    enableSetting()
    seedPreviousWake(1)
    addCard(100)
    // Force computeHighAgencyFingerprint's own catch branch directly: it must
    // report an error rather than throw, and that must surface as "must run".
    db.prepare('DROP TABLE objective_prs').run()
    db.exec("DROP TABLE objectives; CREATE VIEW objectives AS SELECT 1")
    const fp = computeHighAgencyFingerprint(db, SLUG)
    expect(fp.fingerprint).toBeNull()
    expect(fp.error).toBeTruthy()

    const decision = decideHighAgencyWakeSkip(db, SLUG, ROUTINE_ID, NOW)
    expect(decision.skip).toBe(false)
  })
})

describe('computeHighAgencyFingerprint', () => {
  it('is deterministic for the same state and holds no secret-looking values', () => {
    addCard(100)
    const a = computeHighAgencyFingerprint(db, SLUG)
    const b = computeHighAgencyFingerprint(db, SLUG)
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })
})
