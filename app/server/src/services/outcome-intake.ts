/**
 * Outcome-first intake (obj 901764): propose → the person edits → approve → filed and started.
 *
 * The shape and its checks live in `shared/outcome-intake.ts`. This module owns
 * the two tables (`db/schema/outcome-intake.ts`) and the approve step, which
 * reuses every existing path instead of a parallel intake system:
 *
 *   - filing      `createCard` (agent-chat/tools.ts) — the same guarded path a
 *                 chat bot's `create_objective` takes: person ∩ bot workspace,
 *                 protected-PR text check, possible-duplicate guard, idempotency
 *                 key, bot ownership and model. The cards are the bot's cards.
 *   - planning    the approved breakdown is written to the card's
 *                 `approved_plan` / `plan_approved_at` — the planning stage's own
 *                 columns, rendered to the worker as "Approved Plan".
 *   - criteria    `acceptance_criteria`, the column the worker prompt and the
 *                 independent AI reviewer already read. Standing rules are frozen
 *                 into it as `rule-<id>`.
 *   - children    filed under the outcome card and registered as a fan-out
 *                 (`registerFanout`), so the poller's fan-out tick starts them
 *                 under its concurrency ceiling, exactly like a worker's fan-out.
 *   - start       the caller's `startCard` — the route passes the board's own
 *                 Start (`runStatusChange` → working), so every start gate applies.
 *   - loop        (obj 902704) while `loops_enabled` is on, the outcome card (and
 *                 its children, by the usual parent-loop inheritance) is linked to
 *                 the proposal's own `loop_id` when it is still usable, else a new
 *                 loop is opened for it and owned by the proposing bot
 *                 (`linkProposalLoop`, reusing `services/loops/create.ts` and
 *                 `cards.ts`). Off = no loop is created or linked, same as before.
 */
import type { Database } from 'better-sqlite3'
import { initOutcomeIntakeSchema } from '../db/schema/outcome-intake.js'
import {
  MAX_RULES_PER_WORKSPACE,
  CLEAR_REQUEST_RULE,
  FILE_AND_START_MODE,
  normalizeProposal,
  normalizeRuleScope,
  normalizeRuleText,
  renderApprovedBreakdown,
  withRuleCriteria,
  type OutcomeProposal,
  type OutcomeRule,
  type ProposalStatus,
  type RuleScope,
} from '../../../shared/outcome-intake.js'
import { isRuleEnded, isRuleRevisitDue, normalizeRuleRevisit, normalizeRuleWhy, ruleEndDate } from '../../../shared/memory-log.js'
import { legacyRuleEndsAt, ruleSunsetDays } from './memory-log/rules.js'
import { formatLoopId } from '../../../shared/loops.js'
import { composeCardBrief, normalizeDoneWhen } from '../../../shared/card-brief.js'
import { readSettingTrimmed } from '../lib/settings.js'
import { logObjectiveAudit } from './objective-audit.js'
import { registerFanout } from './fanout.js'
import { createLoop, getLoop, linkCards, loopsEnabled, type LoopActor } from './loops/index.js'

export interface ProposalRow {
  id: number
  user_id: number
  agent_slug: string
  thread_id: number | null
  workspace: string
  proposal: OutcomeProposal
  status: ProposalStatus
  card_id: number | null
  child_ids: number[]
  start_note: string | null
  created_at: string
  updated_at: string
  decided_at: string | null
  /** obj 902671: when the bot last revised it after the person's reply. NULL = never. */
  revised_at: string | null
  revision_count: number | null
  /** The bot's one line on what the last revision changed. */
  revision_note: string | null
  /** obj 904926: `'file_and_start'` = filed and started from the person's first message; NULL = their Approve click. */
  start_mode: string | null
  /** obj 904926: when the person last edited the FILED cards from the chat panel. NULL = never. */
  edited_at: string | null
  edit_count: number | null
  /** obj 904926: when the person pressed Stop on the panel, and who. NULL = not stopped. */
  stopped_at: string | null
  stopped_by: number | null
}

interface RawRow extends Omit<ProposalRow, 'proposal' | 'child_ids'> {
  proposal_json: string
  child_ids: string | null
}

let ensured = new WeakSet<object>()
function ensure(db: Database): void {
  if (ensured.has(db)) return
  initOutcomeIntakeSchema(db as never)
  ensured.add(db)
}

/** Test hook: forget which DB handles already have the tables. */
export function _resetOutcomeIntakeSchemaCache(): void {
  ensured = new WeakSet()
}

function toRow(r: RawRow): ProposalRow {
  let proposal: OutcomeProposal
  try {
    proposal = normalizeProposal(JSON.parse(r.proposal_json)).proposal
  } catch {
    proposal = normalizeProposal({}).proposal
  }
  let childIds: number[] = []
  try {
    childIds = r.child_ids ? (JSON.parse(r.child_ids) as number[]) : []
  } catch { /* stays empty */ }
  const { proposal_json: _json, ...rest } = r
  return { ...rest, proposal, child_ids: childIds }
}

export function getProposal(db: Database, id: number): ProposalRow | null {
  ensure(db)
  const r = db.prepare('SELECT * FROM outcome_proposals WHERE id = ?').get(id) as RawRow | undefined
  return r ? toRow(r) : null
}

export type CreateProposalResult = { ok: true; row: ProposalRow } | { ok: false; errors: string[] }

/** Store a proposed breakdown. Nothing is filed: the person approves it first. */
export function createProposal(
  db: Database,
  input: { userId: number; agentSlug: string; threadId?: number | null; workspace: string; raw: unknown },
): CreateProposalResult {
  ensure(db)
  const n = normalizeProposal(input.raw)
  if (!n.ok) return { ok: false, errors: n.errors }
  const info = db
    .prepare('INSERT INTO outcome_proposals (user_id, agent_slug, thread_id, workspace, proposal_json) VALUES (?, ?, ?, ?, ?)')
    .run(input.userId, input.agentSlug, input.threadId ?? null, input.workspace, JSON.stringify(n.proposal))
  return { ok: true, row: getProposal(db, Number(info.lastInsertRowid))! }
}

