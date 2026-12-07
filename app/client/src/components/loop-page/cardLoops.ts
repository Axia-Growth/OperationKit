/**
 * Which loop is a card in? (obj 902223, design §9.5 "Part of loop" chip.)
 *
 * One batched read, `GET /api/loops/by-card?ids=…`, shared by every chip on the
 * page: the card page asks for one id, a board page for every tile it shows, and
 * all asks made in the same tick go out as one request. Answers are cached for a
 * minute.
 *
 * While loops are switched off (`settings.loops_enabled`) every loops route but
 * one answers 403 `loops_disabled`. So before its first by-card read the loader
 * asks `GET /api/loops/status` (always 200 `{enabled}`, obj 902255) and makes NO
 * by-card request while that says off (or cannot be read): every chip renders
 * nothing, the board looks exactly as before, and the browser console logs no
 * 403. The answer is re-asked every few minutes. A 403/404 from by-card itself
 * (loops switched off since the probe) still quiets the loader the same way.
 */
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import type { LoopDisplayStatus, LoopState } from '../../../../shared/loops'

export interface CardLoop {
  id: number
  ref: string
  title: string
  state: LoopState
  display_status: LoopDisplayStatus
  status_label: string
}

const TTL_MS = 60_000
const OFF_MS = 5 * 60_000
const BATCH_MAX = 200
const BATCH_DELAY_MS = 25

const cache = new Map<number, { at: number; loop: CardLoop | null }>()
const waiters = new Map<number, Array<(l: CardLoop | null) => void>>()
let queued = new Set<number>()
let timer: ReturnType<typeof setTimeout> | null = null
let offUntil = 0
/** Last answer of the status probe, and until when it is trusted. */
let enabledUntil = 0
let statusInFlight: Promise<boolean> | null = null

/** The kill-switch probe (always a 200, even while loops are off). */
export const LOOPS_STATUS_PATH = '/loops/status'

/** Are loops on? One shared request; an unreadable answer counts as off (no by-card read). */
function loopsOn(): Promise<boolean> {
  if (Date.now() < enabledUntil) return Promise.resolve(true)
  if (!statusInFlight) {
    statusInFlight = api.get<{ enabled?: unknown }>(LOOPS_STATUS_PATH)
      .then(r => !!r && typeof r === 'object' && r.enabled === true)
      .catch(() => false)
      .then(on => {
        if (on) enabledUntil = Date.now() + OFF_MS
        else offUntil = Date.now() + OFF_MS
        return on
      })
      .finally(() => { statusInFlight = null })
  }
  return statusInFlight
}

function settle(id: number, loop: CardLoop | null): void {
  cache.set(id, { at: Date.now(), loop })
  for (const fn of waiters.get(id) ?? []) fn(loop)
  waiters.delete(id)
}

async function flush(): Promise<void> {
  timer = null
  const ids = [...queued]
  queued = new Set()
  if (!(await loopsOn())) {
    for (const id of ids) settle(id, null)
    return
  }
  for (let i = 0; i < ids.length; i += BATCH_MAX) {
    const chunk = ids.slice(i, i + BATCH_MAX)
    let cards: Record<string, CardLoop> = {}
    try {
      const r = await api.get<{ cards?: Record<string, CardLoop> }>(`/loops/by-card?ids=${chunk.join(',')}`)
      cards = r && typeof r.cards === 'object' && r.cards ? r.cards : {}
    } catch (err) {
      // Loops off (403) or the route missing: stop asking for a while. Anything else: no chip this time.
      const status = (err as { status?: number })?.status
      if (status === 403 || status === 404) { offUntil = Date.now() + OFF_MS; enabledUntil = 0 }
    }
    for (const id of chunk) settle(id, cards[String(id)] ?? null)
  }
}

/** The loop a card is in, or null (none, not visible, or loops switched off). */
export function loadCardLoop(cardId: number): Promise<CardLoop | null> {
  if (!Number.isSafeInteger(cardId) || cardId <= 0) return Promise.resolve(null)
  const hit = cache.get(cardId)
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.loop)
  if (Date.now() < offUntil) return Promise.resolve(null)
  return new Promise(resolve => {
    waiters.set(cardId, [...(waiters.get(cardId) ?? []), resolve])
    queued.add(cardId)
    if (!timer) timer = setTimeout(() => { void flush() }, BATCH_DELAY_MS)
  })
}

/** Forget one card's answer (after linking or unlinking it), or everything. */
export function forgetCardLoops(ids?: number[]): void {
  if (!ids) { cache.clear(); offUntil = 0; enabledUntil = 0; return }
  for (const id of ids) cache.delete(id)
}

/** The loop a card is in, for a chip; null until known and when there is none. */
export function useCardLoop(cardId: number | null | undefined): CardLoop | null {
  const [loop, setLoop] = useState<CardLoop | null>(() => {
    const hit = cardId != null ? cache.get(cardId) : undefined
    return hit ? hit.loop : null
  })
  useEffect(() => {
    if (cardId == null) { setLoop(null); return }
    let live = true
    void loadCardLoop(cardId).then(l => { if (live) setLoop(l) })
    return () => { live = false }
  }, [cardId])
  return loop
}

/** Test seam. */
export function resetCardLoopsForTest(): void {
  cache.clear()
  waiters.clear()
  queued = new Set()
  if (timer) clearTimeout(timer)
  timer = null
  offUntil = 0
  enabledUntil = 0
  statusInFlight = null
}
