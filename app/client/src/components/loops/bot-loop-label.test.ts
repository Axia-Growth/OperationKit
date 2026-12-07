import { describe, expect, it } from 'vitest'
import { botLoopLabel, botLoopSubtitle } from './loops-api'

/* obj 902315 (Operator's comment 2): the bot list shows loop counts, not "Working". */
describe('botLoopLabel', () => {
  const c = (active: number, needs_you = 0, review = 0, closed = 0) => ({ active, needs_you, review, closed })
  it('reads the four states from the design', () => {
    expect(botLoopLabel(c(3))).toEqual({ text: '3 loops', tone: 'neutral' })
    expect(botLoopLabel(c(1))).toEqual({ text: '1 loop', tone: 'neutral' })
    expect(botLoopLabel(c(2, 1))).toEqual({ text: '1 needs you', tone: 'needs' })
    expect(botLoopLabel(c(0, 0, 0, 4))).toEqual({ text: 'All loops closed', tone: 'neutral' })
    expect(botLoopLabel(c(0))).toEqual({ text: 'No loops yet', tone: 'neutral' })
    expect(botLoopLabel(undefined)).toEqual({ text: 'No loops yet', tone: 'neutral' })
  })
  it('the header subtitle joins the counts', () => {
    expect(botLoopSubtitle(c(3, 1))).toBe('3 loops · 1 needs you')
    expect(botLoopSubtitle(c(2, 0, 1))).toBe('2 loops · 1 ready for review')
    expect(botLoopSubtitle(c(0, 0, 0, 2))).toBe('All loops closed')
    expect(botLoopSubtitle(undefined)).toBe('No loops yet')
  })
})
