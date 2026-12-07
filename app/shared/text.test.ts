import { describe, it, expect } from 'vitest'
import { clip, clipUnknown } from './text.js'

describe('clip', () => {
  it('fits within max by default using ellipsis', () => {
    expect(clip('hello', 5)).toBe('hello')
    expect(clip('hello world', 5)).toBe('hell…')
    expect(clip('hello world', 5).length).toBe(5)
  })

  it('supports whitespace collapsing and trimming', () => {
    expect(clip('  a   b\n\tc  ', 5, { collapseWhitespace: true })).toBe('a b c')
    expect(clip('  a   b\n\tc d  ', 6, { collapseWhitespace: true })).toBe('a b c…')
    expect(clip('  hello  ', 5, { trim: true })).toBe('hello')
  })

  it('supports word-boundary clipping', () => {
    expect(clip('one two three four', 11, { wordBoundary: true })).toBe('one two…')
    expect(clip('supercalifragilistic', 10, { wordBoundary: true })).toBe('supercali…')
  })

  it('supports custom suffixes and fitWithinMax: false', () => {
    expect(clip('abcdef', 3, { fitWithinMax: false })).toBe('abc…')
    expect(clip('abcdef', 3, { fitWithinMax: false, suffix: '… (clipped)' })).toBe('abc… (clipped)')
    expect(clip('abcdef', 3, { fitWithinMax: false, suffix: n => `… [+${n} chars]` })).toBe('abc… [+3 chars]')
  })

  it('clipUnknown leaves non-strings untouched', () => {
    expect(clipUnknown(42, 3)).toBe(42)
    expect(clipUnknown(null, 3)).toBeNull()
    expect(clipUnknown('abcdef', 3, { fitWithinMax: false })).toBe('abc…')
  })
})
