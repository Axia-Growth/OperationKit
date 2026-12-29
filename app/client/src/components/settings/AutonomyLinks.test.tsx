/**
 * obj 904936: the three places autonomy is set are linked together. Links only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { AUTONOMY_PLACES, AutonomyLinks, type AutonomyPlace } from './AutonomyLinks'
import { LEGACY_REDIRECTS, QUEUE_AUTOSTART_ROUTE } from '../../lib/routes'
import { SETTINGS_SECTIONS } from './settingsSections'

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

const hrefs = () => Array.from(host.querySelectorAll('a')).map(a => a.getAttribute('href'))

describe('AutonomyLinks', () => {
  it('with no current place it lists all three: Full Auto, per agent, per workspace', () => {
    flushSync(() => root.render(<MemoryRouter><AutonomyLinks /></MemoryRouter>))
    expect(hrefs()).toEqual(['/settings/full-auto', '/agents', QUEUE_AUTOSTART_ROUTE])
    expect(host.querySelector('nav')?.getAttribute('aria-label')).toBe('Autonomy settings')
  })

  it('from each place it links to exactly the other two', () => {
    for (const current of ['full-auto', 'agent', 'workspace'] as AutonomyPlace[]) {
      flushSync(() => root.unmount())
      root = createRoot(host)
      flushSync(() => root.render(<MemoryRouter><AutonomyLinks current={current} /></MemoryRouter>))
      const others = AUTONOMY_PLACES.filter(p => p.key !== current)
      expect(hrefs(), current).toEqual(others.map(p => p.to))
      expect(host.querySelector(`[data-testid="autonomy-link-${current}"]`), current).toBeNull()
      expect(host.textContent, current).toContain('two other places')
    }
  })

  it('still renders plain links where there is no router (a drawer or a panel on its own)', () => {
    flushSync(() => root.render(<AutonomyLinks current="agent" />))
    expect(hrefs()).toEqual(['/settings/full-auto', QUEUE_AUTOSTART_ROUTE])
  })

  it('a link is followed by the router, not a page reload', async () => {
    flushSync(() => root.render(
      <MemoryRouter initialEntries={['/x']}>
        <Routes>
          <Route path="/x" element={<AutonomyLinks current="workspace" />} />
          <Route path="/settings/full-auto" element={<div>full-auto-page</div>} />
        </Routes>
      </MemoryRouter>,
    ))
    flushSync(() => host.querySelector<HTMLElement>('[data-testid="autonomy-link-full-auto"]')!.click())
    await vi.waitFor(() => expect(host.textContent).toContain('full-auto-page'))
  })

  it('points at addresses that exist: a real Settings tab, and no address that only redirects', () => {
    const tabs = SETTINGS_SECTIONS.flatMap(s => s.tabs.map(t => `/settings/${t.key}`))
    expect(tabs).toContain(AUTONOMY_PLACES.find(p => p.key === 'full-auto')!.to)
    for (const p of AUTONOMY_PLACES) expect(LEGACY_REDIRECTS.map(r => r.from), p.key).not.toContain(p.to)
  })
})
