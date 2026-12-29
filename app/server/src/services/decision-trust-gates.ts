/**
 * Decision inbox Phase 3/3 (obj 904839): per-owner graduating trust with
 * auto-tightening. Table: db/schema/decision-trust-gates.ts. Numbers:
 * decision-trust-streaks.ts (the same ones the daily digest prints).
 *
 *   ask ──(streak qualifies)──▶ proposed ──(owner clicks Accept)──▶ open
 *    ▲                             │                                  │
 *    └──(owner Declines / streak   │       (flag / undo / reversal of a
 *        no longer qualifies)──────┘        gate-settled action)──▶ tightened ──(fresh streak)──▶ proposed
 *
 * Rules (each has a test in decision-trust-gates-904839.test.ts):
 *   - a streak is per (workspace, agent, category, owner); one owner's answers
 *     never qualify another owner's gate;
 *   - the floor (deploy, money, legal, destructive, sign-in, outside sends,
 *     access) is never proposed, opened or settled;
 *   - a proposal is shown only to its owner, and only that owner's click in the
 *     web app opens it. Nothing is ever auto-accepted;
 *   - while open, a raise in that key is settled with the recommended option,
 *     stored withdrawn and logged in decision_policy_audit (action `trust_gate`);
 *     a `merge_pr` gate only settles a PR that passes the Phase 2 safe-PR checks,
 *     and the merge itself goes through the same guarded quiet merge;
 *   - flag / undo of a gate-settled action, or the owner answering against the
 *     recommendation in that key, tightens the gate and resets the streak.
 *
 * Switch: `settings.decision_trust_gates_enabled`, default OFF. Off = nothing
 * here is read or written by the raise path, the sweep or the digest.
 */
import type Database from 'better-sqlite3'
import type { DecisionBriefing, RealDecisionKind } from '@operationkit/shared'
import { initDecisionTrustGatesSchema } from '../db/schema/decision-trust-gates.js'
import { decisionCategory } from './decision-digest.js'
import { classifyDecision, decisionRoutingEnabled, resolveDecisionOwner, validOwner, workspaceAdmin } from './decision-routing.js'
import {
  computeTrustStreaks,
  isTrustFloor,
  keyOf,
  ownerOfDecidedBy,
  personByUsername,
  streakQualifies,
  trustCategoryText,
  trustGatesEnabled,
  type TrustStreak,
} from './decision-trust-streaks.js'

export type TrustGateState = 'ask' | 'proposed' | 'open' | 'tightened'

export interface TrustGateRow {
  id: number
  workspace: string
  agent_slug: string
  category: string
  owner_user_id: number
  state: TrustGateState
  streak_count: number
  streak_rate: number
  proposed_at: string | null
  opened_by: string | null
  opened_at: string | null
  tightened_at: string | null
  tighten_reason: string | null
  declined_at: string | null
  declined_by: string | null
  created_at: string
  updated_at: string
}

const ready = new WeakSet<Database.Database>()
function ensure(db: Database.Database): void {
  if (ready.has(db)) return
  initDecisionTrustGatesSchema(db)
  ready.add(db)
}

/** The category of a briefing, as streaks and raises both read it. */
export function trustCategory(b: { question?: string | null; context?: string | null }): string {
  return decisionCategory(trustCategoryText(b))
}

export function getTrustGate(db: Database.Database, id: number): TrustGateRow | null {
  ensure(db)
  return (db.prepare('SELECT * FROM decision_trust_gates WHERE id = ?').get(id) as TrustGateRow | undefined) ?? null
}

function gateByKey(db: Database.Database, workspace: string, agent: string, category: string, owner: number): TrustGateRow | null {
  return (db.prepare('SELECT * FROM decision_trust_gates WHERE workspace = ? AND agent_slug = ? AND category = ? AND owner_user_id = ?')
    .get(workspace, agent, category, owner) as TrustGateRow | undefined) ?? null
}

/** Every streak, with the category rules this module uses. */
export function trustStreaks(db: Database.Database, nowMs?: number, workspace?: string): TrustStreak[] {
  ensure(db)
  return computeTrustStreaks(db, { categoryOf: decisionCategory, nowMs, workspace })
}

