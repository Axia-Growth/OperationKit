/**
 * obj 904957 (governance lesson 2, part C) — a claim ends when its card stops.
 *
 * Real SQLite, the real triggers. Each route a card can stop by is a status
 * write that leaves `working`; the trigger releases what THAT card holds.
 */
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  acquireBranchLease,
  ensureBranchLeaseTable,
  ensureClaimReleaseOnStopTriggers,
  getBranchLease,
  heartbeatBranchLease,
  releaseBranchLease,
} from './branch-lease.js'
import {
  acquireSessionLeasesForSpawn,
  ensureSessionLeaseTable,
  getSessionLease,
  heartbeatSessionLeasesForObjective,
  identityLeaseKey,
} from './session-lease.js'
import { claimObjectiveSession } from './objective-session-claim.js'

const BRANCH = 'cc/obj-1-shared-branch'
let db: Database.Database

function setStatus(id: number, status: string): void {
  db.prepare('UPDATE objectives SET status = ? WHERE id = ?').run(status, id)
}

beforeEach(() => {
  db = new Database(':memory:')
  db.exec("CREATE TABLE objectives (id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queue', session_id TEXT, blocked_reason TEXT)")
  ensureBranchLeaseTable(db)
  ensureSessionLeaseTable(db)
  ensureClaimReleaseOnStopTriggers(db)
  db.exec("INSERT INTO objectives (id, status) VALUES (1, 'working'), (2, 'queue')")
  // Card 1 is working: it holds the branch lease and its own session claim.
  expect(acquireBranchLease(db, BRANCH, 1, 'cc-1-100').status).toBe('acquired')
  expect(claimObjectiveSession(db, 1, 'cc-1-100', () => true).outcome).toBe('claimed')
})

describe('a lease and a claim are released the moment the holding card stops', () => {
  // The status each stop route writes. A time or cost limit, a stop condition and
  // a session that ended all park the card for a person (`review`) or as `blocked`.
  const routes: Array<[string, string]> = [
    ['done', 'done'],
    ['cancelled', 'cancelled'],
    ['moved to review', 'review'],
    ['sent to AI review', 'ai_review'],
    ['stopped by a time or cost limit (parked in review)', 'review'],
    ['stopped on a stop condition (blocked)', 'blocked'],
    ['session ended and the card went back to the queue', 'queue'],
  ]

  for (const [route, status] of routes) {
    it(`${route}: released at once, and a continuation card on the same branch acquires it`, () => {
      // While card 1 works, the continuation card is refused.
      expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('conflict')

      setStatus(1, status)

      expect(getBranchLease(db, BRANCH)?.released_at).not.toBeNull()
      expect(getSessionLease(db, identityLeaseKey(1))?.released_at).not.toBeNull()
      // No waiting for the 90 s stale heartbeat: the heartbeat is still fresh.
      const next = acquireBranchLease(db, BRANCH, 2, 'cc-2-200')
      expect(next.status).toBe('acquired')
      expect(next.holder.objective_id).toBe(2)
    })
  }

  it('a non-PR card releases its identity and parent-title leases when it stops', () => {
    db.exec("INSERT INTO objectives (id, status) VALUES (3, 'working')")
    expect(acquireSessionLeasesForSpawn(db, { id: 3, parent_id: 9, title: 'Refresh the report' }, 'cc-3-300').status).toBe('acquired')
    setStatus(3, 'review')
    const open = db.prepare('SELECT COUNT(*) AS n FROM session_leases WHERE objective_id = 3 AND released_at IS NULL').get() as { n: number }
    expect(open.n).toBe(0)
    // A duplicate card with the same parent and title can start straight away.
    db.exec("INSERT INTO objectives (id, status) VALUES (4, 'queue')")
    expect(acquireSessionLeasesForSpawn(db, { id: 4, parent_id: 9, title: 'Refresh the report' }, 'cc-4-400').status).toBe('acquired')
  })

  it('a restart of the SAME card on its own branch re-takes the lease (auto-continue after a time-limit stop)', () => {
    setStatus(1, 'review')
    expect(acquireBranchLease(db, BRANCH, 1, 'cc-1-101').status).toBe('acquired')
    expect(claimObjectiveSession(db, 1, 'cc-1-101', () => false).outcome).toBe('claimed')
  })
})

