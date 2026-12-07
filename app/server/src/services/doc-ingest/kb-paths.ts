import fs from 'fs'
import path from 'path'
import { getWorkspace, getWorkspaceSlugs } from '../workspaces.js'
import { DATA_KB_DIR, defaultWorkspaceKbDir, knowledgeBaseRoot } from '../../lib/knowledge-base-root.js'

export { DATA_KB_DIR, knowledgeBaseRoot }

/**
 * Where a workspace's knowledge base lives on disk (obj 719936). It is a folder
 * INSIDE the one knowledge base (obj 720348, `knowledgeBaseRoot()`). First match wins:
 *   1. the workspace row's `vault_path`, WHEN it exists on this server;
 *   2. `<vault>/workspaces/<slug>` when a vault exists (or SECOND_BRAIN_DIR /
 *      SECOND_BRAIN_ROOT is set) — the subtree the vault index, search boost
 *      and decision capture already use;
 *   3. `/app/data/knowledge-base/<slug>` — a fresh client install has no vault
 *      mounted, and anything outside /app/data would vanish on a rebuild.
 * Only the slug comes from the request, and it is validated here.
 *
 * obj 902160: a `vault_path` copied in from another host (or a stale row) can
 * name a folder that does not exist on THIS server. Silently keeping it meant a
 * card session's knowledge folder resolved to nothing — every caller that only
 * adds the KB root when `fs.existsSync()` is true (docs routes, search, the
 * jailed prompt's `GET /api/docs/tree`) just dropped the workspace's knowledge
 * base entirely. Falling through to the default folder (if IT exists) restores
 * read/write without ever widening into another workspace's folder — the
 * default is always this same slug's own subtree.
 */
export function workspaceKbRoot(workspace: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(workspace)) throw new Error(`invalid workspace slug: ${workspace}`)
  let vault: string | null | undefined
  try { vault = getWorkspace(workspace)?.vault_path } catch { vault = null }
  if (vault) {
    const resolved = path.resolve(vault)
    if (fs.existsSync(resolved)) return resolved
    const fallback = kbDirInsideRoot(defaultWorkspaceKbDir(workspace, env), env)
    if (fallback && fs.existsSync(fallback)) return fallback
    return resolved
  }
  return defaultWorkspaceKbDir(workspace, env)
}

/**
 * `dir` resolved, or null when it is not strictly inside the knowledge base root.
 * The fallback folder is built from a request's workspace slug; the slug is
 * validated above, and this keeps the fallback from ever resolving outside the
 * knowledge base even if that check or the folder layout changes
 * (CodeQL js/path-injection, obj 902541).
 */
export function kbDirInsideRoot(dir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const root = path.resolve(knowledgeBaseRoot(env))
  const resolved = path.resolve(dir)
  return resolved.startsWith(root + path.sep) ? resolved : null
}

/** Every workspace's knowledge folder, for callers that need the whole set. */
export function allWorkspaceKbRoots(env: NodeJS.ProcessEnv = process.env): { workspace: string; dir: string }[] {
  const out: { workspace: string; dir: string }[] = []
  for (const slug of getWorkspaceSlugs()) {
    try { out.push({ workspace: slug, dir: workspaceKbRoot(slug, env) }) } catch { /* bad slug */ }
  }
  return out
}
