// ── Verifier-signal demonstration (ST1) ────────────────────────────────────
//
// Proves the deterministic floor end to end through the REAL code paths:
//   * the poller's session-end branch — `pollActiveSessions()` in poller-loop.ts,
//     the real poll loop (harness pattern from state-poller.jail-lifecycle.test.ts);
//   * the self-claim branch — `PATCH /api/objectives/:id/status` working→done on
//     the real objectives router.
// Both run the project's configured floor command as a REAL subprocess: the real
// `tsc` compiles a real project in the objective's worktree (`/tmp/cc-worktree-<id>`,
// which resolveFloorCwd picks for a create_pr card). Nothing in the floor's
// decision path is faked.
//
// What is asserted (each fails if the production behaviour regresses):
//   1. a deliberately broken build (TS2322) is auto-FAILED by the floor, and the
//      real compiler diagnostic is routed back to the worker as the follow-up;
//   2. the "floor caught a failure the LLM verdict would have passed" signal is
//      written by the production writers: an `objective_floor_runs` row with
//      outcome=fail + llm_would_have_run=1, and a `floor_caught_failure` milestone;
//   3. the LLM verdict CANNOT override a red floor: a pre-existing `pass` verdict
//      is overwritten to `fail`, the objective never advances, and the reviewer is
//      never spawned;
//   4. a green build passes through to the reviewer exactly as today;
//   5. the self-claim route blocks a red floor with 409 and leaves the card un-done.
//
// (N28, 29 Nov 2026 audit: the previous version hand-wrote the SQL the poller
// "would" write and asserted a local variable it had just computed, so a broken
// poller could not turn it red.)

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'module'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-floor-signal-'))
const JAIL_HOMES = path.join(DIR, 'jail-homes')
const TRANSCRIPTS = path.join(DIR, 'transcripts')
fs.mkdirSync(JAIL_HOMES, { recursive: true })
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
process.env.CC_JAIL_HOME_ROOT = JAIL_HOMES
process.env.TRANSCRIPT_DIR = TRANSCRIPTS
// SAFETY: a per-process temp DB, bound before db/index is imported.
process.env.DB_PATH = path.join(DIR, 'test.db')
process.env.JWT_SECRET = 'test-secret-floor-signal'
// A stray env flag on the runner must not arm the oracle / kill the floor here.
delete process.env.CC_KITCHEN_LOOP_ORACLE_GATE
delete process.env.CC_DETERMINISTIC_FLOOR_KILLED

// Resolve the real tsc the build uses. CI hoists `typescript` to app/node_modules.
// If it cannot be found the suite FAILS (see the first test) rather than skipping:
// a skipped verifier-signal suite is exactly the silent green this file exists to
// prevent.
function resolveTscBin(): string | null {
  try {
    return createRequire(import.meta.url).resolve('typescript/bin/tsc')
  } catch {
    return null
  }
}
const tscBin = resolveTscBin()
const FLOOR_CMD = `node ${tscBin} --noEmit -p .`

// No host tmux / gh / git: every shell-out fails fast, like a jail host — EXCEPT
// the floor's own check, which must really run. Only the exact configured floor
// command is passed through to the real execSync.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    execSync: vi.fn((cmd: unknown, opts?: unknown) => {
      if (cmd === FLOOR_CMD) return actual.execSync(cmd as string, opts as Parameters<typeof actual.execSync>[1])
      throw new Error('not available in test')
    }),
  }
})
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))

const followUps: Array<{ sid: string; message: string }> = []
const reviewerSpawns: number[] = []
vi.mock('./session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-manager.js')>()
  return {
    ...actual,
    handleSessionDeath: vi.fn(() => ({
      limitHit: false, spendCapHit: false, overloaded: false, turnsExhausted: false,
      authFailed: false, authReason: null, toolCalls: 1, accountId: null,
    })),
    startSession: vi.fn(async (o: { id: number }) => `cc-${o.id}-respawn`),
    spawnReviewerSession: vi.fn(async (o: { id: number }) => {
      reviewerSpawns.push(o.id)
      return `cc-review-${o.id}`
    }),
    sendFollowUp: vi.fn((sid: string, message: string) => {
      followUps.push({ sid, message })
      return `${sid}-followup`
    }),
    sweepOrphanWorkerTmux: vi.fn(),
  }
})
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))

const { initDb, getDb } = await import('../db/index.js')
const tmux = await import('./session-tmux.js')
const { pollActiveSessions } = await import('./poller-loop.js')
const { default: objectivesRouter } = await import('../routes/objectives.js')
const { default: express } = await import('express')
const { default: cookieParser } = await import('cookie-parser')
const { default: jwt } = await import('jsonwebtoken')

