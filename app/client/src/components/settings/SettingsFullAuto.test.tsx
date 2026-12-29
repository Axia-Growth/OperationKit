// @vitest-environment jsdom
//
// Settings → Full Auto (obj 901865): one switch per bot per workspace, off by
// default; a toggle PUTs that ONE bot in that ONE workspace; "Turn on for all
// bots in this workspace" POSTs the bulk action for that workspace only and a
// bot can be turned off alone afterwards; disabled when the server says the
// caller may not manage it; "no merge grant" shown; ships-off and
// not-Full-access copy shown; every hard stop listed. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { SettingsFullAuto, type FullAutoBot, type FullAutoState, type FullAutoWorkspace } from './SettingsFullAuto'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    await Promise.resolve()
  }
}

const { store, apiMock, ApiErrorMock } = vi.hoisted(() => {
  class ApiErrorMock extends Error {
    constructor(public status: number, public body: unknown, message: string) {
      super(message)
    }
  }
  const store: { state: unknown } = { state: null }
  const apiMock = {
    get: vi.fn(() => Promise.resolve(structuredClone(store.state))),
    put: vi.fn(),
    post: vi.fn(),
  }
  return { store, apiMock, ApiErrorMock }
})

vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: ApiErrorMock }))

const BOT = (slug: string, over: Partial<FullAutoBot> = {}): FullAutoBot => ({
  slug,
  name: slug.toUpperCase(),
  enabled: false,
  in_workspace: true,
  updated_at: null,
  updated_by: null,
  merge_grants: [],
  merge_note: 'No merge grant for this bot here.',
  ...over,
})

const WS = (workspace: string, bots: FullAutoBot[], over: Partial<FullAutoWorkspace> = {}): FullAutoWorkspace => ({
  workspace,
  name: workspace.toUpperCase(),
  bots,
  on_count: bots.filter(b => b.enabled && b.in_workspace).length,
  audit: [],
  ...over,
})

const HARD_STOPS = [
  { key: 'money', label: 'Move money, pay, or submit bank or payment details' },
  { key: 'reserved_pr', label: 'Merge a reserved pull request (PR 645)' },
  { key: 'production_issue', label: 'Merge or deploy a production-issue fix' },
]

function stateWith(workspaces: FullAutoWorkspace[], can_manage = true): FullAutoState {
  return {
    label: 'Full Auto',
    workspaces,
    can_manage,
    hard_stops: HARD_STOPS,
    copy: {
      not_full_access: 'Full Auto is not Full access: Full access gives one bot extra tools.',
      ships_off: 'Off by default. Turning it on does not switch on install-wide auto-merge, auto-deploy, the code-health job or the knowledge curator, and it never deploys.',
    },
  }
}

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  apiMock.get.mockClear()
  apiMock.put.mockReset()
  apiMock.post.mockReset()
})

afterEach(() => {
  root.unmount()
  host.remove()
})

const switches = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button[role="switch"]'))

const allOnButton = (ws: string) => host.querySelector<HTMLButtonElement>(`[data-testid="full-auto-all-on-${ws}"]`)!
const checked = () => switches().map(b => [b.getAttribute('aria-label'), b.getAttribute('aria-checked')])

