// @vitest-environment jsdom
//
// Calls page (obj 902184): lists the workspace's calls with type, source and recording
// link; shows the switch-off notice; uploads a transcript; admin-only token and
// unsorted panels; admin-only forget + retention (obj 902185). Synthetic data only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { CallRow, CallsApi } from '../../lib/calls'

vi.mock('../../hooks/useWorkspaces', () => ({ useWorkspaces: () => ({ slugs: ['alpha', 'beta'], labelOf: (s: string) => s.toUpperCase(), workspaces: [], loading: false }) }))
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { role: 'member' } }) }))

const { CallsPage } = await import('./CallsPage')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

const CALL: CallRow = {
  id: 1, ref: 'call 1', uid: 'granola:not_1', source: 'granola', title: 'Rocketry Co kickoff', started_at: '2026-11-30T16:00:00Z',
  ended_at: null, meeting_type: 'client', company: 'Rocketry Co', segment_count: 5, recording_url: null,
  source_url: 'https://notes.granola.ai/d/x', visibility: 'workspace', file: 'workspace',
}

function fakeApi(over: Partial<CallsApi> = {}): CallsApi {
  return {
    list: vi.fn(async () => ({ ok: true as const, data: { calls: [CALL], ingest_enabled: true } })),
    upload: vi.fn(async () => ({ ok: true as const, data: { results: [{ ok: true, outcome: 'ingested' }] } })),
    tokens: vi.fn(async () => ({ ok: true as const, data: { tokens: [] } })),
    createToken: vi.fn(async () => ({ ok: true as const, data: { token: 'mci_placeholder' } })),
    revokeToken: vi.fn(async () => ({ ok: true as const, data: {} })),
    unsorted: vi.fn(async () => ({ ok: true as const, data: { calls: [{ id: 9, uid: 'granola:u', source: 'granola', title: 'Unplaced meeting', started_at: '2026-12-01T10:00:00Z', reason: 'classifier_output_invalid', suggested_workspace: null }] } })),
    assign: vi.fn(async () => ({ ok: true as const, data: {} })),
    dismiss: vi.fn(async () => ({ ok: true as const, data: {} })),
    forgetPerson: vi.fn(async (_ws: string, _who: unknown, dryRun: boolean) => ({ ok: true as const, data: { dry_run: dryRun, rows_removed: dryRun ? 0 : 4, files: [{ file: 'workspace:alpha', preview: { events: 0, calls: 0, segments: 3, links: 0, digests: 0, attendees: 1 } }] } })),
    forgetCompany: vi.fn(async (_ws: string, _c: string, dryRun: boolean) => ({ ok: true as const, data: { dry_run: dryRun, rows_removed: 0, files: [] } })),
    retention: vi.fn(async () => ({ ok: true as const, data: { days: { events: null, tool_results: null, call_internal: null, call_client: null, call_prospect: 730 }, last_run: null } })),
    saveRetention: vi.fn(async (d: Record<string, number | null>) => ({ ok: true as const, data: { days: { events: null, tool_results: null, call_internal: null, call_client: null, call_prospect: null, ...d } } })),
    ...over,
  }
}

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })

describe('CallsPage', () => {
  it('lists the workspace\'s calls with meeting type, source, company and a source link', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} />) })
    await flush()
    expect(api.list).toHaveBeenCalledWith('alpha')
    const list = host.querySelector('[aria-label="Calls"]')!
    expect(list.textContent).toContain('Rocketry Co kickoff')
    expect(list.textContent).toContain('Client')
    expect(list.textContent).toContain('Granola')
    expect(list.textContent).toContain('5 turns')
    expect(list.querySelector('a')?.getAttribute('href')).toBe('https://notes.granola.ai/d/x')
    // A member sees neither the token panel nor the unsorted queue.
    expect(host.textContent).not.toContain('Intake tokens')
    expect(api.unsorted).not.toHaveBeenCalled()
  })

  it('says when adding calls is off and disables the upload', async () => {
    const api = fakeApi({ list: vi.fn(async () => ({ ok: true as const, data: { calls: [], ingest_enabled: false } })) })
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} />) })
    await flush()
    expect(host.textContent).toContain('Adding calls is off')
    expect((host.querySelector('input[type="file"]') as HTMLInputElement).disabled).toBe(true)
  })

  it('uploads a transcript file into the workspace and reloads the list', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} />) })
    await flush()
    const input = host.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['WEBVTT\n'], 'sync.vtt')
    Object.defineProperty(input, 'files', { value: [file] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()
    expect(api.upload).toHaveBeenCalledWith('alpha', file, { title: undefined, started_at: undefined })
    expect(host.textContent).toContain('Call added.')
    expect(api.list).toHaveBeenCalledTimes(2)
  })

  it('shows admins the intake tokens and the calls waiting for a workspace', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} isAdmin />) })
    await flush()
    expect(host.textContent).toContain('Intake tokens')
    expect(api.tokens).toHaveBeenCalledWith('alpha')
    expect(host.querySelector('[aria-label="Unsorted calls"]')?.textContent).toContain('Unplaced meeting')
  })

  it('a member sees no forget or retention controls (obj 902185)', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} />) })
    await flush()
    expect(host.textContent).not.toContain('Forget and keep')
    expect(api.retention).not.toHaveBeenCalled()
  })

  it('an admin checks first, then forgets a person; an email goes as email, a name as name (obj 902185)', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} isAdmin />) })
    await flush()
    const input = [...host.querySelectorAll('input')].find(i => i.getAttribute('placeholder') === 'jane@example.com') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => { setter.call(input, 'jane@example.com'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    const form = input.closest('form')!
    expect([...form.querySelectorAll('button')].map(b => b.textContent)).not.toContain('Forget') // nothing removed before a check
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await flush()
    expect(api.forgetPerson).toHaveBeenLastCalledWith('alpha', { email: 'jane@example.com' }, true)
    expect(form.textContent).toContain('This would remove 3 spoken turns, 1 attendee entry.')
    const forget = [...form.querySelectorAll('button')].find(b => b.textContent === 'Forget')!
    await act(async () => { forget.click() })
    await flush()
    expect(api.forgetPerson).toHaveBeenLastCalledWith('alpha', { email: 'jane@example.com' }, false)
    expect(form.textContent).toContain('Removed 3 spoken turns, 1 attendee entry.')
  })

  it('an admin sets how long memory is kept; empty means forever (obj 902185)', async () => {
    const api = fakeApi()
    await act(async () => { root.render(<CallsPage workspace="alpha" api={api} isAdmin />) })
    await flush()
    const save = [...host.querySelectorAll('button')].find(b => b.textContent === 'Save how long memory is kept')!
    await act(async () => { save.click() })
    await flush()
    expect(api.saveRetention).toHaveBeenCalledWith({ events: null, tool_results: null, call_internal: null, call_client: null, call_prospect: 730 })
    expect(host.textContent).toContain('Saved.')
  })
})
