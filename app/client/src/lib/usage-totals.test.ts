import { describe, it, expect } from 'vitest'
import { todayUsageTotals, formatTokens, formatCostShort } from './usage-totals'

describe('todayUsageTotals (obj 901866: shared by System and the top-bar chip)', () => {
  it('sums every seat plus the untracked in-progress bucket', () => {
    expect(
      todayUsageTotals({
        accounts: [
          { sessionsToday: 2, tokensToday: 1000, costToday: 1.5 },
          { sessionsToday: 1, tokensToday: 500, costToday: 0.5 },
        ],
        untrackedToday: { sessions: 1, tokens: 250, cost: 0.25 },
      }),
    ).toEqual({ sessions: 4, tokens: 1750, cost: 2.25 })
  })

  it('treats a missing payload or untracked bucket as zero', () => {
    expect(todayUsageTotals(null)).toEqual({ sessions: 0, tokens: 0, cost: 0 })
    expect(todayUsageTotals({ accounts: [{ sessionsToday: 1, tokensToday: 10, costToday: 1 }] }))
      .toEqual({ sessions: 1, tokens: 10, cost: 1 })
  })
})

describe('formatters', () => {
  it('formatTokens', () => {
    expect(formatTokens(812)).toBe('812')
    expect(formatTokens(34_500)).toBe('34.5K')
    expect(formatTokens(1_234_567)).toBe('1.2M')
  })
  it('formatCostShort keeps the phone chip narrow', () => {
    expect(formatCostShort(0)).toBe('$0')
    expect(formatCostShort(4.2)).toBe('$4.20')
    expect(formatCostShort(123.4)).toBe('$123')
    expect(formatCostShort(1234)).toBe('$1.2k')
    expect(formatCostShort(Number.NaN)).toBe('$0')
  })
})
