/**
 * F28 / obj 902491 — Knowledge Base settings toggle for `kb_capture_layout`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { KbSearchStatus } from '../../lib/kbSearch'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  post: vi.fn(),
}))

vi.mock('../../lib/api', () => ({ api: apiMock }))

import { SettingsKnowledgeSearch } from './SettingsKnowledgeSearch'

function makeStatus(capture_layout: 'decisions' | 'log-by-month' = 'decisions'): KbSearchStatus {
  return {
    config: {
      provider: 'local',
      model: 'Xenova/all-MiniLM-L6-v2',
      base_url: '',
      api_key_secret: '',
      api_key_configured: null,
      dimensions: 384,
      model_id: 'local:Xenova/all-MiniLM-L6-v2:384',
      local_model_present: true,
    },
    availability: { available: true },
    index: { docs: 10, chunks: 24, docsCurrentModel: 10, dim: 384 },
    job: null,
    queue: 0,
    providers: {
      local: { model: 'Xenova/all-MiniLM-L6-v2', baseUrl: '', apiKeySecret: '', dimensions: 384 },
      openai: { model: 'text-embedding-3-small', baseUrl: 'https://api.openai.com/v1', apiKeySecret: 'OPENAI_API_KEY', dimensions: 1536 },
      voyage: { model: 'voyage-3-lite', baseUrl: 'https://api.voyageai.com/v1', apiKeySecret: 'VOYAGE_API_KEY', dimensions: 512 },
      off: null,
    },
    capture_layout,
    capture_layouts: ['decisions', 'log-by-month'],
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
})

describe('SettingsKnowledgeSearch capture layout toggle', () => {
  it('renders current kb_capture_layout and saves log-by-month when toggled', async () => {
    apiMock.get.mockImplementation((url: string) => {
      if (url === '/admin/kb-search') return Promise.resolve(makeStatus('decisions'))
      if (url === '/secrets?scopeType=global') return Promise.resolve([])
      return Promise.resolve({})
    })
    apiMock.put.mockResolvedValue({ capture_layout: 'log-by-month', capture_layouts: ['decisions', 'log-by-month'] })

    await act(async () => { root.render(<SettingsKnowledgeSearch />) })
    await act(async () => { await Promise.resolve() })

    const sw = container.querySelector<HTMLButtonElement>('#kbs-capture-layout')
    expect(sw).not.toBeNull()
    expect(sw?.getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain('audits/')

    await act(async () => { sw!.click() })
    await act(async () => { await Promise.resolve() })

    expect(apiMock.put).toHaveBeenCalledWith('/admin/kb-search/layout', { capture_layout: 'log-by-month' })
    expect(container.querySelector('#kbs-capture-layout')?.getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).toContain('log/YYYY-MM/')
  })
})
