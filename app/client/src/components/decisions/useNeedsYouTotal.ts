import { useCallback, useEffect, useState } from 'react'
import {
  emptyNeedsYouParts,
  needsYouBadgeCount,
  type NeedsYouCountResponse,
  type NeedsYouPart,
  type NeedsYouParts,
  type NeedsYouRow,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { subscribeServerMessages } from '../../hooks/useWebSocket'
import { NEEDS_YOU_CHANGED_EVENT } from './DecisionQA'
import { LOOPS_CHANGED_EVENT } from '../loops/loops-api'

/**
 * obj 904952 — the ONE client hook for the Needs-you total + its three parts
 * (GET /api/needs-you/count, obj 904931). The sidebar badge, the Board
 * header, the Goals page and Notifications all call this one hook instead of
 * keeping their own query, so none of them can show a different number from
 * another (admin's 2026-12-22 design review found sidebar 6, Board 59 + 503,
 * Goals 39, Notifications 60 — four different answers to the same question).
 */
export const NEEDS_YOU_TOTAL_POLL_MS = 30_000

function normalizeWorkspace(workspace?: string | null): string | null {
  const ws = workspace?.trim()
  return ws && ws !== 'all' ? ws : null
}

function countPath(workspace: string | null, part?: NeedsYouPart | null): string {
  const params = new URLSearchParams()
  if (workspace) params.set('workspace', workspace)
  if (part) params.set('part', part)
  const q = params.toString()
  return q ? `/needs-you/count?${q}` : '/needs-you/count'
}

export interface NeedsYouTotalState {
  total: number
  /** The sidebar badge number: open decisions plus blocked / access requests only (obj 905479). */
  badge: number
  parts: NeedsYouParts
  /** False until the first read lands. */
  loaded: boolean
}

/** The total + three parts for one workspace (or every workspace the person can see). */
export function useNeedsYouTotal(workspace?: string | null, pollMs = NEEDS_YOU_TOTAL_POLL_MS): NeedsYouTotalState & { refresh: () => Promise<void> } {
  const ws = normalizeWorkspace(workspace)
  const [state, setState] = useState<NeedsYouTotalState>({ total: 0, badge: 0, parts: emptyNeedsYouParts(), loaded: false })

  const refresh = useCallback(async () => {
    try {
      const r = await api.get<NeedsYouCountResponse>(countPath(ws))
      if (!r || typeof r.total !== 'number' || !r.parts) return
      setState({ total: r.total, badge: typeof r.badge === 'number' ? r.badge : needsYouBadgeCount(r.parts), parts: r.parts, loaded: true })
    } catch {
      /* keep the last number on screen; the next tick (or event) retries */
    }
  }, [ws])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refresh()
    }, pollMs)
    const onChange = () => void refresh()
    window.addEventListener('focus', onChange)
    window.addEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
    window.addEventListener(LOOPS_CHANGED_EVENT, onChange)
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    const off = subscribeServerMessages(msg => {
      if ((msg as { type?: string }).type === 'decisions_changed') void refresh()
    })
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onChange)
      window.removeEventListener(NEEDS_YOU_CHANGED_EVENT, onChange)
      window.removeEventListener(LOOPS_CHANGED_EVENT, onChange)
      document.removeEventListener('visibilitychange', onVisible)
      off()
    }
  }, [refresh, pollMs])

  return { ...state, refresh }
}

/**
 * Exactly one part's rows — the filtered list behind a part's number. Row
 * count is always that part's own number, by construction (the server
 * builds both from the same list, obj 904931).
 */
export async function fetchNeedsYouPartRows(part: NeedsYouPart, workspace?: string | null): Promise<NeedsYouRow[]> {
  const r = await api.get<NeedsYouCountResponse>(countPath(normalizeWorkspace(workspace), part))
  return Array.isArray(r?.rows) ? r.rows : []
}
