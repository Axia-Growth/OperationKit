import { describe, it, expect } from 'vitest'
import { validateCronExpr, nextRunAt } from './routine-scheduler.js'

// F10 (obj 902474): expressions that passed the old shape-only check and then
// silently never fired are now refused at validation time.
describe('validateCronExpr bounds (F10)', () => {
  it.each([
    ['*/0 * * * *', 'step'],
    ['0 */0 * * *', 'step'],
    ['99 * * * *', 'minute'],
    ['99 99 99 99 99', 'minute'],
    ['0 24 * * *', 'hour'],
    ['0 0 0 * *', 'day-of-month'],
    ['0 0 32 * *', 'day-of-month'],
    ['0 0 * 13 *', 'month'],
    ['0 0 * 0 *', 'month'],
    ['0 0 * * 8', 'day-of-week'],
    ['50-10 * * * *', 'start must not be after end'],
    ['0 0 * * 5-1', 'start must not be after end'],
    ['0,99 * * * *', 'minute'],
    ['5-70/5 * * * *', 'minute'],
  ])('rejects %s', (expr, fragment) => {
    const err = validateCronExpr(expr)
    expect(err).not.toBeNull()
    expect(err).toContain(fragment)
  })

  it('a rejected expression has no next run', () => {
    expect(nextRunAt('*/0 * * * *')).toBeNull()
  })

  it.each([
    '* * * * *',
    '*/15 * * * *',
    '0 6 * * *',
    '3 6 * * *',
    '0 9 * * 1-5',
    '0,30 8-18 * * *',
    '1-5/2 * * * *',
    '59 23 31 12 7',
    '0 0 1 1 0',
    '10-10 * * * *',
    '0 */2 * * *',
  ])('accepts %s', (expr) => {
    expect(validateCronExpr(expr)).toBeNull()
  })

  it('still refuses the wrong field count and garbage parts', () => {
    expect(validateCronExpr('* * * *')).toContain('exactly 5 fields')
    expect(validateCronExpr('a * * * *')).toContain("invalid cron field part: 'a'")
  })
})
