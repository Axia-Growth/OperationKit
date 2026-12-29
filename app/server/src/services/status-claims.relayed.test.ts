/**
 * obj 904958 (governance lesson 3) — a conclusion repeated from another bot or
 * a reviewer, with no reading from this turn, is marked as RELAYED with who
 * said it; and the PR status line shows a runner stop as "ai: not reviewed
 * (<the stop>)", never "ai: blocked".
 */
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { checkStatusClaims } from './status-claims-check.js'
import { describeFacts, findStatusClaims, guardStatusClaims, relayedSourceIn, STATUS_CLAIM_RULES, type StatusFacts } from './status-claims.js'
import { RELAYED_CLAIM_RULE_LINES, REVIEW_EVIDENCE_FORMAT_LINES, REVIEW_EVIDENCE_RULES } from '../lib/evidence-rules.js'
import fs from 'node:fs'

const repo = 'your-org/operationkit'
const now = new Date('2026-12-22T16:00:00Z')
const ok = { name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }
const running = { name: 'gate', status: 'IN_PROGRESS', conclusion: '' }
const TIME_TEXT = 'Wall-clock ceiling reached: 1806s used against a 1800s ceiling. The card was stopped.'

type Pr = { state: string; mergeStateStatus: string; statusCheckRollup: unknown[] }
const gh = (prs: Record<string, Pr>) => async (_f: string, args: string[]) => {
  const pr = prs[`${args[args.indexOf('--repo') + 1]}#${args[2]}`]
  if (!pr) throw new Error('HTTP 404: Not Found')
  return JSON.stringify(pr)
}

function board() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE objectives (id INTEGER PRIMARY KEY, workspace TEXT, status TEXT, pr_url TEXT, ai_review_verdict TEXT, ai_review_findings TEXT, blocked_reason TEXT, stop_detail TEXT)')
  const add = db.prepare('INSERT INTO objectives VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const pr = (n: number) => `https://github.com/${repo}/pull/${n}`
  add.run(904927, 'ops', 'review', pr(1270), null, null, 'time-limit', TIME_TEXT)        // stopped now (new row)
  add.run(904934, 'ops', 'review', pr(1271), 'blocked', TIME_TEXT, null, null)           // stopped before this card (old row)
  add.run(904940, 'ops', 'review', pr(1272), 'pass', '- [PASS] c1', null, null)          // really reviewed: pass
  add.run(904941, 'ops', 'review', pr(1273), 'blocked', 'Preview would not load', 'reviewer-unverifiable', null) // a real reviewer blocked
  add.run(904942, 'ops', 'review', pr(1274), null, null, null, null)                     // no review yet
  add.run(904950, 'ops', 'working', null, null, null, null, null)                        // the reporting card (a wake), no PR
  return db
}
const open = (rollup: unknown[] = [ok], merge = 'CLEAN'): Pr => ({ state: 'OPEN', mergeStateStatus: merge, statusCheckRollup: rollup })
const facts = (over: Partial<StatusFacts> = {}): StatusFacts => ({ label: 'PR #1', state: 'OPEN', ci: 'green', failed: [], pending: [], merge: 'CLEAN', ai: null, ...over })

