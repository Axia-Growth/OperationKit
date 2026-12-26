/**
 * obj 905025 — a merged-PR auto-deploy that does NOT start writes ONE 'skipped'
 * `dev_ops_deploys` row with the PR number, the merge commit and the reason.
 *
 * The real merged-PR webhook route, a real SQLite DB and the real
 * `triggerAutoDeploy`. Only its host paths (script, lock) point at temp files,
 * and the "script" is a no-op. No skip rule is changed by obj 905025: each test
 * also checks that the merge that did not deploy before still does not deploy.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ghwebhook-skipped-'))
process.env.HARNESS_REPO = 'your-org/operationkit'
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-ghwebhook-skipped'
process.env.GITHUB_WEBHOOK_SECRET = 'test-webhook-secret'
process.env.PREVIEW_SPOOL_DIR = path.join(TMP, 'spool')
process.env.PREVIEW_SPOOL_HOST_KICK = '0'
process.env.CC_AUTO_DEPLOY_DIR = path.join(TMP, 'auto-deploys')
delete process.env.ANTHROPIC_API_KEY
delete process.env.CC_AUTO_DEPLOY

const SCRIPT = path.join(TMP, 'self-deploy.sh')
const LOCK = path.join(TMP, 'deploy.lock')
fs.writeFileSync(SCRIPT, '#!/bin/bash\nexit 0\n')

type Overrides = { scriptPath?: string; lockPath?: string; repoDir?: string; spawnDeploy?: (s: string, r: string) => void }
type TriggerResult = { triggered: boolean; reason: string; detail?: string }
/** Host paths for the next merge; each test sets what it needs. */
let host: Overrides = {}
/** Wraps the webhook's own spawnDeploy (the recording one), e.g. to fail after the record is written. */
let wrapSpawn: ((real: (s: string, r: string) => void) => (s: string, r: string) => void) | null = null
let throwInTrigger: Error | null = null
const triggerCalls: TriggerResult[] = []

vi.mock('../services/auto-deploy.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  const real = actual.triggerAutoDeploy as (reason: string, now?: number, o?: Overrides) => TriggerResult
  return {
    ...actual,
    triggerAutoDeploy: (reason: string, now?: number, o: Overrides = {}) => {
      if (throwInTrigger) throw throwInTrigger
      const spawnDeploy = o.spawnDeploy && wrapSpawn ? wrapSpawn(o.spawnDeploy) : o.spawnDeploy
      const r = real(reason, now, { ...o, scriptPath: SCRIPT, lockPath: LOCK, repoDir: TMP, ...host, ...(spawnDeploy ? { spawnDeploy } : {}) })
      triggerCalls.push(r)
      return r
    },
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: githubWebhookRouter, resetDeliveryDedupe } = await import('./github-webhook.js')
const { createGrant, writeDelegationAudit } = await import('../services/delegated-approvals.js')
const { resetGrantMergeMarkers, grantMergeReasonPrefix } = await import('../services/merge-deploy-gate.js')
const { isQuietPolicyMerge } = await import('../services/decision-policy-audit.js')

const REPO = 'your-org/operationkit'
const SHA = '0123456789abcdef0123456789abcdef01234567'
let server: http.Server
let baseUrl: string
let seq = 9000
let logSpy: ReturnType<typeof vi.spyOn>
let errSpy: ReturnType<typeof vi.spyOn>

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')`).run()
  isQuietPolicyMerge(db, REPO, 1) // creates decision_policy_audit
  const app = express()
  app.use('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), githubWebhookRouter)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['delegation_grants', 'delegation_audit', 'changelog_entries', 'objectives', 'dev_ops_deploys', 'decision_policy_audit']) db.prepare(`DELETE FROM ${t}`).run()
  db.prepare("DELETE FROM routines WHERE name LIKE 'code-health:%'").run()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  resetDeliveryDedupe()
  resetGrantMergeMarkers()
  host = {}
  wrapSpawn = null
  throwInTrigger = null
  triggerCalls.length = 0
  fs.rmSync(LOCK, { force: true })
  logSpy?.mockRestore()
  errSpy?.mockRestore()
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

async function merged(pr: number, opts: { baseRef?: string; repo?: string; delivery?: string; sha?: string } = {}) {
  const repo = opts.repo ?? REPO
  const raw = JSON.stringify({
    action: 'closed',
    number: pr,
    pull_request: {
      merged: true,
      html_url: `https://github.com/${repo}/pull/${pr}`,
      merge_commit_sha: opts.sha ?? SHA,
      merged_at: '2026-12-24T09:30:00Z',
      title: 'Ship the thing',
      body: '',
      user: { login: 'ava637' },
      merged_by: { login: 'ava637' },
      labels: [],
      base: { ref: opts.baseRef ?? 'main' },
      head: { ref: 'feature/x' },
    },
    repository: { full_name: repo },
  })
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-webhook-secret').update(Buffer.from(raw, 'utf8')).digest('hex')
  const res = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': opts.delivery ?? `d-${pr}-${Math.random()}`, 'x-hub-signature-256': sig },
    body: raw,
  })
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, unknown>
}

