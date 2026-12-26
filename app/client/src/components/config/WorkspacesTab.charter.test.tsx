// @vitest-environment jsdom
/**
 * obj 904925 — the Charter section on the workspace detail card in
 * Settings > Workspaces: an admin sees three fields, saves them, and edits them.
 * A non-admin is not shown the section (the server refuses them as well).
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

const ACME = {
  slug: 'acme', name: 'Acme', short_label: 'AC', badge_color: null,
  vault_path: null, doc_read_roots: [], doc_write_roots: [], default_agent_pool: [],
  archived: false, sort_order: 0, created_at: '', updated_at: '',
  charter_owns: 'Outbound campaigns.', charter_never_touches: null, charter_source_of_truth: null,
}

const auth = { role: 'admin' }

vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [ACME], slugs: [ACME.slug], loading: false,
    refresh: vi.fn(() => Promise.resolve()),
    labelOf: (s: string) => s, shortOf: (s: string) => s,
    badgeOf: () => null, agentPoolOf: () => [],
  }),
}))

vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({ slugs: [], loading: false, labelOf: (s: string) => s }),
}))

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'operator', role: auth.role }, loading: false }),
}))

const patch = vi.fn((_path: string, body: Record<string, unknown>) => Promise.resolve({ ...ACME, ...body }))
const get = vi.fn((path: string) => {
  if (path === '/admin/workspaces') return Promise.resolve([ACME])
  if (path === '/workspaces-config') return Promise.resolve({ workspaces: {} })
  if (path.endsWith('/knowledge-folder')) return Promise.reject(new Error('not needed'))
  return Promise.resolve([])
})

vi.mock('../../lib/api', () => ({
  api: {
    get: (p: string) => get(p),
    post: vi.fn(() => Promise.resolve({})),
    patch: (p: string, body: Record<string, unknown>) => patch(p, body),
    put: vi.fn(() => Promise.resolve({})),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

import { WorkspacesTab } from './WorkspacesTab'
import { Toaster, toast } from '../ui/Toaster'

function type(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  flushSync(() => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('WorkspacesTab — workspace charter (obj 904925)', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    patch.mockClear()
    auth.role = 'admin'
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    toast.dismiss()
    root.unmount()
    container.remove()
  })

  async function openCard() {
    flushSync(() => root.render(<><WorkspacesTab /><Toaster /></>))
    await flush()
    const toggle = [...container.querySelectorAll('button[aria-expanded]')].find(b => b.textContent?.includes('Acme')) as HTMLElement
    expect(toggle).toBeTruthy()
    flushSync(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await flush()
  }
  const form = () => container.querySelector('[data-testid="charter-form-acme"]') as HTMLFormElement | null
  const field = (name: string) => form()?.querySelector(`textarea[name="${name}"]`) as HTMLTextAreaElement
  const saveButton = () => [...(form()?.querySelectorAll('button') ?? [])].find(b => b.textContent?.includes('Save charter')) as HTMLButtonElement

  it('shows an admin the three fields with the saved charter', async () => {
    await openCard()
    expect(form()).toBeTruthy()
    const text = form()?.textContent ?? ''
    expect(text).toContain('What this workspace owns')
    expect(text).toContain('What it never touches')
    expect(text).toContain('Which source wins when two disagree')
    expect(field('charter_owns').value).toBe('Outbound campaigns.')
    expect(field('charter_never_touches').value).toBe('')
    expect(saveButton().disabled).toBe(true) // nothing changed yet
  })

  it('saves an edit through the admin route and shows what the server stored', async () => {
    await openCard()
    type(field('charter_owns'), 'Outbound campaigns and lead lists.')
    type(field('charter_source_of_truth'), 'The CRM wins.')
    expect(saveButton().disabled).toBe(false)
    flushSync(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()

    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith('/admin/workspaces/acme', {
      charter_owns: 'Outbound campaigns and lead lists.',
      charter_never_touches: '',
      charter_source_of_truth: 'The CRM wins.',
    })
    expect(field('charter_owns').value).toBe('Outbound campaigns and lead lists.')
    expect(field('charter_source_of_truth').value).toBe('The CRM wins.')
    expect(saveButton().disabled).toBe(true)
    expect(document.querySelector('[data-slot="toast-region"]')?.textContent).toContain('Charter saved')
  })

  it('shows the server refusal in the form when a save fails', async () => {
    patch.mockImplementationOnce(() => Promise.reject(new Error('What this workspace owns is too long: 501 characters, the limit is 500')))
    await openCard()
    type(field('charter_owns'), 'Something new.')
    flushSync(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(form()?.textContent).toContain('the limit is 500')
    expect(field('charter_owns').value).toBe('Something new.') // the draft is kept
  })

  it('blocks Save while a field is over 500 characters', async () => {
    await openCard()
    type(field('charter_never_touches'), 'x'.repeat(501))
    expect(saveButton().disabled).toBe(true)
    expect(form()?.textContent).toContain('Keep this under 500 characters.')
  })

  it('does not show the section to a non-admin', async () => {
    auth.role = 'member'
    await openCard()
    expect(form()).toBeNull()
    expect(container.textContent).not.toContain('Save charter')
  })
})
