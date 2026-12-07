// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { ThreadTimeline as ThreadTimelineData } from '@operationkit/shared'

/* obj 902477 (audit F13) — ThreadTimeline races.
   1. A timeline fetch for the previous objective that lands after the viewer
      switched must be dropped: it used to overwrite the new objective's thread
      (and its in-flight flag blocked the new objective's first fetch).
   2. When the live stream dies and the 2s poll takes over, the 10s safety poll
      that belonged to the stream must stop; it used to run on until unmount. */

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }))
vi.mock('../lib/api', () => ({ api: { get: (p: string) => getMock(p) } }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

async function flush() {
  for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

const timeline = (text: string): ThreadTimelineData => ({
  total: 1, status: 'done', session_id: 's',
  segments: [{ type: 'divider', index: 0, text, timestamp: '2026-12-06 10:00:00' }],
})

let root: Root
let host: HTMLDivElement

async function renderTimeline(objectiveId: number, status = 'done') {
  const { ThreadTimeline } = await import('./ThreadTimeline')
  const ref = { current: host }
  flushSync(() => root.render(<ThreadTimeline objectiveId={objectiveId} status={status} scrollContainerRef={ref} />))
}

beforeEach(() => {
  getMock.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  root.unmount()
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ThreadTimeline on an objective switch (obj 902477)', () => {
  it('ignores a stale response for the previous objective', async () => {
    let releaseOld: (v: unknown) => void = () => {}
    getMock.mockImplementation((path: string) => {
      if (path.startsWith('/objectives/1/')) return new Promise(r => { releaseOld = r })
      if (path.startsWith('/objectives/2/')) return Promise.resolve(timeline('thread of card two'))
      return Promise.reject(new Error(`unexpected ${path}`))
    })
    await renderTimeline(1)
    await flush()
    await renderTimeline(2)
    await flush()
    // Card 2's first fetch went out even though card 1's was still in flight.
    expect(getMock.mock.calls.map(c => c[0])).toContain('/objectives/2/output?view=timeline&known=0')
    expect(host.textContent).toContain('thread of card two')
    // Card 1's answer finally lands: it must not replace card 2's thread.
    releaseOld(timeline('thread of card one'))
    await flush()
    expect(host.textContent).toContain('thread of card two')
    expect(host.textContent).not.toContain('thread of card one')
  })
})

describe('ThreadTimeline stream fallback (obj 902477)', () => {
  it('stops the 10s safety poll when the stream closes and the 2s poll takes over', async () => {
    getMock.mockResolvedValue({ unchanged: true, total: 0, status: 'working', session_id: 's' })
    class FakeEventSource {
      static CLOSED = 2
      static last: FakeEventSource | null = null
      readyState = 0
      onerror: (() => void) | null = null
      closed = false
      constructor() { FakeEventSource.last = this }
      addEventListener() {}
      close() { this.closed = true }
    }
    vi.stubGlobal('EventSource', FakeEventSource)
    const timers = new Map<number, number>() // interval id -> delay
    const cleared = new Set<number>()
    const realSet = window.setInterval.bind(window)
    const realClear = window.clearInterval.bind(window)
    vi.spyOn(window, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      const id = realSet(() => {}, 1_000_000) as unknown as number // never fires in the test
      timers.set(id, ms ?? 0)
      void fn
      return id
    }) as typeof window.setInterval)
    vi.spyOn(window, 'clearInterval').mockImplementation(((id?: number) => {
      if (id !== undefined) cleared.add(id)
      realClear(id)
    }) as typeof window.clearInterval)

    await renderTimeline(7, 'working')
    await flush()
    const safety = [...timers].find(([, ms]) => ms === 10_000)?.[0]
    expect(safety).toBeDefined()
    expect(cleared.has(safety!)).toBe(false)

    // The browser gives up on the stream.
    const es = FakeEventSource.last!
    es.readyState = FakeEventSource.CLOSED
    es.onerror?.()
    expect(es.closed).toBe(true)
    expect(cleared.has(safety!)).toBe(true)
    const live = [...timers].filter(([id]) => !cleared.has(id)).map(([, ms]) => ms)
    expect(live).toEqual([2000])
  })
})
