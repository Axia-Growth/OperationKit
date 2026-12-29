/**
 * Is there a SERVER RECORD that this person approved this action on this target?
 * (obj 904960, governance lesson 5.)
 *
 * One helper, read by the tool gate for turns nobody typed
 * (agent-chat/relayed-approval-gate.ts) and by the read-only check tool
 * (`check_approval_record`). It reads only rows the server wrote:
 *
 *  1. `typed_message`: the person's LATEST typed message in this chat lane
 *     (`latestPersonMessage`, the same row "Deploy on your word" reads), sent
 *     from their signed-in browser (`meta.owner_browser`), delivered in THIS
 *     turn, and asking for the action. Merge and deploy only, as today.
 *  2. `decision`: a decision on that card or loop that the person answered
 *     (`decided_by` is their username, or `<username> via key <label>` for an
 *     admin `board:decide` key), whose CHOSEN option is the action. A decision
 *     counts for its own card or loop only, and, when a decision number is
 *     asked about, for that decision only.
 *  3. `grant`: an active "Approve on my behalf" grant from the person covering
 *     the action for this bot in the target's workspace (`findActiveGrant`).
 *
 * Text never counts, whoever it quotes: no message body, note, loop update,
 * card description or charter line is read here. The helper answers a question
 * and grants nothing: every tool keeps its own walls.
 *
 * Fits with held PRs: PR 1269 (`backgroundTurnMustYield`) reads the same
 * `agent_chat_messages` rows for "latest typed message". PR 1265's trust-table
 * levels are server rows and belong here as a fourth record kind once it lands,
 * never above Ask for deploy, spend, legal and destructive. PR 1266's charter is
 * guidance text and is never a record.
 */
import type Database from 'better-sqlite3'
import type { DelegationAction } from '@operationkit/shared'
import type { ApprovalAction } from '../lib/relayed-approval.js'
import { asksForDeploy, latestPersonMessage } from './chat-deploy.js'
import { findActiveGrant } from './delegated-approvals.js'

export interface ApprovalQuery {
  /** The person whose approval is asked about. */
  userId: number
  action: ApprovalAction
  /** The card the action is on, if any. */
  objectiveId?: number | null
  /** The loop the action is on, if any. A card's own loop is added from `loop_cards`. */
  loopId?: number | null
  /** Only this decision may count (an OWNER-DECISION claim names one decision). */
  decisionId?: number | null
  /** The chat bot acting: its slug (for the typed-message lane) and grant name. */
  botSlug?: string | null
  botGrantName?: string | null
  /** The chat lane's thread (null = Main). Undefined = no lane, so no typed-message record. */
  threadId?: number | null
  /** The person's messages THIS turn delivered. The typed-message record must be one of them. */
  turnMessageIds?: readonly number[]
  /** Fallback workspace when there is no card (a loop's, or the chat's). */
  workspace?: string | null
  now?: Date
}

export type ApprovalRecord =
  | { kind: 'typed_message'; action: ApprovalAction; message_id: number; by: string; note: string }
  | { kind: 'decision'; action: ApprovalAction; decision_id: number; objective_id: number | null; loop_id: number | null; chosen: string; option_label: string; decided_by: string; decided_at: string | null; how: 'in_app' | 'admin_key'; note: string }
  | { kind: 'grant'; action: ApprovalAction; grant_id: number; workspace: string; bot: string; expires_at: string; note: string }

