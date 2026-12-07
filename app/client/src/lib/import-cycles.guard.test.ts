/**
 * Client import-cycle guard (obj 902489, audit F25).
 *
 * The Memory/Context page used to form a 9-file import cycle (DocsPage,
 * KnowledgeImport, the kb-wiki graph, the memory views, lib/kbContextData)
 * because lib/kbContextData.ts lazy-imported the page to warm its code. That
 * preload now lives in components/contextPrefetch.ts, and the client has no
 * import cycle at all. This reads source with plain fs (it imports nothing it
 * checks) and fails on any cycle of 2+ files, lazy `import()` included.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

const SRC = path.resolve(__dirname, '..')

// `import x from '…'`, `import { a } from '…'`, `import '…'`, `export … from '…'`.
// `import type` / `export type` are erased at compile time and never load a module.
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm
const DYNAMIC_IMPORT = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

const isTest = (f: string) => /\.(test|spec)\.tsx?$/.test(f)

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('__')) continue
      out.push(...sourceFiles(p))
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') && !isTest(e.name)) {
      out.push(p)
    }
  }
  return out
}

function resolveLocal(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec).replace(/\.js$/, '')
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (/\.tsx?$/.test(c) && fs.existsSync(c) && fs.statSync(c).isFile()) return c
  }
  return null
}

function localImports(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8')
  const out = new Set<string>()
  for (const re of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
    for (const m of src.matchAll(re)) {
      if (!m[1].startsWith('.')) continue
      const t = resolveLocal(file, m[1])
      if (t && !isTest(t)) out.add(t)
    }
  }
  return [...out]
}

const GRAPH = new Map(sourceFiles(SRC).map(f => [f, localImports(f)]))

/** Strongly connected components with 2+ files (Tarjan). */
function cycles(): string[][] {
  let i = 0
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const out: string[][] = []
  const visit = (v: string) => {
    index.set(v, i); low.set(v, i); i++
    stack.push(v); onStack.add(v)
    for (const w of GRAPH.get(v) ?? []) {
      if (!GRAPH.has(w)) continue
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)) }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
    }
    if (low.get(v) === index.get(v)) {
      const c: string[] = []
      let w: string
      do { w = stack.pop()!; onStack.delete(w); c.push(w) } while (w !== v)
      if (c.length > 1) out.push(c)
    }
  }
  for (const v of GRAPH.keys()) if (!index.has(v)) visit(v)
  return out
}

describe('client import graph (obj 902489)', () => {
  it('the walker actually sees the graph (sanity)', () => {
    const rel = (f: string) => path.join(SRC, f)
    expect(GRAPH.get(rel('components/DocsPage.tsx'))).toContain(rel('lib/kbContextData.ts'))
    // A lazy import is seen too.
    expect(GRAPH.get(rel('components/contextPrefetch.ts'))).toContain(rel('components/DocsPage.tsx'))
  })

  it('has no import cycle (lazy imports included)', () => {
    expect(cycles().map(c => c.map(f => path.relative(SRC, f)).sort())).toEqual([])
  })

  it('lib/kbContextData.ts does not import the page it feeds', () => {
    const lib = GRAPH.get(path.join(SRC, 'lib/kbContextData.ts'))!
    expect(lib).not.toContain(path.join(SRC, 'components/DocsPage.tsx'))
  })
})
