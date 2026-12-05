/**
 * Privacy, purge and retention routes for the event log (obj 902185,
 * docs/design/EVENT-LOG-MEMORY.md §12). Mounted at /api/memory before the read-only
 * memory router. Every removal is a recorded purge (services/memory-log/purge.ts).
 *
 * | route                                         | who                                    | what |
 * |-----------------------------------------------|----------------------------------------|------|
 * | POST privacy/forget-person {workspace, name?, email?, dry_run?} | an admin in the browser | turns and attendee entries of that person, both call files |
 * | POST privacy/forget-company {workspace, company, dry_run?}       | an admin in the browser | whole calls of that company |
 * | POST privacy/forget-my-messages {bot?, before?, dry_run?}        | the person, in the browser | their OWN bot-chat rows (their person file) |
 * | POST privacy/calls/:callId/visibility {workspace, visibility}    | an admin in the browser | move one call between the workspace and restricted files |
 * | POST privacy/visibility-policy {workspace, dry_run?}             | an admin in the browser | move stored calls whose type is now restricted |
 * | GET  privacy/purges?workspace=                                    | an admin in the browser | purge records + ledger rows (counts and hashes, never content) |
 * | GET  privacy/retention                                            | an admin in the browser | the retention settings |
 * | PUT  privacy/retention {events?, tool_results?, call_internal?, call_client?, call_prospect?} | an admin in the browser | days, or null = keep forever |
 * | POST privacy/retention/run {dry_run?}                              | an admin in the browser | run the retention pass now |
 *
 * "In the browser" = the httpOnly cookie of a signed-in person: never an agent key, a
 * Bearer token, a card session or a card browser (§12: purges are admin-browser only,
 * the same as other destructive settings). These routes work whether or not the memory
 * search tools are switched on: forgetting must never depend on a feature switch.
 */
import { Router, type Response } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { authenticatedViaCookie } from '../lib/message-provenance.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { readSetting } from '../lib/install-defaults.js'
import { PurgeError, listPurgeLedger, memoryFileKey } from '../services/memory-log/purge.js'
import {
  applyCallVisibilityPolicy,
  changeCallVisibility,
  forgetCompany,
  forgetMyMessages,
  forgetPerson,
} from '../services/memory-log/privacy.js'
import {
  RETENTION_KEYS,
  parseRetentionDays,
  readRetention,
  retentionSettingKey,
  runMemoryRetention,
} from '../services/memory-log/retention.js'
import { toMemoryFileRef, withMemoryReader } from '../services/memory-log/store.js'

const router = Router()

function isBrowserPerson(req: AuthRequest): boolean {
  return !!req.user && req.authVia === 'session' && !req.agentKey && !req.sessionFile && !req.cardBrowser && authenticatedViaCookie(req)
}

function adminBrowser(req: AuthRequest, res: Response): boolean {
  if (isBrowserPerson(req) && req.user?.role === 'admin') return true
  res.status(403).json({ error: 'Only an admin signed in to the app in the browser can do this (purges are never done with a key or a card token).', code: 'admin_browser_only' })
  return false
}

function workspaceOf(req: AuthRequest, res: Response): string | null {
  const raw = (req.body as Record<string, unknown> | undefined)?.workspace ?? req.query.workspace
  const ws = typeof raw === 'string' ? raw.trim() : ''
  try { toMemoryFileRef(ws) } catch {
    res.status(400).json({ error: 'workspace is required (a workspace slug)', code: 'workspace_required' })
    return null
  }
  if (!getDb().prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(ws)) {
    res.status(404).json({ error: `No workspace '${ws}'`, code: 'workspace_not_found' })
    return null
  }
  return ws
}

const dryRun = (req: AuthRequest) => {
  const v = (req.body as Record<string, unknown> | undefined)?.dry_run
  return v === true || v === 1 || v === '1' || v === 'true'
}

function fail(res: Response, err: unknown): void {
  if (err instanceof PurgeError) {
    res.status(err.status).json({ error: err.message, code: err.code })
    return
  }
  // Never echo a message that could carry row text; the ledger keeps the error.
  console.error('[memory-privacy] request failed:', err instanceof Error ? err.name : 'error')
  res.status(500).json({ error: 'The purge could not be completed; nothing was removed from that file', code: 'purge_failed' })
}

// ── Forget ──────────────────────────────────────────────────────────────────

