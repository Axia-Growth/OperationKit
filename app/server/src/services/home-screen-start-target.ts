/**
 * Where `/api/pwa/start?next=…` sends the Home Screen app (obj 902562).
 *
 * The redirect is never the `next` text. `next` is only a KEY: its path is looked
 * up in the app's own page table (`shared/app-map.generated.json`, the generated
 * map of every client route; a CI test keeps it current) and the location is
 * rebuilt from that table:
 *   - a fixed page (`/jobs`, `/settings/models`) → the table's own string;
 *   - an old URL the client redirects (`/docs`, `/loops`) → the table's target;
 *   - a page with a parameter (`/o/:id`, `/chat/:slug`) → the table's literal
 *     segments plus a canonical copy of the id / slug, rebuilt character by
 *     character from a fixed alphabet (an id is digits only, a slug is letters,
 *     digits, `_ . -`, starting with a letter or digit);
 *   - anything else (`//evil.com`, `/\evil.com`, `https://…`, CR/LF, `%2F` tricks,
 *     `/api/…`, unknown pages) → `/`.
 * The query string is re-encoded by URLSearchParams after a literal `?`, and a
 * `#fragment` is kept only when it is a plain anchor name; neither can change
 * the origin or the path.
 */
import type { AppMap } from '../../../shared/app-map.js'
import { loadAppMap } from './agent-chat/app-routes-tool.js'

export const DEFAULT_START_PATH = '/'

/** One row of the table. `segments` are literals or `:param`; `to` is set for a redirect. */
interface StartRoute { segments: string[]; to: string | null }

const PARSE_BASE = 'http://start.invalid'
const MAX_NEXT = 500
const DIGITS = '0123456789'
const SLUG_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-'
const ANCHOR_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'

let table: StartRoute[] | null = null

function splitPattern(p: string): string[] | null {
  if (!p.startsWith('/') || p.includes('*')) return null
  return p.split('/').filter(Boolean)
}

/** The table from a map: its pages, then the client's own redirects. */
export function buildStartRouteTable(map: AppMap): StartRoute[] {
  const rows: StartRoute[] = []
  for (const page of map.pages) {
    const segments = splitPattern(page.path)
    if (segments) rows.push({ segments, to: null })
  }
  for (const r of map.redirects) {
    const segments = splitPattern(r.from)
    // A redirect target is the client's own constant; one with a parameter is not followed here.
    if (segments && !r.to.includes(':') && r.to.startsWith('/') && !r.to.startsWith('//')) rows.push({ segments, to: r.to })
  }
  return rows
}

/** The shipped table, built once from the generated app map. */
export function startRouteTable(): StartRoute[] {
  table ??= buildStartRouteTable(loadAppMap())
  return table
}

/**
 * A canonical copy of `s` made only of characters of `alphabet` (each one is read
 * out of the constant alphabet, not copied from `s`), or null when `s` has a
 * character outside it or is empty / too long.
 */
function rebuildFrom(alphabet: string, s: string, max: number): string | null {
  if (s.length === 0 || s.length > max) return null
  let out = ''
  for (const ch of s) {
    const i = alphabet.indexOf(ch)
    if (i < 0) return null
    out += alphabet.charAt(i)
  }
  return out
}

/** A route parameter: `:id` is a positive integer, anything else a slug. */
function canonicalParam(name: string, value: string): string | null {
  if (name === 'id') {
    const id = rebuildFrom(DIGITS, value, 10)
    return id && id[0] !== '0' ? id : null
  }
  const slug = rebuildFrom(SLUG_ALPHABET, value, 128)
  return slug && SLUG_ALPHABET.indexOf(slug[0]) < 62 ? slug : null
}

/** The page path for `segments`, built from the table row, or null when no row matches. */
function matchPath(segments: string[], rows: StartRoute[]): { path: string; redirect: boolean } | null {
  for (const row of rows) {
    if (row.segments.length !== segments.length) continue
    const parts: string[] = []
    let ok = true
    for (let i = 0; i < row.segments.length && ok; i++) {
      const lit = row.segments[i]
      if (lit.startsWith(':')) {
        const v = canonicalParam(lit.slice(1), segments[i])
        if (v === null) ok = false
        else parts.push(v)
      } else if (lit === segments[i]) {
        parts.push(lit)
      } else {
        ok = false
      }
    }
    if (!ok) continue
    if (row.to !== null) return { path: row.to, redirect: true }
    return { path: '/' + parts.join('/'), redirect: false }
  }
  return null
}

/**
 * The same-origin page `/api/pwa/start` lands on for `next` (see the file header).
 * Unknown, malformed or hostile values give DEFAULT_START_PATH.
 */
export function resolveStartTarget(next: unknown, rows: StartRoute[] = startRouteTable()): string {
  if (typeof next !== 'string' || next.length === 0 || next.length > MAX_NEXT) return DEFAULT_START_PATH
  // eslint-disable-next-line no-control-regex
  if (next[0] !== '/' || next[1] === '/' || next.includes('\\') || /[\u0000-\u001f\u007f]/.test(next)) return DEFAULT_START_PATH
  let u: URL
  try { u = new URL(next, PARSE_BASE) } catch { return DEFAULT_START_PATH }
  if (u.origin !== PARSE_BASE) return DEFAULT_START_PATH
  if (u.pathname === '/') return withExtras(DEFAULT_START_PATH, u)
  const segments = u.pathname.split('/').slice(1)
  if (segments.length > 1 && segments[segments.length - 1] === '') segments.pop()
  if (segments.some(s => s === '')) return DEFAULT_START_PATH
  const hit = matchPath(segments, rows)
  if (!hit) return DEFAULT_START_PATH
  // A redirect target already carries its own query / anchor (e.g. `/agents?tab=templates`).
  return hit.redirect ? hit.path : withExtras(hit.path, u)
}

function withExtras(path: string, u: URL): string {
  let out = path
  const query = new URLSearchParams(u.search).toString()
  if (query) out = out + '?' + query
  const anchor = u.hash.length > 1 ? rebuildFrom(ANCHOR_ALPHABET, u.hash.slice(1), 100) : null
  if (anchor) out = out + '#' + anchor
  return out
}
