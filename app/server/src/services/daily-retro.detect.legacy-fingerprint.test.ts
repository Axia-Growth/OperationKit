// obj 902541 (CodeQL js/weak-cryptographic-algorithm): the DSR fingerprint moved
// from sha1 to sha256. The `dsr_fingerprints` ledger ("never re-proposed") still
// holds sha1 values written before then; carryLegacyFingerprints re-keys them
// from the stored candidate excerpts so an old proposal stays ledgered.

import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { initDsrSchema } from '../db/schema/dsr.js'
import { carryLegacyFingerprints, fingerprint, LEGACY_FINGERPRINT_RE } from './daily-retro.detect.js'

const PROJECT = 'operationkit'
const EXCERPT = 'ENOENT: open /x/a.ts'
// sha1('operationkit|tool_error|enoent: open /x/a.ts') — what the old
// fingerprint() wrote for EXCERPT. Precomputed: no sha1 is computed here either.
const LEGACY = '41e5a8dedb82a98a7e34c9adb7db8023ae2a4065'

let db: Database.Database

function ledger(): Array<{ fingerprint: string; disposition: string; times_seen: number }> {
  return db.prepare('SELECT fingerprint, disposition, times_seen FROM dsr_fingerprints ORDER BY fingerprint').all() as never
}

beforeEach(() => {
  db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  initDsrSchema(db)
  db.prepare(`INSERT INTO dsr_runs (id, target_day, mode) VALUES (1, '2026-11-01', 'live')`).run()
})

function addCandidate(fp: string, excerpt: string, signal = 'tool_error'): void {
  db.prepare(`INSERT INTO dsr_candidates (run_id, fingerprint, signal_type, confidence, excerpt) VALUES (1, ?, ?, 0.9, ?)`)
    .run(fp, signal, excerpt)
}

describe('carryLegacyFingerprints', () => {
  it('re-keys a legacy sha1 ledger row so the same signal is still ledgered', () => {
    expect(LEGACY_FINGERPRINT_RE.test(LEGACY)).toBe(true)
    addCandidate(LEGACY, EXCERPT)
    db.prepare(`INSERT INTO dsr_fingerprints (fingerprint, signal_type, first_seen_run, times_seen, disposition)
                VALUES (?, 'tool_error', 1, 3, 'killed')`).run(LEGACY)

    const current = fingerprint(PROJECT, 'tool_error', EXCERPT)
    const ledgerHas = db.prepare('SELECT 1 FROM dsr_fingerprints WHERE fingerprint = ?')
    expect(ledgerHas.get(current)).toBeUndefined() // the hash change alone would re-propose it

    expect(carryLegacyFingerprints(db, PROJECT)).toBe(1)
    expect(ledgerHas.get(current)).toBeTruthy()
    expect(ledger()).toEqual(expect.arrayContaining([
      { fingerprint: LEGACY, disposition: 'killed', times_seen: 3 }, // legacy row kept as is
      { fingerprint: current, disposition: 'killed', times_seen: 3 },
    ]))

    // Idempotent: a second call adds nothing.
    expect(carryLegacyFingerprints(db, PROJECT)).toBe(0)
    expect(ledger()).toHaveLength(2)
  })

  it('leaves sha256 rows, unledgered candidates and mismatched signal types alone', () => {
    const current = fingerprint(PROJECT, 'tool_error', 'already new')
    addCandidate(current, 'already new')
    db.prepare(`INSERT INTO dsr_fingerprints (fingerprint, signal_type, disposition) VALUES (?, 'tool_error', 'promoted')`).run(current)
    addCandidate(LEGACY, EXCERPT) // dropped by the cap: never ledgered, must resurface
    addCandidate('a'.repeat(40), 'other', 'escalation')
    db.prepare(`INSERT INTO dsr_fingerprints (fingerprint, signal_type, disposition) VALUES (?, 'tool_error', 'promoted')`).run('a'.repeat(40))

    expect(carryLegacyFingerprints(db, PROJECT)).toBe(0)
    expect(ledger().map(r => r.fingerprint).sort()).toEqual([current, 'a'.repeat(40)].sort())
  })
})
