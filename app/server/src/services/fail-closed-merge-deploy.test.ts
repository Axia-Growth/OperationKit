/**
 * Audit 29 Nov 2026 (N9, N11, N29) — auto-merge and auto-deploy FAIL CLOSED.
 *
 *  - N29: triggerAutoDeploy never reports "triggered" for a self-deploy script
 *    that is not there (it is stripped from the public/sync tree), and never
 *    spawns without it.
 *  - N11: a deploy-lock error or an unreadable deploy check means NO deploy.
 *  - N9:  any error reading an auto-merge gate input means NO merge; a merge
 *    GitHub refused is reported as not merged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fail-closed-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')

const { triggerAutoDeploy, selfDeployScriptProblem } = await import('./auto-deploy.js')
const { decideMergeAutoDeploy, findGrantMerge } = await import('./merge-deploy-gate.js')
const { isCodeHealthPr, isCodeHealthCard, isCodeHealthCardStrict } = await import('./code-health.js')
const { evaluateAutoMerge, githubRepoFor } = await import('./auto-merge.js')
const { buildGateHoldNote, recordGateHold } = await import('./deterministic-floor.js')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

/** A db whose every query throws (locked / corrupt / schema missing). */
const brokenDb = { prepare: () => { throw new Error('database is locked') } } as Loose

// ── N29 / N11: triggerAutoDeploy ─────────────────────────────────────────────

