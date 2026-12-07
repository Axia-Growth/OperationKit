/**
 * Live "a decision left the open state" ping (obj 902546).
 *
 * The Needs you badges (top nav, each bot's row, the bot chat header) used to
 * catch up with an answer only on their next 30 s poll in OTHER tabs and
 * devices. Every place that moves a decision out of `open` (decided, withdrawn,
 * superseded, cleared as stale, routed as an FYI) calls
 * `noteDecisionsChanged(db, ids)`; the WebSocket server subscribes once and
 * broadcasts `{type: 'decisions_changed', payload: {ids, workspaces}}`, so every
 * open tab re-reads its counts at once.
 *
 * Ids and workspace slugs only, never decision text. This module imports
 * nothing heavy on purpose: `services/decisions.ts` is loaded by hundreds of
 * tests, and the listener registry keeps the WebSocket server (node-pty) out of
 * that import graph. Listeners run deferred, after the caller's transaction,
 * and a throwing listener never breaks the write that caused it.
 */
import type Database from 'better-sqlite3'

export interface DecisionsChanged {
  ids: number[]
  workspaces: string[]
}

export type DecisionsChangedListener = (e: DecisionsChanged) => void

const listeners = new Set<DecisionsChangedListener>()

export function onDecisionsChanged(fn: DecisionsChangedListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Look up the workspaces of `ids` and tell every listener. Never throws. */
export function noteDecisionsChanged(db: Database.Database, ids: readonly number[]): void {
  if (!listeners.size) return
  const clean = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))]
  if (!clean.length) return
  let workspaces: string[] = []
  try {
    const rows = db
      .prepare(`SELECT DISTINCT workspace FROM decisions WHERE id IN (${clean.map(() => '?').join(',')})`)
      .all(...clean) as { workspace: string | null }[]
    workspaces = rows.map(r => r.workspace ?? '').filter(Boolean)
  } catch {
    /* no decisions table (a bare test DB): ids alone still reach admins */
  }
  const event: DecisionsChanged = { ids: clean, workspaces }
  for (const fn of listeners) {
    setImmediate(() => {
      try {
        fn(event)
      } catch (err) {
        console.warn('[decision-live] listener failed:', err instanceof Error ? err.message : String(err))
      }
    })
  }
}