/** End a reason with a full stop so the next sentence of the note reads cleanly. */
const sentence = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`)

// ── standing rules ──

const RULE_COLUMNS = 'id, workspace, text, applies_to, created_by, created_at, why, revisit, last_confirmed, ends_at, renewed_by'

type RuleRow = Omit<OutcomeRule, 'author' | 'author_name' | 'ended' | 'renewed_by_name'>

/**
 * A stored row as the app reports it (obj 904956): who wrote it (from `created_by`,
 * never from text), when it ends and whether it has. A rule a person saved never
 * ends, whatever the column holds. A rule no person saved, from before this change
 * (no `ends_at`), gets the window counted from the deploy of the change.
 */
function ruleView(db: Database, r: RuleRow, now: number): OutcomeRule {
  const person = r.created_by !== null && r.created_by !== undefined
  const endsAt = person ? null : (r.ends_at ? ruleEndDate(r.ends_at, 0) : legacyRuleEndsAt(db))
  return {
    ...r,
    author: person ? 'person' : 'system',
    author_name: person ? username(db, r.created_by) : null,
    ends_at: endsAt,
    ended: isRuleEnded(endsAt, now),
    renewed_by: person ? null : r.renewed_by ?? null,
    renewed_by_name: person ? null : username(db, r.renewed_by),
  }
}

function username(db: Database, id: number | null | undefined): string | null {
  if (id === null || id === undefined) return null
  try { return (db.prepare('SELECT username FROM users WHERE id = ?').get(id) as { username?: string } | undefined)?.username ?? null } catch { return null }
}

/** Every saved rule of the workspace, ended ones included (each says `ended`). For the rule list. */
export function listRules(db: Database, workspace: string, now: number = Date.now()): OutcomeRule[] {
  ensure(db)
  return (db
    .prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE workspace = ? AND deleted_at IS NULL ORDER BY id`)
    .all(workspace) as RuleRow[]).map(r => ruleView(db, r, now))
}

/**
 * The rules that APPLY now: `listRules` without the ended ones (obj 904956). This is
 * what prompts and approvals read. A workspace with no ended rule gets the same list.
 */
export function activeRules(db: Database, workspace: string, now: number = Date.now()): OutcomeRule[] {
  return listRules(db, workspace, now).filter(r => !r.ended)
}

export type RenewRuleResult = { ok: true; rule: OutcomeRule } | { ok: false; code: 'not_found' | 'does_not_end'; error: string }

/**
 * Renew a rule that ends: a new end date (the window from now), `last_confirmed`
 * = now, and the renewer. The caller MUST be a person's browser click (the route
 * checks it; `userId` is that person). The rule keeps its author and its words.
 */
export function renewOutcomeRule(db: Database, input: { id: number; userId: number; now?: number }): RenewRuleResult {
  ensure(db)
  const now = input.now ?? Date.now()
  const row = db.prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE id = ? AND deleted_at IS NULL`).get(input.id) as RuleRow | undefined
  if (!row) return { ok: false, code: 'not_found', error: 'Rule not found' }
  if (row.created_by !== null && row.created_by !== undefined) {
    return { ok: false, code: 'does_not_end', error: 'A rule a person saved does not end, so there is nothing to renew.' }
  }
  const at = new Date(now).toISOString()
  db.prepare('UPDATE outcome_rules SET ends_at = ?, renewed_by = ?, last_confirmed = ? WHERE id = ?')
    .run(ruleEndDate(now, ruleSunsetDays(db)), input.userId, at.slice(0, 19).replace('T', ' '), input.id)
  return { ok: true, rule: ruleView(db, db.prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE id = ?`).get(input.id) as RuleRow, now) }
}

export type AddRuleResult = { ok: true; rule: OutcomeRule; existing: boolean } | { ok: false; error: string; code?: 'why_required' }

export const RULE_WHY_REQUIRED_ERROR =
  'A new standing rule needs its why: one sentence on why it should apply to every card (e.g. "reviewers cannot run the app, so they judge UI changes from screenshots").'

/**
 * Save a standing rule for a workspace. The same words twice return the rule already saved.
 *
 * obj 902361: `why` and `revisit` are stored with it, and `last_confirmed` is set to
 * now, because every caller is a person's own browser click (the rule route and the
 * approve click) — saving a rule IS confirming it. `requireWhy` (the app's paths)
 * refuses a NEW rule with no reason; an existing rule with the same words is
 * returned unchanged either way.
 */
export function addRule(
  db: Database,
  input: {
    workspace: string; text: unknown; appliesTo?: unknown; userId: number | null; sourceProposalId?: number | null
    why?: unknown; revisit?: unknown; requireWhy?: boolean
    /** "Now" for the end date of a rule no person saved (tests pin it). */
    now?: number
  },
): AddRuleResult {
  ensure(db)
  const text = normalizeRuleText(input.text)
  if (!text) return { ok: false, error: 'A standing rule needs its text, e.g. "before-and-after screenshots in the pull request".' }
  const why = normalizeRuleWhy(input.why)
  const revisit = normalizeRuleRevisit(input.revisit)
  const appliesTo: RuleScope = normalizeRuleScope(input.appliesTo)
  const current = listRules(db, input.workspace)
  const same = current.find(r => r.text.toLowerCase() === text.toLowerCase())
  if (same) return { ok: true, rule: same, existing: true }
  // obj 904956: a rule no person saved (`userId` null: a bot, a worker or the system) must
  // always say why, and it gets an end date. A person's rule keeps `ends_at` NULL: it never ends.
  const byPerson = input.userId !== null && input.userId !== undefined
  if ((input.requireWhy || !byPerson) && !why) return { ok: false, code: 'why_required', error: RULE_WHY_REQUIRED_ERROR }
  if (current.length >= MAX_RULES_PER_WORKSPACE) {
    return { ok: false, error: `This workspace already has ${MAX_RULES_PER_WORKSPACE} standing rules. Remove one first.` }
  }
  const info = db
    .prepare("INSERT INTO outcome_rules (workspace, text, applies_to, created_by, source_proposal_id, why, revisit, last_confirmed, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN datetime('now') ELSE NULL END, ?)")
    .run(input.workspace, text, appliesTo, input.userId, input.sourceProposalId ?? null, why || null, revisit || null,
      byPerson ? 1 : 0, byPerson ? null : ruleEndDate(input.now ?? Date.now(), ruleSunsetDays(db)))
  const rule = ruleView(db, db
    .prepare(`SELECT ${RULE_COLUMNS} FROM outcome_rules WHERE id = ?`)
    .get(Number(info.lastInsertRowid)) as RuleRow, input.now ?? Date.now())
  return { ok: true, rule, existing: false }
}

