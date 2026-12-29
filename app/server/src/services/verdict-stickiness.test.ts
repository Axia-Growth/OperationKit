/** obj 901975 — a partial pass cannot overwrite an earlier fail. */
import { describe, it, expect } from 'vitest'
import { criterionStatuses, decidePassOverFail } from './verdict-stickiness.js'

const rubric = (rows: Array<[string, string]>) =>
  JSON.stringify(rows.map(([criterion_id, status]) => ({ criterion_id, status, evidence: '', screenshot_path: null })))
const harness = (rows: Array<[string, string]>) => JSON.stringify(rows.map(([id, status]) => ({ id, status })))

describe('decidePassOverFail', () => {
  it('no earlier review, or an earlier pass/blocked: the pass stands', () => {
    expect(decidePassOverFail(null, rubric([['ac1', 'pass']])).hold).toBe(false)
    expect(decidePassOverFail({ verdict: 'pass', criteria_results: rubric([['ac1', 'fail']]) }, '[]').hold).toBe(false)
    expect(decidePassOverFail({ verdict: 'blocked', criteria_results: rubric([['ac1', 'fail']]) }, '[]').hold).toBe(false)
  })

  it('#719987 shape: iteration 3 failed ac2+ac3, a reconcile pass re-checked only ac1+ac2 → fail kept', () => {
    const d = decidePassOverFail(
      { verdict: 'fail', iteration: 3, criteria_results: rubric([['ac1', 'pass'], ['ac2', 'fail'], ['ac3', 'fail']]) },
      rubric([['ac1', 'pass'], ['ac2', 'pass']]),
    )
    expect(d.hold).toBe(true)
    expect(d.unchecked).toEqual(['ac3'])
    expect(d.reason).toContain('review 3')
    expect(d.reason).toContain('`ac3`')
  })

  it('a failed criterion marked skipped (not PASS) in the new review is still unchecked', () => {
    const d = decidePassOverFail(
      { verdict: 'fail', criteria_results: rubric([['ac1', 'fail']]) },
      rubric([['ac1', 'skipped']]),
    )
    expect(d).toMatchObject({ hold: true, unchecked: ['ac1'] })
  })

  it('a full re-review that passes every failed criterion overwrites the fail (normal fix loop)', () => {
    const d = decidePassOverFail(
      { verdict: 'fail', criteria_results: rubric([['ac1', 'pass'], ['ac2', 'fail']]) },
      rubric([['ac2', 'pass']]),
    )
    expect(d).toEqual({ hold: false, unchecked: [], reason: '' })
  })

  it('PR-harness `id` rows and rubric `criterion_id` rows compare across shapes', () => {
    expect(decidePassOverFail({ verdict: 'fail', criteria_results: harness([['ac1', 'fail']]) }, rubric([['ac1', 'pass']])).hold).toBe(false)
    expect(decidePassOverFail({ verdict: 'fail', criteria_results: rubric([['ac1', 'fail']]) }, harness([['ac9', 'pass']])).hold).toBe(true)
  })

  it('a fail with no [FAIL] line needs every criterion it reported on to pass now', () => {
    const prior = { verdict: 'fail', criteria_results: rubric([['ac1', 'skipped'], ['ac2', 'skipped']]) }
    expect(decidePassOverFail(prior, rubric([['ac1', 'pass']]))).toMatchObject({ hold: true, unchecked: ['ac2'] })
    expect(decidePassOverFail(prior, rubric([['ac1', 'pass'], ['ac2', 'pass']])).hold).toBe(false)
  })

  it('no criterion lines on either side: nothing to compare, the pass stands', () => {
    expect(decidePassOverFail({ verdict: 'fail', criteria_results: '[]' }, '[]').hold).toBe(false)
    expect(decidePassOverFail({ verdict: 'fail', criteria_results: null }, null).hold).toBe(false)
  })

  it('a pass with no criteria lines after a fail with criteria is a partial pass', () => {
    expect(decidePassOverFail({ verdict: 'fail', criteria_results: rubric([['ac1', 'fail']]) }, '[]').hold).toBe(true)
  })

  describe('compound criterion ids (obj 902707)', () => {
    it('#902704 regression: prior fail `c1/c2` + a full re-review passing c1 and c2 separately overwrites the fail', () => {
      const d = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1/c2', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass'], ['c3', 'pass'], ['c4', 'pass'], ['c5', 'pass'], ['touched-area-health', 'pass']]),
      )
      expect(d).toEqual({ hold: false, unchecked: [], reason: '' })
    })

    it('partial compound coverage: prior fail `c1/c2` with only c1 re-checked still holds, naming c2', () => {
      const d = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1/c2', 'fail']]) },
        rubric([['c1', 'pass']]),
      )
      expect(d.hold).toBe(true)
      expect(d.unchecked).toEqual(['c2'])
    })

    it('alternate separators: comma, plus, ampersand and a three-way slash all expand', () => {
      expect(decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1, c2', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass']]),
      ).hold).toBe(false)
      expect(decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1+c2', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass']]),
      ).hold).toBe(false)
      expect(decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1 & c2', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass']]),
      ).hold).toBe(false)
      expect(decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1 and c2', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass']]),
      ).hold).toBe(false)
      const threeWay = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1/c2/c3', 'fail']]) },
        rubric([['c1', 'pass'], ['c2', 'pass']]),
      )
      expect(threeWay.hold).toBe(true)
      expect(threeWay.unchecked).toEqual(['c3'])
    })

    it('reverse direction: prior separate fails c1 and c2 are both satisfied by a current compound pass c1/c2', () => {
      const d = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['c1', 'fail'], ['c2', 'fail']]) },
        rubric([['c1/c2', 'pass']]),
      )
      expect(d).toEqual({ hold: false, unchecked: [], reason: '' })
    })

    it('case normalization: C1 (prior fail) matches a current c1 pass', () => {
      const d = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['C1', 'fail']]) },
        rubric([['c1', 'pass']]),
      )
      expect(d.hold).toBe(false)
    })

    it('hyphenated slug ids (touched-area-health, ac-1) are never split', () => {
      const healthHold = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['touched-area-health', 'fail']]) },
        rubric([['touched-area', 'pass'], ['health', 'pass']]),
      )
      expect(healthHold.hold).toBe(true)
      expect(healthHold.unchecked).toEqual(['touched-area-health'])

      const healthPass = decidePassOverFail(
        { verdict: 'fail', criteria_results: rubric([['touched-area-health', 'fail'], ['ac-1', 'fail']]) },
        rubric([['touched-area-health', 'pass'], ['ac-1', 'pass']]),
      )
      expect(healthPass).toEqual({ hold: false, unchecked: [], reason: '' })
    })
  })
})