interface Row { id: number; bot_slug: string; status: string; step: string | null; from_sha: string | null; to_sha: string | null; detail: string | null; finished_at: string | null }
const rows = () => getDb().prepare('SELECT * FROM dev_ops_deploys ORDER BY id').all() as Row[]

/** Exactly one row, and it is the skipped record for this PR: slug, commit, source, PR number, finished. */
function theSkippedRow(pr: number): Row {
  const all = rows()
  expect(all, 'exactly one deploy record').toHaveLength(1)
  const r = all[0]
  expect(r).toMatchObject({ bot_slug: 'auto-deploy', status: 'skipped', to_sha: SHA })
  expect(r.finished_at, 'a skipped row is finished when written').toBeTruthy()
  expect(r.detail).toContain(`source: auto (PR merged); PR #${pr}. Not deployed: `)
  return r
}

const inAWeek = () => new Date(Date.now() + 7 * 86_400_000).toISOString()

describe('each reason a merged PR does not start the deploy writes one skipped record', () => {
  it('auto-deploy switch off (dry run)', async () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'auto_deploy_enabled'").run()
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toHaveLength(0)
    expect(theSkippedRow(pr).detail).toMatch(/auto-deploy is switched off on this server \(dry run\)/)
    // The dry-run log line is unchanged.
    expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes(`DRY-RUN — WOULD auto-deploy (PR #${pr} → main)`))).toBe(true)
  })

  it('deploy script missing at the expected path', async () => {
    host = { scriptPath: path.join(TMP, 'nope', 'self-deploy.sh') }
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'script-missing' })])
    const d = theSkippedRow(pr).detail!
    expect(d).toMatch(/the deploy script was not found at the expected path/)
    expect(d).toContain('nope/self-deploy.sh does not exist')
  })

  it('debounced: another deploy wrote the lock under 180 seconds ago', async () => {
    fs.writeFileSync(LOCK, `${Date.now()}\nearlier deploy\n`)
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'debounced' })])
    expect(theSkippedRow(pr).detail).toMatch(/another deploy wrote the shared deploy lock less than 180 seconds ago/)
  })

  it('deploy lock unreadable', async () => {
    // A path THROUGH a regular file: stat fails with ENOTDIR, not "no lock yet".
    host = { lockPath: path.join(SCRIPT, 'lock') }
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'lock-unreadable' })])
    expect(theSkippedRow(pr).detail).toMatch(/the deploy lock could not be read/)
  })

  it('deploy lock not writable', async () => {
    // No such folder: "no lock yet" on read, then the write fails.
    host = { lockPath: path.join(TMP, 'no-such-dir', 'lock') }
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'lock-write-failed' })])
    expect(theSkippedRow(pr).detail).toMatch(/the deploy lock could not be written, so the debounce could not hold/)
  })

  it('start failed before the insert: the started row could not be written', async () => {
    const db = getDb()
    db.exec("CREATE TRIGGER t_no_started BEFORE INSERT ON dev_ops_deploys WHEN NEW.status = 'started' BEGIN SELECT RAISE(ABORT, 'no started rows today'); END")
    try {
      const pr = ++seq
      await merged(pr)
      expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'spawn-error' })])
      const d = theSkippedRow(pr).detail!
      expect(d).toMatch(/the deploy could not be started, and it failed before a deploy record was written/)
      expect(d).toContain('no started rows today')
    } finally {
      db.exec('DROP TRIGGER t_no_started')
    }
  })

  it('bot merge under a merge grant with no deploy grant', async () => {
    const g = createGrant(getDb(), { grantor: { id: 1, username: 'operator' }, botName: 'Operation Kit Dev', agentSlug: 'operation-kit-dev', workspace: 'operationkit', actions: ['merge'], expiresAt: inAWeek(), allowedWorkspaces: ['operationkit'] })
    const pr = ++seq
    writeDelegationAudit(getDb(), {
      event: 'approval_used', grant_id: g.id, objective_id: 901400, workspace: 'operationkit', bot_name: 'Operation Kit Dev', action: 'merge',
      actor: 'operator', agent_key_id: null, agent_key_label: 'chat:operation-kit-dev', reason: `${grantMergeReasonPrefix(REPO, pr)}at abc1234; all 3 check(s) green`,
    })
    await merged(pr)
    expect(triggerCalls).toHaveLength(0)
    const d = theSkippedRow(pr).detail!
    expect(d).toContain(`the bot "Operation Kit Dev" merged this PR under merge grant #${g.id} (card #901400)`)
    expect(d).toContain('no active deploy grant from the same admin covers that bot in workspace "operationkit"')
  })

  it('production-issue card', async () => {
    const pr = ++seq
    const id = Number(getDb().prepare("INSERT INTO objectives (title, workspace, origin, pr_number, pr_url) VALUES ('fix the outage', 'operationkit', 'production-issue', ?, ?)").run(pr, `https://github.com/${REPO}/pull/${pr}`).lastInsertRowid)
    await merged(pr)
    expect(triggerCalls).toHaveLength(0)
    expect(theSkippedRow(pr).detail).toContain(`this PR fixes production-issue card #${id}`)
  })

  it('code-health PR', async () => {
    const pr = ++seq
    const db = getDb()
    const routineId = Number(db.prepare("INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('code-health:server', '0 3 * * *', '{}', 1, 1)").run().lastInsertRowid)
    db.prepare("INSERT INTO objectives (title, workspace, routine_id, pr_number, pr_url) VALUES ('tidy', 'operationkit', ?, ?, ?)").run(routineId, pr, `https://github.com/${REPO}/pull/${pr}`)
    await merged(pr)
    expect(triggerCalls).toHaveLength(0)
    expect(theSkippedRow(pr).detail).toMatch(/this is a code-health PR/)
  })

  it('quiet safe-PR merge by the decision gate', async () => {
    const pr = ++seq
    getDb().prepare("INSERT INTO decision_policy_audit (workspace, action, mode, repo, pr_number, outcome) VALUES ('operationkit', 'auto_merge_safe_pr', 'live', ?, ?, 'merged')").run(REPO, pr)
    await merged(pr)
    expect(triggerCalls).toHaveLength(0)
    expect(theSkippedRow(pr).detail).toMatch(/merged quietly by the decision gate \(safe PR\), which is PR only/)
  })

  it('lookup error: a deploy check could not be read', async () => {
    const db = getDb()
    db.exec('ALTER TABLE delegation_audit RENAME TO delegation_audit_hidden')
    try {
      const pr = ++seq
      await merged(pr)
      expect(triggerCalls).toHaveLength(0)
      const d = theSkippedRow(pr).detail!
      expect(d).toMatch(/a deploy check could not be read \(grant-merge lookup failed/)
      expect(d).toMatch(/an unreadable check fails closed/)
    } finally {
      db.exec('ALTER TABLE delegation_audit_hidden RENAME TO delegation_audit')
    }
  })

  it('lookup error: could not tell whether it is a code-health PR', async () => {
    const db = getDb()
    db.exec('ALTER TABLE routines RENAME TO routines_hidden')
    try {
      const pr = ++seq
      await merged(pr)
      expect(triggerCalls).toHaveLength(0)
      expect(theSkippedRow(pr).detail).toMatch(/could not tell whether this is a code-health PR/)
    } finally {
      db.exec('ALTER TABLE routines_hidden RENAME TO routines')
    }
  })

  it('trigger check failed: an error thrown inside the auto-deploy step', async () => {
    throwInTrigger = new Error('disk on fire')
    const pr = ++seq
    const body = await merged(pr)
    expect(body.ok).toBe(true) // the webhook still answers normally
    const d = theSkippedRow(pr).detail!
    expect(d).toMatch(/the auto-deploy check stopped with an error \(disk on fire\)/)
    expect(errSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('NOT deployed — trigger check failed'))).toBe(true)
  })
})