/** Remove a standing rule (soft delete). Cards that already froze it keep their criterion. */
export function removeRule(db: Database, input: { id: number; workspace?: string; userId: number | null }): boolean {
  ensure(db)
  const where = input.workspace === undefined ? 'id = ?' : 'id = ? AND workspace = ?'
  const args: unknown[] = input.workspace === undefined ? [input.id] : [input.id, input.workspace]
  const r = db
    .prepare(`UPDATE outcome_rules SET deleted_at = datetime('now'), deleted_by = ? WHERE ${where} AND deleted_at IS NULL`)
    .run(input.userId, ...args)
  return r.changes > 0
}

export function getRule(db: Database, id: number): (OutcomeRule & { deleted_at: string | null }) | null {
  ensure(db)
  const row = db.prepare(`SELECT ${RULE_COLUMNS}, deleted_at FROM outcome_rules WHERE id = ?`).get(id) as (RuleRow & { deleted_at: string | null }) | undefined
  return row ? { ...ruleView(db, row, Date.now()), deleted_at: row.deleted_at } : null
}

// ── edit / discard ──

export type EditResult = { ok: true; row: ProposalRow } | { ok: false; code: 'not_found' | 'not_pending' | 'invalid'; error: string; errors?: string[] }

/** Save the person's edits to a pending proposal. Invalid edits are refused with the exact gaps. */
export function updateProposal(db: Database, id: number, raw: unknown): EditResult {
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  const n = normalizeProposal(raw)
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  db.prepare("UPDATE outcome_proposals SET proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(JSON.stringify(n.proposal), id)
  return { ok: true, row: getProposal(db, id)! }
}

export function discardProposal(db: Database, id: number): EditResult {
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  db.prepare("UPDATE outcome_proposals SET status = 'discarded', decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(id)
  return { ok: true, row: getProposal(db, id)! }
}

// ── reply and revise (obj 902671) ──

/** Longest "what changed" line a revision keeps. */
export const MAX_REVISION_NOTE_CHARS = 300

export type ProposalRefusalCode = 'not_found' | 'wrong_chat' | 'not_pending' | 'invalid'
export type ProposalLaneCheck = { ok: true; row: ProposalRow } | { ok: false; code: ProposalRefusalCode; error: string; errors?: string[] }

/** Why a proposal that is no longer pending cannot be replied to or revised, in words a person can act on. */
export function notPendingReason(status: ProposalStatus): string {
  if (status === 'approved') return 'This proposed work was already approved and its cards are filed, so it can no longer be changed here. Change the cards themselves, or propose new work.'
  if (status === 'discarded') return 'This proposed work was discarded, so it can no longer be changed. Propose it again as new work.'
  return 'This proposed work is being approved right now, so it can no longer be changed.'
}

/**
 * The ONE rule for "may this chat reply to / revise this proposal": it must be
 * the proposal of this person, made by this bot, in this chat lane, and still
 * pending. Someone else's proposal reads exactly like a missing one.
 */
export function proposalForLane(
  db: Database,
  id: number,
  lane: { userId: number; agentSlug: string; threadId: number | null },
): ProposalLaneCheck {
  ensure(db)
  const row = Number.isInteger(id) && id > 0 ? getProposal(db, id) : null
  if (!row || row.user_id !== lane.userId) return { ok: false, code: 'not_found', error: `Proposed work ${id} was not found in this chat.` }
  if (row.agent_slug !== lane.agentSlug) {
    return { ok: false, code: 'wrong_chat', error: 'That proposed work was made by a different agent. Only the agent that proposed it can change it.' }
  }
  if ((row.thread_id ?? null) !== (lane.threadId ?? null)) {
    return { ok: false, code: 'wrong_chat', error: 'That proposed work was made in a different chat. It can only be changed in the chat it was proposed in.' }
  }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: notPendingReason(row.status) }
  return { ok: true, row }
}

/**
 * Keep the person's hand edits as the proposal's current content when they
 * reply to it, so the bot revises what they SEE. Unlike Save changes this does
 * not refuse a draft with gaps (the reply may be asking the bot to fill them);
 * Approve still checks everything. The person's own words (`outcome`) are kept
 * when the draft sent none. Nothing is filed.
 */
export function saveReplyDraft(db: Database, id: number, raw: unknown): ProposalRow | null {
  ensure(db)
  const row = getProposal(db, id)
  if (!row || row.status !== 'pending') return row
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  if (!o || !o.card || typeof o.card !== 'object') return row
  const p = normalizeProposal(o).proposal
  if (!p.outcome) p.outcome = row.proposal.outcome
  // A reply draft never changes which loop the proposal attaches to.
  p.loop_id = row.proposal.loop_id
  db.prepare("UPDATE outcome_proposals SET proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'").run(JSON.stringify(p), id)
  return getProposal(db, id)
}

/** The fields a revision may replace. A field left out keeps what the proposal holds now (the person's hand edits included). */
export interface ProposalChanges {
  title?: unknown
  brief?: unknown
  done_when?: unknown
  criteria?: unknown
  stop_conditions?: unknown
  children?: unknown
  standing_rules?: unknown
}

export type ReviseResult = { ok: true; row: ProposalRow; changed: string[] } | { ok: false; code: ProposalRefusalCode; error: string; errors?: string[] }

const given = (v: unknown): boolean => v !== undefined && v !== null

/**
 * Replace the content of a PENDING proposal in place (same row, same id, same
 * chat card). Only the bot that made it, in the chat it made it in. The
 * person's own words (`outcome`) and their choice of which saved rules apply
 * (`skip_rule_ids`) are never the bot's to change. Status stays `pending`:
 * a revision files nothing and is never an approval.
 */
export function reviseProposal(
  db: Database,
  id: number,
  lane: { userId: number; agentSlug: string; threadId: number | null },
  changes: ProposalChanges,
  note: unknown,
): ReviseResult {
  const check = proposalForLane(db, id, lane)
  if (!check.ok) return check
  const cur = check.row.proposal
  const changed: string[] = []
  const pick = <T,>(key: keyof ProposalChanges, current: T): unknown => {
    if (!given(changes[key])) return current
    changed.push(key)
    return changes[key]
  }
  const n = normalizeProposal({
    outcome: cur.outcome,
    card: {
      title: pick('title', cur.card.title),
      brief: pick('brief', cur.card.brief),
      done_when: pick('done_when', cur.card.done_when),
      criteria: pick('criteria', cur.card.criteria),
      stop_conditions: pick('stop_conditions', cur.card.stop_conditions),
    },
    children: pick('children', cur.children),
    suggested_rules: pick('standing_rules', cur.suggested_rules),
    skip_rule_ids: cur.skip_rule_ids,
    // A revision never changes which loop the proposal attaches to.
    loop_id: cur.loop_id,
  })
  if (changed.length === 0) return { ok: false, code: 'invalid', error: 'No change was given. Send at least one field to change.' }
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  const line = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, MAX_REVISION_NOTE_CHARS).trim() : ''
  const done = db
    .prepare(
      "UPDATE outcome_proposals SET proposal_json = ?, revised_at = datetime('now'), revision_count = COALESCE(revision_count, 0) + 1, revision_note = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
    )
    .run(JSON.stringify(n.proposal), line || null, id)
  // The person pressed Approve or Discard between the check and the write: their click wins.
  if (done.changes === 0) {
    const now = getProposal(db, id)
    return { ok: false, code: 'not_pending', error: notPendingReason(now?.status ?? 'approving') }
  }
  return { ok: true, row: getProposal(db, id)!, changed }
}

