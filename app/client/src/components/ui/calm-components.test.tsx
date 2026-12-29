// @vitest-environment jsdom
/**
 * The Calm shared components (obj 902310, Figma page 11): variants, states
 * and Operator's rules that have to survive later screen cards —
 *  - accent buttons carry the accent-on-solid text token (white on Blue/Clay),
 *  - 'Needs you' is ORANGE (sig-needs) and 'Ready for review' VIOLET (sig-review),
 *  - every loop row has a one-line goal,
 *  - decisions open as a card with options, a recommendation and a note,
 *  - the composer takes dropped files (drop-zone + attached states),
 *  - the drawer section is "Part of this loop" with its one-line explainer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, useState } from 'react'
import fs from 'fs'
import path from 'path'
import { cleanup, click, press, render } from '../../test/render'
import { Button, BUTTON_FORCED_STATE, FORCED_FOCUS, FOCUS_RING, buttonVariantClasses, type ButtonVariant } from './Button'
import { StatusChip, CHIP_LABEL } from './StatusChip'
import { StatusPill } from './Badge'
import { Avatar, initialsOf } from './Avatar'
import { CALM_ICON_NAMES } from './icons'
import { Composer, formatBytes, type ComposerFile } from './Composer'
import { ChatMessage } from './ChatMessage'
import { DecisionCard, DecisionItem, otherOptionKey, type DecisionOption } from './Decision'
import { LoopFeedItem } from './LoopFeedItem'
import { BoardCard } from './BoardCard'
import { Timeline, TimelineRow } from './Timeline'
import { TableRow } from './TableRow'
import { CardDrawerPanel, LOOP_EXPLAINER } from './CardDrawer'
import { ConfirmPanel } from './ConfirmDialog'
import { NavItem, Sidebar, BottomTabs, TopBar } from './Navigation'
import { Tabs } from './Tabs'
import { EmptyState } from './EmptyState'
import { Toast } from './Alert'
import { cn } from './cn'

afterEach(cleanup)

const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger', 'destructive']

describe('Button (31:132)', () => {
  it('the primary (accent) button is accent-solid with the accent-on-solid text token', async () => {
    const { container } = await render(<Button variant="primary">Approve</Button>)
    const cls = container.querySelector('button')!.className
    expect(cls).toContain('bg-accent')
    expect(cls).toContain('text-accent-fg')
    expect(cls).toContain('hover:bg-accent-hover')
    expect(cls).toContain('active:bg-accent-press')
  })

  it('the forced hover / press classes the preview draws are exactly the variant\'s own', () => {
    for (const v of VARIANTS) {
      const cls = buttonVariantClasses(v).split(/\s+/)
      for (const c of BUTTON_FORCED_STATE[v].hover.split(/\s+/)) expect(cls, `${v} hover ${c}`).toContain(`hover:${c}`)
      for (const c of BUTTON_FORCED_STATE[v].press.split(/\s+/)) expect(cls, `${v} press ${c}`).toContain(`active:${c}`)
    }
  })

  it('a forced state replaces the resting fill instead of fighting it', () => {
    expect(cn(buttonVariantClasses('primary'), BUTTON_FORCED_STATE.primary.hover).split(' ')).not.toContain('bg-accent')
  })

  it('the forced focus look is the keyboard focus ring', () => {
    for (const c of FORCED_FOCUS.split(' ')) expect(FOCUS_RING).toContain(`focus-visible:${c}`)
  })

  it('disabled reads as a muted neutral, never a faded accent; destructive is the solid red', async () => {
    const { container } = await render(
      <>
        <Button variant="primary" disabled>Approve</Button>
        <Button variant="destructive">Delete</Button>
      </>,
    )
    const [primary, destructive] = Array.from(container.querySelectorAll('button'))
    expect(primary.disabled).toBe(true)
    expect(primary.className).toContain('disabled:bg-inset')
    expect(primary.className).toContain('disabled:text-disabled')
    expect(destructive.className).toContain('bg-sig-bad')
    expect(destructive.className).toContain('text-on-danger')
  })
})

describe('Status chip (31:110)', () => {
  it('Needs you is orange, Ready for review is violet, Working rides the accent', async () => {
    const { container } = await render(
      <>
        <StatusChip tone="needs" />
        <StatusChip tone="review" />
        <StatusChip tone="working" />
      </>,
    )
    const [needs, review, working] = Array.from(container.querySelectorAll<HTMLElement>('[data-tone]'))
    expect(needs.textContent).toBe('Needs you')
    expect(needs.className).toContain('bg-sig-needs-tint')
    expect(needs.className).toContain('text-sig-needs-text')
    expect(review.textContent).toBe('Ready for review')
    expect(review.className).toContain('bg-sig-review-tint')
    expect(review.className).toContain('text-sig-review-text')
    expect(working.className).toContain('text-accent-text')
    // Never the other way round.
    expect(needs.className).not.toMatch(/review/)
    expect(review.className).not.toMatch(/needs/)
  })

  it('every tone has sentence-case words', () => {
    for (const label of Object.values(CHIP_LABEL)) expect(label).toMatch(/^[A-Z][a-z ]+$/)
  })

  it('StatusPill draws through the chip: needs you orange, AI review violet', async () => {
    const { container } = await render(
      <>
        <StatusPill status="human" />
        <StatusPill status="ai" />
      </>,
    )
    const [human, ai] = Array.from(container.querySelectorAll<HTMLElement>('[data-tone]'))
    expect(human.dataset.tone).toBe('needs')
    expect(human.textContent).toBe('Needs you')
    expect(ai.dataset.tone).toBe('review')
  })
})

describe('Avatar (31:101) and icons (31:6-31:76)', () => {
  it('a person takes one letter, a bot two', () => {
    expect(initialsOf('Sam', 1)).toBe('S')
    expect(initialsOf('Product bot')).toBe('PB')
    expect(initialsOf('sales-ops')).toBe('SO')
    expect(initialsOf('  ')).toBe('?')
  })

  it('names itself, with the status in words', async () => {
    const { container } = await render(<Avatar name="Dev bot" kind="bot" status="needs" />)
    const el = container.querySelector('[role="img"]')!
    expect(el.getAttribute('aria-label')).toBe('Dev bot, needs you')
    expect(el.textContent).toBe('DB')
  })

  it('all 17 Calm icon slots exist', () => {
    expect(CALM_ICON_NAMES).toHaveLength(17)
    expect(CALM_ICON_NAMES).toEqual(expect.arrayContaining(['needs-you', 'bots', 'board', 'loops', 'memory', 'workflows', 'settings', 'search', 'plus', 'attach', 'send', 'stop', 'chevron', 'close', 'check', 'alert', 'more']))
  })
})

function ComposerHarness({ onSubmit, onAdd }: { onSubmit?: () => void; onAdd?: (f: File[]) => void }) {
  const [v, setV] = useState('')
  const [files, setFiles] = useState<ComposerFile[]>([{ name: 'pricing-v2.pdf', size: 2048 }])
  return (
    <Composer
      value={v}
      onChange={setV}
      onSubmit={() => onSubmit?.()}
      files={files}
      onAddFiles={(fs) => { onAdd?.(fs); setFiles((c) => [...c, ...fs.map((f) => ({ name: f.name }))]) }}
      onRemoveFile={(i) => setFiles((c) => c.filter((_, j) => j !== i))}
      to="To General · it hands your request to the right bot"
    />
  )
}

function dragEvent(type: string, files: File[] = []) {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown }
  ev.dataTransfer = { types: ['Files'], files, dropEffect: 'none' }
  return ev
}

describe('Composer (32:50)', () => {
  it('a dragged file shows the drop zone; dropping it attaches it', async () => {
    const onAdd = vi.fn()
    const { container } = await render(<ComposerHarness onAdd={onAdd} />)
    const box = container.querySelector<HTMLElement>('[data-testid="composer"]')!
    expect(box.dataset.state).toBe('idle')
    await act(async () => { box.dispatchEvent(dragEvent('dragenter')) })
    expect(box.dataset.state).toBe('drop')
    expect(box.textContent).toContain('Drop files here to attach them to this message')
    const file = new File(['x'], 'screenshot.png', { type: 'image/png' })
    await act(async () => { box.dispatchEvent(dragEvent('drop', [file])) })
    expect(onAdd).toHaveBeenCalledWith([file])
    expect(box.dataset.state).toBe('idle')
    const chips = Array.from(container.querySelectorAll('[aria-label="Attached files"] li')).map((li) => li.textContent)
    expect(chips.join('|')).toContain('screenshot.png')
  })

  it('a file chip can be removed; the To line sits above the box', async () => {
    const { container } = await render(<ComposerHarness />)
    expect(container.textContent).toContain('To General')
    await click(container.querySelector('[aria-label="Remove pricing-v2.pdf"]'))
    expect(container.querySelector('[aria-label="Attached files"]')).toBeNull()
  })

  it('Enter sends, Shift+Enter does not; Send is off while empty and the send button is the accent', async () => {
    const onSubmit = vi.fn()
    const { container } = await render(
      <Composer value="" onChange={() => undefined} onSubmit={onSubmit} />,
    )
    const send = container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!
    expect(send.disabled).toBe(true)
    expect(send.className).toContain('text-accent-fg')
    await cleanup()
    const r = await render(<Composer value="hello" onChange={() => undefined} onSubmit={onSubmit} />)
    const ta = r.container.querySelector('textarea')!
    await press('Enter', ta, { shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    await press('Enter', ta)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('running swaps Send for Stop; disabled ignores drops', async () => {
    const onStop = vi.fn()
    const onAdd = vi.fn()
    const { container } = await render(
      <>
        <Composer value="" onChange={() => undefined} onSubmit={() => undefined} running onStop={onStop} />
        <Composer value="" onChange={() => undefined} onSubmit={() => undefined} disabled onAddFiles={onAdd} />
      </>,
    )
    await click(container.querySelector('[aria-label="Stop"]'))
    expect(onStop).toHaveBeenCalled()
    const off = container.querySelectorAll<HTMLElement>('[data-testid="composer"]')[1]
    await act(async () => { off.dispatchEvent(dragEvent('drop', [new File(['x'], 'a.txt')])) })
    expect(onAdd).not.toHaveBeenCalled()
    expect(off.dataset.state).toBe('disabled')
  })

  it('formats sizes in plain units', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(248_000)).toBe('242 KB')
    expect(formatBytes(1_320_000)).toBe('1.3 MB')
  })
})

describe('Chat messages (32:93 / 32:96 / 32:104)', () => {
  it('a decision is only a one-line orange pointer in chat', async () => {
    const { container } = await render(
      <ChatMessage role="system" tone="needs">One decision was sent to your Needs you tab: approve the pricing change.</ChatMessage>,
    )
    const el = container.querySelector<HTMLElement>('[data-role="system"]')!
    expect(el.getAttribute('role')).toBe('note')
    expect(el.className).toContain('bg-sig-needs-tint')
    expect(container.querySelector('[data-testid="decision-card"]')).toBeNull()
  })

  it('user, bot and system rows render their own shapes', async () => {
    const { container } = await render(
      <>
        <ChatMessage role="user">Hi</ChatMessage>
        <ChatMessage role="bot" name="Product bot" time="9:16 AM">On it.</ChatMessage>
        <ChatMessage role="system">Loop started</ChatMessage>
      </>,
    )
    expect(Array.from(container.querySelectorAll('[data-role]')).map((e) => e.getAttribute('data-role'))).toEqual(['user', 'bot', 'system'])
    expect(container.textContent).toContain('Product bot9:16 AM')
  })
})

const OPTIONS: DecisionOption[] = [
  { key: 'A', label: 'Raise Pro to $59', pros: ['More per customer'], cons: ['Might slow sign-ups'] },
  { key: 'B', label: 'Keep Pro at $49', pros: ['No risk'], cons: ['Lower margin'] },
]

describe('Decision card (32:111) and item (32:127)', () => {
  it('shows what it needs, the options with pros and cons, the recommendation and a note box', async () => {
    const onDecide = vi.fn()
    function H() {
      const [note, setNote] = useState('')
      const [sel, setSel] = useState<string | undefined>('A')
      return (
        <DecisionCard
          question="Approve the pricing change?"
          loop="Pricing page refresh"
          from="Product bot"
          needs="A yes or no."
          options={OPTIONS}
          recommended="A"
          recommendedAction="Raise for new customers only."
          selected={sel}
          onSelect={setSel}
          note={note}
          onNoteChange={setNote}
          onDecide={onDecide}
          onDismiss={() => undefined}
        />
      )
    }
    const { container } = await render(<H />)
    const text = container.textContent!
    for (const s of ['Needs you', 'Goal: Pricing page refresh · from Product bot', 'What it needs from you', 'Your options', 'Recommended', 'Recommended action', 'Anything the bot should know? (optional)', 'Not now', 'Choose the other option', 'Approve recommended']) {
      expect(text).toContain(s)
    }
    expect(container.querySelectorAll('[aria-label="Pro"]').length).toBe(2)
    expect(container.querySelectorAll('[aria-label="Con"]').length).toBe(2)
    const buttons = Array.from(container.querySelectorAll('button'))
    await click(buttons.find((b) => b.textContent === 'Approve recommended')!)
    expect(onDecide).toHaveBeenLastCalledWith('A', '')
    await click(buttons.find((b) => b.textContent === 'Choose the other option')!)
    expect(onDecide).toHaveBeenLastCalledWith('B', '')
  })

  it('the other option is the selected one when it is not the recommendation', () => {
    expect(otherOptionKey(OPTIONS, 'A')).toBe('B')
    expect(otherOptionKey(OPTIONS, 'A', 'B')).toBe('B')
    expect(otherOptionKey([...OPTIONS, { key: 'C', label: 'Wait' }], 'A', 'C')).toBe('C')
    expect(otherOptionKey([OPTIONS[0]], 'A')).toBeUndefined()
  })

  it('a decision row has the orange chip and a named Review button', async () => {
    const onReview = vi.fn()
    const { container } = await render(
      <DecisionItem question="Send the recap?" summary="214 recipients" meta={['General', 'loop: Q4 recap', '40 min ago']} onReview={onReview} />,
    )
    expect(container.textContent).toContain('General · loop: Q4 recap · 40 min ago')
    expect(container.querySelector('[data-tone="needs"]')).not.toBeNull()
    await click(container.querySelector('[aria-label="Review: Send the recap?"]'))
    expect(onReview).toHaveBeenCalled()
  })
})

describe('Decision item: when it was asked (obj 902545)', () => {
  it('keeps the time out of the truncating meta text so a long title never pushes it off a narrow row', async () => {
    const { container } = await render(
      <div style={{ width: 320 }}>
        <DecisionItem
          question="Send the recap?"
          meta={['General', `card #901740 ${'very long title '.repeat(12)}`]}
          when={<time data-testid="when">3h ago</time>}
          onReview={() => {}}
        />
      </div>,
    )
    const meta = container.querySelector('[data-testid="decision-item-meta"]') as HTMLElement
    expect(meta.className).toContain('flex')
    const [textPart] = [...meta.children] as HTMLElement[]
    expect(textPart.className).toContain('truncate')
    expect(textPart.className).toContain('min-w-0')
    const when = container.querySelector('[data-testid="when"]') as HTMLElement
    expect(textPart.contains(when)).toBe(false)
    expect(when.parentElement?.className).toContain('shrink-0')
    expect(meta.textContent).toMatch(/^General · card #901740 .* · 3h ago$/)
  })
})

describe('Loop feed item (32:240), board card (32:167), timeline, table row', () => {
  // obj 904932: the row leads with plain words. The goal text (written for the bots to check) is not on it.
  it('a goal row shows its plain summary on one clean line under the title', async () => {
    const { container } = await render(
      <LoopFeedItem title="Pricing page refresh" summary="Raise **Pro** to `$59` for [new customers](https://example.com/p)." meta={['Product bot', '3 cards', null, '12 min ago']} tone="working" />,
    )
    const line = container.querySelector<HTMLElement>('[data-testid="loop-summary"]')!
    expect(line.textContent).toBe('Raise Pro to $59 for new customers.')
    expect(line.className).toContain('truncate')
    expect(container.textContent).toContain('Product bot · 3 cards · 12 min ago')
    expect(container.querySelector('[data-testid="loop-goal"]')).toBeNull()
  })

  it('a goal row with no plain summary falls back to its title alone', async () => {
    for (const summary of [undefined, null, '', '  ', 'Q4 recap']) {
      const { container } = await render(<LoopFeedItem title="Q4 recap" summary={summary} tone="needs" />)
      expect(container.querySelector('[data-testid="loop-summary"]')).toBeNull()
      expect(container.querySelector('[data-testid="loop-feed-item"]')!.textContent).toContain('Q4 recap')
      expect(container.textContent).not.toContain('No goal written yet')
      await cleanup()
    }
  })

  it('a board card shows the number, the chip and the owner; selected is marked', async () => {
    const onOpen = vi.fn()
    const { container } = await render(<BoardCard id={902197} title="Do chores" tone="review" owner="Dev bot" selected onOpen={onOpen} />)
    const card = container.querySelector<HTMLButtonElement>('[data-testid="board-card"]')!
    expect(card.textContent).toContain('#902197')
    expect(card.textContent).toContain('Ready for review')
    expect(card.getAttribute('aria-pressed')).toBe('true')
    await click(card)
    expect(onOpen).toHaveBeenCalled()
  })

  it('timeline rows carry their kind and reference chip', async () => {
    const { container } = await render(
      <Timeline>
        <TimelineRow kind="card" cardId={902197} time="Today · 9:41 AM">Moved to Ready for review</TimelineRow>
        <TimelineRow kind="decision" time="Today · 8:50 AM">Asked: merge?</TimelineRow>
        <TimelineRow kind="event">Loop started</TimelineRow>
      </Timeline>,
    )
    const rows = Array.from(container.querySelectorAll('li'))
    expect(rows.map((r) => r.dataset.kind)).toEqual(['card', 'decision', 'event'])
    expect(rows[0].textContent).toContain('Card #902197')
    expect(rows[1].textContent).toContain('Decision')
  })

  it('a table row selects with the keyboard', async () => {
    const onSelect = vi.fn()
    const { container } = await render(<TableRow columns="1fr 1fr" cells={['Pricing decisions', 'Product bot']} onSelect={onSelect} />)
    const row = container.querySelector<HTMLElement>('[role="row"]')!
    await press('Enter', row)
    expect(onSelect).toHaveBeenCalled()
  })
})

describe('Card drawer (32:1453), confirm modal (32:1509), empty state, toast', () => {
  it('the drawer has Goal, Part of this loop with its sentence, Activity and the actions', async () => {
    const { container } = await render(
      <CardDrawerPanel
        title="Do chores"
        tone="working"
        meta="Dev bot · #902197 · opened 2d ago"
        goal="Merge green pull requests."
        loop={{ title: 'PR chores, end to end', href: '/loops/12' }}
        activity={<Timeline><TimelineRow>Moved</TimelineRow></Timeline>}
        actions={<Button>Mark done</Button>}
        onClose={() => undefined}
      />,
    )
    const loop = container.querySelector('[data-testid="part-of-this-loop"]')!
    expect(loop.textContent).toContain('Part of this goal')
    expect(loop.textContent).toContain(LOOP_EXPLAINER)
    expect(loop.querySelector('a')!.getAttribute('href')).toBe('/loops/12')
    expect(LOOP_EXPLAINER).toBe('A goal is one thing, small or large, that a bot keeps moving until a person signs it off. This card is one step of it.')
    expect(container.textContent).toContain('Activity')
    expect(container.querySelector('[aria-label="Close"]')).not.toBeNull()
  })

  it('the confirm modal uses the solid destructive button only when danger', async () => {
    const { container } = await render(
      <>
        <ConfirmPanel title="Close this loop?" confirmLabel="Close loop" />
        <ConfirmPanel title="Delete?" confirmLabel="Delete" danger />
      </>,
    )
    const confirms = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent !== 'Cancel')
    expect(confirms[0].className).toContain('bg-accent')
    expect(confirms[1].className).toContain('bg-sig-bad')
  })

  it('empty state and toast render on Calm tokens', async () => {
    const { container } = await render(
      <>
        <EmptyState title="No goals yet" description="Ask a bot." />
        <Toast title="Goal closed" />
      </>,
    )
    expect(container.textContent).toContain('No goals yet')
    expect(container.querySelector('[role="status"]')!.className).toContain('bg-inverse')
  })
})

describe('Navigation (31:197, 32:356, 32:1239, 32:1282) and Tab (31:188)', () => {
  const NAV = [
    { key: 'needs', label: 'Needs you', icon: 'needs-you' as const, count: 3, countTone: 'needs' as const },
    { key: 'board', label: 'Board', icon: 'board' as const },
  ]

  it('sidebar text is text-secondary, the selected item is the current page, the needs count is orange', async () => {
    const { container } = await render(<Sidebar brand={<span>Brand</span>} items={NAV} activeKey="board" />)
    const links = Array.from(container.querySelectorAll<HTMLElement>('button[aria-current], button:not([aria-current])')).filter((b) => b.textContent)
    const needs = links.find((l) => l.textContent?.startsWith('Needs you'))!
    const board = links.find((l) => l.textContent === 'Board')!
    expect(needs.className).toContain('text-secondary')
    expect(needs.className).not.toMatch(/(^|\s)text-primary(\s|$)/)
    expect(board.getAttribute('aria-current')).toBe('page')
    expect(needs.querySelector('[data-tone="needs"]')!.className).toContain('bg-sig-needs')
    expect(container.querySelector('nav')!.className).toContain('border-line-default')
    expect(container.querySelector('nav')!.className).toContain('bg-sidebar')
  })

  it('a nav item with href is a link; bottom tabs and the top bar render', async () => {
    const { container } = await render(
      <>
        <NavItem label="Goals" icon="loops" href="/loops" selected />
        <BottomTabs items={NAV} activeKey="needs" />
        <TopBar title="Needs you" />
      </>,
    )
    expect(container.querySelector('a[href="/loops"]')!.getAttribute('aria-current')).toBe('page')
    expect(container.querySelectorAll('nav button').length).toBe(2)
    expect(container.querySelector('h1')!.textContent).toBe('Needs you')
  })

  it('the selected tab is underlined in the accent; a disabled tab is marked', async () => {
    const { container } = await render(
      <Tabs value="chat" onChange={() => undefined} items={[{ key: 'chat', label: 'Chat' }, { key: 'setup', label: 'Setup', disabled: true }]} />,
    )
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'))
    expect(tabs[0].className).toContain('data-[selected]:after:bg-accent-solid')
    expect(tabs[1].hasAttribute('disabled') || tabs[1].getAttribute('aria-disabled') === 'true' || tabs[1].hasAttribute('data-disabled')).toBe(true)
  })
})

describe('scoped themes for the preview (index.css)', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', '..', 'index.css'), 'utf8')
  it('light and dark can paint one subtree, and the brand inputs stay on :root only', () => {
    expect(css).toMatch(/:root,\s*\.theme-scope-light,\s*\.theme-scope-dark \{/)
    expect(css).toMatch(/:root\[data-theme="dark"\],\s*\.theme-scope-dark \{/)
    expect(css).toMatch(/\.theme-scope-dark\.brand-scope,/)
    const shared = css.slice(css.indexOf('.theme-scope-dark {'), css.indexOf(':root[data-theme="dark"],'))
    expect(shared).not.toMatch(/--accent:\s*#/)
  })
})
