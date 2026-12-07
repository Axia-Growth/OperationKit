/**
 * Guard (obj 902481, audit F17): `lib/settings.ts` is the ONE reader for the
 * `settings` table. The server once held 24 private `readSetting` copies with
 * diverging `null` / `undefined` and trim rules; a new copy fails here.
 *
 * Plain fs reads, no imports of the code it checks. Covers the server, client,
 * shared and the repo's scripts, and both declaration forms:
 * a `readSetting…` function declaration and a `const|let|var readSetting… =`.
 * (The sample below spells the keyword through `FN` so that
 * a plain git grep for the declaration still finds only lib/settings.ts.)
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SELF = fileURLToPath(import.meta.url)
const SERVER_SRC = path.resolve(path.dirname(SELF), '..')
const REPO = path.resolve(SERVER_SRC, '../../..')
const ALLOWED = path.join(SERVER_SRC, 'lib/settings.ts')

const ROOTS = ['app/server/src', 'app/server/scripts', 'app/client/src', 'app/shared', 'scripts']
  .map(r => path.join(REPO, r))
  .filter(r => fs.existsSync(r))

const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'coverage'])

// A definition, not a call or an import: a function declaration named readSetting*
// (with or without type parameters), or `const readSettingX =` (arrow / function expression).
const DEFINITION = /\bfunction\s+(readSetting\w*)\s*[<(]|\b(?:const|let|var)\s+(readSetting\w*)\s*(?::[^=]+)?=/g

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (CODE_EXT.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** Every readSetting* definition under the roots: "<repo-relative path>:<line> <name>". */
function definitions(): Array<{ file: string; where: string }> {
  const hits: Array<{ file: string; where: string }> = []
  for (const root of ROOTS) {
    for (const file of walk(root)) {
      if (file === SELF) continue
      const src = fs.readFileSync(file, 'utf8')
      for (const m of src.matchAll(DEFINITION)) {
        const line = src.slice(0, m.index).split('\n').length
        hits.push({ file, where: `${path.relative(REPO, file)}:${line} ${m[1] ?? m[2]}` })
      }
    }
  }
  return hits
}

describe('settings readers live in lib/settings.ts only (obj 902481)', () => {
  const hits = definitions()

  it('the scan sees the real definitions (sanity)', () => {
    const own = hits.filter(h => h.file === ALLOWED).map(h => h.where.split(' ')[1])
    expect(own).toEqual(expect.arrayContaining(['readSetting', 'readSettingTrimmed']))
  })

  it('no other file defines its own readSetting*', () => {
    const strays = hits.filter(h => h.file !== ALLOWED).map(h => h.where)
    // Import readSetting / readSettingTrimmed / readFlag / readInt from lib/settings.ts instead.
    expect(strays).toEqual([])
  })

  it('the pattern catches both declaration forms and ignores calls / imports', () => {
    const FN = 'function'
    const sample = [
      `${FN} readSetting(db, key) {}`,
      `export ${FN} readSettingFlag<T>(key) {}`,
      'const readSettingValue = (k: string) => null',
      'let readSettingX: (k: string) => string | null = k => null',
      "import { readSetting } from './settings.js'",
      'const v = readSetting(db, key)',
      'readSettingTrimmed(getDb, KEY)',
    ].join('\n')
    const names = [...sample.matchAll(DEFINITION)].map(m => m[1] ?? m[2])
    expect(names).toEqual(['readSetting', 'readSettingFlag', 'readSettingValue', 'readSettingX'])
  })
})
