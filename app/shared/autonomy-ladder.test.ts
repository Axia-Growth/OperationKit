import { describe, it, expect } from 'vitest'
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_HELP,
  AUTONOMY_LEVEL_LABELS,
  AUTONOMY_LEVEL_SWITCHES,
  AUTONOMY_NEVER_INCLUDED,
  AUTONOMY_SWITCHES,
  AUTONOMY_SWITCH_LABELS,
  autonomyLevelOf,
  autonomyPlan,
  type AutonomySwitchState,
} from './autonomy-ladder.js'

/** Every combination of the four switches and the "other approvals" fact: 32 states. */
function allStates(): AutonomySwitchState[] {
  const out: AutonomySwitchState[] = []
  for (let n = 0; n < 32; n++) {
    out.push({
      scheduled_wakes: !!(n & 1),
      full_access: !!(n & 2),
      full_auto: !!(n & 4),
      approve_on_my_behalf: !!(n & 8),
      other_approvals: !!(n & 16),
    })
  }
  return out
}
const key = (s: AutonomySwitchState) => [...AUTONOMY_SWITCHES, 'other_approvals' as const].map(k => (s[k] ? '1' : '0')).join('')

describe('the level table', () => {
  it('each level is exactly one combination of the four existing switches', () => {
    expect(AUTONOMY_LEVEL_SWITCHES).toEqual({
      ask_first: { scheduled_wakes: false, full_access: false, full_auto: false, approve_on_my_behalf: false },
      work_autonomously: { scheduled_wakes: true, full_access: true, full_auto: false, approve_on_my_behalf: false },
      auto_ship: { scheduled_wakes: true, full_access: true, full_auto: true, approve_on_my_behalf: true },
    })
    // Three different combinations: no two levels are the same switches.
    expect(new Set(AUTONOMY_LEVELS.map(l => JSON.stringify(AUTONOMY_LEVEL_SWITCHES[l]))).size).toBe(3)
    // A level never names anything but those four switches (no secrets, connectors, billing, deploy).
    for (const l of AUTONOMY_LEVELS) expect(Object.keys(AUTONOMY_LEVEL_SWITCHES[l]).sort()).toEqual([...AUTONOMY_SWITCHES].sort())
  })

  it('every level only adds to the one below it', () => {
    for (let i = 1; i < AUTONOMY_LEVELS.length; i++) {
      const below = AUTONOMY_LEVEL_SWITCHES[AUTONOMY_LEVELS[i - 1]]
      const here = AUTONOMY_LEVEL_SWITCHES[AUTONOMY_LEVELS[i]]
      for (const s of AUTONOMY_SWITCHES) if (below[s]) expect(here[s]).toBe(true)
    }
  })
})

describe('existing installs: the level is read from the switches, so nothing widens', () => {
  it('maps all 32 switch combinations: three are levels, every other one is Custom', () => {
    const table = Object.fromEntries(allStates().map(s => [key(s), autonomyLevelOf(s)]))
    // key = wakes, full access, full auto, approve, other approvals
    expect(table['00000']).toBe('ask_first')
    expect(table['11000']).toBe('work_autonomously')
    expect(table['11110']).toBe('auto_ship')
    const levels = Object.entries(table).filter(([, v]) => v !== 'custom')
    expect(levels.map(([k]) => k).sort()).toEqual(['00000', '11000', '11110'])
    expect(Object.values(table).filter(v => v === 'custom')).toHaveLength(29)
  })

  it('an agent shown on a level needs NO change to be on it (showing a level writes nothing)', () => {
    for (const s of allStates()) {
      const level = autonomyLevelOf(s)
      if (level === 'custom') continue
      expect(autonomyPlan(level, s), key(s)).toEqual([])
    }
  })

  it('a grant that approves a deploy or a production migration but no merge is always Custom', () => {
    for (const s of allStates().filter(x => x.other_approvals)) expect(autonomyLevelOf(s)).toBe('custom')
  })
})

describe('choosing a level', () => {
  it('ends on exactly the level, changes only switches that differ, and switches off before it switches on', () => {
    for (const s of allStates()) {
      for (const level of AUTONOMY_LEVELS) {
        const plan = autonomyPlan(level, s)
        const after: AutonomySwitchState = { ...s }
        for (const c of plan) {
          expect(s[c.switch], `${key(s)} → ${level}: ${c.switch} already had the value`).toBe(!c.to)
          after[c.switch] = c.to
        }
        expect(autonomyLevelOf(after)).toBe(level)
        const firstOn = plan.findIndex(c => c.to)
        if (firstOn >= 0) expect(plan.slice(firstOn).every(c => c.to)).toBe(true)
        // Other approvals are only ever ended, never created.
        expect(plan.filter(c => c.switch === 'other_approvals').every(c => !c.to)).toBe(true)
      }
    }
  })

  it('Ask first never switches anything on', () => {
    for (const s of allStates()) expect(autonomyPlan('ask_first', s).some(c => c.to)).toBe(false)
  })
})

describe('the words a person reads', () => {
  it('uses plain labels and no dash as punctuation', () => {
    expect(AUTONOMY_LEVEL_LABELS).toMatchObject({ ask_first: 'Ask first', work_autonomously: 'Work autonomously', auto_ship: 'Auto-ship routine work', custom: 'Custom' })
    const text = [...Object.values(AUTONOMY_LEVEL_HELP), ...Object.values(AUTONOMY_SWITCH_LABELS), ...AUTONOMY_NEVER_INCLUDED].join('\n')
    expect(text).not.toMatch(/[—–]| - /)
    expect(AUTONOMY_LEVEL_HELP.auto_ship).toMatch(/Merged is not deployed/)
    expect(AUTONOMY_NEVER_INCLUDED.join(' ')).toMatch(/Secrets/)
  })
})
