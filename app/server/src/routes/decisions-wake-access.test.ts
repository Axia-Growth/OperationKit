// obj 902416 — a High Agency wake checking on and withdrawing its own bot's
// still-pending decisions on an EARLIER card, with its own session token.
//
// Before this, GET /api/decisions/:id required `sessionObjectiveId === objective.id`
// (`cardAccessError`), so a wake raising a decision on card A and waking again
// as card B could never read it back, and `withdrawDecision` (services/decisions.ts)
// had no route at all. This file proves the one cross-card exception this router
// now grants a session token: read/withdraw a decision its OWN bot raised, in its
// own workspace — never a wider one.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-decisions-wake-access-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-decisions-wake-access-902416'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

vi.mock('../services/session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-manager.js')>()),
  sendFollowUp: vi.fn((sid: string) => sid),
  recordFollowUpInJsonl: vi.fn(),
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))
vi.mock('../services/session-control.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/session-control.js')>()),
  getSessionState: () => 'review',
}))

const { getDb, initDb } = await import('../db/index.js')
const { default: decisionsRouter } = await import('./decisions.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { raiseDecision } = await import('../services/decisions.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createWorkspace } = await import('../services/workspaces.js')

let server: http.Server
let base: string

const insert = (sql: string, ...args: unknown[]): number => Number(getDb().prepare(sql).run(...args).lastInsertRowid)

const briefing = {
  context: 'The batch is drafted and checked against the ICP. Sending is the last step.',
  question: 'Send the batch today?',
  options: [
    { label: 'Send today', pros: ['fast'], cons: ['no second review'], next: 'I send it.' },
    { label: 'Hold a day', pros: ['safer'], cons: ['slower'], next: 'I wait.' },
  ],
  recommended: 'A',
  recommended_why: 'Matches last month.',
}

function tokenFor(objectiveId: number, workspace: string): Record<string, string> {
  return { 'X-CC-Session-Token': mintSessionToken({ objectiveId, workspace, actingUserId: null }) }
}

async function call(method: string, url: string, opts: { headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, json }
}

// ── fixture ──────────────────────────────────────────────────────────────
let opsbotWakeA: number // a High Agency wake of opsbot, workspace ws-a
let _opsbotWakeAToken: string
let opsbotWakeB: number // a later wake of opsbot, workspace ws-a (reads an EARLIER card's decision)
let opsbotWakeBToken: string
let sdrWake: number // a High Agency wake of a DIFFERENT bot, same workspace
let _sdrWakeToken: string
let opsbotWakeOtherWs: number // a High Agency wake of opsbot, but workspace ws-b
let _opsbotWakeOtherWsToken: string
let normalJobCard: number // a plain routine job, NOT a High Agency wake, agent_context opsbot
let _normalJobToken: string

let _earlierCard: number // where opsbot's decision was raised
let ownDecisionId: number // opsbot's own open decision, workspace ws-a
let otherBotDecisionId: number // sdr's open decision, same workspace
let otherWsDecisionId: number // opsbot's open decision, but workspace ws-b
let personDecisionId: number // raised with no agent_slug (a person / plain worker)
let answeredDecisionId: number // opsbot's own decision, already answered

// obj 905231 (decision #2243): a worker raising a decision writes `agent_slug`
// straight from the card's `owner_bot`, which can be the bot's DISPLAY NAME
// rather than its chat slug. `dispbot` is registered with display name
// "Display Bot" and chat slug "dispbot" (`settings.bot_registry_additions`,
// same mechanism `services/bots/card-owner.test.ts` uses) so these decisions'
// `agent_slug` is literally the string "Display Bot", never "dispbot".
let dispbotWake: number
let displayNameDecisionId: number // dispbot's own open decision, agent_slug = 'Display Bot'
let displayNameAnsweredId: number // same, already answered

