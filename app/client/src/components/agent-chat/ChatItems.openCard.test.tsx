// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { AssistantBubble } from './ChatItems'
import { MessageRow } from './MessageRow'

// obj 902872: a "Your job finished" message ended with the text
// "Open the card: https://…", which the chat never made tappable. It now shows
// a real control that opens the card inside the app.
const agent = { slug: 'dev', name: 'Operation Kit Dev', avatar: 'OK', colour: 'blue' } as never
const msg = (content: string, meta: Record<string, unknown> | null) =>
  ({ id: 1, role: 'assistant', content, provider: null, model: null, tool_name: null, meta, images: [], created_at: '2026-12-11 16:29:06' }) as never

const OLD = ['Your job finished — card #902672 "Fix the header".', '', 'Shipped the fix.', '', 'Pull request: https://github.com/acme/app/pull/7', '', 'Open the card: https://ok.test/o/902672'].join('\n')
const NEW = ['Your job finished — card #902672 "Fix the header".', '', 'Shipped the fix.', '', '[Open pull request](https://github.com/acme/app/pull/7)', '', '[Open card #902672](https://ok.test/o/902672)'].join('\n')

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

const openCard = () => host.querySelector<HTMLAnchorElement>('[data-testid="chat-open-card"]')
const openPr = () => host.querySelector<HTMLAnchorElement>('[data-testid="chat-open-pr"]')
const prose = () => host.querySelector('.cc-prose')

describe('job-finished message: Open card control', () => {
  for (const [name, body] of [['a message stored before the fix (bare URLs)', OLD], ['a message in the new format (markdown links)', NEW]] as const) {
    it(`${name} shows a link that opens the card in the app`, () => {
      flushSync(() => root.render(<AssistantBubble m={msg(body, { bot_job: 902672, delivery: 'bot_completed_902672', kind: 'completed' })} agent={agent} />))
      const a = openCard()!
      expect(a).not.toBeNull()
      expect(a.tagName).toBe('A')
      expect(a.getAttribute('href')).toBe('/o/902672')
      // In-app: same origin, same tab (a new tab would leave the installed app).
      expect(a.hasAttribute('target')).toBe(false)
      expect(a.textContent).toContain('Open card #902672')
      // A touch target on phones.
      expect(a.className).toContain('min-h-[44px]')
      // The pull request is a real link too, in a new tab.
      const pr = openPr()!
      expect(pr.getAttribute('href')).toBe('https://github.com/acme/app/pull/7')
      expect(pr.getAttribute('target')).toBe('_blank')
      expect(pr.getAttribute('rel')).toContain('noopener')
      // The text keeps the result and loses the dead link lines.
      expect(prose()!.textContent).toContain('Your job finished — card #902672')
      expect(prose()!.textContent).toContain('Shipped the fix.')
      expect(prose()!.textContent).not.toContain('Open the card:')
      expect(prose()!.textContent).not.toContain('https://')
    })
  }

  it('a result with no pull request shows only the card control', () => {
    flushSync(() => root.render(<AssistantBubble m={msg('Your job stopped — card #5 "X" is now cancelled.\n\nOpen the card: https://ok.test/o/5', { bot_job: 5, kind: 'blocked' })} agent={agent} />))
    expect(openCard()!.getAttribute('href')).toBe('/o/5')
    expect(openPr()).toBeNull()
  })

  it('renders through MessageRow, the row the conversation uses', () => {
    const noop = async () => {}
    flushSync(() => root.render(<MessageRow m={msg(NEW, { bot_job: 902672, kind: 'completed' })} agent={agent} onSend={noop} onDiscard={noop} onSave={noop} />))
    expect(openCard()!.getAttribute('href')).toBe('/o/902672')
  })

  it('a merge notice names its card and pull request with controls, text unchanged', () => {
    const text = 'Merged PR #7 for card #12 on my own, under your standing merge grant #3: AI review passed and CI was green.'
    flushSync(() => root.render(<AssistantBubble m={msg(text, { kind: 'standing_merge', objective_id: 12, pr_number: 7, pr_url: 'https://github.com/acme/app/pull/7' })} agent={agent} />))
    expect(openCard()!.getAttribute('href')).toBe('/o/12')
    expect(openPr()!.getAttribute('href')).toBe('https://github.com/acme/app/pull/7')
    expect(prose()!.textContent).toBe(text)
  })

  it('an ordinary bot answer is rendered as written, with no control', () => {
    flushSync(() => root.render(<AssistantBubble m={msg(OLD, { provider_label: 'Claude' })} agent={agent} />))
    expect(host.querySelector('[data-testid="chat-card-actions"]')).toBeNull()
    expect(prose()!.textContent).toContain('Open the card: https://ok.test/o/902672')
    // A markdown link a bot writes is still a tappable link.
    flushSync(() => root.render(<AssistantBubble m={msg('See [card #12](https://ok.test/o/12).', null)} agent={agent} />))
    expect(prose()!.querySelector('a')!.getAttribute('href')).toBe('https://ok.test/o/12')
  })
})

