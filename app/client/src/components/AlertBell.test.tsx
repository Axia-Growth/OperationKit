// @vitest-environment jsdom
/**
 * obj 900495 — notifications panel UI: Unread/All, day groups, read state,
 * empty state. Same /api/alerts calls as before (delivery is untouched).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import type { Alert } from '@operationkit/shared'
import { AlertBell, groupByDay, dayGroup } from './AlertBell'
import { byRole, cleanup, click, press, render } from '../test/render'
// test/render switches act() mode on at import; the older flushSync-based tests
// in this file run without it, so it is on only inside the UI SDK block below.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../lib/api', () => ({ api: apiMock }))

const sqlite = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19)
const mk = (id: number, ageH: number, over: Partial<Alert> = {}): Alert => ({
  id, severity: 'normal', source: 'drift-guard', title: `Alert ${id}`, message: 'm', dedup_key: null, url: null,
  email_sent_at: null, acked_at: null, acked_by: null, created_at: sqlite(new Date(Date.now() - ageH * 3_600_000)), ...over,
})

async function flush() {
  for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 0)); flushSync(() => {}) }
}

describe('notification grouping', () => {
  it('buckets by local day in Today / Yesterday / Earlier order', () => {
    const now = new Date(2026, 10, 11, 12, 0, 0)
    const at = (d: Date) => sqlite(d)
    expect(dayGroup(at(new Date(2026, 10, 11, 9)), now)).toBe('Today')
    expect(dayGroup(at(new Date(2026, 10, 10, 23)), now)).toBe('Yesterday')
    expect(dayGroup(at(new Date(2026, 10, 2)), now)).toBe('Earlier')
    // Build the alerts from the pinned `now`, never the real clock: mk() ages from Date.now(),
    // so "9 days ago" landed on Nov 10 ('Yesterday') once the real date reached Nov 19.
    const ago = (id: number, h: number) => mk(id, 0, { created_at: at(new Date(now.getTime() - h * 3_600_000)) })
    const groups = groupByDay([ago(1, 0), ago(2, 24 * 9), ago(3, 0.5)], now)
    expect(groups.map(g => g.label)).toEqual(['Today', 'Earlier'])
  })
})

describe('AlertBell panel', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    apiMock.get.mockReset(); apiMock.post.mockReset()
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  })
  afterEach(() => { flushSync(() => root.unmount()); host.remove() })

  const open = async () => {
    flushSync(() => root.render(<AlertBell />))
    await flush()
    flushSync(() => (host.querySelector('button[aria-haspopup="dialog"]') as HTMLButtonElement).click())
    await flush()
  }

  it('shows a real empty state when nothing is unread', async () => {
    apiMock.get.mockResolvedValue({ alerts: [], unacked_count: 0 })
    await open()
    expect(host.querySelector('[data-testid="notifications-empty"]')?.textContent).toContain('You’re all caught up')
    expect(host.textContent).not.toContain('Mark all read')
    expect(host.querySelector('button[aria-haspopup="dialog"]')?.getAttribute('aria-label')).toBe('Notifications')
  })

  it('unread view: unread rows, count, Mark read removes the row', async () => {
    apiMock.get.mockResolvedValue({ alerts: [mk(1, 0, { severity: 'emergency', title: 'Disk low' }), mk(2, 0)], unacked_count: 2 })
    apiMock.post.mockResolvedValue({ ok: true })
    await open()
    expect(host.querySelector('button[aria-haspopup="dialog"]')?.getAttribute('aria-label')).toBe('Notifications, 2 unread')
    const rows = host.querySelectorAll('[data-testid="notification"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].getAttribute('data-unread')).toBe('true')
    expect(rows[0].textContent).toContain('Urgent')
    expect(host.textContent).toContain('Today')
    const markRead = Array.from(rows[0].querySelectorAll('button')).find(b => b.textContent === 'Mark read')!
    flushSync(() => markRead.click())
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/alerts/1/ack')
    expect(host.querySelectorAll('[data-testid="notification"]')).toHaveLength(1)
  })

  it('All view asks for read + unread and renders read rows as read', async () => {
    apiMock.get.mockImplementation((url: string) => Promise.resolve(
      url.includes('unacked=true')
        ? { alerts: [], unacked_count: 0 }
        : { alerts: [mk(5, 30, { acked_at: sqlite(new Date()) })], unacked_count: 0 },
    ))
    await open()
    const allTab = Array.from(host.querySelectorAll('[role="tab"]')).find(t => t.textContent === 'All') as HTMLButtonElement
    flushSync(() => allTab.click())
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/alerts?limit=50')
    const row = host.querySelector('[data-testid="notification"]')!
    expect(row.getAttribute('data-unread')).toBe('false')
    expect(row.textContent).not.toContain('Mark read')
  })
})

/* obj 900819 — the panel is a UI SDK popover and the filter a ui/Tabs tablist. */
describe('AlertBell on UI SDK Popover + Tabs', () => {
  beforeEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
  afterEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false })
  beforeEach(() => {
    apiMock.get.mockReset(); apiMock.post.mockReset()
    apiMock.get.mockImplementation((url: string) => Promise.resolve(
      url.includes('unacked=true')
        ? { alerts: [mk(1, 0, { title: 'Disk low' })], unacked_count: 1 }
        : { alerts: [mk(1, 0, { title: 'Disk low' }), mk(5, 30, { acked_at: sqlite(new Date()) })], unacked_count: 1 },
    ))
    apiMock.post.mockResolvedValue({ ok: true })
  })
  afterEach(cleanup)

  const bell = () => document.querySelector('button[aria-haspopup="dialog"]') as HTMLElement
  const panel = () => document.querySelector('[data-testid="notifications-panel"]') as HTMLElement | null
  const isOpen = () => bell().getAttribute('aria-expanded') === 'true'

  it('Enter opens a named dialog, focus moves in; Escape closes and returns focus to the bell', async () => {
    await render(<AlertBell />)
    await flush()
    expect(isOpen()).toBe(false)
    bell().focus()
    await press('Enter')
    expect(isOpen()).toBe(true)
    expect(panel()!.getAttribute('role')).toBe('dialog')
    expect(panel()!.getAttribute('aria-label')).toBe('Notifications')
    expect(bell().getAttribute('aria-controls')).toBe(panel()!.id)
    await vi.waitFor(() => expect(panel()!.contains(document.activeElement)).toBe(true))
    await press('Escape')
    await vi.waitFor(() => expect(isOpen()).toBe(false))
    expect(document.activeElement).toBe(bell())
  })

  it('an outside press closes it', async () => {
    await render(<><AlertBell /><button type="button">elsewhere</button></>)
    await flush()
    await click(bell())
    expect(isOpen()).toBe(true)
    await click([...document.querySelectorAll('button')].find(b => b.textContent === 'elsewhere')!)
    await vi.waitFor(() => expect(isOpen()).toBe(false))
  })

  it('the filter is a named tablist: one tab stop, arrow keys switch Unread → All and reload', async () => {
    await render(<AlertBell />)
    await flush()
    await click(bell())
    await flush()
    const list = byRole(document.body, 'tablist')[0]
    expect(list.getAttribute('aria-label')).toBe('Filter notifications')
    const tabs = byRole(list, 'tab')
    expect(tabs.map(t => t.textContent)).toEqual(['Unread', 'All'])
    expect(tabs.filter(t => t.tabIndex === 0)).toHaveLength(1)
    const visible = () => byRole(document.body, 'tabpanel').find(p => !p.hidden)!
    expect(visible().getAttribute('aria-labelledby')).toBe(tabs[0].id)
    expect(visible().querySelectorAll('[data-testid="notification"]')).toHaveLength(1)
    tabs[0].focus()
    await press('ArrowRight')
    await flush()
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(apiMock.get).toHaveBeenCalledWith('/alerts?limit=50')
    expect(visible().getAttribute('aria-labelledby')).toBe(tabs[1].id)
    expect(visible().querySelectorAll('[data-testid="notification"]')).toHaveLength(2)
  })

  // obj 902493: the strip stayed put only on Unread. On All it collapsed to a sliver,
  // and on both it showed its own scrollbar.
  it('the Unread / All strip stays rendered at a fixed height after switching to All, and never scrolls itself', async () => {
    await render(<AlertBell />)
    await flush()
    await click(bell())
    await flush()
    const strip = () => byRole(document.body, 'tablist')[0]
    const assertStrip = () => {
      const list = strip()
      expect(panel()!.contains(list)).toBe(true)
      const tabs = byRole(list, 'tab')
      expect(tabs.map(t => t.textContent)).toEqual(['Unread', 'All'])
      for (const t of [list, ...tabs]) {
        expect(t.hidden).toBe(false)
        expect(t.closest('[hidden]')).toBeNull()
      }
      const cls = list.className.split(/\s+/)
      // Fixed height, never shrinks in the popover's flex column.
      expect(cls).toContain('h-9')
      expect(cls).toContain('shrink-0')
      // Not its own scroll container: no auto/scroll overflow on the row.
      expect(cls.filter(c => /^overflow(-[xy])?-(auto|scroll)$/.test(c))).toEqual([])
      // The list below is the part that scrolls.
      const visiblePanel = byRole(document.body, 'tabpanel').find(p => !p.hidden)!
      expect(visiblePanel.className).toContain('overflow-y-auto')
      return tabs
    }
    let tabs = assertStrip()
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    await click(tabs[1])
    await flush()
    tabs = assertStrip()
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(tabs[0].getAttribute('aria-selected')).toBe('false')
    expect(byRole(document.body, 'tabpanel').find(p => !p.hidden)!.querySelectorAll('[data-testid="notification"]')).toHaveLength(2)
  })

  it('Mark read keeps focus inside the open panel when its row goes away', async () => {
    await render(<AlertBell />)
    await flush()
    await click(bell())
    await flush()
    const markRead = [...panel()!.querySelectorAll('button')].find(b => b.textContent === 'Mark read')!
    await click(markRead)
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/alerts/1/ack')
    expect(isOpen()).toBe(true)
    expect(panel()!.contains(document.activeElement)).toBe(true)
  })
})

