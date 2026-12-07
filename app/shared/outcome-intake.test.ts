import { describe, expect, it } from 'vitest'
import { normalizeCriteria, normalizeProposal, ruleCriterion } from './outcome-intake'
import { isRuleRevisitDue, ruleRevisitDate } from './memory-log'

const ids = (raw: unknown) => normalizeCriteria(raw).map((c) => c.id)

// The old `/^-+|-+$/g` trim, kept here only to prove the new code matches it.
const oldSlugId = (raw: string, n: number) =>
  raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `c${n}`

describe('outcome intake criterion ids (CodeQL polynomial-regex fix)', () => {
  it('keeps the original kebab ids: trims edge dashes, collapses inner runs, falls back to cN', () => {
    expect(ids([
      { criterion: 'a', id: '--Before & After--' },
      { criterion: 'b', id: '  PR is green!! ' },
      { criterion: 'c', id: '---' },
      { criterion: 'd', id: '' },
      { criterion: 'e', id: 'rule-1' },
      { criterion: 'f', id: 'pr-is-green' },
    ])).toEqual(['before-after', 'pr-is-green', 'c3', 'c4', 'c5', 'pr-is-green-6'])
  })

  it('matches the old regex on mixed inputs', () => {
    const samples = ['-a-', 'a--b', '--', '-', 'A_B', '  x  ', '-'.repeat(500) + 'z' + '-'.repeat(500), 'é-é', '']
    for (const s of samples) {
      expect(ids([{ criterion: 'x', id: s }])[0]).toBe(oldSlugId(s, 1))
    }
  })

  it('stays fast and correct on a long run of dashes', () => {
    const evil = '-'.repeat(200_000) + 'x' + '-'.repeat(200_000) + '!'
    const t0 = performance.now()
    expect(ids([{ criterion: 'x', id: evil }])).toEqual(['x'])
    expect(ids([{ criterion: 'y', id: '-'.repeat(200_000) }])).toEqual(['c1'])
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})

describe('standing rules carry why and revisit (obj 902361)', () => {
  const base = {
    outcome: 'Screenshots on every PR', title: 'Screenshots', brief: 'Add them.', done_when: 'Every PR has them.',
    criteria: [{ criterion: 'The PR shows before and after' }],
  }
  it('a rule to save needs a why; an unticked one does not; why and revisit are kept as one line each', () => {
    const bare = normalizeProposal({ ...base, standing_rules: [{ text: 'Screenshots on every PR' }] })
    expect(bare.ok).toBe(false)
    expect(bare.ok ? [] : bare.errors).toEqual([expect.stringMatching(/"Screenshots on every PR" needs a why/)])
    expect(normalizeProposal({ ...base, standing_rules: [{ text: 'Screenshots on every PR', save: false }] }).ok).toBe(true)
    const good = normalizeProposal({ ...base, standing_rules: [{ text: 'Screenshots on every PR', why: '  Reviewers\n judge UI from them. ', revisit: '2027-01-31' }] })
    expect(good.ok).toBe(true)
    expect(good.proposal.suggested_rules[0]).toEqual({ text: 'Screenshots on every PR', applies_to: 'pr', why: 'Reviewers judge UI from them.', revisit: '2027-01-31', save: true })
  })
  it('a frozen rule criterion carries the why; no why = the old wording', () => {
    expect(ruleCriterion({ id: 4, text: 'Link the card', applies_to: 'all' }).criterion).toBe('Standing rule: Link the card')
    expect(ruleCriterion({ id: 4, text: 'Link the card', applies_to: 'all', why: 'Clients click through.' }).criterion).toBe('Standing rule: Link the card (Why: Clients click through.)')
  })
  it('only a real YYYY-MM-DD revisit date can be due', () => {
    expect(ruleRevisitDate('2027-02-30')).toBeNull()
    expect(ruleRevisitDate('when #901870 is done')).toBeNull()
    expect(isRuleRevisitDue('2026-12-05', '2026-12-05T08:00:00Z')).toBe(true)
    expect(isRuleRevisitDue('2026-12-06', '2026-12-05T23:59:00Z')).toBe(false)
    expect(isRuleRevisitDue('when #901870 is done', Date.now())).toBe(false)
  })
})
