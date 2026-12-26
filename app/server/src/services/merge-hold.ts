/**
 * Structured merge hold (obj 904725, loop L-47). Schema + rationale:
 * `db/schema/merge-hold.ts`. The delivery loop's precheck reads
 * `objectives.merge_hold` directly (`delivery-loop/merge.ts`); everything here
 * is the ONE place that writes it, so every writer (POST /api/internal/objectives,
 * create_objective, the lift route) shares the same audit trail.
 */
import type Database from 'better-sqlite3'

export type MergeHoldActorKind = 'owner' | 'admin' | 'bot' | 'api' | 'session'

export interface MergeHoldActor {
  /** Display label for the audit row, e.g. "operator", "api", "bot:operation-kit-dev". */
  actor: string
  actorKind: MergeHoldActorKind
}

export interface ObjectiveMergeHold {
  merge_hold: boolean
  merge_hold_set_by: string | null
  merge_hold_set_at: string | null
  merge_hold_note: string | null
  merge_hold_lifted_by: string | null
  merge_hold_lifted_at: string | null
}

/** Set the hold on a card. Idempotent: setting an already-held card updates who/when/why. */
export function setMergeHold(db: Database.Database, objectiveId: number, by: MergeHoldActor, note?: string | null): void {
  db.prepare(
    `UPDATE objectives SET merge_hold = 1, merge_hold_set_by = ?, merge_hold_set_at = datetime('now'), merge_hold_note = ?,
       merge_hold_lifted_by = NULL, merge_hold_lifted_at = NULL WHERE id = ?`,
  ).run(by.actor, note ?? null, objectiveId)
  db.prepare(
    `INSERT INTO merge_hold_audit (objective_id, action, actor, actor_kind, note) VALUES (?, 'set', ?, ?, ?)`,
  ).run(objectiveId, by.actor, by.actorKind, note ?? null)
}

export type LiftMergeHoldResult = { ok: true } | { ok: false; code: 'not_found' | 'not_held'; error: string }

/**
 * Lift the hold. The CALLER is responsible for checking who may call this —
 * this function performs the write and the audit row only. The owner/admin-only
 * gate lives at the route (`requireBrowserAdmin`, routes/objectives-crud.ts),
 * which by construction refuses an agent key, a legacy API key, a card session
 * token and a card browser session — never just a bot or a card worker.
 */
export function liftMergeHold(db: Database.Database, objectiveId: number, by: MergeHoldActor): LiftMergeHoldResult {
  const row = db.prepare('SELECT merge_hold FROM objectives WHERE id = ? AND deleted_at IS NULL').get(objectiveId) as { merge_hold: number } | undefined
  if (!row) return { ok: false, code: 'not_found', error: `Card #${objectiveId} was not found.` }
  if (!row.merge_hold) return { ok: false, code: 'not_held', error: `Card #${objectiveId} does not carry a merge hold.` }
  db.prepare(
    `UPDATE objectives SET merge_hold = 0, merge_hold_lifted_by = ?, merge_hold_lifted_at = datetime('now') WHERE id = ?`,
  ).run(by.actor, objectiveId)
  db.prepare(
    `INSERT INTO merge_hold_audit (objective_id, action, actor, actor_kind) VALUES (?, 'lifted', ?, ?)`,
  ).run(objectiveId, by.actor, by.actorKind)
  return { ok: true }
}

/** The plain line the card shows while held (obj 904725 criterion c5). Null when not held. */
export function mergeHoldLine(row: Pick<ObjectiveMergeHold, 'merge_hold'>): string | null {
  return row.merge_hold ? 'Held: PR only. Not merged until the owner lifts the hold.' : null
}

export function mergeHoldAuditRows(db: Database.Database, objectiveId: number): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM merge_hold_audit WHERE objective_id = ? ORDER BY id DESC').all(objectiveId) as Array<Record<string, unknown>>
}
