// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { byRole, cleanup, click, render } from '../../test/render'

// obj 901966 (public issue #163) — the admin-only switch that, when turned
// on, prefers a reviewer model different from the worker's.

const apiMock = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }))
vi.mock('../../lib/api', () => ({
  api: apiMock,
  ApiError: class ApiError extends Error { body: unknown = null },
}))

import { ReviewerModelPanel } from './ReviewerModelPanel'

afterEach(cleanup)

beforeEach(() => {
  apiMock.get.mockReset()
  apiMock.put.mockReset()
})

describe('ReviewerModelPanel', () => {
  it('loads the current setting and shows it off by default', async () => {
    apiMock.get.mockResolvedValue({ prefer_different_model: false })
    const { container } = await render(<ReviewerModelPanel />)
    const sw = byRole(container, 'switch')[0]
    expect(sw.getAttribute('aria-checked')).toBe('false')
  })

  it('toggling it on saves through the API', async () => {
    apiMock.get.mockResolvedValue({ prefer_different_model: false })
    apiMock.put.mockResolvedValue({ prefer_different_model: true })
    const { container } = await render(<ReviewerModelPanel />)
    const sw = byRole(container, 'switch')[0]
    await click(sw)
    expect(apiMock.put).toHaveBeenCalledWith('/models/reviewer-settings', { prefer_different_model: true })
    expect(sw.getAttribute('aria-checked')).toBe('true')
  })

  it('shows an error when the load fails', async () => {
    apiMock.get.mockRejectedValue(new Error('nope'))
    const { container } = await render(<ReviewerModelPanel />)
    expect(container.textContent).toContain('nope')
  })
})
