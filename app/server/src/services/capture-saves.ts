/**
 * capture-saves — a decision doc a card session saved THROUGH THE DOCS API
 * (obj 902290; finding 4 of the 2026-11-15 quality audit).
 *
 * A sandboxed session has no vault on disk. It writes `/workspace/decision.md`
 * and sends it with `PUT /api/docs/file` (services/kb-access-prompt.ts), so the
 * transcript never shows a write to a capture folder and the capture-gap alarm
 * flagged every sandboxed card that saved its decision exactly as told.
 *
 * The save is recorded where file writes already live: one `session_file_ops`
 * row. No new table, no migration. The docs route knows the card (from the
 * verified session token) but not the Claude session id, so the row carries
 * the marker id `docs-put:<objective id>`; the alarm matches it to a session by
 * card and by time (the save must fall inside the session's own start..end).
 * That marker id never has a `session_intel` row, so the "recently modified
 * files" context queries, which join on it, do not pick these rows up.
 */
import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3'
import { captureLayout, isCaptureDocUnder, type CaptureLayout } from '../lib/vault-layout.js'
import { workspaceKbRoot } from './doc-ingest/kb-paths.js'

/** `session_file_ops.session_id` of a save made through the docs API by a card's session token. */
export function docsApiSaveMarker(objectiveId: number): string {
  return `docs-put:${objectiveId}`
}

/** Is `resolvedPath` a capture doc inside this workspace's own knowledge folder? No DB, read-only. */
export function isWorkspaceCaptureDoc(resolvedPath: string, workspace: string, layout: CaptureLayout = captureLayout()): boolean {
  let root: string
  try { root = path.resolve(workspaceKbRoot(workspace)) } catch { return false }
  // The docs route hands us a realpath; the configured folder may be a symlink.
  const roots = new Set([root])
  try { roots.add(fs.realpathSync(root)) } catch { /* folder not there */ }
  return [...roots].some(r => isCaptureDocUnder(resolvedPath, r, layout))
}

/**
 * Record a capture doc written through `PUT /api/docs/file` with a card's
 * session token. Anything that is not a capture doc in the card's own workspace
 * folder is ignored. Never throws: a bookkeeping failure must not fail a write
 * that already landed. Returns whether a row was written.
 */
export function recordDocsApiCaptureSave(
  db: Database.Database,
  save: { objectiveId: number; workspace: string; resolvedPath: string; existedBefore: boolean; at?: Date },
  layout?: CaptureLayout,
): boolean {
  try {
    if (!isWorkspaceCaptureDoc(save.resolvedPath, save.workspace, layout ?? captureLayout(db))) return false
    db.prepare(
      'INSERT INTO session_file_ops (session_id, objective_id, file_path, operation, timestamp) VALUES (?, ?, ?, ?, ?)',
    ).run(
      docsApiSaveMarker(save.objectiveId),
      save.objectiveId,
      save.resolvedPath,
      save.existedBefore ? 'modify' : 'create',
      (save.at ?? new Date()).toISOString(),
    )
    return true
  } catch (err) {
    // Constant format string: the objective id is an argument, so a '%s' in it is printed, never read as a format (obj 902541).
    console.warn('[capture-saves] could not record a docs API save for objective %s:', String(save.objectiveId), err instanceof Error ? err.message : err)
    return false
  }
}

/**
 * The capture docs this card saved through the docs API while ONE session ran
 * (`startedAt`..`endedAt`, both inclusive). A save by an earlier or later
 * session on the same card is not this session's save. With no usable start
 * time nothing is returned, so the alarm errs towards flagging.
 */
export function docsApiCaptureSaves(
  db: Database.Database,
  objectiveId: number,
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
): string[] {
  const from = Date.parse(startedAt || '')
  if (!Number.isFinite(from)) return []
  const parsedEnd = Date.parse(endedAt || '')
  const to = Number.isFinite(parsedEnd) ? parsedEnd : Date.now()
  const rows = db.prepare(
    "SELECT file_path, timestamp FROM session_file_ops WHERE session_id = ? AND objective_id = ? AND operation IN ('create','modify')",
  ).all(docsApiSaveMarker(objectiveId), objectiveId) as { file_path: string; timestamp: string }[]
  return rows
    .filter(r => { const t = Date.parse(r.timestamp); return Number.isFinite(t) && t >= from && t <= to })
    .map(r => r.file_path)
}
