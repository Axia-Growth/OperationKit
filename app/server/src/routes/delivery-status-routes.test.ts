import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * Shipping pipeline over HTTP (L-27 B6, obj 902857), on the REAL routers behind
 * the REAL agentKeyGuard and a temp DB:
 *   - GET /api/objectives/:id/verification carries `delivery` (the three steps);
 *   - GET /api/loops/:id/delivery lists the pipelines of a loop's merged cards;
 *   - it answers with DRIFT_GUARD=off and no checkout (an image install);
 *   - a member gets exactly what an admin gets: step states only;
 *   - a card or loop with no pull request has no pipeline;
 *   - a source that cannot be read is "unknown", never done.
 */
// db/index.ts's import graph reaches node-pty; nothing here opens a terminal.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in this test') } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-delivery-routes-'))
const sha = (c: string) => c.repeat(40)
// Private history, oldest first. The server runs LIVE.
const OLD = sha('1')
const MERGE_LIVE = sha('2')
const LIVE = sha('3')
const MERGE_WAITING = sha('4')
const ORDER = [OLD, MERGE_LIVE, LIVE, MERGE_WAITING]
const PRIVATE = 'acme/app'
const PUBLIC = 'acme/app-public'

process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-delivery-routes-xxxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.OBJECTIVE_MEMORY_ROOT = path.join(TMP, 'memory')
process.env.AGENT_FILES_DIR = fs.mkdtempSync(path.join(TMP, 'agents-'))
process.env.AGENT_CHAT_BUILTINS = '0'
// An image install: no drift guard, no live checkout (the folder is not a git repo).
process.env.DRIFT_GUARD = 'off'
process.env.CC_REPO_DIR = path.join(TMP, 'no-checkout')
process.env.GIT_SHA = LIVE
process.env.HARNESS_REPO = PRIVATE
process.env.CC_OSS_SYNC_PUBLIC_REPO = PUBLIC

/** GitHub as the test sees it. `down` = every read fails. */
const github = {
  down: false,
  prs: new Map<number, unknown>(),
  /** The private commit public main was last built from. */
  publicUpstream: OLD as string | null,
}
const full = (s: string) => ORDER.find(x => x.startsWith(s)) ?? null

async function gh(_file: string, args: string[]): Promise<string> {
  if (github.down) throw new Error('gh: HTTP 503')
  if (args[0] === 'pr' && args[1] === 'view') {
    const reply = github.prs.get(Number(args[2]))
    if (!reply) throw new Error('gh: not found')
    // The verification strip and the pipeline read the same PR with different fields.
    return JSON.stringify(reply)
  }
  if (args[0] === 'pr' && args[1] === 'list') return '[]'
  const cmp = /^repos\/acme\/app\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(args[1] ?? '')
  if (cmp) {
    const a = full(cmp[1]); const b = full(cmp[2])
    if (!a || !b) throw new Error('gh: Not Found (HTTP 404)')
    return ORDER.indexOf(a) === ORDER.indexOf(b) ? 'identical' : ORDER.indexOf(a) < ORDER.indexOf(b) ? 'ahead' : 'behind'
  }
  const one = /^repos\/acme\/app\/commits\/([0-9a-f]+)$/.exec(args[1] ?? '')
  if (one) { const f = full(one[1]); if (!f) throw new Error('gh: Not Found (HTTP 404)'); return f }
  if (/^repos\/acme\/app-public\/commits\?sha=main&/.test(args[1] ?? '')) {
    return github.publicUpstream
      ? JSON.stringify({ date: '2026-12-10T09:00:00Z', message: `chore: sync from upstream (gated)\n\nUpstream-Commit: ${github.publicUpstream}\n` })
      : ''
  }
  throw new Error(`gh: unexpected ${args.join(' ')}`)
}

vi.mock('../services/card-github-exec.js', () => ({ cardGithubExec: () => ({ source: 'server_env', exec: gh }) }))
vi.mock('../services/grant-merge-github-auth.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveMergeGithubAuth: () => ({ source: 'server_env', exec: gh }),
}))

