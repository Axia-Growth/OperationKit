/**
 * CodeQL fixes in the document extractor (public sync PR 159):
 *  - extract.ts:105 js/incomplete-sanitization — `mdCell` escaped `|` but not `\`.
 *  - extract.ts:531 js/incomplete-multi-character-sanitization — the VTT tag
 *    strip is now repeated until stable. For this particular regex one pass
 *    already left no complete tag behind (leftmost matching eats the nested
 *    fragment), so these tests pin the property rather than a past failure.
 */
import { describe, it, expect } from 'vitest'
import { extractDocument, mdCell, stripCueTags } from './extract.js'

/** Split a markdown table row into its cells, honouring `\` escapes. */
function cells(row: string): string[] {
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < row.length; i++) {
    const c = row[i]
    if (c === '\\' && i + 1 < row.length) { cur += c + row[++i]; continue }
    if (c === '|') { out.push(cur); cur = ''; continue }
    cur += c
  }
  out.push(cur)
  return out.slice(1, -1).map(s => s.trim())
}

describe('mdCell', () => {
  it('escapes backslashes as well as pipes, so a trailing backslash cannot open a new column', () => {
    expect(mdCell('a\\|b')).toBe('a\\\\\\|b')
    expect(mdCell('ends with \\')).toBe('ends with \\\\')
    // One row, three cells: a hostile middle cell stays ONE cell.
    const row = `| x | ${mdCell('evil\\')} | ${mdCell('also \\| not a column')} |`
    expect(cells(row)).toHaveLength(3)
  })

  it('leaves ordinary text unchanged and still escapes a pipe as before', () => {
    expect(mdCell('Acme Corp')).toBe('Acme Corp')
    expect(mdCell('a | b')).toBe('a \\| b')
    expect(mdCell('line1\nline2')).toBe('line1 line2')
  })
})

describe('stripCueTags (VTT/SRT)', () => {
  it('removes nested fragments that would re-form a tag after one pass', () => {
    for (const hostile of ['<scr<script>ipt>alert(1)', '<<b>script>x', '<scr<i>ipt>', 'a<<<c>>>b']) {
      const out = stripCueTags(hostile)
      expect(out, hostile).not.toMatch(/<\/?[^>]+>/)
      expect(out.toLowerCase(), hostile).not.toContain('<script')
    }
  })

  it('a line whose tags do not nest is stripped exactly as before', () => {
    expect(stripCueTags('<c.yellow>Hello</c> <i>world</i>')).toBe('Hello world')
    expect(stripCueTags('plain text, no tags')).toBe('plain text, no tags')
    expect(stripCueTags('<00:00:01.000>timed')).toBe('timed')
  })

  it('a VTT transcript keeps speaker lines and loses nested tag fragments', () => {
    const ex = extractDocument('call.vtt', Buffer.from('WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<v Dana>We need <scr<b>ipt>24 hours</v> <<i>script>notice.\n'))
    expect(ex.markdown).toBe('Dana: We need ipt>24 hours script>notice.')
    expect(ex.markdown).not.toMatch(/<\/?[^>]+>/)
  })
})
