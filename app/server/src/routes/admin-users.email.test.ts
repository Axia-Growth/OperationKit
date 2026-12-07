// looksLikeEmail (obj 902541): the sign-in email check no longer uses
// `/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/`, whose `[^\s@,]+\.[^\s@,]+` overlap on `.`
// backtracks polynomially (CodeQL js/polynomial-redos).
import { describe, it, expect } from 'vitest'
import { looksLikeEmail } from './admin-users.js'

const OLD = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/

describe('looksLikeEmail', () => {
  it('accepts and refuses the same addresses as the old regex', () => {
    const cases = ['operator@example.com', 'a.b+c@sub.example.co.uk', 'x@y.z', 'name@example', '@example.com', 'name@.com',
      'name@example.', 'a@b@c.d', 'a b@c.d', 'a,b@c.d', 'a@b .c', 'a@b..c', 'a@.b.c', 'a@b.c.', '', '@', 'a@', 'a@b.c\n',
      'ünï@cödé.de', 'a@..', 'a@...', 'a@.x.']
    for (const s of cases) expect(looksLikeEmail(s), JSON.stringify(s)).toBe(OLD.test(s))
  })

  it('matches the old regex on 20,000 random strings', () => {
    const parts = ['a', 'Z', '.', '@', ',', ' ', '\t', '\n', ' ', '-', 'é']
    let seed = 902541
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    for (let i = 0; i < 20000; i++) {
      let s = ''
      const len = rnd(10)
      for (let j = 0; j < len; j++) s += parts[rnd(parts.length)]
      expect(looksLikeEmail(s), JSON.stringify(s)).toBe(OLD.test(s))
    }
  })

  it('stays linear on a domain of many dots that then fails (ReDoS input)', () => {
    const t0 = performance.now()
    expect(looksLikeEmail('a@' + '.'.repeat(200_000) + ' ')).toBe(false)
    expect(looksLikeEmail('a@' + 'b.'.repeat(100_000) + ',')).toBe(false)
    expect(looksLikeEmail('a@' + 'b.'.repeat(100_000) + 'c')).toBe(true)
    expect(performance.now() - t0).toBeLessThan(200)
  })
})
