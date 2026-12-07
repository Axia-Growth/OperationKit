/**
 * Cycle guard for the db layer (obj 902473, audit F9).
 *
 * `db/schema/models.ts` used to import the notifier (-> ws/index -> node-pty)
 * and the Antigravity engine service. Every test that touched the DB then
 * needed native node-pty (453/703 server test files crashed without it), Vitest
 * re-evaluated a large graph per file, and models.ts hit a TDZ error on
 * ANTIGRAVITY_SEED_MODELS. This walks the STATIC (runtime, non-`import type`)
 * import graph from db/index.ts with plain fs reads — it imports nothing it
 * checks — and fails if the db layer can reach ws/index.ts or node-pty again.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// `import x from '…'`, `import { a } from '…'`, `import '…'`, `export … from '…'`.
// `import type` / `export type` are erased at compile time and never load a module.
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm

function resolveLocal(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec).replace(/\.js$/, '')
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(c)) return c
  }
  return null
}

/** Runtime imports of one file: local files (absolute) and packages (`pkg:<name>`). */
function importsOf(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8')
  const out: string[] = []
  for (const m of src.matchAll(STATIC_IMPORT)) {
    const spec = m[1]
    if (spec.startsWith('.')) {
      const t = resolveLocal(file, spec)
      if (t) out.push(t)
    } else {
      out.push(`pkg:${spec}`)
    }
  }
  return out
}

/** BFS from `entry`; returns every reachable node mapped to the file that first imported it. */
function reachableFrom(entry: string): Map<string, string | null> {
  const parent = new Map<string, string | null>([[entry, null]])
  const queue = [entry]
  while (queue.length) {
    const f = queue.shift()!
    for (const t of importsOf(f)) {
      if (parent.has(t)) continue
      parent.set(t, f)
      if (!t.startsWith('pkg:')) queue.push(t)
    }
  }
  return parent
}

function chain(graph: Map<string, string | null>, node: string): string {
  const parts: string[] = []
  for (let n: string | null | undefined = node; n; n = graph.get(n)) parts.unshift(n.startsWith('pkg:') ? n : path.relative(SRC, n))
  return parts.join(' -> ')
}

const DB_INDEX = path.join(SRC, 'db/index.ts')
const WS_INDEX = path.join(SRC, 'ws/index.ts')

describe('db layer import graph (obj 902473)', () => {
  const graph = reachableFrom(DB_INDEX)

  it('the walker actually sees the db graph (sanity)', () => {
    expect(graph.has(path.join(SRC, 'db/schema/models.ts'))).toBe(true)
    expect(graph.has('pkg:better-sqlite3')).toBe(true)
    // ws/index.ts really does import node-pty, so a miss below is meaningful.
    expect(importsOf(WS_INDEX)).toContain('pkg:node-pty')
  })

  it('db/index.ts has no transitive runtime dependency on ws/index.ts', () => {
    expect(graph.has(WS_INDEX) ? chain(graph, WS_INDEX) : null).toBeNull()
  })

  it('db/index.ts has no transitive runtime dependency on node-pty', () => {
    expect(graph.has('pkg:node-pty') ? chain(graph, 'pkg:node-pty') : null).toBeNull()
  })

  it('db/index.ts does not reach the notifier or the Antigravity engine service', () => {
    for (const f of ['services/notifier.ts', 'services/antigravity-engine.ts']) {
      const abs = path.join(SRC, f)
      expect(graph.has(abs) ? chain(graph, abs) : null).toBeNull()
    }
  })

  it('lib/antigravity-catalog.ts stays import-free', () => {
    const src = fs.readFileSync(path.join(SRC, 'lib/antigravity-catalog.ts'), 'utf8')
    expect(src.match(/^\s*(?:import|export\s[^;]*\sfrom)\s/m)).toBeNull()
  })
})
