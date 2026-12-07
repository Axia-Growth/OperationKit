// parseFrontmatter line parse (obj 902541): `/^([A-Za-z0-9_-]+):\s*(.*)$/` is now
// the linear parseFrontmatterLine (CodeQL js/polynomial-redos on `\s*(.*)`).
import { describe, it, expect } from 'vitest'
import { parseFrontmatter, parseFrontmatterLine } from './granola-content.js'

const OLD = /^([A-Za-z0-9_-]+):\s*(.*)$/
const old = (line: string): [string, string] | null => {
  const m = OLD.exec(line)
  return m ? [m[1], m[2]] : null
}

describe('parseFrontmatterLine', () => {
  it('parses ordinary frontmatter lines exactly as the old regex did', () => {
    for (const line of ['status: draft', 'type:linkedin-draft', 'title:   "Hello: world"', 'empty:', 'a_b-1: x ',
      'no colon', ': value', 'bad key: x', 'k:\r v', 'k: a\rb', 'k: \u2028', 'k:\t\t', 'url: https://x.y/z']) {
      expect(parseFrontmatterLine(line), JSON.stringify(line)).toEqual(old(line))
    }
  })

  it('matches the old regex on 20,000 random lines', () => {
    const parts = ['k', 'Z', '9', '_', '-', ':', ' ', '\t', '\r', '\u2028', '\u00a0', 'v', '"', '.']
    let seed = 902541
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 20000; i++) {
      let line = ''
      const len = rnd(9)
      for (let j = 0; j < len; j++) line += parts[rnd(parts.length)]
      expect(parseFrontmatterLine(line), JSON.stringify(line)).toEqual(old(line))
    }
  })

  it('stays linear on a long whitespace run before a lone \\r (ReDoS input)', () => {
    const t0 = performance.now()
    expect(parseFrontmatterLine('a:' + ' '.repeat(200_000) + 'x\ry')).toBeNull()
    expect(parseFrontmatterLine('a:' + ' \r'.repeat(100_000) + 'x')).toEqual(old('a:' + ' \r'.repeat(100_000) + 'x'))
    expect(performance.now() - t0).toBeLessThan(200)
  })
})

describe('parseFrontmatter', () => {
  it('still reads keys, strips quotes and returns the body', () => {
    const doc = parseFrontmatter('---\nstatus: draft\ntype: "linkedin-carousel"\nnot a pair\n---\n\nBody text\n')
    expect(doc.data).toEqual({ status: 'draft', type: 'linkedin-carousel' })
    expect(doc.body).toBe('Body text\n')
  })

  it('handles a hostile frontmatter line quickly', () => {
    const t0 = performance.now()
    const doc = parseFrontmatter('---\nstatus:' + ' '.repeat(200_000) + 'x\ry\nok: yes\n---\nbody')
    expect(performance.now() - t0).toBeLessThan(200)
    expect(doc.data).toEqual({ ok: 'yes' })
  })
})
