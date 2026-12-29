// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { AgentKeysSection } from './AgentKeysSection'
import { byRole, cleanup, click, press, render } from '../../test/render'
// test/render switches act() mode on at import; the older flushSync-based tests
// in this file run without it, so it is on only inside the UI SDK block below.
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const { apiMock, ApiErrorStub } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() },
  // Hoisted so a test can THROW the same class the component narrows against
  // when it turns a failed load into a sentence (obj 900303).
  ApiErrorStub: class ApiError extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  },
}))

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorStub }))

vi.mock('../../hooks/useWorkspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [{ slug: 'example' }, { slug: 'example2' }],
    labelOf: (s: string) => s,
  }),
}))

vi.mock('../ui', async () => {
  const actual = await vi.importActual<typeof import('../ui')>('../ui')
  return { ...actual, useConfirm: () => ({ confirm: vi.fn(async () => true), confirmDialog: null }) }
})

const EXISTING = {
  id: 7,
  label: 'Grok: Example',
  last4: 'AbCd',
  scopes: ['board:read', 'board:write'],
  workspaces: ['example'],
  // A key that has not been granted any connected account yet.
  connectors: [],
  created_at: '2026-10-01 10:00:00',
  last_used_at: '2026-10-04 09:30:00',
  revoked_at: null,
}

/**
 * The connector catalogue the picker offers — names only, never credentials.
 *
 * obj 900303: this used to be `{ connectors: [...] }`, an envelope the server
 * has never sent. GET /api/connectors answers with a BARE ARRAY, the component
 * read `res.connectors` off it, and this mock agreed with the component instead
 * of with the server — so a picker that was permanently blank in production had
 * a green suite. The mock now matches routes/connectors.ts, which has its own
 * test pinning the array shape.
 */
