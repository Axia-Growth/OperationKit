// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { UserBubble } from './ChatItems'

// obj 905146: what the person types is drawn with the same safe Markdown
// renderer as the bot's replies. Before, **bold**, `code` and "- item" showed
// as raw markers. Raw HTML in a message is still only ever text.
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
  delete (window as unknown as { __pwned?: boolean }).__pwned
})

const show = (content: string) =>
  flushSync(() => root.render(<UserBubble m={{ content, images: [], created_at: '2026-12-27 03:00:00' }} />))
const body = () => host.querySelector<HTMLElement>('[data-testid="user-message-text"]')!

describe('a person\'s message renders Markdown', () => {
  it('shows bold, inline code and a bulleted list as elements, not raw markers', () => {
    show('Please ship **today**, run `npm test` first:\n- update the changelog\n- tag the release')
    const el = body()
    expect(el.querySelector('strong')?.textContent).toBe('today')
    expect(el.querySelector('code')?.textContent).toBe('npm test')
    // The shared renderer draws a list item as a bullet row (a • and the text).
    const items = [...el.querySelectorAll('div.flex')]
    expect(items.map(i => i.textContent)).toEqual(['•update the changelog', '•tag the release'])
    expect(el.textContent).not.toContain('**')
    expect(el.textContent).not.toContain('`')
    expect(el.textContent).not.toMatch(/^- /m)
    expect(el.textContent).not.toContain('- update')
  })

  it('renders italics, a fenced code block, a numbered list and a link', () => {
    show('*note* see [the docs](https://example.com/docs)\n1. first\n2. second\n```\nconst a = 1\n```')
    const el = body()
    expect(el.querySelector('em')?.textContent).toBe('note')
    expect(el.querySelector('pre code')?.textContent).toBe('const a = 1')
    const a = el.querySelector('a')!
    expect(a.getAttribute('href')).toBe('https://example.com/docs')
    expect(a.getAttribute('rel')).toContain('noopener')
    expect(el.textContent).toContain('1.first')
  })

  it('keeps every line break as typed', () => {
    show('line one\nline two\n\nline four')
    expect(body().querySelectorAll('br').length).toBe(3)
    expect(body().textContent).toBe('line oneline twoline four')
  })

  it('shows raw HTML as text: no script, img or handler is created or run', () => {
    const evil = '<script>window.__pwned = true</script><img src=x onerror="window.__pwned = true"> <b onclick="window.__pwned = true">hi</b>'
    show(evil)
    const el = body()
    expect(el.querySelector('script')).toBeNull()
    expect(el.querySelector('img')).toBeNull()
    expect(el.querySelector('b')).toBeNull()
    expect(el.querySelector('[onerror], [onclick]')).toBeNull()
    expect(el.textContent).toBe(evil)
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined()
  })

  it('does not turn a javascript: link into a link, and keeps HTML inside a code block as text', () => {
    show('[click](javascript:alert(1))\n```\n<img src=x onerror=alert(1)>\n```')
    const el = body()
    expect(el.querySelector('a')).toBeNull()
    expect(el.querySelector('img')).toBeNull()
    expect(el.querySelector('pre code')?.textContent).toBe('<img src=x onerror=alert(1)>')
  })
})
