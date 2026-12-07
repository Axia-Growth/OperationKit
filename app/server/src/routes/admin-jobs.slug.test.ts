// jobTitleSlug (obj 902541): the strategy-job routine-name slug no longer uses
// `.replace(/^-+|-+$/g, '')`, whose `-+$` backtracks polynomially (CodeQL
// js/polynomial-redos). Output must equal the old chain for every title.
import { describe, it, expect } from 'vitest'
import { jobTitleSlug } from './admin-jobs.js'

const old = (t: string) => t.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)

describe('jobTitleSlug', () => {
  it('matches the old slug chain on ordinary titles', () => {
    for (const t of ['Weekly competitor scan', '  --Hello, World!--  ', 'ÉTÉ 2026 report', '***', '', 'a',
      'x'.repeat(60), 'Lead list: dentists (TX) — v2', 'emoji 🚀 launch', 'a-b_c.d', '-'.repeat(10) + 'z' + '-'.repeat(10)]) {
      expect(jobTitleSlug(t), JSON.stringify(t)).toBe(old(t))
    }
  })

  it('matches the old slug chain on 20,000 random titles', () => {
    const parts = ['a', 'Z', '7', '-', ' ', '_', '.', 'é', '🚀', '\t', 'İ']
    let seed = 902541
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 20000; i++) {
      let t = ''
      const len = rnd(60)
      for (let j = 0; j < len; j++) t += parts[rnd(parts.length)]
      expect(jobTitleSlug(t), JSON.stringify(t)).toBe(old(t))
    }
  })

  it('stays linear on a title of many dashes between letters (ReDoS input)', () => {
    const t0 = performance.now()
    expect(jobTitleSlug('x' + '-'.repeat(200_000) + 'x')).toBe('x-x')
    expect(jobTitleSlug('x' + ' -'.repeat(100_000) + 'x')).toBe('x-x')
    expect(performance.now() - t0).toBeLessThan(200)
  })
})