/**
 * What the bot is told when the person replies to a proposal: the proposal's id
 * and its content AS IT STANDS NOW (their hand edits included), plus the rules
 * of a revision. Server-written; the person's words follow it.
 */
export function proposalReplyContext(row: ProposalRow | null, id: number): string {
  if (!row) return `[Reply to proposed work ${id}. That proposal no longer exists, so it cannot be changed. Say so.]`
  if (row.status !== 'pending') return `[Reply to proposed work ${id}. ${notPendingReason(row.status)} Do not call revise_proposed_outcome; say so in one line.]`
  const p = row.proposal
  const content = {
    title: p.card.title,
    brief: p.card.brief,
    done_when: p.card.done_when,
    criteria: p.card.criteria,
    stop_conditions: p.card.stop_conditions,
    children: p.children,
    standing_rules: p.suggested_rules,
  }
  return [
    `[Reply to proposed work ${id}, added by the server. I am replying to the proposed work you showed me in this chat (proposal_id ${id}). It is still waiting for my approval.`,
    'This is its content as it stands NOW, including edits I made by hand in its fields:',
    JSON.stringify(content, null, 1),
    `Revise that SAME proposal with revise_proposed_outcome (proposal_id ${id}): send only the fields my reply asks to change, and leave every other field out so it stays exactly as it is above. To change one item of a list (criteria, children, stop_conditions, standing_rules), send that whole list with the other items copied unchanged. Do not call propose_outcome again for this, and do not file cards.`,
    'My reply is NOT an approval: nothing is filed until I press "Approve and start" myself. If my reply is a question, just answer it.]',
  ].join('\n')
}

// ── approve ──

/** One card filed through the chat bot's own create path. */
export type FileCardOutcome =
  | { filed: true; id: number; reused: boolean }
  | { filed: false; duplicate: { id: number; title: string; status: string } }

export interface ApproveDeps {
  /** File one card the way the bot's create_objective does. Throws with a person-readable message on refusal. */
  fileCard: (input: {
    title: string
    description: string
    doneWhen: string
    stopConditions: string[]
    parentId: number | null
    idempotencyKey: string
    fileAnyway: boolean
  }) => FileCardOutcome
  /** Start a card the way the board's Start button does. */
  startCard: (id: number) => Promise<{ ok: boolean; status?: string; reason?: string }>
  /** Who approved it (or, for file-and-start, whose message it was), for the approved plan's first line. */
  approvedBy: string
  /** obj 904926: the bot that filed and started it with no click. Only read in `file_and_start` mode. */
  filedBy?: string
  /** Max children the fan-out runs at once. */
  fanoutConcurrency?: number
}

export type ApproveResult =
  | { ok: true; row: ProposalRow; cardId: number; childIds: number[]; started: boolean; startNote: string; loopId: number | null; loopRef: string | null }
  | { ok: false; code: 'not_found' | 'not_pending' | 'invalid' | 'duplicate' | 'refused'; error: string; errors?: string[]; duplicate?: { id: number; title: string; status: string } }

/**
 * Every card started from chat belongs to an open loop (obj 902704). The
 * proposal's own `loop_id` when it is still a usable open loop in this
 * workspace, else a new loop opened for the outcome, owned by the bot that
 * proposed it. Reuses the loop service's own create/link functions (never a
 * parallel write) so idempotency, timeline events and visibility stay exactly
 * as they are for `start_loop` / `link_loop_cards`.
 */
