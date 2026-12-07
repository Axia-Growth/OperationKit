import { describe, it, expect } from 'vitest'
import { REQUIRED_KB_FRONTMATTER_FIELDS, validateKbFrontmatter } from './kb-frontmatter.js'

describe('validateKbFrontmatter', () => {
  it('returns no warnings when title, type, and workspace are present and non-empty', () => {
    const md = [
      '---',
      'title: Quarterly Pricing Review',
      'type: decision',
      'workspace: operationkit',
      '---',
      '',
      '# Quarterly Pricing Review',
    ].join('\n')
    expect(validateKbFrontmatter(md)).toEqual([])
  })

  it('warns when YAML frontmatter block is missing altogether', () => {
    const warnings = validateKbFrontmatter('# Plain Note\n\nNo frontmatter here.\n')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/Missing YAML frontmatter/i)
    for (const f of REQUIRED_KB_FRONTMATTER_FIELDS) {
      expect(warnings[0]).toContain(f)
    }
  })

  it('warns when YAML frontmatter block is unclosed', () => {
    const warnings = validateKbFrontmatter('---\ntitle: Oops\ntype: note\nworkspace: acme\n')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/Unclosed YAML frontmatter/i)
  })

  it('flags each missing required field individually when frontmatter is partial or empty', () => {
    expect(validateKbFrontmatter('---\n---\n# Empty\n')).toEqual([
      'Missing frontmatter field: title',
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])
    expect(validateKbFrontmatter('---\ntitle: Only Title\n---\nBody\n')).toEqual([
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])
  })

  it('treats empty, blank, null, and ~ values as missing', () => {
    const md = [
      '---',
      'title: ""',
      "type: '   '",
      'workspace: null',
      '---',
    ].join('\n')
    expect(validateKbFrontmatter(md)).toEqual([
      'Missing frontmatter field: title',
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])

    const tilde = '---\ntitle: ~\ntype:   # just a comment\nworkspace:\n---\n'
    expect(validateKbFrontmatter(tilde)).toEqual([
      'Missing frontmatter field: title',
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])
  })

  it('handles CRLF, UTF-8 BOM, quoted values with hashes, inline comments, block scalars, and ... closer', () => {
    const md = [
      '\uFEFF---',
      'title: "PR #123: Fix concurrency"',
      'type: decision # architecture decision',
      "workspace: 'operationkit'",
      '...',
      '',
      'Body text',
    ].join('\r\n')
    expect(validateKbFrontmatter(md)).toEqual([])

    const block = [
      '---',
      'title: |',
      '  Multiline Title',
      'type: topic',
      'workspace: acme',
      '---',
    ].join('\n')
    expect(validateKbFrontmatter(block)).toEqual([])
  })

  it('does not treat nested indented keys as top-level required fields', () => {
    const nested = [
      '---',
      'meta:',
      '  title: Nested',
      '  type: note',
      '  workspace: acme',
      '---',
    ].join('\n')
    expect(validateKbFrontmatter(nested)).toEqual([
      'Missing frontmatter field: title',
      'Missing frontmatter field: type',
      'Missing frontmatter field: workspace',
    ])
  })
})