const PROJECT = 'floor-signal-demo'
const ADMIN_ID = 1
let nextId = 870_000_000 + (process.pid % 100_000) * 100
const worktrees: string[] = []
let server: http.Server
let baseUrl: string

// ── fixtures ──────────────────────────────────────────────────────────────────
const J = (o: unknown) => JSON.stringify(o)
const toolUse = J({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'index.ts' } }] } })
const resultOk = J({ type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 600_000, session_id: 's', uuid: 'r-1' })

function writeTranscript(sid: string) {
  const dir = path.join(JAIL_HOMES, sid, '.cc')
  fs.mkdirSync(dir, { recursive: true })
  const p = path.join(dir, `${sid}.jsonl`)
  fs.writeFileSync(p, [toolUse, resultOk].join('\n') + '\n')
  const canonical = path.join(TRANSCRIPTS, `${sid}.jsonl`)
  fs.rmSync(canonical, { force: true })
  fs.symlinkSync(p, canonical)
}

/** A real TypeScript project: broken assigns a string to a number (TS2322). */
function writeProject(dir: string, broken: boolean) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, files: ['index.ts'] }),
  )
  fs.writeFileSync(path.join(dir, 'index.ts'), broken ? 'export const n: number = "not a number"\n' : 'export const n: number = 42\n')
}

/**
 * Seed a `working` PR-mode objective whose worktree holds the project, with a
 * finished worker session (so the poller sees a session-end) and, optionally, a
 * pre-existing reviewer verdict.
 */
function seedWorking(opts: { broken: boolean; verdict?: 'pass' | null; withSession?: boolean }) {
  const id = nextId++
  const wt = `/tmp/cc-worktree-${id}`
  fs.rmSync(wt, { recursive: true, force: true })
  worktrees.push(wt)
  writeProject(wt, opts.broken)
  const sid = opts.withSession === false ? null : `cc-${id}-1`
  if (sid) writeTranscript(sid)
  getDb()
    .prepare(
      `INSERT INTO objectives (id, title, agent_context, workspace, created_by, status, session_id, type, project, create_pr, skip_ai_review, ai_review_verdict)
       VALUES (?, 'floor signal card', 'general', 'example', ?, 'working', ?, 'task', ?, 1, 0, ?)`,
    )
    .run(id, ADMIN_ID, sid, PROJECT, opts.verdict ?? null)
  return { id, sid, wt }
}

const objRow = (id: number) =>
  getDb().prepare('SELECT status, session_id, ai_review_verdict, ai_review_findings FROM objectives WHERE id = ?').get(id) as {
    status: string
    session_id: string | null
    ai_review_verdict: string | null
    ai_review_findings: string | null
  }
const floorRuns = (id: number) =>
  getDb()
    .prepare('SELECT outcome, passed, command, exit_code, failed_command, cwd, resolved_status, llm_would_have_run FROM objective_floor_runs WHERE objective_id = ? ORDER BY id')
    .all(id) as Array<{
      outcome: string
      passed: number
      command: string | null
      exit_code: number | null
      failed_command: string | null
      cwd: string
      resolved_status: string | null
      llm_would_have_run: number
    }>
const milestones = (id: number) =>
  (getDb().prepare("SELECT title, detail FROM activity_log WHERE objective_id = ? AND event_type = 'milestone' ORDER BY id").all(id) as Array<{
    title: string
    detail: string
  }>)

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN_ID)
  // Arm the floor for THIS project only (the per-project opt-in row) — the
  // global flag stays off, as in production pilots.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('deterministic_floor_enabled', '0')").run()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
    `floor_config:${PROJECT}`,
    JSON.stringify({ enabled: true, commands: [FLOOR_CMD] }),
  )
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('kitchen_loop_oracle_gate', '0')").run()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('outcome_verification_enabled', '0')").run()

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  await new Promise<void>(r => {
    server = app.listen(0, () => r())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(DIR, { recursive: true, force: true })
  for (const wt of worktrees) fs.rmSync(wt, { recursive: true, force: true })
})

beforeEach(() => {
  process.env.SESSION_ISOLATION = 'docker'
  // No jail is running → every seeded session reads as finished.
  tmux.__setJailPsRunnerForTests(() => '')
  tmux.resetTmuxListCache()
  followUps.length = 0
  reviewerSpawns.length = 0
  getDb().prepare("DELETE FROM objectives WHERE status IN ('working', 'review', 'ai_review')").run()
})
afterEach(() => {
  delete process.env.SESSION_ISOLATION
  tmux.__setJailPsRunnerForTests(null)
})

