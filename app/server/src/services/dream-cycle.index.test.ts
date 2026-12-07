/**
 * The dream cycle's index phase runs the minion script as an ARGUMENT to bash,
 * never as shell text (obj 902541, CodeQL js/shell-command-injection-from-environment):
 * a MINION_DIR with shell syntax in it is just a path.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { rebuildIndexes } from './dream-cycle.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function minion(name: string): { dir: string; marker: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-dream-index-'))
  dirs.push(root)
  const marker = path.join(root, 'pwned')
  const dir = path.join(root, name.replace('MARKER', marker))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index-rebuild.sh'), 'echo rebuilt-ok\n')
  return { dir, marker }
}

describe('rebuildIndexes', () => {
  it('runs index-rebuild.sh and returns its output', () => {
    const { dir } = minion('minion')
    expect(rebuildIndexes(dir)).toEqual({ status: 'completed', output: 'rebuilt-ok\n' })
  })

  it('a directory name with shell syntax is not executed', () => {
    const { dir, marker } = minion('m$(touch MARKER)x')
    expect(rebuildIndexes(dir)).toEqual({ status: 'completed', output: 'rebuilt-ok\n' })
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('skips when the script is missing', () => {
    expect(rebuildIndexes(path.join(os.tmpdir(), 'cc-dream-no-such-dir-902541'))).toMatchObject({ status: 'skipped' })
  })
})
