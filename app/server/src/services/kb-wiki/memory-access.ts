/**
 * Who can see what in one workspace's knowledge base (obj 902314, Calm redesign 6/9).
 *
 * Read-only. The Memory page's "Viewing as" filter and its "Tags and access"
 * view draw from this; it never grants or changes anything. Each role carries
 * the folders it reaches inside the workspace's knowledge folder, as prefixes
 * relative to that folder (the same `rel` paths the graph uses), each with
 * `edit` or `read`. The browser matches a note's `rel` against them.
 *
 * The rules are the ones the server already enforces, restated here so the page
 * can show them, not re-decided:
 *   - Owner        = install admins: the admin roots include every workspace's
 *                    knowledge folder (routes/docs.ts adminRoots) → edit all.
 *   - Members      = people in the workspace (workspace admin and member read
 *                    and write the same knowledge folder: memberRoots) → edit all.
 *   - Card workers = board card sessions of this workspace (workspaceRoots),
 *                    only while `session_kb_access` is on → edit all, else none.
 *   - each chat bot that may work in this workspace (botMayUseWorkspace) → its
 *                    `knowledge_folders` resolved for this workspace
 *                    (resolveKnowledgeFolders), `edit` with write_doc / all tools,
 *                    `read` with only the reading tools, none without either.
 *
 * Per-note tags with role rules (the Figma "#finance hides it from contractors")
 * do not exist on the server: access follows FOLDERS. The page says so.
 */
import path from 'path'
import type Database from 'better-sqlite3'
import { builtinsEnabled, demoEnabled, loadChatAgents } from '../agent-chat/agent-defs.js'
import { allBotConfigs, applyBotConfig } from '../agent-chat/bot-config.js'
import { botMayUseWorkspace } from '../agent-chat/bot-workspaces.js'
import { resolveKnowledgeFolders } from '../agent-chat/knowledge-folders.js'
import type { ChatAgent } from '../agent-chat/agent-defs.js'
import { knowledgeBaseRoot } from '../../lib/knowledge-base-root.js'
import { sessionKbAccessEnabled } from '../../lib/session-trust.js'
import { folderRows, type AccessGrant, type AccessMode, type MemoryFolderRow, type MemoryRole } from '../../../../shared/memory-access.js'

export type { AccessGrant, AccessMode, MemoryRole, RoleKind } from '../../../../shared/memory-access.js'
export interface MemoryAccess { roles: MemoryRole[]; folders: MemoryFolderRow[]; total: number }

const READ_TOOLS = new Set(['search', 'read_file', 'list_folders', 'file_answer'])
const WRITE_TOOLS = new Set(['write_doc', 'all'])

/** The mode a bot's tools give it on its knowledge folders, or null when it cannot read notes at all. */
export function botToolMode(tools: readonly string[]): AccessMode | null {
  if (tools.some(t => WRITE_TOOLS.has(t))) return 'edit'
  if (tools.some(t => READ_TOOLS.has(t))) return 'read'
  return null
}

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/**
 * A bot's resolved knowledge folders (relative to the knowledge-base root) as
 * prefixes inside ONE workspace's knowledge folder. A folder that holds the
 * whole workspace folder → '' (everything); a folder inside it → 'sub/dir/';
 * anything elsewhere → nothing. Pure (no disk access). Deduped, broadest first.
 */
export function botPrefixes(folders: readonly string[], kbRoot: string, wsKbRoot: string): string[] {
  const root = path.resolve(kbRoot)
  const ws = path.resolve(wsKbRoot)
  const out = new Set<string>()
  for (const f of folders) {
    const clean = String(f).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const abs = path.resolve(root, clean)
    if (!inside(abs, root)) continue
    if (inside(ws, abs)) { out.add(''); continue }
    if (inside(abs, ws)) out.add(path.relative(ws, abs).split(path.sep).join('/') + '/')
  }
  const list = [...out].sort()
  // A prefix covered by a broader one adds nothing.
  return list.filter((p, i) => !list.slice(0, i).some(q => p.startsWith(q)))
}

/**
 * The installed chat bots with the admin's bot-page overrides applied: the same
 * list `listAgents` in agent-chat/engine.ts returns, built from its two parts
 * here so this route does not load the whole chat engine (and its terminal deps).
 */
function installedBots(db: Database.Database): ChatAgent[] {
  const demoSetting = (db.prepare("SELECT value FROM settings WHERE key = 'agent_chat_demo'").get() as { value: string } | undefined)?.value ?? null
  const loaded = loadChatAgents({ includeDemo: demoEnabled(process.env, demoSetting), includeBuiltins: builtinsEnabled(process.env) })
  let configs: ReturnType<typeof allBotConfigs> = new Map()
  try { configs = allBotConfigs() } catch { /* no table yet → every bot is its file */ }
  return loaded.agents.map(a => applyBotConfig(a, configs.get(a.slug)))
}

