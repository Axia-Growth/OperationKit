/**
 * Server-generated workspace vault pages (`index.md` and `active.md`), F28 / obj 902491.
 *
 * Replaces the missing host-side `rebuild-indexes.sh` and hardcoded
 * `update-active-state.sh` cron scripts that left workspace `index.md` and
 * `active.md` frozen since 2026-11-02.
 *
 * Design:
 * - Uses `activeFile()` and `indexFile()` from `lib/vault-layout.ts` as the
 *   canonical relative paths under `knowledgeBaseRoot()`.
 * - Reads `kb_capture_layout` (`decisions` or `log-by-month`) and reflects the
 *   active capture target plus the `audits/` target in generated frontmatter
 *   and headings; under `log-by-month` groups monthly folders (`log/YYYY-MM/`)
 *   newest-first so recent decisions stay browsable.
 * - Filters every scanned markdown file through `isIndexableKbFile()` so hidden
 *   folders (`.kb-wiki/trash/`, `.trash/`, `.obsidian`) and credential-named
 *   files never appear in `index.md`.
 * - Writes atomically (temp file + rename) and calls `noteKbChanged()` so the
 *   semantic index and link graph stay current.
 * - Runs on a periodic host-only timer (default 15 min, kill switch
 *   `settings.kb_index_pages_enabled = '0'`). Never creates empty workspace
 *   folders for workspaces that have no directory on disk.
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { readSettingTrimmed } from '../lib/settings.js'
import {
  activeFile,
  auditsDir,
  captureLayout,
  captureSubdir,
  indexFile,
  workspaceDir,
  type CaptureLayout,
} from '../lib/vault-layout.js'
import { workspaceKbRoot } from './doc-ingest/kb-paths.js'
import { isIndexableKbFile } from './kb-indexable.js'
import { noteKbChanged } from './kb-semantic/service.js'
import { listWorkspaces } from './workspaces.js'

export const VAULT_INDEX_ENABLED_SETTING = 'kb_index_pages_enabled'
export const DEFAULT_VAULT_INDEX_REFRESH_MS = 15 * 60 * 1000
const INITIAL_BOOT_DELAY_MS = 90_000
const MAX_SECTION_ITEMS = 25
const HEAD_BYTES = 2048

export interface WorkspaceIndexResult {
  workspace: string
  indexPath: string
  activePath: string
  layout: CaptureLayout
  indexedFiles: number
  activeObjectives: number
  written: { index: boolean; active: boolean }
  skipped?: string
}

export interface RefreshOptions {
  db?: Database.Database
  kbRoot?: string
  now?: Date
  layout?: CaptureLayout
  /** Write even if the rendered body (aside from `updated_at`) has not changed. */
  force?: boolean
  /** Override display name for the workspace heading. */
  workspaceName?: string
  /** Optional override for the workspace's folder on disk. */
  workspaceRootDir?: string
}

interface IndexedEntry {
  rel: string
  title: string
  type: string | null
}

interface ObjectiveSummary {
  id: number
  title: string
  status: string
  agent_context: string
  updated_at: string
  workspace: string | null
}

/** Extract frontmatter `title`/`type` or the first `# Heading`, falling back to filename. */
export function extractPageMeta(absPath: string, rel: string): { title: string; type: string | null } {
  let head = ''
  try {
    const fd = fs.openSync(absPath, 'r')
    try {
      const buf = Buffer.alloc(HEAD_BYTES)
      const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
      head = buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return { title: humanizeFilename(rel), type: null }
  }

  let title: string | null = null
  let type: string | null = null
  let body = head

  const fmMatch = head.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)
  if (fmMatch) {
    const fm = fmMatch[1]
    const tMatch = fm.match(/^title[ \t]*:[ \t]*(.+)$/m)
    if (tMatch) title = unquoteYaml(tMatch[1])
    const typeMatch = fm.match(/^type[ \t]*:[ \t]*(.+)$/m)
    if (typeMatch) type = unquoteYaml(typeMatch[1]) || null
    body = head.slice(fmMatch[0].length)
  }

  if (!title) {
    for (const line of body.split(/\r?\n/)) {
      const h = line.match(/^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/)
      if (h) {
        title = h[1].trim()
        break
      }
    }
  }

  return { title: title || humanizeFilename(rel), type }
}

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function humanizeFilename(rel: string): string {
  const base = path.posix.basename(rel).replace(/\.md$/i, '')
  const clean = base.replace(/^\d{4}-\d{2}-\d{2}[-_ ]?/, '').replace(/[-_]+/g, ' ').trim()
  const label = clean || base
  return label.charAt(0).toUpperCase() + label.slice(1)
}