function linkProposalLoop(db: Database, row: ProposalRow, p: OutcomeProposal, cardId: number): { loopId: number; note: string | null } {
  const actor: LoopActor = { type: 'bot', slug: row.agent_slug, actsForUserId: row.user_id }
  const origin = {
    originKind: 'chat' as const,
    originRef: row.thread_id != null ? `chat:${row.thread_id}` : null,
    originExcerpt: p.outcome,
    requestedByUserId: row.user_id,
  }
  const openNew = (): number =>
    createLoop(db, {
      actor,
      workspace: row.workspace,
      title: p.card.title.slice(0, 200),
      goal: (p.card.done_when || p.card.title).slice(0, 2000),
      cardIds: [cardId],
      includeChildren: false,
      ...origin,
    }).loop.id
  if (p.loop_id != null) {
    try {
      const loop = getLoop(db, p.loop_id)
      if (!loop) throw new Error(`Loop ${formatLoopId(p.loop_id)} no longer exists`)
      if (loop.workspace !== row.workspace) throw new Error(`Loop ${formatLoopId(p.loop_id)} is in a different workspace`)
      linkCards(db, loop.id, [cardId], { actor, includeChildren: false, filedByActor: true })
      return { loopId: loop.id, note: null }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const loopId = openNew()
      return { loopId, note: `Loop ${formatLoopId(p.loop_id)} could not be used (${msg}); opened ${formatLoopId(loopId)} instead.` }
    }
  }
  return { loopId: openNew(), note: null }
}

/**
 * File and start an approved breakdown. `raw` is the proposal AS THE PERSON
 * LEFT IT in the panel (their edits win over what the bot proposed). The claim
 * (`pending → approving`) makes a double click file nothing twice.
 */
