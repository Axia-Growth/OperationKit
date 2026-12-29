/**
 * Near-name aliases for secret requests (obj 902882).
 *
 * A worker or bot often asks for a credential under a slightly different name
 * than the one it is saved under: `GHL_PIT` while the card holds
 * `GHL_PIT_TOKEN`, or `GROK_SESSION_COOKIE` while the grok.com cookie is saved
 * as `SSO`. Asking the owner to type a value that is already stored is the
 * failure this module exists to stop. It only ever SUGGESTS a held name; it
 * never says an alias satisfies the exact name (the sweep keeps requiring the
 * exact name, see `secret-request-sweep.ts`). Names only, never a value.
 */

/** Suffixes a request may add or drop compared with the saved name. Longest first. */
export const ALIAS_SUFFIXES: readonly string[] = ['_API_KEY', '_TOKEN', '_KEY']

/**
 * Names that mean the same credential although they do not share a stem. One
 * entry per requested name; the list is tried in order. Add a pair here (with
 * a test) when a new real-world mismatch shows up, never a fuzzy match.
 */
export const EXPLICIT_SECRET_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // The grok.com session cookie is literally named `sso` (and `sso-rw`).
  GROK_SESSION_COOKIE: ['SSO', 'SSO_RW'],
  GROK_COOKIE: ['SSO', 'SSO_RW'],
})

function stem(name: string): string {
  for (const s of ALIAS_SUFFIXES) {
    if (name.length > s.length + 1 && name.endsWith(s)) return name.slice(0, -s.length)
  }
  return name
}

/**
 * Other names the same credential may be saved under, most likely first:
 * the explicit pairs (both directions), then the same stem with a suffix
 * added, dropped or swapped. Never includes `name` itself.
 */
export function aliasCandidates(name: string): string[] {
  const out: string[] = []
  const add = (n: string) => { if (n && n !== name && !out.includes(n)) out.push(n) }
  for (const n of EXPLICIT_SECRET_ALIASES[name] ?? []) add(n)
  for (const [k, list] of Object.entries(EXPLICIT_SECRET_ALIASES)) {
    if (list.includes(name)) add(k)
  }
  const base = stem(name)
  add(base)
  for (const s of ALIAS_SUFFIXES) add(base + s)
  return out
}

/** The first alias of `name` that `holds` says is available, or null. Never throws. */
export function heldAliasFor(name: string, holds: (n: string) => boolean): string | null {
  for (const n of aliasCandidates(name)) {
    try {
      if (holds(n)) return n
    } catch { /* an unreadable check is "not held" */ }
  }
  return null
}