describe('SettingsFullAuto', () => {
  it('shows every bot off in every workspace by default, with the ships-off and not-Full-access copy and the hard stops', async () => {
    store.state = stateWith([WS('operationkit', [BOT('dev'), BOT('sales')]), WS('your-org', [BOT('dev')])])
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/admin/full-auto')
    expect(checked()).toEqual([
      ['Full Auto for DEV in OPERATIONKIT', 'false'],
      ['Full Auto for SALES in OPERATIONKIT', 'false'],
      ['Full Auto for DEV in YOUR-ORG', 'false'],
    ])
    expect(allOnButton('operationkit').textContent).toContain('Turn on for all bots in this workspace')
    expect(host.querySelector('[data-testid="full-auto-ships-off"]')?.textContent).toContain('Off by default')
    expect(host.querySelector('[data-testid="full-auto-ships-off"]')?.textContent).toContain('never deploys')
    expect(host.querySelector('[data-testid="full-auto-not-full-access"]')?.textContent).toContain('not Full access')
    for (const h of HARD_STOPS) expect(host.textContent).toContain(h.label)
  })

  it('switching one bot PUTs only that bot in that workspace', async () => {
    store.state = stateWith([WS('operationkit', [BOT('dev'), BOT('sales')]), WS('your-org', [BOT('dev')])])
    apiMock.put.mockResolvedValue(stateWith([WS('operationkit', [BOT('dev', { enabled: true }), BOT('sales')]), WS('your-org', [BOT('dev')])]))
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    switches()[0].click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    expect(apiMock.put).toHaveBeenCalledWith('/admin/full-auto/operationkit/bots/dev', { enabled: true })
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(checked().map(c => c[1])).toEqual(['true', 'false', 'false'])
  })

  it('"Turn on for all bots in this workspace" POSTs that workspace only; a bot can then be turned off alone', async () => {
    store.state = stateWith([WS('operationkit', [BOT('dev'), BOT('sales')]), WS('your-org', [BOT('dev')])])
    apiMock.post.mockResolvedValue(stateWith([WS('operationkit', [BOT('dev', { enabled: true }), BOT('sales', { enabled: true })]), WS('your-org', [BOT('dev')])]))
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    allOnButton('operationkit').click()
    await flush()
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(apiMock.post).toHaveBeenCalledWith('/admin/full-auto/operationkit/all-bots', { enabled: true })
    expect(checked().map(c => c[1])).toEqual(['true', 'true', 'false'])
    // Everyone here is on: the bulk button is done; the other workspace's is not.
    expect(allOnButton('operationkit').disabled).toBe(true)
    expect(allOnButton('your-org').disabled).toBe(false)

    apiMock.put.mockResolvedValue(stateWith([WS('operationkit', [BOT('dev', { enabled: true }), BOT('sales')]), WS('your-org', [BOT('dev')])]))
    switches()[1].click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/admin/full-auto/operationkit/bots/sales', { enabled: false })
    expect(checked().map(c => c[1])).toEqual(['true', 'false', 'false'])
  })

  it('a bot on with no merge grant says a grant is still needed', async () => {
    store.state = stateWith([
      WS('operationkit', [BOT('dev', { enabled: true, merge_note: 'No merge grant for this bot here, so nothing merges on its own. Full Auto never creates a grant.' })]),
    ])
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    expect(host.textContent).toContain('No merge grant')
    expect(host.querySelector('[data-testid="full-auto-merge-note-operationkit-dev"]')?.textContent).toContain('Full Auto never creates a grant')
  })

  it('controls are disabled when the caller may not manage Full Auto', async () => {
    store.state = stateWith([WS('operationkit', [BOT('dev')])], false)
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    expect(switches()[0].disabled).toBe(true)
    expect(allOnButton('operationkit').disabled).toBe(true)
    expect(host.textContent).toContain('Only an admin signed in to the app in the browser')
  })

  it('links to the other two places autonomy is set: the per-agent level and the per-workspace queue auto-start (obj 904936)', async () => {
    store.state = stateWith([WS('operationkit', [BOT('dev')])])
    flushSync(() => root.render(<SettingsFullAuto />))
    await flush()
    const links = host.querySelector('[data-testid="autonomy-links"]')!
    expect(links.querySelector('[data-testid="autonomy-link-agent"]')?.getAttribute('href')).toBe('/agents')
    expect(links.querySelector('[data-testid="autonomy-link-workspace"]')?.getAttribute('href')).toBe('/jobs#queue-auto-start')
    // It is the Full Auto place itself, so it does not link to itself.
    expect(links.querySelector('[data-testid="autonomy-link-full-auto"]')).toBeNull()
    // Links only: showing them switches nothing.
    expect(apiMock.put).not.toHaveBeenCalled()
    expect(apiMock.post).not.toHaveBeenCalled()
  })
})