function escapeLinkText(text: string): string {
  return text.replace(/[[\]]/g, ch => `\\${ch}`)
}

function formatWorkspaceTitle(slug: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ') || slug
}

/** Resolve target folder + canonical `index.md` / `active.md` paths for one workspace. */
export function resolveWorkspacePagePaths(
  workspace: string,
  kbRoot: string = knowledgeBaseRoot(),
  workspaceRootDir?: string,
): { dir: string; indexPath: string; activePath: string } {
  const relIndex = indexFile(workspace)
  const relActive = activeFile(workspace)
  if (workspaceRootDir) {
    const dir = path.resolve(workspaceRootDir)
    return {
      dir,
      indexPath: path.join(dir, path.posix.basename(relIndex)),
      activePath: path.join(dir, path.posix.basename(relActive)),
    }
  }

  const standardDir = path.join(kbRoot, workspaceDir(workspace))
  if (fs.existsSync(standardDir)) {
    return {
      dir: standardDir,
      indexPath: path.join(kbRoot, relIndex),
      activePath: path.join(kbRoot, relActive),
    }
  }

  if (workspace !== 'personal') {
    try {
      const wsDir = workspaceKbRoot(workspace)
      if (fs.existsSync(wsDir)) {
        return {
          dir: wsDir,
          indexPath: path.join(wsDir, path.posix.basename(relIndex)),
          activePath: path.join(wsDir, path.posix.basename(relActive)),
        }
      }
    } catch { /* fall back to standard layout paths */ }
  }

  return {
    dir: standardDir,
    indexPath: path.join(kbRoot, relIndex),
    activePath: path.join(kbRoot, relActive),
  }
}

/** Walk indexable markdown files inside one workspace folder (no symlinks escaping root). */
function collectWorkspaceMarkdown(wsDir: string, kbRoot: string): IndexedEntry[] {
  let wsReal: string
  try {
    wsReal = fs.realpathSync(wsDir)
  } catch {
    return []
  }
  const indexBase = path.posix.basename(indexFile('personal'))
  const activeBase = path.posix.basename(activeFile('personal'))
  const entries: IndexedEntry[] = []
  const stack: string[] = ['']

  while (stack.length > 0) {
    const relDir = stack.pop()!
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(path.join(wsReal, relDir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of dirents) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name
      const childAbs = path.join(wsReal, ...childRel.split('/'))
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '_import' || ent.name === '_system') continue
        stack.push(childRel)
        continue
      }
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue
      if (!relDir && (ent.name === indexBase || ent.name === activeBase)) continue
      // Check indexability against both the workspace dir and kbRoot so custom
      // vault_path roots outside kbRoot are filtered by the exact same rules.
      const checkRoot = childAbs.startsWith(`${path.resolve(kbRoot)}${path.sep}`) ? kbRoot : wsReal
      if (!isIndexableKbFile(checkRoot, childAbs)) continue
      const meta = extractPageMeta(childAbs, childRel)
      entries.push({ rel: childRel, title: meta.title, type: meta.type })
    }
  }

  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  return entries
}

/** Group key for `index.md` sections. Under `log/YYYY-MM/...`, group by month. */
function sectionKeyFor(rel: string): string {
  const parts = rel.split('/')
  if (parts.length === 1) return ''
  if (parts[0] === 'log' && parts.length >= 3 && /^\d{4}-\d{2}$/.test(parts[1])) {
    return `log/${parts[1]}`
  }
  return parts[0]
}

