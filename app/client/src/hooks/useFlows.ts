import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  FlowApprovalDecision, FlowDetailResponse, FlowListResponse, FlowLiveEvent, FlowNodeInspectResponse, FlowRunDetailResponse,
  FlowRunSummary, FlowRunsResponse, FlowSelfTest, FlowSummary, FlowToolsResponse, FlowUnknownOutcomeDecision,
} from '../../../shared/flow/api'
import type { FlowApprovals } from '../../../shared/flow/types'
import { api, ApiError } from '../lib/api'
import { subscribeServerMessages } from './useWebSocket'

/** Extract a typed JSON body from an ApiError, or an empty object when none was parsed. */
function errorBody<T extends object>(e: unknown): Partial<T> {
  if (e instanceof ApiError && e.body && typeof e.body === 'object') return e.body as Partial<T>
  return {}
}

/**
 * Workflows (okflow/1) for Jobs → Workflows and the workflow rows in the Jobs
 * lanes (obj 900640, card B4). Reads GET /api/flows + GET /api/flows/runs; the
 * server enforces the workspace filter, this hook never widens it.
 */
export interface UseFlowsResult {
  flows: FlowSummary[]
  runs: FlowRunSummary[]
  /** settings.flows_enabled — the kill switch (default off). */
  flowsEnabled: boolean
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  /** POST /api/flows/:id/runs — queue a live run of the published version. */
  runNow: (flowId: number) => Promise<{ ok: boolean; reason?: string; run_id?: number }>
}

export function useFlows(): UseFlowsResult {
  const [flows, setFlows] = useState<FlowSummary[]>([])
  const [runs, setRuns] = useState<FlowRunSummary[]>([])
  const [flowsEnabled, setFlowsEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [f, r] = await Promise.all([
        api.get<FlowListResponse>('/flows'),
        api.get<FlowRunsResponse>('/flows/runs?limit=200').catch(() => null),
      ])
      setFlows(Array.isArray(f.flows) ? f.flows : [])
      setFlowsEnabled(!!f.flows_enabled)
      if (r) setRuns(Array.isArray(r.runs) ? r.runs : [])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load workflows')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    // Runs execute on the server's 2s engine tick; a light poll keeps lanes current.
    const t = setInterval(() => { void refresh() }, 15_000)
    return () => clearInterval(t)
  }, [refresh])

  const runNow = useCallback(async (flowId: number) => {
    try {
      const body = await api.post<{ ok?: boolean; reason?: string; error?: string; run_id?: number }>(
        `/flows/${flowId}/runs`,
        { payload: {} },
      )
      void refresh()
      return { ok: body.ok !== false, reason: body.reason || body.error, run_id: body.run_id }
    } catch (e) {
      if (e instanceof ApiError) {
        const body = errorBody<{ reason?: string; error?: string; run_id?: number }>(e)
        void refresh()
        return { ok: false, reason: body.reason || body.error || e.message, run_id: body.run_id }
      }
      return { ok: false, reason: e instanceof Error ? e.message : 'Run failed' }
    }
  }, [refresh])

  return { flows, runs, flowsEnabled, loading, error, refresh, runNow }
}

/** GET /api/flows/:id (definition, versions, Mermaid with last-run status, recent runs). */
export function useFlowDetail(flowId: number | null, version?: number | null) {
  const [detail, setDetail] = useState<FlowDetailResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    if (flowId == null) { setDetail(null); return }
    setLoading(true)
    try {
      const q = version != null ? `?version=${version}` : ''
      const data = await api.get<FlowDetailResponse>(`/flows/${flowId}${q}`)
      setDetail(data)
      setError(null)
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setError('No access to this workflow’s workspace')
      } else {
        setError(e instanceof Error ? e.message : 'Failed to load workflow')
      }
    } finally {
      setLoading(false)
    }
  }, [flowId, version])

  useEffect(() => { void load() }, [load])
  return { detail, error, loading, reload: load }
}

