/**
 * obj 904934 — Operator's design review (Dec 22): board card details were "tiny
 * faint grey text". Every piece of detail text on the card face (status pill,
 * #number, owner, PR link, sub-card count, time) must meet WCAG AA for normal
 * text, 4.5:1, on the card surface in the light AND the dark theme.
 *
 * The ratios are computed from the real tokens in index.css, with the brand
 * values the app writes at runtime (brandCssVars), so a token edit that drops
 * a card colour below AA fails here.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { brandCssVars } from '../../../shared/brand-color'
import { DEFAULT_BRANDING } from '../hooks/useBranding'
import { tokenContrast, type Theme } from './boardCardContrast'

const css = readFileSync(path.resolve(__dirname, '..', 'index.css'), 'utf8')
const cardSource = readFileSync(path.resolve(__dirname, 'PreviewCard.tsx'), 'utf8')
const brand = brandCssVars(DEFAULT_BRANDING.tokens)
const AA = 4.5
const CARD = '--bg-raised'

/** [what it is on the card, text token, backgrounds bottom to top]. */
const DETAIL_TEXT: [string, string, string[]][] = [
  ['title', '--text-primary', [CARD]],
  ['#number, owner, sub-card count, time', '--text-secondary', [CARD]],
  ['PR link', '--accent-text', [CARD]],
  ['pill: Needs you', '--sig-needs-text', [CARD, '--sig-needs-tint']],
  ['pill: Review', '--sig-review-text', [CARD, '--sig-review-tint']],
  ['pill: Working / AI review', '--accent-text', [CARD, '--accent-tint']],
  ['pill: Done', '--sig-ok-text', [CARD, '--sig-ok-tint']],
  ['pill: Waiting / Retrying', '--sig-warn-text', [CARD, '--sig-warn-tint']],
  ['pill: Blocked', '--sig-bad-text', [CARD, '--sig-bad-tint']],
  ['pill: Planning / Queued', '--text-secondary', [CARD, '--bg-inset']],
]

describe('board card text contrast (obj 904934)', () => {
  for (const theme of ['light', 'dark'] as Theme[]) {
    it.each(DETAIL_TEXT)(`${theme}: %s meets AA (4.5:1)`, (_what, fg, bgs) => {
      expect(tokenContrast(css, theme, fg, bgs, brand)).toBeGreaterThanOrEqual(AA)
    })
  }

  it('the old faint grey (text-tertiary) does not meet AA, which is why the card no longer uses it for text', () => {
    expect(tokenContrast(css, 'light', '--text-tertiary', [CARD])).toBeLessThan(AA)
    expect(tokenContrast(css, 'dark', '--text-tertiary', [CARD])).toBeLessThan(AA)
    // Only icons (aria-hidden) may be tertiary on the card; no text element is.
    const tertiary = [...cardSource.matchAll(/className="[^"]*text-tertiary[^"]*"/g)].map(m => m[0])
    expect(tertiary).toEqual([])
  })

  it('reads the tokens it claims to: light and dark differ, and alpha tints are flattened onto the card', () => {
    expect(tokenContrast(css, 'light', '--text-secondary', [CARD])).toBeCloseTo(5.35, 1)
    expect(tokenContrast(css, 'dark', '--text-secondary', [CARD])).toBeCloseTo(6.83, 1)
    // #1f8a4c at 10% alpha over white is a pale green, not the solid green.
    expect(tokenContrast(css, 'light', '--sig-ok-text', [CARD, '--sig-ok-tint'])).toBeGreaterThan(4.5)
    expect(tokenContrast(css, 'light', '--sig-ok-text', [CARD, '--sig-ok'])).toBeLessThan(1.5)
  })
})
