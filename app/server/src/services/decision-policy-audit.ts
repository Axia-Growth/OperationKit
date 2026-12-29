/**
 * Decision inbox Phase 2/3 (obj 904838): the quiet audit log behind "Handled
 * without asking" on the Needs you page. Table: db/schema/decision-policy-audit.ts.
 *
 * Rows are written by the raise path (decisions.ts) for the two Phase 2 gate
 * steps — `covered_by_context` and `auto_merge_safe_pr` — in `live` mode (the
 * ask was settled without a person) or `shadow` mode (logged only; the ask went
 * on exactly as before). The owner can Flag a row (it should have been asked)
 * or Undo it: an undone context settle is raised again as a real open decision.
 * A merged pull request cannot be un-merged from here; it can be flagged.
 */
import type Database from 'better-sqlite3'
import { initDecisionPolicyAuditSchema } from '../db/schema/decision-policy-audit.js'

/**
 * `trust_gate` (obj 904839): settled by an open per-owner trust gate.
 * `approved_merge` (obj 904839): a merge a person approved in Needs you that the
 * server ran; kept here only so the merged-PR webhook never auto-deploys it. It is
 * not "handled without asking" and is left out of that list.
 */
/** `trial_merge_rule` (obj 905106): a bot merged its own card's PR under the per-workspace trial rule. */
export type PolicyAuditAction = 'covered_by_context' | 'auto_merge_safe_pr' | 'trust_gate' | 'approved_merge' | 'trial_merge_rule'
export type PolicyAuditMode = 'live' | 'shadow'

export interface PolicyAuditRow {
  id: number
  ts: string
  workspace: string
  decision_id: number | null
  objective_id: number | null
  loop_id: number | null
  agent_slug: string | null
  action: PolicyAuditAction
  mode: PolicyAuditMode
  kind: string | null
  category: string | null
  owner_user_id: number | null
  question: string | null
  citation: string | null
  text: string | null
  outcome: string | null
  repo: string | null
  pr_number: number | null
  flagged_by: string | null
  flagged_at: string | null
  reverted_at: string | null
  reverted_by: string | null
  reopened_decision_id: number | null
  trust_gate_id?: number | null
}

const ready = new WeakSet<Database.Database>()
function ensure(db: Database.Database): void {
  if (ready.has(db)) return
  initDecisionPolicyAuditSchema(db)
  ready.add(db)
}

export interface PolicyAuditInput {
  workspace: string
  decisionId: number | null
  objectiveId: number | null
  loopId: number | null
  agentSlug: string | null
  action: PolicyAuditAction
  mode: PolicyAuditMode
  kind: string | null
  category: string | null
  ownerUserId?: number | null
  question: string
  citation?: string | null
  text: string
  outcome?: string | null
  repo?: string | null
  prNumber?: number | null
  /** obj 904839: the trust gate that settled it. */
  trustGateId?: number | null
}