describe('the PR status line: a runner stop is "ai: not reviewed", never "ai: blocked"', () => {
  it('describeFacts writes the stop in the ai part', () => {
    const stop = 'Stopped at the 30-minute limit (1806s of 1800s). Not reviewed.'
    expect(describeFacts(facts({ stop }))).toBe('CI: green · CLEAN · ai: not reviewed (Stopped at the 30-minute limit (1806s of 1800s))')
    expect(describeFacts(facts({ stop, ai: 'fail' }))).toBe('CI: green · CLEAN · ai: fail · Stopped at the 30-minute limit (1806s of 1800s)')
    expect(describeFacts(facts({ ai: 'blocked' }))).toBe('CI: green · CLEAN · ai: blocked')
  })

  it('new row and old row: the footer says not reviewed with the stop reason, and a green claim is not backed', async () => {
    const exec = gh({ [`${repo}#1270`]: open(), [`${repo}#1271`]: open() })
    const r = await checkStatusClaims(board(), 'Wake report: #904927 is green and #904934 is mergeable.', { objectiveId: 904950, exec, now })
    expect(r.text).toContain('- #904927 (PR #1270): CI: green · CLEAN · ai: not reviewed (Stopped at the 30-minute limit (1806s of 1800s))')
    expect(r.text).toContain('- #904934 (PR #1271): CI: green · CLEAN · ai: not reviewed (Stopped at the 30-minute limit (1806s of 1800s))')
    expect(r.text).not.toContain('ai: blocked')
    expect(r.unbacked.map(u => u.claim)).toEqual(['green', 'mergeable'])
  })

  it('a real reviewer blocked still reads "ai: blocked"', async () => {
    const r = await checkStatusClaims(board(), 'Status of #904941.', { objectiveId: 904950, exec: gh({ [`${repo}#1273`]: open() }), now })
    expect(r.text).toContain('- #904941 (PR #1273): CI: green · CLEAN · ai: blocked')
  })
})

