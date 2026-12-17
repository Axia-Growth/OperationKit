// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'

/* L-27 B4 (obj 902853): Assignments asked for a raw numeric "User ID". It is a
   person picker now: names from GET /admin/users, the id sent for the person
   picked, and rows that read "Person: <name>". */

const calls: Array<{ method: string; path: string; body?: unknown }> = []
let assignments: unknown[] = []
let usersFail = false
const USERS = [
  { id: 7, username: 'operator', email: 'operator@example.com', role: 'admin' },
  { id: 12, username: 'casey', email: null, role: 'member' },
]

vi.mock('../../lib/api', () => {
  class ApiError extends Error { status = 500; body: unknown = null }
  return {
    ApiError,
    api: {
      get: async (path: string) => {
        calls.push({ method: 'GET', path })
        if (path === '/admin/users') { if (usersFail) throw new Error('nope'); return USERS }
        if (path.startsWith('/resource-assignments')) return assignments
        return []
      },
      post: async (path: string, body: unknown) => { calls.push({ method: 'POST', path, body }); return {} },
      del: async (path: string) => { calls.push({ method: 'DELETE', path }) },
    },
  }
})
vi.mock('../../hooks/useWorkspaces', () => ({ useWorkspaces: () => ({ slugs: ['acme'], workspaces: [], loading: false }) }))
vi.mock('../../hooks/useAgents', () => ({
  useAgents: () => ({ agents: [], slugs: ['cto', 'cmo'], loading: false, refresh: async () => {}, labelOf: (s: string) => s.toUpperCase() }),
}))

const { AssignmentsTab, userLabel } = await import('./AssignmentsTab')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
async function settle() { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)) }

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  calls.length = 0
  assignments = []
  usersFail = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { flushSync(() => root.unmount()); container.remove(); document.body.innerHTML = '' })

async function mount() {
  flushSync(() => root.render(<AssignmentsTab />))
  await settle()
}
async function pick(label: string, option: string) {
  const trigger = container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`)!
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ctor = type.startsWith('pointer') ? (globalThis.PointerEvent ?? MouseEvent) : MouseEvent
    trigger.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0 }))
  }
  await settle()
  Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(o => o.textContent?.trim() === option)!.click()
  await settle()
}
const assign = async () => {
  Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Assign')!.click()
  await settle()
}

describe('userLabel', () => {
  it('is the name, with the email when it adds something', () => {
    expect(userLabel(USERS[0])).toBe('operator (operator@example.com)')
    expect(userLabel(USERS[1])).toBe('casey')
    expect(userLabel({ id: 1, username: 'a@b.co', email: 'a@b.co' })).toBe('a@b.co')
  })
})

describe('AssignmentsTab person picker', () => {
  it('does not load people until a person is needed, and never shows a User ID box', async () => {
    await mount()
    expect(calls.some(c => c.path === '/admin/users')).toBe(false)
    await pick('Scope', 'User')
    expect(calls.filter(c => c.path === '/admin/users')).toHaveLength(1)
    expect(container.textContent).not.toContain('User ID')
    expect(container.querySelector('input[type="number"]')).toBeNull()
    expect(container.querySelector('[role="combobox"][aria-label="Person"]')!.textContent).toContain('Pick a person')
  })

  it('refuses to assign with nobody picked, in plain words', async () => {
    await mount()
    await pick('Scope', 'User')
    await assign()
    expect(container.textContent).toContain('Pick a person.')
    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('sends the id of the person picked by name', async () => {
    await mount()
    await pick('Scope', 'User')
    await pick('Person', 'casey')
    await assign()
    expect(calls.find(c => c.method === 'POST')).toEqual({
      method: 'POST',
      path: '/resource-assignments',
      body: { resourceType: 'agent', resourceId: 'cto', scopeType: 'user', workspace: undefined, project: undefined, userId: 12 },
    })
  })

  it('a row scoped to a person reads by name; an unknown id falls back to the number', async () => {
    assignments = [
      { id: 1, resourceType: 'agent', resourceId: 'cto', scopeType: 'user', userId: 7, createdAt: '2026-12-01T00:00:00Z' },
      { id: 2, resourceType: 'agent', resourceId: 'cmo', scopeType: 'user', userId: 99, createdAt: '2026-12-01T00:00:00Z' },
    ]
    await mount()
    expect(container.textContent).toContain('Person: operator')
    expect(container.textContent).toContain('User #99')
  })

  it('says so when the list of people cannot be loaded', async () => {
    usersFail = true
    await mount()
    await pick('Scope', 'User')
    expect(container.textContent).toContain('The list of people could not be loaded. Try again.')
  })
})
