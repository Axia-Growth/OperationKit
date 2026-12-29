// CodeQL js/tainted-format-string (obj 905254): the requested window must reach
// console.error as `%s` arguments, never inside the format string.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { format } from 'node:util'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP_DB = path.join(os.tmpdir(), `cc-costs-codeql-905254-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-costs-codeql-xx'

const { logCostsRangeFailure } = await import('./costs.js')

function loggedLine(start: string, end: string, detail: unknown): string {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  logCostsRangeFailure(start, end, detail)
  expect(spy).toHaveBeenCalledTimes(1)
  // What console.error prints: its arguments run through util.format.
  return format(...(spy.mock.calls[0] as [unknown, ...unknown[]]))
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
})

describe('logCostsRangeFailure (codeql 905254)', () => {
  it('logs a window full of format specifiers literally, without eating the error detail', () => {
    const start = '%s %d %o %j'
    const end = '%s %%'
    expect(loggedLine(start, end, 'Error: boom')).toBe(`[costs/range] failed for ${start}..${end}: Error: boom`)
  })

  it('the format string is a constant', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logCostsRangeFailure('%s', '%d', 'x')
    expect(spy.mock.calls[0][0]).toBe('[costs/range] failed for %s..%s:')
  })

  it('logs an ordinary window exactly as before', () => {
    expect(loggedLine('2026-01-01', '2026-01-31', 'Error: boom')).toBe('[costs/range] failed for 2026-01-01..2026-01-31: Error: boom')
  })
})
