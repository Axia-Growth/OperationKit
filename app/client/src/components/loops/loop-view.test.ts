import { describe, it, expect } from 'vitest'
import { emptyLoopCardCounts } from '@operationkit/shared'
import { requestersOf } from './loop-view'
import type { LoopFeedItem } from './loops-api'

/* obj 902222 — the pure rule behind the feed's requester filter
   (docs/design/LOOPS.md §9.2). */

function loop(p: Partial<LoopFeedItem> = {}): LoopFeedItem {
  return {
    id: 12, ref: 'L-12', url: 'https://x/loops/12', workspace: 'ops', title: 'Knowledge base update', goal: 'Memory is rebuilt',
    state: 'open', display_status: 'working', status_label: 'Working', health: 'ok', stuck_reason: null, owner_bot: 'okit-dev',
    helpers: [], requested_by: { id: 1, username: 'operator' }, origin_kind: 'chat', card_counts: emptyLoopCardCounts(), open_decisions: 0,
    latest_update: null, last_activity_at: '2026-12-04 10:00:00', last_bot_activity_at: '2026-12-03 09:00:00',
    created_at: '2026-12-01 08:00:00', updated_at: '2026-12-04 10:00:00', completed_at: null, closed_at: null, ...p,
  }
}

describe('requester filter', () => {
  it('requesters of a page, once each, by name', () => {
    expect(requestersOf([
      loop({ requested_by: { id: 2, username: 'zoe' } }),
      loop({ requested_by: { id: 1, username: 'operator' } }),
      loop({ requested_by: { id: 2, username: 'zoe' } }),
      loop({ requested_by: null, origin_kind: 'wake' }),
    ])).toEqual([{ id: 1, name: 'operator' }, { id: 2, name: 'zoe' }])
  })
})
