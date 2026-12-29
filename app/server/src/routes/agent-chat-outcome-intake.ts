/**
 * Outcome-first intake routes (obj 901764). Mounted on the agent-chat router,
 * so every path is under /api/agent-chat and behind requireAuth.
 *
 *   GET    /outcome-proposals/:id           the proposal, the cards it filed, and the workspace's standing rules
 *   PUT    /outcome-proposals/:id           save the person's edits {proposal}
 *   POST   /outcome-proposals/:id/approve   {proposal?, file_anyway?} → file the cards and start the outcome card
 *   POST   /outcome-proposals/:id/discard
 *   PUT    /outcome-proposals/:id/filed     {proposal} → (obj 904926) change the cards a file-and-start breakdown already filed
 *   POST   /outcome-proposals/:id/stop      (obj 904926) cancel the cards a file-and-start breakdown started
 *   (obj 902671: a REPLY to a pending proposal is an ordinary chat message, POST /agents/:slug/messages
 *   with `proposal_reply: {id, proposal}`; the bot revises the same row with revise_proposed_outcome.)
 *   GET    /outcome-rules?workspace=        standing outcome rules for a workspace
 *   POST   /outcome-rules                   {workspace, text, applies_to, why, revisit?} → save one (why required for a new rule, obj 902361)
 *   POST   /outcome-rules/:id/renew         a person renews a rule that ends (obj 904956)
 *   DELETE /outcome-rules/:id               remove one (soft delete)
 *
 * A proposal belongs to the person who was chatting; only they see or change
 * it, and approve / edit / discard need their signed-in BROWSER (a cookie
 * session) — never an API key or a bot. Approval files the cards through the
 * bot's own create path (`createCard`) and starts the outcome card with the
 * board's own Start (`runStatusChange`), so every rail those have applies.
 */