const { initDb, getDb } = await import('../db/index.js')
const { default: objectivesRouter } = await import('./objectives.js')
const { default: loopsRouter, setLoopBotDepsForTest } = await import('./loops.js')
const { agentKeyGuard, requiredScope } = await import('../middleware/agent-key-guard.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { resetDeliveryCache } = await import('../services/delivery-status.js')
const { resetVerificationCache } = await import('../services/card-verification.js')
const { DELIVERY_REASONS } = await import('../../../shared/delivery-status.js')

const WS = 'ws-alpha'
const ADMIN = 1
const MEMBER = 2 // sees every card of WS
const OWN = 3 // sees only its own cards in WS
const OUTSIDER = 4 // another workspace

let server: http.Server
let baseUrl: string
let keyWs: string
let loopId: number
let emptyLoopId: number
const cards: Record<string, number> = {}

type Res = { status: number; json: Record<string, any>; text: string }
const token = (id: number) => jwt.sign({ id, username: `user${id}`, role: id === ADMIN ? 'admin' : 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
const asUser = (id: number) => ({ Cookie: `token=${token(id)}` })
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` })

async function call(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Res> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: Record<string, any> = {}
  try { json = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, json, text }
}

function card(key: string, owner: number, pr: { n: number; state: string; repo?: string } | null): number {
  const db = getDb()
  const id = Number(db.prepare(
    `INSERT INTO objectives (title, description, workspace, status, type, category, created_by, assigned_user_id, origin, updated_at)
     VALUES (?, '', ?, 'done', 'task', 'general', ?, ?, 'manual', datetime('now'))`,
  ).run(key, WS, owner, owner).lastInsertRowid)
  if (pr) {
    const repo = pr.repo ?? PRIVATE
    db.prepare('INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, title, state) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, repo, pr.n, `https://github.com/${repo}/pull/${pr.n}`, key, pr.state)
  }
  cards[key] = id
  return id
}

const merged = (oid: string) => ({ state: 'MERGED', mergedAt: '2026-12-10T08:00:00Z', mergeCommit: { oid }, mergeStateStatus: 'UNKNOWN', statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] })
const stepStates = (d: { steps: Array<{ key: string; state: string }> }) => d.steps.map(s => `${s.key}:${s.state}`)