describe('VERIFIER SIGNAL — deterministic floor catches a real broken build', () => {
  it('the real tsc is available (a missing compiler must fail this suite, not skip it)', () => {
    expect(tscBin).toBeTruthy()
    expect(fs.existsSync(tscBin!)).toBe(true)
  })

  it('poller: BROKEN build → floor FAIL recorded as the verifier signal; worker bounced with the real TS error; reviewer never spawned', async () => {
    const { id, sid, wt } = seedWorking({ broken: true })

    await pollActiveSessions()

    // The production writer recorded the run: red, attributed to the real check,
    // and flagged as "an LLM reviewer would otherwise have judged this".
    const runs = floorRuns(id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      outcome: 'fail',
      passed: 0,
      command: FLOOR_CMD,
      failed_command: FLOOR_CMD,
      cwd: wt,
      resolved_status: 'ai_review',
      llm_would_have_run: 1,
    })
    expect(runs[0].exit_code).not.toBe(0)
    expect(runs[0].exit_code).not.toBeNull()

    // THE SIGNAL: the floor_caught_failure milestone, written by the poller.
    const caught = milestones(id).filter(m => m.title === 'floor_caught_failure')
    expect(caught).toHaveLength(1)
    expect(caught[0].detail).toContain('reached the LLM reviewer')
    const catchCount = (getDb().prepare("SELECT COUNT(*) AS n FROM activity_log WHERE title = 'floor_caught_failure'").get() as { n: number }).n
    expect(catchCount).toBeGreaterThan(0)

    // The real compiler diagnostic is routed back to the worker.
    expect(followUps).toHaveLength(1)
    expect(followUps[0].sid).toBe(sid)
    expect(followUps[0].message).toContain('Deterministic Floor — FAILED')
    expect(followUps[0].message).toMatch(/error TS2322/)

    const r = objRow(id)
    expect(r.status).toBe('working') // bounced back to the worker, not advanced
    expect(r.session_id).toBe(`${sid}-followup`)
    expect(r.ai_review_verdict).toBe('fail')
    expect(r.ai_review_findings).toMatch(/error TS2322/)
    expect(reviewerSpawns).toEqual([]) // the LLM reviewer was never reached
  })

  it('poller: an existing LLM PASS verdict cannot override a red floor', async () => {
    // A worker resurrected after an optimistic reviewer pass: without the floor
    // the churn guard would forward this straight to done on the stale pass.
    const { id } = seedWorking({ broken: true, verdict: 'pass' })

    await pollActiveSessions()

    const r = objRow(id)
    expect(r.ai_review_verdict).toBe('fail')
    expect(r.status).not.toBe('done')
    expect(r.status).toBe('working')
    expect(floorRuns(id).map(x => x.outcome)).toEqual(['fail'])
    expect(milestones(id).map(m => m.title)).toContain('floor_caught_failure')
    expect(reviewerSpawns).toEqual([])
  })

  it('poller: GREEN build → floor PASS, passes through to the LLM reviewer as today', async () => {
    const { id } = seedWorking({ broken: false })

    await pollActiveSessions()

    const runs = floorRuns(id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ outcome: 'pass', passed: 1, exit_code: 0, failed_command: null, resolved_status: 'ai_review' })
    const titles = milestones(id).map(m => m.title)
    expect(titles).toContain('floor_pass')
    expect(titles).not.toContain('floor_caught_failure')
    expect(followUps).toEqual([])
    expect(reviewerSpawns).toEqual([id])
    expect(objRow(id).status).toBe('ai_review')
  })

  it('self-claim route: BROKEN build → 409, objective not done, verdict forced to fail with the real TS error', async () => {
    const { id, wt } = seedWorking({ broken: true, verdict: 'pass', withSession: false })
    const token = jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

    const res = await fetch(`${baseUrl}/api/objectives/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: `token=${token}` },
      body: JSON.stringify({ status: 'done' }),
    })
    const body = (await res.json()) as { error?: string; floor?: { failedCommand?: string; findings?: string } }

    expect(res.status).toBe(409)
    expect(body.floor?.failedCommand).toBe(FLOOR_CMD)
    expect(body.floor?.findings).toMatch(/error TS2322/)
    const r = objRow(id)
    expect(r.status).toBe('review') // no live session → parked for a human, NOT done
    expect(r.ai_review_verdict).toBe('fail')
    expect(floorRuns(id)).toEqual([
      expect.objectContaining({ outcome: 'fail', cwd: wt, resolved_status: 'done', llm_would_have_run: 0 }),
    ])
    expect(milestones(id).map(m => m.title)).toContain('floor_caught_failure')
  })
})
