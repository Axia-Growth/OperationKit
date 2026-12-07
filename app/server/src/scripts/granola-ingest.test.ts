// obj 902541 (CodeQL js/incomplete-sanitization): attendee names go into the vault
// note's YAML frontmatter as double-quoted scalars.
import { describe, it, expect } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { yamlDoubleQuoted } from './granola-ingest.js'

describe('yamlDoubleQuoted', () => {
  it('is byte-identical to the old quote-only escape for names with no backslash', () => {
    for (const name of ['Jordan Ellis', 'jordan.ellis@example.com', 'Sam "The Closer" Lee', 'Zoë – Ops', '']) {
      expect(yamlDoubleQuoted(name)).toBe(`"${name.replace(/"/g, '\\"')}"`)
      expect(parseYaml(`- ${yamlDoubleQuoted(name)}`)).toEqual([name])
    }
  })

  it('escapes a backslash so it cannot swallow the closing quote', () => {
    for (const name of ['Evil\\', 'a\\"b', 'C:\\temp\\x', '\\\\"\\']) {
      const doc = `attendees:\n  - ${yamlDoubleQuoted(name)}\ntype: meeting\n`
      expect(parseYaml(doc)).toEqual({ attendees: [name], type: 'meeting' })
    }
    expect(yamlDoubleQuoted('Evil\\')).toBe('"Evil\\\\"')
  })
})
