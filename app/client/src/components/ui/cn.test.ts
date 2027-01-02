import { describe, it, expect } from 'vitest'
import { cn } from './cn'

describe('cn (polish F1: last class in a group wins)', () => {
  it('joins and drops falsy parts', () => {
    expect(cn('a', false, null, undefined, 'b')).toBe('a b')
  })
  it('later size, color, height and radius override earlier ones', () => {
    expect(cn('h-8 px-3 text-sm', 'h-6 text-xs')).toBe('px-3 h-6 text-xs')
    expect(cn('text-fg-1 text-sm', 'text-accent')).toBe('text-sm text-accent')
    expect(cn('rounded-md', 'rounded-full')).toBe('rounded-full')
    expect(cn('bg-surface-2 bg-cover', 'bg-accent')).toBe('bg-cover bg-accent')
  })
  it('keeps text size and text color apart', () => {
    expect(cn('text-xs text-fg-3')).toBe('text-xs text-fg-3')
    expect(cn('text-[13px]', 'text-base')).toBe('text-base')
  })
  it('keeps a Calm type role and a Calm text colour apart', () => {
    expect(cn('text-body text-primary', 'text-secondary')).toBe('text-body text-secondary')
    expect(cn('text-label text-sig-needs-text', 'text-caption')).toBe('text-sig-needs-text text-caption')
  })

  it('a later shorthand removes earlier sides; a later side keeps the shorthand', () => {
    expect(cn('px-2 py-1', 'p-4')).toBe('p-4')
    expect(cn('p-4', 'px-2')).toBe('p-4 px-2')
    expect(cn('rounded-l-md', 'rounded-lg')).toBe('rounded-lg')
  })
  it('scopes conflicts per variant and per important flag', () => {
    expect(cn('hover:bg-surface-3 bg-surface-2', 'bg-accent')).toBe('hover:bg-surface-3 bg-accent')
    expect(cn('sm:min-h-[36px]', 'sm:min-h-[28px]')).toBe('sm:min-h-[28px]')
    expect(cn('data-[open]:bg-surface-3', 'data-[open]:bg-surface-4')).toBe('data-[open]:bg-surface-4')
    expect(cn('!p-0 p-2')).toBe('!p-0 p-2')
  })
  it('separates border width, style, color and side color', () => {
    expect(cn('border border-line', 'border-transparent')).toBe('border border-transparent')
    expect(cn('border-line border-l-accent')).toBe('border-line border-l-accent')
    expect(cn('border border-2')).toBe('border-2')
    expect(cn('border-dashed border-solid')).toBe('border-solid')
  })
  it('separates font weight from font family, and display/position groups', () => {
    expect(cn('font-mono font-medium', 'font-semibold')).toBe('font-mono font-semibold')
    expect(cn('inline-flex', 'hidden')).toBe('hidden')
    expect(cn('relative', 'absolute')).toBe('absolute')
  })
  it('leaves unknown classes alone', () => {
    expect(cn('cc-pop-in', 'cc-pop-in foo')).toBe('cc-pop-in cc-pop-in foo')
  })
  it('keeps outline style, width, offset and colour as separate groups (obj 905442)', () => {
    expect(cn('bg-accent/10 outline outline-2 outline-offset-4 outline-accent')).toBe(
      'bg-accent/10 outline outline-2 outline-offset-4 outline-accent',
    )
    expect(cn('bg-accent/5 outline outline-1 outline-offset-4 outline-accent/40')).toBe(
      'bg-accent/5 outline outline-1 outline-offset-4 outline-accent/40',
    )
    // same-group override still wins: width replaces width, colour replaces colour
    expect(cn('outline-1', 'outline-2')).toBe('outline-2')
    expect(cn('outline-accent', 'outline-danger')).toBe('outline-danger')
    // style group: outline-none still beats a bare outline and the reverse
    expect(cn('outline', 'outline-none')).toBe('outline-none')
    expect(cn('outline-none', 'outline')).toBe('outline')
    // variant-scoped uses are unchanged
    expect(cn('focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50')).toBe(
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
    )
  })
})