/** GET /api/flows/:id/runs/:runId (step rows + Mermaid overlay for that run). */
export async function fetchFlowRun(flowId: number, runId: number): Promise<FlowRunDetailResponse> {
  return api.get<FlowRunDetailResponse>(`/flows/${flowId}/runs/${runId}`)
}

/** POST /api/flows/:id/test — self-test one version (B5). `dry` never calls out. */
export async function runFlowSelfTest(
  flowId: number,
  args: { version: number; mode: 'dry' | 'test' },
): Promise<{ ok: boolean; self_test?: FlowSelfTest; reason?: string }> {
  try {
    const body = await api.post<{ self_test?: FlowSelfTest; reason?: string; error?: string }>(
      `/flows/${flowId}/test`,
      args,
    )
    return { ok: true, self_test: body.self_test, reason: body.reason || body.error }
  } catch (e) {
    if (e instanceof ApiError) {
      const body = errorBody<{ self_test?: FlowSelfTest; reason?: string; error?: string }>(e)
      return { ok: false, self_test: body.self_test, reason: body.reason || body.error || e.message }
    }
    return { ok: false, reason: e instanceof Error ? e.message : 'Self-test failed to start' }
  }
}

/**
 * POST /api/flows/:id/publish — owner/admin only (cookie). `approve` must name
 * exactly the version's send/spend nodes; the server records that approval.
 */
export async function publishFlow(
  flowId: number,
  args: { version: number; approve: string[]; confirm_end_condition?: true },
): Promise<{ ok: boolean; reason?: string; error?: string; approvals?: FlowApprovals }> {
  try {
    const body = await api.post<{ reason?: string; error?: string; approvals?: FlowApprovals }>(
      `/flows/${flowId}/publish`,
      args,
    )
    return { ok: true, reason: body.reason, error: body.error, approvals: body.approvals }
  } catch (e) {
    if (e instanceof ApiError) {
      const body = errorBody<{ reason?: string; error?: string; approvals?: FlowApprovals }>(e)
      return { ok: false, reason: body.reason, error: body.error || e.message, approvals: body.approvals }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Publish failed' }
  }
}

/**
 * POST /api/flows/:id/runs/:runId/approval — Approve / Reject an approval `wait`
 * (B9, §5.4). Cookie owner/admin only; anything else is a 403 from the server.
 */
export async function answerFlowApproval(
  flowId: number,
  runId: number,
  args: { decision: FlowApprovalDecision; node_id?: string; iteration?: number; note?: string },
): Promise<{ ok: boolean; error?: string }> {
  try {
    await api.post(`/flows/${flowId}/runs/${runId}/approval`, args)
    return { ok: true }
  } catch (e) {
    if (e instanceof ApiError) {
      const body = errorBody<{ error?: string; reason?: string }>(e)
      return { ok: false, error: body.error || body.reason || `HTTP ${e.status}` }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
  }
}

/** POST /api/flows/:id/runs/:runId/outcome — "unknown outcome, confirm" after a crash (B9). Cookie owner/admin only. */
export async function confirmFlowOutcome(
  flowId: number,
  runId: number,
  args: { node_id: string; outcome: FlowUnknownOutcomeDecision },
): Promise<{ ok: boolean; error?: string }> {
  try {
    await api.post(`/flows/${flowId}/runs/${runId}/outcome`, args)
    return { ok: true }
  } catch (e) {
    if (e instanceof ApiError) {
      const body = errorBody<{ error?: string; reason?: string }>(e)
      return { ok: false, error: body.error || body.reason || `HTTP ${e.status}` }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
  }
}

/**
 * Click-to-inspect (B7): one node's config, attempts and last good run. The
 * server redacts every field at read time; the side panel shows only this.
 */
export async function fetchFlowNode(
  flowId: number,
  args: { nodeId: string; runId?: number | null; version?: number | null },
): Promise<FlowNodeInspectResponse> {
  const node = encodeURIComponent(args.nodeId)
  const path = args.runId != null
    ? `/flows/${flowId}/runs/${args.runId}/nodes/${node}`
    : `/flows/${flowId}/nodes/${node}${args.version != null ? `?version=${args.version}` : ''}`
  try {
    return await api.get<FlowNodeInspectResponse>(path)
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) {
      throw new Error('No access to this workflow’s workspace')
    }
    throw e
  }
}

/**
 * Live overlay (B7): calls `onEvent` for every `flow_step` WebSocket message
 * about `flowId`, debounced so a burst (a loop writing many rows) becomes one
 * refetch. The message carries ids + status only; the caller refetches the run.
 */
export function useFlowLiveEvents(
  flowId: number | null,
  onEvent: (events: FlowLiveEvent[]) => void,
  debounceMs = 200,
): void {
  const cb = useRef(onEvent)
  cb.current = onEvent
  useEffect(() => {
    if (flowId == null) return
    let pending: FlowLiveEvent[] = []
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = subscribeServerMessages(msg => {
      if (msg.type !== 'flow_step' || msg.payload.flow_id !== flowId) return
      pending.push(msg.payload)
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        const batch = pending
        pending = []
        cb.current(batch)
      }, debounceMs)
    })
    return () => {
      unsub()
      if (timer) clearTimeout(timer)
    }
  }, [flowId, debounceMs])
}

