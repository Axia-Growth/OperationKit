// @vitest-environment jsdom
//
// Automations > System: Skip hourly wakes when nothing has changed (L-51 / obj
// 904851). Shows the current state on load; the switch PUTs only { enabled }.
// Fake data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { HighAgencyIdleSkipPanel, type HighAgencyIdleSkipState } from './HighAgencyIdleSkipPanel'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

const { apiMock } = vi.hoisted(() => ({ apiMock: { get: vi.fn(), put: vi.fn() } }))
vi.mock('../../lib/api', () => ({ api: apiMock, ApiError: class extends Error {} }))

const STATE = (over: Partial<HighAgencyIdleSkipState> = {}): HighAgencyIdleSkipState => ({
  enabled: false,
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
})
afterEach(() => { root.unmount(); host.remove() })

const sw = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')

describe('HighAgencyIdleSkipPanel', () => {
  it('loads the current state and shows it off by default', async () => {
    apiMock.get.mockResolvedValue(STATE())
    flushSync(() => root.render(<HighAgencyIdleSkipPanel />))
    await flush()
    expect(apiMock.get).toHaveBeenCalledWith('/admin/high-agency-idle-skip')
    expect(sw()?.getAttribute('aria-checked')).toBe('false')
    expect(host.textContent).toContain('Skip hourly wakes when nothing has changed')
  })

  it('shows it on when the server reports it on', async () => {
    apiMock.get.mockResolvedValue(STATE({ enabled: true }))
    flushSync(() => root.render(<HighAgencyIdleSkipPanel />))
    await flush()
    expect(sw()?.getAttribute('aria-checked')).toBe('true')
  })

  it('the switch sends only { enabled } and reflects the saved result', async () => {
    apiMock.get.mockResolvedValue(STATE())
    apiMock.put.mockResolvedValue(STATE({ enabled: true }))
    flushSync(() => root.render(<HighAgencyIdleSkipPanel />))
    await flush()
    sw()!.click()
    await flush()
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    expect(apiMock.put).toHaveBeenCalledWith('/admin/high-agency-idle-skip', { enabled: true })
    expect(sw()?.getAttribute('aria-checked')).toBe('true')
  })

  it('shows an error when the load fails', async () => {
    apiMock.get.mockRejectedValue(new Error('boom'))
    flushSync(() => root.render(<HighAgencyIdleSkipPanel />))
    await flush()
    expect(host.textContent).toContain('boom')
  })
})