describe('triggerAutoDeploy — fails closed', () => {
  let dir: string
  let script: string
  let lock: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(TMP, 'deploy-'))
    script = path.join(dir, 'self-deploy.sh')
    lock = path.join(dir, 'auto-deploy.lock')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  it('missing self-deploy.sh → NOT triggered (script-missing), nothing spawned, no lock written', () => {
    const spawnDeploy = vi.fn()
    const r = triggerAutoDeploy('PR #1 merged to main', Date.now(), { scriptPath: script, lockPath: lock, spawnDeploy })
    expect(r).toMatchObject({ triggered: false, reason: 'script-missing' })
    expect(r.detail).toContain('does not exist')
    expect(spawnDeploy).not.toHaveBeenCalled()
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('script path is a directory → NOT triggered', () => {
    fs.mkdirSync(script)
    const spawnDeploy = vi.fn()
    const r = triggerAutoDeploy('x', Date.now(), { scriptPath: script, lockPath: lock, spawnDeploy })
    expect(r.reason).toBe('script-missing')
    expect(spawnDeploy).not.toHaveBeenCalled()
  })

  it('script present, no lock yet → triggered, spawns that script, writes the lock', () => {
    fs.writeFileSync(script, '#!/bin/bash\nexit 0\n')
    const spawnDeploy = vi.fn()
    const r = triggerAutoDeploy('PR #2 merged', Date.now(), { scriptPath: script, lockPath: lock, repoDir: dir, spawnDeploy })
    expect(r).toEqual({ triggered: true, reason: 'triggered' })
    expect(spawnDeploy).toHaveBeenCalledWith(script, dir)
    expect(fs.readFileSync(lock, 'utf8')).toContain('PR #2 merged')
  })

  it('a fresh lock still debounces', () => {
    fs.writeFileSync(script, '#!/bin/bash\n')
    fs.writeFileSync(lock, 'x')
    const spawnDeploy = vi.fn()
    expect(triggerAutoDeploy('x', Date.now(), { scriptPath: script, lockPath: lock, spawnDeploy }).reason).toBe('debounced')
    expect(spawnDeploy).not.toHaveBeenCalled()
  })

  it('lock unreadable for a reason other than "not there" → NOT triggered (lock-unreadable)', () => {
    fs.writeFileSync(script, '#!/bin/bash\n')
    const notADir = path.join(dir, 'plain-file')
    fs.writeFileSync(notADir, 'x')
    const spawnDeploy = vi.fn()
    const r = triggerAutoDeploy('x', Date.now(), { scriptPath: script, lockPath: path.join(notADir, 'lock'), spawnDeploy })
    expect(r.reason).toBe('lock-unreadable')
    expect(spawnDeploy).not.toHaveBeenCalled()
  })

  it('lock cannot be written (debounce would be lost) → NOT triggered (lock-write-failed)', () => {
    fs.writeFileSync(script, '#!/bin/bash\n')
    const spawnDeploy = vi.fn()
    const r = triggerAutoDeploy('x', Date.now(), { scriptPath: script, lockPath: path.join(dir, 'no-such-dir', 'lock'), spawnDeploy })
    expect(r.reason).toBe('lock-write-failed')
    expect(spawnDeploy).not.toHaveBeenCalled()
  })

  it('spawn throws → NOT triggered (spawn-error)', () => {
    fs.writeFileSync(script, '#!/bin/bash\n')
    const r = triggerAutoDeploy('x', Date.now(), {
      scriptPath: script, lockPath: lock, spawnDeploy: () => { throw new Error('EAGAIN') },
    })
    expect(r).toMatchObject({ triggered: false, reason: 'spawn-error', detail: 'EAGAIN' })
  })

  it('selfDeployScriptProblem: null for a readable file, a reason otherwise', () => {
    expect(selfDeployScriptProblem(script)).toMatch(/does not exist/)
    fs.writeFileSync(script, '#!/bin/bash\n')
    expect(selfDeployScriptProblem(script)).toBeNull()
  })
})

// ── N11: the merge → deploy decision ─────────────────────────────────────────

describe('decideMergeAutoDeploy — an unreadable check is "do not deploy"', () => {
  it('production-issue lookup throws → deploy:false, lookup_error', () => {
    const d = decideMergeAutoDeploy(brokenDb, 'acme/app', 7)
    expect(d).toMatchObject({ deploy: false, reason: 'lookup_error' })
    if (d.reason === 'lookup_error') expect(d.detail).toMatch(/production-issue lookup failed: database is locked/)
  })

  it('grant-merge audit lookup throws → deploy:false, lookup_error (was: "not a grant merge" → deploy)', () => {
    // objectives query works (no production-issue card); delegation_audit is unreadable.
    const db = {
      prepare: (sql: string) => {
        if (/FROM objectives/.test(sql)) return { all: () => [] }
        throw new Error('no such table: delegation_audit')
      },
    } as Loose
    const d = decideMergeAutoDeploy(db, 'acme/app', 8)
    expect(d).toMatchObject({ deploy: false, reason: 'lookup_error' })
    if (d.reason === 'lookup_error') expect(d.detail).toMatch(/grant-merge lookup failed/)
  })

  it('a readable db with nothing on record still deploys as before', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE objectives (id INTEGER PRIMARY KEY, origin TEXT, deleted_at TEXT, pr_number INTEGER, pr_url TEXT);
             CREATE TABLE delegation_audit (id INTEGER PRIMARY KEY, event TEXT, action TEXT, grant_id INTEGER, objective_id INTEGER, reason TEXT);`)
    expect(decideMergeAutoDeploy(db as Loose, 'acme/app', 9)).toEqual({ deploy: true, reason: 'not_grant_merge' })
  })

  it('findGrantMerge throws on an unreadable audit table (read-only callers catch it)', () => {
    expect(() => findGrantMerge(brokenDb, 'acme/app', 10)).toThrow(/delegation_audit unreadable/)
  })

  it('isCodeHealthPr throws instead of answering "not code-health"', () => {
    expect(() => isCodeHealthPr(brokenDb, 'acme/app', 11)).toThrow(/database is locked/)
  })

  it('isCodeHealthCard stays lenient for display; the strict variant throws', () => {
    expect(isCodeHealthCard({ routine_id: 5 } as Loose, brokenDb)).toBe(false)
    expect(() => isCodeHealthCardStrict({ routine_id: 5 } as Loose, brokenDb)).toThrow()
  })
})

// ── N9: auto-merge ───────────────────────────────────────────────────────────

describe('evaluateAutoMerge — any gate error skips the merge', () => {
  const obj = (p: Partial<Objective> = {}): Objective =>
    ({ id: 1, title: 'Tidy logs', description: '', type: 'task', project: 'acme/app', pr_number: 42, workspace: 'w', ...p }) as Objective

  const greenDeps = () => ({
    repoFor: () => 'acme/app',
    isEnabled: () => true,
    prUnsafe: vi.fn(async () => false),
    isCodeHealthCard: () => false,
    readPrSize: vi.fn(async () => null),
    merge: vi.fn(async () => {}),
    log: vi.fn(),
  })

  it('all green + switch on → merges (baseline)', async () => {
    const d = greenDeps()
    const r = await evaluateAutoMerge(obj(), 'pass', true, d)
    expect(r.action).toBe('merge')
    expect(d.merge).toHaveBeenCalledWith(42, 'acme/app')
  })

  it('repo lookup throws → skip, no merge (was: fall back to HARNESS_REPO)', async () => {
    const d = { ...greenDeps(), repoFor: () => { throw new Error('repo lookup for project "x" failed: locked') } }
    const r = await evaluateAutoMerge(obj(), 'pass', true, d)
    expect(r.action).toBe('skip')
    expect(r.reason).toMatch(/could not be read.*repo lookup/)
    expect(d.merge).not.toHaveBeenCalled()
  })

  it('code-health routine unreadable → skip, no merge (was: treated as not code-health)', async () => {
    const d = { ...greenDeps(), isCodeHealthCard: () => { throw new Error('no such table: routines') } }
    const r = await evaluateAutoMerge(obj({ routine_id: 3 } as Loose), 'pass', true, d)
    expect(r.action).toBe('skip')
    expect(d.merge).not.toHaveBeenCalled()
  })

  it('merge-state read throws → skip, no merge', async () => {
    const d = { ...greenDeps(), prUnsafe: vi.fn(async () => { throw new Error('gh exploded') }) }
    const r = await evaluateAutoMerge(obj(), 'pass', true, d)
    expect(r.action).toBe('skip')
    expect(d.merge).not.toHaveBeenCalled()
  })

  it('merge-state unreadable (prUnsafe → true) → skip', async () => {
    const d = { ...greenDeps(), prUnsafe: vi.fn(async () => true) }
    expect((await evaluateAutoMerge(obj(), 'pass', true, d)).action).toBe('skip')
    expect(d.merge).not.toHaveBeenCalled()
  })

  it('GitHub refuses the merge → reported as skip "merge failed", not as merged', async () => {
    const d = { ...greenDeps(), merge: vi.fn(async () => { throw new Error('Pull request is not mergeable') }) }
    const r = await evaluateAutoMerge(obj(), 'pass', true, d)
    expect(r.action).toBe('skip')
    expect(r.reason).toMatch(/merge failed: Pull request is not mergeable/)
    expect(d.log).toHaveBeenCalledWith(expect.anything(), r, expect.stringMatching(/MERGE FAILED/))
  })

  it('no repo resolved → skip, no merge', async () => {
    const d = { ...greenDeps(), repoFor: () => '' }
    const r = await evaluateAutoMerge(obj(), 'pass', true, d)
    expect(r.action).toBe('skip')
    expect(d.merge).not.toHaveBeenCalled()
  })

  it('githubRepoFor throws on a db error instead of falling back to the harness repo', () => {
    expect(() => githubRepoFor({ project: 'widget' } as Loose, brokenDb)).toThrow(/repo lookup for project "widget" failed/)
    expect(githubRepoFor({ project: 'acme/widget' } as Loose, brokenDb)).toBe('acme/widget')
  })
})

// ── N12 helper: the hold record ──────────────────────────────────────────────

describe('recordGateHold', () => {
  it('parks the reason on the card as verdict blocked + findings', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE objectives (id INTEGER PRIMARY KEY, ai_review_verdict TEXT, ai_review_findings TEXT, updated_at TEXT)`)
    db.prepare('INSERT INTO objectives (id) VALUES (1)').run()
    const note = recordGateHold(db as Loose, 1, 'Deterministic floor', 'timeout after 600s')
    expect(note).toBe(buildGateHoldNote('Deterministic floor', 'timeout after 600s'))
    expect(note).toMatch(/never counts as a pass/)
    const row = db.prepare('SELECT ai_review_verdict, ai_review_findings FROM objectives WHERE id = 1').get() as Loose
    expect(row).toEqual({ ai_review_verdict: 'blocked', ai_review_findings: note })
  })
})
