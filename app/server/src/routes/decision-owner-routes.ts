/**
 * Decision owners (obj 904837): the per-workspace ownership map behind the
 * Needs you "Decision owners" panel.
 *
 *   GET    /api/decisions/owner-routes?workspace=ws          the map + who may own
 *   PUT    /api/decisions/owner-routes?workspace=ws          {match_type, match_value, owner_user_id, escalate_after_hours?, escalate_to_user_id?}
 *   DELETE /api/decisions/owner-routes?workspace=ws&id=N
 *   PUT    /api/decisions/owner-routes/enabled               {enabled}  (install admin; the switch)
 *
 * A person signed in to the web app only (never an agent key, a bearer token
 * or a card session), and only an admin of that workspace or an install admin.
 * Every change is an activity row; the switch is also a setting_changes row.
 * Routes only say who is ASKED: nothing here answers, sends or deploys.
 */
import type { Response, Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAuth, type AuthRequest } from '../middleware/auth.js'
import { isBrowserPerson } from '../lib/message-provenance.js'
import { logActivity } from '../services/activity-log.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { readSetting } from '../lib/settings.js'
import {
  DECISION_ROUTING_SETTING,
  FLOOR_CATEGORIES,
  FLOOR_KINDS,
  ROUTE_CATEGORIES,
  ROUTE_KINDS,
  decisionRoutingEnabled,
  deleteOwnerRoute,
  getOwnerRoute,
  isWorkspaceAdmin,
  listOwnerRoutes,
  ownerCandidates,
  saveOwnerRoute,
  usernameOf,
  validateOwnerRoute,
  workspaceAdmin,
} from '../services/decision-routing.js'
import { initDecisionRoutingSchema } from '../db/schema/decision-routing.js'

const BROWSER_ONLY = 'Decision owners are managed by a person signed in to the web app.'

function browserPerson(req: AuthRequest, res: Response): { id: number; role: string; username: string } | null {
  if (req.agentKey || !req.user || !isBrowserPerson(req)) {
    res.status(403).json({ error: BROWSER_ONLY, code: 'browser_only' })
    return null
  }
  return { id: req.user.id, role: req.user.role, username: req.user.username }
}

function workspaceParam(req: AuthRequest): string | null {
  const raw = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : ''
  return raw && raw !== 'all' ? raw : null
}

/** The workspace, when the caller is an admin of it (or an install admin). */
function adminWorkspace(req: AuthRequest, res: Response): { ws: string; user: { id: number; role: string; username: string } } | null {
  const user = browserPerson(req, res)
  if (!user) return null
  const ws = workspaceParam(req)
  if (!ws) {
    res.status(400).json({ error: 'Pick one workspace (?workspace=).', code: 'workspace_required' })
    return null
  }
  const db = getDb()
  initDecisionRoutingSchema(db)
  if (!isWorkspaceAdmin(db, user, ws)) {
    res.status(403).json({ error: 'Only an admin of this workspace or an install admin can change who owns its decisions.', code: 'not_workspace_admin' })
    return null
  }
  return { ws, user }
}

function routeView(db: ReturnType<typeof getDb>, r: ReturnType<typeof listOwnerRoutes>[number]) {
  return {
    ...r,
    owner_name: usernameOf(db, r.owner_user_id),
    escalate_to_name: r.escalate_to_user_id != null ? usernameOf(db, r.escalate_to_user_id) : null,
  }
}

export function registerOwnerRoutes(router: Router): void {
  router.get('/owner-routes', requireAuth, (req: AuthRequest, res) => {
    const got = adminWorkspace(req, res)
    if (!got) return
    const db = getDb()
    const admin = workspaceAdmin(db, got.ws)
    res.json({
      enabled: decisionRoutingEnabled(db),
      can_toggle: got.user.role === 'admin',
      workspace: got.ws,
      routes: listOwnerRoutes(db, got.ws).map(r => routeView(db, r)),
      kinds: ROUTE_KINDS,
      categories: ROUTE_CATEGORIES,
      floor: { kinds: FLOOR_KINDS, categories: FLOOR_CATEGORIES, admin_user_id: admin, admin_name: usernameOf(db, admin) },
      people: ownerCandidates(db, got.ws).map(p => ({ id: p.id, username: p.username, role: p.role, workspace_role: p.workspace_role })),
    })
  })

  router.put('/owner-routes/enabled', requireAuth, (req: AuthRequest, res) => {
    const user = browserPerson(req, res)
    if (!user) return
    if (user.role !== 'admin') {
      res.status(403).json({ error: 'Only an install admin can switch decision routing on or off.', code: 'not_install_admin' })
      return
    }
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be true or false' })
      return
    }
    const db = getDb()
    initDecisionRoutingSchema(db)
    const oldValue = readSetting(db, DECISION_ROUTING_SETTING)
    const newValue = req.body.enabled ? '1' : '0'
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(DECISION_ROUTING_SETTING, newValue)
    recordSettingChange(db, { key: DECISION_ROUTING_SETTING, oldValue, newValue, actor: user.username, actorUserId: user.id, via: 'decision_owners' })
    logActivity({
      project: 'operationkit',
      event_type: 'decision',
      title: `Decision routing switched ${req.body.enabled ? 'on' : 'off'} by ${user.username}`,
      metadata: { kind: 'decision_routing_setting', enabled: req.body.enabled, by: user.username },
    })
    res.json({ enabled: decisionRoutingEnabled(db) })
  })

  router.put('/owner-routes', requireAuth, (req: AuthRequest, res) => {
    const got = adminWorkspace(req, res)
    if (!got) return
    const db = getDb()
    const v = validateOwnerRoute(db, got.ws, req.body ?? {})
    if (!v.ok) {
      res.status(400).json({ error: v.error, code: v.code })
      return
    }
    const route = saveOwnerRoute(db, got.ws, v.value, got.user.id)
    logActivity({
      project: 'operationkit',
      workspace: got.ws,
      event_type: 'decision',
      title: `Decision owner set: ${route.match_type} ${route.match_value} → ${usernameOf(db, route.owner_user_id) ?? route.owner_user_id}`.slice(0, 200),
      metadata: { kind: 'decision_owner_route_set', route_id: route.id, by: got.user.username, ...v.value },
    })
    res.json({ route: routeView(db, route) })
  })

  router.delete('/owner-routes', requireAuth, (req: AuthRequest, res) => {
    const got = adminWorkspace(req, res)
    if (!got) return
    const id = Number(req.query.id ?? req.body?.id)
    const db = getDb()
    const route = Number.isInteger(id) ? getOwnerRoute(db, id) : undefined
    if (!route || route.workspace !== got.ws) {
      res.status(404).json({ error: 'No such decision owner route in this workspace.' })
      return
    }
    deleteOwnerRoute(db, got.ws, id)
    logActivity({
      project: 'operationkit',
      workspace: got.ws,
      event_type: 'decision',
      title: `Decision owner removed: ${route.match_type} ${route.match_value}`.slice(0, 200),
      metadata: { kind: 'decision_owner_route_deleted', route_id: id, by: got.user.username },
    })
    res.json({ ok: true })
  })
}