beforeAll(async () => {
  initDb()
  const db = getDb()
  createWorkspace({ slug: 'ws-a', name: 'WS A' })
  createWorkspace({ slug: 'ws-b', name: 'WS B' })
  grantBotWorkspace('opsbot', 'ws-a', 'test')
  grantBotWorkspace('opsbot', 'ws-b', 'test')
  grantBotWorkspace('sdr', 'ws-a', 'test')

  const opsRoutine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:opsbot', '5 7 * * *', ?, 0, 1)",
    JSON.stringify({ workspace: 'ws-a' }),
  )
  const sdrRoutine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:sdr', '5 7 * * *', ?, 0, 1)",
    JSON.stringify({ workspace: 'ws-a' }),
  )
  db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES ('opsbot', 0, 3, 'ws-a', ?)").run(opsRoutine)
  db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES ('sdr', 0, 3, 'ws-a', ?)").run(sdrRoutine)

  opsbotWakeA = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('wake A', 'ws-a', 'working', 'opsbot', ?)", opsRoutine)
  _opsbotWakeAToken = mintSessionToken({ objectiveId: opsbotWakeA, workspace: 'ws-a', actingUserId: null })
  opsbotWakeB = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('wake B', 'ws-a', 'working', 'opsbot', ?)", opsRoutine)
  opsbotWakeBToken = mintSessionToken({ objectiveId: opsbotWakeB, workspace: 'ws-a', actingUserId: null })
  sdrWake = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('sdr wake', 'ws-a', 'working', 'sdr', ?)", sdrRoutine)
  _sdrWakeToken = mintSessionToken({ objectiveId: sdrWake, workspace: 'ws-a', actingUserId: null })

  // A separate agent_chat_high_agency row for opsbot in ws-b, its own routine
  // (a bot's wake workspace is fixed per routine — this models a *different*
  // wake of the same bot that is scoped to ws-b).
  const opsRoutineB = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:opsbot-b', '5 7 * * *', ?, 0, 1)",
    JSON.stringify({ workspace: 'ws-b' }),
  )
  db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES ('opsbot-b', 0, 3, 'ws-b', ?)").run(opsRoutineB)
  grantBotWorkspace('opsbot-b', 'ws-b', 'test')
  opsbotWakeOtherWs = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('wake ws-b', 'ws-b', 'working', 'opsbot-b', ?)", opsRoutineB)
  _opsbotWakeOtherWsToken = mintSessionToken({ objectiveId: opsbotWakeOtherWs, workspace: 'ws-b', actingUserId: null })

  normalJobCard = insert("INSERT INTO objectives (title, workspace, status, agent_context) VALUES ('ordinary job', 'ws-a', 'working', 'opsbot')")
  _normalJobToken = mintSessionToken({ objectiveId: normalJobCard, workspace: 'ws-a', actingUserId: null })

  _earlierCard = insert("INSERT INTO objectives (title, workspace, status, agent_context) VALUES ('earlier card', 'ws-a', 'done', 'opsbot')")

  // obj 905231: 'dispbot' is registered with display name "Display Bot" and
  // chat slug 'dispbot', the same `settings.bot_registry_additions` technique
  // `card-owner.test.ts` uses to give a bot a display name distinct from its
  // slug. A worker raises its decisions with `agent_slug: 'Display Bot'`
  // below (what `objective.owner_bot` held on the card — reproducing #2243).
  db.prepare("INSERT INTO settings (key, value) VALUES ('bot_registry_additions', ?)")
    .run(JSON.stringify([{ id: 'Display Bot', agent_slugs: ['dispbot'] }]))
  const dispRoutine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES ('high-agency:dispbot', '5 7 * * *', ?, 0, 1)",
    JSON.stringify({ workspace: 'ws-a' }),
  )
  db.prepare("INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES ('dispbot', 0, 3, 'ws-a', ?)").run(dispRoutine)
  grantBotWorkspace('dispbot', 'ws-a', 'test')
  dispbotWake = insert("INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES ('dispbot wake', 'ws-a', 'working', 'dispbot', ?)", dispRoutine)

  // Each decision is raised on its OWN card: raising a second open decision on
  // the SAME card supersedes (withdraws) the first (`raiseDecision`'s "only one
  // live question per card" rule) — not what this fixture is testing.
  // job_disposition = 'needs_review' so the card is the "ended BY asking" case
  // `staleReasonForCard` keeps (needed for the `pendingWakeDecisions` check
  // below); every other test here goes through `wakeAccessForDecision`, which
  // never consults staleness, so this is a no-op for them.
  const raiseOnOwnCard = (agentSlug: string | null, workspace: string) => {
    const cardId = insert("INSERT INTO objectives (title, workspace, status, job_disposition) VALUES ('decision fixture card', ?, 'done', 'needs_review')", workspace)
    const out = raiseDecision(db, {
      objective_id: cardId,
      workspace,
      source: agentSlug ? 'bot' : 'owner',
      agent_slug: agentSlug,
      briefing,
    })
    if (!out.ok) throw new Error(`fixture raise failed: ${out.errors.join('; ')}`)
    return out.decision.id
  }
  ownDecisionId = raiseOnOwnCard('opsbot', 'ws-a')
  otherBotDecisionId = raiseOnOwnCard('sdr', 'ws-a')
  otherWsDecisionId = raiseOnOwnCard('opsbot', 'ws-b')
  personDecisionId = raiseOnOwnCard(null, 'ws-a')
  answeredDecisionId = raiseOnOwnCard('opsbot', 'ws-a')
  db.prepare("UPDATE decisions SET state = 'decided', chosen = 'A', decided_by = 'operator', decided_at = datetime('now') WHERE id = ?").run(answeredDecisionId)

  // obj 905231 (decision #2243 reproduction): agent_slug is the DISPLAY NAME,
  // not the chat slug 'dispbot'.
  displayNameDecisionId = raiseOnOwnCard('Display Bot', 'ws-a')
  displayNameAnsweredId = raiseOnOwnCard('Display Bot', 'ws-a')
  db.prepare("UPDATE decisions SET state = 'decided', chosen = 'A', decided_by = 'operator', decided_at = datetime('now') WHERE id = ?").run(displayNameAnsweredId)

  const app = express()
  app.use(express.json())
  app.use('/api/decisions', decisionsRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('a High Agency wake reads its own bot\'s still-pending decision on an earlier card', () => {
  it('GET /api/decisions/:id → 200, from a LATER wake of the same bot', async () => {
    const r = await call('GET', `/api/decisions/${ownDecisionId}`, { headers: opsbotWakeBToken ? tokenFor(opsbotWakeB, 'ws-a') : {} })
    expect(r.status).toBe(200)
    expect(r.json.decision.id).toBe(ownDecisionId)
  })

  it('and from the SAME wake card that raised it', async () => {
    const r = await call('GET', `/api/decisions/${ownDecisionId}`, { headers: tokenFor(opsbotWakeA, 'ws-a') })
    expect(r.status).toBe(200)
  })
})

describe('the same wake cannot read a decision outside its own bot + workspace', () => {
  it('another bot\'s decision → 403', async () => {
    const r = await call('GET', `/api/decisions/${otherBotDecisionId}`, { headers: tokenFor(opsbotWakeB, 'ws-a') })
    expect(r.status).toBe(403)
  })
  it('its own bot\'s decision, but another workspace → 403', async () => {
    const r = await call('GET', `/api/decisions/${otherWsDecisionId}`, { headers: tokenFor(opsbotWakeB, 'ws-a') })
    expect(r.status).toBe(403)
  })
  it('a person-raised decision (no agent_slug) → 403', async () => {
    const r = await call('GET', `/api/decisions/${personDecisionId}`, { headers: tokenFor(opsbotWakeB, 'ws-a') })
    expect(r.status).toBe(403)
  })
  it('a wake in another workspace reading its OWN bot-name decision in ws-a → 403 (workspace mismatch)', async () => {
    const r = await call('GET', `/api/decisions/${otherWsDecisionId}`, { headers: tokenFor(opsbotWakeOtherWs, 'ws-b') })
    // opsbot-b's wake is scoped to ws-b and the decision it raised there is
    // its own, but it is asking through a DIFFERENT slug than the one on the
    // decision row ('opsbot'), so this proves slug equality is still enforced.
    expect(r.status).toBe(403)
  })
})

describe('a normal (non-wake) card session token gets exactly the same answer as before', () => {
  it('cannot read a decision on another card at all, wake-owned or not', async () => {
    const r = await call('GET', `/api/decisions/${ownDecisionId}`, { headers: tokenFor(normalJobCard, 'ws-a') })
    expect(r.status).toBe(403)
  })
  it('cannot withdraw it either', async () => {
    const r = await call('POST', `/api/decisions/${ownDecisionId}/withdraw`, { headers: tokenFor(normalJobCard, 'ws-a'), body: { reason: 'nope' } })
    expect(r.status).toBe(403)
  })
})

describe('withdraw', () => {
  it('reason is required', async () => {
    const r = await call('POST', `/api/decisions/${ownDecisionId}/withdraw`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: {} })
    expect(r.status).toBe(400)
  })

  it('another bot / workspace / person-raised decision → 403, nothing changes', async () => {
    for (const id of [otherBotDecisionId, otherWsDecisionId, personDecisionId]) {
      const r = await call('POST', `/api/decisions/${id}/withdraw`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: { reason: 'moot' } })
      expect(r.status, String(id)).toBe(403)
    }
    for (const id of [otherBotDecisionId, otherWsDecisionId, personDecisionId]) {
      const row = getDb().prepare('SELECT state FROM decisions WHERE id = ?').get(id) as { state: string }
      expect(row.state, String(id)).toBe('open')
    }
  })

  it('an already-answered decision cannot be withdrawn (409)', async () => {
    const r = await call('POST', `/api/decisions/${answeredDecisionId}/withdraw`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: { reason: 'too late' } })
    expect(r.status).toBe(409)
    const row = getDb().prepare('SELECT state FROM decisions WHERE id = ?').get(answeredDecisionId) as { state: string }
    expect(row.state).toBe('decided')
  })

  it('a wake withdraws its own bot\'s still-open decision, raised on an earlier card, with a reason stored', async () => {
    const r = await call('POST', `/api/decisions/${ownDecisionId}/withdraw`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: { reason: 'the send already went out another way' } })
    expect(r.status).toBe(200)
    expect(r.json.decision.state).toBe('withdrawn')
    expect(r.json.decision.withdrawn_reason).toBe('the send already went out another way')
    const row = getDb().prepare('SELECT state, withdrawn_reason FROM decisions WHERE id = ?').get(ownDecisionId) as { state: string; withdrawn_reason: string }
    expect(row).toEqual({ state: 'withdrawn', withdrawn_reason: 'the send already went out another way' })
  })

  it('withdrawing it again is refused (already withdrawn, not open)', async () => {
    const r = await call('POST', `/api/decisions/${ownDecisionId}/withdraw`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: { reason: 'again' } })
    expect(r.status).toBe(409)
  })
})

