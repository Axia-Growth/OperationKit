import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { TrustProposals, streakLine, type TrustGateItem } from './TrustProposals'
import { render, click, cleanup } from '../../test/render'

/* obj 904839 — trust proposals on Needs you: only the person's own, Accept /
   Keep asking me on a proposal, Ask me again on an open gate, nothing while
   the switch is off. */

interface Req { url: string; method: string }
let requests: Req[] = []
let handler: (r: Req) => { status?: number; body: unknown } = () => ({ body: {} })

const gate = (over: Partial<TrustGateItem> = {}): TrustGateItem => ({
  id: 7, workspace: 'ops', agent_slug: 'setup-bot', category: 'bot_setup', state: 'proposed', streak_count: 9, streak_rate: 1,
  opened_at: null, tightened_at: null, tighten_reason: null, can_accept: true, can_decline: true, can_close: false, ...over,
})

beforeEach(() => {
  requests = []
  handler = () => ({ body: { enabled: false, gates: [] } })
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

describe('TrustProposals', () => {
  it('switch off: renders nothing', async () => {
    const { container } = await render(<TrustProposals />)
    await flush()
    expect(container.querySelector('[data-testid="trust-proposals"]')).toBeNull()
    expect(requests[0].url).toContain('/decisions/trust-gates')
  })

  it('a proposal shows Accept and Keep asking me; Accept opens it', async () => {
    handler = r => r.method === 'POST'
      ? { body: { gate: gate({ state: 'open', can_accept: false, can_decline: false, can_close: true }) } }
      : { body: { enabled: true, gates: [gate(), gate({ id: 8, state: 'ask' })] } }
    const { container } = await render(<TrustProposals />)
    await flush()
    const rows = container.querySelectorAll('[data-testid="trust-gate"]')
    expect(rows).toHaveLength(1) // an "ask" row is not shown
    expect(rows[0].textContent).toContain('setup-bot')
    expect(rows[0].textContent).toContain('100% of 9 answers')
    expect(button(rows[0], 'Keep asking me')).not.toBeNull()
    await click(button(rows[0], 'Accept')!)
    await flush()
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/decisions/trust-gates/7/accept'))).toBe(true)
    const after = container.querySelector('[data-testid="trust-gate"]')!
    expect(after.getAttribute('data-state')).toBe('open')
    expect(button(after, 'Ask me again')).not.toBeNull()
    expect(button(after, 'Accept')).toBeNull()
  })

  it('filters to the workspace when one is given', async () => {
    handler = () => ({ body: { enabled: true, gates: [gate(), gate({ id: 9, workspace: 'other' })] } })
    const { container } = await render(<TrustProposals workspace="other" />)
    await flush()
    const rows = container.querySelectorAll('[data-testid="trust-gate"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].getAttribute('data-gate-id')).toBe('9')
  })

  it('streakLine', () => {
    expect(streakLine({ streak_count: 10, streak_rate: 0.9 })).toBe('You took the recommendation on 90% of 10 answers in the last 30 days')
  })
})
