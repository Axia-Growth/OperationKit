// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import {
  answerFlowApproval,
  confirmFlowOutcome,
  fetchFlowNode,
  fetchFlowRun,
  fetchFlowTools,
  publishFlow,
  runFlowSelfTest,
  setFlowToolEnabled,
  updateFlowDetails,
  useFlowDetail,
  useFlows,
  type UseFlowsResult,
} from './useFlows'

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const { apiMock, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const apiMock = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
  }
  return { apiMock, ApiErrorMock }
})

vi.mock('../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))
vi.mock('./useWebSocket', () => ({
  subscribeServerMessages: vi.fn(() => () => {}),
}))

describe('useFlows & flow API helpers (lib/api.ts migration)', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    for (const fn of Object.values(apiMock)) fn.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  it('loads flows and runs via api.get, tolerating a failing runs fetch', async () => {
    apiMock.get.mockImplementation((path: string) => {
      if (path === '/flows') return Promise.resolve({ flows_enabled: true, flows: [{ id: 1, title: 'Daily Digest' }] })
      if (path === '/flows/runs?limit=200') return Promise.reject(new ApiErrorMock(500, { error: 'boom' }, 'boom'))
      return Promise.reject(new Error(`unexpected ${path}`))
    })

    let state: UseFlowsResult | null = null
    function Harness() {
      state = useFlows()
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    expect(state!.loading).toBe(false)
    expect(state!.error).toBeNull()
    expect(state!.flowsEnabled).toBe(true)
    expect(state!.flows).toHaveLength(1)
    expect(state!.runs).toEqual([])
  })

  it('runNow handles 201 success, 409 ApiError body, and network errors', async () => {
    apiMock.get.mockResolvedValue({ flows_enabled: true, flows: [], runs: [] })

    let state: UseFlowsResult | null = null
    function Harness() {
      state = useFlows()
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    apiMock.post.mockResolvedValueOnce({ ok: true, run_id: 42 })
    expect(await state!.runNow(7)).toEqual({ ok: true, reason: undefined, run_id: 42 })
    expect(apiMock.post).toHaveBeenCalledWith('/flows/7/runs', { payload: {} })

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(409, { reason: 'flows_disabled' }, 'Request failed: 409'))
    expect(await state!.runNow(7)).toEqual({ ok: false, reason: 'flows_disabled', run_id: undefined })

    apiMock.post.mockRejectedValueOnce(new Error('offline'))
    expect(await state!.runNow(7)).toEqual({ ok: false, reason: 'offline' })
  })

  it('useFlowDetail surfaces friendly workspace-access error on 403', async () => {
    apiMock.get.mockRejectedValueOnce(new ApiErrorMock(403, { error: 'forbidden' }, 'forbidden'))

    let detailError: string | null = null
    function Harness() {
      const { error } = useFlowDetail(9, 2)
      detailError = error
      return null
    }
    flushSync(() => root.render(<Harness />))
    await flush()

    expect(apiMock.get).toHaveBeenCalledWith('/flows/9?version=2')
    expect(detailError).toBe('No access to this workflow’s workspace')
  })

  it('routes helper functions through api.* with expected paths and error extraction', async () => {
    apiMock.get.mockResolvedValueOnce({ run: { id: 3 } })
    expect(await fetchFlowRun(1, 3)).toEqual({ run: { id: 3 } })
    expect(apiMock.get).toHaveBeenCalledWith('/flows/1/runs/3')

    apiMock.post.mockResolvedValueOnce({ self_test: { id: 10 } })
    expect(await runFlowSelfTest(1, { version: 2, mode: 'dry' })).toEqual({ ok: true, self_test: { id: 10 }, reason: undefined })

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(409, { reason: 'needs_approval', approvals: { required: ['send'] } }, 'conflict'))
    expect(await publishFlow(1, { version: 2, approve: [] })).toEqual({
      ok: false,
      reason: 'needs_approval',
      error: 'conflict',
      approvals: { required: ['send'] },
    })

    apiMock.post.mockResolvedValueOnce({ ok: true })
    expect(await answerFlowApproval(1, 3, { decision: 'approve' })).toEqual({ ok: true })

    apiMock.post.mockRejectedValueOnce(new ApiErrorMock(403, { error: 'owner only' }, 'owner only'))
    expect(await confirmFlowOutcome(1, 3, { node_id: 'n1', outcome: 'sent' })).toEqual({ ok: false, error: 'owner only' })

    apiMock.get.mockRejectedValueOnce(new ApiErrorMock(403, null, 'Request failed: 403'))
    await expect(fetchFlowNode(1, { nodeId: 'a/b', version: 4 })).rejects.toThrow('No access to this workflow’s workspace')
    expect(apiMock.get).toHaveBeenLastCalledWith('/flows/1/nodes/a%2Fb?version=4')

    apiMock.patch.mockResolvedValueOnce({ flow: { id: 1, title: 'Updated' } })
    expect(await updateFlowDetails(1, { notes: 'hello' })).toEqual({ ok: true, flow: { id: 1, title: 'Updated' } })

    apiMock.get.mockResolvedValueOnce({ workspace: 'main', tools: [] })
    expect(await fetchFlowTools('main')).toEqual({ ok: true, data: { workspace: 'main', tools: [] } })

    apiMock.put.mockResolvedValueOnce({ workspace: 'main', tools: [] })
    expect(await setFlowToolEnabled('main', 'mail/send', true)).toEqual({ ok: true, data: { workspace: 'main', tools: [] } })
    expect(apiMock.put).toHaveBeenCalledWith('/flows/tools/mail%2Fsend/enabled', { workspace: 'main', enabled: true })
  })
})
