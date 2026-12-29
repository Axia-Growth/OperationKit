/**
 * Needs-secret: a worker blocked on a missing credential says so on the card,
 * by NAME, instead of burying "paste the token" in prose (obj 718944). obj
 * 719065 turns that into an in-chat secret request with a scope, an owner
 * "+ Add secret", and an agent relay path:
 *
 *   POST   /api/objectives/:id/request-secret        {name, reason, scope?}   (worker: the request_secret event)
 *   POST   /api/objectives/:id/needs-secret          {secrets:[{name, reason, scope?}]}
 *   DELETE /api/objectives/:id/needs-secret/:name    (withdraw; also DELETE …/request-secret/:name)
 *   GET    /api/objectives/:id/needs-secret          (what is still pending; names + reasons)
 *   POST   /api/objectives/:id/needs-secret/fill     {name, value, scope?}    (owner popup)
 *   POST   /api/objectives/:id/secrets               {name, value, scope?}    (owner "+ Add secret", no request)
 *   GET    /api/objectives/:id/secret-requests                                 (board:read)
 *   POST   /api/objectives/:id/secret-requests/:request_id/upload-token {scope?} (agent key + board:secrets_request)
 *
 * Raise / clear: the worker's own CC_SESSION_TOKEN (scoped to THIS card) or any
 * caller requireOwnership accepts. Fill / add: ONLY a cookie-authenticated
 * human — an admin, or the card's owner for a scope they may write in Settings
 * — never an agent key, a Bearer JWT, or a session token. Agents relay a value
 * only through a one-time upload token (routes/secret-upload.ts). Every write
 * goes through services/secret-requests.ts → the existing native store. No
 * response, log line or activity row carries the value.
 *
 * Gated by settings.session_secret_access ('1'); off → 404, as if absent.
 */
import { Router, type NextFunction, type Response } from 'express'
import type { NeedsSecretItem, Objective, SecretRequestScope } from '@operationkit/shared'
import { maskedTail, normalizeSecretEntry, secretEntryStoreName } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { isBrowserPerson, requireAuth, requireBrowserAdmin, type AuthRequest } from '../middleware/auth.js'
import { parseNeedsSecret, requireOwnership } from '../services/objectives-helpers.js'
import { logActivity } from '../services/activity-log.js'
import { canAccessScope } from './secrets.js'
import {
  SESSION_SECRET_ACCESS_FLAG,
  sessionTokenFromHeaders,
  verifySessionToken,
} from '../lib/session-trust.js'
import { readFlag } from '../lib/settings.js'
import {
  SECRET_NAME_RE,
  fulfilSecret,
  listOpenSecretRequests,
  mintUploadToken,
  parseRequestId,
  parseRequestScope,
  requestIdFor,
  saveNeedsSecret,
  storeScopeFor,
  UPLOAD_TOKEN_TTL_MS,
} from '../services/secret-requests.js'
import { resolveWriteWorkspace } from '../services/workspaces.js'
import { resolvePublicBaseUrl } from '../lib/public-url.js'
import { sessionTokenRequestRefusal } from '../lib/session-token-guard.js'
import { visibilityClause } from '../lib/agent-control.js'
import { triageSecretRequest } from '../services/full-auto.js'
import { attachCardToGap, cardAllowlistSubject, cardHoldsSecret, secretGap, secretRequestState, secretSavedForCard } from '../services/card-access-preflight.js'
import { addAllowlistEntry, removeAllowlistEntry } from '../services/secret-env-policy.js'
import { sweepSatisfiedSecretRequests } from '../services/secret-request-sweep.js'
import { withdrawSecretRequests } from '../services/secret-request-withdraw.js'
import { heldAliasFor } from '../services/secret-aliases.js'

export { SECRET_NAME_RE }

const router = Router()

const REASON_MAX = 200
const INSTRUCTIONS_MAX = 500
const MAX_ITEMS = 10

interface NeedsSecretRequest extends AuthRequest {
  /** Set when the caller is the card's own worker (CC_SESSION_TOKEN). */
  sessionObjectiveId?: number
}

