/* obj 905480 — the agent row on /chat: a crisp unread count, no wide pills.

   Before: "Full access" + the unread circle + "3 needs you" sat on one line and
   the last pill was clipped. Now the row's second line holds the preview (the
   only part that truncates), the Full access shield and the unread count; waiting
   decisions are the orange dot on the avatar, ready-to-close goals a violet one.
   The words stay reachable: screen-reader text in the row and the row's tooltip.

   jsdom does no layout, so the structure and classes are asserted here; the
   real-browser proof at 1280px and 390px is on the pull request. */
import { describe, it, expect, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { BotAttentionDot, BotLoopChip, PendingBadge, botRowTitle } from './BotSidebar'
import { FullAccessBadge } from './FullAccessBadge'
import type { ChatAgentInfo, SidebarBot } from './types'
import type { BotLoopCounts } from '../loops/loops-api'

const counts = (over: Partial<BotLoopCounts> = {}): BotLoopCounts => ({ active: 2, needs_you: 0, review: 0, closable_review: 0, closed: 0, ...over })
const agent = {
  slug: 'dev-bot', name: 'Dev Bot', description: '',
  full_access: { workspaces: [{ workspace: 'operationkit', expires_at: null }] },
} as unknown as ChatAgentInfo
const entry = (over: Record<string, unknown> = {}) => ({ slug: 'dev-bot', unread: true, unread_count: 12, last_message: null, ...over }) as unknown as SidebarBot

let root: Root | null = null
let host: HTMLDivElement | null = null
function render(node: React.ReactNode): HTMLDivElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  flushSync(() => root!.render(node))
  return host
}
afterEach(() => {
  root?.unmount()
  host?.remove()
  root = null
  host = null
})

describe('agent row marks (obj 905480)', () => {
  it('shows an orange avatar dot when decisions wait, with the count as its tooltip', () => {
    const el = render(<BotAttentionDot counts={counts({ needs_you: 3 })} />)
    const dot = el.querySelector('[data-testid="bot-attention-dot"]')!
    expect(dot.getAttribute('data-tone')).toBe('needs')
    expect(dot.className).toContain('bg-sig-needs')
    expect(dot.getAttribute('title')).toBe('3 needs you')
    // A dot has no text, so there is nothing to clip.
    expect(dot.textContent).toBe('')
  })

  it('shows no dot when nothing waits', () => {
    const el = render(<BotAttentionDot counts={counts()} />)
    expect(el.querySelector('[data-testid="bot-attention-dot"]')).toBeNull()
    expect(render(<BotAttentionDot counts={undefined} />).querySelector('[data-testid="bot-attention-dot"]')).toBeNull()
  })

  it('shows a violet dot for goals that are ready to close, and orange wins when both apply', () => {
    const review = render(<BotAttentionDot counts={counts({ review: 2, closable_review: 2 })} />).querySelector('[data-testid="bot-attention-dot"]')!
    expect(review.getAttribute('data-tone')).toBe('review')
    expect(review.className).toContain('bg-sig-review')
    expect(review.getAttribute('title')).toBe('2 ready to close')
    const both = render(<BotAttentionDot counts={counts({ needs_you: 1, review: 2, closable_review: 2 })} />).querySelector('[data-testid="bot-attention-dot"]')!
    expect(both.getAttribute('data-tone')).toBe('needs')
  })

  it('keeps the loop label in the row for screen readers only (no visible pill)', () => {
    const chip = render(<BotLoopChip counts={counts({ needs_you: 3 })} />).querySelector('[data-testid="bot-loop-label"]')!
    expect(chip.textContent).toBe('3 needs you')
    expect(chip.className).toBe('sr-only')
  })

  it('the row Full access mark is the shield alone, with the sentence as tooltip and screen-reader text', () => {
    const badge = render(<FullAccessBadge access={agent.full_access} variant="row" />).querySelector('[data-full-access-badge]')!
    expect(badge.getAttribute('title')).toBe('Full access in operationkit')
    expect(badge.querySelector('.sr-only')!.textContent).toBe('Full access in operationkit')
    expect(badge.querySelector('[aria-hidden="true"]:not(svg)')).toBeNull()
    expect(badge.className).toContain('shrink-0')
  })

  it('the unread count is a fixed-size, non-shrinking badge that shows the whole number', () => {
    const badge = render(<PendingBadge entry={entry()} />).querySelector('[data-pending-badge]')!
    expect(badge.textContent).toBe('12')
    expect(badge.className).toContain('shrink-0')
    expect(badge.className).toContain('min-w-[20px]')
    expect(badge.className).not.toContain('truncate')
  })

  it('the row tooltip names the unread count, the waiting decisions and Full access', () => {
    const title = botRowTitle(agent, entry(), counts({ needs_you: 3 }), true)
    expect(title).toContain('Dev Bot')
    expect(title).toContain('12')
    expect(title).toContain('3 needs you')
    expect(title).toContain('Full access in operationkit')
    // Loops off: no loop words; nothing unread and no Full access: the name alone.
    const plain = { ...agent, full_access: null } as unknown as ChatAgentInfo
    expect(botRowTitle(plain, entry({ unread: false, unread_count: 0 }), undefined, false)).toBe('Dev Bot')
  })
})