describe('what writes NO skipped record', () => {
  it('a deploy that really starts writes the started row only', async () => {
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: true })])
    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ bot_slug: 'auto-deploy', status: 'started', to_sha: SHA })
  })

  it('a start that fails AFTER the started row was written keeps that one row (no second, skipped row)', async () => {
    wrapSpawn = real => (s, r) => { real(s, r); throw new Error('spawn blew up late') }
    const pr = ++seq
    await merged(pr)
    expect(triggerCalls).toEqual([expect.objectContaining({ triggered: false, reason: 'spawn-error' })])
    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).not.toBe('skipped')
  })

  it('a merge to another branch, or to another repo: not this install\'s deploy, no record', async () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'auto_deploy_enabled'").run()
    await merged(++seq, { baseRef: 'release' })
    await merged(++seq, { repo: 'someone/else' })
    expect(rows()).toHaveLength(0)
  })
})

describe('two hooks deliver the same event', () => {
  it('the duplicate copy writes no record and logs one line; the handled copy wrote the one record', async () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'auto_deploy_enabled'").run()
    const pr = ++seq
    const delivery = `same-${pr}`
    const first = await merged(pr, { delivery })
    expect(first.duplicate).toBeUndefined()
    logSpy.mockClear()
    const second = await merged(pr, { delivery })
    expect(second).toMatchObject({ ok: true, duplicate: true, delivery })
    theSkippedRow(pr)
    const dupLines = logSpy.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('[github-webhook] duplicate delivery'))
    expect(dupLines).toHaveLength(1)
    // Constant format string; the id, repo and PR number are arguments.
    expect(dupLines[0][0]).toContain('%s of merged PR %s#%s')
    expect(dupLines[0].slice(1)).toEqual([delivery, REPO, pr])
  })

  it('a duplicate of an event that is not a merged PR logs nothing', async () => {
    const raw = JSON.stringify({ action: 'synchronize', number: 5, pull_request: { merged: false }, repository: { full_name: REPO } })
    const sig = 'sha256=' + crypto.createHmac('sha256', 'test-webhook-secret').update(Buffer.from(raw, 'utf8')).digest('hex')
    const send = () => fetch(`${baseUrl}/api/webhooks/github`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'sync-1', 'x-hub-signature-256': sig }, body: raw })
    await send()
    logSpy.mockClear()
    expect(((await (await send()).json()) as Record<string, unknown>).duplicate).toBe(true)
    expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).startsWith('[github-webhook] duplicate delivery'))).toBe(false)
  })

  it('the same merge redelivered after a restart (guard emptied) does not write a second identical record', async () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'auto_deploy_enabled'").run()
    const pr = ++seq
    await merged(pr, { delivery: 'redeliver-1' })
    resetDeliveryDedupe()
    await merged(pr, { delivery: 'redeliver-1' })
    theSkippedRow(pr)
  })
})
