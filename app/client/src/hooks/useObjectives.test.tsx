// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { Objective } from '@operationkit/shared'
import { useObjectives } from './useObjectives'

// obj 700082 — filter-lapse regression. When an optimistic changeStatus() fails,
// the error-recovery refetch MUST carry the active workspace scope. An unscoped
// GET /objectives returns every workspace for admins, bleeding other orgs' cards
// into a single-workspace board. This proves the recovery GET is scoped.

// The container ships a PRODUCTION React build (no `act`), so we settle async
// state with microtask+macrotask flushes and force commits with flushSync.
async function flush() {
  await Promise.resolve()
  await new Promise(r => setTimeout(r, 0))
  flushSync(() => {})
  await Promise.resolve()
}

const { getMock, patchMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  patchMock: vi.fn(),
}))

vi.mock('../lib/api', () => ({
  api: {
    get: (path: string) => getMock(path),
    post: vi.fn(),
    put: vi.fn(),
    patch: (path: string, body?: unknown) => patchMock(path, body),
    del: vi.fn(),
  },
}))

// Keep the hook off any real WebSocket.
vi.mock('./useWebSocket', () => ({
  useWebSocket: () => ({
    send: vi.fn(),
    connected: false,
    state: 'disconnected' as const,
    ws: { current: null },
  }),
}))

function obj(id: number, workspace: string): Objective {
  return { id, title: `o${id}`, workspace, status: 'backlog' } as unknown as Objective
}

// Test harness: surface changeStatus so the test can invoke it.
let changeStatusRef: ((id: number, status: 'review') => Promise<unknown>) | null = null
function Harness({ workspace }: { workspace: string | string[] }) {
  const { changeStatus } = useObjectives(workspace as never)
  const ref = useRef(changeStatus)
  ref.current = changeStatus
  changeStatusRef = (id, status) => ref.current(id, status as never)
  return null
}

async function mount(workspace: string | string[]) {
  const container = document.createElement('div')
  const root = createRoot(container)
  flushSync(() => root.render(<Harness workspace={workspace} />))
  await flush()
  return root
}

beforeEach(() => {
  getMock.mockReset()
  patchMock.mockReset()
  changeStatusRef = null
})

describe('useObjectives done cards stay off the live board', () => {
  it('evicts a card from the live list when marked done', async () => {
    const working = { ...obj(7, 'example'), status: 'working' } as Objective
    getMock.mockResolvedValue([working])
    patchMock.mockResolvedValue({ ...working, status: 'done' })

    const container = document.createElement('div')
    const root = createRoot(container)
    let latest: { objectives: Objective[]; changeStatus: (id: number, status: 'done') => Promise<unknown> } | null = null
    function DoneHarness() {
      const hook = useObjectives('example')
      latest = { objectives: hook.objectives, changeStatus: hook.changeStatus as never }
      return null
    }
    flushSync(() => root.render(<DoneHarness />))
    await flush()
    expect(latest!.objectives.map(o => o.id)).toEqual([7])

    await latest!.changeStatus(7, 'done')
    await flush()
    expect(latest!.objectives.map(o => o.id)).toEqual([])
    expect(patchMock).toHaveBeenCalledWith('/objectives/7/status', { status: 'done' })
    root.unmount()
  })
})

describe('useObjectives changeStatus error recovery (obj 700082)', () => {
  it('refetches scoped to the active workspace when the status PATCH fails', async () => {
    // initial load + recovery load both resolve to a (irrelevant) list
    getMock.mockResolvedValue([obj(1, 'example2')])
    patchMock.mockRejectedValue(new Error('500'))

    await mount('example2')
    getMock.mockClear() // ignore the initial fetch; focus on the recovery fetch

    await expect(changeStatusRef!(1, 'review')).rejects.toThrow('500')
    await flush()

    // The recovery GET must be workspace-scoped, NOT a bare /objectives.
    expect(getMock).toHaveBeenCalledWith('/objectives?workspace=example2')
    expect(getMock).not.toHaveBeenCalledWith('/objectives')
  })

  it("does not append a workspace param in the 'all' view", async () => {
    getMock.mockResolvedValue([])
    patchMock.mockRejectedValue(new Error('500'))

    await mount('all')
    getMock.mockClear()

    await expect(changeStatusRef!(1, 'review')).rejects.toThrow('500')
    await flush()

    expect(getMock).toHaveBeenCalledWith('/objectives')
  })

  it('refetches with workspaces= when multiple workspaces are selected', async () => {
    getMock.mockResolvedValue([])
    patchMock.mockRejectedValue(new Error('500'))

    await mount(['example2', 'example'])
    // Initial list fetch must use the multi-select query (sorted).
    expect(getMock).toHaveBeenCalledWith('/objectives?workspaces=example,example2')
    getMock.mockClear()

    await expect(changeStatusRef!(1, 'review')).rejects.toThrow('500')
    await flush()

    expect(getMock).toHaveBeenCalledWith('/objectives?workspaces=example,example2')
    expect(getMock).not.toHaveBeenCalledWith('/objectives')
  })
})