import { Router, type Response } from 'express'
import { isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { userHasWorkspace } from '../middleware/workspace.js'
import {
  activeRules,
  addRule,
  approveProposal,
  discardProposal,
  editFiledProposal,
  EDITABLE_FILED_STATUSES,
  getProposal,
  getRule,
  listRules,
  removeRule,
  renewOutcomeRule,
  stopFiledProposal,
  updateProposal,
  type ProposalRow,
} from '../services/outcome-intake.js'
import { findAgent } from '../services/agent-chat/engine.js'
import { agentHasTool, createCard, ToolUseError, type ToolContext } from '../services/agent-chat/tools.js'
import { runStatusChange } from '../services/objectives-status-service.js'
import type { AgentLevel } from '../services/agent-chat/agent-access.js'
import { callerMayUseAgent } from './agent-chat-access.js'
import { FILE_AND_START_MODE } from '../../../shared/outcome-intake.js'
import { hostFullAccessHost } from '../services/agent-chat/full-access-tools.js'
import { logActivity } from '../services/activity-log.js'

const router: Router = Router()

type Db = Parameters<typeof getProposal>[0]
const db = (): Db => getDb() as unknown as Db

function idParam(req: AuthRequest): number | null {
  const n = Number(req.params.id)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * The caller's own proposal, or the response is already sent. Someone else's reads exactly like a missing one.
 * Multiplayer agents (card #903033): the caller must also still hold `min` on the proposal's agent (viewer to
 * read, member to edit / discard / approve), so a removed member, a non-member or a viewer gets the same 404.
 * Switch off: agentLevel is 'owner' for everyone, so this is the old own-row check.
 */
function ownProposal(req: AuthRequest, res: Response, min: AgentLevel = 'member'): ProposalRow | null {
  const id = idParam(req)
  const row = id ? getProposal(db(), id) : null
  if (!row || row.user_id !== req.user?.id || !callerMayUseAgent(req, row.agent_slug, min)) {
    res.status(404).json({ error: 'Proposal not found' })
    return null
  }
  return row
}

function canReadWorkspace(req: AuthRequest, workspace: string): boolean {
  if (!req.user) return false
  return req.user.role === 'admin' || userHasWorkspace(req.user.id, workspace)
}

/** What the panel needs: the proposal, what it filed, and the standing rules that will apply. */
function view(req: AuthRequest, row: ProposalRow) {
  const ids = [row.card_id, ...row.child_ids].filter((n): n is number => typeof n === 'number')
  const cards = ids.length
    ? (getDb().prepare(`SELECT id, title, status FROM objectives WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number; title: string; status: string }[])
    : []
  const order = new Map(ids.map((id, i) => [id, i]))
  cards.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  const filedOpen = row.status === 'approved' && row.start_mode === FILE_AND_START_MODE && cards.some(c => EDITABLE_FILED_STATUSES.includes(c.status))
  return {
    id: row.id,
    status: row.status,
    workspace: row.workspace,
    agent_slug: row.agent_slug,
    proposal: row.proposal,
    card_id: row.card_id,
    child_ids: row.child_ids,
    start_note: row.start_note,
    created_at: row.created_at,
    decided_at: row.decided_at,
    // obj 902671: the chat lane it lives in (a reply goes there) and whether the bot revised it after a reply.
    thread_id: row.thread_id,
    revised: row.revised_at ? { at: row.revised_at, count: row.revision_count ?? 1, note: row.revision_note } : null,
    cards,
    // Only rules that still apply can be frozen into these cards (an ended rule is on the rule list, not here).
    rules: activeRules(db(), row.workspace),
    // obj 904956: ended rules are shown separately, never hidden; only a person in the browser may renew.
    ended_rules: listRules(db(), row.workspace).filter(r => r.ended),
    can_renew: isBrowserPerson(req),
    can_edit: row.status === 'pending' && isBrowserPerson(req),
    can_reply: row.status === 'pending' && isBrowserPerson(req),
    // obj 904926: filed and started from the first message, with no click. The person may still edit or stop it.
    start_mode: row.start_mode,
    edited: row.edited_at ? { at: row.edited_at, count: row.edit_count ?? 1 } : null,
    stopped: row.stopped_at ? { at: row.stopped_at } : null,
    can_change_filed: filedOpen && !row.stopped_at && isBrowserPerson(req),
    can_stop: filedOpen && isBrowserPerson(req),
  }
}

router.get('/outcome-proposals/:id', (req: AuthRequest, res) => {
  const row = ownProposal(req, res, 'viewer')
  if (!row) return
  res.json(view(req, row))
})

router.put('/outcome-proposals/:id', (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can edit this breakdown' })
    return
  }
  const row = ownProposal(req, res)
  if (!row) return
  const out = updateProposal(db(), row.id, (req.body ?? {}).proposal)
  if (!out.ok) {
    res.status(out.code === 'invalid' ? 400 : out.code === 'not_found' ? 404 : 409).json({ error: out.error, errors: out.errors })
    return
  }
  res.json(view(req, out.row))
})

router.post('/outcome-proposals/:id/discard', (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can discard this breakdown' })
    return
  }
  const row = ownProposal(req, res)
  if (!row) return
  const out = discardProposal(db(), row.id)
  if (!out.ok) {
    res.status(out.code === 'not_found' ? 404 : 409).json({ error: out.error })
    return
  }
  res.json(view(req, out.row))
})

router.post('/outcome-proposals/:id/approve', async (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can approve this breakdown. A bot or an API key never approves its own proposal.' })
    return
  }
  const row = ownProposal(req, res)
  if (!row) return
  // The cards are the bot's cards: filed as it, through its own create path.
  const agent = findAgent(row.agent_slug)
  if (!agent || !agentHasTool(agent, 'create_objective')) {
    res.status(409).json({ error: `The bot that proposed this (${row.agent_slug}) can no longer file cards, so nothing was filed.` })
    return
  }
  const user = req.user!
  const ctx: ToolContext = {
    userId: user.id,
    username: user.username,
    workspace: row.workspace,
    agent,
    kbRoot: '',
    connectors: { mail: null, calendar: null },
  }
  const body = (req.body ?? {}) as { proposal?: unknown; file_anyway?: unknown }
  const out = await approveProposal(
    db(),
    row.id,
    body.proposal,
    { userId: user.id, fileAnyway: body.file_anyway === true },
    {
      approvedBy: user.username,
      fileCard: input => {
        // obj 902704: outcome-intake decides the loop for these cards itself
        // (approveProposal / linkProposalLoop), so createCard must not also auto-open one.
        const r = createCard(ctx, input.title, input.description, row.workspace, input.parentId ?? undefined, {
          idempotencyKey: input.idempotencyKey,
          fileAnyway: input.fileAnyway,
          doneWhen: input.doneWhen,
          stopConditions: input.stopConditions,
          skipAutoLoop: true,
        })
        return r.filed ? { filed: true, id: r.id, reused: r.reused } : { filed: false, duplicate: r.duplicate }
      },
      startCard: async id => {
        // The board's own Start: the session cap, the duplicate-start guard and every
        // other gate apply exactly as they do to a click on the card.
        const r = await runStatusChange(req, id, 'working', { actor: 'user', pathway: 'outcome-intake-approve', humanTerminal: true })
        const b = (r.body ?? {}) as { status?: string; error?: string }
        if (r.code === 200) return { ok: true, status: b.status }
        return { ok: false, reason: b.error ?? `start refused (${r.code})` }
      },
    },
  )
  if (!out.ok) {
    const code = out.code === 'invalid' || out.code === 'refused' ? 400 : out.code === 'not_found' ? 404 : 409
    res.status(code).json({ error: out.error, code: out.code, errors: out.errors, duplicate: out.duplicate })
    return
  }
  // Say it in the chat lane the proposal came from, so the bot (and the person
  // scrolling back) sees what was filed. A plain assistant line, never a turn.
  try {
    const ids = [out.cardId, ...out.childIds].map(n => `#${n}`).join(', ')
    const loopLine = out.loopRef ? ` Linked to loop ${out.loopRef}.` : ''
    getDb()
      .prepare('INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta, thread_id) VALUES (?, ?, \'assistant\', ?, ?, ?)')
      .run(
        user.id,
        row.agent_slug,
        `You approved the breakdown "${row.proposal.card.title}". Filed ${ids}. ${out.startNote}${loopLine}`,
        JSON.stringify({ kind: 'outcome_approved', outcome_proposal_id: row.id, objective_id: out.cardId, loop_id: out.loopId }),
        row.thread_id,
      )
  } catch (err) {
    console.warn('[outcome-intake] could not post the approval line:', err instanceof Error ? err.message : String(err))
  }
  res.json({ ...view(req, out.row), started: out.started, loop_id: out.loopId, loop_ref: out.loopRef })
})

// ── after file-and-start: edit and stop (obj 904926) ──

/** Tell a card that is already running that its brief changed. Tests replace it; a failure never undoes the edit. */
export const filedCardHost = { messageCard: hostFullAccessHost.messageCard }

router.put('/outcome-proposals/:id/filed', async (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can change this filed work' })
    return
  }
  const row = ownProposal(req, res)
  if (!row) return
  const user = req.user!
  const before = new Map((view(req, row).cards).map(c => [c.id, c.status]))
  const out = editFiledProposal(db(), row.id, (req.body ?? {}).proposal, { userId: user.id, username: user.username })
  if (!out.ok) {
    res.status(out.code === 'invalid' ? 400 : out.code === 'not_found' ? 404 : 409).json({ error: out.error, code: out.code, errors: out.errors })
    return
  }
  // A card whose session is already running read the old brief at its start: tell it, the way a person's card message does.
  const told: number[] = []
  for (const id of out.changed) {
    if (before.get(id) !== 'working') continue
    try {
      const r = await filedCardHost.messageCard(id, editedCardMessage(user.username, out.row, id))
      if (r.ok) told.push(id)
    } catch (err) {
      console.warn('[outcome-intake] could not tell card', id, 'about the edit:', err instanceof Error ? err.message : String(err))
    }
  }
  const ids = out.changed.map(n => `#${n}`).join(', ')
  const skipped = out.skipped.length ? ` Not changed: ${out.skipped.map(c => `#${c.id} (${c.status})`).join(', ')}.` : ''
  try {
    logActivity({
      project: 'operationkit',
      workspace: row.workspace,
      objective_id: row.card_id,
      event_type: 'decision',
      title: `${user.username} edited ${ids} from the chat breakdown after it was filed and started`,
      metadata: { kind: 'outcome_filed_edit', outcome_proposal_id: row.id, changed: out.changed, skipped: out.skipped, actor_user_id: user.id },
    })
  } catch { /* the feed never decides the edit */ }
  postLine(user.id, row, `You edited the filed work "${out.row.proposal.card.title}". Updated ${ids}.${skipped}`, { kind: 'outcome_filed_edited', outcome_proposal_id: row.id, objective_id: row.card_id })
  res.json({ ...view(req, out.row), changed: out.changed, skipped: out.skipped, told })
})

router.post('/outcome-proposals/:id/stop', async (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only the person, signed in to the app, can stop this work' })
    return
  }
  const row = ownProposal(req, res)
  if (!row) return
  const user = req.user!
  const out = await stopFiledProposal(db(), row.id, { userId: user.id }, {
    // The board's own cancel: session teardown, the child cascade and the audit row (actor: the person).
    stopCard: async id => {
      const r = await runStatusChange(req, id, 'cancelled', { actor: `user:${user.username}`, pathway: 'outcome-intake-stop', humanTerminal: true })
      const b = (r.body ?? {}) as { status?: string; error?: string }
      if (r.code === 200) return { ok: true, status: b.status }
      return { ok: false, reason: b.error ?? `cancel refused (${r.code})` }
    },
  })
  if (!out.ok) {
    res.status(out.code === 'not_found' ? 404 : 409).json({ error: out.error, code: out.code })
    return
  }
  const stopped = out.stopped.map(n => `#${n}`).join(', ')
  const left = out.left.length ? ` Left as they are: ${out.left.map(c => `#${c.id} (${c.status})`).join(', ')}.` : ''
  const failed = out.failed.length ? ` Could not stop: ${out.failed.map(c => `#${c.id} (${c.reason})`).join('; ')}.` : ''
  if (out.stopped.length > 0) {
    try {
      logActivity({
        project: 'operationkit',
        workspace: row.workspace,
        objective_id: row.card_id,
        event_type: 'decision',
        title: `${user.username} stopped ${stopped} from the chat breakdown`,
        metadata: { kind: 'outcome_filed_stop', outcome_proposal_id: row.id, stopped: out.stopped, left: out.left, failed: out.failed, actor_user_id: user.id },
      })
    } catch { /* the feed never decides the stop */ }
  }
  postLine(
    user.id,
    row,
    out.stopped.length > 0 ? `You stopped "${row.proposal.card.title}". Cancelled ${stopped}.${left}${failed}` : `Nothing was stopped for "${row.proposal.card.title}".${left}${failed}`,
    { kind: 'outcome_filed_stopped', outcome_proposal_id: row.id, objective_id: row.card_id },
  )
  res.status(out.failed.length > 0 ? 207 : 200).json({ ...view(req, out.row), stopped_ids: out.stopped, left: out.left, failed: out.failed })
})

