import { describe, it, expect } from 'vitest'
import { suggestAgentSlug, trimDashes } from './agent-builder'

/** The chain suggestAgentSlug used before obj 905254 (CodeQL js/polynomial-redos on the dash trims). */
function oldSuggestAgentSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
}

describe('suggestAgentSlug dash trimming (codeql 905254)', () => {
  it('trims a long run of dashes in linear time', () => {
    // The old pattern /^-+|-+$/g is quadratic on this input (seconds at this size).
    const hostile = `a${'-'.repeat(200_000)}a`
    const started = performance.now()
    expect(trimDashes(hostile)).toBe(hostile)
    expect(trimDashes(`${'-'.repeat(200_000)}a${'-'.repeat(200_000)}`)).toBe('a')
    expect(performance.now() - started).toBeLessThan(200)
  })

  it('suggests an ID from a hostile 200k character name inside the time budget', () => {
    const started = performance.now()
    expect(suggestAgentSlug(`a${'-'.repeat(200_000)}a`)).toBe('a-a')
    expect(suggestAgentSlug('-'.repeat(200_000))).toBe('')
    expect(suggestAgentSlug(`${'- '.repeat(100_000)}x`)).toBe('x')
    expect(performance.now() - started).toBeLessThan(200)
  })

  it.each([
    'Sales Follow-up',
    '  Sales   Follow-up!  ',
    'Café Señor Über',
    '---Lead--Gen---',
    '-',
    '',
    '!!!',
    'a',
    'A very long agent name that goes well past the forty character limit',
    'abcdefghijklmnopqrstuvwxyz0123456789abc - tail', // the cut at 40 lands on a dash
    `${'x'.repeat(39)}---y`,
    `${'x'.repeat(38)} - - y`,
    '日本語 agent 42',
    'Ops_Bot v2.1 (beta)',
  ])('gives the same ID as before for %j', name => {
    expect(suggestAgentSlug(name)).toBe(oldSuggestAgentSlug(name))
  })

  it('matches the old trim on plain strings', () => {
    for (const s of ['', '-', '--', 'a', '-a', 'a-', '--a--b--', 'a--b', '- -']) {
      expect(trimDashes(s)).toBe(s.replace(/^-+|-+$/g, ''))
    }
  })
})