router.post('/privacy/forget-person', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const ws = workspaceOf(req, res)
  if (!ws) return
  const b = (req.body ?? {}) as Record<string, unknown>
  try {
    res.json(forgetPerson(ws, { name: b.name, email: b.email }, { dryRun: dryRun(req), requestedBy: `user:${req.user!.id}` }))
  } catch (err) { fail(res, err) }
})

router.post('/privacy/forget-company', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const ws = workspaceOf(req, res)
  if (!ws) return
  try {
    res.json(forgetCompany(ws, (req.body ?? {}).company, { dryRun: dryRun(req), requestedBy: `user:${req.user!.id}` }))
  } catch (err) { fail(res, err) }
})

router.post('/privacy/forget-my-messages', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Forget my messages is done by the person, signed in to the app in the browser.', code: 'person_browser_only' })
    return
  }
  const b = (req.body ?? {}) as Record<string, unknown>
  try {
    res.json(forgetMyMessages(req.user!.id, { bot: b.bot, before: b.before, dryRun: dryRun(req) }))
  } catch (err) { fail(res, err) }
})

// ── Visibility ──────────────────────────────────────────────────────────────

router.post('/privacy/calls/:callId/visibility', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const ws = workspaceOf(req, res)
  if (!ws) return
  try {
    res.json(changeCallVisibility(ws, req.params.callId, (req.body ?? {}).visibility, { requestedBy: `user:${req.user!.id}` }))
  } catch (err) { fail(res, err) }
})

router.post('/privacy/visibility-policy', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const ws = workspaceOf(req, res)
  if (!ws) return
  try {
    res.json(applyCallVisibilityPolicy(ws, { dryRun: dryRun(req), requestedBy: `user:${req.user!.id}` }))
  } catch (err) { fail(res, err) }
})

// ── Records ─────────────────────────────────────────────────────────────────

router.get('/privacy/purges', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const ws = workspaceOf(req, res)
  if (!ws) return
  const files = (['workspace', 'restricted'] as const).map(kind => ({ kind, workspace: ws }))
  const records = files.flatMap(f => withMemoryReader(f, db =>
    (db.prepare(`SELECT id, target, reason, requested_by, approved_by, at, rows_removed, content_sha256, ledger_id FROM purges ORDER BY id DESC LIMIT 200`).all() as Array<Record<string, unknown>>)
      .map(r => ({ file: memoryFileKey(f), ...r })), [] as Array<Record<string, unknown>>))
  res.json({ workspace: ws, purges: records, ledger: listPurgeLedger({ files: files.map(memoryFileKey) }) })
})

// ── Retention ───────────────────────────────────────────────────────────────

router.get('/privacy/retention', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  res.json({ days: readRetention(), last_run: readSetting('memory_retention_last_run') ?? null })
})

router.put('/privacy/retention', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  const body = (req.body ?? {}) as Record<string, unknown>
  const unknown = Object.keys(body).filter(k => !(RETENTION_KEYS as readonly string[]).includes(k))
  if (unknown.length) {
    res.status(400).json({ error: `Unknown retention keys: ${unknown.join(', ')}`, code: 'bad_key', supported: RETENTION_KEYS })
    return
  }
  const next: Record<string, number | null> = {}
  for (const k of RETENTION_KEYS) {
    if (!(k in body)) continue
    const v = body[k]
    if (v === null || v === '' || v === undefined) { next[k] = null; continue }
    const days = parseRetentionDays(v)
    if (days === null) {
      res.status(400).json({ error: `${k} must be a whole number of days (1-36500), or null to keep forever`, code: 'bad_days' })
      return
    }
    next[k] = days
  }
  const db = getDb()
  for (const [k, days] of Object.entries(next)) {
    const key = retentionSettingKey(k as typeof RETENTION_KEYS[number])
    const before = readSetting(key, db) ?? null
    if (days === null) db.prepare('DELETE FROM settings WHERE key = ?').run(key)
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(days))
    // No audit table of its own: the change goes to setting_changes (→ event log).
    recordSettingChange(db, {
      key, oldValue: before, newValue: days === null ? null : String(days),
      actor: `user:${req.user!.id}`, actorUserId: req.user!.id, via: 'PUT /api/memory/privacy/retention',
    })
  }
  res.json({ days: readRetention(db) })
})

router.post('/privacy/retention/run', requireAuth, (req: AuthRequest, res: Response) => {
  if (!adminBrowser(req, res)) return
  try {
    res.json(runMemoryRetention({ dryRun: dryRun(req), requestedBy: `user:${req.user!.id}` }))
  } catch (err) { fail(res, err) }
})

export default router
