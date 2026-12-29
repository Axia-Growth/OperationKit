// @vitest-environment jsdom
/** obj 904922: the trust table on the workspace detail card. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { TrustCell, TrustLevel, TrustTableView } from '@operationkit/shared'

const get = vi.fn()
const put = vi.fn()
vi.mock('../../lib/api', () => ({
  api: { get: (...a: unknown[]) => get(...a), put: (...a: unknown[]) => put(...a) },
  requestErrorMessage: (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback),
}))

const { WorkspaceTrustTable } = await import('./WorkspaceTrustTable')

const cell = (row: string, level: TrustLevel, can_set: TrustLevel[] = [], reason: string | null = null): TrustCell => ({ row, level, votes: [], can_set, reason })
function view(can_manage: boolean, timing: TrustCell = cell('timing', 'ask', ['tell_after'])): TrustTableView {
  return {
    workspace: 'ops',
    can_manage,
    rows: [
      { key: 'merge', label: 'Merge' },
      { key: 'deploy', label: 'Deploy' },
      { key: 'timing', label: 'Timing' },
    ],
    bots: [
      { slug: 'dev', name: 'Dev', cells: { merge: cell('merge', 'tell_after', ['ask']), deploy: cell('deploy', 'ask', [], 'This can never be raised above Ask from this table.'), timing } },
      { slug: 'sales', name: 'Sales', cells: { merge: cell('merge', 'silent', ['ask']), deploy: cell('deploy', 'never', [], 'x'), timing: cell('timing', 'ask', ['tell_after']) } },
    ],
  }
}

let host: HTMLDivElement
let root: Root
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
async function mount() {
  await act(async () => { root.render(<WorkspaceTrustTable slug="ops" />) })
  await flush()
}
const q = (testId: string) => host.querySelector(`[data-testid="${testId}"]`)
const selectFor = (label: string) => host.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement
async function choose(label: string, value: string) {
  const el = selectFor(label)
  await act(async () => {
    el.value = value
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  get.mockReset()
  put.mockReset()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('WorkspaceTrustTable', () => {
  it('shows one row per action, one column per bot, and each cell as one of the four levels', async () => {
    get.mockResolvedValue(view(true))
    await mount()
    expect(get).toHaveBeenCalledWith('/admin/trust-table/ops')
    expect(q('trust-cell-dev-merge')?.getAttribute('data-level')).toBe('tell_after')
    expect(q('trust-cell-sales-merge')?.getAttribute('data-level')).toBe('silent')
    expect(q('trust-cell-sales-deploy')?.textContent).toBe('Never')
    expect(q('trust-cell-dev-deploy')?.textContent).toBe('Ask')
    expect([...host.querySelectorAll('thead th')].map(t => t.textContent)).toEqual(['Action', 'Dev', 'Sales'])
    expect([...host.querySelectorAll('tbody th')].map(t => t.textContent)).toEqual(['Merge', 'Deploy', 'Timing'])
  })

  it('a cell no setting can change is read-only with its one-line reason', async () => {
    get.mockResolvedValue(view(true))
    await mount()
    expect(q('trust-cell-dev-deploy')?.querySelector('select')).toBeNull()
    expect(q('trust-table-reasons')?.textContent).toContain('Deploy: This can never be raised above Ask from this table.')
  })

  it('an admin changes a level after confirming; the table shows what the server answers', async () => {
    get.mockResolvedValue(view(true))
    put.mockResolvedValue({ table: view(true, cell('timing', 'tell_after', ['ask'])) })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount()
    await choose('Timing, Dev', 'tell_after')
    expect(String(confirm.mock.calls[0][0])).toMatch(/Full Auto/)
    expect(put).toHaveBeenCalledWith('/admin/trust-table/ops/bots/dev/cells/timing', { level: 'tell_after' })
    expect(q('trust-cell-dev-timing')?.getAttribute('data-level')).toBe('tell_after')
  })

  it('declining the confirm changes nothing; raising merge sends an end date for the grant', async () => {
    get.mockResolvedValue({ ...view(true), bots: [{ slug: 'dev', name: 'Dev', cells: { merge: cell('merge', 'ask', ['tell_after']), deploy: cell('deploy', 'ask'), timing: cell('timing', 'ask', ['tell_after']) } }] })
    put.mockResolvedValue({ table: view(true) })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
    await mount()
    await choose('Merge, Dev', 'tell_after')
    expect(put).not.toHaveBeenCalled()
    await choose('Merge, Dev', 'tell_after')
    const body = put.mock.calls[0][1] as { level: string; expires_at?: string }
    expect(body.level).toBe('tell_after')
    expect(new Date(body.expires_at ?? '').getTime()).toBeGreaterThan(Date.now())
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('without a signed-in admin every cell is read-only', async () => {
    get.mockResolvedValue(view(false))
    await mount()
    expect(host.querySelectorAll('select').length).toBe(0)
    expect(host.textContent).toMatch(/Only an admin signed in/)
  })

  it('an answer that is not a trust table hides the section instead of breaking the card', async () => {
    get.mockResolvedValue([])
    await mount()
    expect(host.textContent).toBe('')
  })
})
