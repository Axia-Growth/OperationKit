import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 902850 (L-27 B3) — the poller, driven for real: a `working` card whose
// process is gone because it is WAITING FOR A SEAT is left in `working`. The
// same card not in the seat queue is routed to review as before. And the
// orphan sweep does not park a seat-queued card either.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-902850-poller-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-seat-wait-xxxxxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
process.env.CC_ACCOUNT_ROUTER_STATE_FILE = path.join(TMP, 'router-state.json')

const broadcasts: Array<{ id: number; status: string }> = []
vi.mock('../ws/index.js', () => ({
  broadcast: (m: { type: string; payload?: { id: number; status: string } }) => {
    if (m.type === 'objective_updated' && m.payload) broadcasts.push({ id: m.payload.id, status: m.payload.status })
  },
  broadcastToObjective: vi.fn(),
}))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
vi.mock('./session-control.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  killTmuxByName: () => true,
  // No tmux in the test: every session's process is gone.
  getSessionState: () => 'dead',
}))
const resumed: string[] = []
vi.mock('./session-followup.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  sendFollowUpHeld: (sessionId: string) => { resumed.push(sessionId); return sessionId },
  sendFollowUp: (sessionId: string) => { resumed.push(sessionId); return sessionId },
}))

const { getDb, initDb } = await import('../db/index.js')
const { pollActiveSessions } = await import('./poller-loop.js')
const { sweepOrphanedWorkingSessions, __resetOrphanSweepThrottle } = await import('./poller-delegator.js')
const { enqueueSession, isQueuedForSeat, removeQueuedSession } = await import('./account-router.js')
const { mapObjective } = await import('./objectives-helpers.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

function seed(id: number, sessionId: string | null, ageMinutes = 0) {
  getDb().prepare(
    `INSERT INTO objectives (id, title, type, status, effort, session_id, project, workspace, create_pr, delegate_mode, total_tokens, session_count, updated_at)
     VALUES (?, ?, 'task', 'working', 'normal', ?, 'operationkit', 'operationkit', 0, 0, 1234, 1, datetime('now', ?))`,
  ).run(id, `obj ${id}`, sessionId, `-${ageMinutes} minutes`)
  if (sessionId) {
    // A transcript with real work and no final result: the process was torn down for the respawn.
    fs.writeFileSync(path.join(TMP, `${sessionId}.jsonl`), [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'turn done' }),
      JSON.stringify({ type: 'followup', text: 'keep going' }),
    ].join('\n') + '\n')
    fs.writeFileSync(path.join(TMP, `${sessionId}.log`), '[wrapper] Starting\n')
  }
}
const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>

describe('a working card waiting for a seat', () => {
  it('stays working through a poller pass; it leaves working only once it is out of the seat queue', async () => {
    seed(9028501, 'cc-9028501-1')
    enqueueSession(9028501)

    await pollActiveSessions()
    expect(card(9028501).status).toBe('working')
    expect(resumed).not.toContain('cc-9028501-1') // nothing respawned it behind the queue's back
    expect(broadcasts.filter(b => b.id === 9028501 && b.status === 'review')).toEqual([])

    // What the Board is told about it.
    const mapped = mapObjective(card(9028501) as never)
    expect(mapped.status).toBe('working')
    expect(mapped.runtime_wait?.state).toBe('waiting_for_seat')
    expect(mapped.runtime_wait?.reason).toMatch(/starts again on its own/)

    // Out of the queue with nothing running: the poller's normal handling applies again.
    removeQueuedSession(9028501)
    expect(mapObjective(card(9028501) as never).runtime_wait).toBeNull()
    await pollActiveSessions()
    const after = card(9028501)
    expect(after.status === 'review' || resumed.includes('cc-9028501-1')).toBe(true)
  })

  it('is not parked by the orphan sweep while it is in the seat queue', async () => {
    seed(9028502, null, 10)
    seed(9028503, null, 10)
    enqueueSession(9028502)
    __resetOrphanSweepThrottle()
    await sweepOrphanedWorkingSessions({ handleRunnerFailure: async () => 'not_runner_failure' })
    expect(card(9028502).status).toBe('working')
    expect(isQueuedForSeat(9028502)).toBe(true)
    expect(card(9028503).status).toBe('review') // not waiting for a seat: parked as before
  })
})