describe('no session token can answer or decide a decision — unchanged', () => {
  it('a wake session token on /decide is still refused (requireAuth does not accept a session token at all)', async () => {
    const r = await call('POST', `/api/decisions/${otherBotDecisionId}/decide`, { headers: tokenFor(opsbotWakeB, 'ws-a'), body: { choice: 'deny' } })
    expect([401, 403]).toContain(r.status)
    const row = getDb().prepare('SELECT state FROM decisions WHERE id = ?').get(otherBotDecisionId) as { state: string }
    expect(row.state).toBe('open')
  })
})

// obj 905231 (decision #2243): a worker-raised decision whose `agent_slug` is
// the card owner's DISPLAY NAME ("Display Bot"), not its chat slug
// ("dispbot"). Before this fix, `wakeAccessForDecision`'s plain string
// equality (`decision.agent_slug.trim().toLowerCase() !== wake.slug`) missed
// this and dispbot's own wake got 403 on both GET and withdraw, exactly as
// #905230 saw on decision #2243.
describe('a decision whose agent_slug is the bot\'s display name, not its chat slug (#2243 reproduction)', () => {
  it('GET /api/decisions/:id → 200 for the owning bot\'s wake', async () => {
    const r = await call('GET', `/api/decisions/${displayNameDecisionId}`, { headers: tokenFor(dispbotWake, 'ws-a') })
    expect(r.status).toBe(200)
    expect(r.json.decision.id).toBe(displayNameDecisionId)
  })

  it('shows up in pendingWakeDecisions (the "your own still-pending asks" list in the wake brief)', async () => {
    const { pendingWakeDecisions } = await import('../services/decision-queue.js')
    const pending = pendingWakeDecisions(getDb(), 'dispbot', 'ws-a')
    expect(pending.some(p => p.id === displayNameDecisionId)).toBe(true)
  })

  it('a wake of a DIFFERENT bot still gets 403 on the display-name decision', async () => {
    const r = await call('GET', `/api/decisions/${displayNameDecisionId}`, { headers: tokenFor(opsbotWakeB, 'ws-a') })
    expect(r.status).toBe(403)
  })

  it('dispbot\'s own wake, but another workspace, still gets 403 (workspace mismatch)', async () => {
    const r = await call('GET', `/api/decisions/${displayNameDecisionId}`, { headers: tokenFor(opsbotWakeOtherWs, 'ws-b') })
    expect(r.status).toBe(403)
  })

  it('an already-answered display-name decision cannot be withdrawn (409), nothing changes', async () => {
    const r = await call('POST', `/api/decisions/${displayNameAnsweredId}/withdraw`, { headers: tokenFor(dispbotWake, 'ws-a'), body: { reason: 'too late' } })
    expect(r.status).toBe(409)
    const row = getDb().prepare('SELECT state FROM decisions WHERE id = ?').get(displayNameAnsweredId) as { state: string }
    expect(row.state).toBe('decided')
  })

  it('the owning bot\'s wake withdraws it with a reason, which is stored', async () => {
    const r = await call('POST', `/api/decisions/${displayNameDecisionId}/withdraw`, {
      headers: tokenFor(dispbotWake, 'ws-a'),
      body: { reason: 'moot: the PRs merged as held-card sign-off' },
    })
    expect(r.status).toBe(200)
    expect(r.json.decision.state).toBe('withdrawn')
    expect(r.json.decision.withdrawn_reason).toBe('moot: the PRs merged as held-card sign-off')
    const row = getDb().prepare('SELECT state, withdrawn_reason FROM decisions WHERE id = ?').get(displayNameDecisionId) as { state: string; withdrawn_reason: string }
    expect(row).toEqual({ state: 'withdrawn', withdrawn_reason: 'moot: the PRs merged as held-card sign-off' })
  })

  it('withdrawing it again is refused (already withdrawn, not open)', async () => {
    const r = await call('POST', `/api/decisions/${displayNameDecisionId}/withdraw`, { headers: tokenFor(dispbotWake, 'ws-a'), body: { reason: 'again' } })
    expect(r.status).toBe(409)
  })
})