function count(db: Database.Database, sql: string, ...args: unknown[]): number {
  try {
    return (db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0
  } catch {
    return 0
  }
}

/** Who can see what in `workspace`'s knowledge folder (`wsKbRoot`). */
export function memoryAccess(
  db: Database.Database,
  workspace: string,
  wsKbRoot: string,
  deps: { agents?: () => ChatAgent[]; kbRoot?: string } = {},
): MemoryAccess {
  const owners = count(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")
  const members = count(
    db,
    "SELECT COUNT(*) AS n FROM user_workspaces uw JOIN users u ON u.id = uw.user_id WHERE uw.workspace = ? AND u.role <> 'admin'",
    workspace,
  )
  const all: AccessGrant[] = [{ prefix: '', mode: 'edit' }]
  const workersOn = sessionKbAccessEnabled(db)
  const roles: MemoryRole[] = [
    { key: 'owner', kind: 'owner', label: 'Owner', who: 'Install admins. They can open and edit every note in every workspace.', people: owners, grants: all },
    { key: 'member', kind: 'member', label: 'Members', who: 'People in this workspace. They can open and edit its notes.', people: members, grants: all },
    {
      key: 'worker',
      kind: 'worker',
      label: 'Card workers',
      who: workersOn
        ? 'Board cards running in this workspace. They read and write its notes.'
        : 'Board cards running in this workspace. Knowledge access for cards is switched off.',
      grants: workersOn ? all : [],
    },
  ]

  const kbRoot = deps.kbRoot ?? knowledgeBaseRoot()
  let agents: ChatAgent[] = []
  try {
    agents = deps.agents ? deps.agents() : installedBots(db)
  } catch {
    agents = []
  }
  const bots = agents
    .filter(a => botMayUseWorkspace(a.slug, workspace))
    .sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug))
  for (const a of bots) {
    const mode = botToolMode(a.tools)
    const prefixes = mode ? botPrefixes(resolveKnowledgeFolders(a, kbRoot, [workspace]), kbRoot, wsKbRoot) : []
    const where = prefixes.length === 0
      ? 'It has no notes folder in this workspace.'
      : prefixes.includes('')
        ? 'It reaches every note in this workspace.'
        : `It reaches only ${prefixes.map(p => p.replace(/\/$/, '')).join(', ')}.`
    roles.push({
      key: `bot:${a.slug}`,
      kind: 'bot',
      label: a.name || a.slug,
      who: `Chat bot. ${where}${mode === 'read' && prefixes.length ? ' It can read but not write.' : ''}`,
      grants: prefixes.map(prefix => ({ prefix, mode: mode! })),
    })
  }
  // The folder table over every note in the index (rel only — no titles, no text).
  let rels: string[] = []
  try {
    rels = (db.prepare('SELECT rel FROM kb_nodes WHERE workspace = ?').all(workspace) as Array<{ rel: string }>).map(r => r.rel)
  } catch { /* the index tables are created on the first graph sync */ }
  return { roles, folders: folderRows(rels, roles), total: rels.length }
}

// ── Notes list (the Memory page's second view) ──────────────────────────────

export interface MemoryNote { rel: string; title: string; kind: string; summary: string; updated: string | null }
export interface MemoryNotesPage { notes: MemoryNote[]; total: number; offset: number; limit: number }
export const MAX_NOTES_PAGE = 200

/**
 * One page of the workspace's notes from the link-graph index (kb_nodes),
 * newest first, optionally narrowed to titles / paths containing `q`. Bounded:
 * at most MAX_NOTES_PAGE rows per call, so the page never loads everything.
 */
export function memoryNotesPage(
  db: Database.Database,
  workspace: string,
  opts: { q?: string; offset?: number; limit?: number } = {},
): MemoryNotesPage {
  const limit = Math.max(1, Math.min(MAX_NOTES_PAGE, Math.floor(opts.limit ?? 50)))
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const q = (opts.q ?? '').trim().slice(0, 200)
  const where = ['workspace = ?']
  const args: unknown[] = [workspace]
  if (q) {
    // LIKE with escaped wildcards: the words typed are matched literally.
    const pat = `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%`
    where.push("(title LIKE ? ESCAPE '\\' OR rel LIKE ? ESCAPE '\\')")
    args.push(pat, pat)
  }
  const w = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM kb_nodes WHERE ${w}`).get(...args) as { n: number }).n
  const notes = db
    .prepare(
      `SELECT rel, title, kind, summary, updated FROM kb_nodes WHERE ${w}
       ORDER BY (updated IS NULL OR updated = ''), updated DESC, title COLLATE NOCASE, rel
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset) as MemoryNote[]
  return { notes: notes.map(n => ({ ...n, updated: n.updated || null })), total, offset, limit }
}