beforeAll(async () => {
  initDb()
  const db = getDb()
  for (const id of [ADMIN, MEMBER, OWN, OUTSIDER]) {
    db.prepare(`INSERT OR REPLACE INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `user${id}`, id === ADMIN ? 'admin' : 'member')
  }
  for (const ws of [WS, 'ws-other']) db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(ws, ws)
  const member = db.prepare('INSERT INTO user_workspaces (user_id, workspace, role, objective_visibility) VALUES (?, ?, ?, ?)')
  member.run(MEMBER, WS, 'member', 'all')
  member.run(OWN, WS, 'member', 'own')
  member.run(OUTSIDER, 'ws-other', 'member', 'all')
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
  setLoopBotDepsForTest({
    installedBotSlugs: () => ['dev-bot'],
    botWorkspaceAllowlist: () => null,
    botMayUseWorkspace: () => true,
  })
  const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'alpha connector', workspaces: [WS] })
  if (!issued.ok) throw new Error(issued.error)
  keyWs = issued.key.token

  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use(agentKeyGuard)
  app.use('/api/objectives', objectivesRouter)
  app.use('/api/loops', loopsRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`

  card('live', MEMBER, { n: 11, state: 'merged' })
  card('waiting', MEMBER, { n: 12, state: 'merged' })
  card('open', MEMBER, { n: 13, state: 'open' })
  card('no-pr', MEMBER, null)
  card('other-repo', MEMBER, { n: 14, state: 'merged', repo: 'acme/client-site' })
  card('own-live', OWN, { n: 15, state: 'merged' })

  const started = await call('POST', '/api/loops', asUser(ADMIN), { workspace: WS, owner_bot: 'dev-bot', goal: 'Every part is live', title: 'Ship it', file_anyway: true })
  loopId = started.json.loop.id
  const linked = await call('POST', `/api/loops/${loopId}/cards`, bearer(keyWs), { card_ids: Object.values(cards), as_bot: 'dev-bot' })
  expect(linked.status).toBe(200)
  const empty = await call('POST', '/api/loops', asUser(ADMIN), { workspace: WS, owner_bot: 'dev-bot', goal: 'Nothing merged', title: 'Research only', file_anyway: true })
  emptyLoopId = empty.json.loop.id
  const e1 = card('loop2-no-pr', MEMBER, null)
  const e2 = card('loop2-open', MEMBER, { n: 16, state: 'open' })
  await call('POST', `/api/loops/${emptyLoopId}/cards`, bearer(keyWs), { card_ids: [e1, e2], as_bot: 'dev-bot' })
})

afterAll(async () => {
  setLoopBotDepsForTest(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  resetDeliveryCache()
  resetVerificationCache()
  github.down = false
  github.publicUpstream = OLD
  github.prs = new Map<number, unknown>([
    [11, merged(MERGE_LIVE)],
    [12, merged(MERGE_WAITING)],
    [13, { state: 'OPEN', mergedAt: null, mergeCommit: null, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }],
    [14, merged(MERGE_LIVE)],
    [15, merged(MERGE_LIVE)],
    [16, { state: 'OPEN', mergedAt: null, mergeCommit: null, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }],
  ])
})

describe('GET /api/objectives/:id/verification → delivery', () => {
  it('works with DRIFT_GUARD=off and no checkout: merged and live, not yet in the public repo', async () => {
    expect(process.env.DRIFT_GUARD).toBe('off')
    const r = await call('GET', `/api/objectives/${cards.live}/verification`, asUser(MEMBER))
    expect(r.status).toBe(200)
    expect(stepStates(r.json.delivery)).toEqual(['merged:done', 'synced:not_yet', 'live:done'])
    expect(r.json.delivery.steps[0].at).toBe('2026-12-10T08:00:00.000Z')
  })

  it('merged, synced and live once public main is built from a commit that contains the merge', async () => {
    github.publicUpstream = LIVE
    const r = await call('GET', `/api/objectives/${cards.live}/verification`, asUser(MEMBER))
    expect(stepStates(r.json.delivery)).toEqual(['merged:done', 'synced:done', 'live:done'])
    expect(r.json.delivery.steps[1].at).toBe('2026-12-10T09:00:00.000Z')
  })

  it('merged after the running commit: not live, whatever was merged', async () => {
    const r = await call('GET', `/api/objectives/${cards.waiting}/verification`, asUser(MEMBER))
    expect(stepStates(r.json.delivery)).toEqual(['merged:done', 'synced:not_yet', 'live:not_yet'])
    expect(r.json.delivery.steps[2].reason).toBe('waiting_for_deploy')
  })

  it('an open pull request: nothing has shipped yet', async () => {
    const r = await call('GET', `/api/objectives/${cards.open}/verification`, asUser(MEMBER))
    expect(stepStates(r.json.delivery)).toEqual(['merged:not_yet', 'synced:not_yet', 'live:not_yet'])
  })

  it('no pipeline on a card with no pull request, or one on a repo that is not this install', async () => {
    const none = await call('GET', `/api/objectives/${cards['no-pr']}/verification`, asUser(MEMBER))
    expect(none.status).toBe(200)
    expect(none.json.delivery).toBeNull()
    const other = await call('GET', `/api/objectives/${cards['other-repo']}/verification`, asUser(MEMBER))
    expect(other.json.delivery).toBeNull()
  })

  it('GitHub unreadable and no checkout: the merge is from the stored row, the rest is Not known, never Live', async () => {
    github.down = true
    const r = await call('GET', `/api/objectives/${cards.live}/verification`, asUser(MEMBER))
    expect(r.status).toBe(200)
    expect(stepStates(r.json.delivery)).toEqual(['merged:done', 'synced:unknown', 'live:unknown'])
  })

  it('a member, an admin and an agent key get the same thing: step states only', async () => {
    const member = await call('GET', `/api/objectives/${cards.live}/verification`, asUser(MEMBER))
    const admin = await call('GET', `/api/objectives/${cards.live}/verification`, asUser(ADMIN))
    const key = await call('GET', `/api/objectives/${cards.live}/verification`, bearer(keyWs))
    const strip = (d: Record<string, any>) => ({ ...d, checked_at: null })
    expect(strip(member.json.delivery)).toEqual(strip(admin.json.delivery))
    expect(strip(key.json.delivery)).toEqual(strip(admin.json.delivery))
    expect(Object.keys(member.json.delivery).sort()).toEqual(['checked_at', 'pr_number', 'pr_url', 'steps'])
    for (const s of member.json.delivery.steps) {
      expect(Object.keys(s).sort()).toEqual(['at', 'key', 'reason', 'state'])
      if (s.reason) expect(DELIVERY_REASONS).toContain(s.reason)
    }
    const text = JSON.stringify(member.json.delivery)
    for (const hidden of [LIVE, LIVE.slice(0, 12), MERGE_LIVE, MERGE_LIVE.slice(0, 12), OLD, PUBLIC, 'no-checkout', TMP]) expect(text).not.toContain(hidden)
  })

  it('someone who cannot read the card gets a 404, not a pipeline', async () => {
    expect((await call('GET', `/api/objectives/${cards.live}/verification`, asUser(OWN))).status).toBe(404)
    expect((await call('GET', `/api/objectives/${cards.live}/verification`, asUser(OUTSIDER))).status).toBe(404)
  })
})

describe('GET /api/loops/:id/delivery', () => {
  it('lists the merged cards of the loop, newest first, with DRIFT_GUARD=off', async () => {
    const r = await call('GET', `/api/loops/${loopId}/delivery`, asUser(MEMBER))
    expect(r.status).toBe(200)
    expect(r.json.loop_id).toBe(loopId)
    // open, no-pr and other-repo have no merged pull request on this install's code.
    expect(r.json.cards.map((c: { id: number }) => c.id)).toEqual([cards['own-live'], cards.waiting, cards.live])
    const byId = new Map<number, any>(r.json.cards.map((c: any) => [c.id, c]))
    expect(stepStates(byId.get(cards.live).delivery)).toEqual(['merged:done', 'synced:not_yet', 'live:done'])
    expect(stepStates(byId.get(cards.waiting).delivery)).toEqual(['merged:done', 'synced:not_yet', 'live:not_yet'])
    expect(r.json.more).toBe(0)
  })

  it('a member sees only the cards they can open, and only step states', async () => {
    const own = await call('GET', `/api/loops/${loopId}/delivery`, asUser(OWN))
    expect(own.status).toBe(200)
    expect(own.json.cards.map((c: { id: number }) => c.id)).toEqual([cards['own-live']])
    const member = await call('GET', `/api/loops/${loopId}/delivery`, asUser(MEMBER))
    const admin = await call('GET', `/api/loops/${loopId}/delivery`, asUser(ADMIN))
    const strip = (j: Record<string, any>) => JSON.stringify(j).replace(/"checked_at":"[^"]+"/g, '')
    expect(strip(member.json)).toBe(strip(admin.json))
    for (const hidden of [LIVE, LIVE.slice(0, 12), MERGE_LIVE, MERGE_WAITING, PUBLIC, 'no-checkout', TMP]) expect(member.text).not.toContain(hidden)
    for (const c of member.json.cards) expect(Object.keys(c).sort()).toEqual(['delivery', 'id', 'title'])
  })

  it('a loop with no merged pull request has no pipeline', async () => {
    const r = await call('GET', `/api/loops/${emptyLoopId}/delivery`, asUser(MEMBER))
    expect(r.status).toBe(200)
    expect(r.json.cards).toEqual([])
  })

  it('a card whose pull request GitHub now says was closed without merging is left out', async () => {
    github.prs.set(12, { state: 'CLOSED', mergedAt: null, mergeCommit: null, statusCheckRollup: [] })
    const r = await call('GET', `/api/loops/${loopId}/delivery`, asUser(MEMBER))
    expect(r.json.cards.map((c: { id: number }) => c.id)).toEqual([cards['own-live'], cards.live])
  })

  it('a loop outside the view is a 404; an unknown parameter is a 400', async () => {
    expect((await call('GET', `/api/loops/${loopId}/delivery`, asUser(OUTSIDER))).status).toBe(404)
    expect((await call('GET', `/api/loops/${loopId}/delivery?fields=all`, asUser(MEMBER))).status).toBe(400)
  })

  it('is read-only and not on the agent-key surface', async () => {
    expect(requiredScope('GET', `/api/loops/${loopId}/delivery`, {})).toEqual({ kind: 'off_surface' })
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call(method, `/api/loops/${loopId}/delivery`, asUser(ADMIN), {})
      expect(r.status).toBe(404)
    }
  })

  it('reading it writes nothing', async () => {
    const db = getDb()
    const snapshot = () => JSON.stringify({
      prs: db.prepare('SELECT * FROM objective_prs ORDER BY id').all(),
      cards: db.prepare('SELECT id, status, updated_at FROM objectives ORDER BY id').all(),
      deploys: db.prepare('SELECT COUNT(*) AS n FROM dev_ops_deploys').get(),
      events: db.prepare('SELECT COUNT(*) AS n FROM loop_events').get(),
    })
    const before = snapshot()
    await call('GET', `/api/loops/${loopId}/delivery?refresh=1`, asUser(MEMBER))
    await call('GET', `/api/objectives/${cards.live}/verification?refresh=1`, asUser(MEMBER))
    expect(snapshot()).toBe(before)
  })
})
