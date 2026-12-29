/* Which Memory view to open (obj 904937).

   Memory (/knowledge) opens on the notes list. The graph and "Tags & access"
   are one click away, and the view a person picked last is remembered in this
   browser. A link can name the view (`/knowledge?view=graph`), and a link
   always wins over the remembered view.

   No imports: lib/kbContextData.ts reads this to decide whether to warm the graph. */

export const MEMORY_VIEWS = ['notes', 'graph', 'access'] as const
export type MemoryView = (typeof MEMORY_VIEWS)[number]

/** Opens when there is no link and nothing remembered. */
export const DEFAULT_MEMORY_VIEW: MemoryView = 'notes'
export const MEMORY_VIEW_KEY = 'cc-memory-view'
export const MEMORY_VIEW_PARAM = 'view'

function asMemoryView(v: string | null | undefined): MemoryView | null {
  if (v === 'list') return 'notes'
  return MEMORY_VIEWS.find(k => k === v) ?? null
}

/** The view a link asks for (`?view=graph`, `?view=notes`, `?view=access`; `list` reads as notes), or null. */
export function memoryViewFromSearch(search: string): MemoryView | null {
  return asMemoryView(new URLSearchParams(search).get(MEMORY_VIEW_PARAM))
}

/** The view picked last in this browser, or null. */
export function lastMemoryView(): MemoryView | null {
  try {
    return typeof window === 'undefined' ? null : asMemoryView(window.localStorage.getItem(MEMORY_VIEW_KEY))
  } catch {
    return null
  }
}

export function rememberMemoryView(view: MemoryView): void {
  try { window.localStorage.setItem(MEMORY_VIEW_KEY, view) } catch { /* private mode: not remembered, still switches */ }
}

/** A link wins, then the remembered view, then the notes list. */
export function initialMemoryView(search: string): MemoryView {
  return memoryViewFromSearch(search) ?? lastMemoryView() ?? DEFAULT_MEMORY_VIEW
}

/** Will a bare visit to Memory open the graph? (Only then is the graph worth fetching ahead.) */
export function memoryOpensOnGraph(search = ''): boolean {
  return initialMemoryView(search) === 'graph'
}

/** Put the picked view in the address bar so the page can be linked and reloaded as it is. */
export function writeMemoryViewToUrl(view: MemoryView): void {
  if (typeof window === 'undefined') return
  const q = new URLSearchParams(window.location.search)
  q.set(MEMORY_VIEW_PARAM, view)
  window.history.replaceState(window.history.state, '', `${window.location.pathname}?${q.toString()}${window.location.hash}`)
}