/** What a running card is told after the person edited it from the chat: the current bar, so it need not guess what changed. */
function editedCardMessage(username: string, row: ProposalRow, cardId: number): string {
  const i = row.child_ids.indexOf(cardId)
  const c = i >= 0 ? row.proposal.children[i] : row.proposal.card
  return [
    `${username} edited this card from the chat after it started. Work to the current version below; where it differs from what you were given at the start, this wins.`,
    `Title: ${c.title}`,
    `Brief: ${c.brief}`,
    `Done when: ${c.done_when}`,
    'Acceptance criteria:',
    ...c.criteria.map(x => `- ${x.criterion}`),
    ...(c.stop_conditions.length ? ['Stop and report if:', ...c.stop_conditions.map(x => `- ${x}`)] : []),
    'Standing rules already on this card still apply. This edit changes the brief only: it approves no merge, deploy or decision.',
  ].join('\n')
}

/** One plain assistant line in the chat lane the proposal came from, so the bot and the person scrolling back see what happened. Never a turn. */
function postLine(userId: number, row: ProposalRow, content: string, meta: Record<string, unknown>): void {
  try {
    getDb()
      .prepare('INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta, thread_id) VALUES (?, ?, \'assistant\', ?, ?, ?)')
      .run(userId, row.agent_slug, content, JSON.stringify(meta), row.thread_id)
  } catch (err) {
    console.warn('[outcome-intake] could not post the chat line:', err instanceof Error ? err.message : String(err))
  }
}

