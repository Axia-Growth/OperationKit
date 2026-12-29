import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { AUTONOMY_LEVEL_HELP, AUTONOMY_LEVEL_LABELS, AUTONOMY_NEVER_INCLUDED, AUTONOMY_SWITCH_LABELS, autonomyLevelOf, autonomyPlan, type AutonomyLevel, type AutonomySwitchState, type AutonomyView } from '@operationkit/shared'
import { AutonomySection } from './AutonomySection'
import type { ChatAgentInfo } from './types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* obj 902855: the Autonomy Ladder in the agent drawer. Three levels in plain
   words over the switches that already exist, a confirm step that lists exactly
   what changes, the Secrets switch beside it, and Custom for anything else. */

const AGENT = { slug: 'dev', name: 'Dev' } as ChatAgentInfo
const OFF: AutonomySwitchState = { scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false }

let host: HTMLDivElement
let root: Root
let requests: Array<{ url: string; method: string; body: any }> = []
let switches: AutonomySwitchState
let secretsOn: boolean
let blocked: string | null

function view(): AutonomyView {
  const plans = {} as AutonomyView['plans']
  for (const level of ['ask_first', 'work_autonomously', 'auto_ship'] as AutonomyLevel[]) {
    const changes = autonomyPlan(level, switches)
    plans[level] = { changes, blocked: level !== 'ask_first' ? blocked : null, needs_grant_expiry: changes.some(c => c.switch === 'approve_on_my_behalf' && c.to) }
  }
  return {
    slug: 'dev', workspace: 'ops', workspaces: ['ops', 'sales'], level: autonomyLevelOf(switches), switches, can_manage: true,
    detail: { wakes_workspace: null, wakes_level: null, full_access_expires_at: null, grants: [] }, plans, grant_max_days: 30,
  }
}
const secrets = () => ({ switch: { enabled: secretsOn, is_default: false, updated_by: null, updated_at: null }, usable_count: secretsOn ? 2 : 0, total: 3 })

beforeEach(() => {
  requests = []
  switches = { ...OFF }
  secretsOn = true
  blocked = null
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, method, body })
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })
    if (method === 'PUT' && url.endsWith('/secret-access/switch')) {
      secretsOn = body.enabled
      return json({ secrets_switch: secrets().switch, changed: true, workspace: 'ops', secrets: secrets() })
    }
    if (method === 'PUT' && url.includes('/admin/full-auto/')) {
      switches = { ...switches, full_auto: body.enabled }
      return json({ workspaces: [], can_manage: true })
    }
    if (method === 'PUT' && url.endsWith('/autonomy')) {
      const want = { ask_first: [0, 0, 0, 0], work_autonomously: [1, 1, 0, 0], auto_ship: [1, 1, 1, 1] }[body.level as AutonomyLevel]
      switches = { scheduled_wakes: !!want[0], full_access: !!want[1], full_auto: !!want[2], approve_on_my_behalf: !!want[3], other_approvals: false }
      return json({ applied: {}, autonomy: view(), secrets: secrets() })
    }
    return json({ autonomy: view(), secrets: secrets() })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }
