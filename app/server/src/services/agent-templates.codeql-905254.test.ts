/**
 * Path containment for agent file import and lookup (obj 905254, CodeQL js/path-injection).
 * A path outside the import folders is refused before the file system is asked about it.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-codeql-905254-templates-')))
const IMPORTS = path.join(TMP, 'imports')
const AGENTS = path.join(TMP, 'agents')
const OUTSIDE = path.join(TMP, 'outside')
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.AGENT_IMPORTS_DIR = IMPORTS
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_TEMPLATES_DIR = path.join(TMP, 'templates')

const { AgentInstallError, containedPath, importAgentFromPath, installedAgentFilePath } = await import('./agent-templates.js')

function statusOf(fn: () => unknown): number {
  try {
    fn()
  } catch (err) {
    if (err instanceof AgentInstallError) return err.status
    throw err
  }
  throw new Error('expected a refusal')
}

beforeAll(() => {
  for (const d of [IMPORTS, AGENTS, OUTSIDE, path.join(IMPORTS, 'folder'), path.join(AGENTS, 'helper')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(OUTSIDE, 'secret.yaml'), 'not: an agent\n')
  fs.writeFileSync(path.join(IMPORTS, 'broken.yaml'), 'not: an agent\n')
  fs.writeFileSync(path.join(IMPORTS, 'notes.txt'), 'hello\n')
  fs.writeFileSync(path.join(IMPORTS, 'folder', 'agent.yaml'), 'not: an agent\n')
  fs.writeFileSync(path.join(AGENTS, 'helper', 'agent.yaml'), 'name: Helper\n')
  fs.symlinkSync(path.join(OUTSIDE, 'secret.yaml'), path.join(IMPORTS, 'link.yaml'))
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))

describe('importAgentFromPath containment (codeql 905254)', () => {
  it('refuses a path outside the import folders without probing the file system', () => {
    const exists = vi.spyOn(fs, 'existsSync')
    const stat = vi.spyOn(fs, 'statSync')
    const read = vi.spyOn(fs, 'readFileSync')
    const hostile = [
      '/etc/passwd',
      '/etc/cc-codeql-905254-no-such-file.yaml', // a missing file used to answer 404: an existence check
      path.join(OUTSIDE, 'secret.yaml'),
      path.join(OUTSIDE, 'no-such-file.yaml'),
      `${IMPORTS}/../outside/secret.yaml`,
      `${IMPORTS}/folder/../../outside`,
      '../../../../../../etc/passwd',
    ]
    for (const p of hostile) expect(statusOf(() => importAgentFromPath(p)), p).toBe(403)
    const touched = [...exists.mock.calls, ...stat.mock.calls, ...read.mock.calls].map(c => String(c[0]))
    expect(touched.filter(t => t.startsWith('/etc') || t.startsWith(OUTSIDE))).toEqual([])
  })

  it('refuses a symlink inside an import folder that leads out of it', () => {
    const read = vi.spyOn(fs, 'readFileSync')
    expect(statusOf(() => importAgentFromPath(path.join(IMPORTS, 'link.yaml')))).toBe(403)
    expect(read.mock.calls.map(c => String(c[0])).filter(t => t.startsWith(OUTSIDE))).toEqual([])
  })

  it('still reads a file or folder inside an import folder (legit input unchanged)', () => {
    // 400 = the file was read and the agent file checker refused its content.
    expect(statusOf(() => importAgentFromPath(path.join(IMPORTS, 'broken.yaml')))).toBe(400)
    expect(statusOf(() => importAgentFromPath(`  ${path.join(IMPORTS, 'folder')}  `))).toBe(400)
    expect(statusOf(() => importAgentFromPath(`${IMPORTS}/folder/../broken.yaml`))).toBe(400)
    expect(statusOf(() => importAgentFromPath(path.join(IMPORTS, 'missing.yaml')))).toBe(404)
    expect(statusOf(() => importAgentFromPath(IMPORTS))).toBe(404) // a folder with no agent file
    expect(statusOf(() => importAgentFromPath(path.join(IMPORTS, 'notes.txt')))).toBe(400)
    expect(statusOf(() => importAgentFromPath('   '))).toBe(400)
  })
})

describe('containedPath (codeql 905254)', () => {
  it('returns the path only when it is a root or inside one', () => {
    expect(containedPath('/a/b/c.yaml', ['/x', '/a/b'])).toBe('/a/b/c.yaml')
    expect(containedPath('/a/b', ['/a/b'])).toBe('/a/b')
    expect(containedPath('/a/bc/c.yaml', ['/a/b'])).toBeNull()
    expect(containedPath('/a', ['/a/b'])).toBeNull()
    expect(containedPath('/etc/passwd', ['/a/b'])).toBeNull()
    expect(containedPath('/a/b', [])).toBeNull()
  })
})

describe('installedAgentFilePath containment (codeql 905254)', () => {
  it('refuses traversal and absolute paths as an agent ID', () => {
    const exists = vi.spyOn(fs, 'existsSync')
    for (const slug of ['../outside', '..', '../../etc', '/etc', 'helper/../../outside', 'helper/', '']) {
      expect(installedAgentFilePath(slug), slug).toBeNull()
    }
    expect(exists).not.toHaveBeenCalled()
  })

  it('finds an installed agent file at the same path as before', () => {
    expect(installedAgentFilePath('helper')).toBe(path.join(AGENTS, 'helper', 'agent.yaml'))
    expect(installedAgentFilePath('not-installed')).toBeNull()
  })
})