const CONNECTOR_LIST = [
  { id: 'github', name: 'GitHub' },
  { id: 'google-workspace', name: 'Google Workspace' },
]

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const b = Array.from(container.querySelectorAll('button')).find(x => x.textContent?.trim() === text)
  if (!b) throw new Error(`no button "${text}"`)
  return b as HTMLButtonElement
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('AgentKeysSection', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    apiMock.get.mockReset().mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [EXISTING] })
    apiMock.post.mockReset()
    apiMock.patch.mockReset().mockResolvedValue({ ...EXISTING, connectors: ['github'] })
    apiMock.del.mockReset().mockResolvedValue({ ok: true })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  it('lists keys with label, last4, scopes, workspaces and last used', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/auth/agent-keys')
    const text = container.textContent ?? ''
    expect(text).toContain('Grok: Example')
    expect(text).toContain('cc_live_••••AbCd')
    // obj 904933: the plain name is on the face; the raw scope stays on hover.
    expect(text).toContain('Create and edit cards')
    expect(text).not.toContain('board:write')
    expect(container.querySelector('[data-scope="board:write"]')?.getAttribute('title')).toBe('Scope: board:write')
    expect(text).toMatch(/Last used (?!never)/)
  })

  // obj 902337: agents:admin is offered, unchecked by default, with a plain warning once ticked.
  it('offers agents:admin unchecked by default and warns what it does when ticked', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    const box = Array.from(container.querySelectorAll('label')).find(l => l.querySelector('[data-scope="agents:admin"]'))!
      .querySelector('input') as HTMLInputElement
    expect(box.checked).toBe(false)
    expect(container.textContent).not.toMatch(/lets this key turn bots' self-directed wakes on, off and change their level/)
    box.click()
    await flush()
    expect(box.checked).toBe(true)
    expect(container.textContent).toMatch(/lets this key turn bots' self-directed wakes on, off and change their level/)
  })

  it('creates a labeled key with chosen scopes + workspace and shows plaintext once', async () => {
    apiMock.post.mockResolvedValue({
      ...EXISTING,
      id: 8,
      label: 'Grok: Inbox',
      last4: 'ZZ99',
      scopes: ['board:read', 'board:write', 'board:start', 'board:cancel', 'board:done', 'vault:read', 'vault:write'],
      workspaces: ['example2'],
      last_used_at: null,
      token: 'cc_live_PLAINTEXT_ONCE_ZZ99',
    })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()

    setInput(container.querySelector('#agent-key-label') as HTMLInputElement, 'Grok: Inbox')
    const doneBox = Array.from(container.querySelectorAll('label')).find(l => l.querySelector('[data-scope="board:done"]'))!
      .querySelector('input') as HTMLInputElement
    expect(doneBox.checked).toBe(false) // human signature off by default
    doneBox.click()
    button(container, 'Only some').click()
    await flush()
    button(container, 'example2').click()
    await flush()
    button(container, 'Create key').click()
    await flush()

    expect(apiMock.post).toHaveBeenCalledWith('/auth/agent-keys', {
      label: 'Grok: Inbox',
      scopes: ['board:read', 'board:write', 'board:start', 'board:cancel', 'board:done', 'vault:read', 'vault:write'],
      workspaces: ['example2'],
      // obj 900303: a new key follows its owner's access unless narrowed here.
      connectors: ['owner'],
    })
    const shown = container.querySelector('input[readonly]') as HTMLInputElement
    expect(shown.value).toBe('cc_live_PLAINTEXT_ONCE_ZZ99')
    expect(container.textContent).toMatch(/will not be shown again/)

    button(container, 'Done').click()
    await flush()
    expect(container.querySelector('input[readonly]')).toBeNull()
    expect(container.textContent).not.toContain('cc_live_PLAINTEXT_ONCE_ZZ99')
  })

  it('board:decide is off by default and warns in plain words when ticked (obj 902336)', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    const decideLabel = Array.from(container.querySelectorAll('label')).find(l => l.querySelector('[data-scope="board:decide"]'))!
    const decideBox = decideLabel.querySelector('input') as HTMLInputElement
    expect(decideBox.checked).toBe(false)
    expect(decideLabel.textContent).toContain('human')
    expect(container.querySelector('[data-testid="scope-warning-board:decide"]')).toBeNull()
    decideBox.click()
    await flush()
    const warning = container.querySelector('[data-testid="scope-warning-board:decide"]')
    expect(warning?.textContent).toMatch(/lets this key answer decisions as you/i)
    decideBox.click()
    await flush()
    expect(container.querySelector('[data-testid="scope-warning-board:decide"]')).toBeNull()
  })

  it('shows that a key holds no connected account until one is granted', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    expect(container.textContent).toContain('no connectors')
  })

  it('grants one of the owner\'s own connectors to an existing key', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'Integrations').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    button(container, 'GitHub').click()
    await flush()
    button(container, 'Save').click()
    await flush()
    expect(apiMock.patch).toHaveBeenCalledWith('/auth/agent-keys/7', { connectors: ['github'] })
  })

  // ── obj 900303 ────────────────────────────────────────────────────────────

  it('offers the real catalogue — the bare array the server actually sends', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    expect(container.textContent).toContain('GitHub')
    expect(container.textContent).toContain('Google Workspace')
    expect(container.textContent).not.toContain('No connectors available')
  })

  it('says you have none ONLY when the catalogue really is empty', async () => {
    apiMock.get.mockImplementation(async (p: string) => (p === '/connectors' ? [] : { keys: [EXISTING] }))
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    expect(container.textContent).toMatch(/have not connected any accounts yet/i)
  })

  it('reports a FAILED load as a failure, never as "you have none"', async () => {
    apiMock.get.mockImplementation(async (p: string) => {
      if (p === '/connectors') throw new ApiErrorStub(500, { error: 'Connector service is down.' }, 'boom')
      return { keys: [EXISTING] }
    })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('Connector service is down.')
    expect(container.textContent).not.toMatch(/have not connected any accounts yet/i)
    expect(container.textContent).not.toContain('No connectors available')
    expect(button(container, 'Retry')).toBeTruthy()
  })

  it('a shape it cannot read is a failure too, not an empty catalogue', async () => {
    apiMock.get.mockImplementation(async (p: string) =>
      p === '/connectors' ? { error: 'Authentication required' } : { keys: [EXISTING] })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/does not understand/i)
  })

  it('retries the catalogue load on demand', async () => {
    let fail = true
    apiMock.get.mockImplementation(async (p: string) => {
      if (p !== '/connectors') return { keys: [EXISTING] }
      if (fail) { fail = false; throw new ApiErrorStub(503, { error: 'Temporarily unavailable.' }, 'boom') }
      return CONNECTOR_LIST
    })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    button(container, 'Pick specific accounts').click()
    await flush()
    button(container, 'Retry').click()
    await flush()
    expect(container.textContent).toContain('GitHub')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('creates a key that follows the owner by default, with no ticking', async () => {
    apiMock.post.mockResolvedValue({ ...EXISTING, id: 9, label: 'Inheriting bot', connectors: ['owner'], token: 'cc_live_X' })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    setInput(container.querySelector('#agent-key-label') as HTMLInputElement, 'Inheriting bot')
    button(container, 'Create key').click()
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/auth/agent-keys', expect.objectContaining({ connectors: ['owner'] }))
  })

  it('lets the owner choose "None" instead of the inherit default', async () => {
    apiMock.post.mockResolvedValue({ ...EXISTING, id: 10, label: 'Locked bot', connectors: [], token: 'cc_live_Y' })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    setInput(container.querySelector('#agent-key-label') as HTMLInputElement, 'Locked bot')
    button(container, 'No connected accounts').click()
    await flush()
    button(container, 'Create key').click()
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/auth/agent-keys', expect.objectContaining({ connectors: [] }))
  })

  it('shows an inheriting key as following the owner, not as a list of ids', async () => {
    apiMock.get.mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [{ ...EXISTING, connectors: ['owner'] }] })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    expect(container.textContent).toContain('connectors: follows your access')
    expect(container.textContent).not.toContain('no connectors')
  })

  it('does not widen an explicitly restricted key when its owner only opens the editor', async () => {
    apiMock.get.mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [{ ...EXISTING, connectors: ['github'] }] })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'Integrations').click()
    await flush()
    button(container, 'Save').click()
    await flush()
    // Saving without changing anything re-states the SAME restriction.
    expect(apiMock.patch).toHaveBeenCalledWith('/auth/agent-keys/7', { connectors: ['github'] })
  })

  it('moves an existing restricted key to inherit only on an explicit choice', async () => {
    apiMock.get.mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [{ ...EXISTING, connectors: ['github'] }] })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'Integrations').click()
    await flush()
    button(container, 'Whatever I can use').click()
    await flush()
    button(container, 'Save').click()
    await flush()
    expect(apiMock.patch).toHaveBeenCalledWith('/auth/agent-keys/7', { connectors: ['owner'] })
  })

  it('says plainly that connectors are not Secrets', async () => {
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    button(container, 'New agent key').click()
    await flush()
    expect(container.textContent).toMatch(/Secrets/)
    expect(container.textContent).toMatch(/never more than you have right now|never exceeds your own access/i)
  })

  it('labels a migrated legacy key so its reach is visible and narrowable', async () => {
    apiMock.get.mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [{ ...EXISTING, connectors: ['*'] }] })
    flushSync(() => root.render(<AgentKeysSection />))
    await flush()
    expect(container.textContent).toContain('all connectors (legacy)')
  })

})

