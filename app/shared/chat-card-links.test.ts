import { describe, expect, it } from 'vitest'
import { cardAppPath, cardLinkLine, chatCardRef, pullRequestLinkLine, splitChatCardFooter } from './chat-card-links.js'

// obj 902872 — a platform message about a card ends with links, and the bot
// chat turns them into a control. Never a bare URL nobody can tap.

describe('link lines the server writes', () => {
  it('writes the card as a markdown link', () => {
    expect(cardLinkLine(902672, 'https://ok.test/o/902672')).toBe('[Open card #902672](https://ok.test/o/902672)')
  })

  it('writes the pull request as a markdown link, or nothing without a usable URL', () => {
    expect(pullRequestLinkLine('https://github.com/acme/app/pull/7')).toBe('[Open pull request](https://github.com/acme/app/pull/7)')
    expect(pullRequestLinkLine(null)).toBeNull()
    expect(pullRequestLinkLine('')).toBeNull()
    expect(pullRequestLinkLine('javascript:alert(1)')).toBeNull()
    expect(pullRequestLinkLine('https://github.com/acme/app/pull/7) [x](https://evil.test')).toBeNull()
  })

  it('the in-app path is same-origin', () => {
    expect(cardAppPath(12)).toBe('/o/12')
  })
})

describe('splitChatCardFooter', () => {
  it('takes the new link lines off the end', () => {
    const body = ['Your job finished — card #12 "Report".', '', 'Built it.', '', '[Open pull request](https://github.com/acme/app/pull/7)', '', '[Open card #12](https://ok.test/o/12)'].join('\n')
    expect(splitChatCardFooter(body)).toEqual({ text: 'Your job finished — card #12 "Report".\n\nBuilt it.', prUrl: 'https://github.com/acme/app/pull/7', hadCardLine: true })
  })

  it('takes the OLD bare-URL lines off too, so stored messages get the control', () => {
    const body = ['Your job finished — card #12 "Report".', '', 'Built it.', '', 'Pull request: https://github.com/acme/app/pull/7', '', 'Open the card: https://ok.test/o/12'].join('\n')
    expect(splitChatCardFooter(body)).toEqual({ text: 'Your job finished — card #12 "Report".\n\nBuilt it.', prUrl: 'https://github.com/acme/app/pull/7', hadCardLine: true })
  })

  it('leaves a URL inside the summary alone, and a message with no footer unchanged', () => {
    const body = 'Done.\n\nPull request: https://github.com/acme/app/pull/7\n\nThen I checked it twice.'
    expect(splitChatCardFooter(body)).toEqual({ text: body, prUrl: null, hadCardLine: false })
    const mid = 'Open the card: https://ok.test/o/1\nmore text\n\n[Open card #12](https://ok.test/o/12)'
    expect(splitChatCardFooter(mid).text).toBe('Open the card: https://ok.test/o/1\nmore text')
  })
})

describe('chatCardRef', () => {
  const body = 'Your job finished — card #12 "Report".\n\nBuilt it.\n\n[Open card #12](https://ok.test/o/12)'

  it('a job result points at its card', () => {
    expect(chatCardRef({ role: 'assistant', content: body, meta: { bot_job: 12, kind: 'completed' } })).toEqual({ cardId: 12, prUrl: null, text: 'Your job finished — card #12 "Report".\n\nBuilt it.' })
  })

  it('a merge notice points at its card and pull request, text unchanged', () => {
    const m = { role: 'assistant', content: 'Merged PR #7 for card #12 on my own.', meta: { kind: 'standing_merge', objective_id: 12, pr_url: 'https://github.com/acme/app/pull/7' } }
    expect(chatCardRef(m)).toEqual({ cardId: 12, prUrl: 'https://github.com/acme/app/pull/7', text: m.content })
  })

  it('an ordinary bot answer is never touched, whatever it says', () => {
    expect(chatCardRef({ role: 'assistant', content: body, meta: null })).toBeNull()
    expect(chatCardRef({ role: 'assistant', content: body, meta: { provider_label: 'Claude' } })).toBeNull()
    expect(chatCardRef({ role: 'assistant', content: body, meta: { objective_id: 12 } })).toBeNull()
    expect(chatCardRef({ role: 'user', content: body, meta: { bot_job: 12 } })).toBeNull()
    expect(chatCardRef({ role: 'assistant', content: 'x', meta: { kind: 'card_wake_cap', objective_id: 0 } })).toBeNull()
  })
})
