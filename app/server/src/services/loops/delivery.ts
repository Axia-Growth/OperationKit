/**
 * A loop's shipping pipelines (L-27 B6, obj 902857): for each linked card the
 * viewer can open whose pull request is merged, the three steps PR merged,
 * Public repo synced, Live on server (services/delivery-status.ts).
 *
 * Read-only. A card the viewer cannot open is left out (never counted, never
 * named), and a loop with no merged pull request answers an empty list, so the
 * loop page shows nothing.
 */
import type { Database } from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { LoopRow } from '../../../../shared/loops.js'
import { LOOP_DELIVERY_MAX_CARDS, type LoopDelivery, type LoopDeliveryCard } from '../../../../shared/delivery-status.js'
import { buildCardDelivery, type DeliveryDeps } from '../delivery-status.js'
import { visibleCardIds, type LoopViewer } from './access.js'

export async function loopDeliveryFor(db: Database, v: LoopViewer, loop: LoopRow, deps: DeliveryDeps = {}): Promise<LoopDelivery> {
  const ids = (db.prepare('SELECT objective_id FROM loop_cards WHERE loop_id = ?').all(loop.id) as Array<{ objective_id: number }>).map(r => r.objective_id)
  const visible = [...visibleCardIds(db, v, ids, loop.workspace)]
  if (visible.length === 0) return { loop_id: loop.id, cards: [], more: 0 }
  const marks = visible.map(() => '?').join(', ')
  // Cards with a pull request recorded as merged, newest first.
  const rows = db.prepare(
    `SELECT o.* FROM objectives o
      WHERE o.id IN (${marks}) AND o.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM objective_prs p WHERE p.objective_id = o.id AND p.state = 'merged')
      ORDER BY o.id DESC`,
  ).all(...visible) as Objective[]
  const cards: LoopDeliveryCard[] = []
  let more = 0
  for (const card of rows) {
    if (cards.length >= LOOP_DELIVERY_MAX_CARDS) { more += 1; continue }
    let delivery = null
    try { delivery = await buildCardDelivery(db, card, deps) } catch { delivery = null }
    // Only a change that is really merged has somewhere to ship to.
    if (delivery && delivery.steps[0]?.state === 'done') cards.push({ id: card.id, title: card.title, delivery })
  }
  return { loop_id: loop.id, cards, more }
}
