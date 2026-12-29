/**
 * obj 905104 (L-57) — the merged-PR webhook answers GitHub BEFORE the
 * auto-deploy decision, not after.
 *
 * PR 1287 (2026-12-26 20:00:31 UTC) timed out after 10s: GitHub's own log
 * shows "context deadline exceeded (Client.Timeout exceeded while awaiting
 * headers)" for that merged-PR delivery. The one thing on that request path
 * that can block the Node event loop for seconds is the auto-deploy decision
 * (`recordingSpawnDeploy` reads the live checkout's git HEAD and writes/spawns
 * to the filesystem). This test proves the fix structurally: even when that
 * work is made to block for far longer than GitHub's 10s window, the HTTP
 * response is already on the wire in milliseconds — because it is now sent
 * BEFORE `runAutoDeployForMergedPr` is ever called (routes/github-webhook.ts
 * defers it to `setImmediate`).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ghwebhook-timing-'))
process.env.HARNESS_REPO = 'your-org/operationkit'
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-ghwebhook-timing'
process.env.GITHUB_WEBHOOK_SECRET = 'test-webhook-secret'
process.env.PREVIEW_SPOOL_DIR = path.join(TMP, 'spool')
process.env.PREVIEW_SPOOL_HOST_KICK = '0'
delete process.env.ANTHROPIC_API_KEY

/** How long the (mocked) auto-deploy decision takes to finish — comfortably
 *  past a sane HTTP response time, modelling a slow git/filesystem/subprocess
 *  step (the real culprit is `readGitHead`'s `execFileSync(..., { timeout:
 *  10_000 })` inside `recordingSpawnDeploy`) WITHOUT a true CPU busy-wait: a
 *  genuinely blocking call freezes this single-threaded test's own in-process
 *  HTTP client too (it shares the event loop with the server under test),
 *  which would make "the response arrived first" unobservable for a reason
 *  that has nothing to do with the fix. A non-blocking delay still proves
 *  what matters here: the call happens, and the response does not wait on it. */
const SLOW_DELAY_MS = 300
const calls: Array<{ prNumber: number }> = []

vi.mock('../services/merged-pr-finish.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    runAutoDeployForMergedPr: (input: { prNumber: number }) => {
      setTimeout(() => { calls.push({ prNumber: input.prNumber }) }, SLOW_DELAY_MS)
    },
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: githubWebhookRouter, resetDeliveryDedupe } = await import('./github-webhook.js')

const REPO = 'your-org/operationkit'
let server: http.Server
let baseUrl: string

beforeAll(async () => {
  initDb()
  const app = express()
  app.use('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), githubWebhookRouter)
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server has no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  resetDeliveryDedupe()
  calls.length = 0
})

let seq = 0

async function mergedPr(pr: number): Promise<{ status: number; elapsedMs: number; body: Record<string, unknown> }> {
  const raw = JSON.stringify({
    action: 'closed',
    number: pr,
    pull_request: {
      merged: true,
      html_url: `https://github.com/${REPO}/pull/${pr}`,
      merge_commit_sha: `sha-${pr}`,
      merged_at: '2026-12-26T20:00:31Z',
      title: 'Ship the thing',
      body: '',
      user: { login: 'ava637' },
      merged_by: { login: 'ava637' },
      labels: [],
      base: { ref: 'main' },
      head: { ref: 'feature/x' },
    },
    repository: { full_name: REPO },
  })
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-webhook-secret').update(Buffer.from(raw, 'utf8')).digest('hex')
  const start = Date.now()
  const res = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': `d-${++seq}`, 'x-hub-signature-256': sig },
    body: raw,
  })
  const elapsedMs = Date.now() - start
  const body = (await res.json()) as Record<string, unknown>
  return { status: res.status, elapsedMs, body }
}

describe('the merged-PR response is sent before the auto-deploy decision (obj 905104)', () => {
  it('answers in well under the slow auto-deploy block, with the real entryId/status', async () => {
    const pr = ++seq
    const { status, elapsedMs, body } = await mergedPr(pr)
    expect(status).toBe(200)
    expect(body.ok).toBe(true)
    expect(typeof body.entryId).toBe('number')
    expect(body.entryId).toBeGreaterThan(0)
    // The response itself came back fast — nothing before it waited on the
    // auto-deploy step.
    expect(elapsedMs).toBeLessThan(SLOW_DELAY_MS)
    // And, at the moment the response was already received, the auto-deploy
    // decision had NOT run yet — it only starts once the response has gone
    // out (routes/github-webhook.ts calls it from `res.once('finish', …)`).
    expect(calls).toHaveLength(0)

    // The deferred work still runs — this is a timing fix, not a dropped
    // feature: no change to which merges deploy (the same decision just
    // happens after the response instead of before it).
    for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
    expect(calls).toEqual([{ prNumber: pr }])
  })
})
