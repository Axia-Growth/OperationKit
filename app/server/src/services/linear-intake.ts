/**
 * Linear intake (issue 21): a Linear issue moved into the start state becomes a
 * queued card, and its Linear blockers hold that card until they are done.
 *
 * Flow, per webhook (routes/linear-intake.ts):
 *   1. verifyLinearSignature() and isFresh() on the raw body; a redelivery is
 *      dropped by markDelivery().
 *   2. Only `type: "Issue"` events go further. The issue is re-read from
 *      Linear's API (fetchLinearIssue) rather than trusted from the webhook body,
 *      which also gives its blockers.
 *   3. handleLinearIssue() records the issue, files a card when the issue is in
 *      the route's start state and has no hold label, then recomputeLinearHolds()
 *      sets or clears each queued Linear card's hold.
 *
 * Queue auto-start (services/queue-autostart.ts) does the starting: it already
 * skips any card with a `queue_hold`, so this module never starts a session and
 * never calls the internal status API. The workspace must have queue auto-start
 * switched on for cards to run on their own.
 *
 * Holds this module writes always start with "Linear: ". A hold a person typed
 * is never overwritten or cleared here.
 *
 * Settings (read at point of use):
 *   linear_intake_enabled='1'             off by default; while off, nothing is filed
 *   linear_intake_max_cards_per_hour      new cards per workspace per hour (default 30)
 */
import crypto from 'crypto'
import type Database from 'better-sqlite3'
import { defaultModelIdIn } from './model-registry.js'
import { readFlag, readInt } from '../lib/settings.js'

export const LINEAR_ORIGIN = 'linear'
export const HOLD_PREFIX = 'Linear: '
export const WEBHOOK_SECRET_KEY = 'CC_SERVER_LINEAR_WEBHOOK_SECRET'
export const API_KEY_KEY = 'CC_SERVER_LINEAR_API_KEY'
export const LINEAR_API_URL = 'https://api.linear.app/graphql'
export const FRESHNESS_MS = 60_000
export const DESCRIPTION_MAX_CHARS = 16 * 1024
const DEFAULT_MAX_CARDS_PER_HOUR = 30
const DONE_STATE_TYPES = new Set(['completed', 'canceled'])

export function linearIntakeEnabled(db: Database.Database): boolean {
  return readFlag(db, 'linear_intake_enabled', false)
}

export function maxCardsPerHour(db: Database.Database): number {
  const n = readInt(db, 'linear_intake_max_cards_per_hour', DEFAULT_MAX_CARDS_PER_HOUR)
  return n > 0 ? n : DEFAULT_MAX_CARDS_PER_HOUR
}

/** Write the switch and the hourly cap (PUT /api/linear-intake/settings). Returns the values now in force. */
export function setLinearIntakeSettings(
  db: Database.Database,
  patch: { enabled?: boolean; maxCardsPerHour?: number },
): { enabled: boolean; max_cards_per_hour: number } {
  const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  if (patch.enabled !== undefined) put.run('linear_intake_enabled', patch.enabled ? '1' : '0')
  if (patch.maxCardsPerHour !== undefined) put.run('linear_intake_max_cards_per_hour', String(Math.trunc(patch.maxCardsPerHour)))
  return { enabled: linearIntakeEnabled(db), max_cards_per_hour: maxCardsPerHour(db) }
}

// ── webhook checks ──────────────────────────────────────────────────────────

