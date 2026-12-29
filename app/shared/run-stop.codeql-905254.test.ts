import { describe, it, expect } from 'vitest'
import { runStopOf, STOP_RUNNER } from './run-stop'

const stop = (detail: string) => runStopOf({ status: 'review', blocked_reason: STOP_RUNNER, stop_detail: detail })?.text ?? ''

// CodeQL js/polynomial-redos: the trailing-punctuation trim used to be a regex that
// re-scanned a long run of `!` from every position in it.
describe('runner stop text on hostile input (codeql 905254)', () => {
  it('a 100k run of "!" inside the detail is handled in linear time', () => {
    const hostile = 'a' + '!'.repeat(100_000) + 'a'
    const t0 = performance.now()
    const text = stop(hostile)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(text.startsWith('Stopped by the runner before any review: a' + '!'.repeat(159) + '. ')).toBe(true)
  })

  it('ordinary details read the same as before', () => {
    expect(stop('Runner crashed: out of memory. Retry later.')).toMatch(/^Stopped by the runner before any review: Runner crashed\. /)
    expect(stop('  The sandbox was lost!?  ')).toMatch(/^Stopped by the runner before any review: The sandbox was lost\. /)
    expect(stop('no punctuation')).toMatch(/^Stopped by the runner before any review: no punctuation\. /)
    expect(stop('...')).toMatch(/^Stopped by the runner before any review\. /)
    expect(stop('')).toMatch(/^Stopped by the runner before any review\. /)
  })
})
