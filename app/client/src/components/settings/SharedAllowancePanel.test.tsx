// @vitest-environment jsdom
//
// Automations > System: Shared allowance for automatic bot actions (obj 904961,
// governance lesson 4). Loads the three numbers, saves only what changed,
// shows what each bot and each goal has used, and renders nothing (and asks
// the server for nothing) for a non-admin. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { SharedAllowancePanel, type SharedAllowanceState } from './SharedAllowancePanel'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const { apiMock, authMock } = vi.hoisted(() => ({
  apiMock: { get: vi.fn(), put: vi.fn() },
  authMock: { role: 'admin' as string },
}))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, username: 'sam', role: authMock.role } }) }))

const RULE = 'Urgent is only: (a) a person said so in a typed message or a decision answer.'

const STATE = (over: Partial<SharedAllowanceState> = {}): SharedAllowanceState => ({
  window_hours: 24,
  limits: { per_goal: 12, per_bot: 30, urgent_reserve: 3 },
  defaults: { per_goal: 12, per_bot: 30, urgent_reserve: 3 },
  bots: [
    { bot: 'example-bot', used: 30, limit: 30, by_action: { followup: 20, stall_restart: 4, time_limit_continue: 0, continuation_card: 6 } },
    { bot: 'quiet-bot', used: 2, limit: 30, by_action: { followup: 2, stall_restart: 0, time_limit_continue: 0, continuation_card: 0 } },
  ],
  goals: [
    { loop_id: 7, title: 'Example goal', owner_bot: 'example-bot', used: 13, limit: 12, urgent: true, urgent_source: 'typed chat message #5', by_action: { followup: 9, stall_restart: 1, time_limit_continue: 0, continuation_card: 3 } },
    { loop_id: 8, title: null, owner_bot: null, used: 1, limit: 12, urgent: false, urgent_source: null, by_action: { followup: 1, stall_restart: 0, time_limit_continue: 0, continuation_card: 0 } },
  ],
  urgency_rule: RULE,
  ...over,
})

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  apiMock.get.mockReset()
  apiMock.put.mockReset()
  authMock.role = 'admin'
})
afterEach(() => { root.unmount(); host.remove() })

const input = (key: string) => host.querySelector<HTMLInputElement>(`#shared-allowance-${key}`)!
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!
const table = (label: string) => host.querySelector<HTMLTableElement>(`table[aria-label="${label}"]`)!
const rowsOf = (t: HTMLTableElement) => [...t.querySelectorAll('tbody tr')].map(r => [...r.querySelectorAll('td')].map(c => c.textContent ?? ''))

function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  flushSync(() => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function mount(state: SharedAllowanceState = STATE()) {
  apiMock.get.mockResolvedValue(state)
  flushSync(() => root.render(<SharedAllowancePanel />))
  await flush()
}

describe('SharedAllowancePanel', () => {
  it('loads the two allowances, the urgent reserve and the urgency rule', async () => {
    await mount(STATE({ limits: { per_goal: 8, per_bot: 20, urgent_reserve: 2 } }))
    expect(apiMock.get).toHaveBeenCalledWith('/admin/shared-allowance')
    expect(input('per_goal').value).toBe('8')
    expect(input('per_bot').value).toBe('20')
    expect(input('urgent_reserve').value).toBe('2')
    expect(host.textContent).toContain('Default 12')
    expect(host.textContent).toContain('Default 30')
    expect(host.textContent).toContain('Default 3')
    expect(host.querySelector('[data-testid="shared-allowance-urgency-rule"]')?.textContent).toBe(RULE)
    expect(button('Save').disabled).toBe(true)
  })

  it('saves only the number that changed and shows the saved values', async () => {
    await mount()
    apiMock.put.mockResolvedValue(STATE({ limits: { per_goal: 6, per_bot: 30, urgent_reserve: 3 } }))
    type(input('per_goal'), '6')
    expect(button('Save').disabled).toBe(false)
    flushSync(() => button('Save').click())
    await flush()
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    expect(apiMock.put).toHaveBeenCalledWith('/admin/shared-allowance', { per_goal: 6 })
    expect(input('per_goal').value).toBe('6')
    expect(host.textContent).toContain('Saved')
    expect(button('Save').disabled).toBe(true)
  })

  it('does not save a number outside the allowed range', async () => {
    await mount()
    type(input('per_goal'), '0')
    expect(button('Save').disabled).toBe(true)
    expect(host.textContent).toContain('Allowance per goal must be a whole number from 1 to 1000.')
    type(input('per_goal'), '12')
    type(input('urgent_reserve'), '0')
    expect(button('Save').disabled).toBe(false)
    expect(apiMock.put).not.toHaveBeenCalled()
  })

  it('resets to the defaults by sending null for each number', async () => {
    await mount(STATE({ limits: { per_goal: 6, per_bot: 10, urgent_reserve: 1 } }))
    apiMock.put.mockResolvedValue(STATE())
    flushSync(() => button('Reset to defaults').click())
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/admin/shared-allowance', { per_goal: null, per_bot: null, urgent_reserve: null })
    expect(input('per_goal').value).toBe('12')
    expect(button('Reset to defaults').disabled).toBe(true)
  })

  it('shows what each bot and each goal has used in the window', async () => {
    await mount()
    expect(host.textContent).toContain('Used by each bot')
    expect(host.textContent).toContain('Rolling last 24 hours.')
    const bots = rowsOf(table('Allowance used by each bot'))
    expect(bots).toHaveLength(2)
    expect(bots[0][0]).toBe('example-bot')
    expect(bots[0][1]).toContain('30 of 30')
    expect(bots[0][1]).toContain('Used up')
    expect(bots[0].slice(2)).toEqual(['20', '4', '0', '6'])
    expect(bots[1][1]).toBe('2 of 30')

    const goals = rowsOf(table('Allowance used by each goal'))
    expect(goals).toHaveLength(2)
    expect(goals[0][0]).toContain('L-7 Example goal')
    expect(goals[0][0]).toContain('Urgent: typed chat message #5')
    expect(goals[0][1]).toBe('example-bot')
    expect(goals[0][2]).toContain('13 of 12')
    expect(goals[0][2]).toContain('(+3 reserve)')
    expect(goals[0][2]).not.toContain('Used up')
    expect(goals[0].slice(3)).toEqual(['9', '1', '0', '3'])
    expect(goals[1][0]).toBe('L-8')
    expect(goals[1][2]).toBe('1 of 12')
  })

  it('says so plainly when nothing has been used', async () => {
    await mount(STATE({ bots: [], goals: [] }))
    expect(host.querySelector('table')).toBeNull()
    expect(host.textContent).toContain('No bot has used any of its allowance in the last 24 hours.')
    expect(host.textContent).toContain('No goal has used any of its allowance in the last 24 hours.')
  })

  it('shows the error when saving fails and keeps the typed value', async () => {
    await mount()
    apiMock.put.mockRejectedValue(new Error('per_goal must be null (default) or a whole number from 1 to 1000'))
    type(input('per_goal'), '5')
    flushSync(() => button('Save').click())
    await flush()
    expect(host.textContent).toContain('per_goal must be null')
    expect(input('per_goal').value).toBe('5')
  })

  it('is not shown to a non-admin and does not ask the server', async () => {
    authMock.role = 'member'
    apiMock.get.mockResolvedValue(STATE())
    flushSync(() => root.render(<SharedAllowancePanel />))
    await flush()
    expect(host.innerHTML).toBe('')
    expect(apiMock.get).not.toHaveBeenCalled()
  })
})