// ── standing rules ──

router.get('/outcome-rules', (req: AuthRequest, res) => {
  const ws = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : ''
  if (!ws) {
    res.status(400).json({ error: 'workspace is required' })
    return
  }
  if (!canReadWorkspace(req, ws)) {
    res.status(403).json({ error: 'You are not a member of that workspace' })
    return
  }
  res.json({ workspace: ws, rules: listRules(db(), ws) })
})

router.post('/outcome-rules', (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only a person, signed in to the app, can save a standing rule' })
    return
  }
  const b = (req.body ?? {}) as { workspace?: unknown; text?: unknown; applies_to?: unknown; why?: unknown; revisit?: unknown }
  const ws = typeof b.workspace === 'string' ? b.workspace.trim() : ''
  if (!ws || !canReadWorkspace(req, ws)) {
    res.status(403).json({ error: 'You are not a member of that workspace' })
    return
  }
  // The app's save path: a NEW rule must say why (an existing rule with the same words is returned as is).
  const out = addRule(db(), { workspace: ws, text: b.text, appliesTo: b.applies_to, why: b.why, revisit: b.revisit, requireWhy: true, userId: req.user!.id })
  if (!out.ok) {
    res.status(400).json({ error: out.error, ...(out.code ? { code: out.code } : {}) })
    return
  }
  res.status(out.existing ? 200 : 201).json({ rule: out.rule, existing: out.existing, rules: listRules(db(), ws) })
})