/* obj 900819 — the two one-of-N choices on the new-key form are radio-style
   segmented controls (UI SDK); the per-workspace / per-account chips stay
   independent aria-pressed toggles. */
describe('AgentKeysSection one-of-N choices (UI SDK segmented control)', () => {
  beforeEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
  afterEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false })
  beforeEach(() => {
    apiMock.get.mockReset().mockImplementation(async (p: string) =>
      p === '/connectors' ? CONNECTOR_LIST : { keys: [EXISTING] })
  })
  afterEach(cleanup)

  const group = (name: string) => byRole(document.body, 'radiogroup').find(g => g.getAttribute('aria-label') === name)!

  // F5 (obj 900806): Revoke is destructive, so it lives behind the row "⋯" menu.
  it('revokes a key from the row ⋯ menu', async () => {
    apiMock.del.mockReset().mockResolvedValue({ ok: true })
    await render(<AgentKeysSection />)
    await flush()
    expect(Array.from(document.querySelectorAll('button')).some(b => b.textContent?.trim() === 'Revoke')).toBe(false)
    await click(document.querySelector('[aria-label="Actions for Grok: Example"]'))
    await click(byRole(document, 'menuitem').find(i => i.textContent?.trim() === 'Revoke')!)
    await flush()
    expect(apiMock.del).toHaveBeenCalledWith('/auth/agent-keys/7')
  })

  it('workspace reach and connector reach are named radio groups driven by arrow keys', async () => {
    await render(<AgentKeysSection />)
    await flush()
    await click(button(document.body as HTMLElement, 'New agent key'))
    await flush()

    const reach = group('Workspaces this key may reach')
    const r = byRole(reach, 'radio')
    expect(r.map(x => x.textContent)).toEqual(['All my workspaces', 'Only some'])
    expect(r[0].getAttribute('aria-checked')).toBe('true')
    expect(r.filter(x => x.tabIndex === 0)).toHaveLength(1)
    r[0].focus()
    await press('ArrowRight')
    await flush()
    expect(byRole(group('Workspaces this key may reach'), 'radio')[1].getAttribute('aria-checked')).toBe('true')
    // "Only some" reveals the workspace chips — independent toggles, not radios.
    const chip = button(document.body as HTMLElement, 'example2')
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    expect(chip.getAttribute('role')).toBeNull()

    const mode = group('Connected accounts this key may use')
    const m = byRole(mode, 'radio')
    expect(m.map(x => x.textContent)).toEqual(['Whatever I can use', 'Pick specific accounts', 'No connected accounts'])
    m[0].focus()
    await press('ArrowLeft') // wraps to the last option
    await flush()
    expect(m[2].getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(m[2]) // focus survives the re-render
    await press('ArrowLeft')
    await flush()
    expect(m[1].getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(m[1])
    expect(button(document.body as HTMLElement, 'GitHub').getAttribute('aria-pressed')).toBe('false')
  })
})
