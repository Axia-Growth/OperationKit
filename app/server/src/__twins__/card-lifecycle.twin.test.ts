/**
 * Headless card lifecycle against the GitHub digital twin (obj 902048).
 *
 * queue → working → PR opened → review, driven ONLY through the product's own
 * HTTP API and its own poll loop — no browser, no real GitHub, no real worker:
 *
 *   - card created with   POST  /api/objectives                (real route)
 *   - card started with   PATCH /api/objectives/:id/status     (real route;
 *     the tmux/jail spawn is the WorkerTwin)
 *   - the worker pushes a branch and opens a PR on the GitHub twin over REST
 *   - the twin sends the signed `pull_request` webhook to
 *                         POST  /api/webhooks/github           (real route, real HMAC check)
 *   - the session ends; one tick of the REAL `pollActiveSessions()` routes the
 *     card. Its `gh` calls (the PR's changed files) are answered by the twin.
 *
 * Deterministic: the twin uses counters and a fixed clock, webhooks are sent
 * only when the test drains them, and the poll loop is called by hand.
 * No credential exists anywhere in this file: the webhook secret is a literal
 * made up for the test.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-twin-lifecycle-')))
const JAIL_HOMES = path.join(DIR, 'jail-homes')
const TRANSCRIPTS = path.join(DIR, 'transcripts')
fs.mkdirSync(JAIL_HOMES, { recursive: true })
fs.mkdirSync(TRANSCRIPTS, { recursive: true })
// Hermetic env: nothing credential-shaped from the machine running the test
// reaches the app (CI has none; a developer shell or a card sandbox might).
for (const k of Object.keys(process.env)) {
  if (/TOKEN|SECRET|PASSWORD|API_KEY|_KEY$|^GH_|^GITHUB_|^HARNESS_REPO$|^PR_LINKAGE_REPO$/.test(k)) delete process.env[k]
}
process.env.DB_PATH = path.join(DIR, 'cc.db')
process.env.JWT_SECRET = 'twin-test-jwt-not-a-secret'
process.env.GITHUB_WEBHOOK_SECRET = 'twin-test-webhook-not-a-secret'
// The repo the poller's PR backfill and `harness/test-agent` status target.
process.env.HARNESS_REPO = 'twin-org/twin-app'
// Every install path (projects, ai-workspace, second-brain…) under the temp dir,
// so the server code under test cannot write into a real checkout or vault.
process.env.USER_HOME = path.join(DIR, 'home')
process.env.PREVIEW_SPOOL_DIR = path.join(DIR, 'preview-spool')
process.env.PREVIEW_SPOOL_HOST_KICK = '0'
process.env.TWIN_TEST_DIR = DIR
process.env.CC_JAIL_HOME_ROOT = JAIL_HOMES
process.env.TRANSCRIPT_DIR = TRANSCRIPTS
process.env.SESSION_ISOLATION = 'docker'
delete process.env.CC_INTERNAL_BOARD_REQUIRE_PRINCIPAL
delete process.env.INTERNAL_TRUSTED_PEER_CIDRS

// gh → GitHub twin; every other binary refused. Both specifiers: the server
// imports `child_process` in some modules and `node:child_process` in others.
vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>()
  const h = await import('./harness.js')
  return { ...actual, default: { ...actual, execFile: h.twinExecFile }, execFile: h.twinExecFile, execSync: vi.fn(() => { throw new Error('twin harness: execSync unavailable') }) }
})
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>()
  const h = await import('./harness.js')
  return { ...actual, default: { ...actual, execFile: h.twinExecFile }, execFile: h.twinExecFile, execSync: vi.fn(() => { throw new Error('twin harness: execSync unavailable') }) }
})
// No PTY in a headless test (and none is opened: the spawn layer is the worker twin).
vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('../ws/index.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('../services/notifier.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), sendTelegram: vi.fn(), insertAlert: vi.fn() }))
// HYGIENE_DIGEST_DIR is a hard-coded host path (a follow-up in docs/testing/digital-twins.md).
vi.mock('../lib/hygiene-config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), HYGIENE_DIGEST_DIR: `${process.env.TWIN_TEST_DIR}/briefings` }))
vi.mock('../services/session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))

// The worker twin replaces the spawn layer only; everything else in
// session-manager is the real module.
const worker = vi.hoisted(() => ({ current: null as null | import('./harness.js').WorkerTwin }))
vi.mock('../services/session-manager.js', async (orig) => {
  const actual = await orig<typeof import('../services/session-manager.js')>()
  return {
    ...actual,
    startSession: vi.fn(async (o: { id: number }) => worker.current!.start(o.id)),
    stopSession: vi.fn(async () => {}),
    stopPlannerSession: vi.fn(async () => {}),
    sendFollowUp: vi.fn(async () => undefined),
    spawnReviewerSession: vi.fn(async (o: { id: number }) => `cc-${o.id}-review-twin`),
    sweepOrphanWorkerTmux: vi.fn(),
    handleSessionDeath: vi.fn(() => ({ limitHit: false, spendCapHit: false, overloaded: false, turnsExhausted: false, authFailed: false, authReason: null, toolCalls: 1, accountId: null })),
  }
})

const harness = await import('./harness.js')
const { GithubTwin } = await import('./github/github-twin.js')
const { createGhRunner } = await import('./github/gh-cli.js')
const { initDb, getDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('../routes/objectives.js')
const { default: githubWebhookRouter, resetDeliveryDedupe } = await import('../routes/github-webhook.js')
const tmux = await import('../services/session-tmux.js')
const { pollActiveSessions } = await import('../services/poller-loop.js')
const { deriveWorktreeBranchName } = await import('../services/branch-scope.js')
const sessionManager = await import('../services/session-manager.js')

const REPO = 'twin-org/twin-app'
const WS = 'twin-ws'
const ADMIN = 1

const twin = new GithubTwin()
let app: http.Server
let appUrl = ''
let restoreFetch: () => void = () => {}

const cookie = () => `token=${jwt.sign({ id: ADMIN, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`

async function api(method: string, url: string, body?: unknown) {
  const res = await fetch(`${appUrl}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie() },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Record<string, any> }
}

/** Card ids continue after `n` (sqlite AUTOINCREMENT). */
function setNextCardId(n: number) {
  const db = getDb()
  db.prepare("DELETE FROM sqlite_sequence WHERE name = 'objectives'").run()
  db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('objectives', ?)").run(n)
}

