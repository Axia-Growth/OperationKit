// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentBuilderOptions, AgentEditPayload, AgentReachSummary } from '@operationkit/shared'

/* L-27 B4 (obj 902853): the agent form (create and edit) and the live
   "What it can reach" panel. The server side (file round trip, validation,
   permissions, the reach checks) is covered in routes/agent-builder.test.ts;
   these tests cover what the person sees and what the browser sends. */

const calls: Array<{ method: string; path: string; body?: unknown }> = []
let handlers: Record<string, (body?: unknown) => unknown> = {}

vi.mock('../../lib/api', () => {
  class ApiError extends Error {
    status: number
    body: unknown
    constructor(status: number, body: unknown, message: string) { super(message); this.status = status; this.body = body }
  }
  const call = (method: string) => async (path: string, body?: unknown) => {
    calls.push({ method, path, body })
    const h = handlers[`${method} ${path}`]
    if (!h) throw new Error(`no handler for ${method} ${path}`)
    return h(body)
  }
  return { ApiError, api: { get: call('GET'), post: call('POST'), put: call('PUT'), del: call('DELETE') } }
})

import { ApiError } from '../../lib/api'
import { AgentForm } from './AgentForm'
import { AgentReachPanel } from './AgentReachPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPTIONS: AgentBuilderOptions = {
  workspaces: [{ slug: 'acme', name: 'Acme' }, { slug: 'beta', name: 'Beta' }],
  folders: ['clients', 'sales'],
  default_tools: ['search'],
}