/** Write one audit row. Returns its id, or null when it could not be written (never throws). */
export function writePolicyAudit(db: Database.Database, r: PolicyAuditInput): number | null {
  try {
    ensure(db)
    const info = db.prepare(
      `INSERT INTO decision_policy_audit
         (workspace, decision_id, objective_id, loop_id, agent_slug, action, mode, kind, category, owner_user_id, question, citation, text, outcome, repo, pr_number, trust_gate_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      r.workspace, r.decisionId, r.objectiveId, r.loopId, r.agentSlug, r.action, r.mode, r.kind, r.category,
      r.ownerUserId ?? null, r.question.slice(0, 500), r.citation ? r.citation.slice(0, 1000) : null, r.text.slice(0, 1000),
      r.outcome ?? null, r.repo ?? null, r.prNumber ?? null, r.trustGateId ?? null,
    )
    return Number(info.lastInsertRowid)
  } catch (err) {
    console.warn('[decision-policy-audit] could not write the audit row:', err instanceof Error ? err.message : String(err))
    return null
  }
}

export function setPolicyAuditOutcome(db: Database.Database, id: number, outcome: string, text?: string, reopenedDecisionId?: number | null): void {
  try {
    ensure(db)
    db.prepare('UPDATE decision_policy_audit SET outcome = ?, text = COALESCE(?, text), reopened_decision_id = COALESCE(?, reopened_decision_id) WHERE id = ?')
      .run(outcome, text ? text.slice(0, 1000) : null, reopenedDecisionId ?? null, id)
  } catch (err) {
    console.warn('[decision-policy-audit] could not update the audit row:', err instanceof Error ? err.message : String(err))
  }
}

export function getPolicyAudit(db: Database.Database, id: number): PolicyAuditRow | null {
  ensure(db)
  return (db.prepare('SELECT * FROM decision_policy_audit WHERE id = ?').get(id) as PolicyAuditRow | undefined) ?? null
}

/**
 * The list, newest first. `workspaces` = the viewer's workspaces (null = every
 * workspace: an install admin). An empty list returns nothing.
 */
export function listPolicyAudit(
  db: Database.Database,
  opts: { workspaces: string[] | null; mode?: PolicyAuditMode | 'all'; limit?: number; beforeId?: number },
): PolicyAuditRow[] {
  ensure(db)
  if (opts.workspaces && !opts.workspaces.length) return []
  // obj 904839: a person-approved merge is not "handled without asking".
  const where: string[] = ["action != 'approved_merge'"]
  const args: unknown[] = []
  if (opts.workspaces) {
    where.push(`workspace IN (${opts.workspaces.map(() => '?').join(',')})`)
    args.push(...opts.workspaces)
  }
  if (opts.mode && opts.mode !== 'all') {
    where.push('mode = ?')
    args.push(opts.mode)
  }
  if (opts.beforeId) {
    where.push('id < ?')
    args.push(opts.beforeId)
  }
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200)
  return db.prepare(`SELECT * FROM decision_policy_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...args, limit) as PolicyAuditRow[]
}

/** Record that the owner flagged this row ("this should have been asked"). Idempotent. */
export function flagPolicyAudit(db: Database.Database, id: number, by: string): PolicyAuditRow | null {
  ensure(db)
  db.prepare("UPDATE decision_policy_audit SET flagged_by = ?, flagged_at = datetime('now') WHERE id = ? AND flagged_at IS NULL").run(by, id)
  return getPolicyAudit(db, id)
}

/** Why a row cannot be undone, or null when it can. */
export function undoRefusal(r: PolicyAuditRow): { code: string; error: string } | null {
  if (r.reverted_at) return { code: 'already_undone', error: 'This one was already undone.' }
  if (r.mode !== 'live') return { code: 'shadow_row', error: 'Shadow rows settled nothing, so there is nothing to undo. Flag it instead.' }
  if (r.action === 'approved_merge') return { code: 'not_policy', error: 'A person approved this merge; there is nothing to undo here.' }
  // obj 905106: a trial-rule row is a merge (cannot be un-merged) or a refusal (nothing happened).
  if (r.action === 'trial_merge_rule') {
    return r.outcome === 'merged' || r.outcome === 'merging'
      ? { code: 'merged_cannot_undo', error: 'A merged pull request cannot be un-merged from here. Flag it, and revert the PR on GitHub if it must go.' }
      : { code: 'nothing_to_undo', error: 'Nothing was merged, so there is nothing to undo.' }
  }
  // A quiet merge (Phase 2, or a trust gate on a merge ask) carries the PR.
  const merge = r.action === 'auto_merge_safe_pr' || (r.action === 'trust_gate' && r.pr_number != null)
  if (merge && r.outcome !== 'escalated') {
    return { code: 'merged_cannot_undo', error: 'A merged pull request cannot be un-merged from here. Flag it, and revert the PR on GitHub if it must go.' }
  }
  if (merge) return { code: 'already_asked', error: 'This merge was already raised to a person.' }
  return null
}

export function markPolicyAuditUndone(db: Database.Database, id: number, by: string, reopenedDecisionId: number | null): PolicyAuditRow | null {
  ensure(db)
  db.prepare("UPDATE decision_policy_audit SET reverted_at = datetime('now'), reverted_by = ?, reopened_decision_id = COALESCE(?, reopened_decision_id) WHERE id = ? AND reverted_at IS NULL")
    .run(by, reopenedDecisionId, id)
  return getPolicyAudit(db, id)
}

/**
 * Was this PR merged (or is it being merged) by the quiet safe-PR merge? The
 * merged-PR webhook asks before an auto-deploy: a quiet merge is PR only and
 * never deploys itself. Throws on an unreadable table (the caller fails closed).
 */
export function isQuietPolicyMerge(db: Database.Database, repo: string, prNumber: number): boolean {
  ensure(db)
  return !!db.prepare(
    `SELECT 1 FROM decision_policy_audit
      WHERE action IN ('auto_merge_safe_pr', 'trust_gate', 'approved_merge', 'trial_merge_rule') AND mode = 'live' AND lower(repo) = lower(?) AND pr_number = ?
        AND outcome IN ('merging', 'merged') LIMIT 1`,
  ).get(repo, prNumber)
}
