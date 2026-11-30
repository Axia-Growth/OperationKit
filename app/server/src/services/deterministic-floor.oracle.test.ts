// ── Oracle hard merge gate (obj 700316, Stage-C enforcement) ────────────────
//
// These tests drive the two REAL entry points into the gate — the self-claim
// route (`PATCH /api/objectives/:id/status` working→done on the real objectives
// router) and the poller's session-end branch (`pollActiveSessions()`, harness
// pattern from state-poller.jail-lifecycle.test.ts) — against a real SQLite DB, and let
// the gate execute ORACLE_COMMAND as a REAL subprocess (the default execRunner,
// no injected runner) inside the objective's real worktree dir
// (`/tmp/cc-worktree-<id>`, which resolveFloorCwd picks for a create_pr card).
// The only thing stubbed is the oracle script itself: the worktree holds a tiny
// `spec/cc-oracle.mjs` that prints a verdict and exits 0 (GREEN) or 1 (RED),
// which is exactly the exit-code contract the real oracle has (see the last test).
//
// So each assertion below fails if the production behaviour breaks — e.g. the
// route stops calling the gate, the scope guard or flag check is dropped, the
// exit-code classification changes, the 409 / bounce-to-review is removed, or
// the oracle moves without ORACLE_COMMAND following it. (N27, 29 Nov 2026 audit:
// the previous version only fed canned results through a fake runner.)
//
// Invariants proven:
//   1. flag OFF → the oracle never runs, completion is unchanged.
//   2. flag ON + operationkit + RED oracle → route: 409, objective NOT done;
//      poller: worker bounced, reviewer never spawned; verdict forced to fail
//      with the oracle's real output, milestone recorded.
//   3. flag ON + any other project → oracle never runs (blast-radius isolation).
//   4. flag ON + operationkit + GREEN oracle → completes to done.
//   5. oracle infra error (node not on PATH → exit 127) → fail-safe-OPEN.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// The route/poller module graph imports the terminal layer, which loads the
// node-pty native addon. Nothing here spawns a terminal, so stub the addon.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

// No host tmux / gh / git: every shell-out fails fast, like a jail host — EXCEPT
// the oracle invocation itself, which must really run. Only the literal command
// the real oracle is run with is passed through (if ORACLE_COMMAND drifts from
// it, the gate fails open and the RED-blocks tests go red).
const REAL_ORACLE_INVOCATION = 'node spec/cc-oracle.mjs --json'
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    execSync: vi.fn((cmd: unknown, opts?: unknown) => {
      if (cmd === REAL_ORACLE_INVOCATION) return actual.execSync(cmd as string, opts as Parameters<typeof actual.execSync>[1])
      throw new Error('not available in test')
    }),
  }
})
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))

// The poller's session side effects are recorded instead of performed.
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

// SAFETY: bind the DB to a per-process temp FILE before importing db/index (read
// at module load), so this suite never touches a live board DB.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-oracle-gate-'))
const JAIL_HOMES = path.join(DIR, 'jail-homes')
const TRANSCRIPTS = path.join(DIR, 'transcripts')
fs.mkdirSync(JAIL_HOMES, { recursive: true })
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
process.env.CC_JAIL_HOME_ROOT = JAIL_HOMES
process.env.TRANSCRIPT_DIR = TRANSCRIPTS
const TMP_DB = path.join(DIR, 'test.db')
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-oracle-gate'
// A stray env flag on the runner must not decide the flag-OFF cases.
delete process.env.CC_KITCHEN_LOOP_ORACLE_GATE

