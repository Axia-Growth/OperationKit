/**
 * Import-direction guard (obj 902489, audit F25).
 *
 * Routes depend on services; services never depend on routes. Three route
 * files (objectives-status, grant-merge-route, internal-ai-review) used to be
 * imported by core services, which locked them and the services around them
 * into ONE import cycle (61 files at audit time). The domain code they exported
 * now lives in services/ (objectives-status-service, grant-merge-approved,
 * ai-review-service, activity-log, objectives-helpers, okit-cli, branding-assets).
 *
 * This reads source with plain fs (it imports nothing it checks) and fails if
 * any non-test file outside routes/ imports a route module: static `import`,
 * `export … from`, or a lazy `import()`. The one exception is the composition
 * root, src/index.ts, which mounts the routers. Tests may still import routers
 * (integration tests mount them).
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROUTES = path.join(SRC, 'routes') + path.sep
const COMPOSITION_ROOT = path.join(SRC, 'index.ts')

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
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
      out.push(p)
    }
  }
  return out
}

function resolveLocal(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec).replace(/\.js$/, '')
  for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(c)) return c
  }
  return null
}

/** Local runtime imports of one file (static and lazy), as absolute paths. */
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

const rel = (f: string) => path.relative(SRC, f)
const ALL = sourceFiles(SRC).filter(f => !isTest(f))
const GRAPH = new Map(ALL.map(f => [f, localImports(f)]))

/** Strongly connected components with 2+ files (Tarjan), lazy imports included. */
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

describe('server import direction: services never import routes (obj 902489)', () => {
  it('the walker actually sees the graph (sanity)', () => {
    // The composition root mounts routers, and routes import services; a miss
    // in either means the walker is broken and the real check below is vacuous.
    expect(GRAPH.get(COMPOSITION_ROOT)!.some(t => t.startsWith(ROUTES))).toBe(true)
    expect(GRAPH.get(path.join(ROUTES, 'objectives-status.ts'))).toContain(path.join(SRC, 'services/objectives-status-service.ts'))
    // A lazy import is seen too (ai-review-service lazy-loads the session manager).
    expect(GRAPH.get(path.join(SRC, 'services/ai-review-service.ts'))).toContain(path.join(SRC, 'services/session-manager.ts'))
  })

  it('no non-test file outside routes/ (except src/index.ts) imports a route module', () => {
    const offenders: string[] = []
    for (const [file, targets] of GRAPH) {
      if (file.startsWith(ROUTES) || file === COMPOSITION_ROOT) continue
      for (const t of targets) if (t.startsWith(ROUTES)) offenders.push(`${rel(file)} -> ${rel(t)}`)
    }
    expect(offenders).toEqual([])
  })

  it('no import cycle mixes route files with non-route files', () => {
    // Route-only cycles (e.g. agent-mcp <-> agent-mcp-decisions) are a separate
    // audit item; what this card removed is routes and services sharing a cycle.
    const mixed = cycles()
      .filter(c => c.some(f => f.startsWith(ROUTES)) && c.some(f => !f.startsWith(ROUTES)))
      .map(c => c.map(rel).sort())
    expect(mixed).toEqual([])
  })

  it('the session manager and the state poller are not in one import cycle', () => {
    // files-touched.ts used to lazy-import state-poller.ts for ghExecEnv, which
    // alone tied session-manager and the whole poller into a 57-file cycle.
    const sm = path.join(SRC, 'services/session-manager.ts')
    const sp = path.join(SRC, 'services/state-poller.ts')
    const shared = cycles().find(c => c.includes(sm) && c.includes(sp))
    expect(shared?.map(rel) ?? null).toBeNull()
  })
})