function flagOn(_req: AuthRequest, res: Response, next: NextFunction): void {
  if (!readFlag(getDb, SESSION_SECRET_ACCESS_FLAG)) {
    res.status(404).json({ error: 'Not found' })
    return
  }
  next()
}

/** Session token for THIS card, else normal auth + ownership. */
function workerOrOwner(req: NeedsSecretRequest, res: Response, next: NextFunction): void {
  gate(req, res, next, true)
}

/** The same gate for a read: a reviewer's read-only token may look, never change. */
function workerOrOwnerRead(req: NeedsSecretRequest, res: Response, next: NextFunction): void {
  gate(req, res, next, false)
}

function gate(req: NeedsSecretRequest, res: Response, next: NextFunction, write: boolean): void {
  const token = sessionTokenFromHeaders(req.headers)
  if (token) {
    const claims = verifySessionToken(token)
    if (!claims || claims.objectiveId !== Number(req.params.id)) {
      res.status(403).json({ error: 'Session token is not valid for this objective' })
      return
    }
    // Audit F4: every route behind this gate writes (raise / request / clear),
    // so an off-box replay and a reviewer's read-only token are refused.
    const refusal = sessionTokenRequestRefusal(req, claims, { write })
    if (refusal) {
      res.status(refusal.status).json({ error: refusal.error, code: refusal.code })
      return
    }
    req.sessionObjectiveId = claims.objectiveId
    next()
    return
  }
  void requireAuth(req, res, () => {
    const objective = loadObjective(String(req.params.id))
    if (!objective) {
      res.status(404).json({ error: 'Objective not found' })
      return
    }
    const err = requireOwnership(req, objective)
    if (err) {
      res.status(403).json({ error: err })
      return
    }
    next()
  })
}

function loadObjective(id: string): Objective | undefined {
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined
}

function pending(objective: Objective): NeedsSecretItem[] {
  return parseNeedsSecret((objective as unknown as { needs_secret?: unknown }).needs_secret)
}

/** Pure merge: validate, dedupe by name (latest reason wins), cap. */
export function mergeNeedsSecret(
  current: NeedsSecretItem[],
  incoming: unknown,
  now = new Date().toISOString(),
): { items: NeedsSecretItem[]; added: string[] } | { error: string } {
  if (!Array.isArray(incoming) || incoming.length === 0) return { error: 'secrets must be a non-empty array of {name, reason}' }
  const byName = new Map(current.map(i => [i.name, i]))
  const added: string[] = []
  for (const raw of incoming) {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : ''
    const reason = typeof raw?.reason === 'string' ? raw.reason.trim().slice(0, REASON_MAX) : ''
    const instructions = typeof raw?.instructions === 'string' && raw.instructions.trim()
      ? raw.instructions.trim().slice(0, INSTRUCTIONS_MAX)
      : undefined
    if (!SECRET_NAME_RE.test(name)) return { error: `Invalid secret name '${name.slice(0, 64)}' — use UPPER_SNAKE_CASE (e.g. APIFY_API_TOKEN)` }
    if (!reason) return { error: `reason is required for ${name} (what it is for)` }
    let scope: SecretRequestScope | undefined
    if (raw?.scope !== undefined && raw?.scope !== null) {
      const parsed = parseRequestScope(raw.scope)
      if (!parsed) return { error: `scope for ${name} must be one of: workspace, global, workspace_user` }
      scope = parsed
    }
    // obj 902617: optional label / kind / fields — the same rules as the bot chat's request_secret.
    let form: Pick<NeedsSecretItem, 'kind' | 'label' | 'fields'> = {}
    if (raw?.kind !== undefined || raw?.label !== undefined || raw?.fields !== undefined) {
      const entry = normalizeSecretEntry({ name, description: reason, kind: raw?.kind, label: raw?.label, fields: raw?.fields })
      if ('error' in entry) return { error: `${name}: ${entry.error}` }
      form = { kind: entry.kind, label: entry.label, ...(entry.kind === 'login' ? { fields: entry.fields } : {}) }
    }
    byName.set(name, { name, reason, ...(instructions ? { instructions } : {}), requested_at: now, ...(scope ? { scope } : {}), ...form })
    added.push(name)
  }
  const items = [...byName.values()]
  if (items.length > MAX_ITEMS) return { error: `At most ${MAX_ITEMS} pending secrets per card` }
  return { items, added }
}