/* obj 902477 (audit F13) — one /api/alerts request per reason. Two bells (the
   sidebar's and the phone bar's) share Layout's one feed, and a filter change
   reads the list once (it used to call refresh() on top of the effect). */
describe('AlertBell polls /api/alerts once (obj 902477)', () => {
  beforeEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
  afterEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false })
  beforeEach(() => {
    apiMock.get.mockReset(); apiMock.post.mockReset()
    apiMock.get.mockImplementation((url: string) => Promise.resolve(
      url.includes('unacked=true')
        ? { alerts: [mk(1, 0)], unacked_count: 1 }
        : { alerts: [mk(1, 0), mk(5, 30, { acked_at: sqlite(new Date()) })], unacked_count: 1 },
    ))
  })
  afterEach(cleanup)

  const alertGets = () => apiMock.get.mock.calls.map(c => c[0] as string).filter(u => u.startsWith('/alerts'))

  it('two bells under one provider fetch once on mount and share the unread count', async () => {
    const { AlertsFeedProvider } = await import('../hooks/useAlertsFeed')
    await render(<AlertsFeedProvider><AlertBell /><AlertBell side="right" showLabel /></AlertsFeedProvider>)
    await flush()
    expect(alertGets()).toEqual(['/alerts?unacked=true&limit=50'])
    const bells = [...document.querySelectorAll('button[aria-haspopup="dialog"]')]
    expect(bells).toHaveLength(2)
    for (const b of bells) expect(b.getAttribute('aria-label')).toBe('Notifications, 1 unread')
  })

  it('a filter change is exactly one request, for the new filter', async () => {
    await render(<AlertBell />)
    await flush()
    expect(alertGets()).toEqual(['/alerts?unacked=true&limit=50'])
    await click(document.querySelector('button[aria-haspopup="dialog"]') as HTMLElement)
    await flush()
    const before = alertGets().length
    const allTab = byRole(byRole(document.body, 'tablist')[0], 'tab')[1]
    await click(allTab)
    await flush()
    expect(alertGets().slice(before)).toEqual(['/alerts?limit=50'])
  })

  it('a slow answer for the old filter does not overwrite the new one', async () => {
    let releaseUnread: (v: unknown) => void = () => {}
    let first = true
    apiMock.get.mockImplementation((url: string) => {
      if (url.includes('unacked=true') && !first) return new Promise(r => { releaseUnread = r })
      first = false
      return Promise.resolve(url.includes('unacked=true')
        ? { alerts: [mk(1, 0)], unacked_count: 1 }
        : { alerts: [mk(1, 0), mk(5, 30, { acked_at: sqlite(new Date()) })], unacked_count: 1 })
    })
    await render(<AlertBell />)
    await flush()
    await click(document.querySelector('button[aria-haspopup="dialog"]') as HTMLElement) // open: slow unread read
    await flush()
    await click(byRole(byRole(document.body, 'tablist')[0], 'tab')[1]) // All: answers at once
    await flush()
    releaseUnread({ alerts: [], unacked_count: 0 })
    await flush()
    const visible = byRole(document.body, 'tabpanel').find(p => !p.hidden)!
    expect(visible.querySelectorAll('[data-testid="notification"]')).toHaveLength(2)
  })
})