/** Sort section headings: root overview first, then log months newest-first, then alphabetical. */
function compareSections(a: string, b: string, layout: CaptureLayout): number {
  if (a === b) return 0
  if (a === '') return -1
  if (b === '') return 1
  const aLog = a.startsWith('log/')
  const bLog = b.startsWith('log/')
  if (layout === 'log-by-month') {
    if (aLog && bLog) return b.localeCompare(a) // newest YYYY-MM first
    if (aLog !== bLog) return aLog ? -1 : 1
  } else if (aLog && bLog) {
    return b.localeCompare(a)
  }
  return a.localeCompare(b)
}

/** Render the workspace `index.md` markdown content. */
export function renderIndexMarkdown(opts: {
  workspace: string
  workspaceName?: string
  layout: CaptureLayout
  now: Date
  entries: IndexedEntry[]
}): string {
  const { workspace, layout, now, entries } = opts
  const heading = formatWorkspaceTitle(workspace, opts.workspaceName)
  const captureTarget = captureSubdir(now, layout)
  const auditsTarget = auditsDir('personal').slice('personal/'.length)
  const activeRel = path.posix.basename(activeFile(workspace))

  const lines: string[] = [
    '---',
    'type: index',
    `workspace: ${workspace}`,
    `updated_at: ${now.toISOString()}`,
    'generator: server/vault-index-pages',
    `capture_layout: ${layout}`,
    'status: active',
    '---',
    '',
    `# ${heading} — Index`,
    '',
    '> Auto-generated by Operation Kit (`vault-index-pages`). Do not edit by hand — changes will be overwritten on the next refresh.',
    '',
    `- **Capture layout:** \`${layout}\` (new captures → \`${captureTarget}/\`, audits → \`${auditsTarget}/\`)`,
    `- **Active state:** [${activeRel}](${activeRel})`,
    `- **Indexed pages:** ${entries.length}`,
    '',
  ]

  if (entries.length === 0) {
    lines.push('_No indexed markdown pages yet._', '')
    return lines.join('\n')
  }

  const groups = new Map<string, IndexedEntry[]>()
  for (const e of entries) {
    const key = sectionKeyFor(e.rel)
    const bucket = groups.get(key)
    if (bucket) bucket.push(e)
    else groups.set(key, [e])
  }

  const keys = [...groups.keys()].sort((a, b) => compareSections(a, b, layout))
  for (const key of keys) {
    lines.push(key ? `## ${key}/` : '## Overview', '')
    const items = groups.get(key)!
    for (const item of items) {
      const tag = item.type ? ` _[${item.type}]_` : ''
      lines.push(`- [${escapeLinkText(item.title)}](${item.rel})${tag}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

function objectiveColumns(db: Database.Database): Set<string> {
  try {
    const rows = db.prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>
    return new Set(rows.map(r => r.name))
  } catch {
    return new Set()
  }
}

function queryWorkspaceObjectives(db: Database.Database, workspace: string): ObjectiveSummary[] {
  const cols = objectiveColumns(db)
  if (!cols.has('id') || !cols.has('title') || !cols.has('status')) return []
  const hasWorkspace = cols.has('workspace')
  const hasDeleted = cols.has('deleted_at')
  const hasAgent = cols.has('agent_context')
  const hasUpdated = cols.has('updated_at')

  const where: string[] = []
  const params: unknown[] = []
  if (hasDeleted) where.push('deleted_at IS NULL')
  if (hasWorkspace && workspace !== 'personal') {
    where.push('workspace = ?')
    params.push(workspace)
  }

  const sql = `
    SELECT
      id,
      title,
      status,
      ${hasAgent ? 'agent_context' : "'general' AS agent_context"},
      ${hasUpdated ? 'updated_at' : "'' AS updated_at"},
      ${hasWorkspace ? 'workspace' : 'NULL AS workspace'}
    FROM objectives
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY ${hasUpdated ? 'updated_at DESC, id DESC' : 'id DESC'}
  `
  return db.prepare(sql).all(...params) as ObjectiveSummary[]
}

function formatObjectiveBullets(items: ObjectiveSummary[], emptyLabel: string): string[] {
  if (items.length === 0) return [`- _${emptyLabel}_`]
  const shown = items.slice(0, MAX_SECTION_ITEMS)
  const out = shown.map(o => {
    const ts = o.updated_at ? o.updated_at.replace('T', ' ').slice(0, 16) : ''
    const suffix = ts ? ` (updated ${ts})` : ''
    const wsTag = o.workspace ? ` [${o.workspace}]` : ''
    return `- CC-${o.id} ${o.title} — ${o.agent_context} agent, ${o.status}${wsTag}${suffix}`
  })
  if (items.length > MAX_SECTION_ITEMS) {
    out.push(`- _…and ${items.length - MAX_SECTION_ITEMS} more._`)
  }
  return out
}

/** Render the workspace `active.md` markdown content from current board objectives. */
export function renderActiveMarkdown(opts: {
  workspace: string
  workspaceName?: string
  layout: CaptureLayout
  now: Date
  objectives: ObjectiveSummary[]
}): string {
  const { workspace, layout, now, objectives } = opts
  const heading = formatWorkspaceTitle(workspace, opts.workspaceName)
  const indexRel = path.posix.basename(indexFile(workspace))
  const cutoffIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)

  const working = objectives.filter(o => o.status === 'working')
  const review = objectives.filter(o => o.status === 'review')
  const queued = objectives.filter(o => o.status === 'queue' || o.status === 'planning')
  const recent = objectives.filter(o => o.updated_at && o.updated_at.replace('T', ' ').slice(0, 19) >= cutoffIso)

  const lines: string[] = [
    '---',
    'type: active-state',
    `workspace: ${workspace}`,
    `updated_at: ${now.toISOString()}`,
    'generator: server/vault-index-pages',
    `capture_layout: ${layout}`,
    'status: active',
    '---',
    '',
    `# ${heading} — Active State`,
    '',
    '> Auto-generated by Operation Kit (`vault-index-pages`). Do not edit by hand — changes will be overwritten on the next refresh.',
    '',
    `- **Index:** [${indexRel}](${indexRel})`,
    `- **Capture layout:** \`${layout}\``,
    '',
    '## In Progress',
    ...formatObjectiveBullets(working, 'No objectives currently working.'),
    '',
    '## In Review',
    ...formatObjectiveBullets(review, 'Nothing awaiting review.'),
    '',
    '## Queued & Planning',
    ...formatObjectiveBullets(queued, 'Nothing queued or in planning.'),
    '',
    '## Recent Updates (last 24h)',
    ...formatObjectiveBullets(recent, 'No objective updates in the last 24 hours.'),
    '',
  ]

  return lines.join('\n')
}

function stripUpdatedAt(markdown: string): string {
  return markdown.replace(/^updated_at: .*$/m, 'updated_at: <ts>')
}

/** Write atomically (temp file + rename) and notify the KB re-index hook. */
function writePageIfChanged(absPath: string, content: string, force: boolean): boolean {
  if (!force && fs.existsSync(absPath)) {
    try {
      const existing = fs.readFileSync(absPath, 'utf8')
      if (stripUpdatedAt(existing) === stripUpdatedAt(content)) return false
    } catch { /* rewrite */ }
  }
  const dir = path.dirname(absPath)
  const tmp = path.join(dir, `.${path.basename(absPath)}.tmp.${process.pid}.${Date.now()}`)
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, absPath)
  noteKbChanged(absPath)
  return true
}

/** Generate `index.md` and `active.md` for a single workspace (if its folder exists). */
export function refreshWorkspaceIndexPages(
  workspace: string,
  opts: RefreshOptions = {},
): WorkspaceIndexResult {
  const db = opts.db ?? getDb()
  const kbRoot = path.resolve(opts.kbRoot ?? knowledgeBaseRoot())
  const now = opts.now ?? new Date()
  const layout = opts.layout ?? captureLayout(db)
  const { dir, indexPath, activePath } = resolveWorkspacePagePaths(workspace, kbRoot, opts.workspaceRootDir)

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return {
      workspace,
      indexPath,
      activePath,
      layout,
      indexedFiles: 0,
      activeObjectives: 0,
      written: { index: false, active: false },
      skipped: 'workspace folder does not exist',
    }
  }

  const entries = collectWorkspaceMarkdown(dir, kbRoot)
  const objectives = queryWorkspaceObjectives(db, workspace)

  const indexContent = renderIndexMarkdown({
    workspace,
    workspaceName: opts.workspaceName,
    layout,
    now,
    entries,
  })
  const activeContent = renderActiveMarkdown({
    workspace,
    workspaceName: opts.workspaceName,
    layout,
    now,
    objectives,
  })

  const force = opts.force === true
  const wroteIndex = writePageIfChanged(indexPath, indexContent, force)
  const wroteActive = writePageIfChanged(activePath, activeContent, force)

  return {
    workspace,
    indexPath,
    activePath,
    layout,
    indexedFiles: entries.length,
    activeObjectives: objectives.filter(o => o.status === 'working' || o.status === 'review').length,
    written: { index: wroteIndex, active: wroteActive },
  }
}

