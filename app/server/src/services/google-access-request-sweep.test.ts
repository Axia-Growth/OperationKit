/**
 * obj 902883 — Needs access: stale Google access requests clear themselves,
 * and Google is never reported unconfigured when its client is saved.
 *
 * Card #902107 asked for Drive (bot_scope) on 2026-12-08, the owner chose a
 * route without Google, the card ran to a PR, and it still showed under Needs
 * access with "This server has no Google sign-in app yet" while the client
 * keys sat in the secrets store (not hydrated into this process).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gareq-902883-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-902883'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 23).toString('base64')
process.env.APP_BASE_URL = 'https://ok.example.test'
delete process.env.GOOGLE_OAUTH_CLIENT_ID
delete process.env.GOOGLE_OAUTH_CLIENT_SECRET

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { getDb, initDb } = await import('../db/index.js')
const store = await import('./secrets-store.js')
const google = await import('./user-google-connections.js')
const { recordGoogleAccessRequest, getGoogleAccessRequest } = await import('./google-access-requests.js')
const { raiseDecision } = await import('./decisions.js')
const { listAccessNeeds, needStateForCard } = await import('./decision-access.js')
const { sweepStaleGoogleAccessRequests, staleGoogleAccessReason } = await import('./google-access-request-sweep.js')

type Loose = any
const WS = 'your-org'
const OWNER = 1
const NO_APP = 'This server has no Google sign-in app yet'
const REQUESTED = '2026-12-08 15:10:00'
const LATER = '2026-12-09 10:00:00'
const EARLIER = '2026-12-07 09:00:00'
const admin = { id: OWNER, isAdmin: true }

const driveBrief = {
  context: 'The DNC update needs the CSV Operator sent. Card workers cannot read Drive right now, so the run stopped.',
  question: 'Where should the card read the CSV from?',
  options: [
    { label: 'Add Google Drive read access', pros: ['Reads it in place'], cons: ['One more permission'], next: 'Once Drive read access is on the card, I re-run the update.' },
    { label: 'Use the copy in the workspace folder', pros: ['Nothing to grant'], cons: ['One manual copy'], next: 'I read the CSV from the private workspace folder and carry on.' },
  ],
  recommended: 'B',
  recommended_why: 'Nothing to grant and the file is already there.',
}

function card(status = 'review'): number {
  return Number(getDb().prepare(
    `INSERT INTO objectives (title, agent_context, workspace, project, created_by, status) VALUES ('Example4: update DNC list', 'general', ?, 'example-platform', ?, ?)`,
  ).run(WS, OWNER, status).lastInsertRowid)
}

function request(id: number, at = REQUESTED): void {
  recordGoogleAccessRequest({ objectiveId: id, ownerUserId: OWNER, kind: 'access', reason: 'bot_scope', tool: 'drive_get_file' })
  getDb().prepare('UPDATE card_google_access_requests SET updated_at = ?, created_at = ? WHERE objective_id = ?').run(at, at, id)
}

function decide(id: number, chosen: string, at: string): number {
  const r = raiseDecision(getDb(), { objective_id: id, source: 'worker', briefing: driveBrief } as Loose) as Loose
  expect(r.ok).toBe(true)
  getDb().prepare("UPDATE decisions SET state = 'decided', chosen = ?, decided_by = 'operator', decided_at = ?, updated_at = ? WHERE id = ?").run(chosen, at, at, r.decision.id)
  return r.decision.id
}

function session(id: number, startedAt: string, outcome: string): void {
  getDb().prepare(
    `INSERT INTO session_intel (objective_id, session_id, started_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, `cc-${id}-${Math.random().toString(36).slice(2)}`, startedAt, startedAt, outcome)
}

function pr(id: number, at: string): void {
  getDb().prepare(
    `INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, state, created_at) VALUES (?, 'your-org/example-platform', 1588, 'https://github.com/x/y/pull/1588', 'open', ?)`,
  ).run(id, at)
}

const listed = async (id: number) => (await listAccessNeeds(getDb(), admin)).some(i => i.kind === 'card' && i.objective_id === id)

function clearedLine(id: number): string | null {
  const row = getDb().prepare(
    "SELECT title FROM activity_log WHERE objective_id = ? AND json_extract(metadata, '$.kind') = 'google_access_request_cleared'",
  ).get(id) as { title: string } | undefined
  return row?.title ?? null
}

const driveNeed = { connector: google.CONNECTOR_ID, label: 'Google Drive', area: 'drive', level: 'read' } as Loose

beforeAll(() => {
  initDb()
  const db = getDb()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
})

describe('Google sign-in app from the secrets store (obj 902883)', () => {
  it('(e) absent from env AND the store: getOAuthClient is null and the state says no sign-in app', async () => {
    google.__resetOAuthClientStoreCacheForTests()
    expect(google.getOAuthClient()).toBeNull()
    expect(google.isGoogleConfigured()).toBe(false)
    const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(card()) as Loose
    const s = await needStateForCard(getDb(), o, driveNeed)
    expect(s.state).toBe('blocked')
    expect(s.text).toContain(NO_APP)
  })

  it('(d) absent from env but saved in the store: a client exists and the state never says no sign-in app', async () => {
    store.setSecret({ scope: { scopeType: 'global' }, key: 'GOOGLE_OAUTH_CLIENT_ID', value: 'cid-902883', actorUserId: OWNER })
    store.setSecret({ scope: { scopeType: 'global' }, key: 'GOOGLE_OAUTH_CLIENT_SECRET', value: 'not-a-real-secret', actorUserId: OWNER })
    await new Promise(r => setImmediate(r))
    expect(process.env.GOOGLE_OAUTH_CLIENT_ID).toBeUndefined()
    expect(process.env.GOOGLE_OAUTH_CLIENT_SECRET).toBeUndefined()
    expect(google.isGoogleConfigured()).toBe(true)
    const client = google.getOAuthClient()
    expect(client).not.toBeNull()
    expect(client!.clientId).toBe('cid-902883')
    const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(card()) as Loose
    const s = await needStateForCard(getDb(), o, driveNeed)
    expect(s.text ?? '').not.toContain(NO_APP)
    expect(s.state).toBe('connect')
    // Never put into the process env by the fallback.
    expect(process.env.GOOGLE_OAUTH_CLIENT_SECRET).toBeUndefined()
  })
})

describe('stale Google access requests (obj 902883)', () => {
  it('(c) a fresh request with no later progress is still listed and not swept', async () => {
    const id = card()
    request(id)
    session(id, EARLIER, 'success') // before the request: does not count
    decide(id, 'B', EARLIER) // answered before the request: does not count
    expect(await listed(id)).toBe(true)
    sweepStaleGoogleAccessRequests(getDb())
    expect(getGoogleAccessRequest(id)).not.toBeNull()
    expect(clearedLine(id)).toBeNull()
  })

  it('(a) a decision answered after the request with an option that needs no Google: omitted, then swept with a card line', async () => {
    const id = card()
    request(id)
    const did = decide(id, 'B', LATER)
    expect(await listed(id)).toBe(false)
    const r = sweepStaleGoogleAccessRequests(getDb())
    expect(r.cleared.map(c => c.objective_id)).toContain(id)
    expect(getGoogleAccessRequest(id)).toBeNull()
    expect(clearedLine(id)).toBe(`Google access request cleared: decision #${did} was answered with an option that needs no Google access`)
  })

  it('a later answer that DOES need Google keeps the request', async () => {
    const id = card()
    request(id)
    decide(id, 'A', LATER)
    expect(staleGoogleAccessReason(getDb(), getGoogleAccessRequest(id)!, { readOnly: true })).toBeNull()
    expect(await listed(id)).toBe(true)
  })

  it('(b) a later successful session: omitted, then swept with a card line', async () => {
    const id = card()
    request(id)
    session(id, LATER, 'success')
    expect(await listed(id)).toBe(false)
    sweepStaleGoogleAccessRequests(getDb())
    expect(getGoogleAccessRequest(id)).toBeNull()
    expect(clearedLine(id)).toMatch(/^Google access request cleared: a later session \(.+\) finished without asking for Google again$/)
  })

  it('(b) a PR opened after the request: omitted, then swept with a card line', async () => {
    const id = card()
    request(id)
    pr(id, LATER)
    expect(await listed(id)).toBe(false)
    sweepStaleGoogleAccessRequests(getDb())
    expect(getGoogleAccessRequest(id)).toBeNull()
    expect(clearedLine(id)).toBe('Google access request cleared: the card opened PR #1588 after asking')
  })

  it('a failed later session, or a session that asked again, does not clear it', async () => {
    const id = card()
    request(id)
    session(id, LATER, 'failed')
    expect(await listed(id)).toBe(true)
    // A session that started after the first ask but asked again: the request is newer than its start.
    session(id, '2026-12-09 12:00:00', 'success')
    request(id, '2026-12-09 12:30:00')
    expect(await listed(id)).toBe(true)
    sweepStaleGoogleAccessRequests(getDb())
    expect(getGoogleAccessRequest(id)).not.toBeNull()
  })

  it('a done or cancelled card is swept with a card line', () => {
    const id = card('done')
    request(id)
    sweepStaleGoogleAccessRequests(getDb())
    expect(getGoogleAccessRequest(id)).toBeNull()
    expect(clearedLine(id)).toBe('Google access request cleared: the card is done')
  })
})
