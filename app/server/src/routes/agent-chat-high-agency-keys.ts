/**
 * High Agency over the connector (obj 902337) — the agent-key branch of the
 * High Agency routes. Mounted by routes/agent-chat.ts BEFORE its own routes.
 *
 *   GET /agents/:slug/high-agency   agent key (board:read): one bot's setting + a plain summary
 *   GET /high-agency                every installed bot with High Agency configured, one row each
 *   PUT /agents/:slug/high-agency   agent key (agents:admin): enabled, level, allow_cards only
 *
 * The browser flow is untouched: a cookie session (or any caller that is not a
 * named agent key) falls through with next() to the browser handlers in
 * agent-chat.ts, byte-for-byte as before. Two exceptions, both refusals: the
 * legacy key and a card session token get a clear 403 on the PUT here instead
 * of the browser handler's "sign in" message, which is the same answer worded
 * for a connector.
 *
 * VISIBILITY. A bot's High Agency belongs to the workspace its wakes land in.
 * A caller may read it when that workspace is inside its reach: the key's
 * workspace list (when it has one) ∩ the person's workspaces (an admin sees
 * every one). A bot with no wake workspace yet is judged by the workspaces it
 * is granted instead. A bot outside the reach is a 404, never a hint.
 *
 * WRITES. Only a NAMED agent key that holds agents:admin (never in the default
 * scope set, never granted by a migration), whose person is an install admin
 * (re-read from the users table on every request), on a bot whose wake
 * workspace is inside the key's list. It may change enabled, level and
 * allow_cards (filing) and nothing else: workspace, workflow permission,
 * secrets, repo rights and Full access are refused or not reachable here. The
 * change goes through the SAME setHighAgency the browser uses, audited as
 * "<username> via <key label>" with the key id and label in the activity line.
 * dry_run:true runs every check and writes nothing. Wake now has no key path.
 */
