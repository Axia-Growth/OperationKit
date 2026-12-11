import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// GET /api/objectives/:id/verification (L-27 B2, obj 902848): PR state, the
// checks GitHub reports now, the AI review and the ARTIFACT.md preview in one
// read. Covered here: who may read it, every check state (never a stale green),
// the cache, the AI review states and the artifact preview.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-verification-route-'))
const MEM = path.join(TMP, 'memory')
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-verification-route'
process.env.TRANSCRIPT_DIR = TMP
process.env.OBJECTIVE_MEMORY_ROOT = MEM

/** What `gh pr view` answers per "<repo>#<n>": a JSON reply, or an Error to throw. */
const gh = new Map<string, unknown>()
const ghCalls: string[] = []
vi.mock('../services/card-github-exec.js', () => ({
  cardGithubExec: (_db: unknown, _id: number, repo: string) => ({
    source: 'server_env',
    exec: async (_file: string, args: string[]) => {
      const key = `${repo}#${args[2]}`
      ghCalls.push(key)
      const reply = gh.get(key)
      if (reply === undefined || reply instanceof Error) throw reply ?? new Error('gh: not found')
      return JSON.stringify(reply)
    },
  }),
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { issueApiKey } = await import('../lib/api-keys.js')
const { resetVerificationCache, FINDINGS_MAX_CHARS, MAX_LIVE_PRS } = await import('../services/card-verification.js')

const ADMIN = 1
const MEMBER = 2
const OWN_ONLY = 3
const REPO = 'acme/app'
const SECRET = 'placeholder-not-a-real-value-v5x8'

let server: http.Server
let baseUrl: string
let memberKey: string

function cookieFor(id: number, username: string, role: string): string {
  return `token=${jwt.sign({ id, username, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
}
const asAdmin = () => ({ Cookie: cookieFor(ADMIN, 'admin', 'admin') })
const asMember = () => ({ Cookie: cookieFor(MEMBER, 'member', 'member') })
const asOwnOnly = () => ({ Cookie: cookieFor(OWN_ONLY, 'ownonly', 'member') })
const asKey = () => ({ Authorization: `Bearer ${memberKey}` })

function insertCard(fields: Record<string, unknown>): number {
  const cols = Object.keys(fields)
  return Number(
    getDb()
      .prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...Object.values(fields)).lastInsertRowid,
  )
}

function addPr(objectiveId: number, n: number, state = 'open', repo: string | null = REPO): void {
  getDb().prepare(
    'INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, title, state) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(objectiveId, repo, n, `https://github.com/${REPO}/pull/${n}`, `PR ${n}`, state)
}

async function call(p: string, auth: Record<string, string>): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/objectives${p}`, { headers: auth })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

const rollup = (...checks: Array<[string, string]>) =>
  checks.map(([name, conclusion]) => ({ name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion }))

beforeAll(async () => {
  process.env.TEST_VERIFICATION_SECRET_TOKEN = SECRET
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'admin', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'member', 'x', 'member')`).run(MEMBER)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'ownonly', 'x', 'member')`).run(OWN_ONLY)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ws-a', 'member', 'all')`).run(MEMBER)
  db.prepare(`INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, 'ws-a', 'member', 'own')`).run(OWN_ONLY)
  memberKey = issueApiKey(MEMBER).token

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/objectives', objectivesRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  delete process.env.TEST_VERIFICATION_SECRET_TOKEN
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  gh.clear()
  ghCalls.length = 0
  resetVerificationCache()
})