/**
 * PATCH /api/flows/:id — edit a workflow's Notes and Tools (obj 900868). They
 * describe the workflow and are not versioned: no self-test, no re-publish.
 */
export async function updateFlowDetails(
  flowId: number,
  body: { notes?: string; tools?: string[] },
): Promise<{ ok: true; flow: FlowSummary } | { ok: false; error: string }> {
  try {
    const json = await api.patch<{ flow?: FlowSummary; error?: string }>(`/flows/${flowId}`, body)
    if (!json.flow) return { ok: false, error: json.error || 'Request failed' }
    return { ok: true, flow: json.flow }
  } catch (e) {
    if (e instanceof ApiError) {
      const errBody = errorBody<{ error?: string }>(e)
      return { ok: false, error: errBody.error || `HTTP ${e.status}` }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
  }
}

/**
 * GET /api/flows/tools?workspace= — the Tools a workflow `tool` step can call
 * (obj 900911): every okit Tool registered with the engine, and whether this
 * workspace has switched it on. Tolerates a malformed body (returns an error).
 */
export async function fetchFlowTools(workspace: string): Promise<{ ok: true; data: FlowToolsResponse } | { ok: false; error: string }> {
  try {
    const json = await api.get<Partial<FlowToolsResponse> & { error?: string }>(
      `/flows/tools?workspace=${encodeURIComponent(workspace)}`,
    )
    if (!json || !Array.isArray(json.tools)) return { ok: false, error: json?.error || 'Request failed' }
    return { ok: true, data: json as FlowToolsResponse }
  } catch (e) {
    if (e instanceof ApiError) {
      const errBody = errorBody<{ error?: string }>(e)
      return { ok: false, error: errBody.error || `HTTP ${e.status}` }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
  }
}

/** PUT /api/flows/tools/:slug/enabled — owner/admin switches a Tool on or off for one workspace. */
export async function setFlowToolEnabled(
  workspace: string,
  slug: string,
  enabled: boolean,
): Promise<{ ok: true; data: FlowToolsResponse } | { ok: false; error: string }> {
  try {
    const json = await api.put<Partial<FlowToolsResponse> & { error?: string }>(
      `/flows/tools/${encodeURIComponent(slug)}/enabled`,
      { workspace, enabled },
    )
    if (!json || !Array.isArray(json.tools)) return { ok: false, error: json?.error || 'Request failed' }
    return { ok: true, data: json as FlowToolsResponse }
  } catch (e) {
    if (e instanceof ApiError) {
      const errBody = errorBody<{ error?: string }>(e)
      return { ok: false, error: errBody.error || `HTTP ${e.status}` }
    }
    return { ok: false, error: e instanceof Error ? e.message : 'Request failed' }
  }
}
