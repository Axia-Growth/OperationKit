import { describe, it, expect } from 'vitest'
import { hasReviewTags, plainReviewText, reviewDisplay } from './chat-review-tags.js'
import { chatCardRef } from './chat-card-links.js'

const RAW = [
  'Let me check the PR head first. I will run the tests and then decide.',
  'Tests ran: 14 passed. Now writing the verdict.',
  '',
  '<mode>api</mode>',
  '<verdict>pass</verdict>',
  '<findings>',
  '[PASS] c1: the server test builds the message and it has no tags',
  '- [PASS] c2: the bubble shows a plain line',
  '2. [PASS] c3: gate tests unchanged',
  '</findings>',
].join('\n')

describe('plainReviewText (obj 905144)', () => {
  it('turns a raw review answer into a verdict line and a findings list', () => {
    expect(plainReviewText(RAW)).toBe([
      'AI review: Passed',
      '',
      'Findings:',
      '',
      '- [PASS] c1: the server test builds the message and it has no tags',
      '- [PASS] c2: the bubble shows a plain line',
      '- [PASS] c3: gate tests unchanged',
    ].join('\n'))
  })

  it('drops everything before the verdict and every tag', () => {
    const out = plainReviewText(RAW)
    expect(out).not.toContain('Let me check')
    expect(out).not.toContain('Now writing the verdict')
    expect(out).not.toMatch(/[<>]/)
    expect(out).not.toContain('api')
  })

  it('names each verdict in plain words', () => {
    expect(plainReviewText('<verdict>fail</verdict><findings>x is broken</findings>')).toBe('AI review: Failed\n\nFindings:\n\n- x is broken')
    expect(plainReviewText('<VERDICT> Blocked </VERDICT>')).toBe('AI review: Blocked')
    expect(plainReviewText('<verdict>maybe</verdict>')).toBe('AI review: no verdict given')
  })

  it('uses the final verdict and findings when the reviewer wrote more than one', () => {
    const d = reviewDisplay('First look: <verdict>pass</verdict><findings>draft</findings>\n\nAPI returned 500.\n<verdict>fail</verdict>\n<findings>api-create returns 500</findings>')
    expect(d).toEqual({ verdict: 'Failed', findings: ['api-create returns 500'] })
  })

  it('still cleans a summary that was cut off before the closing tag', () => {
    const out = plainReviewText('thinking…\n<verdict>pass</verdict>\n<mode>api</mode>\n<findings>\n[PASS] c1: fine\n[PASS] c2: also fi')
    expect(out).toBe('AI review: Passed\n\nFindings:\n\n- [PASS] c1: fine\n- [PASS] c2: also fi')
  })

  it('leaves ordinary text exactly as written', () => {
    for (const t of ['Shipped the fix.', 'a < b and c > d', 'Use <div> here.\n\n- one\n- two', '']) {
      expect(plainReviewText(t)).toBe(t)
      expect(hasReviewTags(t)).toBe(false)
      expect(reviewDisplay(t)).toBeNull()
    }
  })
})

describe('chatCardRef: a job message stored with raw review tags (obj 905144)', () => {
  const stored = ['Your job finished — card #904973 "Fix the header".', '', RAW, '', '[Open pull request](https://github.com/acme/app/pull/7)', '', '[Open card #904973](https://ok.test/o/904973)'].join('\n')

  it('keeps the platform line, then the verdict and findings, and no tags', () => {
    const ref = chatCardRef({ role: 'assistant', content: stored, meta: { bot_job: 904973, kind: 'completed' } as never })!
    expect(ref.cardId).toBe(904973)
    expect(ref.prUrl).toBe('https://github.com/acme/app/pull/7')
    expect(ref.text.split('\n').slice(0, 3)).toEqual(['Your job finished — card #904973 "Fix the header".', '', 'AI review: Passed'])
    expect(ref.text).toContain('- [PASS] c2: the bubble shows a plain line')
    expect(ref.text).not.toMatch(/<\/?(verdict|mode|findings)/i)
    expect(ref.text).not.toContain('Let me check')
  })

  it('does not change a clean job message or an ordinary bot answer', () => {
    const clean = 'Your job finished — card #5 "X".\n\nShipped the fix.\n\n[Open card #5](https://ok.test/o/5)'
    expect(chatCardRef({ role: 'assistant', content: clean, meta: { bot_job: 5 } as never })!.text).toBe('Your job finished — card #5 "X".\n\nShipped the fix.')
    // An ordinary answer that talks about the tags is not a job message: never rewritten.
    expect(chatCardRef({ role: 'assistant', content: 'The reviewer writes <verdict>pass</verdict>.', meta: null })).toBeNull()
  })
})
