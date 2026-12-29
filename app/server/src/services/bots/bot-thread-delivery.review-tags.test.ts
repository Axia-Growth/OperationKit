/**
 * obj 905144 — a job-finished message never carries the reviewer's raw output.
 *
 * The message is built on the server, so the STORED text is clean for every
 * client. The review gates keep their own parser (poller-decisions.ts): the
 * last test proves the same raw text still parses to the same verdict and
 * findings, i.e. cleaning the chat text changes nothing the gates read.
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-review-tags-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-905144'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

vi.mock('../../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('../notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))

const { buildThreadBody } = await import('./bot-thread-delivery.js')
const { extractTag } = await import('../poller-decisions.js')

const THINKING = [
  'Let me look at the PR head and run the server tests before I decide.',
  'All 14 tests passed on commit abc1234. Writing the verdict now.',
]
const REVIEW = [
  ...THINKING,
  '',
  '<mode>api</mode>',
  '<verdict>pass</verdict>',
  '<findings>',
  '[PASS] c1: message text has no tags',
  '[PASS] c2: bubble shows a plain verdict line',
  '[PASS] c3: gate tests pass unchanged',
  '</findings>',
].join('\n')

const build = (kind: 'completed' | 'blocked' | 'clarification', summary: string | null) =>
  buildThreadBody(kind, { objective_id: 904973, title: 'Fix the header', status: 'done', pr_url: 'https://github.com/acme/app/pull/7', summary })

describe('job-finished message built from a raw review result (obj 905144)', () => {
  it('has no <verdict>, <mode> or <findings> tag and none of the text before the verdict tag', () => {
    const body = build('completed', REVIEW)
    expect(body).not.toMatch(/<\/?\s*(verdict|mode|findings)\b/i)
    expect(body).not.toMatch(/[<>]/)
    for (const line of THINKING) expect(body).not.toContain(line)
    expect(body).not.toContain('Let me look')
    expect(body).not.toContain('Writing the verdict now')
  })

  it('shows a plain verdict line, then the findings as a list, then the links', () => {
    const body = build('completed', REVIEW)
    expect(body.split('\n')).toEqual([
      'Your job finished — card #904973 "Fix the header".',
      '',
      'AI review: Passed',
      '',
      'Findings:',
      '',
      '- [PASS] c1: message text has no tags',
      '- [PASS] c2: bubble shows a plain verdict line',
      '- [PASS] c3: gate tests pass unchanged',
      '',
      '[Open pull request](https://github.com/acme/app/pull/7)',
      '',
      expect.stringMatching(/^\[Open card #904973\]\(https?:\/\/\S+\/o\/904973\)$|^Open card #904973: /),
    ])
  })

  it('says Failed and Blocked in plain words, for every kind of message', () => {
    for (const kind of ['completed', 'blocked', 'clarification'] as const) {
      const failed = build(kind, 'Checking.\n<verdict>fail</verdict>\n<findings>api-create returns 500</findings>')
      expect(failed).toContain('AI review: Failed')
      expect(failed).toContain('- api-create returns 500')
      expect(failed).not.toContain('Checking.')
      expect(failed).not.toMatch(/[<>]/)
      const blocked = build(kind, 'Preview is down.\n<mode>browser</mode><verdict>blocked</verdict><findings>PREVIEW-INFRA-UNREACHABLE: host timeout</findings>')
      expect(blocked).toContain('AI review: Blocked')
      expect(blocked).not.toContain('Preview is down.')
      expect(blocked).not.toMatch(/[<>]/)
    }
  })

  it('a review answer cut off before its closing tag is still clean', () => {
    const body = build('completed', 'notes\n<verdict>pass</verdict>\n<findings>\n[PASS] c1: fine\n[PASS] c2: cut he')
    expect(body).toContain('AI review: Passed')
    expect(body).toContain('- [PASS] c2: cut he')
    expect(body).not.toMatch(/[<>]/)
    expect(body).not.toContain('notes')
  })

  it('an ordinary worker summary is passed through as written', () => {
    const body = build('completed', 'Shipped the fix.\n\n- header no longer overlaps\n- 3 tests added')
    expect(body).toContain('Shipped the fix.\n\n- header no longer overlaps\n- 3 tests added')
    expect(body).not.toContain('AI review')
  })

  it('the gates still read the same verdict, mode and findings from the raw text', () => {
    build('completed', REVIEW)
    expect(extractTag(REVIEW, 'verdict')).toBe('pass')
    expect(extractTag(REVIEW, 'mode')).toBe('api')
    expect(extractTag(REVIEW, 'findings')).toBe('[PASS] c1: message text has no tags\n[PASS] c2: bubble shows a plain verdict line\n[PASS] c3: gate tests pass unchanged')
  })
})
