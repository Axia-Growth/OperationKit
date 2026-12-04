import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionsResponse } from '@operationkit/shared'
import { api } from '../../lib/api'
import { subscribeServerMessages } from '../../hooks/useWebSocket'

/** How often the list re-reads while the tab is visible. */
export const RUNNING_WORK_POLL_MS = 30_000

/** A burst of live pings (a card moving, a bot replying) re-reads once. */
const PING_DEBOUNCE_MS = 1_500

const tabVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'

/** A runtime check, so an older server (no route) leaves the section empty instead of crashing. */
export function isSessionsResponse(v: unknown): v is SessionsResponse {
  const r = v as SessionsResponse | null
  return !!r && typeof r === 'object' && typeof r.workspace === 'string' && Array.isArray(r.sessions) && !!r.external
}

export interface RunningWorkState {
  data: SessionsResponse | null
  /** True when the last read failed (the list keeps what it had). */
  failed: boolean
  refresh: () => Promise<void>
}

/**
 * The person's sessions in ONE workspace (obj 901867), from
 * GET /api/sessions?workspace=<slug>. Null workspace = nothing is read.
 *
 * Re-reads on a poll while the tab is visible, when the tab comes back, and on
 * the live pings that mean something changed: a card update and a bot reply.
 */
export function useRunningWork(workspace: string | null): RunningWorkState {
  const [data, setData] = useState<SessionsResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const current = useRef(workspace)
  current.current = workspace

  const refresh = useCallback(async () => {
    const ws = current.current
    if (!ws) return
    try {
      const r = await api.get<unknown>(`/sessions?workspace=${encodeURIComponent(ws)}`)
      // A workspace switch while the read was in flight: drop the stale answer.
      if (current.current !== ws) return
      if (isSessionsResponse(r)) {
        setData(r)
        setFailed(false)
      } else {
        setFailed(true)
      }
    } catch {
      if (current.current === ws) setFailed(true)
    }
  }, [])

  useEffect(() => {
    setData(null)
    setFailed(false)
    if (!workspace) return
    void refresh()
    const t = setInterval(() => {
      if (tabVisible()) void refresh()
    }, RUNNING_WORK_POLL_MS)
    const onVisible = () => {
      if (tabVisible()) void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    let pending: ReturnType<typeof setTimeout> | null = null
    const off = subscribeServerMessages(msg => {
      const type = (msg as { type?: string }).type
      if (type !== 'objective_updated' && type !== 'agent_chat_unread') return
      if (pending) return
      pending = setTimeout(() => {
        pending = null
        if (tabVisible()) void refresh()
      }, PING_DEBOUNCE_MS)
    })
    return () => {
      clearInterval(t)
      if (pending) clearTimeout(pending)
      document.removeEventListener('visibilitychange', onVisible)
      off()
    }
  }, [workspace, refresh])

  return { data, failed, refresh }
}
