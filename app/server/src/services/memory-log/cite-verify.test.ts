/**
 * factItems: which lines of a note are fact lines. obj 902541: HTML comments
 * are skipped even when they span lines or close with `--!>` (the old one-line
 * regex missed both, CodeQL js/bad-tag-filter).
 */
import { describe, it, expect } from 'vitest'
import { factItems } from './cite-verify.js'

const texts = (note: string, mode: 'items' | 'all' = 'items') => factItems(note, mode).map(i => i.text)

describe('factItems and HTML comments', () => {
  it('skips a one-line comment, as before', () => {
    expect(texts('- first fact\n<!-- a note to self -->\n- second fact')).toEqual(['- first fact', '- second fact'])
  })

  it('skips a comment that spans several lines, list markers inside it included', () => {
    const note = ['- kept one', '<!--', '- hidden draft line', '  - hidden nested line', '-->', '- kept two'].join('\n')
    expect(texts(note)).toEqual(['- kept one', '- kept two'])
    expect(texts(note, 'all')).toEqual(['- kept one', '- kept two'])
  })

  it('a comment closed with --!> ends where HTML ends it', () => {
    expect(texts('<!-- hidden --!>\n- kept')).toEqual(['- kept'])
    expect(texts('<!--\n- hidden\n--!>\n- kept')).toEqual(['- kept'])
  })

  it('a comment line ends the item above it (no continuation into or across it)', () => {
    const items = factItems('- fact one\n  continued\n<!-- c -->\n  not a continuation', 'items')
    expect(items).toEqual([{ line: 1, text: '- fact one continued' }])
  })

  it('a line with text after the comment is still text, and a comment in a code fence is not special', () => {
    expect(texts('<!-- c --> visible paragraph', 'all')).toEqual(['<!-- c --> visible paragraph'])
    expect(texts('```\n<!--\n```\n- after fence')).toEqual(['- after fence'])
  })

  it('an unclosed comment hides the rest of the note (as a browser would)', () => {
    expect(texts('- kept\n<!-- never closed\n- hidden\n- hidden too')).toEqual(['- kept'])
  })

  it('line numbers stay those of the source note', () => {
    expect(factItems('<!--\nx\n-->\n- fact').map(i => i.line)).toEqual([4])
  })
})