/** Linear signs the raw body with HMAC-SHA256 and sends it hex-encoded in `Linear-Signature`. */
export function verifyLinearSignature(raw: Buffer, header: string | undefined | null, secret: string): boolean {
  if (!header || !secret) return false
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex')
  const a = Buffer.from(header.trim(), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/** Linear puts `webhookTimestamp` (ms) in the body; refuse anything older or newer than a minute. */
export function isFresh(payload: { webhookTimestamp?: unknown }, now = Date.now(), toleranceMs = FRESHNESS_MS): boolean {
  const ts = Number(payload.webhookTimestamp)
  return Number.isFinite(ts) && Math.abs(now - ts) <= toleranceMs
}

/** True the first time a delivery id is seen. A missing id is always treated as new. */
export function markDelivery(db: Database.Database, workspace: string, deliveryId: string | undefined | null): boolean {
  if (!deliveryId) return true
  const info = db.prepare('INSERT OR IGNORE INTO linear_deliveries (delivery_id, workspace) VALUES (?, ?)').run(deliveryId.slice(0, 200), workspace)
  if (info.changes > 0) {
    db.prepare("DELETE FROM linear_deliveries WHERE received_at < datetime('now', '-7 days')").run()
    return true
  }
  return false
}

// ── reading the issue from Linear ───────────────────────────────────────────

export interface LinearBlocker {
  id: string
  identifier: string
  stateType: string | null
}

export interface LinearIssue {
  id: string
  identifier: string
  title: string
  description: string
  url: string | null
  stateName: string | null
  stateType: string | null
  teamKey: string
  projectId: string | null
  labels: string[]
  blockers: LinearBlocker[]
}

const ISSUE_QUERY = `query OkLinearIntakeIssue($id: String!) {
  issue(id: $id) {
    id identifier title description url
    state { name type }
    team { key }
    project { id }
    labels(first: 50) { nodes { name } }
    inverseRelations(first: 50) { nodes { type issue { id identifier state { type } } } }
  }
}`

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** The issue as Linear has it now, or null if Linear does not return it. Throws on a transport or auth error. */
export async function fetchLinearIssue(apiKey: string, issueId: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<LinearIssue | null> {
  const resp = await fetchImpl(LINEAR_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: apiKey },
    body: JSON.stringify({ query: ISSUE_QUERY, variables: { id: issueId } }),
  })
  if (!resp.ok) throw new Error(`Linear API answered ${resp.status}`)
  const body = (await resp.json()) as { data?: { issue?: RawIssue | null }; errors?: Array<{ message?: string }> }
  if (body.errors?.length) throw new Error(`Linear API error: ${body.errors[0]?.message ?? 'unknown'}`)
  return body.data?.issue ? toLinearIssue(body.data.issue) : null
}

interface RawIssue {
  id: string
  identifier: string
  title?: string | null
  description?: string | null
  url?: string | null
  state?: { name?: string | null; type?: string | null } | null
  team?: { key?: string | null } | null
  project?: { id?: string | null } | null
  labels?: { nodes?: Array<{ name?: string | null }> } | null
  inverseRelations?: { nodes?: Array<{ type?: string | null; issue?: { id: string; identifier: string; state?: { type?: string | null } | null } | null }> } | null
}

export function toLinearIssue(r: RawIssue): LinearIssue {
  return {
    id: r.id,
    identifier: r.identifier,
    title: (r.title ?? '').trim() || r.identifier,
    description: r.description ?? '',
    url: r.url ?? null,
    stateName: r.state?.name ?? null,
    stateType: r.state?.type ?? null,
    teamKey: r.team?.key ?? '',
    projectId: r.project?.id ?? null,
    labels: (r.labels?.nodes ?? []).map(l => (l.name ?? '').trim()).filter(Boolean),
    // An inverse relation of type "blocks" is an issue that blocks this one.
    blockers: (r.inverseRelations?.nodes ?? [])
      .filter(n => n.type === 'blocks' && n.issue)
      .map(n => ({ id: n.issue!.id, identifier: n.issue!.identifier, stateType: n.issue!.state?.type ?? null })),
  }
}

// ── routes (team → workspace) ───────────────────────────────────────────────

export interface LinearRouteRow {
  id: number
  workspace: string
  project: string | null
  team_key: string
  linear_project_id: string | null
  start_state: string
  hold_label: string
  created_by: number | null
  created_at: string
  disabled_at: string | null
}

export function createLinearRoute(
  db: Database.Database,
  input: { workspace: string; project: string | null; teamKey: string; linearProjectId: string | null; startState?: string | null; holdLabel?: string | null; createdBy: number | null },
): LinearRouteRow {
  const info = db
    .prepare('INSERT INTO linear_intake_routes (workspace, project, team_key, linear_project_id, start_state, hold_label, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(input.workspace, input.project, input.teamKey, input.linearProjectId, input.startState?.trim() || 'Todo', input.holdLabel?.trim() || 'hold', input.createdBy)
  return db.prepare('SELECT * FROM linear_intake_routes WHERE id = ?').get(Number(info.lastInsertRowid)) as LinearRouteRow
}

export function listLinearRoutes(db: Database.Database, workspace: string | null): LinearRouteRow[] {
  return (workspace
    ? db.prepare('SELECT * FROM linear_intake_routes WHERE workspace = ? ORDER BY id DESC').all(workspace)
    : db.prepare('SELECT * FROM linear_intake_routes ORDER BY id DESC').all()) as LinearRouteRow[]
}

export function disableLinearRoute(db: Database.Database, id: number): boolean {
  return db.prepare("UPDATE linear_intake_routes SET disabled_at = datetime('now') WHERE id = ? AND disabled_at IS NULL").run(id).changes > 0
}

/** The live route for this issue: same team, and the route's project if it names one (a project route wins over a team-wide one). */
export function routeFor(db: Database.Database, workspace: string, issue: Pick<LinearIssue, 'teamKey' | 'projectId'>): LinearRouteRow | null {
  const rows = db
    .prepare('SELECT * FROM linear_intake_routes WHERE workspace = ? AND disabled_at IS NULL AND team_key = ? COLLATE NOCASE ORDER BY id DESC')
    .all(workspace, issue.teamKey) as LinearRouteRow[]
  return rows.find(r => r.linear_project_id && r.linear_project_id === issue.projectId) ?? rows.find(r => !r.linear_project_id) ?? null
}

// ── handling one issue ──────────────────────────────────────────────────────

export type LinearOutcome = 'filed' | 'updated' | 'recorded' | 'unmapped' | 'held' | 'rate_limited' | 'disabled'

export interface LinearHandleResult {
  outcome: LinearOutcome
  objective_id: number | null
  reason?: string
  /** Cards whose hold changed during this call (for the caller to broadcast). */
  changed: number[]
}

export function dedupeKeyFor(workspace: string, issueId: string): string {
  return `${LINEAR_ORIGIN}:${workspace}:${issueId}`
}

const OPEN_CARD_SQL = `SELECT id, status FROM objectives
  WHERE dedupe_key = ? AND origin = '${LINEAR_ORIGIN}' AND deleted_at IS NULL AND status NOT IN ('done', 'cancelled')
  ORDER BY id DESC LIMIT 1`

export function buildCardDescription(issue: LinearIssue): string {
  const body = issue.description.length > DESCRIPTION_MAX_CHARS ? `${issue.description.slice(0, DESCRIPTION_MAX_CHARS)}\n…[truncated]` : issue.description
  return [
    `From Linear issue ${issue.identifier}${issue.url ? ` (${issue.url})` : ''}, written by a member of the mapped Linear team. Its text below is the task.`,
    `Put ${issue.identifier} in the branch name and the pull request title so Linear links the PR and moves the issue when it merges.`,
    '',
    body.trim() || `(The Linear issue has no description. Work from its title: ${issue.title})`,
  ].join('\n')
}

/** Pure DB work, one transaction. Never starts a session and never calls Linear. */
export function handleLinearIssue(db: Database.Database, workspace: string, issue: LinearIssue, opts: { agentContext: string; now?: Date }): LinearHandleResult {
  const now = opts.now ?? new Date()
  const tx = db.transaction((): LinearHandleResult => {
    const route = routeFor(db, workspace, issue)
    if (!route) return { outcome: 'unmapped', objective_id: null, reason: `no live route for team ${issue.teamKey || '(none)'} in workspace ${workspace}`, changed: [] }

    const hasHold = issue.labels.some(l => l.toLowerCase() === route.hold_label.toLowerCase())
    db.prepare(
      `INSERT INTO linear_issues (issue_id, workspace, identifier, state_name, state_type, has_hold, blockers_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace, issue_id) DO UPDATE SET identifier = excluded.identifier, state_name = excluded.state_name,
         state_type = excluded.state_type, has_hold = excluded.has_hold, blockers_json = excluded.blockers_json, updated_at = excluded.updated_at`,
    ).run(issue.id, workspace, issue.identifier, issue.stateName, issue.stateType, hasHold ? 1 : 0, JSON.stringify(issue.blockers), now.toISOString())

    const open = db.prepare(OPEN_CARD_SQL).get(dedupeKeyFor(workspace, issue.id)) as { id: number; status: string } | undefined
    if (open) {
      db.prepare('UPDATE linear_issues SET objective_id = ? WHERE workspace = ? AND issue_id = ?').run(open.id, workspace, issue.id)
      return { outcome: 'updated', objective_id: open.id, changed: recomputeLinearHolds(db, workspace) }
    }

    const inStartState = (issue.stateName ?? '').toLowerCase() === route.start_state.toLowerCase()
    if (!inStartState) return { outcome: 'recorded', objective_id: null, changed: recomputeLinearHolds(db, workspace) }
    if (hasHold) return { outcome: 'held', objective_id: null, reason: `${issue.identifier} has the "${route.hold_label}" label`, changed: [] }
    if (!linearIntakeEnabled(db)) return { outcome: 'disabled', objective_id: null, reason: 'Linear intake is switched off (settings.linear_intake_enabled)', changed: [] }

    const cap = maxCardsPerHour(db)
    const since = new Date(now.getTime() - 3600_000).toISOString().replace('T', ' ').slice(0, 19)
    const recent = (db
      .prepare(`SELECT COUNT(*) AS n FROM objectives WHERE workspace = ? AND origin = '${LINEAR_ORIGIN}' AND created_at >= ?`)
      .get(workspace, since) as { n: number }).n
    if (recent >= cap) {
      return { outcome: 'rate_limited', objective_id: null, reason: `${recent} Linear cards filed in this workspace in the last hour (cap ${cap}, settings.linear_intake_max_cards_per_hour)`, changed: [] }
    }

    const info = db
      .prepare(
        `INSERT INTO objectives
           (model, title, description, agent_context, workspace, project, category, type, status, origin, dedupe_key, create_pr, skip_ai_review)
         VALUES (?, ?, ?, ?, ?, ?, 'development', 'task', 'queue', ?, ?, 1, 0)`,
      )
      .run(
        defaultModelIdIn(db), issue.title.slice(0, 200), buildCardDescription(issue), opts.agentContext, workspace, route.project,
        LINEAR_ORIGIN, dedupeKeyFor(workspace, issue.id),
      )
    const objectiveId = Number(info.lastInsertRowid)
    db.prepare('UPDATE linear_issues SET objective_id = ? WHERE workspace = ? AND issue_id = ?').run(objectiveId, workspace, issue.id)
    logCardLine(db, objectiveId, `Filed from Linear issue ${issue.identifier} when it moved to ${route.start_state}.`, { kind: 'linear_issue_filed', issue: issue.identifier })
    const changed = recomputeLinearHolds(db, workspace)
    return { outcome: 'filed', objective_id: objectiveId, changed: changed.includes(objectiveId) ? changed : [objectiveId, ...changed] }
  })
  return tx()
}

/**
 * Set or clear the hold on every queued Linear card in the workspace. A blocker
 * counts as done when Linear says so (completed or canceled) or when its own
 * card is done. Holds a person wrote (not starting with "Linear: ") are left
 * alone. Returns the ids of cards whose hold changed.
 */
export function recomputeLinearHolds(db: Database.Database, workspace: string): number[] {
  const rows = db
    .prepare(
      `SELECT o.id, o.queue_hold, li.has_hold, li.blockers_json
         FROM objectives o JOIN linear_issues li ON li.objective_id = o.id AND li.workspace = o.workspace
        WHERE o.workspace = ? AND o.origin = '${LINEAR_ORIGIN}' AND o.status = 'queue' AND o.deleted_at IS NULL`,
    )
    .all(workspace) as Array<{ id: number; queue_hold: string | null; has_hold: number; blockers_json: string }>
  if (rows.length === 0) return []

  const stateOf = db.prepare('SELECT li.state_type, o.status AS card_status FROM linear_issues li LEFT JOIN objectives o ON o.id = li.objective_id WHERE li.workspace = ? AND li.issue_id = ?')
  const changed: number[] = []
  for (const row of rows) {
    const current = row.queue_hold && row.queue_hold.trim() ? row.queue_hold : null
    if (current && !current.startsWith(HOLD_PREFIX)) continue

    let blockers: LinearBlocker[] = []
    try { blockers = JSON.parse(row.blockers_json) as LinearBlocker[] } catch { blockers = [] }
    const waiting = blockers.filter(b => {
      const seen = stateOf.get(workspace, b.id) as { state_type: string | null; card_status: string | null } | undefined
      const stateType = seen?.state_type ?? b.stateType
      if (stateType && DONE_STATE_TYPES.has(stateType)) return false
      if (seen?.card_status === 'done') return false
      return true
    })

    let next: string | null = null
    if (row.has_hold) next = `${HOLD_PREFIX}the issue has the hold label`
    else if (waiting.length) next = `${HOLD_PREFIX}waiting on ${waiting.map(b => b.identifier).join(', ')}`
    if (next !== current) {
      db.prepare('UPDATE objectives SET queue_hold = ? WHERE id = ?').run(next, row.id)
      changed.push(row.id)
    }
  }
  return changed
}

function logCardLine(db: Database.Database, objectiveId: number, title: string, metadata: Record<string, unknown>): void {
  const card = db.prepare('SELECT project, workspace FROM objectives WHERE id = ?').get(objectiveId) as { project: string | null; workspace: string } | undefined
  db.prepare(
    "INSERT INTO activity_log (project, workspace, objective_id, event_type, title, metadata) VALUES (?, ?, ?, 'milestone', ?, ?)",
  ).run(card?.project || card?.workspace || 'linear', card?.workspace ?? 'general', objectiveId, title, JSON.stringify(metadata))
}
