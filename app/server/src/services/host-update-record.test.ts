/**
 * obj 905264 (loop L-57, decision #2442) — an update run directly on the host
 * with `install/update.sh` leaves a `dev_ops_deploys` row, the way every other
 * deploy path already does. Before this fix, PR 1305's merge (2026-12-29
 * 19:20:45 UTC → 3f5be1ef4006, confirmed run this way by the owner) left the
 * server on a new commit with NO row anywhere — this test fails on the
 * pre-fix repo because `recordHostUpdate` / `HOST_UPDATE_BOT_SLUG` did not
 * exist (and `dev_ops_deploys` had no row for a host-run update at all).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-host-update-record-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.HARNESS_REPO = 'your-org/operationkit'

const { initDb, getDb } = await import('../db/index.js')
const { recordHostUpdate, hostUpdateDetail, HOST_UPDATE_BOT_SLUG } = await import('./host-update-record.js')

beforeAll(() => {
  if (fs.existsSync(process.env.DB_PATH as string)) fs.unlinkSync(process.env.DB_PATH as string)
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* noop */ }
  for (const s of ['', '-wal', '-shm']) {
    const f = `${process.env.DB_PATH}${s}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})

beforeEach(() => {
  getDb().prepare('DELETE FROM dev_ops_deploys').run()
})

function rowCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM dev_ops_deploys WHERE bot_slug = ?').get(HOST_UPDATE_BOT_SLUG) as { n: number }).n
}

describe('hostUpdateDetail', () => {
  it('names the source as a host-run update.sh', () => {
    expect(hostUpdateDetail({ detail: null })).toBe('source: host update (install/update.sh, run directly on the host)')
  })
  it('appends the caller detail when given', () => {
    expect(hostUpdateDetail({ detail: 'install step failed' })).toBe(
      'source: host update (install/update.sh, run directly on the host): install step failed',
    )
  })
})

describe('recordHostUpdate', () => {
  it('writes ONE finished row: the exact incident shape (PR 1305, d8ac1d5ff5c5 -> 3f5be1ef4006)', () => {
    const id = recordHostUpdate(getDb(), { fromSha: 'd8ac1d5ff5c5', toSha: '3f5be1ef4006', status: 'deployed' })
    expect(id).toBeGreaterThan(0)
    expect(rowCount()).toBe(1)
    const row = getDb().prepare('SELECT * FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row).toMatchObject({
      bot_slug: HOST_UPDATE_BOT_SLUG,
      status: 'deployed',
      from_sha: 'd8ac1d5ff5c5',
      to_sha: '3f5be1ef4006',
    })
    expect(String(row.detail)).toContain('host update (install/update.sh')
    expect(row.finished_at).toBeTruthy()
  })

  it('is a TERMINAL status, never "started" — settleDeploys (which only reads status = \'started\') must never pick it up', () => {
    const id = recordHostUpdate(getDb(), { fromSha: 'a', toSha: 'b', status: 'deployed' })!
    const row = getDb().prepare('SELECT status, finished_at FROM dev_ops_deploys WHERE id = ?').get(id) as { status: string; finished_at: string | null }
    expect(row.status).not.toBe('started')
    expect(row.finished_at).toBeTruthy()
    // settleDeploys' own query (services/dev-ops/deploy.ts) — asserted directly
    // rather than imported, since that module pulls in node-pty transitively.
    const started = getDb().prepare("SELECT id FROM dev_ops_deploys WHERE status = 'started' ORDER BY id").all() as Array<{ id: number }>
    expect(started.map(r => r.id)).not.toContain(id)
  })

  it('records "unchanged" when update.sh re-ran with nothing new', () => {
    const id = recordHostUpdate(getDb(), { fromSha: 'same', toSha: 'same', status: 'unchanged' })
    const row = getDb().prepare('SELECT status FROM dev_ops_deploys WHERE id = ?').get(id) as { status: string }
    expect(row.status).toBe('unchanged')
  })

  it('records "failed" with the detail update.sh gives, when the install step itself failed', () => {
    const id = recordHostUpdate(getDb(), { fromSha: 'a', toSha: 'b', status: 'failed', detail: 'the installer failed on the new code' })
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('failed')
    expect(String(row.detail)).toContain('the installer failed on the new code')
  })

  it('the same status/from/to/detail is not written twice; a different one is', () => {
    const input = { fromSha: 'x', toSha: 'y', status: 'deployed' as const }
    expect(recordHostUpdate(getDb(), input)).toBeGreaterThan(0)
    expect(recordHostUpdate(getDb(), input)).toBeNull()
    expect(rowCount()).toBe(1)
    expect(recordHostUpdate(getDb(), { ...input, toSha: 'z' })).toBeGreaterThan(0)
    expect(rowCount()).toBe(2)
  })

  it('never throws: an unwritable table is logged and returns null', () => {
    const db = getDb()
    db.exec('ALTER TABLE dev_ops_deploys RENAME TO dev_ops_deploys_hidden')
    const orig = console.error
    const errors: string[] = []
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
    try {
      expect(recordHostUpdate(db, { fromSha: 'a', toSha: 'b', status: 'deployed' })).toBeNull()
    } finally {
      console.error = orig
      db.exec('ALTER TABLE dev_ops_deploys_hidden RENAME TO dev_ops_deploys')
    }
    expect(errors.join('\n')).toMatch(/could not write the deploy record/)
  })
})
