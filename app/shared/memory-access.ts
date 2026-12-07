/**
 * Who can see which note in a workspace's knowledge folder (obj 902314, Calm redesign 6/9).
 *
 * One rule, used by the server (GET /api/kb-wiki/graph/access builds the
 * folder table with it) and by the Memory page (the graph's "Viewing as"
 * filter and dashed restricted notes). Access follows FOLDERS: a role reaches
 * a note when one of its grants is a prefix of the note's path. There are no
 * per-note tag rules on the server.
 */

export type AccessMode = 'edit' | 'read'
/** A note's access for one role. */
export type NoteAccess = AccessMode | 'none'
/** A folder's access for one role: `some` = the role reaches part of it. */
export type FolderAccess = NoteAccess | 'some'

export interface AccessGrant {
  /** '' = the whole knowledge folder; else a folder path ending in '/'. */
  prefix: string
  mode: AccessMode
}

export type RoleKind = 'owner' | 'member' | 'worker' | 'bot'

export interface MemoryRole {
  key: string
  kind: RoleKind
  label: string
  /** One plain line: who this is and why they see what they see. */
  who: string
  /** People in the role (owner / member); absent for card workers and bots. */
  people?: number
  grants: AccessGrant[]
}

export interface MemoryFolderRow {
  /** Top-level folder ('' = notes at the top of the knowledge folder). */
  folder: string
  notes: number
  /** Per role key: its access to this folder and how many of its notes it can open. */
  access: Record<string, { mode: FolderAccess; open: number }>
}

export interface MemoryAccessResponse {
  root?: string
  roles: MemoryRole[]
  folders: MemoryFolderRow[]
  /** Notes in the index, every folder. */
  total: number
}

/** The access one role has to one note path (longest matching grant wins). */
export function noteAccess(rel: string, grants: readonly AccessGrant[]): NoteAccess {
  let best: AccessGrant | null = null
  for (const g of grants) {
    if (rel.startsWith(g.prefix) && (!best || g.prefix.length > best.prefix.length)) best = g
  }
  return best ? best.mode : 'none'
}

/** The top-level folder of a note path ('' for a note at the top). */
export function topFolder(rel: string): string {
  const i = rel.indexOf('/')
  return i < 0 ? '' : rel.slice(0, i)
}

/**
 * A note is restricted when a role that can open SOME notes here cannot open
 * this one. Roles with no grant at all (a bot with no notes folder in this
 * workspace) do not count: they cannot open any note, so they would mark all.
 */
export function isRestricted(rel: string, roles: readonly MemoryRole[]): boolean {
  return roles.some(r => r.grants.length > 0 && noteAccess(rel, r.grants) === 'none')
}

/** The folder table: one row per top-level folder, each role's access to it. Rows sorted by name. */
export function folderRows(rels: readonly string[], roles: readonly MemoryRole[]): MemoryFolderRow[] {
  const by = new Map<string, string[]>()
  for (const rel of rels) {
    const f = topFolder(rel)
    let list = by.get(f)
    if (!list) by.set(f, (list = []))
    list.push(rel)
  }
  return [...by.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([folder, list]) => {
      const access: MemoryFolderRow['access'] = {}
      for (const r of roles) {
        let edit = 0
        let read = 0
        for (const rel of list) {
          const a = noteAccess(rel, r.grants)
          if (a === 'edit') edit++
          else if (a === 'read') read++
        }
        const open = edit + read
        const mode: FolderAccess = open === 0 ? 'none' : open < list.length ? 'some' : edit === list.length ? 'edit' : 'read'
        access[r.key] = { mode, open }
      }
      return { folder, notes: list.length, access }
    })
}

/** What one role sees: notes it can open, of how many, and how many folders are wholly hidden from it. */
export function previewFor(roleKey: string, rows: readonly MemoryFolderRow[]): { sees: number; total: number; hiddenFolders: number } {
  let sees = 0
  let total = 0
  let hiddenFolders = 0
  for (const row of rows) {
    const a = row.access[roleKey]
    total += row.notes
    sees += a?.open ?? 0
    if (!a || a.mode === 'none') hiddenFolders++
  }
  return { sees, total, hiddenFolders }
}

/** Plain words for a cell of the access table. */
export const ACCESS_LABEL: Record<FolderAccess, string> = {
  edit: 'Can edit',
  read: 'Can read',
  some: 'Some notes',
  none: 'No access',
}
