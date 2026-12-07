// Wake-ended hook for bot memory (obj 901500): when a High Agency wake card ends
// as done, archive the oldest journal entries now rather than at the next chat
// turn. Kept apart from bot-memory.ts so the chat engine and the wake brief do
// not pull the WebSocket server into their import graph.
//
// It used to live in open-loops-hook.ts next to the "Waiting on <owner>" digest;
// obj 902226 removed the digest with the rest of the old open-loops list
// (docs/design/LOOPS.md §2.B). The loop feed is the digest now.
import { getDb } from '../../db/index.js'
import { onObjectiveEnded } from '../../ws/index.js'
import { highAgencyWakeForCard } from '../../lib/high-agency-wake-scope.js'
import { rollBotJournal } from './bot-memory.js'

let stop: (() => void) | null = null
/** Register the wake-ended hook once (index.ts, host instance only). */
export function startBotJournalRollHook(): void {
  if (stop) return
  stop = onObjectiveEnded((id, status) => {
    if (status !== 'done') return
    try {
      const wake = highAgencyWakeForCard(getDb(), id)
      if (wake) rollBotJournal(wake.slug)
    } catch { /* the next chat turn rolls it */ }
  })
}
export function stopBotJournalRollHook(): void {
  stop?.()
  stop = null
}