import { Router, type NextFunction, type Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { getUserWorkspaces } from '../middleware/workspace.js'
import { findAgent, listAgents } from '../services/agent-chat/engine.js'
import type { ChatAgent } from '../services/agent-chat/agent-defs.js'
import { callerMayUseAgent } from './agent-chat-access.js'
import {
  allHighAgency,
  cronFor,
  getHighAgency,
  HIGH_AGENCY_LEVELS,
  HighAgencyError,
  highAgencyView,
  installTimeZone,
  MAX_NEW_PROJECTS_PER_WAKE,
  setHighAgency,
  type HighAgencySettings,
  type HighAgencyView,
} from '../services/agent-chat/high-agency.js'
import { botMayUseWorkspace, botWorkspaceAllowlist } from '../services/agent-chat/bot-workspaces.js'
import { loopsEnabled } from '../services/loops/core.js'
import { nextRunAt } from '../services/routine-scheduler.js'
import { isHighAgencyLevel, levelSummary, runsPerDay } from '../../../shared/high-agency.js'

/** The only fields a key may send on the PUT. Anything else is a 400. */
export const KEY_SETTABLE_FIELDS = ['enabled', 'level', 'allow_cards'] as const
const KEY_BODY_FIELDS = new Set<string>([...KEY_SETTABLE_FIELDS, 'dry_run'])

/** The scope a key needs to change High Agency. */
export const HIGH_AGENCY_ADMIN_SCOPE = 'agents:admin' as const

// ── visibility ──────────────────────────────────────────────────────────────

/** Workspaces the caller may see: null = every one (an admin with no key list). */
export function callerReach(req: AuthRequest): Set<string> | null {
  const person = req.user?.role === 'admin'
    ? null
    : new Set(getUserWorkspaces(req.user!.id).map(w => w.workspace))
  const keyList = req.agentKey?.workspaces ?? null
  if (!keyList) return person
  return new Set(keyList.filter(w => person === null || person.has(w)))
}

/** May a caller with this reach read this bot's High Agency? */
export function mayReadHighAgency(reach: Set<string> | null, slug: string, s: Pick<HighAgencySettings, 'workspace'>): boolean {
  if (reach === null) return true
  if (s.workspace) return reach.has(s.workspace)
  // No wake workspace yet: the workspaces the bot is granted stand in for it.
  const granted = botWorkspaceAllowlist(slug)
  if (granted === null) return reach.size > 0
  return granted.some(w => reach.has(w))
}

// ── the plain summary a connector reads ─────────────────────────────────────

function localText(iso: string | null, tz: string): string | null {
  if (!iso) return null
  try {
    const text = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(new Date(iso))
    return `${text} (${tz})`
  } catch {
    return null
  }
}

function wakeDisposition(cardId: number): string | null {
  try {
    const r = getDb().prepare('SELECT job_disposition FROM objectives WHERE id = ?').get(cardId) as { job_disposition: string | null } | undefined
    return r?.job_disposition ?? null
  } catch {
    return null
  }
}

function loopsOn(): boolean {
  try { return loopsEnabled(getDb()) } catch { return false }
}

export interface HighAgencySummary {
  slug: string
  name: string
  enabled: boolean
  level: number
  /** One plain line: what this level means. */
  level_meaning: string
  runs_per_day: number
  /** Where wake cards land; null = not chosen yet (pick it in the browser). */
  workspace: string | null
  /** May a wake file and run its one next project. */
  filing: boolean
  permissions: { file_and_run_one_project: boolean; propose_workflows: boolean; max_new_projects_per_wake: number }
  /** The schedule is paused after repeated failed wakes. */
  paused: { at: string; reason: string | null } | null
  next_wake: { at: string; local: string | null; timezone: string } | null
  last_wake: { at: string; card: number; status: string; disposition: string | null } | null
  /** Install-wide loops switch (High Agency wakes close loops first when on). */
  loops_enabled: boolean
}

export function highAgencySummary(agent: Pick<ChatAgent, 'slug' | 'name'>, v: HighAgencyView): HighAgencySummary {
  const tz = v.timezone
  return {
    slug: agent.slug,
    name: agent.name,
    enabled: v.enabled,
    level: v.level,
    level_meaning: `Level ${v.level} of 10: ${levelSummary(v.level)}`,
    runs_per_day: v.runs_per_day,
    workspace: v.workspace,
    filing: v.allow_cards,
    permissions: { file_and_run_one_project: v.allow_cards, propose_workflows: v.allow_workflows, max_new_projects_per_wake: MAX_NEW_PROJECTS_PER_WAKE },
    paused: v.routine?.auto_paused_at ? { at: v.routine.auto_paused_at, reason: v.routine.auto_pause_reason } : null,
    next_wake: v.next_wake_at ? { at: v.next_wake_at, local: localText(v.next_wake_at, tz), timezone: tz } : null,
    last_wake: v.last_wake
      ? { at: v.last_wake.created_at, card: v.last_wake.objective_id, status: v.last_wake.status, disposition: wakeDisposition(v.last_wake.objective_id) }
      : null,
    loops_enabled: loopsOn(),
  }
}

/** What a key gets back: the same view the browser panel reads (no workspace picker) + the summary. */
function keyPayload(agent: ChatAgent, now = new Date()) {
  const view = highAgencyView(agent.slug, now, agent)
  return {
    high_agency: view,
    summary: highAgencySummary(agent, view),
    levels: HIGH_AGENCY_LEVELS,
    max_new_projects_per_wake: MAX_NEW_PROJECTS_PER_WAKE,
  }
}

const isNamedKey = (req: AuthRequest) => req.authVia === 'agent_api_key' && !!req.agentKey

// ── routes ──────────────────────────────────────────────────────────────────

const router: Router = Router()

router.get('/high-agency', (req: AuthRequest, res) => {
  const reach = callerReach(req)
  let settings: Map<string, HighAgencySettings> = new Map()
  try { settings = allHighAgency() } catch { /* no table yet → nothing configured */ }
  const now = new Date()
  const bots = listAgents().agents
    .filter(a => settings.has(a.slug) && callerMayUseAgent(req, a.slug, 'viewer', { metadataOnly: true })
      && mayReadHighAgency(reach, a.slug, settings.get(a.slug)!))
    .map(a => {
      const s = highAgencySummary(a, highAgencyView(a.slug, now, a))
      return {
        slug: s.slug,
        name: s.name,
        enabled: s.enabled,
        level: s.level,
        level_meaning: s.level_meaning,
        workspace: s.workspace,
        filing: s.filing,
        paused: !!s.paused,
        next_wake: s.next_wake,
        last_wake: s.last_wake,
      }
    })
    .sort((x, y) => Number(y.enabled) - Number(x.enabled) || y.level - x.level || x.name.localeCompare(y.name))
  res.json({ bots, enabled_count: bots.filter(b => b.enabled).length, timezone: installTimeZone(), loops_enabled: loopsOn() })
})

router.get('/agents/:slug/high-agency', (req: AuthRequest, res, next: NextFunction) => {
  if (!isNamedKey(req)) return next() // browser, JWT, legacy key: the existing handler, unchanged
  const agent = findAgent(String(req.params.slug))
  // The key's person must also reach the agent itself (card #903031 F2). High
  // Agency settings are metadata, so an install admin may read them.
  if (!agent || !callerMayUseAgent(req, agent.slug, 'viewer', { metadataOnly: true })
    || !mayReadHighAgency(callerReach(req), agent.slug, getHighAgency(agent.slug))) {
    res.status(404).json({ error: `No agent "${req.params.slug}" this key can see` })
    return
  }
  res.json(keyPayload(agent))
})

function refuse(res: Response, status: number, code: string, error: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ error, code, ...extra })
}

