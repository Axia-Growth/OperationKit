// obj 902541 (CodeQL js/path-injection): the knowledge base folder comes from a
// request's workspace; every folder ensureKbFolders makes must stay inside it.
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ensureKbFolders, kbSubdir } from './ingest.js'
import { KB_FOLDERS } from './notes.js'

const made: string[] = []
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

describe('kbSubdir / ensureKbFolders', () => {
  it('creates every KB folder inside the knowledge base, as before', () => {
    const kb = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-kb-subdir-'))
    made.push(kb)
    ensureKbFolders(kb)
    for (const f of KB_FOLDERS) expect(fs.statSync(path.join(kb, f)).isDirectory()).toBe(true)
    expect(kbSubdir(kb, 'sources/inbox')).toBe(path.join(path.resolve(kb), 'sources', 'inbox'))
    // a non-normalized root resolves to the same folder
    expect(kbSubdir(`${kb}/./x/..`, 'sources/files')).toBe(path.join(path.resolve(kb), 'sources', 'files'))
  })

  it('refuses a folder that would land outside (or on) the knowledge base', () => {
    const kb = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-kb-subdir-'))
    made.push(kb)
    for (const rel of ['../escape', 'sources/../../escape', '/etc/cc-escape', '', '.', `../${path.basename(kb)}-sibling`]) {
      expect(() => kbSubdir(kb, rel), rel).toThrow(/escapes the knowledge base/)
    }
    expect(fs.existsSync(path.join(path.dirname(kb), 'escape'))).toBe(false)
  })
})