describe('a repeated conclusion with no reading this turn is marked as relayed', () => {
  it('"review passed" from the reviewer, when the card has no passing review on record, is marked with its source', async () => {
    const exec = gh({ [`${repo}#1274`]: open() })
    const r = await checkStatusClaims(board(), 'The reviewer said the review passed on #904942, so it is done.', { objectiveId: 904950, exec, now })
    expect(r.text).toContain('review passed [relayed from The reviewer, not a reading from this turn: #904942 (PR #1274): CI: green · CLEAN · ai: none]')
    expect(r.unbacked).toEqual([expect.objectContaining({ claim: 'review passed', relayed_from: 'The reviewer' })])
  })

  it('"review passed" on a card the runner stopped is relayed, never a fact (new and old rows)', async () => {
    const exec = gh({ [`${repo}#1270`]: open(), [`${repo}#1271`]: open() })
    for (const id of [904927, 904934]) {
      const r = await checkStatusClaims(board(), `Example CTO reported that the AI review passed for #${id}.`, { objectiveId: 904950, exec, now })
      expect(r.text).toMatch(/AI review passed \[relayed from Example CTO, not a reading from this turn: #\d+ \(PR #\d+\): CI: green · CLEAN · ai: not reviewed \(Stopped at the 30-minute limit/)
    }
  })

  it('"review passed" with no source named is still relayed ("a source not stated")', async () => {
    const r = await checkStatusClaims(board(), 'Review passed on #904942.', { objectiveId: 904950, exec: gh({ [`${repo}#1274`]: open() }), now })
    expect(r.text).toContain('Review passed [relayed from a source not stated, not a reading from this turn: #904942 (PR #1274)')
  })

  it('"CI green" attributed to another bot is relayed when the reading now does not back it', async () => {
    const exec = gh({ [`${repo}#1272`]: open([running], 'BLOCKED') })
    const r = await checkStatusClaims(board(), 'Per Operation Kit Dev, CI is green on #904940.', { objectiveId: 904950, exec, now })
    expect(r.text).toContain('green [relayed from Operation Kit Dev, not a reading from this turn: #904940 (PR #1272): CI: pending (gate) · BLOCKED · ai: pass]')
  })

  it('"merged" repeated from a card note is relayed when GitHub says the PR is open', async () => {
    const r = await checkStatusClaims(board(), 'The card note says PR #1272 was merged.', { objectiveId: 904950, exec: gh({ [`${repo}#1272`]: open() }), now })
    expect(r.text).toMatch(/was merged \[relayed from The card note, not a reading from this turn: PR #1272: CI: green · CLEAN · ai: pass\]/)
  })

  it('a conclusion the reading from THIS turn backs is left as it is, attributed or not', async () => {
    const exec = gh({ [`${repo}#1272`]: open(), [`${repo}#1275`]: { state: 'MERGED', mergeStateStatus: 'UNKNOWN', statusCheckRollup: [ok] } })
    const db = board()
    db.prepare('INSERT INTO objectives VALUES (904943, ?, ?, ?, ?, NULL, NULL, NULL)').run('ops', 'done', `https://github.com/${repo}/pull/1275`, 'pass')
    const text = 'The reviewer said the review passed on #904940 and CI is green there.\n#904943 was merged.'
    const r = await checkStatusClaims(db, text, { objectiveId: 904950, exec, now })
    expect(r.text).toBe(text)
    expect(r.unbacked).toEqual([])
  })

  it('an unattributed green claim keeps the existing "[not confirmed now: …]" mark', async () => {
    const r = await checkStatusClaims(board(), '#904940 is green.', { objectiveId: 904950, exec: gh({ [`${repo}#1272`]: open([running]) }), now })
    expect(r.text).toContain('green [not confirmed now: #904940 (PR #1272): CI: pending (gate) · CLEAN · ai: pass]')
    expect(r.unbacked[0].relayed_from).toBeUndefined()
  })

  it('a second pass over marked text adds nothing', () => {
    const f = new Map([['card:904942', facts({ label: '#904942 (PR #1274)' })]])
    const once = guardStatusClaims('The reviewer said the review passed on #904942.', f)
    const twice = guardStatusClaims(once.text, f)
    expect(twice.text).toBe(once.text)
  })

  it('everyday uses are not claims: "I merged main into the branch", "not merged", "once the review passes"', () => {
    expect(findStatusClaims('I merged main into the branch and pushed. The PR is not merged. Once the review passed check runs we continue.').map(c => c.kind)).toEqual([])
    expect(findStatusClaims('Draft PR 1281 is open, hold label on, not merged, not deployed.')).toEqual([])
  })

  it('names the source, and never treats the writer as one', () => {
    expect(relayedSourceIn('The reviewer said the review passed')).toBe('The reviewer')
    expect(relayedSourceIn('CI is green per Example CTO')).toBe('Example CTO')
    expect(relayedSourceIn('According to the PR description, checks pass')).toBe('the PR description')
    expect(relayedSourceIn('I confirmed CI is green')).toBeNull()
    expect(relayedSourceIn('CI is green')).toBeNull()
  })
})

describe('the wording has one source and reaches every prompt', () => {
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8')

  it('worker prompt, High Agency brief and card-wake brief get the relayed rule through STATUS_CLAIM_RULES', () => {
    for (const l of RELAYED_CLAIM_RULE_LINES) expect(STATUS_CLAIM_RULES).toContain(l)
    expect(RELAYED_CLAIM_RULE_LINES.join('\n')).toMatch(/relayed from the reviewer, not checked by me/)
    expect(RELAYED_CLAIM_RULE_LINES.join('\n')).toMatch(/never an approval/)
  })

  it('every chat bot gets it in its system prompt', () => {
    expect(read('./agent-chat/engine.ts')).toMatch(/\.\.\.RELAYED_CLAIM_RULE_LINES\.map/)
  })

  it('the reviewer prompt asks for what was checked, how, and what came back, and lists relayed statements apart', () => {
    const src = read('./session-reviewer-prompt.ts')
    expect(src).toMatch(/\.\.\.REVIEW_EVIDENCE_RULES/)
    expect(src).toMatch(/\.\.\.REVIEW_EVIDENCE_FORMAT_LINES/)
    expect(src).toContain('checked: <what you checked> · how: <the command you ran, the file:line you read, or the commit sha> · result: <what came back, quoted>')
    const rules = REVIEW_EVIDENCE_RULES.join('\n')
    expect(rules).toMatch(/WHAT you checked, HOW .* and WHAT CAME BACK/)
    expect(rules).toMatch(/"per the PR description"/)
    expect(rules).toMatch(/"per CI on <sha>"/)
    expect(rules).toMatch(/Never `\[PASS\]`/)
    expect(REVIEW_EVIDENCE_FORMAT_LINES[0]).toContain('## Relayed, not checked by this review')
  })

  it('the findings line still starts with the bracketed result and the criterion id (what the server parses)', () => {
    expect(read('./session-reviewer-prompt.ts')).toContain("'- [PASS|FAIL|BLOCKED] <criterion id>: checked:")
  })
})