describe('GET /:id/verification: who may read it', () => {
  let wsA: number
  let wsB: number
  beforeAll(() => {
    wsA = insertCard({ title: 'ws-a card', workspace: 'ws-a', created_by: MEMBER, status: 'review', ai_review_verdict: 'fail', ai_review_findings: 'private findings' })
    addPr(wsA, 11)
    wsB = insertCard({ title: 'ws-b card', workspace: 'ws-b', created_by: ADMIN, status: 'review', ai_review_verdict: 'pass', ai_review_findings: 'other workspace findings' })
    addPr(wsB, 12)
    fs.mkdirSync(path.join(MEM, String(wsB)), { recursive: true })
    fs.writeFileSync(path.join(MEM, String(wsB), 'ARTIFACT.md'), 'other workspace artifact\n')
  })

  it('a member of the workspace reads it, with a cookie or an agent key', async () => {
    gh.set(`${REPO}#11`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    for (const auth of [asMember(), asKey(), asAdmin()]) {
      const r = await call(`/${wsA}/verification`, auth)
      expect(r.status).toBe(200)
      expect(r.json.objective_id).toBe(wsA)
      expect(r.json.review.findings).toBe('private findings')
    }
  })

  it('a card in a workspace the caller is not in is a 404 with no PR, review or artifact data, and GitHub is not asked', async () => {
    gh.set(`${REPO}#12`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    for (const auth of [asMember(), asKey()]) {
      const r = await call(`/${wsB}/verification`, auth)
      expect(r.status).toBe(404)
      expect(JSON.stringify(r.json)).not.toMatch(/findings|artifact|pull|12/)
    }
    expect(ghCalls).toEqual([])
  })

  it('a member who sees only their own cards gets a 404 for someone else\'s card', async () => {
    const r = await call(`/${wsA}/verification`, asOwnOnly())
    expect(r.status).toBe(404)
    expect(ghCalls).toEqual([])
  })

  it('no sign-in is refused, a missing card is a 404, an unknown query param is a 400', async () => {
    expect((await call(`/${wsA}/verification`, {})).status).toBe(401)
    expect((await call('/999999/verification', asAdmin())).status).toBe(404)
    const bad = await call(`/${wsA}/verification?fresh=1`, asAdmin())
    expect(bad.status).toBe(400)
    expect(bad.json.supported_params).toEqual(['refresh'])
  })
})

describe('GET /:id/verification: pull requests and checks', () => {
  it('a card with no pull request, no review and no artifact says so and never calls GitHub', async () => {
    const id = insertCard({ title: 'plain', workspace: 'ws-a', created_by: MEMBER, status: 'working' })
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json).toMatchObject({
      prs: [],
      review: { verdict: null, findings: null, pending: false },
      artifact: { exists: false, preview: null },
    })
    expect(ghCalls).toEqual([])
  })

  it('open PR, checks still running: pending with the names, never passed', async () => {
    const id = insertCard({ title: 'pending', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 21)
    gh.set(`${REPO}#21`, { state: 'OPEN', mergeStateStatus: 'BLOCKED', statusCheckRollup: rollup(['typecheck', 'SUCCESS'], ['unit (server)', '']) })
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.prs).toHaveLength(1)
    expect(r.json.prs[0]).toMatchObject({ number: 21, state: 'open', repo: REPO, url: `https://github.com/${REPO}/pull/21` })
    expect(r.json.prs[0].checks).toMatchObject({ state: 'pending', pending: ['unit (server)'], failed: [], merge_state: 'BLOCKED' })
    expect(r.json.prs[0].checks.checked_at).toBeTruthy()
    // A PR with no verdict yet is waiting for its AI review.
    expect(r.json.review).toMatchObject({ verdict: null, pending: true })
  })

  it('failed checks are named', async () => {
    const id = insertCard({ title: 'failed', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 22)
    gh.set(`${REPO}#22`, { state: 'OPEN', mergeStateStatus: 'BLOCKED', statusCheckRollup: rollup(['gate', 'FAILURE'], ['build', 'SUCCESS'], ['lint', '']) })
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.prs[0].checks).toMatchObject({ state: 'failed', failed: ['gate'], pending: ['lint'] })
  })

  it('all checks passed on an open PR; no checks at all is "none", not passed', async () => {
    const id = insertCard({ title: 'green', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 23)
    addPr(id, 24)
    gh.set(`${REPO}#23`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS'], ['docs', 'SKIPPED']) })
    gh.set(`${REPO}#24`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [] })
    const r = await call(`/${id}/verification`, asMember())
    const by = new Map((r.json.prs as any[]).map(p => [p.number, p]))
    expect(by.get(23).checks).toMatchObject({ state: 'passed', merge_state: 'CLEAN' })
    expect(by.get(24).checks.state).toBe('none')
  })

  it('a merged PR: GitHub\'s merged state wins over a stored "open" row for display, and the stored row is not changed', async () => {
    const id = insertCard({ title: 'merged', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 25, 'open')
    gh.set(`${REPO}#25`, { state: 'MERGED', mergeStateStatus: 'UNKNOWN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.prs[0]).toMatchObject({ state: 'merged', checks: { state: 'passed', merge_state: null } })
    const stored = getDb().prepare('SELECT state FROM objective_prs WHERE objective_id = ?').get(id) as { state: string }
    expect(stored.state).toBe('open')
  })

  it('GitHub cannot be read: "unreadable" with a plain reason, the stored PR state kept, no raw error text', async () => {
    const id = insertCard({ title: 'unreadable', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 26, 'merged')
    gh.set(`${REPO}#26`, new Error(`gh: HTTP 401 Bad credentials ${SECRET}`))
    const r = await call(`/${id}/verification`, asMember())
    expect(r.status).toBe(200)
    expect(r.json.prs[0].state).toBe('merged')
    expect(r.json.prs[0].checks).toMatchObject({ state: 'unreadable', checked_at: null, failed: [], pending: [] })
    expect(r.json.prs[0].checks.reason).toMatch(/could not be read/)
    expect(JSON.stringify(r.json)).not.toContain(SECRET)
    expect(JSON.stringify(r.json)).not.toContain('401')
  })

  it('never a stale green: a passed read followed by a failed read shows unreadable', async () => {
    const id = insertCard({ title: 'stale', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 27)
    gh.set(`${REPO}#27`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    expect((await call(`/${id}/verification`, asMember())).json.prs[0].checks.state).toBe('passed')
    gh.set(`${REPO}#27`, new Error('network down'))
    resetVerificationCache() // the cached read has expired
    expect((await call(`/${id}/verification`, asMember())).json.prs[0].checks.state).toBe('unreadable')
  })

  it('GitHub is asked once, then the read is reused; refresh=1 inside the minimum gap does not ask again', async () => {
    const id = insertCard({ title: 'cached', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    addPr(id, 28)
    gh.set(`${REPO}#28`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', '']) })
    const first = await call(`/${id}/verification`, asMember())
    await call(`/${id}/verification`, asMember())
    await call(`/${id}/verification?refresh=1`, asAdmin())
    expect(ghCalls).toEqual([`${REPO}#28`])
    // Even a change on GitHub is not shown as anything newer than the read it came from.
    gh.set(`${REPO}#28`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    const again = await call(`/${id}/verification`, asMember())
    expect(again.json.prs[0].checks).toMatchObject({ state: 'pending', checked_at: first.json.prs[0].checks.checked_at })
  })

  it('a card with several PRs lists them all newest first; only the newest few are read', async () => {
    const id = insertCard({ title: 'many', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    const total = MAX_LIVE_PRS + 2
    for (let i = 0; i < total; i++) {
      addPr(id, 100 + i, 'merged')
      gh.set(`${REPO}#${100 + i}`, { state: 'MERGED', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    }
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.prs).toHaveLength(total)
    expect((r.json.prs as any[]).filter(p => p.checks.state === 'not_read')).toHaveLength(2)
    expect(ghCalls).toHaveLength(MAX_LIVE_PRS)
  })

  it('the card\'s own pr_url is listed when no PR row carries it; a PR with no repository is unreadable', async () => {
    const own = insertCard({ title: 'own url', workspace: 'ws-a', created_by: MEMBER, status: 'review', pr_url: `https://github.com/${REPO}/pull/31`, pr_number: 31 })
    gh.set(`${REPO}#31`, { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: rollup(['gate', 'SUCCESS']) })
    const r = await call(`/${own}/verification`, asMember())
    expect(r.json.prs[0]).toMatchObject({ number: 31, state: 'open', checks: { state: 'passed' } })

    const noRepo = insertCard({ title: 'no repo', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    getDb().prepare("INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state) VALUES (?, NULL, 32, NULL, 'open')").run(noRepo)
    const n = await call(`/${noRepo}/verification`, asMember())
    expect(n.json.prs[0].checks.state).toBe('unreadable')
  })
})

describe('GET /:id/verification: AI review and ARTIFACT.md', () => {
  it('pass, fail and blocked verdicts come with their findings (secrets redacted, long findings clipped)', async () => {
    const pass = insertCard({ title: 'pass', workspace: 'ws-a', created_by: MEMBER, status: 'review', ai_review_verdict: 'pass', ai_review_findings: `[PASS] tests ran. token ${SECRET}`, ai_review_iteration: 2, ai_review_head_sha: 'abc1234' })
    const fail = insertCard({ title: 'fail', workspace: 'ws-a', created_by: MEMBER, status: 'review', ai_review_verdict: 'fail', ai_review_findings: 'x'.repeat(FINDINGS_MAX_CHARS + 50) })
    const blocked = insertCard({ title: 'blocked', workspace: 'ws-a', created_by: MEMBER, status: 'review', ai_review_verdict: 'blocked', ai_review_findings: 'UNVERIFIED: no browser' })

    const p = (await call(`/${pass}/verification`, asMember())).json.review
    expect(p).toMatchObject({ verdict: 'pass', pending: false, iteration: 2, head_sha: 'abc1234', findings_truncated: false })
    expect(p.findings).toContain('[PASS] tests ran.')
    expect(p.findings).not.toContain(SECRET)

    const f = (await call(`/${fail}/verification`, asMember())).json.review
    expect(f).toMatchObject({ verdict: 'fail', findings_truncated: true })
    expect(f.findings).toHaveLength(FINDINGS_MAX_CHARS)

    expect((await call(`/${blocked}/verification`, asMember())).json.review).toMatchObject({ verdict: 'blocked', findings: 'UNVERIFIED: no browser' })
  })

  it('a card in ai_review is pending; a review card with no PR has no AI review at all', async () => {
    const running = insertCard({ title: 'reviewing', workspace: 'ws-a', created_by: MEMBER, status: 'ai_review' })
    const none = insertCard({ title: 'no review', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    expect((await call(`/${running}/verification`, asMember())).json.review).toMatchObject({ verdict: null, pending: true })
    expect((await call(`/${none}/verification`, asMember())).json.review).toMatchObject({ verdict: null, pending: false })
  })

  // obj 902852: the strip offers "Ask for an AI review" only where the request route would start one.
  it('review.request: first review, another review of a dead end, and nothing for a pass, an ordinary fail or a running review', async () => {
    const req = async (id: number) => (await call(`/${id}/verification`, asMember())).json.review.request
    const card = (f: Record<string, unknown>) => insertCard({ title: 'req', workspace: 'ws-a', created_by: MEMBER, status: 'review', ...f })
    const log = (id: number, sid: string, kind: string) => getDb().prepare(
      "INSERT INTO activity_log (project, workspace, objective_id, session_id, event_type, title, detail, metadata) VALUES ('p', 'ws-a', ?, ?, 'decision', 't', 'd', ?)",
    ).run(id, sid, JSON.stringify({ kind }))

    // No verdict yet (with or without a pull request): a first review can be asked for.
    expect(await req(card({}))).toBe('first')
    // No pull request, failed or blocked: another review. A pass is never offered one.
    expect(await req(card({ ai_review_verdict: 'fail' }))).toBe('again')
    expect(await req(card({ ai_review_verdict: 'blocked' }))).toBe('again')
    expect(await req(card({ ai_review_verdict: 'pass' }))).toBeNull()

    // With a pull request: an ordinary fail waits for the work to change...
    const pr = { pr_number: 77, pr_url: `https://github.com/${REPO}/pull/77` }
    expect(await req(card({ ...pr, ai_review_verdict: 'fail', ai_review_session_id: 's-plain' }))).toBeNull()
    // ...a fail kept over a partial pass, and a review that could not run its checks, do not.
    const held = card({ ...pr, ai_review_verdict: 'fail', ai_review_session_id: 's-held' })
    log(held, 's-held', 'partial_pass_over_fail')
    expect(await req(held)).toBe('again')
    expect(await req(card({ ...pr, ai_review_verdict: 'blocked', blocked_reason: 'reviewer-unverifiable' }))).toBe('again')
    const noBot = card({ ...pr, ai_review_verdict: 'blocked', ai_review_session_id: 's-nobot' })
    log(noBot, 's-nobot', 'unverifiable_review_handoff')
    expect(await req(noBot)).toBe('again')

    // Never while a reviewer runs, on a finished card, or where AI review is off.
    expect(await req(card({ status: 'ai_review' }))).toBeNull()
    expect(await req(card({ status: 'done', ai_review_verdict: 'fail' }))).toBeNull()
    expect(await req(card({ skip_ai_review: 1 }))).toBeNull()
  })

  it('ARTIFACT.md: a redacted preview of the first part; the scratch file is never read', async () => {
    const id = insertCard({ title: 'artifact', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    const dir = path.join(MEM, String(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'ARTIFACT.md'), `# Delivered\nkey ${SECRET}\n${'line of evidence\n'.repeat(400)}`)
    fs.writeFileSync(path.join(dir, 'NOTES.md'), 'private scratch words\n')
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.artifact).toMatchObject({ exists: true, truncated: true })
    expect(r.json.artifact.preview).toContain('# Delivered')
    expect(r.json.artifact.preview).not.toContain(SECRET)
    expect(r.json.artifact.size).toBeGreaterThan(r.json.artifact.preview.length)
    expect(JSON.stringify(r.json)).not.toContain('private scratch words')
  })

  it('a card with only a scratch file has no artifact', async () => {
    const id = insertCard({ title: 'scratch only', workspace: 'ws-a', created_by: MEMBER, status: 'review' })
    fs.mkdirSync(path.join(MEM, String(id)), { recursive: true })
    fs.writeFileSync(path.join(MEM, String(id), 'NOTES.md'), 'private scratch words\n')
    const r = await call(`/${id}/verification`, asMember())
    expect(r.json.artifact).toEqual({ exists: false, preview: null, truncated: false, size: null, modified_at: null })
  })
})