const card = (id: number) =>
  getDb().prepare('SELECT status, session_id, pr_number, pr_url, branch_name, ai_review_session_id FROM objectives WHERE id = ?').get(id) as Record<string, any>

/**
 * One poll tick, then wait for the GitHub writes the poller fires without
 * awaiting, then deliver the webhooks those writes caused (as GitHub would).
 */
async function tick() {
  tmux.resetTmuxListCache()
  await pollActiveSessions()
  await harness.idle()
  return twin.drainWebhooks()
}

/** File a card through the API and start it; returns the id and the worker's session id. */
async function fileAndStart(title: string): Promise<{ id: number; sid: string; branch: string }> {
  const created = await api('POST', '/api/objectives', {
    title,
    description: 'Change some files and open a PR.',
    workspace: WS,
    project: 'twin-app',
    type: 'task',
    create_pr: true,
    status: 'queue',
  })
  expect(created.status, JSON.stringify(created.json)).toBe(201)
  const id = Number(created.json.id)
  expect(card(id).status).toBe('queue')

  const started = await api('PATCH', `/api/objectives/${id}/status`, { status: 'working' })
  expect(started.status, JSON.stringify(started.json)).toBe(200)
  const sid = card(id).session_id as string
  expect(card(id)).toMatchObject({ status: 'working', session_id: sid })
  expect(sid).toMatch(new RegExp(`^cc-${id}-twin\\d+$`))

  const branch = deriveWorktreeBranchName({ id, title, project: 'twin-app', create_pr: true, branch_name: null })!
  return { id, sid, branch }
}

/** What the worker does on GitHub: push the branch, then the REST call `gh pr create` makes. */
async function workerOpensPr(title: string, branch: string, files: string[]) {
  twin.push(REPO, branch, files)
  const res = await fetch(`${twin.baseUrl}/repos/${REPO}/pulls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, head: branch, base: 'main', body: 'Opened by the worker twin.' }),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { number: number; html_url: string; head: { sha: string } }
}

beforeAll(async () => {
  restoreFetch = harness.guardNetwork()
  worker.current = new harness.WorkerTwin({ jailHomeRoot: JAIL_HOMES, transcriptDir: TRANSCRIPTS })
  tmux.__setJailPsRunnerForTests(() => worker.current!.ps())

  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(WS, WS)

  // Mounted the way index.ts mounts them: the webhook takes the RAW body (HMAC).
  const server = express()
  server.use('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), githubWebhookRouter)
  server.use(express.json())
  server.use(cookieParser())
  server.use('/api/objectives', objectivesRouter)
  await new Promise<void>((resolve) => { app = server.listen(0, '127.0.0.1', () => resolve()) })
  const addr = app.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  appUrl = `http://127.0.0.1:${addr.port}`

  await twin.start()
  twin.seed({
    login: 'twin-worker',
    repos: [{ full_name: REPO }],
    webhooks: [{ url: `${appUrl}/api/webhooks/github`, secret: process.env.GITHUB_WEBHOOK_SECRET as string, events: [] }],
  })
  harness.setGhRunner(createGhRunner(twin, { defaultRepo: REPO }))
  resetDeliveryDedupe()
})

