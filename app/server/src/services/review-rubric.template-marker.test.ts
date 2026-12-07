/**
 * hasTemplateMarker is a linear scan that replaced the one-regex TEMPLATE_MARKER
 * (obj 902562, CodeQL js/polynomial-redos). It must answer exactly as the old regex did.
 */
import { describe, expect, it } from 'vitest'
import { hasTemplateMarker } from './review-rubric.js'

// The regex as it shipped before obj 902562, kept here ONLY as the reference.
const OLD = /\blorem ipsum\b|\[\s*(?:tbd|todo|to be filled|fill(?: me)? in|placeholder|criterion)[^\]]*\]|<\s*(?:criterion|tbd|todo|placeholder|fill[^>]*)>|\{\{[^{}]*\}\}/i

const FIXED = [
  '', 'plain text', 'Lorem ipsum dolor', 'xlorem ipsum', 'lorem ipsumx', 'LOREM IPSUM',
  '[TBD]', '[ tbd later ]', '[tbd', 'tbd]', '[todo: x]', '[To Be Filled]', '[fill in]', '[fill me in]', '[fill  in]',
  '[fillin]', '[placeholder]', '[criterion 1]', '[criteria]', '[\ttodo]', '[ \n todo ]', '[[todo]', '[todo]]', '[x todo]',
  '<tbd>', '< tbd >', '<tbd >', '<TODO>', '<criterion>', '<placeholder>', '<fill>', '<fill here>', '<fillx', '<fill',
  '< fill me >', '<<fill>', '<todo', 'todo>', '<todox>',
  '{{x}}', '{{}}', '{{ name }}', '{{{x}}}', '{{x}', '{x}}', '{{x{y}}', '{{x}y}}', '{{', '}}', '{{{{', '}}}}', '{{x}}}',
  'İ[todo]', '[İtodo]', 'K[todo]', '[ todo]', '[ todo]', '[﻿todo]',
  'a criterion that is long enough [tbd: owner] to check',
]

describe('hasTemplateMarker matches the old TEMPLATE_MARKER regex', () => {
  for (const s of FIXED) {
    it(JSON.stringify(s), () => {
      expect(hasTemplateMarker(s)).toBe(OLD.test(s))
    })
  }

  it('on 20,000 random strings over the marker alphabet', () => {
    const pieces = ['[', ']', '<', '>', '{', '}', ' ', '\t', 'tbd', 'todo', 'to be filled', 'fill', ' me', ' in', 'in',
      'placeholder', 'criterion', 'TODO', 'Fill', 'lorem', ' ipsum', 'lorem ipsum', 'x', 'a', '.', '\n']
    let seed = 902562
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed }
    for (let n = 0; n < 20000; n++) {
      let s = ''
      const len = rnd() % 12
      for (let i = 0; i < len; i++) s += pieces[rnd() % pieces.length]
      if (hasTemplateMarker(s) !== OLD.test(s)) throw new Error(`differs on ${JSON.stringify(s)}`)
    }
  })
})

describe('hasTemplateMarker is linear', () => {
  const hostile = [
    '{'.repeat(200_000),
    '{{'.repeat(100_000) + 'x',
    '['.repeat(200_000),
    '[todo'.repeat(40_000),
    '<fill'.repeat(40_000),
    '< '.repeat(100_000),
    '[' + ' '.repeat(200_000),
    '{{' + 'a'.repeat(200_000) + '}',
  ]
  for (const s of hostile) {
    it(`${s.length} chars of ${JSON.stringify(s.slice(0, 6))}… in well under a second`, () => {
      const t = performance.now()
      const r = hasTemplateMarker(s)
      expect(performance.now() - t).toBeLessThan(500)
      expect(typeof r).toBe('boolean')
    })
  }
})