describe('criterionStatuses', () => {
  it('never throws on junk and drops rows with no id', () => {
    expect(criterionStatuses('not json')).toEqual([])
    expect(criterionStatuses('{"a":1}')).toEqual([])
    expect(criterionStatuses(JSON.stringify([null, { status: 'pass' }, { id: 'x', status: 'PASS' }]))).toEqual([{ id: 'x', status: 'pass' }])
  })
})

// obj 902852 — the held row carries the unchecked fails forward.
describe('carryUncheckedFails (a second partial pass cannot overwrite the fail)', () => {
  const j = (rows: Array<Record<string, unknown>>) => JSON.stringify(rows)

  it('appends one fail row per unchecked criterion and keeps what the review reported', async () => {
    const { carryUncheckedFails, criterionStatuses, CARRIED_FAIL_EVIDENCE } = await import('./verdict-stickiness.js')
    const held = carryUncheckedFails(j([{ criterion_id: 'c1', status: 'pass', evidence: 'ok' }]), ['c2', ' c3 '])
    expect(criterionStatuses(held)).toEqual([
      { id: 'c1', status: 'pass' }, { id: 'c2', status: 'fail' }, { id: 'c3', status: 'fail' },
    ])
    const rows = JSON.parse(held) as Array<Record<string, unknown>>
    expect(rows[1]).toMatchObject({ criterion_id: 'c2', status: 'fail', carried_over: true, evidence: CARRIED_FAIL_EVIDENCE })
    // Unreadable input still stores the carried fails.
    expect(criterionStatuses(carryUncheckedFails('not json', ['c2']))).toEqual([{ id: 'c2', status: 'fail' }])
  })

  it('the hole this closes: fail on c2, partial pass of c1 held, then the SAME partial pass again is still held', async () => {
    const { carryUncheckedFails, decidePassOverFail } = await import('./verdict-stickiness.js')
    const original = { verdict: 'fail', criteria_results: j([{ criterion_id: 'c1', status: 'pass' }, { criterion_id: 'c2', status: 'fail' }]), iteration: 1 }
    const partial = j([{ criterion_id: 'c1', status: 'pass' }])
    const first = decidePassOverFail(original, partial)
    expect(first).toMatchObject({ hold: true, unchecked: ['c2'] })

    // What the poller used to store for the held review: `fail` with only the partial rows.
    const oldHeldRow = { verdict: 'fail', criteria_results: partial, iteration: 2 }
    expect(decidePassOverFail(oldHeldRow, partial).hold).toBe(false) // the hole: the original fail was forgotten

    // What it stores now.
    const heldRow = { verdict: 'fail', criteria_results: carryUncheckedFails(partial, first.unchecked), iteration: 2 }
    expect(decidePassOverFail(heldRow, partial)).toMatchObject({ hold: true, unchecked: ['c2'] })
    // A real full review still passes.
    expect(decidePassOverFail(heldRow, j([{ criterion_id: 'c1', status: 'pass' }, { criterion_id: 'c2', status: 'pass' }])).hold).toBe(false)
  })

  it('the next step line says what happens, and never promises a pass', async () => {
    const { partialPassNextStep } = await import('./verdict-stickiness.js')
    expect(partialPassNextStep(true)).toMatch(/^Next step: one full new AI review has started by itself\./)
    expect(partialPassNextStep(false)).toMatch(/^Next step: ask for a new AI review of this card/)
    for (const t of [partialPassNextStep(true), partialPassNextStep(false)]) expect(t).toMatch(/Nothing passes until/)
  })
})
