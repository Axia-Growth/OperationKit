import { describe, expect, it } from 'vitest'
import {
  STATUS_CLAIM_RULES,
  ciFromRollup,
  claimBacked,
  describeFacts,
  findStatusClaims,
  guardStatusClaims,
  statusRefsIn,
  type StatusFacts,
} from './status-claims.js'

const facts = (over: Partial<StatusFacts> = {}): StatusFacts => ({
  label: 'PR #975', state: 'OPEN', ci: 'green', failed: [], pending: [], merge: 'CLEAN', ai: 'pass', ...over,
})

describe('findStatusClaims', () => {
  it('finds green and mergeable claims', () => {
    const c = findStatusClaims('CI is green and PR #12 is MERGEABLE. All checks passed. Ready to merge.')
    expect(c.map(x => x.kind)).toEqual(['green', 'mergeable', 'green', 'mergeable'])
  })

  it('skips negated and conditional uses', () => {
    expect(findStatusClaims('CI is not green yet. It is not mergeable. Merge once green. Wait until it is green. If CI passes we merge.')).toEqual([])
    expect(findStatusClaims("It isn't mergeable and the gate is no longer green.")).toEqual([])
  })

  it('skips non-status uses of green', () => {
    expect(findStatusClaims('A greenfield project for Greenville; the green-field build.')).toEqual([])
  })

  it('counts "was green" as a claim (memory of an earlier run is still a claim)', () => {
    expect(findStatusClaims('CI was green earlier.').map(c => c.kind)).toEqual(['green'])
  })
})

describe('statusRefsIn', () => {
  it('reads PR URLs, PR words and card numbers without double-counting', () => {
    const refs = statusRefsIn('See https://github.com/your-org/operationkit/pull/975, PR #976 and card #901805.')
    expect(refs).toEqual([
      { kind: 'pr_url', repo: 'your-org/operationkit', number: 975, text: 'https://github.com/your-org/operationkit/pull/975' },
      { kind: 'pr', number: 976, text: 'PR #976' },
      { kind: 'card', id: 901805, text: 'card #901805' },
    ])
  })
})

describe('claimBacked', () => {
  it('green needs every check passed and no failed/blocked AI review', () => {
    expect(claimBacked('green', facts())).toBe(true)
    expect(claimBacked('green', facts({ ci: 'pending', pending: ['gate'] }))).toBe(false)
    expect(claimBacked('green', facts({ ci: 'fail' }))).toBe(false)
    expect(claimBacked('green', facts({ ci: 'none' }))).toBe(false)
    expect(claimBacked('green', facts({ ai: 'fail' }))).toBe(false)
    expect(claimBacked('green', facts({ ai: 'blocked' }))).toBe(false)
    expect(claimBacked('green', facts({ state: null, ci: null, error: 'gh: 401' }))).toBe(false)
  })

  it('mergeable also needs GitHub to say CLEAN', () => {
    expect(claimBacked('mergeable', facts())).toBe(true)
    expect(claimBacked('mergeable', facts({ merge: 'HAS_HOOKS' }))).toBe(true)
    expect(claimBacked('mergeable', facts({ merge: 'BLOCKED' }))).toBe(false)
    expect(claimBacked('mergeable', facts({ merge: 'BEHIND' }))).toBe(false)
    expect(claimBacked('mergeable', facts({ ci: 'pending' }))).toBe(false)
    expect(claimBacked('mergeable', facts({ ai: 'fail' }))).toBe(false)
    expect(claimBacked('mergeable', facts({ state: 'CLOSED' }))).toBe(false)
  })
})

describe('describeFacts', () => {
  it('writes ai: fail and BLOCKED literally', () => {
    expect(describeFacts(facts({ ci: 'pending', pending: ['gate'], merge: 'BLOCKED', ai: 'fail' })))
      .toBe('CI: pending (gate) · BLOCKED · ai: fail')
    expect(describeFacts(facts({ ci: 'fail', failed: ['unit'], merge: 'BLOCKED', ai: null })))
      .toBe('CI: fail (unit) · BLOCKED · ai: none')
    expect(describeFacts(facts({ state: null, ci: null, merge: null, error: 'HTTP 401' }))).toMatch(/^not checked/)
  })
})

