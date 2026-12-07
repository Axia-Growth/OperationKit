import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isIndexableKbFile } from './kb-indexable.js'
import {
  searchVaultIndex,
  resetVaultIndexCache,
  invalidateVaultIndex,
  signatureOf,
  vaultIndexStats,
} from './vault-index.js'
import { noteKbChanged } from './kb-semantic/service.js'
import { searchKnowledge, searchKnowledgeGrep, searchKnowledgeForWorkspace } from './knowledge-search.js'

/**
 * obj 902289 — a page in the wiki trash, or a note named like a credential
 * store, must never come back from keyword search, the grep fallback, or the
 * automatic card-start retrieval (`context-builder.ts` calls exactly
 * `searchKnowledgeForWorkspace`, exercised directly below). All three paths
 * now share one rule, `isIndexableKbFile` (kb-indexable.ts).
 */

let root: string
const WS = 'acme'

function write(rel: string, text: string): void {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-idx-')))
  process.env.SECOND_BRAIN_ROOT = root
  resetVaultIndexCache()

  write(`workspaces/${WS}/notes/onboarding.md`, '# Onboarding\nThe pipeline rollout plan covers every new hire step by step.')
  write(`workspaces/${WS}/.kb-wiki/trash/onboarding-old.md`, '# Onboarding (trashed)\nThe pipeline rollout plan, an old draft.')
  write(`workspaces/${WS}/.trash/onboarding-also-old.md`, '# Onboarding (also trashed)\nThe pipeline rollout plan, another old draft.')
  write(`workspaces/${WS}/credentials.md`, '# Credentials\nThe pipeline rollout plan deploy key is stored here.')
})

afterEach(() => {
  resetVaultIndexCache()
  delete process.env.SECOND_BRAIN_ROOT
  fs.rmSync(root, { recursive: true, force: true })
})

describe('isIndexableKbFile (shared rule)', () => {
  it('refuses the wiki trash, the legacy trash folder, and credential-named files', () => {
    expect(isIndexableKbFile(root, path.join(root, `workspaces/${WS}/notes/onboarding.md`))).toBe(true)
    expect(isIndexableKbFile(root, path.join(root, `workspaces/${WS}/.kb-wiki/trash/onboarding-old.md`))).toBe(false)
    expect(isIndexableKbFile(root, path.join(root, `workspaces/${WS}/.trash/onboarding-also-old.md`))).toBe(false)
    expect(isIndexableKbFile(root, path.join(root, `workspaces/${WS}/credentials.md`))).toBe(false)
  })
})

describe('keyword search (vault-index.ts)', () => {
  it('never returns a trashed page or a credential-named note; an ordinary page beside them still comes back', () => {
    const hits = searchVaultIndex('pipeline rollout plan', WS)
    const paths = hits.map(h => h.path)
    expect(paths.some(p => p.endsWith('notes/onboarding.md'))).toBe(true)
    expect(paths.some(p => p.includes('.kb-wiki/trash'))).toBe(false)
    expect(paths.some(p => p.includes('/.trash/'))).toBe(false)
    expect(paths.some(p => p.endsWith('/credentials.md'))).toBe(false)
  })

  it('reuses the cached index across queries without per-query filesystem rescans', () => {
    const first = searchVaultIndex('pipeline rollout plan', WS)
    expect(first.some(h => h.path.endsWith('notes/onboarding.md'))).toBe(true)
    expect(vaultIndexStats()).toMatchObject({ scans: 1, builds: 1, cached: true, dirty: false })

    const second = searchVaultIndex('pipeline rollout plan', WS)
    expect(second.some(h => h.path.endsWith('notes/onboarding.md'))).toBe(true)
    // No filesystem scan or FTS5 rebuild on steady-state reads.
    expect(vaultIndexStats()).toMatchObject({ scans: 1, builds: 1, dirty: false })

    // Invalidating when nothing on disk changed scans once and skips rebuilding FTS5.
    invalidateVaultIndex()
    expect(vaultIndexStats().dirty).toBe(true)
    searchVaultIndex('pipeline rollout plan', WS)
    expect(vaultIndexStats()).toMatchObject({ scans: 2, builds: 1, dirty: false })
  })

  it('path-hashed fingerprint and write-hook invalidation catch a file rename even with unchanged count and mtime', () => {
    const before = signatureOf([{ path: '/vault/a.md', size: 42, mtimeMs: 1700000000000 }])
    const renamed = signatureOf([{ path: '/vault/b.md', size: 42, mtimeMs: 1700000000000 }])
    expect(renamed).not.toBe(before)

    const oldAbs = path.join(root, `workspaces/${WS}/notes/onboarding.md`)
    const newAbs = path.join(root, `workspaces/${WS}/notes/onboarding-renamed.md`)
    expect(searchVaultIndex('pipeline rollout plan', WS).map(h => h.path)).toEqual([oldAbs])
    expect(vaultIndexStats()).toMatchObject({ scans: 1, builds: 1 })

    const st = fs.statSync(oldAbs)
    fs.renameSync(oldAbs, newAbs)
    // Preserve exact mtime so a count+maxMtime fingerprint would have missed this rename.
    fs.utimesSync(newAbs, st.atime, st.mtime)
    noteKbChanged(oldAbs, newAbs)
    expect(vaultIndexStats().dirty).toBe(true)

    const hits = searchVaultIndex('pipeline rollout plan', WS)
    expect(hits.map(h => h.path)).toEqual([newAbs])
    expect(vaultIndexStats()).toMatchObject({ scans: 2, builds: 2, dirty: false })
  })
})

describe('fallback search (knowledge-search.ts grep path)', () => {
  it('never returns a trashed page or a credential-named note; an ordinary page beside them still comes back', () => {
    const hits = searchKnowledgeGrep('pipeline rollout plan', WS)
    const paths = hits.map(h => h.path)
    expect(paths.some(p => p.endsWith('notes/onboarding.md'))).toBe(true)
    expect(paths.some(p => p.includes('.kb-wiki/trash'))).toBe(false)
    expect(paths.some(p => p.includes('/.trash/'))).toBe(false)
    expect(paths.some(p => p.endsWith('/credentials.md'))).toBe(false)
  })

  it('also holds for searchKnowledge() when the semantic/keyword tier finds nothing', () => {
    const hits = searchKnowledge('pipeline rollout plan', WS)
    const paths = hits.map(h => h.path)
    expect(paths.some(p => p.includes('.kb-wiki/trash') || p.includes('/.trash/') || p.endsWith('/credentials.md'))).toBe(false)
  })
})

describe('card-start context (the function context-builder.ts calls)', () => {
  it('searchKnowledgeForWorkspace never injects a trashed page or a credential-named note into a worker prompt', () => {
    // context-builder.ts:453 calls exactly this function with the card's
    // title+description as the query and the card's workspace.
    const hits = searchKnowledgeForWorkspace('help with the pipeline rollout plan', WS)
    const paths = hits.map(h => h.path)
    expect(paths.some(p => p.endsWith('notes/onboarding.md'))).toBe(true)
    expect(paths.some(p => p.includes('.kb-wiki/trash'))).toBe(false)
    expect(paths.some(p => p.includes('/.trash/'))).toBe(false)
    expect(paths.some(p => p.endsWith('/credentials.md'))).toBe(false)
  })
})
