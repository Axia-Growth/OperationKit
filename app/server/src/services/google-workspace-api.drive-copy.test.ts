import { describe, it, expect } from 'vitest'
import { driveCopyFile, driveRenameFile, GoogleArgError } from './google-workspace-api.js'
import { findGoogleTool, googleToolsForMode } from '../lib/google-tool-catalog.js'

// obj 905002: a card asked to "copy the old letter and rewrite it" had no copy
// tool, so it overwrote a real Doc instead. These pin the two new Drive writes.
function fakeApi(reply: unknown) {
  const calls: { url: string; init?: RequestInit }[] = []
  const api = {
    call: async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  }
  return { api: api as never, calls }
}

describe('drive_copy_file / drive_rename_file (obj 905002)', () => {
  it('are write tools on read_and_drafts only, needing the full Drive scope', () => {
    for (const n of ['drive_copy_file', 'drive_rename_file']) {
      const t = findGoogleTool(n)!
      expect(t.needs).toBe('write')
      expect(t.scopes).toEqual([['https://www.googleapis.com/auth/drive']])
      expect(googleToolsForMode('read_and_drafts').map(x => x.name)).toContain(n)
      expect(googleToolsForMode('drafts_only', ['drive']).map(x => x.name)).not.toContain(n)
      expect(googleToolsForMode('search_and_read_only').map(x => x.name)).not.toContain(n)
    }
  })

  it('copy POSTs files/<id>/copy with the name and folder, and returns the new file', async () => {
    const { api, calls } = fakeApi({ id: 'NEWID12345', name: 'Fred letter', mimeType: 'application/vnd.google-apps.document', webViewLink: 'https://docs.google.com/document/d/NEWID12345/edit' })
    const out = await driveCopyFile(api, { id: 'SRCID12345', name: 'Fred letter', folder_id: 'FOLDER12345' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toMatch(/\/drive\/v3\/files\/SRCID12345\/copy\?/)
    expect(calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ name: 'Fred letter', parents: ['FOLDER12345'] })
    expect(out).toMatchObject({ id: 'NEWID12345', name: 'Fred letter', copied_from: 'SRCID12345', link: 'https://docs.google.com/document/d/NEWID12345/edit' })
  })

  it('copy with no name or folder sends an empty body (Google names it "Copy of …")', async () => {
    const { api, calls } = fakeApi({ id: 'NEWID12345' })
    await driveCopyFile(api, { id: 'SRCID12345' })
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({})
  })

  it('rename PATCHes only the name', async () => {
    const { api, calls } = fakeApi({ id: 'FILEID12345', name: 'New name' })
    const out = await driveRenameFile(api, { id: 'FILEID12345', name: 'New name' })
    expect(calls[0].init?.method).toBe('PATCH')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ name: 'New name' })
    expect(out).toMatchObject({ id: 'FILEID12345', name: 'New name' })
  })

  it('refuses a bad id or a missing name before any Google request', async () => {
    const { api, calls } = fakeApi({})
    await expect(driveCopyFile(api, { id: '../etc' })).rejects.toBeInstanceOf(GoogleArgError)
    await expect(driveRenameFile(api, { id: 'FILEID12345' })).rejects.toBeInstanceOf(GoogleArgError)
    expect(calls).toHaveLength(0)
  })
})