afterAll(async () => {
  harness.setGhRunner(null)
  tmux.__setJailPsRunnerForTests(null)
  restoreFetch()
  await twin.stop()
  await new Promise<void>((resolve) => app.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(DIR, { recursive: true, force: true })
})

describe('headless card lifecycle against the GitHub twin', () => {
  it('on a fresh install (card id < 1000) the webhook cannot link the PR; the poller links it from GitHub at session end', async () => {
    const title = 'Twin lifecycle fresh install card'
    const { id, sid, branch } = await fileAndStart(title)
    expect(id).toBe(1) // first card on an empty board
    const pr = await workerOpensPr(title, branch, ['app/server/src/services/example2.ts'])

    // Delivered and accepted, but the branch fallback only parses 4-8 digit ids
    // (parseObjectiveIdCandidates) and the spawn never stored branch_name.
    const deliveries = await twin.drainWebhooks()
    expect(deliveries.map((d) => d.status)).toEqual([200])
    expect(card(id)).toMatchObject({ pr_number: null, branch_name: null })

    // Session-end backfill (`gh pr list --head <branch>`) finds it on the twin.
    worker.current!.finish(sid, 'done')
    await tick()
    expect(harness.ghCalls).toContainEqual(['pr', 'list', '--repo', REPO, '--head', branch, '--state', 'all', '--json', 'number,url,headRefName'])
    expect(card(id)).toMatchObject({ status: 'review', pr_number: pr.number, pr_url: pr.html_url })
  })

  it('queue → working → PR opened (webhook) → review, for a backend-only PR', async () => {
    setNextCardId(902000) // a board in use: 6-digit card ids, like production
    const title = 'Twin lifecycle backend card'
    const { id, sid, branch } = await fileAndStart(title)
    expect(id).toBe(902001)

    // A tick while the session is alive leaves the card alone.
    await tick()
    expect(card(id).status).toBe('working')

    // PR opened on the twin; the twin remembers it…
    const pr = await workerOpensPr(title, branch, ['app/server/src/services/example.ts'])
    expect(pr).toMatchObject({ number: 2, html_url: `https://github.com/${REPO}/pull/2` })
    const listed = (await (await fetch(`${twin.baseUrl}/repos/${REPO}/pulls?state=all`)).json()) as Array<{ number: number }>
    expect(listed.map((p) => p.number)).toEqual([2, 1])

    // …and its signed webhook reaches the app's real receiver, which links the PR.
    const deliveries = await twin.drainWebhooks()
    expect(deliveries.map((d) => [d.event, (d.payload as { action: string }).action, d.status])).toEqual([['pull_request', 'opened', 200]])
    expect(card(id)).toMatchObject({ status: 'working', pr_number: 2, pr_url: pr.html_url, branch_name: branch })

    // The same receiver refuses a forged delivery.
    const forged = await fetch(`${appUrl}/api/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
      body: JSON.stringify({ action: 'opened' }),
    })
    expect(forged.status).toBe(401)

    // The session ends; the REAL poll loop routes the card. It asks "GitHub"
    // (the twin, through gh) which files the PR touched: backend only → the
    // green lane → human review, and it posts the harness status on the head.
    worker.current!.finish(sid, `Opened ${pr.html_url}`)
    const after = await tick()
    expect(card(id)).toMatchObject({ status: 'review', pr_number: 2, ai_review_session_id: null })
    // The status write came back to the app as a signed `status` webhook too.
    expect(after.map((d) => [d.event, d.status])).toEqual([['status', 200]])
    expect(harness.ghCalls).toContainEqual(['api', `repos/${REPO}/pulls/2/files`, '--paginate', '--jq', '.[].filename'])
    const combined = (await (await fetch(`${twin.baseUrl}/repos/${REPO}/commits/${pr.head.sha}/status`)).json()) as { state: string; statuses: Array<{ context: string; state: string }> }
    expect(combined.state).toBe('success')
    expect(combined.statuses).toEqual([expect.objectContaining({ context: 'harness/test-agent', state: 'success' })])
  })

  it('a PR that touches the UI goes to AI review instead (the twin\'s file list drives the lane)', async () => {
    const title = 'Twin lifecycle UI card'
    const { id, sid, branch } = await fileAndStart(title)
    const pr = await workerOpensPr(title, branch, ['app/client/src/components/Example.tsx'])
    expect(pr.number).toBe(3)
    await twin.drainWebhooks()
    expect(card(id).pr_number).toBe(3)

    worker.current!.finish(sid, `Opened ${pr.html_url}`)
    await tick()
    expect(card(id)).toMatchObject({ status: 'ai_review', pr_number: 3, ai_review_session_id: `cc-${id}-review-twin` })
    expect(sessionManager.spawnReviewerSession).toHaveBeenCalledWith(expect.objectContaining({ id }))
  })

  it('the twin answered every GitHub call; nothing reached the real network or another binary', () => {
    expect(twin.unhandled).toEqual([])
    expect(harness.blockedFetches).toEqual([])
    // The poller may try non-GitHub binaries (tmux, docker); none may be gh.
    expect(harness.blockedCommands.filter((c) => c.startsWith('gh '))).toEqual([])
  })
})
