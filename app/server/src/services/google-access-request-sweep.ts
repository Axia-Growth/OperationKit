/**
 * Stale Google access requests clear themselves (obj 902883).
 *
 * A `card_google_access_requests` row (obj 902591) used to leave Needs you →
 * Needs access only when the card was locked or the owner's grant satisfied it.
 * Card #902107 asked for Drive on 2026-12-08, the owner then chose a route that
 * needed no Google (the CSV went into the workspace folder), the card ran to a
 * PR and more decisions were answered, yet the card showed as "Needs access"
 * for good. A request is now stale, and removed with one card line, when:
 *
 *   (a) the card is done, cancelled, deleted or gone;
 *   (b) a decision on the card was answered AFTER the request with an option
 *       (or own answer) that needs no Google access;
 *   (c) a session of the card that STARTED after the request ended with
 *       outcome `success`, or the card opened a PR after the request. A session
 *       that asked again bumps the request's `updated_at` past its own start, so
 *       it never counts;
 *   (d) the owner's live grant satisfies it (`requestSatisfied`).
 *
 * `staleGoogleAccessReason(.., {readOnly: true})` is (a)-(c) only, for the
 * Needs access list at read time; the sweep runs all four from the card-access
 * tick (60 s) and once at boot. Names and ids only: no token is read here.
 */
import type Database from 'better-sqlite3'
import { optionAccessNeeds, optionFor, OWN_ANSWER_CHOICE } from '@operationkit/shared'
import { CONNECTOR_ID as GOOGLE_CONNECTOR } from './user-google-connections.js'
import { clearGoogleAccessRequest, getGoogleAccessRequest, requestSatisfied, type GoogleAccessRequest } from './google-access-requests.js'
import { getDecision } from './decisions.js'
import { logActivity } from './activity-log.js'

const FINISHED = new Set(['done', 'cancelled', 'deleted'])

function hasTable(db: Database.Database, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  } catch {
    return false
  }
}

/** (b): the newest decision answered after the request whose answer needs no Google. */
function answeredWithoutGoogle(db: Database.Database, req: GoogleAccessRequest): number | null {
  if (!hasTable(db, 'decisions')) return null
  const rows = db.prepare(
    `SELECT id FROM decisions
      WHERE objective_id = ? AND state = 'decided' AND chosen IS NOT NULL AND decided_at IS NOT NULL
        AND julianday(decided_at) > julianday(?)
      ORDER BY julianday(decided_at) DESC, id DESC`,
  ).all(req.objective_id, req.updated_at) as Array<{ id: number }>
  for (const r of rows) {
    const d = getDecision(db, r.id)
    if (!d || !d.chosen) continue
    const opt = d.chosen === OWN_ANSWER_CHOICE
      ? { label: String(d.decision_note ?? ''), next: '' }
      : optionFor(d.briefing, d.chosen)
    if (!opt) continue
    if (!optionAccessNeeds(opt).some(n => n.connector === GOOGLE_CONNECTOR)) return d.id
  }
  return null
}

/** (c): a successful session that started after the request, or a PR opened after it. */
function movedOn(db: Database.Database, req: GoogleAccessRequest): string | null {
  if (hasTable(db, 'session_intel')) {
    const s = db.prepare(
      `SELECT session_id FROM session_intel
        WHERE objective_id = ? AND outcome = 'success' AND julianday(started_at) > julianday(?)
        ORDER BY julianday(ended_at) DESC LIMIT 1`,
    ).get(req.objective_id, req.updated_at) as { session_id: string } | undefined
    if (s) return `a later session (${s.session_id}) finished without asking for Google again`
  }
  if (hasTable(db, 'objective_prs')) {
    const pr = db.prepare(
      `SELECT pr_number FROM objective_prs
        WHERE objective_id = ? AND julianday(created_at) > julianday(?)
        ORDER BY julianday(created_at) DESC LIMIT 1`,
    ).get(req.objective_id, req.updated_at) as { pr_number: number } | undefined
    if (pr) return `the card opened PR #${pr.pr_number} after asking`
  }
  return null
}

/**
 * Why the request is stale, or null when it still stands. `readOnly` = rules
 * (a)-(c) only (no live grant read), for the list at read time.
 */
export function staleGoogleAccessReason(
  db: Database.Database,
  req: GoogleAccessRequest,
  opts: { readOnly?: boolean } = {},
): string | null {
  try {
    const card = db.prepare('SELECT status FROM objectives WHERE id = ?').get(req.objective_id) as { status: string } | undefined
    if (!card) return 'the card no longer exists'
    if (FINISHED.has(String(card.status))) return `the card is ${card.status}`
    const decisionId = answeredWithoutGoogle(db, req)
    if (decisionId != null) return `decision #${decisionId} was answered with an option that needs no Google access`
    const moved = movedOn(db, req)
    if (moved) return moved
    if (!opts.readOnly && requestSatisfied(req)) return "the owner's Google connection now covers it"
  } catch {
    // Unreadable = not stale: the request keeps showing, as before.
    return null
  }
  return null
}

export interface GoogleRequestSweepResult {
  cleared: Array<{ objective_id: number; why: string }>
}

/** Remove every stale request, each with one activity line on its card. Never throws. */
export function sweepStaleGoogleAccessRequests(db: Database.Database): GoogleRequestSweepResult {
  const out: GoogleRequestSweepResult = { cleared: [] }
  if (!hasTable(db, 'card_google_access_requests')) return out
  let ids: number[] = []
  try {
    ids = (db.prepare('SELECT objective_id FROM card_google_access_requests ORDER BY objective_id').all() as Array<{ objective_id: number }>).map(r => r.objective_id)
  } catch {
    return out
  }
  for (const id of ids) {
    const req = getGoogleAccessRequest(id)
    if (!req) continue
    const why = staleGoogleAccessReason(db, req)
    if (!why) continue
    clearGoogleAccessRequest(id)
    out.cleared.push({ objective_id: id, why })
    try {
      const card = db.prepare('SELECT project, workspace FROM objectives WHERE id = ?').get(id) as { project: string | null; workspace: string | null } | undefined
      if (card) {
        logActivity({
          project: card.project || 'operationkit',
          workspace: card.workspace ?? undefined,
          objective_id: id,
          event_type: 'milestone',
          title: `Google access request cleared: ${why}`,
          detail: null,
          metadata: { kind: 'google_access_request_cleared', request_kind: req.kind, reason: req.reason, requested_at: req.updated_at, why },
        })
      }
    } catch { /* the delete is the record */ }
  }
  return out
}