function safeCall<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch {
    return null
  }
}

function raise(req: NeedsSecretRequest, res: Response, incoming: unknown, opts: { notAlias?: boolean } = {}): void {
  const objective = loadObjective(String(req.params.id))
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  let merged = mergeNeedsSecret(pending(objective), incoming)
  if ('error' in merged) {
    res.status(400).json({ error: merged.error })
    return
  }

  // obj 901865 — Full Auto: when it is on for the bot working this card in the
  // card's workspace, a name this card already holds is answered here instead
  // of becoming an owner prompt. Off = everything asks, as before. A hard-stop
  // name (bank / payment, DNS / Cloudflare) always asks.
  const holds = cardHoldsSecret(objective)
  const triage = triageSecretRequest(getDb(), objective, resolveWriteWorkspace(objective.workspace), merged.added, holds)
  // obj 902836 — a name this card's session already holds is never asked again,
  // Full Auto or not: the value is in its environment (or the broker) already.
  const heldAnyway = merged.added.filter(n => !triage.available.includes(n) && safeCall(() => holds(n)))
  const fullAutoAvailable = triage.available.length > 0
  if (heldAnyway.length) triage.available.push(...heldAnyway)
  // obj 902882 — a name that is not saved, while this card holds a near name
  // (GHL_PIT vs GHL_PIT_TOKEN, GROK_SESSION_COOKIE vs SSO), is not an owner ask
  // either: the worker is told to use the held name. `not_alias: true` (it really
  // is a different credential) asks as before.
  const aliased: Array<{ name: string; use: string }> = []
  if (!opts.notAlias) {
    for (const name of merged.added) {
      if (triage.available.includes(name)) continue
      const st = safeCall(() => secretRequestState(objective, name, holds))
      if (st?.state === 'alias' && st.alias) aliased.push({ name, use: st.alias })
    }
  }
  if (aliased.length) {
    const skip = new Set(aliased.map(a => a.name))
    const before = new Set(pending(objective).map(i => i.name))
    merged = { items: merged.items.filter(i => !skip.has(i.name) || before.has(i.name)), added: merged.added.filter(n => !skip.has(n)) }
    logActivity({
      project: objective.project || 'operationkit',
      workspace: objective.workspace,
      objective_id: objective.id,
      event_type: 'decision',
      title: `${aliased.map(a => `${a.name} is saved as ${a.use}`).join('; ')}; the owner was not asked`,
      metadata: { kind: 'secret_request_alias', aliases: aliased, raised_by: req.sessionObjectiveId ? 'worker' : req.user?.username ?? null },
    })
  }
  const useInstead = aliased.length
    ? {
        use_instead: aliased,
        alias_message:
          `${aliased.map(a => `${a.name} is saved as ${a.use}`).join('; ')}. Use ${aliased.length === 1 ? 'that name' : 'those names'} ($NAME, or {{secret:NAME}} through the broker); the owner was NOT asked. ` +
          'If it really is a different credential, send the request again with "not_alias": true.',
      }
    : {}
  if (aliased.length && merged.added.length === 0 && triage.available.length === 0) {
    res.json({ needs_secret: pending(objective), request_ids: [], ...useInstead, message: useInstead.alias_message })
    return
  }
  // A name SAVED for the workspace that this agent may not hold is not a new
  // paste for the owner either: it joins the ONE access decision for that gap.
  const policy: Array<{ name: string; decision_id: number | null; alias?: string }> = []
  for (const name of merged.added) {
    if (triage.available.includes(name)) continue
    const gap = safeCall(() => secretGap(objective, name))
    if (!gap || gap.item !== 'secret_policy') continue
    try {
      const a = attachCardToGap(getDb(), objective, gap)
      const alias = heldAliasFor(name, holds)
      policy.push({ name, decision_id: a.decisionId, ...(alias ? { alias } : {}) })
    } catch (err) {
      console.warn(`[needs-secret] policy gap for ${name} on card #${objective.id} not recorded:`, (err as Error).message.slice(0, 160))
    }
  }
  if (policy.length) {
    const skip = new Set(policy.map(p => p.name))
    const before = new Set(pending(objective).map(i => i.name))
    merged = { items: merged.items.filter(i => !skip.has(i.name) || before.has(i.name)), added: merged.added.filter(n => !skip.has(n)) }
  }
  if (policy.length && merged.added.length === 0 && triage.available.length === 0) {
    res.json({
      needs_secret: pending(objective),
      request_ids: [],
      saved_not_allowed: policy,
      ...useInstead,
      message:
        `${policy.map(p => p.name).join(', ')} ${policy.length === 1 ? 'is' : 'are'} already saved for this workspace, but this card's agent is not allowed to hold ${policy.length === 1 ? 'it' : 'them'}. ` +
        `The owner was NOT asked to paste ${policy.length === 1 ? 'it' : 'them'} again; this waits on ONE access decision (${policy.map(p => (p.decision_id != null ? `#${p.decision_id}` : 'pending')).join(', ')}) shared by every card with the same gap. Carry on with work that does not need ${policy.length === 1 ? 'it' : 'them'}.`,
    })
    return
  }
  if (triage.available.length) {
    const skip = new Set(triage.available)
    const before = new Set(pending(objective).map(i => i.name))
    merged = {
      items: merged.items.filter(i => !skip.has(i.name) || before.has(i.name)),
      added: merged.added.filter(n => !skip.has(n)),
    }
    logActivity({
      project: objective.project || 'operationkit',
      workspace: objective.workspace,
      objective_id: objective.id,
      event_type: 'decision',
      title: `${fullAutoAvailable ? 'Full Auto: ' : ''}${triage.available.join(', ')} already available; the owner was not asked`,
      metadata: { kind: fullAutoAvailable ? 'full_auto_secret_available' : 'secret_already_held', names: triage.available, raised_by: req.sessionObjectiveId ? 'worker' : req.user?.username ?? null },
    })
  }
  if (triage.available.length && merged.added.length === 0) {
    res.json({
      needs_secret: pending(objective),
      request_ids: [],
      already_available: triage.available,
      ...(fullAutoAvailable ? { full_auto: true } : {}),
      ...useInstead,
      message:
        `${fullAutoAvailable ? "Full Auto is on for this card's bot: " : ''}${triage.available.join(', ')} ${triage.available.length === 1 ? 'is' : 'are'} already in this card's vault scope, so the owner was not asked. ` +
        'Use it by name ($NAME). If it is not in your environment yet, it was saved after your session started: use {{secret:NAME}} through the secrets broker now; it is in your environment on your next resume.',
    })
    return
  }
  const updated = saveNeedsSecret(objective.id, merged.items)
  logActivity({
    project: objective.project || 'operationkit',
    workspace: objective.workspace,
    objective_id: objective.id,
    event_type: 'blocker',
    title: `Needs secret: ${merged.added.join(', ')}`,
    detail: merged.items.filter(i => merged.added.includes(i.name)).map(i => `${i.name} — ${i.reason}`).join('; '),
    metadata: { needs_secret: merged.added, raised_by: req.sessionObjectiveId ? 'worker' : req.user?.username ?? null },
  })
  res.json({
    needs_secret: updated.needs_secret,
    request_ids: merged.added.map(n => requestIdFor(objective.id, n)),
    ...(triage.available.length ? { already_available: triage.available, ...(fullAutoAvailable ? { full_auto: true } : {}) } : {}),
    ...(policy.length ? { saved_not_allowed: policy } : {}),
    ...useInstead,
  })
}