const EDIT: AgentEditPayload = {
  slug: 'sales-helper',
  source: 'file',
  form: { name: 'Sales Helper', slug: 'sales-helper', description: 'Drafts follow ups.', avatar: 'SH', colour: 'green', instructions: 'You draft follow ups.', knowledge_folders: ['sales', 'old/archive'] },
  kept: { tools: ['search', 'read_file'], model: 'claude-opus-5', provider: null, schedules: 1, version: '2.0.0', author: null, how_to_use: true, example_prompts: 2, other_fields: ['house_rules'] },
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  calls.length = 0
  handlers = { 'GET /agent-builder/options': () => OPTIONS }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const settle = async (n = 4) => { for (let i = 0; i < n; i++) await act(async () => { await Promise.resolve() }) }
const field = (label: string) => {
  const l = [...host.querySelectorAll('label')].find(x => x.textContent?.replace('*', '').trim().startsWith(label))
  const id = l?.getAttribute('for')
  return (id ? host.querySelector(`#${CSS.escape(id)}`) : l?.querySelector('input, textarea')) as HTMLInputElement | HTMLTextAreaElement
}
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const box = (label: string) => host.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`)!
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click() }) ; await settle() }
const submit = () => [...host.querySelectorAll('button')].find(b => b.getAttribute('type') === 'submit')!

describe('AgentForm: create', () => {
  const mount = async (onSaved = vi.fn()) => {
    await act(async () => { root.render(<AgentForm mode="create" onSaved={onSaved} />) })
    await settle()
    return onSaved
  }

  it('asks for name, role, avatar, colour, instructions, workspaces, memory folders and the ID, with no file to write', async () => {
    await mount()
    for (const l of ['Name', 'Role', 'Avatar', 'Instructions', 'Another folder', 'Agent ID']) expect(field(l), l).toBeTruthy()
    expect(host.querySelectorAll('[role="radio"]').length).toBe(5)
    expect(box('Acme')).toBeTruthy()
    expect(box('sales')).toBeTruthy()
    expect(host.textContent).not.toMatch(/yaml|front matter/i)
    // Nothing to save yet.
    expect(submit().disabled).toBe(true)
  })

  it('the ID follows the name until the person types their own', async () => {
    await mount()
    await type(field('Name'), 'Sales Follow-up')
    expect(field('Agent ID').value).toBe('sales-follow-up')
    await type(field('Agent ID'), 'mine')
    await type(field('Name'), 'Something Else')
    expect(field('Agent ID').value).toBe('mine')
  })

  it('saves the form fields to the create route, then the ticked workspaces through the existing workspace access route', async () => {
    handlers['POST /agent-builder/agents'] = () => ({ slug: 'sales-follow-up', action: 'created', warnings: [] })
    handlers['PUT /agent-chat/agents/sales-follow-up/workspaces'] = () => ({})
    const onSaved = await mount()
    await type(field('Name'), 'Sales Follow-up')
    await type(field('Role'), 'Drafts follow ups.')
    await type(field('Instructions'), 'You draft follow ups. Never send.')
    await click(host.querySelector('[data-testid="agent-colour-green"]')!)
    await click(box('Acme'))
    await click(box('sales'))
    await type(field('Another folder'), '/clients/acme/')
    await click([...host.querySelectorAll('button')].find(b => b.textContent === 'Add folder')!)
    await click(submit())
    const post = calls.find(c => c.method === 'POST')!
    expect(post.body).toEqual({
      name: 'Sales Follow-up', slug: 'sales-follow-up', description: 'Drafts follow ups.', avatar: '', colour: 'green',
      instructions: 'You draft follow ups. Never send.', knowledge_folders: ['sales', 'clients/acme'],
    })
    expect(calls.find(c => c.method === 'PUT')).toEqual({ method: 'PUT', path: '/agent-chat/agents/sales-follow-up/workspaces', body: { workspaces: ['acme'] } })
    expect(onSaved).toHaveBeenCalledWith({ slug: 'sales-follow-up', action: 'created', warnings: [] })
  })

  it('no workspace ticked = no workspace call at all', async () => {
    handlers['POST /agent-builder/agents'] = () => ({ slug: 'a', action: 'created', warnings: [] })
    await mount()
    await type(field('Name'), 'A')
    await type(field('Instructions'), 'Help.')
    await click(submit())
    expect(calls.filter(c => c.method === 'PUT')).toEqual([])
  })

  it('shows each validation problem in plain words next to its field, and saves nothing else', async () => {
    handlers['POST /agent-builder/agents'] = () => {
      throw new ApiError(400, { error: 'x', problems: [
        { field: 'slug', message: 'The agent ID "Bad ID" can only use lowercase letters, numbers and hyphens.' },
        { field: 'instructions', message: 'The instructions look like they contain a password or key. Remove it and save again.' },
        { field: 'file', message: 'Something else is wrong.' },
      ] }, 'x')
    }
    const onSaved = await mount()
    await type(field('Name'), 'Bad')
    await type(field('Instructions'), 'key: sk-...')
    await click(box('Acme'))
    await click(submit())
    expect(host.textContent).toContain('Some fields need fixing. Nothing was saved.')
    expect(host.textContent).toContain('can only use lowercase letters, numbers and hyphens')
    expect(host.textContent).toContain('look like they contain a password or key')
    expect(host.querySelector('[data-testid="agent-form-problems"]')!.textContent).toContain('Something else is wrong.')
    expect(calls.filter(c => c.method === 'PUT')).toEqual([])
    expect(onSaved).not.toHaveBeenCalled()
  })
})

describe('AgentForm: edit', () => {
  const mount = async (access: { mode: string; workspaces: string[] }, props: Partial<Parameters<typeof AgentForm>[0]> = {}) => {
    handlers['GET /agent-builder/agents/sales-helper'] = () => EDIT
    handlers['GET /agent-chat/agents/sales-helper/workspaces'] = () => ({ access })
    const onSaved = vi.fn()
    await act(async () => { root.render(<AgentForm mode="edit" slug="sales-helper" onSaved={onSaved} {...props} />) })
    await settle()
    return onSaved
  }

  it('opens an existing agent with its fields filled in, keeps a folder the install no longer lists, and says what it keeps', async () => {
    await mount({ mode: 'restricted', workspaces: ['acme'] })
    expect(field('Name').value).toBe('Sales Helper')
    expect(field('Role').value).toBe('Drafts follow ups.')
    expect(field('Instructions').value).toBe('You draft follow ups.')
    expect(host.querySelector('[data-testid="agent-colour-green"]')!.getAttribute('aria-checked')).toBe('true')
    expect(box('old/archive').checked).toBe(true)
    expect(box('Acme').checked).toBe(true)
    expect(box('Beta').checked).toBe(false)
    // The ID cannot be changed after creation.
    expect(field('Agent ID')).toBeFalsy()
    const kept = host.querySelector('[data-testid="agent-form-kept"]')!.textContent!
    for (const t of ['2 tools', 'model claude-opus-5', '1 schedule', '2 example prompts', 'version 2.0.0', '"house_rules"']) expect(kept).toContain(t)
  })

  it('saves the profile to the update route; the workspace route is called only when the list changed', async () => {
    handlers['PUT /agent-builder/agents/sales-helper'] = () => ({ slug: 'sales-helper', action: 'updated', warnings: [] })
    handlers['PUT /agent-chat/agents/sales-helper/workspaces'] = () => ({})
    const onSaved = await mount({ mode: 'restricted', workspaces: ['acme'] })
    await type(field('Instructions'), 'You draft follow ups. Keep them short.')
    await click(submit())
    expect(calls.filter(c => c.method === 'PUT').map(c => c.path)).toEqual(['/agent-builder/agents/sales-helper'])
    expect((calls.find(c => c.method === 'PUT')!.body as { instructions: string }).instructions).toBe('You draft follow ups. Keep them short.')
    expect(host.textContent).toContain('Saved.')
    expect(onSaved).toHaveBeenCalledTimes(1)
    await click(box('Beta'))
    await click(submit())
    expect(calls.filter(c => c.method === 'PUT').at(-1)).toEqual({ method: 'PUT', path: '/agent-chat/agents/sales-helper/workspaces', body: { workspaces: ['acme', 'beta'] } })
  })

  it('an agent with no workspace list is never narrowed from the form: it links to Workspace access instead', async () => {
    handlers['PUT /agent-builder/agents/sales-helper'] = () => ({ slug: 'sales-helper', action: 'updated', warnings: [] })
    const open = vi.fn()
    await mount({ mode: 'unrestricted', workspaces: [] }, { onOpenWorkspaceAccess: open })
    expect(box('Acme')).toBeNull()
    expect(host.querySelector('[data-testid="agent-form-workspaces"]')!.textContent).toContain('it can work in every workspace')
    await click([...host.querySelectorAll('button')].find(b => b.textContent === 'Open Workspace access')!)
    expect(open).toHaveBeenCalled()
    await click(submit())
    expect(calls.filter(c => c.path.endsWith('/workspaces') && c.method === 'PUT')).toEqual([])
  })

  it('a built-in agent says that saving makes this install its own copy', async () => {
    handlers['GET /agent-builder/agents/sales-helper'] = () => ({ ...EDIT, source: 'builtin' })
    handlers['GET /agent-chat/agents/sales-helper/workspaces'] = () => ({ access: { mode: 'restricted', workspaces: [] } })
    await act(async () => { root.render(<AgentForm mode="edit" slug="sales-helper" onSaved={() => {}} />) })
    await settle()
    expect(host.textContent).toContain('This agent ships with the app. Saving makes your own copy of it')
  })

  it('says so when the agent cannot be opened (a member, or an agent that is gone)', async () => {
    handlers['GET /agent-builder/agents/sales-helper'] = () => { throw new ApiError(403, {}, 'Only an admin can do this.') }
    handlers['GET /agent-chat/agents/sales-helper/workspaces'] = () => ({ access: { mode: 'restricted', workspaces: [] } })
    await act(async () => { root.render(<AgentForm mode="edit" slug="sales-helper" onSaved={() => {}} />) })
    await settle()
    expect(host.querySelector('[data-testid="agent-form"]')).toBeNull()
    expect(host.textContent).toContain('Only an admin can do this.')
  })
})

describe('AgentReachPanel', () => {
  const SUMMARY: AgentReachSummary = {
    slug: 'sales-helper',
    workspace: 'acme',
    workspace_options: [{ slug: 'acme', name: 'Acme' }, { slug: 'beta', name: 'Beta' }],
    checked_at: '2026-12-11T08:00:00Z',
    sections: [
      { key: 'workspaces', title: 'Workspaces', status: 'ok', summary: 'It can work in 2 workspaces.', items: [{ label: 'Acme', status: 'ok', detail: '' }], fix: { label: 'Change workspaces', tab: 'workspaces' } },
      { key: 'accounts', title: 'Connected accounts', status: 'not_set', summary: 'No account is connected.', items: [], fix: { label: 'Connect an account', href: '/settings/integrations' } },
      { key: 'mcp', title: 'MCP tools', status: 'missing', summary: 'One server is not answering.', items: [{ label: 'Linear', status: 'missing', detail: 'Not connected' }], fix: { label: 'Open integrations', href: '/settings/integrations' } },
      { key: 'secrets', title: 'Workspace secrets', status: 'ok', summary: 'It may use 1 secret.', items: [{ label: 'STRIPE_TEST_KEY', status: 'ok', detail: 'api.stripe.com' }], fix: { label: 'Change secret access', tab: 'secrets' } },
      { key: 'memory', title: 'Memory folders', status: 'ok', summary: 'It can read and write 1 folder.', items: [{ label: 'sales', status: 'ok', detail: '' }], fix: { label: 'Change folders', tab: 'profile' } },
    ],
  }
  const section = (key: string) => host.querySelector(`[data-testid="reach-section-${key}"]`)!

  it('shows the five sections, each with its live status in words and the place it is fixed', async () => {
    handlers['GET /agent-builder/agents/sales-helper/reach'] = () => SUMMARY
    const openTab = vi.fn()
    await act(async () => { root.render(<MemoryRouter><AgentReachPanel slug="sales-helper" agentName="Sales Helper" onOpenTab={openTab} /></MemoryRouter>) })
    await settle()
    expect([...host.querySelectorAll('h5')].map(h => h.textContent)).toEqual(['Workspaces', 'Connected accounts', 'MCP tools', 'Workspace secrets', 'Memory folders'])
    expect(section('workspaces').getAttribute('data-status')).toBe('ok')
    expect(section('workspaces').textContent).toContain('OK')
    expect(section('accounts').textContent).toContain('Not set')
    expect(section('mcp').textContent).toContain('Missing')
    // A fix inside the drawer switches tab; a fix elsewhere is a link to that page.
    await click([...section('secrets').querySelectorAll('button')].find(b => b.textContent === 'Change secret access')!)
    expect(openTab).toHaveBeenCalledWith('secrets')
    expect(section('accounts').querySelector('a')!.getAttribute('href')).toBe('/settings/integrations')
    // Names only.
    expect(section('secrets').textContent).toContain('STRIPE_TEST_KEY')
    expect(host.textContent).toContain('Secrets are shown by name only.')
  })

  it('re-checks in the workspace the person picks, and on Check again', async () => {
    handlers['GET /agent-builder/agents/sales-helper/reach'] = () => SUMMARY
    handlers['GET /agent-builder/agents/sales-helper/reach?workspace=beta'] = () => ({ ...SUMMARY, workspace: 'beta' })
    await act(async () => { root.render(<MemoryRouter><AgentReachPanel slug="sales-helper" agentName="Sales Helper" /></MemoryRouter>) })
    await settle()
    const before = calls.length
    await click([...host.querySelectorAll('button')].find(b => b.textContent?.includes('Check again'))!)
    expect(calls.length).toBe(before + 1)
    // It only reads: every call is a GET.
    expect(calls.every(c => c.method === 'GET')).toBe(true)
  })

  it('a failed check says so and shows no statuses (never a stale or guessed OK)', async () => {
    handlers['GET /agent-builder/agents/sales-helper/reach'] = () => { throw new Error('The server did not answer.') }
    await act(async () => { root.render(<MemoryRouter><AgentReachPanel slug="sales-helper" agentName="Sales Helper" /></MemoryRouter>) })
    await settle()
    expect(host.textContent).toContain('The server did not answer.')
    expect(host.querySelectorAll('[data-testid^="reach-section-"]').length).toBe(0)
  })
})
