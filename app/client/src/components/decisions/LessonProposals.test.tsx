import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { LessonProposals, type LessonBatch } from './LessonProposals'
import { render, click, cleanup } from '../../test/render'

/* obj 904921 — weekly lessons review on Needs you: one batch per workspace,
   Accept and Dismiss on each proposal, nothing at all when there are none. */

interface Req { url: string; method: string }
let requests: Req[] = []
let handler: (r: Req) => { status?: number; body: unknown } = () => ({ body: {} })

const batch = (workspace: string, ids: string[]): LessonBatch => ({
  workspace,
  generated_at: '2026-12-20T12:00:00.000Z',
  proposals: ids.map(id => ({
    id,
    rule: `Rule ${id}`,
    why: 'The same mistake came up 2 times in the past 7 days (2 corrections).',
    evidence: [{ source: 'correction', ref: `session_corrections#${id}`, card: 41, excerpt: 'x' }],
  })),
})

beforeEach(() => {
  requests = []
  handler = () => ({ body: { batches: [] } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const r: Req = { url: String(url), method: init?.method ?? 'GET' }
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

describe('LessonProposals', () => {
  it('no proposals: renders nothing', async () => {
    const { container } = await render(<LessonProposals />)
    await flush()
    expect(container.querySelector('[data-testid="lesson-proposals"]')).toBeNull()
    expect(requests[0].url).toContain('/admin/lessons-review/proposals')
  })

  it('shows one batch per workspace, with Accept and Dismiss on each proposal', async () => {
    handler = () => ({ body: { batches: [batch('ws-a', ['a1', 'a2']), batch('ws-b', ['b1'])] } })
    const { container } = await render(<LessonProposals />)
    await flush()
    const batches = [...container.querySelectorAll('[data-testid="lesson-batch"]')]
    expect(batches.map(b => b.getAttribute('data-workspace'))).toEqual(['ws-a', 'ws-b'])
    expect(batches[0].querySelectorAll('[data-testid="lesson-proposal"]')).toHaveLength(2)
    for (const row of container.querySelectorAll('[data-testid="lesson-proposal"]')) {
      expect(button(row, 'Accept')).not.toBeNull()
      expect(button(row, 'Dismiss')).not.toBeNull()
      expect(row.textContent).toContain('Cards #41')
    }
  })

  it('Accept and Dismiss post to that workspace and proposal, and the row leaves the batch', async () => {
    handler = r => (r.method === 'POST' ? { body: { ok: true } } : { body: { batches: [batch('ws-a', ['a1', 'a2'])] } })
    const { container } = await render(<LessonProposals workspace="ws-a" />)
    await flush()
    expect(requests[0].url).toContain('workspace=ws-a')
    const row = (id: string) => container.querySelector(`[data-proposal-id="${id}"]`)
    await click(button(row('a1') as Element, 'Accept') as HTMLButtonElement)
    await flush()
    expect(requests.at(-1)).toMatchObject({ method: 'POST' })
    expect(requests.at(-1)?.url).toContain('/admin/lessons-review/proposals/ws-a/a1/accept')
    expect(row('a1')).toBeNull()
    await click(button(row('a2') as Element, 'Dismiss') as HTMLButtonElement)
    await flush()
    expect(requests.at(-1)?.url).toContain('/admin/lessons-review/proposals/ws-a/a2/dismiss')
    expect(container.querySelector('[data-testid="lesson-proposals"]')).toBeNull()
  })
})
