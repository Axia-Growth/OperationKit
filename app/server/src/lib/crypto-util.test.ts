import { describe, it, expect } from 'vitest'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { safeEqual } from './crypto-util.js'

describe('safeEqual', () => {
  it('returns true for identical strings (including empty and unicode)', () => {
    expect(safeEqual('secret-token-123', 'secret-token-123')).toBe(true)
    expect(safeEqual('', '')).toBe(true)
    expect(safeEqual('héllo-🔑', 'héllo-🔑')).toBe(true)
  })

  it('returns false without throwing on mismatches or differing lengths', () => {
    expect(safeEqual('secret-token-123', 'secret-token-124')).toBe(false)
    expect(safeEqual('short', 'much-longer-token')).toBe(false)
    expect(safeEqual('', 'non-empty')).toBe(false)
    expect(safeEqual('non-empty', '')).toBe(false)
  })

  it('a value that is a prefix of the other, or differs only by trailing NUL bytes, is not equal', () => {
    expect(safeEqual('secret', 'secret\u0000')).toBe(false)
    expect(safeEqual('secret\u0000\u0000', 'secret')).toBe(false)
    expect(safeEqual('secret', 'secret-token')).toBe(false)
    expect(safeEqual('\u0000', '')).toBe(false)
  })

  it('does not hash the values it compares (obj 902541)', () => {
    const src = fs.readFileSync(fileURLToPath(new URL('./crypto-util.ts', import.meta.url)), 'utf8')
    expect(src).not.toMatch(/createHash\(/)
    expect(src).toMatch(/timingSafeEqual\(/)
  })
})