// POST /api/objectives/:id/needs-secret  {secrets:[{name, reason, scope?}]}
router.post('/:id/needs-secret', flagOn, workerOrOwner, (req: NeedsSecretRequest, res) => {
  raise(req, res, req.body?.secrets, { notAlias: req.body?.not_alias === true })
})

// POST /api/objectives/:id/request-secret  {name, reason, scope?} — the worker's
// structured request_secret event (obj 719065): one secret, one call.
router.post('/:id/request-secret', flagOn, workerOrOwner, (req: NeedsSecretRequest, res) => {
  const b = req.body ?? {}
  raise(req, res, [{ name: b.name, reason: b.reason ?? b.description, instructions: b.instructions, scope: b.scope, kind: b.kind, label: b.label, fields: b.fields }], { notAlias: b.not_alias === true })
})

// DELETE /api/objectives/:id/needs-secret/:name — withdraw a pending request that is
// no longer needed (obj 902874). The card's own worker (session token), the card
// owner or an admin. Exact name only; no secret is read or changed. A worker is
// told to POST `request-secret`, so the same verb on that path withdraws too:
// before, `DELETE …/request-secret/NAME` fell through to the login-only board
// router and came back 401 "Authentication required" (card #902681).
function withdraw(req: NeedsSecretRequest, res: Response): void {
  const objective = loadObjective(String(req.params.id))
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const name = String(req.params.name ?? '').trim()
  if (!SECRET_NAME_RE.test(name)) {
    res.status(400).json({ error: 'name must be a secret NAME like ACME_API_KEY' })
    return
  }
  const actor = req.sessionObjectiveId ? 'worker' : req.user?.username ?? 'unknown'
  const out = withdrawSecretRequests(objective, [name], actor)
  res.json({ needs_secret: out.needs_secret, withdrawn: out.withdrawn })
}
router.delete('/:id/needs-secret/:name', flagOn, workerOrOwner, withdraw)
router.delete('/:id/request-secret/:name', flagOn, workerOrOwner, withdraw)

