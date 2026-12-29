// @vitest-environment jsdom
//
// Settings → Full Auto → Trial merge rule (obj 905106): both workspaces show off
// by default; a switch PUTs only { enabled } for its own workspace; the repo list
// saves on its own; an ended trial offers Renew. Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { TrialMergeRuleSection, trialStatusLine, type TrialRuleState, type TrialRuleWorkspace } from './TrialMergeRuleSection'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), put: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))

const WS = (workspace: string, over: Partial<TrialRuleWorkspace> = {}): TrialRuleWorkspace =>
  ({ workspace, on: false, active: false, expired: false, by: null, why: null, switched_on_at: null, ends_at: null, repos: [], ...over })
const STATE = (a: Partial<TrialRuleWorkspace> = {}, b: Partial<TrialRuleWorkspace> = {}): TrialRuleState =>
  ({ trial_days: 14, own_code_repo: 'acme/app', workspaces: [WS('operationkit', a), WS('your-org', b)], recent: [] })

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  apiMock.get.mockReset()
  apiMock.put.mockReset()
})
afterEach(() => { root.unmount(); host.remove() })

const switches = () => [...host.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]

describe('TrialMergeRuleSection', () => {
  it('ships off for both workspaces and says what stays with the owner', async () => {
    apiMock.get.mockResolvedValue(STATE())
    flushSync(() => root.render(<TrialMergeRuleSection />))
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/admin/trial-merge-rule')
    expect(switches().map(s => s.getAttribute('aria-checked'))).toEqual(['false', 'false'])
    expect(host.querySelector('[data-testid="trial-merge-rule-ships-off"]')?.textContent).toContain('Off by default')
    expect(host.textContent).toContain('It never deploys')
    expect(host.textContent).toContain('acme/app')
  })

  it('a switch sends only { enabled } for its own workspace', async () => {
    apiMock.get.mockResolvedValue(STATE())
    apiMock.put.mockResolvedValue(STATE({}, { on: true, active: true, by: 'operator', ends_at: '2027-01-10T12:00:00.000Z' }))
    flushSync(() => root.render(<TrialMergeRuleSection />))
    await flush()
    switches()[1].click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/admin/trial-merge-rule/your-org', { enabled: true })
    expect(switches().map(s => s.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    expect(host.querySelector('[data-testid="trial-merge-rule-your-org"]')?.textContent).toContain('switched on by operator')
  })

  it('an ended trial says so and offers Renew', async () => {
    apiMock.get.mockResolvedValue(STATE({ on: true, active: false, expired: true, ends_at: '2026-12-01T00:00:00.000Z' }))
    apiMock.put.mockResolvedValue(STATE({ on: true, active: true, ends_at: '2027-01-10T00:00:00.000Z' }))
    flushSync(() => root.render(<TrialMergeRuleSection />))
    await flush()
    expect(host.textContent).toContain('Nothing merges under the rule until you switch it on again')
    const renew = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Renew for 14 days'))
    expect(renew).toBeTruthy()
    renew!.click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledWith('/admin/trial-merge-rule/operationkit', { enabled: true })
  })

  it('a bad GET body renders no switch', async () => {
    apiMock.get.mockResolvedValue({ nope: true })
    flushSync(() => root.render(<TrialMergeRuleSection />))
    await flush()
    expect(switches()).toHaveLength(0)
  })

  it('status line: off, on, ended', () => {
    expect(trialStatusLine(WS('operationkit'))).toMatch(/^Off\./)
    expect(trialStatusLine(WS('operationkit', { on: true, active: true, by: 'operator', ends_at: '2027-01-10T12:00:00.000Z' }))).toMatch(/^On until .*switched on by operator\.$/)
    expect(trialStatusLine(WS('operationkit', { on: true, expired: true, ends_at: '2026-12-01T00:00:00.000Z' }))).toMatch(/^Ended /)
  })
})
