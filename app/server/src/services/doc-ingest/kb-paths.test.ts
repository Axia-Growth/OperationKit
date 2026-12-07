/**
 * obj 902160 — workspaceKbRoot() falls back to the workspace's default
 * knowledge folder when the stored vault_path does not exist on this server.
 *
 * Mocks `../workspaces.js` so this exercises the fallback logic in isolation,
 * without pulling in `db/index.ts` (and its whole native-module dependency
 * chain) — the integration path through /api/docs is covered end-to-end by
 * `routes/session-kb-access.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-kb-paths-')))
const VAULT = path.join(TMP, 'vault')
const MISSING_VAULT = path.join(TMP, 'does-not-exist', 'vault')

let storedVaultPath: string | null = null

vi.mock('../workspaces.js', () => ({
  getWorkspace: (slug: string) => ({ slug, vault_path: storedVaultPath }),
  getWorkspaceSlugs: () => ['acme'],
}))

const { workspaceKbRoot, kbDirInsideRoot } = await import('./kb-paths.js')

describe('workspaceKbRoot fallback (obj 902160)', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(VAULT, 'workspaces', 'acme'), { recursive: true })
    storedVaultPath = null
  })
  afterEach(() => {
    fs.rmSync(VAULT, { recursive: true, force: true })
  })

  it('uses the stored vault_path when it exists on disk', () => {
    const existing = path.join(TMP, 'custom-vault')
    fs.mkdirSync(existing, { recursive: true })
    storedVaultPath = existing
    expect(workspaceKbRoot('acme', { SECOND_BRAIN_ROOT: VAULT } as NodeJS.ProcessEnv)).toBe(path.resolve(existing))
    fs.rmSync(existing, { recursive: true, force: true })
  })

  it('falls back to the default workspace folder when the stored vault_path is missing', () => {
    storedVaultPath = MISSING_VAULT
    const result = workspaceKbRoot('acme', { SECOND_BRAIN_ROOT: VAULT } as NodeJS.ProcessEnv)
    expect(result).toBe(path.resolve(path.join(VAULT, 'workspaces', 'acme')))
  })

  it('resolves to the default folder directly when no vault_path is stored at all', () => {
    storedVaultPath = null
    const result = workspaceKbRoot('acme', { SECOND_BRAIN_ROOT: VAULT } as NodeJS.ProcessEnv)
    expect(result).toBe(path.resolve(path.join(VAULT, 'workspaces', 'acme')))
  })

  it('returns the stored (missing) path when the default folder ALSO does not exist', () => {
    fs.rmSync(path.join(VAULT, 'workspaces', 'acme'), { recursive: true, force: true })
    storedVaultPath = MISSING_VAULT
    const result = workspaceKbRoot('acme', { SECOND_BRAIN_ROOT: VAULT } as NodeJS.ProcessEnv)
    expect(result).toBe(path.resolve(MISSING_VAULT))
  })
})

describe('kbDirInsideRoot: the fallback can never leave the knowledge base (obj 902541)', () => {
  const env = { SECOND_BRAIN_ROOT: VAULT } as NodeJS.ProcessEnv

  it('accepts a folder strictly inside the knowledge base root', () => {
    expect(kbDirInsideRoot(path.join(VAULT, 'workspaces', 'acme'), env)).toBe(path.join(VAULT, 'workspaces', 'acme'))
  })

  it('refuses the root itself, a sibling with the same prefix and anything that climbs out', () => {
    for (const dir of [VAULT, `${VAULT}-other/workspaces/acme`, path.join(VAULT, '..', 'elsewhere'), path.join(VAULT, 'workspaces', '..', '..', 'x'), '/etc']) {
      expect(kbDirInsideRoot(dir, env), dir).toBeNull()
    }
  })

  it('rejects a workspace slug that could climb out before any path is built', () => {
    for (const bad of ['../acme', 'acme/../../x', '.', '']) {
      expect(() => workspaceKbRoot(bad, env), bad).toThrow(/invalid workspace slug/)
    }
  })
})