describe('guardStatusClaims', () => {
  const at = '2026-12-02 10:00 UTC, this turn'

  it('leaves a backed claim and a clean PR untouched', () => {
    const text = 'PR #975 is green and mergeable.'
    const r = guardStatusClaims(text, new Map([['pr:975', facts()]]), { checkedAt: at })
    expect(r.changed).toBe(false)
    expect(r.text).toBe(text)
  })

  it('C1: green while jobs are still pending is marked and the pending check is shown', () => {
    const f = facts({ ci: 'pending', pending: ['gate', 'unit'], merge: 'BLOCKED' })
    const r = guardStatusClaims('Wake report: PR #975 green, ready for review.', new Map([['pr:975', f]]), { checkedAt: at })
    expect(r.changed).toBe(true)
    expect(r.text).toContain('green [not confirmed now: PR #975: CI: pending (gate, unit) · BLOCKED · ai: pass]')
    expect(r.text).toContain(`Checked now (${at}):\n- PR #975: CI: pending (gate, unit) · BLOCKED · ai: pass`)
    expect(r.unbacked).toHaveLength(1)
  })

  it('C7: "CI green, PRs MERGEABLE" with one pending and one red PR marks both claims', () => {
    const a = facts({ label: 'PR #10', ci: 'pending', pending: ['gate'], merge: 'BLOCKED' })
    const b = facts({ label: 'PR #11', ci: 'fail', failed: ['typecheck'], merge: 'BLOCKED' })
    const r = guardStatusClaims('CI green on PR #10 and PR #11; both PRs MERGEABLE.', new Map([['pr:10', a], ['pr:11', b]]), { checkedAt: at })
    expect(r.unbacked.map(u => u.claim)).toEqual(['green', 'MERGEABLE'])
    expect(r.text).toContain('- PR #10: CI: pending (gate) · BLOCKED · ai: pass')
    expect(r.text).toContain('- PR #11: CI: fail (typecheck) · BLOCKED · ai: pass')
  })

  it('C14/C16: green while the AI review is ai: fail and GitHub says BLOCKED', () => {
    const f = facts({ label: '#901805 (PR #900)', merge: 'BLOCKED', ai: 'fail' })
    const r = guardStatusClaims('#901805 is green, nothing left to do.', new Map([['card:901805', f]]), { checkedAt: at })
    expect(r.text).toContain('green [not confirmed now: #901805 (PR #900): CI: green · BLOCKED · ai: fail]')
    expect(r.text).toMatch(/ai: fail/)
    expect(r.text).toMatch(/BLOCKED/)
  })

  it('shows ai: fail and BLOCKED even when the text claims nothing', () => {
    const f = facts({ merge: 'BLOCKED', ai: 'fail' })
    const r = guardStatusClaims('Worked on PR #975 today.', new Map([['pr:975', f]]), { checkedAt: at })
    expect(r.unbacked).toEqual([])
    expect(r.text).toBe(`Worked on PR #975 today.\n\nChecked now (${at}):\n- PR #975: CI: green · BLOCKED · ai: fail`)
  })

  it('a claim with no check made now is marked (missing)', () => {
    const r = guardStatusClaims('Everything is green.', new Map(), { checkedAt: at })
    expect(r.text).toBe('Everything is green [not confirmed now: no check made now].')
  })

  it('a claim that names nothing falls back to the card\'s own PR', () => {
    const own = facts({ ci: 'pending', pending: ['gate'] })
    const r = guardStatusClaims('All green, mergeable.', new Map(), { own, checkedAt: at })
    expect(r.unbacked.map(u => u.claim)).toEqual(['All green', 'mergeable'])
  })

  it('an unreadable PR backs nothing and is shown as not checked', () => {
    const f = facts({ state: null, ci: null, merge: null, error: 'HTTP 401: Bad credentials' })
    const r = guardStatusClaims('PR #975 is mergeable.', new Map([['pr:975', f]]), { checkedAt: at })
    expect(r.text).toContain('mergeable [not confirmed now: PR #975: not checked (GitHub could not be read: HTTP 401: Bad credentials) · ai: pass]')
  })

  it('a merged PR with passing checks backs "green" and "mergeable"', () => {
    const f = facts({ state: 'MERGED', merge: 'UNKNOWN' })
    const r = guardStatusClaims('PR #975 was green and mergeable; merged.', new Map([['pr:975', f]]), { checkedAt: at })
    expect(r.changed).toBe(false)
  })

  it('is idempotent: a second pass replaces the footer and does not re-mark', () => {
    const f = facts({ ci: 'pending', pending: ['gate'], merge: 'BLOCKED', ai: 'fail' })
    const m = new Map([['pr:975', f]])
    const once = guardStatusClaims('PR #975 is green.', m, { checkedAt: at }).text
    const twice = guardStatusClaims(once, m, { checkedAt: at })
    expect(twice.text).toBe(once)
    expect(twice.changed).toBe(false)
  })
})

describe('ciFromRollup', () => {
  it('classifies the rollup', () => {
    expect(ciFromRollup([]).ci).toBe('none')
    expect(ciFromRollup([{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }]).ci).toBe('green')
    expect(ciFromRollup([{ name: 'gate', status: 'IN_PROGRESS', conclusion: '' }])).toEqual({ ci: 'pending', failed: [], pending: ['gate'] })
    expect(ciFromRollup([
      { name: 'gate', status: 'IN_PROGRESS', conclusion: '' },
      { name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' },
    ])).toEqual({ ci: 'fail', failed: ['unit'], pending: ['gate'] })
    expect(ciFromRollup([{ context: 'ext', state: 'PENDING' }]).ci).toBe('pending')
  })
})

describe('STATUS_CLAIM_RULES', () => {
  it('names the same-turn rule and the literal results', () => {
    const t = STATUS_CLAIM_RULES.join('\n')
    expect(t).toMatch(/THIS turn/)
    expect(t).toContain('`ai: fail`')
    expect(t).toContain('`BLOCKED`')
    expect(t).toMatch(/pending/)
  })
})

describe('wiring (obj 901976)', () => {
  it('the worker prompt, the High Agency wake brief and the summary / wake-note writers all use the guard', async () => {
    const fs = await import('fs')
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')
    expect(read('./prompt-builder.ts')).toMatch(/STATUS_CLAIM_RULES\.map/)
    expect(read('./agent-chat/high-agency.ts')).toMatch(/STATUS_CLAIM_RULES\.map/)
    expect(read('./session-intel-pipeline.ts').match(/checkStatusClaims\(db, /g)?.length).toBe(2)
    expect(read('../routes/internal-hermes.ts')).toMatch(/guardJobReviewNote\(db, objective\.id, reviewNote\)/)
  })
})
