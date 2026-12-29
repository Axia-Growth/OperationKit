/**
 * One open decision, several cards waiting on it (obj 902837).
 *
 * When a card or loop asks a question that is already open in its workspace
 * (`planRaise` → `merged`), nothing new reaches the person: the asking card or
 * loop is ATTACHED to the open decision here. Three things follow:
 *
 *   - the open decision does not vanish when the card that first asked it
 *     finishes or is cancelled while an attached card still waits: it moves
 *     to that card (`rehomeDecision`, called by the stale sweep), so the person
 *     answers once and the answer still has somewhere to go;
 *   - the answer is noted on every attached card (`noteAnswerOnAttached`), so
 *     the other cards can see it and a later re-ask is settled as answered;
 *   - Needs you can say how many cards share it (`attachedTargets`).
 *
 * Nothing here answers a decision.
 */
import type Database from 'better-sqlite3'
import { initDecisionRulesSchema } from '../db/schema/decision-rules.js'

export interface DecisionAttachment {
  decision_id: number
  objective_id: number | null
  loop_id: number | null
  agent_slug: string | null
  created_at: string
}

/** Attach a card / loop to an open decision. Idempotent; never attaches the decision's own card. */
export function attachToDecision(
  db: Database.Database,
  decisionId: number,
  t: { objectiveId: number | null; loopId: number | null; agentSlug?: string | null },
): boolean {
  initDecisionRulesSchema(db)
  if (t.objectiveId == null && t.loopId == null) return false
  const own = db.prepare('SELECT objective_id, loop_id FROM decisions WHERE id = ?').get(decisionId) as { objective_id: number | null; loop_id: number | null } | undefined
  if (!own) return false
  if (t.objectiveId != null && own.objective_id === t.objectiveId) return false
  if (t.objectiveId == null && own.objective_id == null && own.loop_id === t.loopId) return false
  const r = db
    .prepare('INSERT OR IGNORE INTO decision_attachments (decision_id, objective_id, loop_id, agent_slug) VALUES (?, ?, ?, ?)')
    .run(decisionId, t.objectiveId, t.objectiveId == null ? t.loopId : null, t.agentSlug ?? null)
  return r.changes > 0
}

export function attachedTargets(db: Database.Database, decisionId: number): DecisionAttachment[] {
  initDecisionRulesSchema(db)
  return db
    .prepare('SELECT decision_id, objective_id, loop_id, agent_slug, created_at FROM decision_attachments WHERE decision_id = ? ORDER BY id')
    .all(decisionId) as DecisionAttachment[]
}

/**
 * The decision's own card is finished / cancelled / gone. If an attached card
 * still waits (`isLive`), move the open decision to it (the old card becomes an
 * attachment) and return the new card id. Null = nothing to move to.
 */
export function rehomeDecision(db: Database.Database, decisionId: number, isLive: (objectiveId: number) => boolean): number | null {
  initDecisionRulesSchema(db)
  const d = db.prepare("SELECT objective_id, agent_slug FROM decisions WHERE id = ? AND state = 'open'").get(decisionId) as { objective_id: number | null; agent_slug: string | null } | undefined
  if (!d || d.objective_id == null) return null
  const cards = attachedTargets(db, decisionId).filter(a => a.objective_id != null)
  const next = cards.find(a => isLive(a.objective_id as number))
  if (!next) return null
  const to = next.objective_id as number
  const loop = db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(to) as { loop_id: number } | undefined
  const tx = db.transaction(() => {
    db.prepare("UPDATE decisions SET objective_id = ?, loop_id = ?, updated_at = datetime('now') WHERE id = ? AND state = 'open'").run(to, loop?.loop_id ?? null, decisionId)
    db.prepare('DELETE FROM decision_attachments WHERE decision_id = ? AND objective_id = ?').run(decisionId, to)
    db.prepare('INSERT OR IGNORE INTO decision_attachments (decision_id, objective_id, loop_id, agent_slug) VALUES (?, ?, NULL, ?)').run(decisionId, d.objective_id, d.agent_slug)
    db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, status) VALUES (?, 'system', NULL, ?, NULL)")
      .run(decisionId, `Card #${d.objective_id} no longer needs this answer, but card #${to} is waiting on the same question, so the decision moved there.`)
  })
  tx()
  return to
}

/** After the person answers: one line on every attached card (best effort, never throws). */
export function noteAnswerOnAttached(db: Database.Database, decisionId: number, answerLabel: string): number {
  try {
    const d = db.prepare('SELECT objective_id, workspace, question FROM decisions WHERE id = ?').get(decisionId) as { objective_id: number | null; workspace: string; question: string } | undefined
    if (!d) return 0
    let n = 0
    for (const a of attachedTargets(db, decisionId)) {
      if (a.objective_id == null) continue
      const project = (db.prepare('SELECT project FROM objectives WHERE id = ?').get(a.objective_id) as { project: string | null } | undefined)?.project || 'operationkit'
      db.prepare(
        `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata)
         VALUES (?, ?, ?, 'decision', ?, ?, ?)`,
      ).run(
        project,
        d.workspace || null,
        a.objective_id,
        `Shared decision #${decisionId} was answered: ${answerLabel}`.slice(0, 200),
        `Question: ${d.question}`.slice(0, 1000),
        JSON.stringify({ kind: 'decision_answer_shared', decision_id: decisionId, ...(d.objective_id != null ? { asked_on: d.objective_id } : {}) }),
      )
      n++
    }
    return n
  } catch (err) {
    console.warn(`[decision-attachments] could not note the answer of decision ${decisionId}:`, err instanceof Error ? err.message : String(err))
    return 0
  }
}