router.put('/agents/:slug/high-agency', (req: AuthRequest, res, next: NextFunction) => {
  // A card session token and the legacy key are never the connector path.
  if (req.authVia === 'legacy_api_key' || req.authVia === 'session_token' || req.authVia === 'card_browser') {
    refuse(res, 403, 'named_key_required',
      'Changing High Agency from a connector needs a NAMED agent key with the agents:admin scope. The legacy key and card session tokens cannot change it.',
      { missing_scope: HIGH_AGENCY_ADMIN_SCOPE })
    return
  }
  if (!isNamedKey(req)) return next() // the browser path, unchanged
  const key = req.agentKey!

  // The guard already refused a key without the scope; checked again so this
  // branch never depends on the guard being mounted.
  if (!key.scopes.includes(HIGH_AGENCY_ADMIN_SCOPE)) {
    res.status(403).json({ error: `Agent key '${key.label}' is missing scope '${HIGH_AGENCY_ADMIN_SCOPE}'`, missing_scope: HIGH_AGENCY_ADMIN_SCOPE, scopes: key.scopes })
    return
  }
  if (req.user?.role !== 'admin') {
    refuse(res, 403, 'admin_required', `Agent key '${key.label}' belongs to a person who is not an install admin, so it cannot change a bot's High Agency.`)
    return
  }

  const agent = findAgent(String(req.params.slug))
  if (!agent || !callerMayUseAgent(req, agent.slug, 'manager')) {
    res.status(404).json({ error: `No agent "${req.params.slug}" on this install` })
    return
  }

  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>
  const extra = Object.keys(body).filter(k => !KEY_BODY_FIELDS.has(k))
  if (extra.length) {
    refuse(res, 400, 'field_not_allowed',
      `A key may change only enabled, level and allow_cards. Not allowed here: ${extra.join(', ')}. Workspace, permissions and Wake now stay in the bot's settings in the browser.`,
      { fields: extra, allowed: [...KEY_SETTABLE_FIELDS, 'dry_run'] })
    return
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') {
    refuse(res, 400, 'bad_field', 'dry_run must be true or false')
    return
  }
  const patch: { enabled?: boolean; level?: number; allow_cards?: boolean } = {}
  for (const f of ['enabled', 'allow_cards'] as const) {
    if (body[f] === undefined) continue
    if (typeof body[f] !== 'boolean') {
      refuse(res, 400, 'bad_field', `${f} must be true or false`)
      return
    }
    patch[f] = body[f] as boolean
  }
  if (body.level !== undefined) {
    if (!isHighAgencyLevel(body.level)) {
      refuse(res, 400, 'bad_level', `level must be a whole number from ${HIGH_AGENCY_LEVELS[0]} to ${HIGH_AGENCY_LEVELS[HIGH_AGENCY_LEVELS.length - 1]}`)
      return
    }
    patch.level = body.level
  }
  if (Object.keys(patch).length === 0) {
    refuse(res, 400, 'nothing_to_change', 'Send at least one of enabled, level or allow_cards.')
    return
  }

  const cur = getHighAgency(agent.slug)
  // A key never picks or moves the wake workspace: it must already be set.
  if (!cur.workspace) {
    refuse(res, 409, 'no_wake_workspace',
      `${agent.name} has no wake workspace yet. An admin picks it once in the bot's High Agency settings in the browser; after that this key can turn it on, off and change the level.`)
    return
  }
  if (key.workspaces && !key.workspaces.includes(cur.workspace)) {
    res.status(403).json({
      error: `Agent key '${key.label}' is not allowed in workspace '${cur.workspace}', where ${agent.name} wakes`,
      code: 'workspace_not_in_key',
      workspace: cur.workspace,
      allowed_workspaces: key.workspaces,
    })
    return
  }
  const willBeOn = patch.enabled ?? cur.enabled
  if (willBeOn && !botMayUseWorkspace(agent.slug, cur.workspace)) {
    refuse(res, 403, 'workspace_not_granted',
      `${agent.name} is not granted workspace "${cur.workspace}". An admin grants it under Workspace access in the bot's settings in the browser.`,
      { workspace: cur.workspace })
    return
  }

  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const f of KEY_SETTABLE_FIELDS) {
    const to = patch[f]
    if (to !== undefined && to !== cur[f]) changes[f] = { from: cur[f], to }
  }

  if (body.dry_run === true) {
    const now = new Date()
    const level = (patch.level ?? cur.level) as HighAgencySettings['level']
    const nextAt = willBeOn ? nextRunAt(cronFor(agent.slug, level, now), now)?.toISOString() ?? null : null
    const payload = keyPayload(agent, now)
    res.json({
      dry_run: true,
      written: false,
      would_change: changes,
      would_be: {
        enabled: willBeOn,
        level,
        level_meaning: `Level ${level} of 10: ${levelSummary(level)}`,
        runs_per_day: runsPerDay(level),
        filing: patch.allow_cards ?? cur.allow_cards,
        next_wake: nextAt ? { at: nextAt, local: localText(nextAt, installTimeZone()), timezone: installTimeZone() } : null,
      },
      ...payload,
    })
    return
  }

  try {
    setHighAgency(agent, patch, {
      id: req.user!.id,
      username: `${req.user!.username} via ${key.label}`,
      agentKey: { id: key.id, label: key.label },
    })
  } catch (err) {
    if (err instanceof HighAgencyError) {
      res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) })
      return
    }
    throw err
  }
  res.json({ dry_run: false, written: true, changed: changes, ...keyPayload(agent) })
})

export default router