/* obj 904952 — Notifications shows the ONE shared Needs-you total + three
 * parts (GET /api/needs-you/count), the same number the sidebar, the Board
 * header and the Goals page show. This is separate from the alerts list
 * above (failed jobs, drift, low disk): it must not be confused with
 * `unacked_count`. */
describe('AlertBell shows the shared Needs-you total (obj 904952)', () => {
  beforeEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
  afterEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false })
  beforeEach(() => {
    apiMock.get.mockReset(); apiMock.post.mockReset()
    apiMock.get.mockImplementation((url: string) => Promise.resolve(
      url.startsWith('/needs-you/count')
        ? { total: 6, parts: { decisions: 2, cards: 3, goals: 1 } }
        : { alerts: [], unacked_count: 0 },
    ))
  })
  afterEach(cleanup)

  it('the panel shows the shared total and its three parts in plain words', async () => {
    await render(<AlertBell />)
    await flush()
    await click(document.querySelector('button[aria-haspopup="dialog"]') as HTMLElement)
    await flush()
    expect(document.querySelector('[data-testid="notifications-needs-you-total"]')?.textContent).toBe('6')
    expect(document.querySelector('[data-testid="notifications-needs-you-part-decisions"]')?.textContent).toContain('2')
    expect(document.querySelector('[data-testid="notifications-needs-you-part-cards"]')?.textContent).toContain('3')
    expect(document.querySelector('[data-testid="notifications-needs-you-part-goals"]')?.textContent).toContain('1')
  })

  it('"Nothing needs you" when the shared total is zero', async () => {
    apiMock.get.mockImplementation((url: string) => Promise.resolve(
      url.startsWith('/needs-you/count')
        ? { total: 0, parts: { decisions: 0, cards: 0, goals: 0 } }
        : { alerts: [], unacked_count: 0 },
    ))
    await render(<AlertBell />)
    await flush()
    await click(document.querySelector('button[aria-haspopup="dialog"]') as HTMLElement)
    await flush()
    expect(document.querySelector('[data-testid="notifications-needs-you-empty"]')?.textContent).toBe('Nothing needs you')
  })
})