const { initDb, getDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('../routes/objectives.js')
const tmux = await import('./session-tmux.js')
const { pollActiveSessions } = await import('./poller-loop.js')
const {
  isOracleGateEnabled,
  isCommandCenterTarget,
  isOracleGateActiveForObjective,
  evaluateOracleGate,
  runFloor,
  COMMAND_CENTER_PROJECT,
  ORACLE_COMMAND,
} = await import('./deterministic-floor.js')

const ADMIN_ID = 1
const WS = 'operationkit'
// High, process-unique ids so `/tmp/cc-worktree-<id>` cannot collide with a
// real worktree or a parallel run.
let nextId = 880_000_000 + (process.pid % 100_000) * 100
const worktrees: string[] = []
let server: http.Server
let baseUrl: string

const token = () =>
  jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function patchStatus(id: number, status: string) {
  const res = await fetch(`${baseUrl}/api/objectives/${id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: `token=${token()}` },
    body: JSON.stringify({ status }),
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}

function setFlag(on: boolean) {
  getDb()
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('kitchen_loop_oracle_gate', ?)")
    .run(on ? '1' : '0')
}

type OracleStub = 'green' | 'red' | 'none'

/**
 * Seed a `working` PR-mode objective whose worktree holds a stub oracle. The stub
 * touches `ran.marker` so a test can prove whether the oracle actually executed.
 */
function seedObjective(project: string | null, stub: OracleStub, opts: { withSession?: boolean } = {}) {
  const id = nextId++
  const wt = `/tmp/cc-worktree-${id}`
  fs.rmSync(wt, { recursive: true, force: true })
  fs.mkdirSync(path.join(wt, 'spec'), { recursive: true })
  worktrees.push(wt)
  const marker = path.join(wt, 'ran.marker')
  if (stub !== 'none') {
    const exitCode = stub === 'green' ? 0 : 1
    const verdict = stub === 'green' ? 'GREEN' : 'RED'
    fs.writeFileSync(
      path.join(wt, 'spec', 'cc-oracle.mjs'),
      [
        "import fs from 'fs'",
        `fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' '))`,
        `console.log(JSON.stringify({ verdict: '${verdict}', checks: [{ id: 'stub-check', ok: ${exitCode === 0} }] }))`,
        exitCode ? "console.error('verdict: RED (regressed) — stub-check FAILED')" : '',
        `process.exit(${exitCode})`,
      ].join('\n'),
    )
  }
  // A finished worker session (for the poller path): a transcript with one tool
  // call and a success result, and no jail running it.
  const sid = opts.withSession ? `cc-${id}-1` : null
  if (sid) {
    const J = (o: unknown) => JSON.stringify(o)
    const dir = path.join(JAIL_HOMES, sid, '.cc')
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, `${sid}.jsonl`)
    fs.writeFileSync(p, [
      J({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'x.ts' } }] } }),
      J({ type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 600_000, session_id: 's', uuid: 'r-1' }),
    ].join('\n') + '\n')
    fs.symlinkSync(p, path.join(TRANSCRIPTS, `${sid}.jsonl`))
  }
  // Route-path cards carry a stale reviewer PASS (proves it cannot survive a red
  // oracle); poller-path cards have none so the normal reviewer route applies.
  getDb()
    .prepare(
      `INSERT INTO objectives (id, title, agent_context, workspace, created_by, status, session_id, type, project, create_pr, skip_ai_review, ai_review_verdict)
       VALUES (?, 'oracle gate test', 'cto', ?, ?, 'working', ?, 'task', ?, 1, 0, ?)`,
    )
    .run(id, WS, ADMIN_ID, sid, project, sid ? null : 'pass')
  return { id, wt, marker, sid }
}

const row = (id: number) =>
  getDb().prepare('SELECT status, ai_review_verdict, ai_review_findings FROM objectives WHERE id = ?').get(id) as {
    status: string
    ai_review_verdict: string | null
    ai_review_findings: string | null
  }
const milestones = (id: number) =>
  (getDb().prepare("SELECT title FROM activity_log WHERE objective_id = ? AND event_type = 'milestone'").all(id) as {
    title: string
  }[]).map(r => r.title)

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN_ID)
  // Isolate the oracle gate: no code floor / outcome gate on these objectives.
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('deterministic_floor_enabled', '0')").run()
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('outcome_verification_enabled', '0')").run()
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
  setFlag(false)
  process.env.SESSION_ISOLATION = 'docker'
  // No jail is running → every seeded session reads as finished.
  tmux.__setJailPsRunnerForTests(() => '')
  tmux.resetTmuxListCache()
  followUps.length = 0
  reviewerSpawns.length = 0
  // Only the current test's cards are live for the poller.
  getDb().prepare("UPDATE objectives SET status = 'done', session_id = NULL WHERE status IN ('working', 'review')").run()
})
afterEach(() => {
  delete process.env.SESSION_ISOLATION
  tmux.__setJailPsRunnerForTests(null)
})

// ── Flag + scope predicates (pure functions on a real settings table) ─────────
describe('oracle gate flag + scope guard', () => {
  function freshDb() {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    return db
  }

  it('flag OFF by default (no row, no env); ON via settings row or env', () => {
    expect(isOracleGateEnabled(freshDb(), {})).toBe(false)
    const db = freshDb()
    db.prepare("INSERT INTO settings (key, value) VALUES ('kitchen_loop_oracle_gate', '1')").run()
    expect(isOracleGateEnabled(db, {})).toBe(true)
    expect(isOracleGateEnabled(freshDb(), { CC_KITCHEN_LOOP_ORACLE_GATE: 'true' })).toBe(true)
  })

  it('scope guard matches ONLY operationkit', () => {
    expect(COMMAND_CENTER_PROJECT).toBe('operationkit')
    expect(isCommandCenterTarget('operationkit')).toBe(true)
    for (const other of ['example-platform', 'OperationKit', 'operationkit-dev', '', null, undefined]) {
      expect(isCommandCenterTarget(other)).toBe(false)
    }
    const db = freshDb()
    db.prepare("INSERT INTO settings (key, value) VALUES ('kitchen_loop_oracle_gate', '1')").run()
    expect(isOracleGateActiveForObjective(db, { project: 'operationkit' }, {})).toBe(true)
    expect(isOracleGateActiveForObjective(db, { project: 'example-platform' }, {})).toBe(false)
  })
})

// ── The real self-claim route, with the oracle executed as a real subprocess ──
describe('working→done self-claim runs the real oracle gate', () => {
  it('[oracle-gate-blocks-red] flag ON + operationkit + RED oracle → 409, not done, verdict forced to fail', async () => {
    setFlag(true)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'red')

    const res = await patchStatus(id, 'done')

    expect(res.status).toBe(409)
    expect(res.json.error).toMatch(/Regression oracle non-GREEN/)
    // The oracle really ran, with the flags ORACLE_COMMAND passes.
    expect(fs.readFileSync(marker, 'utf8')).toBe('--json')
    // The worker follow-up carries the oracle's real output.
    expect(res.json.oracle.findings).toContain('Regression Oracle — FAILED')
    expect(res.json.oracle.findings).toContain('stub-check FAILED')

    const r = row(id)
    expect(r.status).toBe('review') // no live session → parked for a human, NOT done
    expect(r.ai_review_verdict).toBe('fail') // the seeded 'pass' cannot survive a red oracle
    expect(r.ai_review_findings).toContain('stub-check FAILED')
    expect(milestones(id)).toContain('oracle_caught_regression')
  })

  it('flag ON + operationkit + GREEN oracle → completes to done', async () => {
    setFlag(true)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'green')

    const res = await patchStatus(id, 'done')

    expect(res.status).toBe(200)
    expect(fs.existsSync(marker)).toBe(true)
    expect(row(id).status).toBe('done')
    expect(milestones(id)).toContain('oracle_pass')
    expect(milestones(id)).not.toContain('oracle_caught_regression')
  })

  it('[oracle-gate-off-unchanged] flag OFF → a RED oracle never runs and completion is unchanged', async () => {
    setFlag(false)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'red')

    const res = await patchStatus(id, 'done')

    expect(res.status).toBe(200)
    expect(fs.existsSync(marker)).toBe(false)
    expect(row(id).status).toBe('done')
    expect(milestones(id).filter(t => t.startsWith('oracle_'))).toEqual([])
  })

  it('[oracle-gate-scope-isolation] flag ON → a RED oracle is never run for any other project', async () => {
    setFlag(true)
    for (const other of ['example-platform', null]) {
      const { id, marker } = seedObjective(other, 'red')
      const res = await patchStatus(id, 'done')
      expect(res.status).toBe(200)
      expect(fs.existsSync(marker)).toBe(false)
      expect(row(id).status).toBe('done')
      expect(milestones(id).filter(t => t.startsWith('oracle_'))).toEqual([])
    }
  })

  it('oracle infra error (node not on PATH → exit 127) → fail-safe-OPEN, completes to done', async () => {
    setFlag(true)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'red')
    const savedPath = process.env.PATH
    process.env.PATH = '/nonexistent-cc-oracle-test-path'
    let res: Awaited<ReturnType<typeof patchStatus>>
    try {
      res = await patchStatus(id, 'done')
    } finally {
      process.env.PATH = savedPath
    }

    expect(res.status).toBe(200)
    expect(fs.existsSync(marker)).toBe(false) // the RED stub could not run
    expect(row(id).status).toBe('done')
    expect(milestones(id)).toContain('oracle_open')
  })
})

// ── The real poll loop: a worker session ending runs the oracle gate ─────────
describe('poller session-end runs the real oracle gate', () => {
  it('flag ON + operationkit + RED oracle → worker bounced with the oracle output; reviewer never spawned', async () => {
    setFlag(true)
    const { id, sid, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'red', { withSession: true })

    await pollActiveSessions()

    expect(fs.readFileSync(marker, 'utf8')).toBe('--json')
    expect(followUps).toHaveLength(1)
    expect(followUps[0].sid).toBe(sid)
    expect(followUps[0].message).toContain('Regression Oracle — FAILED')
    expect(followUps[0].message).toContain('stub-check FAILED')
    const r = row(id)
    expect(r.status).toBe('working') // bounced back to the worker
    expect(r.ai_review_verdict).toBe('fail')
    expect(milestones(id)).toContain('oracle_caught_regression')
    expect(reviewerSpawns).toEqual([]) // the LLM reviewer was never reached
  })

  it('flag ON + operationkit + GREEN oracle → proceeds to the LLM reviewer', async () => {
    setFlag(true)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'green', { withSession: true })

    await pollActiveSessions()

    expect(fs.existsSync(marker)).toBe(true)
    expect(followUps).toEqual([])
    expect(reviewerSpawns).toEqual([id])
    expect(row(id).status).toBe('ai_review')
    expect(milestones(id)).toContain('oracle_pass')
  })

  it('flag OFF → a RED oracle never runs; the card proceeds to the reviewer as today', async () => {
    setFlag(false)
    const { id, marker } = seedObjective(COMMAND_CENTER_PROJECT, 'red', { withSession: true })

    await pollActiveSessions()

    expect(fs.existsSync(marker)).toBe(false)
    expect(reviewerSpawns).toEqual([id])
    expect(row(id).status).toBe('ai_review')
    expect(milestones(id).filter(t => t.startsWith('oracle_'))).toEqual([])
  })

  it('flag ON + another project → a RED oracle never runs', async () => {
    setFlag(true)
    const { id, marker } = seedObjective('example-platform', 'red', { withSession: true })

    await pollActiveSessions()

    expect(fs.existsSync(marker)).toBe(false)
    expect(reviewerSpawns).toEqual([id])
    expect(milestones(id).filter(t => t.startsWith('oracle_'))).toEqual([])
  })
})

// ── evaluateOracleGate with the real execRunner (no fake runner) ──────────────
describe('evaluateOracleGate with real subprocesses', () => {
  it('an oracle that hangs past the timeout fails OPEN instead of blocking', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-oracle-hang-'))
    worktrees.push(dir)
    fs.mkdirSync(path.join(dir, 'spec'))
    fs.writeFileSync(path.join(dir, 'spec', 'cc-oracle.mjs'), 'setTimeout(() => process.exit(1), 30000)\n')
    const m: string[] = []
    const decision = evaluateOracleGate({
      resolveCwd: () => dir,
      run: (cfg, cwd) => runFloor(cfg, cwd),
      logMilestone: t => m.push(t),
      timeoutMs: 1500,
    })
    expect(decision.action).toBe('proceed')
    if (decision.action === 'proceed') expect(decision.reason).toBe('open')
    expect(m).toContain('oracle_open')
  })
})

// ── ORACLE_COMMAND must point at the real oracle and match its exit contract ──
describe('ORACLE_COMMAND targets the real regression oracle', () => {
  it('the script ORACLE_COMMAND runs exists in the repo, accepts --json, and exits 0 iff every check passes', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
    const [bin, script, ...args] = ORACLE_COMMAND.split(/\s+/)
    expect(bin).toBe('node')
    expect(args).toContain('--json')
    const src = fs.readFileSync(path.join(repoRoot, script), 'utf8')
    expect(src).toMatch(/process\.argv\.includes\('--json'\)/)
    // The gate keys on the exit code alone; this is the contract it relies on.
    expect(src).toMatch(/process\.exit\(\s*fails\.length === 0 \? 0 : 1\s*\)/)
  })
})