// obj 901197: a failed main load must be its own state (the board shows "could
// not load" + Retry, never empty columns), a later done-page error must not
// replace it, and reload() must fetch again and clear it on success.
describe('useObjectives failed main load', () => {
  it('sets loadError on failure and clears it after reload succeeds', async () => {
    const working = { ...obj(9, 'example'), status: 'working' } as Objective
    getMock.mockRejectedValueOnce(new Error('HTTP 500'))
    const container = document.createElement('div')
    const root = createRoot(container)
    let latest: ReturnType<typeof useObjectives> | null = null
    function LoadHarness() {
      latest = useObjectives('example')
      return null
    }
    flushSync(() => root.render(<LoadHarness />))
    await flush()
    expect(latest!.loading).toBe(false)
    expect(latest!.loadError).toMatch(/^Could not load the board\./)
    expect(latest!.error).toBe(latest!.loadError)
    expect(latest!.objectives).toEqual([])

    // A done-page failure while the main load is down does not hide it.
    getMock.mockRejectedValueOnce(new Error('HTTP 500'))
    await latest!.loadMoreDone()
    await flush()
    expect(latest!.error).toMatch(/^Could not load the board\./)

    getMock.mockResolvedValueOnce([working])
    flushSync(() => latest!.reload())
    await flush()
    expect(latest!.loadError).toBeNull()
    expect(latest!.error).toBeNull()
    expect(latest!.objectives.map(o => o.id)).toEqual([9])
    expect(getMock).toHaveBeenLastCalledWith('/objectives?workspace=example')
    root.unmount()
  })
})

// obj 902477 (audit F13): the lazy Done / Retired pages belong to the scope they
// were requested for. A page that lands after the workspace switched is dropped
// (it used to fill the new board with the old workspace's done cards), and the
// board's auto-load running twice (StrictMode) asks for one page, not two.
describe('useObjectives lazy pages and the workspace (obj 902477)', () => {
  function mountScoped(initial: string) {
    const container = document.createElement('div')
    const root = createRoot(container)
    const view: { latest: ReturnType<typeof useObjectives> | null } = { latest: null }
    function ScopedHarness({ ws }: { ws: string }) {
      view.latest = useObjectives(ws as never)
      return null
    }
    flushSync(() => root.render(<ScopedHarness ws={initial} />))
    return { root, view, switchTo: (ws: string) => flushSync(() => root.render(<ScopedHarness ws={ws} />)) }
  }

  it('loadMoreDone discards a page that lands after the workspace changed', async () => {
    let releaseOldPage: (v: Objective[]) => void = () => {}
    getMock.mockImplementation((path: string) => {
      if (path === '/objectives?status=done&limit=50&offset=0&workspace=alpha') {
        return new Promise<Objective[]>(r => { releaseOldPage = r })
      }
      if (path.startsWith('/objectives?status=done')) return Promise.resolve([{ ...obj(21, 'beta'), status: 'done' }])
      return Promise.resolve([])
    })
    const { root, view, switchTo } = mountScoped('alpha')
    await flush()
    const pending = view.latest!.loadMoreDone()
    await flush()
    switchTo('beta')
    await flush()
    // Alpha's done page lands late.
    releaseOldPage([{ ...obj(11, 'alpha'), status: 'done' } as Objective])
    await pending
    await flush()
    expect(view.latest!.doneObjectives).toEqual([])
    expect(view.latest!.doneLoaded).toBe(false)
    expect(view.latest!.doneLoading).toBe(false)
    // Beta's own page still loads normally afterwards.
    await view.latest!.loadMoreDone()
    await flush()
    expect(view.latest!.doneObjectives.map(o => o.id)).toEqual([21])
    expect(getMock).toHaveBeenLastCalledWith('/objectives?status=done&limit=50&offset=0&workspace=beta')
    root.unmount()
  })

  it('loadMoreCancelled discards a page that lands after the workspace changed', async () => {
    let releaseOldPage: (v: Objective[]) => void = () => {}
    getMock.mockImplementation((path: string) => {
      if (path.startsWith('/objectives?status=cancelled') && path.endsWith('workspace=alpha')) {
        return new Promise<Objective[]>(r => { releaseOldPage = r })
      }
      return Promise.resolve([])
    })
    const { root, view, switchTo } = mountScoped('alpha')
    await flush()
    const pending = view.latest!.loadMoreCancelled()
    switchTo('beta')
    await flush()
    releaseOldPage([{ ...obj(12, 'alpha'), status: 'cancelled' } as Objective])
    await pending
    await flush()
    expect(view.latest!.cancelledObjectives).toEqual([])
    expect(view.latest!.cancelledLoaded).toBe(false)
    root.unmount()
  })

  it('two loadMoreDone calls before the first answers fetch one page', async () => {
    getMock.mockResolvedValue([])
    const { root, view } = mountScoped('alpha')
    await flush()
    getMock.mockClear()
    getMock.mockResolvedValue([{ ...obj(31, 'alpha'), status: 'done' }])
    const load = view.latest!.loadMoreDone
    await Promise.all([load(), load()])
    await flush()
    expect(getMock.mock.calls.filter(c => String(c[0]).includes('status=done'))).toHaveLength(1)
    expect(view.latest!.doneObjectives.map(o => o.id)).toEqual([31])
    root.unmount()
  })
})
