// @vitest-environment jsdom
// obj 904177 — "a newer version is available" for admins of a self-hosted install.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act, type ReactNode } from 'react'
import { UpdateNotice, UpdateSidebarLink, __resetUpdateStatusForTests, type UpdateStatusView } from './UpdateNotice'

const get = vi.fn()
vi.mock('../../lib/api', () => ({ api: { get: (p: string) => get(p) } }))

const base: UpdateStatusView = {
  state: 'behind', message: 'A newer version is available: 3 changes since this install was last updated.',
  repo: 'Acme/OperationKit', branch: 'main', running: 'aaaaaaaaaaaa', latest: 'bbbbbbbbbbbb', latest_date: null,
  behind_by: 3, steps_url: 'https://github.com/Acme/OperationKit/blob/main/INSTALL.md#updating',
  changes_url: 'https://github.com/Acme/OperationKit/compare/aaaaaaaaaaaa...main', checked_at: '2026-12-16T00:00:00Z',
  update_command: 'sudo bash /opt/operationkit-src/install/update.sh',
  check_command: 'sudo bash /opt/operationkit-src/install/update.sh --check',
}

let host: HTMLElement
let root: Root | null = null
beforeEach(() => {
  get.mockReset(); __resetUpdateStatusForTests()
  host = document.createElement('div'); document.body.appendChild(host)
})
afterEach(() => { act(() => root?.unmount()); root = null; host.remove() })

async function render(node: ReactNode) {
  if (root) act(() => root!.unmount())
  host.innerHTML = ''
  root = createRoot(host)
  await act(async () => { root!.render(node) })
  await act(async () => { await Promise.resolve() })
  return host
}
const byTestId = (id: string) => host.querySelector(`[data-testid="${id}"]`)
const linkText = (t: string) => Array.from(host.querySelectorAll('a')).find(a => a.textContent === t) ?? null

describe('UpdateNotice', () => {
  it('shows the one update command and the links when a newer version is waiting', async () => {
    get.mockResolvedValue(base)
    await render(<UpdateNotice isAdmin />)
    expect(host.textContent).toContain('A newer version is available')
    expect(byTestId('update-command')?.textContent).toBe('sudo bash /opt/operationkit-src/install/update.sh')
    expect(host.textContent).toContain('sudo bash /opt/operationkit-src/install/update.sh --check')
    expect(linkText('How to update')?.getAttribute('href')).toBe(base.steps_url)
    expect(linkText('What changed')?.getAttribute('href')).toBe(base.changes_url)
    expect(get).toHaveBeenCalledWith('/admin/update-status')
  })

  it('says up to date, shows nothing when off, and never asks for a non-admin', async () => {
    get.mockResolvedValue({ ...base, state: 'current', behind_by: 0 })
    await render(<UpdateNotice isAdmin />)
    expect(host.textContent).toContain('You are running the newest version')
    __resetUpdateStatusForTests()
    get.mockResolvedValue({ ...base, state: 'off' })
    await render(<UpdateNotice isAdmin />)
    expect(get).toHaveBeenCalledTimes(2)
    expect(host.textContent).toBe('')
    __resetUpdateStatusForTests()
    get.mockClear()
    await render(<UpdateNotice isAdmin={false} />)
    expect(get).not.toHaveBeenCalled()
    expect(host.textContent).toBe('')
  })

  it('drops a link that is not a GitHub https address', async () => {
    get.mockResolvedValue({ ...base, steps_url: 'javascript:alert(1)', changes_url: 'http://evil.example' })
    await render(<UpdateNotice isAdmin />)
    expect(host.textContent).toContain('A newer version is available')
    expect(linkText('How to update')).toBeNull()
    expect(linkText('What changed')).toBeNull()
  })

  it('shows nothing when the read fails', async () => {
    get.mockRejectedValue(new Error('403'))
    await render(<UpdateNotice isAdmin />)
    expect(host.textContent).toBe('')
  })
})

describe('UpdateSidebarLink', () => {
  it('appears only while a newer version is waiting', async () => {
    get.mockResolvedValue(base)
    await render(<UpdateSidebarLink enabled collapsed={false} href="/system" onClick={() => {}} />)
    const link = byTestId('sidebar-update')
    expect(link?.getAttribute('href')).toBe('/system#update')
    expect(link?.textContent).toContain('Update available')
  })

  it('is absent when up to date or when the check could not run', async () => {
    get.mockResolvedValue({ ...base, state: 'unknown', behind_by: 0 })
    await render(<UpdateSidebarLink enabled collapsed={false} href="/system" onClick={() => {}} />)
    expect(get).toHaveBeenCalled()
    expect(host.textContent).toBe('')
  })
})