/**
 * obj 904956: renew a rule that ends (one no person saved). Only a person signed in
 * to the app can: an agent key, a session token or a relayed message is refused here,
 * for its own rule or anyone's. The rule keeps its author; the renewer is recorded.
 */
router.post('/outcome-rules/:id/renew', (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only a person, signed in to the app, can renew a rule' })
    return
  }
  const id = Number(req.params.id)
  const rule = id ? getRule(db(), id) : null
  if (!rule || rule.deleted_at || !canReadWorkspace(req, rule.workspace)) {
    res.status(404).json({ error: 'Rule not found' })
    return
  }
  const out = renewOutcomeRule(db(), { id: rule.id, userId: req.user!.id })
  if (!out.ok) {
    res.status(out.code === 'not_found' ? 404 : 400).json({ error: out.error, code: out.code })
    return
  }
  res.json({ ok: true, rule: out.rule, rules: listRules(db(), rule.workspace) })
})

router.delete('/outcome-rules/:id', (req: AuthRequest, res) => {
  if (!isBrowserPerson(req)) {
    res.status(403).json({ error: 'Only a person, signed in to the app, can remove a standing rule' })
    return
  }
  const id = idParam(req)
  const rule = id ? getRule(db(), id) : null
  if (!rule || rule.deleted_at || !canReadWorkspace(req, rule.workspace)) {
    res.status(404).json({ error: 'Rule not found' })
    return
  }
  // A rule shapes every card in its workspace: an install admin or whoever saved it may remove it.
  if (req.user!.role !== 'admin' && rule.created_by !== req.user!.id) {
    res.status(403).json({ error: 'Only an admin or the person who saved this rule can remove it' })
    return
  }
  removeRule(db(), { id: rule.id, userId: req.user!.id })
  res.json({ ok: true, rules: listRules(db(), rule.workspace) })
})

// Exported for tests: ToolUseError messages from createCard reach the person verbatim.
export { ToolUseError }
export default router
