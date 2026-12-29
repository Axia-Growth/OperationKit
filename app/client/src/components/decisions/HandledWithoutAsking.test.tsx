import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { HandledWithoutAsking, whatHappened, type PolicyAuditItem } from './HandledWithoutAsking'
import { render, click, cleanup } from '../../test/render'

/* obj 904838 — "Handled without asking" on Needs you: settled asks with their
   citation, quiet merges, shadow rows, and Flag / Undo for the owner. */

interface Req { url: string; method: string; body: any }
let requests: Req[] = []
let handler: (r: Req) => { status?: number; body: unknown } = () => ({ body: {} })

const item = (over: Partial<PolicyAuditItem> = {}): PolicyAuditItem => ({
  id: 1, ts: '2026-12-21 10:00:00', workspace: 'ops', decision_id: 40, objective_id: 900,
  action: 'covered_by_context', mode: 'live', question: 'Which file format should the weekly export use?',
  citation: 'knowledge base: workspaces/ops/decisions/report.md — "always CSV"', text: 'Not asked', outcome: 'settled',
  pr_number: null, repo: null, owner_name: null, flagged_by: null, flagged_at: null, reverted_at: null, reverted_by: null,
  reopened_decision_id: null, can_flag: true, can_undo: true, ...over,
})

beforeEach(() => {
  requests = []
  handler = () => ({ body: { items: [] } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(r)
    const out = handler(r)
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
const button = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null

describe('HandledWithoutAsking', () => {
  it('renders nothing when there is nothing handled', async () => {
    const { container } = await render(<HandledWithoutAsking workspace="ops" />)
    await flush()
    expect(container.querySelector('[data-testid="handled-without-asking"]')).toBeNull()
    expect(requests[0].url).toContain('/decisions/policy-audit?workspace=ops')
  })

  it('lists settled asks with the citation, quiet merges and shadow rows', async () => {
    handler = () => ({ body: { items: [
      item(),
      item({ id: 2, action: 'auto_merge_safe_pr', outcome: 'merged', pr_number: 12, citation: null, can_undo: false }),
      item({ id: 3, mode: 'shadow', outcome: 'would_settle', can_undo: false }),
    ] } })
    const { container } = await render(<HandledWithoutAsking />)
    await flush()
    const rows = container.querySelectorAll('[data-testid="handled-item"]')
    expect(rows).toHaveLength(3)
    expect(rows[0].querySelector('[data-testid="handled-citation"]')?.textContent).toContain('always CSV')
    expect(rows[0].textContent).toContain('Answered from your notes')
    expect(rows[1].textContent).toContain('Merged PR #12 (not deployed)')
    expect(button(rows[1], 'Undo')).toBeNull()
    expect(rows[2].textContent).toContain('trial run')
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('/o/900')
  })

  it('Flag and Undo call the routes and show the result', async () => {
    handler = r => {
      if (r.url.endsWith('/flag')) return { body: { item: item({ flagged_by: 'operator', can_flag: false }) } }
      if (r.url.endsWith('/undo')) return { body: { item: item({ flagged_by: 'operator', can_flag: false, can_undo: false, reverted_by: 'operator', reopened_decision_id: 41 }), decision_id: 41 } }
      return { body: { items: [item()] } }
    }
    const { container } = await render(<HandledWithoutAsking workspace="ops" />)
    await flush()
    await click(button(container, 'Flag')!)
    await flush()
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/decisions/policy-audit/1/flag'))).toBe(true)
    expect(container.textContent).toContain('flagged by operator')
    expect(button(container, 'Flag')).toBeNull()
    await click(button(container, 'Undo')!)
    await flush()
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/decisions/policy-audit/1/undo'))).toBe(true)
    expect(container.textContent).toContain('asked as decision #41')
    expect(button(container, 'Undo')).toBeNull()
  })

  it('shows a refusal plainly', async () => {
    handler = r => r.method === 'POST'
      ? { status: 409, body: { code: 'merged_cannot_undo', error: 'A merged pull request cannot be un-merged from here.' } }
      : { body: { items: [item()] } }
    const { container } = await render(<HandledWithoutAsking />)
    await flush()
    await click(button(container, 'Undo')!)
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy()
  })

  it('whatHappened words', () => {
    expect(whatHappened({ action: 'auto_merge_safe_pr', mode: 'live', outcome: 'escalated', pr_number: 5 })).toBe('Not merged: raised to a person')
    expect(whatHappened({ action: 'auto_merge_safe_pr', mode: 'shadow', outcome: 'would_merge', pr_number: 5 })).toContain('nothing merged')
  })
})