// GET /api/objectives/:id/needs-secret (also …/request-secret) — what is still
// pending on the card, so a worker can check before it withdraws. Names and
// reasons only; there is no value to return.
function listPending(req: NeedsSecretRequest, res: Response): void {
  const objective = loadObjective(String(req.params.id))
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  res.json({ needs_secret: pending(objective) })
}
router.get('/:id/needs-secret', flagOn, workerOrOwnerRead, listPending)
router.get('/:id/request-secret', flagOn, workerOrOwnerRead, listPending)

/**
 * Who may type a value in: a human signed in to the web UI (httpOnly cookie) —
 * an admin, or the card's owner for a scope Settings → Secrets would already
 * let them write. Agent keys, Bearer JWTs and session tokens never qualify.
 */
export function ownerWriteError(req: AuthRequest, objective: Objective, scope: SecretRequestScope): string | null {
  const denied = 'Only the owner or an admin, signed in to the web UI, can add a secret'
  if (!isBrowserPerson(req)) return denied
  if (req.user!.role === 'admin') return null
  if (requireOwnership(req, objective)) return denied
  const storeScope = storeScopeFor(scope, resolveWriteWorkspace(objective.workspace), req.user!.id)
  return canAccessScope(req.user!, storeScope) ? null : `You cannot write ${scope} secrets`
}

function ownerWrite(req: AuthRequest, res: Response, mode: 'fill' | 'add'): void {
  const objective = loadObjective(String(req.params.id))
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  const value = typeof req.body?.value === 'string' ? req.body.value : ''
  const items = pending(objective)
  // obj 902617: a login form answers with {values: {FIELD: value}}; each field is its own secret.
  const asked = items.find(i => i.name === name)
  let entries: Array<{ name: string; value: string }> | undefined
  if (asked?.kind === 'login' && asked.fields?.length) {
    const values = req.body?.values && typeof req.body.values === 'object' ? (req.body.values as Record<string, unknown>) : {}
    entries = []
    for (const f of asked.fields) {
      const v = typeof values[f.key] === 'string' ? (values[f.key] as string).trim() : ''
      if (!v) {
        if (f.optional) continue
        res.status(400).json({ error: `${f.label} is required` })
        return
      }
      entries.push({ name: secretEntryStoreName(name, 'login', f.key), value: v })
    }
  }
  const requestedScope = items.find(i => i.name === name)?.scope
  const scope = req.body?.scope === undefined ? (requestedScope ?? 'workspace') : parseRequestScope(req.body.scope)
  if (!scope) {
    res.status(400).json({ error: 'scope must be one of: workspace, global, workspace_user' })
    return
  }
  const denied = ownerWriteError(req, objective, scope)
  if (denied) {
    res.status(403).json({ error: denied })
    return
  }
  if (mode === 'fill' && !items.some(i => i.name === name)) {
    res.status(400).json({ error: `${name || 'name'} is not requested on this card` })
    return
  }
  const out = fulfilSecret({
    objective,
    name,
    value,
    scope,
    actorUserId: req.user!.id,
    actorLabel: req.user!.username,
    via: null,
    notifyUnrequested: mode === 'add' && req.body?.notify !== false,
    ...(entries ? { entries } : {}),
  })
  if (!out.ok) {
    res.status(out.status).json({ error: out.error })
    return
  }
  // obj 902617: the "Saved" bubble shows a masked tail of a token, never more.
  res.json({ ...out, tail: entries ? null : maskedTail(value) })
}

