// @vitest-environment jsdom
/**
 * obj 902160 — Settings > Workspaces shows an admin the knowledge folder a
 * card session in this workspace actually reaches, warns when a stored
 * vault_path/doc root does not exist on this server, and offers a one-click
 * reset to the default folder.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const ACME = {
  slug: 'acme', name: 'Acme', short_label: 'AC', badge_color: null,
  vault_path: '/home/operator/second-brain/workspaces/acme', doc_read_roots: [], doc_write_roots: [],
  default_agent_pool: [], archived: false, sort_order: 0, created_at: '', updated_at: '',
}

const DUAL = {
  slug: 'dualws', name: 'Dual Co', short_label: 'DC', badge_color: null,
  vault_path: '/home/operator/second-brain/workspaces/dualws', doc_read_roots: [], doc_write_roots: [],
  default_agent_pool: [], archived: false, sort_order: 0, created_at: '', updated_at: '',
}

let activeWs = ACME

vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [activeWs], slugs: [activeWs.slug], loading: false, refresh: vi.fn(() => Promise.resolve()),
    labelOf: (s: string) => s, shortOf: (s: string) => s, badgeOf: () => null, agentPoolOf: () => [],
  }),
}))
vi.mock('../../hooks/useAgents', () => ({ useAgents: () => ({ slugs: [], loading: false, labelOf: (s: string) => s }) }))
vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1, username: 'owner', role: 'admin' }, loading: false }),
}))
vi.mock('../ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui')>()),
  useConfirm: () => ({ confirm: () => Promise.resolve(true), confirmDialog: null }),
}))

const patch = vi.fn((_p: string, _b: unknown) => Promise.resolve({}))
vi.mock('../../lib/api', () => ({
  api: {
    get: (p: string) => {
      if (p === '/admin/workspaces') return Promise.resolve([activeWs])
      if (p === '/workspaces-config') return Promise.resolve({ workspaces: {} })
      if (p === `/admin/workspaces/${activeWs.slug}/repos`) return Promise.resolve([])
      if (p === '/admin/workspaces/acme/knowledge-folder') {
        return Promise.resolve({
          vault_path: ACME.vault_path,
          doc_read_roots: [],
          doc_write_roots: [],
          effective_path: '/home/operator/second-brain/workspaces/acme',
          effective_path_exists: true,
          effective_path_markdown_count: null,
          default_path: '/home/operator/second-brain/workspaces/acme',
          default_path_exists: true,
          default_path_markdown_count: null,
          using_default: true,
          dual_folders_exist: false,
          missing_stored_paths: [ACME.vault_path],
        })
      }
      if (p === '/admin/workspaces/dualws/knowledge-folder') {
        return Promise.resolve({
          vault_path: DUAL.vault_path,
          doc_read_roots: [],
          doc_write_roots: [],
          effective_path: DUAL.vault_path,
          effective_path_exists: true,
          effective_path_markdown_count: 1,
          default_path: '/home/operator/second-brain/workspaces/dualws',
          default_path_exists: true,
          default_path_markdown_count: 7,
          using_default: false,
          dual_folders_exist: true,
          missing_stored_paths: [],
        })
      }
      return Promise.resolve([])
    },
    post: vi.fn(() => Promise.resolve({})),
    patch: (p: string, b: unknown) => patch(p, b),
    put: vi.fn(() => Promise.resolve({})),
    del: vi.fn(() => Promise.resolve({})),
  },
}))

import { WorkspacesTab } from './WorkspacesTab'

describe('WorkspacesTab — knowledge folder (obj 902160)', () => {
  beforeEach(() => { patch.mockClear(); activeWs = ACME })
  afterEach(async () => { const { cleanup } = await import('../../test/render'); await cleanup() })

  it('shows the effective folder, warns on the missing stored path, and resets to default', async () => {
    const { render, click } = await import('../../test/render')
    const { container } = await render(<WorkspacesTab />)
    const expand = Array.from(container.querySelectorAll('button[aria-expanded]')).find(b => b.textContent?.includes('Acme'))
    await click(expand ?? null)

    expect(container.textContent).toContain('/home/operator/second-brain/workspaces/acme')
    expect(container.textContent).toContain('does not exist on this server')
    expect(container.textContent).toContain(ACME.vault_path)

    const resetBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Reset to default')
    expect(resetBtn).toBeTruthy()
    await click(resetBtn!)

    expect(patch).toHaveBeenCalledWith('/admin/workspaces/acme', { vault_path: null, doc_read_roots: [], doc_write_roots: [] })
  })

  it('warns when a stored folder and the default folder both exist and differ, showing both paths with counts (obj 902160 follow-up)', async () => {
    activeWs = DUAL
    const { render, click } = await import('../../test/render')
    const { container } = await render(<WorkspacesTab />)
    const expand = Array.from(container.querySelectorAll('button[aria-expanded]')).find(b => b.textContent?.includes('Dual Co'))
    await click(expand ?? null)

    expect(container.textContent).toContain('Two knowledge folders exist for this workspace')
    expect(container.textContent).toContain(DUAL.vault_path)
    expect(container.textContent).toContain('/home/operator/second-brain/workspaces/dualws')
    expect(container.textContent).toContain('1 markdown file(s)')
    expect(container.textContent).toContain('7 markdown file(s)')
    // No "missing" alarm here — both folders exist, this is the dual-folder case.
    expect(container.textContent).not.toContain('does not exist on this server')

    const resetBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Reset to default')
    expect(resetBtn).toBeTruthy()
    await click(resetBtn!)
    expect(patch).toHaveBeenCalledWith('/admin/workspaces/dualws', { vault_path: null, doc_read_roots: [], doc_write_roots: [] })
  })
})
