/**
 * obj 902955 — L-13 test card #902936 sat in queue for ~12 hours despite
 * carrying a bot-set 5-minute ceiling well inside the admin's 30-minute cap
 * (obj 902644 / PR 1141). No per-card run-limit decision was raised (that part
 * of L-13 is fixed), yet the card still never started by itself.
 *
 * Root cause: `decideBotJobStart` (what `create_objective` / `createBotJob`
 * uses to tell a bot "cleared to start") only ever checked the job-accounting
 * CEILING. It never checked whether the workspace is actually in
 * `settings.queue_autostart_workspaces` — the thing that governs whether the
 * SEPARATE `queue_autostart` sweep (services/queue-autostart.ts) will ever
 * even look at the card. A ceiling only tells the RUNNER when to stop a job
 * that is already running; it says nothing about whether anything starts it.
 * So a workspace with a perfectly good ceiling, but with queue auto-start
 * simply never switched on, was told "cleared to start" (`allowed: true`) and
 * then the card sat in queue forever — exactly card #902936's symptom.
 *
 * This suite pins the two terminal states of the combined gate:
 *   - ceiling present, queue auto-start OFF for the workspace → NOT allowed,
 *     with a reason that names the workspace and the exact admin page.
 *   - ceiling present, queue auto-start ON for the workspace  → allowed, byte-
 *     identical to the pre-existing ceiling-only verdict otherwise.
 * It fails before the fix (both would report `allowed: true`) and passes
 * after it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-job-start-qas-gate-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902955'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
process.env.KNOWLEDGE_BASE_DIR = path.join(TMP, 'kb')

const { getDb, initDb } = await import('../../db/index.js')
const { decideBotJobStart } = await import('./bot-job-start.js')
const { setObjectiveCeiling } = await import('../job-accounting.js')
const { setQueueAutostartWorkspace } = await import('../../lib/queue-autostart.js')

const WS = 'your-org'
const MIN = 60 * 1000

beforeAll(() => {
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

let objId = 900000
function nextCard(): number {
  const db = getDb()
  const id = ++objId
  db.prepare(
    `INSERT INTO objectives (id, title, description, agent_context, workspace, category, depth, type, status, origin)
     VALUES (?, 'queue autostart gate test card', '', 'gtm-engineer', ?, 'general', 0, 'task', 'queue', 'agent_chat')`,
  ).run(id, WS)
  return id
}

beforeEach(() => {
  getDb()
    .prepare("DELETE FROM settings WHERE key LIKE 'job_cost_ceiling_usd%' OR key LIKE 'job_wallclock_ceiling_ms%' OR key LIKE 'job_ceiling_policy%' OR key = 'job_ceiling_guard_enabled' OR key = 'queue_autostart_workspaces' OR key LIKE 'queue_autostart_enabled_at:%'")
    .run()
})

describe('decideBotJobStart also gates on queue-autostart workspace enablement (obj 902955)', () => {
  it('a finite ceiling ALONE is not enough — a workspace with queue auto-start OFF is refused, not "cleared to start"', () => {
    const id = nextCard()
    setObjectiveCeiling(getDb(), id, { wallclockMs: 5 * MIN })
    // Deliberately never switched on for WS.
    const r = decideBotJobStart(getDb(), { objectiveId: id, workspace: WS })
    expect(r.allowed).toBe(false)
    expect(r.mode).toBe('manual')
    expect(r.code).toBe('queue_autostart_disabled')
    expect(r.reason).toMatch(/queue auto-start is OFF/i)
    expect(r.reason).toContain(WS)
    expect(r.reason).toMatch(/Workflows > Runs > Queue auto-start/)
    // The ceiling itself was real — this is not an "auto_start_no_ceiling" refusal.
    expect(r.ceiling?.wallclockMs).toBe(5 * MIN)
  })

  it('the same ceiling, same card, with the workspace switched ON — cleared to start', () => {
    const id = nextCard()
    setObjectiveCeiling(getDb(), id, { wallclockMs: 5 * MIN })
    setQueueAutostartWorkspace(getDb(), WS, true)
    const r = decideBotJobStart(getDb(), { objectiveId: id, workspace: WS })
    expect(r.allowed).toBe(true)
    expect(r.mode).toBe('auto')
    expect(r.code).toBe('ok')
    expect(r.ceiling?.wallclockMs).toBe(5 * MIN)
  })

  it('no ceiling at all still reports the ceiling refusal first — the queue-autostart check never masks it', () => {
    const id = nextCard()
    // No ceiling, workspace ALSO not enabled: the ceiling problem is still the
    // one reported, because a person fixing it first is the more useful order
    // (a ceiling is the thing a BOT can set itself; the workspace toggle is not).
    const r = decideBotJobStart(getDb(), { objectiveId: id, workspace: WS })
    expect(r.allowed).toBe(false)
    expect(r.code).toBe('auto_start_no_ceiling')
  })

  it('no ceiling at all, but queue auto-start IS on — still refused for the ceiling, not auto-started unbudgeted', () => {
    const id = nextCard()
    setQueueAutostartWorkspace(getDb(), WS, true)
    const r = decideBotJobStart(getDb(), { objectiveId: id, workspace: WS })
    expect(r.allowed).toBe(false)
    expect(r.code).toBe('auto_start_no_ceiling')
  })
})
