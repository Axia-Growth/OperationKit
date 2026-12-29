/**
 * Optional server extensions (obj 904847).
 *
 * An install may carry extra, install-specific modules in `src/extensions/<name>/`
 * (each folder holds an `index.ts` or `index.js` that default-exports a
 * {@link ServerExtension}). Nothing in the shipped app needs one: when the folder
 * is missing or empty, {@link loadServerExtensions} loads nothing and the app runs
 * exactly as before.
 *
 * An extension may only:
 *   - add GET routes to the router it is handed (mounted before the app-shell
 *     fallback, so it can serve its own same-origin assets), and
 *   - add tags to the `<head>` of the app shell (index.html) through
 *     {@link ServerExtensionContext.addIndexHead}.
 * The CSP is unchanged (script-src 'self'), so any script an extension adds must
 * be served from this origin by that extension.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Router } from 'express'

export interface ServerExtensionContext {
  router: Router
  /** Register a provider of extra `<head>` markup for the app shell. Called on
   *  every app-shell render; return '' to add nothing. */
  addIndexHead(provider: () => string): void
}

export interface ServerExtension {
  name: string
  setup(ctx: ServerExtensionContext): void | Promise<void>
}

export const DEFAULT_EXTENSIONS_DIR = path.join(import.meta.dirname, '..', 'extensions')

const headProviders: Array<() => string> = []

/** Extra `<head>` markup from every loaded extension ('' when there is none). */
export function indexHeadExtras(): string {
  const parts: string[] = []
  for (const provider of headProviders) {
    try {
      const out = provider()
      if (typeof out === 'string' && out.trim()) parts.push(out.trim())
    } catch (err) {
      console.warn(`[extensions] head provider failed: ${(err as Error).message}`)
    }
  }
  return parts.join('\n    ')
}

function isExtension(v: unknown): v is ServerExtension {
  const e = v as ServerExtension | null
  return !!e && typeof e.name === 'string' && typeof e.setup === 'function'
}

/**
 * Load every extension folder under `dir`. A missing folder, a folder with no
 * index file, or an extension whose setup throws is skipped with a log line;
 * it never stops the server. Returns the names that loaded.
 */
export async function loadServerExtensions(router: Router, dir: string = DEFAULT_EXTENSIONS_DIR): Promise<string[]> {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const loaded: string[] = []
  const ctx: ServerExtensionContext = {
    router,
    addIndexHead: provider => { headProviders.push(provider) },
  }
  for (const entry of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const index = ['index.ts', 'index.js']
      .map(f => path.join(dir, entry.name, f))
      .find(f => fs.existsSync(f))
    if (!index) continue
    try {
      const mod = await import(pathToFileURL(index).href)
      if (!isExtension(mod.default)) {
        console.warn(`[extensions] ${entry.name} does not default-export an extension — skipped`)
        continue
      }
      await mod.default.setup(ctx)
      loaded.push(mod.default.name)
    } catch (err) {
      console.warn(`[extensions] ${entry.name} failed to load: ${(err as Error).message}`)
    }
  }
  return loaded
}

/** Test seam: forget every registered head provider. */
export function __resetServerExtensions(): void {
  headProviders.length = 0
}
