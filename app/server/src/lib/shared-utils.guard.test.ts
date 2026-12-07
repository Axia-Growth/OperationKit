/**
 * Guard (obj 902484, audit F20): shared micro-utilities live in ONE module
 * each — no re-introduced copy-pasted local definitions of `tableExists`,
 * `sqlTime`, `safeEqual`, `errText`, `clip`, or `parseModelJson`.
 *
 * Plain fs reads, no imports of the code it checks.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SELF = fileURLToPath(import.meta.url)
const SERVER_SRC = path.resolve(path.dirname(SELF), '..')
const REPO = path.resolve(SERVER_SRC, '../../..')

const ROOTS = ['app/server/src', 'app/server/scripts', 'app/client/src', 'app/shared', 'scripts']
  .map(r => path.join(REPO, r))
  .filter(r => fs.existsSync(r))

const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'coverage'])

const TARGETS: ReadonlyArray<{ name: string; allowed: string }> = [
  { name: 'tableExists', allowed: 'app/server/src/lib/sqlite-util.ts' },
  { name: 'sqlTime', allowed: 'app/server/src/lib/sqlite-util.ts' },
  { name: 'safeEqual', allowed: 'app/server/src/lib/crypto-util.ts' },
  { name: 'errText', allowed: 'app/client/src/lib/format.ts' },
  { name: 'clip', allowed: 'app/shared/text.ts' },
  { name: 'parseModelJson', allowed: 'app/server/src/lib/model-json.ts' },
]

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (CODE_EXT.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

function definitionsOf(name: string): string[] {
  const re = new RegExp(`\\bfunction\\s+${name}\\s*[<(]|\\b(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=`, 'g')
  const hits: string[] = []
  for (const root of ROOTS) {
    for (const file of walk(root)) {
      if (file === SELF) continue
      const src = fs.readFileSync(file, 'utf8')
      for (const m of src.matchAll(re)) {
        const line = src.slice(0, m.index).split('\n').length
        hits.push(`${path.relative(REPO, file)}:${line}`)
      }
    }
  }
  return hits
}

describe('shared utilities have one definition each (obj 902484, F20)', () => {
  for (const { name, allowed } of TARGETS) {
    it(`${name} is defined only in ${allowed}`, () => {
      const hits = definitionsOf(name)
      const own = hits.filter(h => h.startsWith(`${allowed}:`))
      const strays = hits.filter(h => !h.startsWith(`${allowed}:`))
      expect(own.length).toBe(1)
      expect(strays).toEqual([])
    })
  }
})