// obj 905144: a job message stored before the server fix holds the reviewer's
// raw answer. The bubble shows a plain verdict line and the findings as a list.
describe('job-finished message stored with raw AI-review tags', () => {
  const RAW_OLD = [
    'Your job finished — card #904973 "Fix the header".',
    '',
    'Let me look at the PR head and run the server tests before I decide.',
    'All 14 tests passed. Writing the verdict now.',
    '',
    '<mode>api</mode>',
    '<verdict>pass</verdict>',
    '<findings>',
    '[PASS] c1: message text has no tags',
    '[PASS] c2: bubble shows a plain verdict line',
    '</findings>',
    '',
    '[Open pull request](https://github.com/acme/app/pull/7)',
    '',
    '[Open card #904973](https://ok.test/o/904973)',
  ].join('\n')

  it('shows a plain verdict line and the findings list, with no angle-bracket tags', () => {
    flushSync(() => root.render(<AssistantBubble m={msg(RAW_OLD, { bot_job: 904973, delivery: 'bot_completed_904973', kind: 'completed' })} agent={agent} />))
    const text = prose()!.textContent ?? ''
    expect(text).toContain('Your job finished — card #904973')
    expect(text).toContain('AI review: Passed')
    // The chat's markdown draws a list row as a bullet and the item text.
    const items = Array.from(prose()!.querySelectorAll('div.flex > span:last-child')).map(el => el.textContent?.trim())
    expect(Array.from(prose()!.querySelectorAll('div.flex > span:first-child')).map(el => el.textContent)).toEqual(['•', '•'])
    expect(items).toEqual(['[PASS] c1: message text has no tags', '[PASS] c2: bubble shows a plain verdict line'])
    // No raw tags, as text or as stray elements, and none of the reviewer's notes.
    expect(text).not.toMatch(/[<>]/)
    expect(text).not.toMatch(/verdict>|mode>|findings>/i)
    expect(prose()!.querySelector('verdict, mode, findings')).toBeNull()
    expect(host.textContent).not.toContain('Let me look')
    expect(host.textContent).not.toContain('Writing the verdict now')
    expect(text).not.toContain('api')
    // The card and pull request controls still work.
    expect(openCard()!.getAttribute('href')).toBe('/o/904973')
    expect(openPr()!.getAttribute('href')).toBe('https://github.com/acme/app/pull/7')
  })

  it('shows Failed and Blocked in plain words', () => {
    for (const [raw, word] of [['fail', 'Failed'], ['blocked', 'Blocked']] as const) {
      const body = `Your job stopped — card #7 "X" is now blocked.\n\nnotes first\n<verdict>${raw}</verdict>\n<findings>thing A is broken</findings>\n\nOpen the card: https://ok.test/o/7`
      flushSync(() => root.render(<AssistantBubble m={msg(body, { bot_job: 7, kind: 'blocked' })} agent={agent} />))
      expect(prose()!.textContent).toContain(`AI review: ${word}`)
      expect(prose()!.querySelector('div.flex > span:last-child')!.textContent).toContain('thing A is broken')
      expect(prose()!.textContent).not.toMatch(/[<>]/)
      expect(prose()!.textContent).not.toContain('notes first')
    }
  })
})
