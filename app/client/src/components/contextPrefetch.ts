/* Warm the Context (Memory) page before it is opened (obj 900867).

   Lives in components/, not lib/: it lazy-imports the page itself, and the
   page imports lib/kbContextData.ts. Keeping that import here means no lib
   module depends on the page it feeds (obj 902489, audit F25). */
import { prefetchContextData } from '../lib/kbContextData'

let pageChunk: Promise<unknown> | null = null

/** Start loading the Context page's code (idempotent). */
export function preloadContextPage(): Promise<unknown> {
  if (!pageChunk) pageChunk = import('./DocsPage').catch(() => { pageChunk = null })
  return pageChunk
}

/**
 * Hover / focus / touch on the Context link: fetch the page's code, its tree,
 * the import flag and the last-shown workspace's graph in parallel.
 */
export function prefetchContext(): void {
  void preloadContextPage()
  prefetchContextData()
}