const MERGE_WORD = /\b(?:merge|merges|merging|squash)\b/i
const DEPLOY_WORD = /\b(?:deploy|deploys|deploying|ship it|go live|release it)\b/i
const SPEND_SEND_WORD = /\b(?:spend|pay|buy|purchase|send|email)\b/i
const HOLD_WORD = /\b(?:lift|remove|release|clear|take off|drop)\b[^.]{0,40}\bhold\b|\bunhold\b/i
/** An option that says no: its label opens with a refusal, whatever the rest says. */
const REFUSING_LABEL = /^\s*(?:no\b|not\b|don'?t\b|do not\b|never\b|deny\b|decline\b|reject\b|hold\b|keep\b|wait\b|skip\b|cancel\b|leave\b|stop\b|revert\b)/i
const NEGATED = /\b(?:no|not|don'?t|do not|never|without|nothing)\b[^.]{0,30}\b(?:merge[ds]?|deploy(?:ed|s)?|spend|sen[dt]|pay|lift)\b/i

const ACTION_WORD: Record<ApprovalAction, RegExp> = { merge: MERGE_WORD, deploy: DEPLOY_WORD, spend_or_send: SPEND_SEND_WORD, lift_hold: HOLD_WORD }

/**
 * Does the option the person CHOSE carry out this action? Reads the option's own
 * label only (the words on the button they pressed). A refusing or negated label
 * never counts, and an option whose label does not name the action does not
 * approve it: a merge answer is not a deploy answer.
 */
export function optionApprovesAction(label: string, action: ApprovalAction): boolean {
  const l = String(label || '').slice(0, 400)
  if (!l.trim() || REFUSING_LABEL.test(l) || NEGATED.test(l)) return false
  return ACTION_WORD[action].test(l)
}

function asksForMerge(text: string): boolean {
  const t = String(text || '').trim()
  if (!t || t.length > 2000 || !MERGE_WORD.test(t)) return false
  if (NEGATED.test(t)) return false
  // A pure question about it is not an ask ("should we merge?").
  if (/\?\s*$/.test(t) && !/\b(?:can|could|will|would) you\b|\bplease\b/i.test(t)) return false
  return true
}

interface DecisionRow { id: number; objective_id: number | null; loop_id: number | null; options: string; chosen: string | null; decided_by: string | null; decided_at: string | null }

function chosenLabel(row: DecisionRow): string {
  try {
    const opts = JSON.parse(row.options || '[]') as { key?: unknown; label?: unknown }[]
    const hit = Array.isArray(opts) ? opts.find(o => String(o?.key ?? '').trim().toUpperCase() === String(row.chosen ?? '').trim().toUpperCase()) : undefined
    return typeof hit?.label === 'string' ? hit.label : ''
  } catch {
    return ''
  }
}

/** `decided_by` names this person: their username, or `<username> via key <label>` (decision-key-answer.ts). */
function decidedByPerson(decidedBy: string | null, username: string): 'in_app' | 'admin_key' | null {
  const d = String(decidedBy ?? '').trim().toLowerCase()
  const u = username.trim().toLowerCase()
  if (!d || !u) return null
  if (d === u) return 'in_app'
  if (d.startsWith(`${u} via key `)) return 'admin_key'
  return null
}

const DELEGATED: Partial<Record<ApprovalAction, DelegationAction>> = { merge: 'merge', deploy: 'deploy' }

/** The record that this person approved this action on this target, or null. Never throws. */
export function findApprovalRecord(db: Database.Database, q: ApprovalQuery): ApprovalRecord | null {
  try {
    return find(db, q)
  } catch {
    // An unreadable record is no record: the caller refuses and asks.
    return null
  }
}

function find(db: Database.Database, q: ApprovalQuery): ApprovalRecord | null {
  const user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(q.userId) as { id: number; username: string; role: string } | undefined
  if (!user) return null
  const objectiveId = Number.isInteger(q.objectiveId) && Number(q.objectiveId) > 0 ? Number(q.objectiveId) : null
  const card = objectiveId
    ? (db.prepare('SELECT id, workspace FROM objectives WHERE id = ? AND deleted_at IS NULL').get(objectiveId) as { id: number; workspace: string | null } | undefined)
    : undefined
  if (objectiveId && !card) return null
  let loopId = Number.isInteger(q.loopId) && Number(q.loopId) > 0 ? Number(q.loopId) : null
  if (!loopId && objectiveId) {
    try {
      loopId = (db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(objectiveId) as { loop_id?: number } | undefined)?.loop_id ?? null
    } catch { loopId = null }
  }

  // 1. The person's latest typed message, delivered in this turn (merge and deploy only).
  if ((q.action === 'merge' || q.action === 'deploy') && q.botSlug && q.threadId !== undefined && q.turnMessageIds?.length) {
    const ask = latestPersonMessage(db, user.id, q.botSlug, q.threadId)
    if (ask && ask.ownerBrowser && q.turnMessageIds.includes(ask.id) && (q.action === 'deploy' ? asksForDeploy(ask.content) : asksForMerge(ask.content))) {
      return { kind: 'typed_message', action: q.action, message_id: ask.id, by: user.username, note: `${user.username} typed this ask in the browser, in this turn.` }
    }
  }

  // 2. A decision on this card or loop that the person answered with an option that is the action.
  if (objectiveId || loopId) {
    const where: string[] = []
    const params: number[] = []
    if (objectiveId) { where.push('objective_id = ?'); params.push(objectiveId) }
    if (loopId) { where.push('loop_id = ?'); params.push(loopId) }
    const rows = db
      .prepare(`SELECT id, objective_id, loop_id, options, chosen, decided_by, decided_at FROM decisions WHERE state = 'decided' AND chosen IS NOT NULL AND (${where.join(' OR ')}) ORDER BY id DESC LIMIT 50`)
      .all(...params) as DecisionRow[]
    for (const row of rows) {
      if (q.decisionId && row.id !== q.decisionId) continue
      const how = decidedByPerson(row.decided_by, user.username)
      if (!how) continue
      const label = chosenLabel(row)
      if (!optionApprovesAction(label, q.action)) continue
      return {
        kind: 'decision', action: q.action, decision_id: row.id, objective_id: row.objective_id, loop_id: row.loop_id,
        chosen: String(row.chosen), option_label: label.slice(0, 200), decided_by: String(row.decided_by), decided_at: row.decided_at, how,
        note: `Counts for decision #${row.id} on ${row.objective_id ? `card #${row.objective_id}` : `loop L-${row.loop_id}`} only.`,
      }
    }
  }
  // A claim about ONE decision is answered from that decision alone: a grant is not that decision.
  if (q.decisionId) return null

  // 3. An active "Approve on my behalf" grant covering the action here.
  const delegated = DELEGATED[q.action]
  const workspace = (card?.workspace || q.workspace || '').trim()
  if (delegated && q.botGrantName && workspace) {
    const g = findActiveGrant(db, { botName: q.botGrantName, workspace, action: delegated, grantorUserId: user.id, now: q.now }) as { id: number; expires_at: string } | null
    if (g) {
      return { kind: 'grant', action: q.action, grant_id: g.id, workspace, bot: q.botGrantName, expires_at: g.expires_at, note: `Grant #${g.id} covers ${delegated} in ${workspace} for this bot only, until it expires or is revoked.` }
    }
  }
  return null
}
