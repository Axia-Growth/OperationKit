import type { LoopFeedItem } from './loops-api'

/* Pure view rules for the loops feed (obj 902222, design §9.2). No React,
   so the tests read them directly. */

/** Distinct requesters in a page of loops, for the requester filter. */
export function requestersOf(loops: readonly LoopFeedItem[]): Array<{ id: number; name: string }> {
  const out = new Map<number, string>()
  for (const l of loops) if (l.requested_by && !out.has(l.requested_by.id)) out.set(l.requested_by.id, l.requested_by.username ?? `User ${l.requested_by.id}`)
  return [...out].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
}
