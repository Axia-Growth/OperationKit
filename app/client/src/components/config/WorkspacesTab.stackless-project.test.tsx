// @vitest-environment jsdom
/**
 * obj 901654 — Settings → Workspaces crashed ("Cannot read properties of
 * undefined (reading 'map')") when a workspace was opened whose legacy
 * workspaces.json entry had a project with no `stack`. Repo registration
 * (services/workspaces-json.ts) writes exactly that shape: { name, path }.
 */
import { describe, it, expect, vi } from 'vitest'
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

// Fictional orgs — see the note in OrgSwitcher.test.tsx.
const ACTIVE = {
  slug: 'acme', name: 'Acme', short_label: 'AC', badge_color: null,
  vault_path: null, doc_read_roots: [], doc_write_roots: [], default_agent_pool: [],
  archived: false, sort_order: 0, created_at: '', updated_at: '',
}
const ARCHIVED = { ...ACTIVE, slug: 'northwind', name: 'Northwind', short_label: 'NW', archived: true, sort_order: 1 }

const refreshWorkspaces = vi.fn(() => Promise.resolve())

vi.mock('../../hooks/useWorkspaces', () => ({
  // /api/workspaces hides archived rows — that is the whole point.
  useWorkspaces: () => ({
    workspaces: [ACTIVE], slugs: [ACTIVE.slug], loading: false,
    refresh: refreshWorkspaces,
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

const patch = vi.fn((_path: string, _body?: unknown) => Promise.resolve({ ...ARCHIVED, archived: false }))
const get = vi.fn((path: string) => {
  // The ADMIN list is the only place an archived org is visible.
  if (path === '/admin/workspaces') return Promise.resolve([ACTIVE, ARCHIVED])
  if (path === '/workspaces-config') return Promise.resolve({ workspaces: { acme: { name: 'Acme', projects: [{ name: 'site-repo', path: '/srv/site' }, null] } } })
  if (path === '/admin/workspaces/acme/repos') return Promise.resolve([{ id: 7, workspace: 'acme', name: 'db-repo', description: null, github: 'acme/db-repo', repo_path: null, docs_path: 'docs/product', docs_enabled: true, created_at: '' }])
  return Promise.resolve([])
})

vi.mock('../../lib/api', () => ({
  api: {
    get: (p: string) => get(p),
    post: vi.fn(() => Promise.resolve({})),
    patch: (p: string, b: unknown) => patch(p, b),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

import { WorkspacesTab } from './WorkspacesTab'


describe('WorkspacesTab — project with no stack (obj 901654)', () => {
  it('opens the workspace instead of crashing', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    flushSync(() => root.render(<WorkspacesTab />))
    await flush()
    const open = [...container.querySelectorAll('button')].find(b => b.getAttribute('aria-expanded') !== null)
    expect(open).toBeTruthy()
    flushSync(() => open!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await flush()
    expect(container.textContent).toContain('site-repo')
    expect(container.textContent).toContain('db-repo')
    root.unmount()
  })
})