function activity(db: Database.Database, g: Pick<TrustGateRow, 'id' | 'workspace' | 'agent_slug' | 'category' | 'owner_user_id'>, title: string, kind: string, extra: Record<string, unknown> = {}): void {
  try {
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES ('operationkit', ?, NULL, 'decision', ?, ?, ?)`,
    ).run(
      g.workspace,
      title.slice(0, 200),
      `Trust gate #${g.id}: ${g.agent_slug} / ${g.category} / owner user ${g.owner_user_id}`,
      JSON.stringify({ kind, trust_gate_id: g.id, agent_slug: g.agent_slug, category: g.category, owner_user_id: g.owner_user_id, ...extra }),
    )
  } catch { /* activity_log is a record, not a gate */ }
}

export interface RefreshResult { proposed: number[]; withdrawn: number[]; updated: number }

/**
 * Re-read the streaks and move gates between ask / tightened / proposed. Never
 * opens a gate (only an owner's click does) and never closes an open one (only a
 * flag, an undo or a reversal does). No-op while the switch is off.
 */
export function refreshTrustGates(db: Database.Database, nowMs: number = Date.now()): RefreshResult {
  const out: RefreshResult = { proposed: [], withdrawn: [], updated: 0 }
  if (!trustGatesEnabled(db)) return out
  ensure(db)
  const streaks = trustStreaks(db, nowMs)
  const seen = new Set<string>()
  const tx = db.transaction(() => {
    for (const s of streaks) {
      const key = keyOf(s.workspace, s.agent_slug, s.category, s.owner_user_id)
      seen.add(key)
      let g = gateByKey(db, s.workspace, s.agent_slug, s.category, s.owner_user_id)
      if (!g) {
        if (!s.qualifies || !validOwner(db, s.owner_user_id, s.workspace)) continue
        const id = Number(db.prepare(
          `INSERT INTO decision_trust_gates (workspace, agent_slug, category, owner_user_id, state, streak_count, streak_rate)
           VALUES (?, ?, ?, ?, 'ask', ?, ?)`,
        ).run(s.workspace, s.agent_slug, s.category, s.owner_user_id, s.count, s.rate).lastInsertRowid)
        g = getTrustGate(db, id) as TrustGateRow
      }
      db.prepare("UPDATE decision_trust_gates SET streak_count = ?, streak_rate = ?, updated_at = datetime('now') WHERE id = ?").run(s.count, s.rate, g.id)
      out.updated++
      if ((g.state === 'ask' || g.state === 'tightened') && s.qualifies && validOwner(db, s.owner_user_id, s.workspace) && !isTrustFloor(null, s.category)) {
        db.prepare("UPDATE decision_trust_gates SET state = 'proposed', proposed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(g.id)
        out.proposed.push(g.id)
        activity(db, g, `Trust proposal for ${s.owner_username}: let ${s.agent_slug} handle "${s.category}" asks (${s.recommended} of ${s.count} answers took the recommendation)`, 'decision_trust_gate_proposed', { count: s.count, recommended: s.recommended })
      } else if (g.state === 'proposed' && !s.qualifies) {
        db.prepare("UPDATE decision_trust_gates SET state = 'ask', proposed_at = NULL, updated_at = datetime('now') WHERE id = ?").run(g.id)
        out.withdrawn.push(g.id)
      }
    }
    // A proposal whose streak is gone entirely (answers aged out) is withdrawn.
    for (const g of db.prepare("SELECT * FROM decision_trust_gates WHERE state IN ('proposed', 'open', 'tightened')").all() as TrustGateRow[]) {
      if (seen.has(keyOf(g.workspace, g.agent_slug, g.category, g.owner_user_id))) continue
      if (g.state === 'proposed') {
        db.prepare("UPDATE decision_trust_gates SET state = 'ask', proposed_at = NULL, streak_count = 0, streak_rate = 0, updated_at = datetime('now') WHERE id = ?").run(g.id)
        out.withdrawn.push(g.id)
      } else if (g.streak_count !== 0) {
        db.prepare("UPDATE decision_trust_gates SET streak_count = 0, streak_rate = 0, updated_at = datetime('now') WHERE id = ?").run(g.id)
      }
    }
  })
  tx()
  return out
}

let lastRefresh = 0
export const REFRESH_INTERVAL_MS = 5 * 60_000
/** Throttled entry point for the decision sweep. */
export function maybeRefreshTrustGates(db: Database.Database, nowMs: number = Date.now()): RefreshResult | null {
  if (nowMs - lastRefresh < REFRESH_INTERVAL_MS) return null
  lastRefresh = nowMs
  return refreshTrustGates(db, nowMs)
}

/** The gates a person may see: their own (proposed, open, tightened). Nobody sees another owner's proposal. */
export function listTrustGatesForOwner(db: Database.Database, userId: number): TrustGateRow[] {
  ensure(db)
  return db.prepare(
    "SELECT * FROM decision_trust_gates WHERE owner_user_id = ? AND state IN ('proposed', 'open', 'tightened') ORDER BY CASE state WHEN 'proposed' THEN 0 WHEN 'open' THEN 1 ELSE 2 END, id DESC LIMIT 100",
  ).all(userId) as TrustGateRow[]
}

export type GateActionResult = { ok: true; gate: TrustGateRow } | { ok: false; status: number; code: string; error: string }

function refuse(status: number, code: string, error: string): GateActionResult {
  return { ok: false, status, code, error }
}

/** Owner-only check shared by accept / decline / close. A row of another owner is a 404 (never revealed). */
function ownGate(db: Database.Database, id: number, userId: number): TrustGateRow | GateActionResult {
  const g = getTrustGate(db, id)
  if (!g || g.owner_user_id !== userId) return refuse(404, 'not_found', 'Not found')
  return g
}

/**
 * The owner's click: open the gate. Only from `proposed`, only by its owner,
 * never for the floor, and only while the streak still qualifies (re-checked now).
 */
export function acceptTrustGate(db: Database.Database, id: number, user: { id: number; username: string }, nowMs: number = Date.now()): GateActionResult {
  if (!trustGatesEnabled(db)) return refuse(409, 'trust_gates_off', 'Trust gates are switched off.')
  const g = ownGate(db, id, user.id)
  if ('ok' in g) return g
  if (isTrustFloor(null, g.category)) return refuse(409, 'floor', `"${g.category}" asks always go to a person.`)
  if (g.state !== 'proposed') return refuse(409, 'not_proposed', `This is ${g.state}, not a waiting proposal.`)
  if (!validOwner(db, user.id, g.workspace)) return refuse(403, 'not_owner', 'You are no longer in this workspace.')
  const s = trustStreaks(db, nowMs, g.workspace).find(x => x.agent_slug === g.agent_slug && x.category === g.category && x.owner_user_id === g.owner_user_id)
  if (!s || !streakQualifies(s.count, s.recommended)) {
    db.prepare("UPDATE decision_trust_gates SET state = 'ask', proposed_at = NULL, updated_at = datetime('now') WHERE id = ?").run(g.id)
    return refuse(409, 'streak_gone', 'The streak no longer qualifies, so the proposal was withdrawn. Nothing opened.')
  }
  db.prepare("UPDATE decision_trust_gates SET state = 'open', opened_by = ?, opened_at = datetime('now'), tighten_reason = NULL, updated_at = datetime('now') WHERE id = ? AND state = 'proposed'")
    .run(user.username, g.id)
  const after = getTrustGate(db, g.id) as TrustGateRow
  activity(db, after, `${user.username} let ${g.agent_slug} handle "${g.category}" asks without asking (trust gate #${g.id})`, 'decision_trust_gate_opened')
  return { ok: true, gate: after }
}

/** The owner says no: back to asking; the streak restarts from now. */
export function declineTrustGate(db: Database.Database, id: number, user: { id: number; username: string }): GateActionResult {
  const g = ownGate(db, id, user.id)
  if ('ok' in g) return g
  if (g.state !== 'proposed') return refuse(409, 'not_proposed', `This is ${g.state}, not a waiting proposal.`)
  db.prepare("UPDATE decision_trust_gates SET state = 'ask', proposed_at = NULL, declined_at = datetime('now'), declined_by = ?, streak_count = 0, streak_rate = 0, updated_at = datetime('now') WHERE id = ?")
    .run(user.username, g.id)
  const after = getTrustGate(db, g.id) as TrustGateRow
  activity(db, after, `${user.username} declined trust gate #${g.id} (${g.agent_slug} / ${g.category}); it keeps asking`, 'decision_trust_gate_declined')
  return { ok: true, gate: after }
}

/**
 * Tighten a gate back one notch (to asking) and reset its streak. Used by flag,
 * undo, reversal and the owner's own "Ask me again" button. Idempotent on a gate
 * that is already asking. Works with the switch off too (tightening only ever
 * narrows what a bot may do).
 */
export function tightenTrustGate(db: Database.Database, id: number, reason: string, by: string): TrustGateRow | null {
  ensure(db)
  const g = getTrustGate(db, id)
  if (!g) return null
  if (g.state !== 'open' && g.state !== 'proposed') return g
  db.prepare("UPDATE decision_trust_gates SET state = 'tightened', tightened_at = datetime('now'), tighten_reason = ?, proposed_at = NULL, streak_count = 0, streak_rate = 0, updated_at = datetime('now') WHERE id = ?")
    .run(reason.slice(0, 300), g.id)
  const after = getTrustGate(db, g.id) as TrustGateRow
  activity(db, after, `Trust gate #${g.id} tightened (${g.agent_slug} / ${g.category}): ${reason}`.slice(0, 200), 'decision_trust_gate_tightened', { reason, by })
  return after
}

/** The owner closes their own open gate ("Ask me again"). */
export function closeTrustGate(db: Database.Database, id: number, user: { id: number; username: string }): GateActionResult {
  const g = ownGate(db, id, user.id)
  if ('ok' in g) return g
  if (g.state !== 'open') return refuse(409, 'not_open', `This is ${g.state}, not open.`)
  return { ok: true, gate: tightenTrustGate(db, g.id, `closed by ${user.username}`, user.username) as TrustGateRow }
}

/**
 * Who a NEW raise in this workspace goes to: the Phase 1 owner when routing is on
 * and names one, else the workspace admin (fallback). Pure read.
 */
export function raiseOwnerFor(db: Database.Database, workspace: string, b: DecisionBriefing): number | null {
  try {
    if (decisionRoutingEnabled(db)) {
      const r = resolveDecisionOwner(db, workspace, classifyDecision(b))
      if (r.owner_user_id != null) return r.owner_user_id
    }
  } catch { /* fall back to the admin */ }
  try {
    return workspaceAdmin(db, workspace)
  } catch {
    return null
  }
}

export interface TrustSettle {
  gate: TrustGateRow
  category: string
  chosen: string
}

/**
 * planRaise: is there an OPEN gate that settles this raise? Null when the switch
 * is off, the raise is not an agent's, it is a floor kind / category, has a
 * secret form, has no recommended option, or no gate for (workspace, agent,
 * category, owner) is open. Pure reads.
 */
export function openGateForRaise(
  db: Database.Database,
  input: { workspace: string; agentSlug: string | null; briefing: DecisionBriefing; kind: RealDecisionKind | null; secretRequest?: boolean },
): TrustSettle | null {
  if (!trustGatesEnabled(db)) return null
  const agent = input.agentSlug?.trim().toLowerCase()
  if (!agent || input.secretRequest) return null
  const b = input.briefing
  const category = trustCategory(b)
  if (isTrustFloor(input.kind, category)) return null
  const rec = (b.recommended ?? '').trim()
  if (!rec || !b.options.some(o => o.key === rec)) return null
  const owner = raiseOwnerFor(db, input.workspace, b)
  if (owner == null) return null
  ensure(db)
  const g = gateByKey(db, input.workspace, agent, category, owner)
  if (!g || g.state !== 'open') return null
  if (!validOwner(db, owner, input.workspace)) return null
  return { gate: g, category, chosen: rec }
}

/**
 * Reversal: the owner answered an ask in an OPEN gate's key against the
 * recommendation (an ask that still reached them, e.g. an escalated merge). The
 * gate is tightened. Best effort, never throws.
 */
export function noteDecidedForTrustGates(
  db: Database.Database,
  d: { id: number; workspace: string; agent_slug: string | null; briefing: DecisionBriefing; chosen: string | null; decided_by: string | null },
): TrustGateRow | null {
  try {
    if (!trustGatesEnabled(db)) return null
    const agent = d.agent_slug?.trim().toLowerCase()
    if (!agent || !d.chosen || !d.briefing.recommended) return null
    if (d.chosen === d.briefing.recommended) return null
    const owner = ownerOfDecidedBy(d.decided_by, personByUsername(db))
    if (!owner) return null
    ensure(db)
    const g = gateByKey(db, d.workspace, agent, trustCategory(d.briefing), owner.id)
    if (!g || g.state !== 'open') return null
    return tightenTrustGate(db, g.id, `reversed: ${owner.username} chose against the recommendation on decision #${d.id}`, owner.username)
  } catch (err) {
    console.warn('[decision-trust-gates] reversal check failed:', err instanceof Error ? err.message : String(err))
    return null
  }
}

/** Display shape for the Needs you section. */
export function trustGateView(db: Database.Database, g: TrustGateRow) {
  return {
    ...g,
    can_accept: g.state === 'proposed' && !isTrustFloor(null, g.category),
    can_decline: g.state === 'proposed',
    can_close: g.state === 'open',
  }
}