// POST /api/objectives/:id/needs-secret/fill  { name, value, scope? } — the popup.
router.post('/:id/needs-secret/fill', flagOn, requireAuth, (req: AuthRequest, res) => {
  ownerWrite(req, res, 'fill')
})

// POST /api/objectives/:id/secrets  { name, value, scope?, notify? } — "+ Add secret"
// from any card chat, with or without a pending request.
router.post('/:id/secrets', flagOn, requireAuth, (req: AuthRequest, res) => {
  ownerWrite(req, res, 'add')
})

// POST /api/objectives/:id/needs-secret/:name/allow — obj 902882. A pending name that
// is already SAVED for the card's workspace or owner, but the card's agent may not hold
// it, is not a "paste the value" ask: one admin click adds exactly ONE agent env allow
// row for this card's agent and name, then the sweep clears the request (on this card
// and on every other card the row now covers). The name may be pending on the card or
// on a decision's secret form; the admin-in-the-browser wall is the gate. An admin signed in in the browser only
// (agent key, Bearer token, card session = 403). No value is read, shown or logged.
router.post('/:id/needs-secret/:name/allow', flagOn, requireAuth, requireBrowserAdmin, (req: AuthRequest, res) => {
  const objective = loadObjective(String(req.params.id))
  if (!objective || (objective as Objective & { deleted_at?: string | null }).deleted_at) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const name = String(req.params.name ?? '')
  if (!SECRET_NAME_RE.test(name)) {
    res.status(400).json({ error: 'name must be an UPPER_SNAKE_CASE secret name' })
    return
  }
  const holdsNow = () => safeCall(() => cardHoldsSecret(objective)(name)) === true
  if (!holdsNow()) {
    if (!secretSavedForCard(objective, name)) {
      res.status(409).json({ error: `${name} is not saved for this card's workspace or owner, so there is nothing to allow. Save it once in the card's form.`, code: 'not_saved' })
      return
    }
    const subject = cardAllowlistSubject(objective)
    if (!subject) {
      res.status(409).json({ error: "This card's agent cannot be given a single allow entry. Use Settings → Secrets → Shared → Agent env access.", code: 'no_subject' })
      return
    }
    let added = false
    try {
      added = addAllowlistEntry('agent', subject, name, req.user!.id, 'needs_you_allow')
    } catch (err) {
      res.status(400).json({ error: (err as Error).message.slice(0, 200) })
      return
    }
    if (!holdsNow()) {
      // The bot's own pack denies this name: an allow row cannot widen it, so leave nothing behind.
      if (added) safeCall(() => removeAllowlistEntry('agent', subject, name, req.user!.id, 'needs_you_allow_undo'))
      res.status(409).json({ error: `${name} is blocked for this card's agent by its own secret list, so allowing it here would not help.`, code: 'pack_denies' })
      return
    }
    logActivity({
      project: objective.project || 'operationkit',
      workspace: objective.workspace,
      objective_id: objective.id,
      event_type: 'decision',
      title: `${req.user!.username} allowed agent ${subject} to use the saved ${name}`,
      metadata: { kind: 'secret_request_allowed', secret_name: name, subject, added, by: req.user!.username },
    })
    const swept = sweepSatisfiedSecretRequests(getDb())
    res.json({ ok: true, name, subject, added, cleared: swept.cleared, needs_secret: pending(loadObjective(String(objective.id))!) })
    return
  }
  // Already held (allowed a moment ago, or by another path): just let the sweep clear it.
  const swept = sweepSatisfiedSecretRequests(getDb())
  res.json({ ok: true, name, subject: null, added: false, cleared: swept.cleared, needs_secret: pending(loadObjective(String(objective.id))!) })
})

