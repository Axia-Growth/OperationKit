import { describe, expect, it } from 'vitest'
import { deriveTrustCell, strictest, trustChangeRefusal, trustRows, type TrustInputs } from './trust-table.js'

const CATEGORIES = ['merge_pr', 'deploy', 'access_keys', 'github_access', 'close_card', 'outbound_message', 'data_cleanup', 'run_limits', 'bot_setup', 'timing', 'other']
const FLOOR = ['deploy', 'outbound_message', 'access_keys', 'github_access', 'spend', 'legal', 'destructive']

function inputs(over: Partial<TrustInputs> = {}, switches: Partial<TrustInputs['switches']> = {}): TrustInputs {
  return {
    switches: { scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false, other_approvals: false, ...switches },
    billing: false,
    grants: { merge: false, standing_merge: false, deploy: false },
    gates: {},
    saved_answers: [],
    gate_floor: FLOOR,
    ...over,
  }
}
const level = (row: string, s: TrustInputs) => deriveTrustCell(row, s).level

describe('trust table rows', () => {
  it('has the action rows, legal and destructive, and each remaining trust-gate category once', () => {
    expect(trustRows(CATEGORIES)).toEqual(['merge', 'deploy', 'outbound_send', 'spend', 'legal', 'destructive', 'access_keys', 'github_access', 'close_card', 'run_limits', 'bot_setup', 'timing', 'other'])
  })
})

describe('level mapping', () => {
  it('nothing switched on: every cell is Ask', () => {
    for (const row of trustRows(CATEGORIES)) expect(level(row, inputs())).toBe('ask')
  })

  it('grants: merge grant alone asks; with standing merge it tells after; deploy grant tells after', () => {
    expect(level('merge', inputs({ grants: { merge: true, standing_merge: false, deploy: false } }))).toBe('ask')
    expect(level('merge', inputs({ grants: { merge: true, standing_merge: true, deploy: false } }))).toBe('tell_after')
    expect(level('deploy', inputs({ grants: { merge: false, standing_merge: false, deploy: true } }))).toBe('tell_after')
  })

  it('Full Auto: routine rows tell after; a merge grant merges without asking; hard rows stay Ask', () => {
    const on = inputs({}, { full_auto: true })
    for (const row of ['close_card', 'run_limits', 'bot_setup', 'timing', 'other']) expect(level(row, on)).toBe('tell_after')
    for (const row of ['merge', 'deploy', 'outbound_send', 'spend', 'legal', 'destructive', 'access_keys', 'github_access']) expect(level(row, on)).toBe('ask')
    expect(level('merge', inputs({ grants: { merge: true, standing_merge: false, deploy: false } }, { full_auto: true }))).toBe('tell_after')
  })

  it('Autonomy Ladder (Full access): keys are Never; spend is Never until the billing switch is on', () => {
    expect(level('access_keys', inputs({}, { full_access: true }))).toBe('never')
    expect(level('spend', inputs({}, { full_access: true }))).toBe('never')
    expect(level('spend', inputs({ billing: true }, { full_access: true }))).toBe('ask')
  })

  it('trust gates: open is Silent; ask, proposed and tightened say nothing; the floor never opens', () => {
    expect(level('timing', inputs({ gates: { timing: 'open' } }))).toBe('silent')
    expect(level('merge', inputs({ gates: { merge_pr: 'open' } }))).toBe('silent')
    for (const state of ['ask', 'proposed', 'tightened'] as const) expect(level('timing', inputs({ gates: { timing: state } }))).toBe('ask')
    expect(level('deploy', inputs({ gates: { deploy: 'open' } }))).toBe('ask')
    expect(level('outbound_send', inputs({ gates: { outbound_message: 'open' } }))).toBe('ask')
  })

  it('saved answers: an enabled one in the category tells after', () => {
    expect(level('timing', inputs({ saved_answers: ['timing'] }))).toBe('tell_after')
    expect(level('github_access', inputs({ saved_answers: ['github_access'] }))).toBe('tell_after')
    expect(level('destructive', inputs({ saved_answers: ['data_cleanup'] }))).toBe('tell_after')
    expect(level('timing', inputs({ saved_answers: ['other'] }))).toBe('ask')
  })

  it('stricter wins when two settings disagree', () => {
    expect(strictest(['silent', 'tell_after', 'ask'])).toBe('ask')
    // Open gate (Silent) + Full Auto (Tell me after) => Tell me after.
    expect(level('timing', inputs({ gates: { timing: 'open' } }, { full_auto: true }))).toBe('tell_after')
    // Open merge gate (Silent) + a merge grant that still asks => Ask.
    expect(level('merge', inputs({ gates: { merge_pr: 'open' }, grants: { merge: true, standing_merge: false, deploy: false } }))).toBe('ask')
    // Full access (Never) beats a saved answer (Tell me after).
    expect(level('access_keys', inputs({ saved_answers: ['access_keys'] }, { full_access: true }))).toBe('never')
  })

  it('auto-lowering: the cell drops as soon as the gate tightens, with nothing else changed', () => {
    const open = inputs({ gates: { timing: 'open' } })
    expect(level('timing', open)).toBe('silent')
    expect(level('timing', { ...open, gates: { timing: 'tightened' } })).toBe('ask')
  })
})

describe('what the table may change', () => {
  it('deploy, spend, legal and destructive can never be raised above Ask', () => {
    for (const row of ['deploy', 'spend', 'legal', 'destructive']) {
      expect(trustChangeRefusal(row, 'ask', 'tell_after')).toMatch(/never be raised above Ask/)
      expect(trustChangeRefusal(row, 'ask', 'silent')).toMatch(/never be raised above Ask/)
      expect(trustChangeRefusal(row, 'never', 'tell_after')).toMatch(/never be raised above Ask/)
      const cell = deriveTrustCell(row, inputs())
      expect(cell.can_set.filter(l => l === 'tell_after' || l === 'silent')).toEqual([])
    }
    expect(trustChangeRefusal('deploy', 'tell_after', 'ask')).toBeNull()
    expect(trustChangeRefusal('merge', 'ask', 'tell_after')).toBeNull()
  })

  it('read-only cells carry a one-line reason', () => {
    for (const row of ['legal', 'outbound_send', 'spend', 'access_keys']) {
      const cell = deriveTrustCell(row, inputs())
      expect(cell.can_set).toEqual([])
      expect(cell.reason).toBeTruthy()
    }
  })

  it('a routine cell can go to Tell me after; Silent only while its gate is proposed', () => {
    expect(deriveTrustCell('timing', inputs()).can_set).toEqual(['tell_after'])
    expect(deriveTrustCell('timing', inputs({ gates: { timing: 'proposed' } })).can_set).toEqual(['tell_after', 'silent'])
    expect(deriveTrustCell('timing', inputs({ gates: { timing: 'open' } })).can_set).toEqual(['ask'])
  })
})
