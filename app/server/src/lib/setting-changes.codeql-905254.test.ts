// CodeQL js/tainted-format-string (obj 905254): the setting key is caller-chosen
// text; it must reach console.warn as a `%s` argument, never inside the format.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { format } from 'node:util'
import type Database from 'better-sqlite3'
import { recordSettingChange } from './setting-changes.js'

const failingDb = { prepare() { throw new Error('disk is full') } } as unknown as Database.Database

function warnedLine(key: string): string {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const id = recordSettingChange(failingDb, { key, oldValue: 'a', newValue: 'b', actor: 'user:1', via: 'test' })
  expect(id).toBeNull()
  expect(spy).toHaveBeenCalledTimes(1)
  // What console.warn prints: its arguments run through util.format.
  return format(...(spy.mock.calls[0] as [unknown, ...unknown[]]))
}

afterEach(() => { vi.restoreAllMocks() })

describe('recordSettingChange failure log (codeql 905254)', () => {
  it('logs a key full of format specifiers literally, without eating the error message', () => {
    const key = 'evil %s %d %o %j %%'
    expect(warnedLine(key)).toBe(`[setting-changes] could not record a change to ${key}: disk is full`)
  })

  it('logs an ordinary key exactly as before', () => {
    expect(warnedLine('routines.max_parallel')).toBe('[setting-changes] could not record a change to routines.max_parallel: disk is full')
  })
})
