import path from 'node:path'
import { isEnvFileName } from './file-access.js'

/**
 * One shared rule for whether a knowledge-base markdown file may ever be
 * indexed, by ANY retrieval path (keyword FTS5 index, the grep fallback, the
 * semantic embedder). Previously `kb-semantic/indexer.ts`'s `isEmbeddable`
 * was the only path that refused hidden folders (`.kb-wiki/trash/`, `.trash/`,
 * ad hoc `.obsidian` etc.) and credential-named files (`credentials.md`,
 * `secrets.md`, …) — the keyword index and its grep fallback had no such
 * rule, so a trashed page or a credential-named note could come back from a
 * keyword search or be injected into a worker's starting prompt even though
 * semantic search and the link graph already refused it.
 *
 * This is a PURE path check: callers still apply their own workspace scoping
 * on top.
 */

/** Folder names refused at any depth, in addition to any hidden (dot) folder. */
export const KB_EXCLUDE_DIRS = new Set(['.obsidian', '_import', '_system', 'node_modules', '.git', '.trash', '.cc-state'])

/**
 * A markdown FILE whose whole name says it is a credential store
 * (`credentials.md`, `secrets.md`, `api-keys.md`, `prod.env.md`, `passwords.md`).
 * A note merely ABOUT secrets ("secrets-store-design.md") is unaffected.
 */
const CREDENTIAL_FILE = /^(\.?env|.*\.env|credentials?|secrets?|passwords?|api[-_ ]?keys?|tokens?|private[-_ ]?keys?)(\.[\w-]+|[-_ ](prod|production|dev|staging|local|backup|old|copy|\d+))?$/i

/** Path segments that hold credentials, refused at any depth whatever the folder name. */
const KB_DENY_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.secrets', '.claude-auth', 'secrets', 'credentials'])

/**
 * May this knowledge-base markdown file ever be indexed (keyword, fallback
 * grep, or semantic)? Refuses:
 *  - anything outside `root`, or not a `.md` file;
 *  - any hidden folder or file (a path segment starting with "."), which
 *    covers `.kb-wiki/trash/`, `.trash/`, `.obsidian`, `.git`, `.env*` …;
 *  - the auto-generated `index.md` menus;
 *  - a file whose stem is a credential noun (`credentials.md`, `secrets.md`, …);
 *  - a path under a folder that holds credentials (`secrets/`, `.ssh/`, …).
 */
export function isIndexableKbFile(root: string, file: string): boolean {
  const abs = path.resolve(file)
  const rel = path.relative(path.resolve(root), abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  if (!abs.toLowerCase().endsWith('.md')) return false
  const parts = rel.split(path.sep)
  if (parts.some(p => KB_EXCLUDE_DIRS.has(p) || p.startsWith('.'))) return false
  const base = parts[parts.length - 1]
  if (base === 'index.md' || isEnvFileName(base)) return false
  if (CREDENTIAL_FILE.test(base.replace(/\.md$/i, ''))) return false
  if (parts.some(p => KB_DENY_SEGMENTS.has(p.toLowerCase()))) return false
  return true
}
