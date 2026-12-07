import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { readFlag, readInt, readSetting, readSettingTrimmed } from './settings.js'

function dbWith(rows: Record<string, string | null>): Database.Database {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  const ins = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
  for (const [k, v] of Object.entries(rows)) ins.run(k, v)
  return db
}

describe('lib/settings (obj 902481)', () => {
  const db = dbWith({ raw: '  padded  ', empty: '', blank: '   ', nul: null, on: '1', off: '0', yes: 'true', n: ' 42 ', frac: '7.9', neg: '-3', junk: 'abc' })

  it('readSetting returns the stored value untouched, null when unset', () => {
    expect(readSetting(db, 'raw')).toBe('  padded  ')
    expect(readSetting(db, 'empty')).toBe('')
    expect(readSetting(db, 'nul')).toBeNull()
    expect(readSetting(db, 'missing')).toBeNull()
  })

  it('never throws: no DB, a getter that throws, or no settings table all read as unset', () => {
    expect(readSetting(null, 'raw')).toBeNull()
    expect(readSetting(undefined, 'raw')).toBeNull()
    expect(readSetting(() => { throw new Error('Database not initialized') }, 'raw')).toBeNull()
    expect(readSetting(new Database(':memory:'), 'raw')).toBeNull()
  })

  it('a getter is called lazily, at read time', () => {
    let calls = 0
    const get = () => { calls++; return db }
    expect(calls).toBe(0)
    expect(readSetting(get, 'on')).toBe('1')
    expect(calls).toBe(1)
  })

  it('readSettingTrimmed trims and treats empty / whitespace as unset', () => {
    expect(readSettingTrimmed(db, 'raw')).toBe('padded')
    expect(readSettingTrimmed(db, 'empty')).toBeNull()
    expect(readSettingTrimmed(db, 'blank')).toBeNull()
    expect(readSettingTrimmed(db, 'missing')).toBeNull()
  })

  it("readFlag: exactly '1' on, exactly '0' off, anything else is the fallback", () => {
    expect(readFlag(db, 'on')).toBe(true)
    expect(readFlag(db, 'off', true)).toBe(false)
    expect(readFlag(db, 'missing')).toBe(false)
    expect(readFlag(db, 'missing', true)).toBe(true)
    expect(readFlag(db, 'yes')).toBe(false)
    expect(readFlag(db, 'junk', true)).toBe(true)
    expect(readFlag(null, 'on', true)).toBe(true)
  })

  it('readInt parses whole numbers, truncates fractions, falls back on junk / unset', () => {
    expect(readInt(db, 'n', 5)).toBe(42)
    expect(readInt(db, 'frac', 5)).toBe(7)
    expect(readInt(db, 'neg', 5)).toBe(-3)
    expect(readInt(db, 'junk', 5)).toBe(5)
    expect(readInt(db, 'empty', 5)).toBe(5)
    expect(readInt(db, 'missing', 5)).toBe(5)
  })
})
