import { describe, it, expect } from 'vitest'
import {
  isBrowserToolName,
  resolveReviewMode,
  splitEvidencePaths,
  reviewEvidenceNotes,
} from './poller-decisions.js'

describe('isBrowserToolName', () => {
  it('matches Playwright tools under any MCP server name', () => {
    expect(isBrowserToolName('browser_navigate')).toBe(true)
    expect(isBrowserToolName('mcp__playwright__browser_take_screenshot')).toBe(true)
    expect(isBrowserToolName('mcp__card-browser__browser_click')).toBe(true)
    expect(isBrowserToolName('card-browser.browser_snapshot')).toBe(true)
  })

  it('does not match other tools that only mention a browser', () => {
    expect(isBrowserToolName('Read')).toBe(false)
    expect(isBrowserToolName('Bash')).toBe(false)
    expect(isBrowserToolName('open_browser')).toBe(false)
    expect(isBrowserToolName('mybrowser_navigate')).toBe(false)
    expect(isBrowserToolName(undefined)).toBe(false)
    expect(isBrowserToolName('')).toBe(false)
  })
})

describe('resolveReviewMode', () => {
  const drove = ['Read', 'mcp__playwright__browser_navigate', 'mcp__playwright__browser_take_screenshot']
  const readOnly = ['Read', 'Grep', 'Bash']

  it('records browser when the tag says so and a browser tool was called', () => {
    expect(resolveReviewMode('browser', drove)).toEqual({ mode: 'browser', unbackedBrowserClaim: false })
  })

  it('records doc, and flags it, when browser is claimed with no browser call', () => {
    expect(resolveReviewMode('browser', readOnly)).toEqual({ mode: 'doc', unbackedBrowserClaim: true })
    expect(resolveReviewMode(' Browser ', [])).toEqual({ mode: 'doc', unbackedBrowserClaim: true })
  })

  it('a missing or unknown tag is doc, not browser, unless a browser was driven', () => {
    expect(resolveReviewMode(null, readOnly)).toEqual({ mode: 'doc', unbackedBrowserClaim: false })
    expect(resolveReviewMode('playwright', readOnly)).toEqual({ mode: 'doc', unbackedBrowserClaim: false })
    expect(resolveReviewMode(undefined, drove)).toEqual({ mode: 'browser', unbackedBrowserClaim: false })
  })

  it('keeps api, doc and noop as written, whatever tools ran', () => {
    expect(resolveReviewMode('api', drove).mode).toBe('api')
    expect(resolveReviewMode('DOC', readOnly).mode).toBe('doc')
    expect(resolveReviewMode('noop', []).mode).toBe('noop')
  })
})

describe('splitEvidencePaths', () => {
  const onDisk = new Set(['/srv/shots/home.png', '/srv/shots/console.log'])
  const exists = (p: string) => onDisk.has(p)

  it('keeps files that exist and uploaded URLs, drops the rest, in order', () => {
    const out = splitEvidencePaths(
      ['/srv/shots/home.png', '/tmp/cc-review-shots/42/never-taken.png', 'https://cdn.example.com/a.png', 'public/logo.png', '/srv/shots/console.log'],
      exists,
    )
    expect(out.kept).toEqual(['/srv/shots/home.png', 'https://cdn.example.com/a.png', '/srv/shots/console.log'])
    expect(out.missing).toEqual(['/tmp/cc-review-shots/42/never-taken.png', 'public/logo.png'])
  })

  it('drops duplicates, blanks and non-strings without counting them as missing', () => {
    const out = splitEvidencePaths(['/srv/shots/home.png', '/srv/shots/home.png', '', '  ', 7, null], exists)
    expect(out).toEqual({ kept: ['/srv/shots/home.png'], missing: [] })
  })
})

describe('reviewEvidenceNotes', () => {
  it('is empty when nothing changed', () => {
    expect(reviewEvidenceNotes({ unbackedBrowserClaim: false, missingPaths: [] })).toEqual([])
  })

  it('explains a downgraded mode and lists missing paths', () => {
    const notes = reviewEvidenceNotes({ unbackedBrowserClaim: true, missingPaths: ['/tmp/a.png'] })
    expect(notes).toHaveLength(2)
    expect(notes[0]).toContain('Recorded as `doc`, not `browser`')
    expect(notes[1]).toBe("> 1 screenshot or artifact path the reviewer cited is not a screenshot in the reviewer's own screenshot folder on this server, so it is not listed as evidence: `/tmp/a.png`.")
  })

  it('lists at most five paths and counts the rest', () => {
    const paths = Array.from({ length: 7 }, (_, i) => `/tmp/${i}.png`)
    const [note] = reviewEvidenceNotes({ unbackedBrowserClaim: false, missingPaths: paths })
    expect(note).toContain('7 screenshot or artifact paths')
    expect(note).toContain('`/tmp/4.png` (+2 more)')
    expect(note).not.toContain('/tmp/5.png')
  })
})