describe('releasing never evicts a live holder', () => {
  it('a card that stays working keeps its lease through unrelated writes', () => {
    db.prepare("UPDATE objectives SET session_id = 'cc-1-100' WHERE id = 1").run()
    setStatus(1, 'working')
    expect(getBranchLease(db, BRANCH)?.released_at).toBeNull()
    expect(getSessionLease(db, identityLeaseKey(1))?.released_at).toBeNull()
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('conflict')
  })

  it('another card stopping does not release the live holder of the branch', () => {
    // Card 2 never held the branch. It was working on something else and stops.
    setStatus(2, 'working')
    setStatus(2, 'done')
    expect(getBranchLease(db, BRANCH)?.objective_id).toBe(1)
    expect(getBranchLease(db, BRANCH)?.released_at).toBeNull()
  })

  it('a holder-scoped release from a card that is not the holder is a no-op', () => {
    // The stop paths derive the branch from the stopping card; when a different
    // card is live on that branch the release must not touch it.
    releaseBranchLease(db, BRANCH, 2)
    expect(getBranchLease(db, BRANCH)?.released_at).toBeNull()
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('conflict')
    // The holder's own release still works.
    releaseBranchLease(db, BRANCH, 1)
    expect(getBranchLease(db, BRANCH)?.released_at).not.toBeNull()
  })

  it('the old card stopping again later does not release the continuation that took the branch', () => {
    setStatus(1, 'review')
    setStatus(2, 'working')
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('acquired')
    // Card 1 is reopened and stops a second time.
    setStatus(1, 'working')
    setStatus(1, 'cancelled')
    expect(getBranchLease(db, BRANCH)?.objective_id).toBe(2)
    expect(getBranchLease(db, BRANCH)?.released_at).toBeNull()
  })

  it('the release only stamps released_at: no lease row and no card row is deleted', () => {
    setStatus(1, 'done')
    expect((db.prepare('SELECT COUNT(*) AS n FROM branch_leases').get() as { n: number }).n).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM session_leases').get() as { n: number }).n).toBe(1)
    expect((db.prepare('SELECT COUNT(*) AS n FROM objectives').get() as { n: number }).n).toBe(2)
  })
})

describe('a card that goes back to working inside its running session', () => {
  it('takes its own released lease and claim back on the next heartbeat', () => {
    setStatus(1, 'review')
    setStatus(1, 'working')
    heartbeatBranchLease(db, BRANCH, 1)
    heartbeatSessionLeasesForObjective(db, 1)
    expect(getBranchLease(db, BRANCH)?.released_at).toBeNull()
    expect(getSessionLease(db, identityLeaseKey(1))?.released_at).toBeNull()
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('conflict')
  })

  it('never takes back a branch another card acquired meanwhile', () => {
    setStatus(1, 'review')
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('acquired')
    setStatus(1, 'working')
    heartbeatBranchLease(db, BRANCH, 1)
    expect(getBranchLease(db, BRANCH)?.objective_id).toBe(2)
    expect(acquireBranchLease(db, BRANCH, 1, 'cc-1-102').status).toBe('conflict')
  })
})

describe('the stale-heartbeat takeover stays as the backstop', () => {
  it('a holder that crashed without any status write is still reclaimed after the TTL', () => {
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('conflict')
    db.prepare("UPDATE branch_leases SET heartbeat_at = datetime('now', '-200 seconds') WHERE branch_name = ?").run(BRANCH)
    expect(acquireBranchLease(db, BRANCH, 2, 'cc-2-200').status).toBe('acquired')
  })
})