/** Refresh `index.md` and `active.md` for every live workspace (plus `personal` if present). */
export function refreshAllVaultIndexPages(opts: Omit<RefreshOptions, 'workspaceName' | 'workspaceRootDir'> = {}): WorkspaceIndexResult[] {
  const db = opts.db ?? getDb()
  const kbRoot = path.resolve(opts.kbRoot ?? knowledgeBaseRoot())
  const results: WorkspaceIndexResult[] = []
  const seen = new Set<string>()

  let workspaces: Array<{ slug: string; name?: string }> = []
  try {
    workspaces = listWorkspaces().map(w => ({ slug: w.slug, name: w.name }))
  } catch {
    workspaces = []
  }

  for (const w of workspaces) {
    seen.add(w.slug)
    try {
      results.push(refreshWorkspaceIndexPages(w.slug, { ...opts, db, kbRoot, workspaceName: w.name }))
    } catch (err) {
      console.warn(`[vault-index-pages] refresh failed for ${w.slug}:`, (err as Error).message)
    }
  }

  // Also refresh `personal` when its folder exists on disk.
  if (!seen.has('personal') && fs.existsSync(path.join(kbRoot, workspaceDir('personal')))) {
    try {
      results.push(refreshWorkspaceIndexPages('personal', { ...opts, db, kbRoot, workspaceName: 'Personal' }))
    } catch (err) {
      console.warn('[vault-index-pages] refresh failed for personal:', (err as Error).message)
    }
  }

  return results
}

