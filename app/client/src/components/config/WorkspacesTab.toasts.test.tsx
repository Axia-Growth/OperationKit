// @vitest-environment jsdom
/**
 * F27 (obj 902492) — WorkspacesTab error feedback uses non-blocking ui/Toaster
 * toasts instead of window.alert().
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const ACTIVE = {
  slug: 'acme', name: 'Acme', short_label: 'AC', badge_color: null,
  vault_path: null, doc_read_roots: [], doc_write_roots: [], default_agent_pool: [],
  archived: false, sort_order: 0, created_at: '', updated_at: '',
}
const ARCHIVED = { ...ACTIVE, slug: 'northwind', name: 'Northwind', short_label: 'NW', archived: true, sort_order: 1 }

vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [ACTIVE], slugs: [ACTIVE.slug], loading: false,
    refresh: vi.fn(() => Promise.resolve()),
    labelOf: (s: string) => s, shortOf: (s: string) => s,
    badgeOf: () => null, agentPoolOf: () => [],
  }),
}))

vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({ slugs: [], loading: false, labelOf: (s: string) => s }),
}))

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: 'admin' }, loading: false }),
}))

const patch = vi.fn(() => Promise.reject(new Error('Restore blocked by server')))
const get = vi.fn((path: string) => {
  if (path === '/admin/workspaces') return Promise.resolve([ACTIVE, ARCHIVED])
  if (path === '/workspaces-config') return Promise.resolve({ workspaces: {} })
  return Promise.resolve([])
})

vi.mock('../../lib/api', () => ({
  api: {
    get: (p: string) => get(p),
    post: vi.fn(() => Promise.resolve({})),
    patch: () => patch(),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

import { WorkspacesTab } from './WorkspacesTab'
import { Toaster, toast } from '../ui/Toaster'

describe('WorkspacesTab — non-blocking toast errors (obj 902492)', () => {
  let container: HTMLElement
  let root: Root
  const alertSpy = vi.fn()

  beforeEach(() => {
    patch.mockClear()
    alertSpy.mockClear()
    vi.stubGlobal('alert', alertSpy)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    toast.dismiss()
    root.unmount()
    container.remove()
    vi.unstubAllGlobals()
  })

  it('shows an error toast and never calls window.alert when restoring fails', async () => {
    flushSync(() => root.render(<><WorkspacesTab /><Toaster /></>))
    await flush()

    const section = container.querySelector('[data-testid="archived-organizations"]') as HTMLElement
    const restore = [...section.querySelectorAll('button')].find(b => b.textContent?.includes('Restore'))
    expect(restore).toBeTruthy()
    flushSync(() => restore!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await flush()

    expect(alertSpy).not.toHaveBeenCalled()
    const region = document.querySelector('[data-slot="toast-region"]') as HTMLElement
    expect(region?.querySelector('[data-slot="toast"]')?.textContent).toContain('Restore blocked by server')
  })
})