export async function approveProposal(
  db: Database,
  id: number,
  raw: unknown,
  opts: { userId: number; fileAnyway?: boolean; mode?: typeof FILE_AND_START_MODE },
  deps: ApproveDeps,
): Promise<ApproveResult> {
  // obj 904926: the SAME steps run for a person's Approve click and for a clear
  // request the bot files and starts from the first message. The only
  // differences: who the plan says filed it, `start_mode` on the row, and that a
  // bot never saves a standing rule (that stays the person's own click).
  const fileAndStart = opts.mode === FILE_AND_START_MODE
  const filedBy = fileAndStart ? deps.filedBy || 'the bot' : undefined
  ensure(db)
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', error: `This breakdown is already ${row.status}` }
  const n = normalizeProposal(raw === undefined || raw === null ? row.proposal : raw)
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  const p = n.proposal

  const claimed = db
    .prepare("UPDATE outcome_proposals SET status = 'approving', proposal_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'")
    .run(JSON.stringify(p), id)
  if (claimed.changes === 0) return { ok: false, code: 'not_pending', error: 'This breakdown is already being approved' }
  const release = () => db.prepare("UPDATE outcome_proposals SET status = 'pending', updated_at = datetime('now') WHERE id = ? AND status = 'approving'").run(id)

  // (1) The outcome card. A refusal or a possible duplicate leaves the
  // proposal pending and NOTHING filed, so the person can fix and retry.
  let parent: FileCardOutcome
  try {
    parent = deps.fileCard({
      title: p.card.title,
      description: p.card.brief,
      doneWhen: p.card.done_when,
      stopConditions: p.card.stop_conditions,
      parentId: null,
      idempotencyKey: `outcome-${id}`,
      fileAnyway: !!opts.fileAnyway,
    })
  } catch (err) {
    release()
    return { ok: false, code: 'refused', error: err instanceof Error ? err.message : String(err) }
  }
  if (!parent.filed) {
    release()
    return {
      ok: false,
      code: 'duplicate',
      error: `An open card looks like the same work: #${parent.duplicate.id} "${parent.duplicate.title}" (${parent.duplicate.status}). Follow that card, or approve again with "File anyway".`,
      duplicate: parent.duplicate,
    }
  }
  const cardId = parent.id
  const problems: string[] = []

  // (1b) Every card started from chat belongs to an open loop (obj 902704).
  // Children inherit it automatically once the parent is linked (linkInheritedLoop,
  // the same mechanism every card insert path uses), so this must run BEFORE (3).
  let loopId: number | null = null
  if (loopsEnabled(db)) {
    try {
      const linked = linkProposalLoop(db, row, p, cardId)
      loopId = linked.loopId
      if (linked.note) problems.push(linked.note)
    } catch (err) {
      problems.push(`the outcome card could not be linked to a loop (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  // (2) Standing rules: save the ones the person kept ticked, then freeze every
  // rule that applies into the criteria (the reviewer grades them by id).
  for (const s of p.suggested_rules) {
    if (!s.save || fileAndStart) continue
    addRule(db, { workspace: row.workspace, text: s.text, appliesTo: s.applies_to, userId: opts.userId, sourceProposalId: id, why: s.why, revisit: s.revisit, requireWhy: true })
  }
  const skip = new Set(p.skip_rule_ids)
  const rules = activeRules(db, row.workspace).filter(r => !skip.has(r.id))

  // (3) Children, under the outcome card. The person approved each one, so a
  // look-alike elsewhere on the board never holds a child back half-filed.
  const childIds: number[] = []
  p.children.forEach((c, i) => {
    try {
      const out = deps.fileCard({
        title: c.title,
        description: `Part ${i + 1} of ${p.children.length} of the outcome on card #${cardId} ("${p.card.title}"). Do only this part.\n\n${c.brief}`,
        doneWhen: c.done_when,
        stopConditions: c.stop_conditions,
        parentId: cardId,
        idempotencyKey: `outcome-${id}-c${i + 1}`,
        fileAnyway: true,
      })
      if (out.filed) childIds.push(out.id)
      else problems.push(`"${c.title}" was not filed (looks like #${out.duplicate.id})`)
    } catch (err) {
      problems.push(`"${c.title}" was not filed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // (4) The approved bar on every card: criteria (+ rules) and the approved plan.
  const setBar = db.prepare("UPDATE objectives SET acceptance_criteria = ?, approved_plan = ?, plan_approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
  setBar.run(
    JSON.stringify(withRuleCriteria(p.card.criteria, rules)),
    renderApprovedBreakdown(p, { approvedBy: deps.approvedBy, childIds, filedBy }),
    cardId,
  )
  p.children.forEach((c, i) => {
    const cid = childIds[i]
    if (!cid) return
    setBar.run(
      JSON.stringify(withRuleCriteria(c.criteria, rules)),
      childPlan(p, i, cardId, { approvedBy: deps.approvedBy, filedBy }),
      cid,
    )
  })

  // (5) Children run as a fan-out under the server's ceiling.
  if (childIds.length > 0) {
    try {
      registerFanout(db, cardId, childIds, deps.fanoutConcurrency ?? 3)
    } catch (err) {
      problems.push(`the child cards could not be registered to start in parallel (${err instanceof Error ? err.message : String(err)}); start them from the board`)
    }
  }

  db.prepare("UPDATE outcome_proposals SET status = 'approved', card_id = ?, child_ids = ?, start_mode = ?, decided_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(cardId, JSON.stringify(childIds), fileAndStart ? FILE_AND_START_MODE : null, id)

  // (6) Start the outcome card with the board's own Start.
  let started = false
  let startNote: string
  try {
    const s = await deps.startCard(cardId)
    started = s.ok && s.status === 'working'
    startNote = started
      ? `Card #${cardId} started.`
      : `Card #${cardId} is filed but did not start yet: ${sentence(s.reason ?? s.status ?? 'unknown reason')}`
  } catch (err) {
    startNote = `Card #${cardId} is filed but did not start yet: ${sentence(err instanceof Error ? err.message : String(err))}`
  }
  if (childIds.length > 0) startNote += ` ${childIds.length} child card(s) (${childIds.map(c => `#${c}`).join(', ')}) start in parallel as slots free.`
  if (problems.length > 0) startNote += ` Problems: ${problems.join('; ')}.`
  db.prepare('UPDATE outcome_proposals SET start_note = ? WHERE id = ?').run(startNote, id)

  return { ok: true, row: getProposal(db, id)!, cardId, childIds, started, startNote, loopId, loopRef: loopId != null ? formatLoopId(loopId) : null }
}

/** The approved plan of one child card. */
function childPlan(p: OutcomeProposal, i: number, cardId: number, by: { approvedBy: string; filedBy?: string }): string {
  const c = p.children[i]
  return [
    by.filedBy
      ? `Filed by ${by.filedBy} from ${by.approvedBy}'s first message as part ${i + 1} of the outcome on card #${cardId}.`
      : `Approved by ${by.approvedBy} as part ${i + 1} of the outcome on card #${cardId}.`,
    '',
    `Done when: ${c.done_when}`,
    '',
    'An independent reviewer grades this card against the acceptance criteria below; you do not grade yourself.',
  ].join('\n')
}

// ── file and start: the switch, and edit / stop after filing (obj 904926) ──

/**
 * File-and-start is on unless an admin sets `outcome_file_and_start_enabled`
 * to `0`. Off = every `propose_outcome` waits for the person's Approve click,
 * exactly as before obj 904926.
 */
export function fileAndStartEnabled(db: Database): boolean {
  return readSettingTrimmed(db as never, 'outcome_file_and_start_enabled') !== '0'
}

/** Card statuses the panel's Edit still changes and Stop still cancels. */
export const EDITABLE_FILED_STATUSES: readonly string[] = ['planning', 'queue', 'working']

interface FiledCard { id: number; title: string; status: string; description: string | null; acceptance_criteria: string | null; workspace: string | null }

function filedCards(db: Database, row: ProposalRow): (FiledCard | null)[] {
  const get = db.prepare('SELECT id, title, status, description, acceptance_criteria, workspace FROM objectives WHERE id = ? AND deleted_at IS NULL')
  return [row.card_id, ...row.child_ids].map(id => (typeof id === 'number' ? ((get.get(id) as FiledCard | undefined) ?? null) : null))
}

/**
 * The lines the filing path added under the brief ("— Requested in chat with …").
 * An edit replaces the brief and keeps these, so the card still says where it came from.
 */
function briefFooter(description: string | null): string {
  const lines = (description ?? '').split('\n')
  let i = lines.length
  while (i > 0 && lines[i - 1].startsWith('— ')) i--
  return i < lines.length ? lines.slice(i).join('\n') : ''
}

/** Standing rules already frozen into a filed card stay exactly as they were: an edit never adds or drops a rule. */
function frozenRuleCriteria(raw: string | null): unknown[] {
  try {
    const list = raw ? (JSON.parse(raw) as { id?: unknown }[]) : []
    return Array.isArray(list) ? list.filter(c => typeof c?.id === 'string' && c.id.startsWith('rule-')) : []
  } catch {
    return []
  }
}

export type FiledRefusalCode = 'not_found' | 'not_filed' | 'not_file_and_start' | 'stopped' | 'invalid' | 'nothing_open'
export type EditFiledResult =
  | { ok: true; row: ProposalRow; changed: number[]; skipped: { id: number; status: string }[] }
  | { ok: false; code: FiledRefusalCode; error: string; errors?: string[] }

function filedRow(db: Database, id: number): { ok: true; row: ProposalRow } | { ok: false; code: FiledRefusalCode; error: string } {
  const row = getProposal(db, id)
  if (!row) return { ok: false, code: 'not_found', error: 'Proposal not found' }
  if (row.status !== 'approved' || row.card_id == null) return { ok: false, code: 'not_filed', error: 'This work is not filed yet, so there is no card to change. Edit the breakdown and approve it instead.' }
  if (row.start_mode !== FILE_AND_START_MODE) return { ok: false, code: 'not_file_and_start', error: 'This work was filed by your own Approve click. Change or stop its cards on the board.' }
  return { ok: true, row }
}

/**
 * The person edits a breakdown that was ALREADY filed and started (obj 904926).
 * The edit is written to the filed cards themselves: title, brief (+ stop
 * conditions), "done when", acceptance criteria and the approved plan. Only
 * cards still in planning, queue or working change; a card in review, done or
 * cancelled is left as it is and reported back. Parts cannot be added or
 * removed after filing. Each changed card gets an `edit` row in the card audit
 * trail with the person as the actor.
 */
export function editFiledProposal(
  db: Database,
  id: number,
  raw: unknown,
  actor: { userId: number; username: string },
): EditFiledResult {
  ensure(db)
  const found = filedRow(db, id)
  if (!found.ok) return found
  const row = found.row
  if (row.stopped_at) return { ok: false, code: 'stopped', error: 'This work was stopped, so it can no longer be changed here.' }
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  // The person's own words, the loop and the standing-rule choices were settled at filing.
  const n = normalizeProposal({ ...o, outcome: row.proposal.outcome, loop_id: row.proposal.loop_id, suggested_rules: row.proposal.suggested_rules, skip_rule_ids: row.proposal.skip_rule_ids })
  if (!n.ok) return { ok: false, code: 'invalid', error: n.errors.join('; '), errors: n.errors }
  const p = n.proposal
  if (p.children.length !== row.child_ids.length) {
    return { ok: false, code: 'invalid', error: `This work was filed as ${row.child_ids.length} part(s). Parts cannot be added or removed after filing: change the parts that exist, or stop it and ask again.` }
  }
  const cards = filedCards(db, row)
  if (!cards.some(c => c && EDITABLE_FILED_STATUSES.includes(c.status))) {
    return { ok: false, code: 'nothing_open', error: 'None of these cards is still open (planning, queue or working), so nothing was changed.' }
  }
  const update = db.prepare("UPDATE objectives SET title = ?, description = ?, completion_goal = ?, acceptance_criteria = ?, approved_plan = ?, updated_at = datetime('now') WHERE id = ?")
  const changed: number[] = []
  const skipped: { id: number; status: string }[] = []
  const by = { approvedBy: actor.username, filedBy: row.agent_slug }
  const planNote = `\n\nEdited by ${actor.username} in the chat after filing. The brief, "done when" and criteria on this card are the current ones.`
  db.transaction(() => {
    cards.forEach((card, idx) => {
      if (!card) return
      if (!EDITABLE_FILED_STATUSES.includes(card.status)) {
        skipped.push({ id: card.id, status: card.status })
        return
      }
      const draft = idx === 0 ? p.card : p.children[idx - 1]
      const brief = idx === 0
        ? draft.brief
        : `Part ${idx} of ${p.children.length} of the outcome on card #${row.card_id} ("${p.card.title}"). Do only this part.\n\n${draft.brief}`
      const footer = briefFooter(card.description)
      const description = composeCardBrief(brief, draft.stop_conditions) + (footer ? `\n\n${footer}` : '')
      // The draft's criteria are already clean (normalizeProposal); the frozen rule-* ones are the server's own and stay as they were.
      const kept = [...draft.criteria, ...frozenRuleCriteria(card.acceptance_criteria)]
      const plan = (idx === 0
        ? renderApprovedBreakdown(p, { ...by, childIds: row.child_ids })
        : childPlan(p, idx - 1, row.card_id as number, by)) + planNote
      update.run(draft.title, description, normalizeDoneWhen(draft.done_when) || null, JSON.stringify(kept), plan, card.id)
      changed.push(card.id)
      logObjectiveAudit(db, {
        objectiveId: card.id,
        eventType: 'edit',
        actor: `user:${actor.username}`,
        pathway: 'outcome-intake-edit-filed',
        titleSnapshot: draft.title,
        workspace: card.workspace,
        reason: `Edited from the chat breakdown (proposal ${id}) after file-and-start`,
      })
    })
    db.prepare("UPDATE outcome_proposals SET proposal_json = ?, edited_at = datetime('now'), edit_count = COALESCE(edit_count, 0) + 1, updated_at = datetime('now') WHERE id = ?")
      .run(JSON.stringify(p), id)
  })()
  return { ok: true, row: getProposal(db, id)!, changed, skipped }
}

export interface StopDeps {
  /** Cancel one card the way the board does (the status route: session teardown, child cascade, audit row). */
  stopCard: (id: number) => Promise<{ ok: boolean; status?: string; reason?: string }>
}

export type StopFiledResult =
  | { ok: true; row: ProposalRow; stopped: number[]; left: { id: number; status: string }[]; failed: { id: number; reason: string }[] }
  | { ok: false; code: FiledRefusalCode; error: string }

/**
 * The person presses Stop on a breakdown that was filed and started without a
 * click (obj 904926). Every card of it that is still in planning, queue or
 * working is cancelled through the board's own status change (`deps.stopCard`),
 * the outcome card first so the board's own cascade stops its children. Cards
 * already in review, done or cancelled are left as they are and listed.
 * Pressing Stop twice is safe: the second press finds nothing open.
 */
export async function stopFiledProposal(db: Database, id: number, actor: { userId: number }, deps: StopDeps): Promise<StopFiledResult> {
  ensure(db)
  const found = filedRow(db, id)
  if (!found.ok) return found
  const stopped: number[] = []
  const left: { id: number; status: string }[] = []
  const failed: { id: number; reason: string }[] = []
  const ids = [found.row.card_id, ...found.row.child_ids].filter((n): n is number => typeof n === 'number')
  const statusOf = db.prepare('SELECT status FROM objectives WHERE id = ? AND deleted_at IS NULL')
  for (const cardId of ids) {
    // Read at the moment of the stop: cancelling the outcome card may already have cancelled this child.
    const now = (statusOf.get(cardId) as { status: string } | undefined)?.status
    if (!now) continue
    if (!EDITABLE_FILED_STATUSES.includes(now)) {
      left.push({ id: cardId, status: now })
      continue
    }
    try {
      const r = await deps.stopCard(cardId)
      if (r.ok) stopped.push(cardId)
      else failed.push({ id: cardId, reason: r.reason ?? 'the board refused to cancel it' })
    } catch (err) {
      failed.push({ id: cardId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  if (failed.length === 0) {
    db.prepare("UPDATE outcome_proposals SET stopped_at = COALESCE(stopped_at, datetime('now')), stopped_by = COALESCE(stopped_by, ?), updated_at = datetime('now') WHERE id = ?").run(actor.userId, id)
  }
  return { ok: true, row: getProposal(db, id)!, stopped, left, failed }
}

/**
 * The chat system-prompt line for a bot with propose_outcome (implied by
 * create_objective). The person owns the problem and the done-bar; the bot owns
 * how it is done.
 */
export const OUTCOME_INTAKE_PROMPT_LINE =
  '- When the person states an outcome they want built or done (not a quick question), use propose_outcome: ' +
  'one card in their words, a checkable done_when, acceptance criteria a reviewer can test, and child cards only for independent parts. ' +
  'It has TWO paths, and you pick by this rule. ' + CLEAR_REQUEST_RULE + ' ' +
  'CLEAR request: call propose_outcome with start_now: true and clear_request {what, where, done} (each one quoted or closely paraphrased from their message). The cards are filed and started in this same turn, with no approval click; they then see the breakdown with Edit and Stop. Tell them in one line which card(s) started. Do not ask "shall I file it?" first, and do not also call create_objective. ' +
  'VAGUE request (what, where or done is missing, or you would be guessing): call propose_outcome without start_now. They edit and approve it in this chat, and their click files and starts the work. ' +
  'If the server answers that a start_now call is waiting for approval instead, say so in one line with its reason; never retry it to get around that. ' +
  'start_now only files and starts cards. It never merges, deploys, answers a decision, spends money, deletes anything or widens access: those keep their own approvals, whatever the request says. ' +
  'Never ask them to pick skills, tools or knowledge folders; ' +
  'ask at most one short question first, and only if the outcome is unclear. A rule they want on every card ("screenshots on every PR") goes in standing_rules, never a skill file (a new standing rule is saved only by their own click, so such a request waits for approval). ' +
  'For a small, fully specified job they ask you to file directly, create_objective is still fine. ' +
  'When they reply to a breakdown that is still waiting (or ask to change it), revise that same one with revise_proposed_outcome and say in one line what changed; never propose a second copy, and never treat their reply as approval. ' +
  'While loops are on: every card started from chat belongs to an open loop. Pass loop_id on propose_outcome to attach the breakdown to an open loop you already own for this work; leave it out and filing opens and links a new loop automatically. A loop is for work, never for a question you just answered.'

// ── standing rules on every card in the workspace ──

/**
 * The standing rules a card in `workspace` must also meet, as prompt lines for
 * the worker or the reviewer. A rule already frozen into the card's acceptance
 * criteria (an intake card, `rule-<id>`) is left out here: it is graded there.
 * No rules (or no workspace) = no lines, so the prompt is byte-identical to
 * before this feature.
 */
export function standingRulesPromptLines(
  db: Database | (() => Database),
  objective: { workspace?: string | null; acceptance_criteria?: unknown },
  audience: 'worker' | 'reviewer',
): string[] {
  const ws = typeof objective.workspace === 'string' ? objective.workspace.trim() : ''
  if (!ws) return []
  let rules: OutcomeRule[]
  try {
    // A getter, so a prompt built with no database (tests, tools) is unchanged rather than an error.
    rules = activeRules(typeof db === 'function' ? db() : db, ws)
  } catch {
    return []
  }
  let criteria: unknown = objective.acceptance_criteria
  if (typeof criteria === 'string') {
    try { criteria = JSON.parse(criteria) } catch { criteria = null }
  }
  const frozen = new Set(Array.isArray(criteria) ? (criteria as { id?: unknown }[]).map(c => String(c?.id ?? '')) : [])
  const open = rules.filter(r => !frozen.has(`rule-${r.id}`))
  if (open.length === 0) return []
  const items = open.map(r => standingRuleLine(r))
  return audience === 'worker'
    ? [
        '',
        '## Standing outcome rules for this workspace',
        '',
        'The people who run this workspace set these rules for EVERY card. They are part of your definition of done, and the reviewer checks them. A rule marked "Every pull request" applies only if you open one.',
        STANDING_RULE_REASON_WORKER,
        '',
        ...items,
      ]
    : [
        '',
        '## Standing outcome rules (set for every card in this workspace)',
        '',
        'Grade these exactly like acceptance criteria. A rule marked "Every pull request" applies only when this card opened a pull request; otherwise skip it. A rule that applies and is not met is a FAIL.',
        STANDING_RULE_REASON_REVIEWER,
        '',
        ...items,
      ]
}

/** obj 902361 (audit P2): what to do when a rule's reason does not fit this card. */
export const STANDING_RULE_REASON_WORKER =
  "If a rule's reason clearly does not apply to this card, follow the rule anyway and say so in your summary, or raise a decision; never silently skip it."
export const STANDING_RULE_REASON_REVIEWER =
  "A rule whose reason does not seem to apply to this card is still graded the same way; say so in your findings so the people who set it can revisit it."

/** Shown in place of a reason for a rule saved before rules carried one. */
export const NO_RULE_REASON = '(no reason recorded)'

/**
 * One standing rule as a prompt line: `- <text> — why: <why> (revisit: <revisit>)`.
 * No why = `(no reason recorded)`; a revisit date that has come says so, so the
 * model knows the rule is due a second look (it still applies until a person
 * changes it).
 */
export function standingRuleLine(r: Pick<OutcomeRule, 'text' | 'applies_to' | 'why' | 'revisit'>, now: number = Date.now()): string {
  const head = `- ${r.applies_to === 'pr' ? 'Every pull request: ' : ''}${r.text}`
  const why = normalizeRuleWhy(r.why)
  const revisit = normalizeRuleRevisit(r.revisit)
  const revisitPart = revisit ? ` (revisit: ${revisit}${isRuleRevisitDue(revisit, now) ? ' — date passed, still applies until a person changes it' : ''})` : ''
  return why ? `${head} — why: ${why}${revisitPart}` : `${head} ${NO_RULE_REASON}${revisitPart}`
}