let bootTimer: NodeJS.Timeout | null = null
let intervalTimer: NodeJS.Timeout | null = null

function refreshIntervalMs(): number {
  const raw = Number(process.env.VAULT_INDEX_REFRESH_MS)
  if (Number.isFinite(raw) && raw >= 60_000) return raw
  return DEFAULT_VAULT_INDEX_REFRESH_MS
}

/** Boot hook (host instance only — never on a scratch server). Idempotent. */
export function startVaultIndexPagesScheduler(): void {
  if (intervalTimer || bootTimer) return
  const tick = () => {
    try {
      if (readSettingTrimmed(getDb, VAULT_INDEX_ENABLED_SETTING) === '0') return
      refreshAllVaultIndexPages()
    } catch (err) {
      console.warn('[vault-index-pages] scheduler tick failed:', (err as Error).message)
    }
  }
  bootTimer = setTimeout(() => {
    bootTimer = null
    tick()
  }, INITIAL_BOOT_DELAY_MS)
  bootTimer.unref()
  intervalTimer = setInterval(tick, refreshIntervalMs())
  intervalTimer.unref()
}

/** Stop the scheduler timers (tests / graceful shutdown). */
export function stopVaultIndexPagesScheduler(): void {
  if (bootTimer) {
    clearTimeout(bootTimer)
    bootTimer = null
  }
  if (intervalTimer) {
    clearInterval(intervalTimer)
    intervalTimer = null
  }
}