const q = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`)
const click = async (el: HTMLElement) => { await act(async () => { el.click() }); await flush() }
async function render(isAdmin = true, onOpenTab?: (t: string) => void) {
  await act(async () => { root.render(<AutonomySection agent={AGENT} isAdmin={isAdmin} onOpenTab={onOpenTab} />) })
  await flush()
}
const puts = () => requests.filter(r => r.method === 'PUT')

describe('Autonomy section', () => {
  it('shows three levels in plain words, Ask first as the current default, and what no level includes', async () => {
    await render()
    for (const level of ['ask_first', 'work_autonomously', 'auto_ship'] as AutonomyLevel[]) {
      const b = q(`autonomy-level-${level}`)!
      expect(b.textContent).toContain(AUTONOMY_LEVEL_LABELS[level])
      expect(b.textContent).toContain(AUTONOMY_LEVEL_HELP[level])
      expect(b.getBoundingClientRect).toBeDefined()
      expect(b.className).toContain('min-h-[44px]')
    }
    expect(q('autonomy-level-ask_first')!.getAttribute('aria-checked')).toBe('true')
    expect(q('autonomy-level-auto_ship')!.getAttribute('aria-checked')).toBe('false')
    for (const line of AUTONOMY_NEVER_INCLUDED) expect(host.textContent).toContain(line)
    expect(q('autonomy-custom')).toBeNull()
    // The old warning is not needed: the two switches sit on one ladder.
    expect(host.textContent).not.toContain('Full Auto is not Full access')
  })

  it('picking a level changes nothing until it is confirmed, and the confirm lists exactly the switches that change', async () => {
    await render()
    await click(q('autonomy-level-work_autonomously')!)
    expect(puts()).toHaveLength(0)
    const confirm = q('autonomy-confirm')!
    expect(confirm.textContent).toContain(`${AUTONOMY_SWITCH_LABELS.scheduled_wakes}: switched on`)
    expect(confirm.textContent).toContain(`${AUTONOMY_SWITCH_LABELS.full_access}: switched on`)
    expect(confirm.textContent).not.toContain(AUTONOMY_SWITCH_LABELS.full_auto)
    expect(confirm.textContent).toContain('Secret access and connected accounts do not change.')
    expect(q('autonomy-grant-days')).toBeNull()

    await click(q('autonomy-apply')!)
    expect(puts()).toEqual([{ url: '/api/agent-chat/agents/dev/autonomy', method: 'PUT', body: { workspace: 'ops', level: 'work_autonomously' } }])
    expect(q('autonomy-level-work_autonomously')!.getAttribute('aria-checked')).toBe('true')
    expect(q('autonomy-note')!.textContent).toBe('Dev is now on Work autonomously in ops. Secret access did not change.')
    expect(q('autonomy-confirm')).toBeNull()
  })

  it('Auto-ship asks for the date the merge approval ends and sends it', async () => {
    await render()
    await click(q('autonomy-level-auto_ship')!)
    expect(q('autonomy-grant-days')).not.toBeNull()
    await click(q('autonomy-apply')!)
    const body = puts()[0].body
    expect(body).toMatchObject({ workspace: 'ops', level: 'auto_ship' })
    const days = (new Date(body.grant_expires_at).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.9)
    expect(days).toBeLessThan(7.1)
  })

  it('a level the server says it cannot set shows the reason and has no button to apply it', async () => {
    blocked = 'Dev has no workspace list yet. Give it the workspace under Workspaces first.'
    await render()
    await click(q('autonomy-level-work_autonomously')!)
    expect(q('autonomy-confirm')!.textContent).toContain(blocked)
    expect(q('autonomy-apply')).toBeNull()
    expect(puts()).toHaveLength(0)
  })

  it('switches that match no level show as Custom with each switch listed, and no level is marked current', async () => {
    switches = { ...OFF, full_access: true }
    await render()
    const custom = q('autonomy-custom')!
    expect(custom.textContent).toContain('Custom.')
    expect(custom.textContent).toContain(`${AUTONOMY_SWITCH_LABELS.full_access}: on`)
    expect(custom.textContent).toContain(`${AUTONOMY_SWITCH_LABELS.scheduled_wakes}: off`)
    expect(host.querySelectorAll('[role="radio"][aria-checked="true"]')).toHaveLength(0)
    expect(puts()).toHaveLength(0)
  })

  it('the Secrets switch is its own request and never sends a level', async () => {
    await render()
    const sw = q<HTMLButtonElement>('autonomy-secrets-switch')!
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(q('autonomy-secrets')!.textContent).toContain('On. Can use 2 of 3 workspace secrets by name.')
    await click(sw)
    expect(puts()).toEqual([{ url: '/api/agent-chat/agents/dev/secret-access/switch', method: 'PUT', body: { workspace: 'ops', enabled: false } }])
    expect(q('autonomy-secrets')!.textContent).toContain('Off. This agent can use no secret here.')
    expect(q('autonomy-note')!.textContent).toContain('The autonomy level did not change.')
    expect(q('autonomy-level-ask_first')!.getAttribute('aria-checked')).toBe('true')
  })

  it('someone who is not an admin sees the level but can change nothing', async () => {
    await render(false)
    for (const b of host.querySelectorAll<HTMLButtonElement>('[role="radio"]')) expect(b.disabled).toBe(true)
    expect(q<HTMLButtonElement>('autonomy-secrets-switch')!.disabled).toBe(true)
    expect(host.textContent).toContain('Only an admin signed in in the browser can change the level, Full Auto or the Secrets switch.')
    expect(q<HTMLButtonElement>('autonomy-full-auto-switch')!.disabled).toBe(true)
  })

  it('fine tune buttons open the existing sections, and the workspace picker re-reads for that workspace', async () => {
    const open = vi.fn()
    await render(true, open)
    const tune = q('autonomy-fine-tune')!
    for (const b of tune.querySelectorAll('button')) await click(b)
    expect(open.mock.calls.map(c => c[0])).toEqual(['high-agency', 'full-access', 'delegation'])
    const pick = q<HTMLSelectElement>('autonomy-workspace')!
    await act(async () => { pick.value = 'sales'; pick.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush()
    expect(requests.at(-1)).toMatchObject({ method: 'GET', url: '/api/agent-chat/agents/dev/autonomy?workspace=sales' })
  })

  it('Full Auto is switched here for this agent and workspace, through its own route, and the level is re-read (obj 902858)', async () => {
    switches = { scheduled_wakes: true, full_access: true, full_auto: false, approve_on_my_behalf: true, other_approvals: false }
    await render()
    expect(q('autonomy-custom')).not.toBeNull()
    const sw = q<HTMLButtonElement>('autonomy-full-auto-switch')!
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.className).toContain('min-h-[44px]')
    await click(sw)
    // One write, to the Full Auto route for this one agent in this one workspace. Never a level, never the Secrets switch.
    expect(puts()).toEqual([{ url: '/api/admin/full-auto/ops/bots/dev', method: 'PUT', body: { enabled: true } }])
    expect(requests.at(-1)).toMatchObject({ method: 'GET', url: '/api/agent-chat/agents/dev/autonomy?workspace=ops' })
    expect(q<HTMLButtonElement>('autonomy-full-auto-switch')!.getAttribute('aria-checked')).toBe('true')
    expect(q('autonomy-level-auto_ship')!.getAttribute('aria-checked')).toBe('true')
    expect(q('autonomy-note')!.textContent).toContain('Full Auto is now on for Dev in ops. The level is Auto-ship routine work. Secret access did not change.')
    // Off again fits no level: it shows as Custom and says so.
    await click(q('autonomy-full-auto-switch')!)
    expect(q('autonomy-note')!.textContent).toContain('shows as Custom')
    expect(secretsOn).toBe(true)
  })

  it('the copy uses no dash as punctuation', async () => {
    await render(true, () => {})
    await click(q('autonomy-level-auto_ship')!)
    expect(host.textContent).not.toMatch(/ - | – | — |→/)
  })

  it('links to the other two places autonomy is set, for an admin only (obj 904936)', async () => {
    await render()
    const links = q('autonomy-links')!
    expect(links.querySelector('[data-testid="autonomy-link-full-auto"]')?.getAttribute('href')).toBe('/settings/full-auto')
    expect(links.querySelector('[data-testid="autonomy-link-workspace"]')?.getAttribute('href')).toBe('/jobs#queue-auto-start')
    // It is the per-agent place itself, so it does not link to itself.
    expect(links.querySelector('[data-testid="autonomy-link-agent"]')).toBeNull()
    // Links only: nothing was saved by showing them.
    expect(puts()).toEqual([])
    act(() => root.unmount())
    root = createRoot(host)
    await render(false)
    expect(q('autonomy-links')).toBeNull()
  })
})