function controlUser(req: AuthRequest) {
  return { id: req.user!.id, role: req.user!.role, allowWorkspaces: req.agentKey?.workspaces ?? null }
}

function visibleToCaller(req: AuthRequest, id: number): boolean {
  const vis = visibilityClause(controlUser(req))
  if (!vis) return false
  return !!getDb()
    .prepare(`SELECT 1 FROM objectives o WHERE o.id = ? AND o.deleted_at IS NULL AND ${vis.sql}`)
    .get(id, ...vis.params)
}

// GET /api/objectives/:id/secret-requests — open requests on one card (names only).
router.get('/:id/secret-requests', flagOn, requireAuth, (req: AuthRequest, res) => {
  const id = Number(req.params.id)
  // Audit F4: a card the caller cannot see answers exactly like a missing one,
  // so this route is not an oracle for which card numbers exist.
  if (!Number.isInteger(id) || !visibleToCaller(req, id)) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  res.json({ objective_id: id, requests: listOpenSecretRequests(getDb(), controlUser(req), { objectiveId: id }) })
})

// POST /api/objectives/:id/secret-requests/:request_id/upload-token  { scope? }
// An outside managing agent relays ONE request: it gets a one-time, write-only
// upload token for exactly this card + NAME. Only agent keys holding
// board:secrets_request (the guard checks the scope; this re-checks the principal).
router.post('/:id/secret-requests/:requestId/upload-token', flagOn, requireAuth, (req: AuthRequest, res) => {
  const key = req.agentKey
  if (!key || !key.scopes.includes('board:secrets_request')) {
    res.status(403).json({ error: 'Only an agent key with board:secrets_request can relay a secret request', missing_scope: 'board:secrets_request' })
    return
  }
  const parsed = parseRequestId(req.params.requestId)
  if (!parsed || parsed.objectiveId !== Number(req.params.id)) {
    res.status(400).json({ error: 'request_id does not belong to this card' })
    return
  }
  const objective = loadObjective(String(parsed.objectiveId))
  if (!objective) {
    res.status(404).json({ error: 'Objective not found' })
    return
  }
  const visible = listOpenSecretRequests(getDb(), controlUser(req), { objectiveId: objective.id })
  const request = visible.find(r => r.name === parsed.name)
  if (!request) {
    res.status(409).json({ error: `${parsed.name} is not an open secret request on card #${objective.id}` })
    return
  }
  const scope = req.body?.scope === undefined ? request.scope : parseRequestScope(req.body.scope)
  if (!scope) {
    res.status(400).json({ error: 'scope must be one of: workspace, global, workspace_user' })
    return
  }
  const minted = mintUploadToken({
    objective,
    name: parsed.name,
    scope,
    agentKeyId: key.id,
    agentLabel: key.label,
    userId: req.user!.id,
  })
  if ('error' in minted) {
    res.status(minted.status).json({ error: minted.error })
    return
  }
  const base = resolvePublicBaseUrl()
  const uploadUrl = `${base}/api/secret-upload?name=${encodeURIComponent(parsed.name)}`
  res.json({
    request_id: request.request_id,
    name: parsed.name,
    scope,
    upload_url: uploadUrl,
    upload_token: minted.token,
    expires_at: minted.expires_at,
    ttl_seconds: UPLOAD_TOKEN_TTL_MS / 1000,
    single_use: true,
    // Alternative for a host that cannot run curl: send Operator the card; its popup takes the value.
    owner_link: `${base}/o/${objective.id}`,
    // Read the value from YOUR host's env var so it never enters a model context or a log.
    curl: `printf %s "$${parsed.name}" | curl -sS -X POST '${uploadUrl}' -H 'X-CC-Upload-Token: ${minted.token}' -H 'Content-Type: text/plain' --data-binary @-`,
  })
})

export default router
