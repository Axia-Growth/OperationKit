/**
 * recordDocsApiCaptureSave never throws, and its warning is logged with a
 * constant format string (obj 902541, CodeQL js/tainted-format-string): the
 * objective id is an argument, so a '%s' / '%o' that reached it is printed as
 * text and never consumes the error message.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type Database from 'better-sqlite3'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-capture-saves-')))
process.env.SECOND_BRAIN_ROOT = TMP

vi.mock('./workspaces.js', () => ({
  getWorkspace: (slug: string) => ({ slug, vault_path: null }),
  getWorkspaceSlugs: () => ['acme'],
}))

const { recordDocsApiCaptureSave } = await import('./capture-saves.js')

const failingDb = { prepare: () => { throw new Error('disk I/O error') } } as unknown as Database.Database

describe('recordDocsApiCaptureSave: a bookkeeping failure', () => {
  afterEach(() => vi.restoreAllMocks())

  it('returns false and warns with a constant format string and the id as an argument', () => {
    const doc = path.join(TMP, 'workspaces', 'acme', 'decisions', '2026-12-07-x.md')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ok = recordDocsApiCaptureSave(failingDb, { objectiveId: 902541, workspace: 'acme', resolvedPath: doc, existedBefore: false }, 'decisions')
    expect(ok).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    const [format, id, message] = warn.mock.calls[0]
    expect(format).toBe('[capture-saves] could not record a docs API save for objective %s:')
    expect(id).toBe('902541')
    expect(message).toBe('disk I/O error')
  })

  it('a doc outside the workspace capture folder is ignored without touching the DB', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ok = recordDocsApiCaptureSave(failingDb, { objectiveId: 1, workspace: 'acme', resolvedPath: path.join(TMP, 'elsewhere.md'), existedBefore: true }, 'decisions')
    expect(ok).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })
})
