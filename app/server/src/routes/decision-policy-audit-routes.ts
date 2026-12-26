/**
 * Decision inbox Phase 2/3 (obj 904838): "Handled without asking".
 *
 *   GET  /api/decisions/policy-audit?workspace=ws&mode=live|shadow|all&before=N
 *   POST /api/decisions/policy-audit/:id/flag   {}  "this should have been asked"
 *   POST /api/decisions/policy-audit/:id/undo   {}  raise a context settle again as a real decision
 *   PUT  /api/decisions/policy-audit/switches   {context_filter?, auto_merge_safe?}: 'off' | 'shadow' | 'on'
 *        (install admin in the browser; each change is a setting_changes row)
 *
 * A person signed in to the web app only (never an agent key, a bearer token or
 * a card session). Read: the viewer's own workspaces (an install admin: every
 * workspace). Flag / Undo: the row's owner (Phase 1), an admin of its workspace,
 * or an install admin. A row in a workspace the viewer cannot see is a 404.
 * A merged pull request is never un-merged here (it can be flagged).
 */
import type { Response, Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { getUserWorkspaces, userHasWorkspace } from '../middleware/workspace.js'
import { isBrowserPerson } from '../lib/message-provenance.js'
import { logActivity } from '../services/activity-log.js'
import { isWorkspaceAdmin, usernameOf } from '../services/decision-routing.js'
import {
  flagPolicyAudit,
  getPolicyAudit,
  listPolicyAudit,
  markPolicyAuditUndone,
  undoRefusal,
  type PolicyAuditRow,
} from '../services/decision-policy-audit.js'
import { CONTEXT_FILTER_SETTING, contextFilterMode, type PolicyMode } from '../services/decision-context-filter.js'
import { AUTO_MERGE_SAFE_SETTING, autoMergeSafeMode } from '../services/decision-quiet-merge.js'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { getDecision, raiseDecision } from '../services/decisions.js'
import { tightenTrustGate } from '../services/decision-trust-gates.js'
import { DECISION_LIMITS } from '@operationkit/shared'

const BROWSER_ONLY = '"Handled without asking" is for a person signed in to the web app.'

type Person = { id: number; role: string; username: string }

function browserPerson(req: AuthRequest, res: Response): Person | null {
  if (req.agentKey || !req.user || !isBrowserPerson(req)) {
    res.status(403).json({ error: BROWSER_ONLY, code: 'browser_only' })
    return null
  }
  return { id: req.user.id, role: req.user.role, username: req.user.username }
}

function canSee(user: Person, workspace: string): boolean {
  return user.role === 'admin' || userHasWorkspace(user.id, workspace)
}

function canAct(user: Person, row: PolicyAuditRow): boolean {
  if (user.role === 'admin') return true
  if (row.owner_user_id != null && row.owner_user_id === user.id) return true
  try {
    return isWorkspaceAdmin(getDb(), user, row.workspace)
  } catch {
    return false
  }
}

function view(user: Person, row: PolicyAuditRow) {
  const act = canAct(user, row)
  return {
    ...row,
    owner_name: row.owner_user_id != null ? usernameOf(getDb(), row.owner_user_id) : null,
    can_flag: act && !row.flagged_at,
    can_undo: act && !undoRefusal(row),
  }
}

/** obj 904839: a flagged or undone row a trust gate settled tightens that gate. Never throws. */
function tightenForRow(row: PolicyAuditRow, why: string, by: string): void {
  if (row.action !== 'trust_gate' || row.trust_gate_id == null) return
  try {
    tightenTrustGate(getDb(), row.trust_gate_id, `${why} by ${by} (decision #${row.decision_id ?? '?'})`, by)
  } catch (err) {
    console.warn('[policy-audit] could not tighten the trust gate:', err instanceof Error ? err.message : String(err))
  }
}

function loadRow(req: AuthRequest, res: Response, user: Person): PolicyAuditRow | null {
  const id = Number(req.params.id)
  const row = Number.isInteger(id) && id > 0 ? getPolicyAudit(getDb(), id) : null
  if (!row || !canSee(user, row.workspace)) {
    res.status(404).json({ error: 'Not found' })
    return null
  }
  if (!canAct(user, row)) {
    res.status(403).json({ error: 'Only the owner of this call, an admin of its workspace or an install admin can flag or undo it.', code: 'not_owner' })
    return null
  }
  return row
}

export function registerPolicyAuditRoutes(router: Router): void {
  router.get('/policy-audit', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    const raw = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : ''
    const ws = raw && raw !== 'all' ? raw : null
    if (ws && !canSee(user, ws)) {
      res.status(403).json({ error: 'You are not in this workspace.', code: 'workspace_forbidden' })
      return
    }
    const workspaces = ws ? [ws] : user.role === 'admin' ? null : getUserWorkspaces(user.id).map(w => w.workspace)
    const modeRaw = typeof req.query.mode === 'string' ? req.query.mode : 'all'
    const mode = modeRaw === 'live' || modeRaw === 'shadow' ? modeRaw : 'all'
    const before = Number(req.query.before)
    const db = getDb()
    const items = listPolicyAudit(db, { workspaces, mode, limit: 50, beforeId: Number.isInteger(before) && before > 0 ? before : undefined })
    res.json({
      switches: { context_filter: contextFilterMode(db), auto_merge_safe: autoMergeSafeMode(db) },
      items: items.map(r => view(user, r)),
    })
  })

  router.put('/policy-audit/switches', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    if (user.role !== 'admin') {
      res.status(403).json({ error: 'Only an install admin can change these switches.', code: 'not_install_admin' })
      return
    }
    const MODES: readonly PolicyMode[] = ['off', 'shadow', 'on']
    const value = { off: '0', shadow: 'shadow', on: '1' } as const
    const changes: Array<[string, PolicyMode]> = []
    for (const [field, key] of [['context_filter', CONTEXT_FILTER_SETTING], ['auto_merge_safe', AUTO_MERGE_SAFE_SETTING]] as const) {
      const v = req.body?.[field]
      if (v === undefined) continue
      if (!MODES.includes(v)) {
        res.status(400).json({ error: `${field} must be off, shadow or on` })
        return
      }
      changes.push([key, v])
    }
    if (!changes.length) {
      res.status(400).json({ error: 'Nothing to change: send context_filter and/or auto_merge_safe.' })
      return
    }
    const db = getDb()
    for (const [key, mode] of changes) {
      const oldValue = readSetting(db, key)
      const newValue = value[mode]
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, newValue)
      recordSettingChange(db, { key, oldValue, newValue, actor: user.username, actorUserId: user.id, via: 'handled_without_asking' })
      logActivity({
        project: 'operationkit',
        event_type: 'decision',
        title: `${key} set to ${mode} by ${user.username}`,
        metadata: { kind: 'decision_policy_switch', key, mode },
      })
    }
    res.json({ switches: { context_filter: contextFilterMode(db), auto_merge_safe: autoMergeSafeMode(db) } })
  })

  router.post('/policy-audit/:id/flag', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    const row = loadRow(req, res, user)
    if (!row) return
    const db = getDb()
    const after = flagPolicyAudit(db, row.id, user.username) as PolicyAuditRow
    if (!row.flagged_at) {
      logActivity({
        project: 'operationkit',
        workspace: row.workspace,
        objective_id: row.objective_id,
        event_type: 'decision',
        title: `${user.username} flagged a call handled without asking (decision #${row.decision_id ?? '?'})`,
        detail: `Should have been asked: ${row.question ?? ''}`.slice(0, 1000),
        metadata: { kind: 'decision_policy_flagged', audit_id: row.id, decision_id: row.decision_id, action: row.action },
      })
      tightenForRow(row, 'flagged', user.username)
    }
    res.json({ item: view(user, after) })
  })

  router.post('/policy-audit/:id/undo', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    const row = loadRow(req, res, user)
    if (!row) return
    const refusal = undoRefusal(row)
    if (refusal) {
      res.status(409).json(refusal)
      return
    }
    const db = getDb()
    const d = row.decision_id != null ? getDecision(db, row.decision_id) : null
    if (!d) {
      res.status(409).json({ code: 'decision_gone', error: 'The settled ask is no longer on record, so it cannot be raised again.' })
      return
    }
    // The same ask, raised to a person this time (the gate is skipped: the owner asked for it).
    const r = raiseDecision(db, {
      objective_id: d.objective_id,
      loop_id: d.loop_id ?? null,
      workspace: d.workspace,
      source: d.source,
      agent_slug: d.agent_slug,
      skipPolicy: true,
      briefing: { ...d.briefing, context: `${d.briefing.context} (Raised again: ${user.username} undid the answer ${row.action === 'trust_gate' ? 'a trust gate gave' : 'taken from context'}.)`.slice(0, DECISION_LIMITS.contextMax) },
    })
    if (!r.ok) {
      res.status(409).json({ code: 'raise_failed', error: r.errors.join('; ') })
      return
    }
    const after = markPolicyAuditUndone(db, row.id, user.username, r.decision.id) as PolicyAuditRow
    tightenForRow(row, 'undone', user.username)
    logActivity({
      project: 'operationkit',
      workspace: row.workspace,
      objective_id: row.objective_id,
      event_type: 'decision',
      title: `${user.username} undid a call handled without asking; raised again as decision #${r.decision.id}`,
      detail: `Question: ${row.question ?? ''}`.slice(0, 1000),
      metadata: { kind: 'decision_policy_undone', audit_id: row.id, decision_id: row.decision_id, reopened_decision_id: r.decision.id },
    })
    res.json({ item: view(user, after), decision_id: r.decision.id })
  })
}
