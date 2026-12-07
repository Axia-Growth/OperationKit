/**
 * The notifications feed behind the bell (obj 902477, audit F13).
 *
 * Layout draws TWO bells: one in the desktop sidebar and one in the phone bar.
 * CSS hides one of them, but both stay mounted, and each used to poll
 * GET /api/alerts on its own: every request went out twice. Layout now holds
 * ONE feed (`AlertsFeedProvider`) and every bell under it reads that feed. A
 * bell with no provider above it (a test, a page that renders it alone) runs
 * its own feed, exactly as before.
 *
 *   GET  /api/alerts?unacked=true&limit=50   unread
 *   GET  /api/alerts?limit=50                all (read = acked)
 *   POST /api/alerts/:id/ack                 mark read
 *   POST /api/alerts/ack-all                 mark all read
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Alert } from '@operationkit/shared'
import { api } from '../lib/api'

export const ALERTS_POLL_INTERVAL_MS = 30_000

export type AlertsFilter = 'unread' | 'all'

export interface AlertsFeed {
  filter: AlertsFilter
  alerts: Alert[]
  unreadCount: number
  loaded: boolean
  /** Re-read the current filter now (opening the panel). */
  refresh: () => Promise<void>
  /** Switch the list; the switch itself does the one fetch. */
  setFilter: (f: AlertsFilter) => void
  markRead: (id: number) => Promise<boolean>
  markAllRead: () => Promise<boolean>
}

export function alertsPath(filter: AlertsFilter): string {
  return filter === 'unread' ? '/alerts?unacked=true&limit=50' : '/alerts?limit=50'
}

/** The feed itself. `enabled = false` = no request and no timer. */
export function useAlertsFeedState(enabled = true, pollMs = ALERTS_POLL_INTERVAL_MS): AlertsFeed {
  const [filter, setFilter] = useState<AlertsFilter>('unread')
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [loaded, setLoaded] = useState(false)
  // Only the newest request may write: a slow "unread" answer that lands
  // after the person switched to "all" is dropped.
  const requestSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current
    try {
      const data = await api.get<{ alerts: Alert[]; unacked_count: number }>(alertsPath(filter))
      if (seq !== requestSeq.current) return
      setAlerts(data.alerts)
      setUnreadCount(data.unacked_count)
      setLoaded(true)
    } catch {
      // Silent — the notifications UI shouldn't surface its own failures
    }
  }, [filter])

  // Mount and every filter change: one fetch, then the poll. A filter change
  // re-runs this effect, so nothing else may fetch for it (F13: changeFilter
  // used to call refresh() as well, two requests per click).
  useEffect(() => {
    if (!enabled) return
    void refresh()
    const timer = setInterval(() => void refresh(), pollMs)
    const onVisible = () => { if (!document.hidden) void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, refresh, pollMs])

  const markRead = useCallback(async (id: number) => {
    try {
      await api.post(`/alerts/${id}/ack`)
    } catch {
      return false
    }
    requestSeq.current++ // an older read must not bring the alert back
    const at = new Date().toISOString()
    setAlerts(prev => filter === 'unread'
      ? prev.filter(a => a.id !== id)
      : prev.map(a => (a.id === id ? { ...a, acked_at: at } : a)))
    setUnreadCount(n => Math.max(0, n - 1))
    return true
  }, [filter])

  const markAllRead = useCallback(async () => {
    try {
      await api.post('/alerts/ack-all')
    } catch {
      return false
    }
    requestSeq.current++
    const at = new Date().toISOString()
    setAlerts(prev => (filter === 'unread' ? [] : prev.map(a => (a.acked_at ? a : { ...a, acked_at: at }))))
    setUnreadCount(0)
    return true
  }, [filter])

  return useMemo(
    () => ({ filter, alerts, unreadCount, loaded, refresh, setFilter, markRead, markAllRead }),
    [filter, alerts, unreadCount, loaded, refresh, markRead, markAllRead],
  )
}

const AlertsFeedContext = createContext<AlertsFeed | null>(null)

/** One feed for every bell below it. */
export function AlertsFeedProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const feed = useAlertsFeedState(enabled)
  return <AlertsFeedContext.Provider value={feed}>{children}</AlertsFeedContext.Provider>
}

/** The provider's feed, or this caller's own when there is no provider. */
export function useAlertsFeed(): AlertsFeed {
  const shared = useContext(AlertsFeedContext)
  const own = useAlertsFeedState(shared === null)
  return shared ?? own
}
