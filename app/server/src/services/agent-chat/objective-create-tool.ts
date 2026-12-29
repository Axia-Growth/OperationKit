/**
 * Objective creation, outcome proposal and decision-raising tools for chat
 * agents (obj 900960, obj 900958, obj 901059, obj 901764).
 */
import crypto from 'crypto'
import { getDb } from '../../db/index.js'
import { CHILD_CAP_PER_PARENT, openChildCount } from '../../lib/objective-depth.js'
import { checkAgentInWorkspacePool, defaultAgentForWorkspace } from '../objectives-helpers.js'
import { broadcast } from '../../ws/index.js'
import { chatActionWordingErrors, type Objective } from '@operationkit/shared'
import { raiseDecision } from '../decisions.js'
import type { ChatAgent } from './agent-defs.js'
import { botForAgentSlug } from '../bots/bot-registry.js'
import { createBotJob, findJobByIdempotency } from '../bots/bot-jobs.js'
import { isDuplicateGuardEnabled, recordDedupe } from '../../lib/objective-dedupe.js'
import { explicitKey, findPossibleDuplicate, NEAR_DUPLICATE_THRESHOLD, parseFilingKey, possibleDuplicateResult, titleSimilarity, type PossibleDuplicate } from './card-filing-guard.js'
import { composeCardBrief, normalizeDoneWhen } from '../../../../shared/card-brief.js'
import { botMayUseWorkspace, personaOwnershipBlocked } from './bot-workspaces.js'
import { LoopError, loopsEnabled as getLoopsEnabled } from '../loops/core.js'
import { formatLoopId } from '../../../../shared/loops.js'
import { protectedPrTextRefusal } from './bot-full-access.js'
import { fullAccessToolSpecs } from './full-access-tools.js'
import { decisionChoreErrors } from '../../lib/bot-chore-asks.js'
import { autoOpenLoopForNewCard, linkFiledCard, loopForChatTool, relatedLoopForNewCard } from './loop-tools.js'
import { activeRules, approveProposal, createProposal, discardProposal, fileAndStartEnabled, reviseProposal } from '../outcome-intake.js'
import { clearRequestGaps, FILE_AND_START_MODE, type ClearRequest } from '../../../../shared/outcome-intake.js'
import { guardAutoStartCeiling } from '../job-accounting.js'
import { runStatusChange } from '../objectives-status-service.js'
import { logActivity } from '../activity-log.js'
import { logObjectiveAudit } from '../objective-audit.js'
import type { AuthRequest } from '../../middleware/auth.js'
import type { User } from '@operationkit/shared'
import { boardUser, chatCardModel, chatOwnerBotName, getBoardCard, loopForRaise, writableWorkspaces } from './board-read-tools.js'
import { checkBotTimeLimit, limitNotAppliedLine, noTimeLimitLine, timeLimitClampNote } from '../bot-time-limit.js'
import { ALLOWANCE_STOP_LINE, cardBotAndGoal, checkSharedAllowance, noteAllowanceUsed, recordAutoCardFiled } from '../shared-allowance.js'
import { ToolUseError, noWorkspaceMessage, reqStr, type ToolContext, type ToolOutcome } from './tool-types.js'
import { wakePersonOf } from '../decision-owner-stamp.js'

/**
 * Content fingerprint for chat-filed cards (obj 900960 / obj 900838): hashes
 * model-written text only, paired with (thread_user_id, thread_agent_slug) in
 * `bot_job_origins`.
 */
export function botJobIdempotencyKey(title: string, description: string): string {
  return crypto
    .createHash('sha256')
    .update(`${title.trim()}\u0000${description.trim()}`)
    .digest('hex')
    .slice(0, 40)
}

/**
 * Where a chat card lands (obj 900797): the chat's workspace, or a named one
 * the person may write to AND the bot is granted. Same refusal whether the
 * workspace exists or not, so the model learns nothing about other boards.
 */
export function cardWorkspace(ctx: ToolContext, raw: unknown): string {
  const wanted = typeof raw === 'string' && raw.trim() && raw.trim() !== 'all' ? raw.trim() : ''
  if (!wanted) {
    if (!ctx.workspace) throw new ToolUseError(noWorkspaceMessage(ctx))
    return ctx.workspace
  }
  const user = boardUser(ctx)
  if (!user) throw new ToolUseError('Your account was not found.')
  const options = writableWorkspaces(user, ctx.workspace)
  if (!options.includes(wanted)) {
    throw new ToolUseError(`${ctx.agent.name} can't file cards in "${wanted}". Workspaces it may file in for you: ${options.join(', ') || '(none)'}.`)
  }
  return wanted
}

/**
 * Who works a chat-filed card (obj 900948, obj 901026): the filing bot itself
 * when it is granted the workspace, passes the workspace pool check, and is not
 * a protected default-roster persona; otherwise the workspace's default agent.
 */
export function chatCardAgent(agent: Pick<ChatAgent, 'slug'>, workspace: string): { agentContext: string; ownedByBot: boolean } {
  if (
    !personaOwnershipBlocked(agent.slug, workspace) &&
    botMayUseWorkspace(agent.slug, workspace) &&
    checkAgentInWorkspacePool(workspace, agent.slug) === null
  ) {
    return { agentContext: agent.slug, ownedByBot: true }
  }
  return { agentContext: defaultAgentForWorkspace(workspace), ownedByBot: false }
}

/**
 * The parent a chat card is filed under (obj 900958), and the workspace that
 * follows from it: top-level visible card under the child cap.
 */
function cardParent(ctx: ToolContext, parentRaw: unknown, workspaceRaw: unknown): { parentId: number | null; workspace: string } {
  if (parentRaw === undefined || parentRaw === null || parentRaw === '') return { parentId: null, workspace: cardWorkspace(ctx, workspaceRaw) }
  const parentId = typeof parentRaw === 'string' && /^#?\d+$/.test(parentRaw.trim()) ? Number(parentRaw.trim().replace('#', '')) : parentRaw
  if (typeof parentId !== 'number' || !Number.isInteger(parentId) || parentId <= 0) throw new ToolUseError('parent_id must be a card number. The card was NOT filed.')
  const notFound = () => new ToolUseError(`Parent card #${parentId} was not found on a board you can see. The card was NOT filed.`)
  try {
    getBoardCard(ctx, parentId)
  } catch (e) {
    if (e instanceof ToolUseError) throw notFound()
    throw e
  }
  const db = getDb()
  const parent = db.prepare('SELECT workspace, parent_id FROM objectives WHERE id = ? AND deleted_at IS NULL').get(parentId) as { workspace: string | null; parent_id: number | null } | undefined
  if (!parent?.workspace) throw notFound()
  const named = typeof workspaceRaw === 'string' && workspaceRaw.trim() && workspaceRaw.trim() !== 'all' ? workspaceRaw.trim() : ''
  if (named && named !== parent.workspace) {
    throw new ToolUseError(`A card filed under #${parentId} lands in that card's workspace (${parent.workspace}), not "${named}". Leave workspace out, or drop parent_id. The card was NOT filed.`)
  }
  const workspace = cardWorkspace(ctx, parent.workspace)
  if (parent.parent_id != null) {
    throw new ToolUseError(`Card #${parentId} is itself filed under #${parent.parent_id}; cards nest one level only. File under #${parent.parent_id} instead, or leave parent_id out. The card was NOT filed.`)
  }
  const open = openChildCount(db, parentId)
  if (open >= CHILD_CAP_PER_PARENT) {
    throw new ToolUseError(`Card #${parentId} already has ${open} open cards under it (the limit is ${CHILD_CAP_PER_PARENT}). Finish or cancel some first. The card was NOT filed.`)
  }
  return { parentId, workspace }
}

/** What create_objective did: filed a card (new or the one already filed), or held back on a possible duplicate. */
export type CreateCardOutcome =
  | { filed: true; id: number; status: string; reused: boolean; will_start: boolean; note: string; workspace: string; parent_id?: number; loop_id?: number; time_limit_minutes?: number; time_limit_requested_minutes?: number }
  | { filed: false; duplicate: Pick<PossibleDuplicate, 'id' | 'title' | 'status'>; workspace: string }

/** How a bot follows an existing card instead of filing a second one, in the words of the tools it has. */
function followUpHint(ctx: ToolContext, id: number): string {
  const full = fullAccessToolSpecs(ctx).length > 0
  return full
    ? `read it with card_read ${id}, add to it with card_comment, or take it with card_take_over / card_reown.`
    : `check it with get_objective ${id} and tell the person its number; they can add to it on the card.`
}

/** obj 902221: a loop link that fails inside the filing transaction rolls the card back; say so plainly. */
function fileBotJob<T>(run: () => T): T {
  try {
    return run()
  } catch (err) {
    if (err instanceof LoopError) throw new ToolUseError(`${err.message}. The card was NOT filed.`)
    throw err
  }
}

export function createCard(
  ctx: ToolContext,
  title: string,
  rawDescription: string,
  workspaceRaw?: unknown,
  parentRaw?: unknown,
  opts: { idempotencyKey?: unknown; fileAnyway?: boolean; doneWhen?: unknown; stopConditions?: unknown; loopId?: unknown; timeLimitMinutes?: unknown; skipAutoLoop?: boolean; mergeHold?: boolean } = {},
): CreateCardOutcome {
  const db = getDb()
  const loop = opts.loopId == null || opts.loopId === '' ? null : loopForChatTool(ctx, opts.loopId)
  if (loop && (workspaceRaw === undefined || workspaceRaw === null || workspaceRaw === '') && (parentRaw === undefined || parentRaw === null || parentRaw === '')) {
    workspaceRaw = loop.workspace
  }
  let given: string | null
  try {
    given = parseFilingKey(opts.idempotencyKey)
  } catch (e) {
    throw new ToolUseError((e as Error).message)
  }
  const description = composeCardBrief(rawDescription, opts.stopConditions)
  const doneWhen = normalizeDoneWhen(opts.doneWhen)
  const { parentId, workspace } = cardParent(ctx, parentRaw, workspaceRaw)
  if (loop && workspace !== loop.workspace) {
    throw new ToolUseError(`Loop L-${loop.id} is in ${loop.workspace}; a card for it is filed there too, not in ${workspace}. The card was NOT filed.`)
  }
  if (loop && parentId != null) {
    const parentLoop = db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(parentId) as { loop_id: number } | undefined
    if (parentLoop && parentLoop.loop_id !== loop.id) {
      throw new ToolUseError(`Parent card #${parentId} is in loop L-${parentLoop.loop_id}, and its children join that loop. File it there or leave parent_id out. The card was NOT filed.`)
    }
  }
  // obj 902644 / 904927: the bot's limit is checked before any lookup or filing. Above the
  // admin's cap it is set to the cap and the card is filed anyway; the note says so.
  const limit = checkBotTimeLimit(db, workspace, opts.timeLimitMinutes)
  if (!limit.ok) throw new ToolUseError(limit.error)
  const textRefusal = protectedPrTextRefusal({ slug: ctx.agent.slug, workspace, ability: 'create_objective', title, description, actorUserId: ctx.userId })
  if (textRefusal) throw new ToolUseError(textRefusal)
  const under = parentId != null ? { parent_id: parentId } : {}
  const worker = chatCardAgent(ctx.agent, workspace)
  const bot = botForAgentSlug(ctx.agent.slug, db)
  const fingerprint = botJobIdempotencyKey(title, doneWhen ? `${description}\u0000${doneWhen}` : description) + (parentId != null ? `:p${parentId}` : '')

  // (1) One key per card (obj 901498).
  let key = given ? explicitKey(given) : fingerprint
  if (given) {
    const mine = findJobByIdempotency(db, ctx.userId, ctx.agent.slug, key)
    if (mine) {
      const prior = db.prepare('SELECT title FROM objectives WHERE id = ?').get(mine.objective_id) as { title: string } | undefined
      if (prior && titleSimilarity(prior.title, title) < NEAR_DUPLICATE_THRESHOLD) {
        throw new ToolUseError(`idempotency_key "${given}" already belongs to card #${mine.objective_id} ("${prior.title}"). Use a new key for a different card. The card was NOT filed.`)
      }
    } else if (findJobByIdempotency(db, ctx.userId, ctx.agent.slug, fingerprint)) {
      key = fingerprint
    }
  }
  const replay = !!findJobByIdempotency(db, ctx.userId, ctx.agent.slug, key)

  // (2) Search first: near-identical open card returns possible duplicate.
  if (!replay && !opts.fileAnyway && isDuplicateGuardEnabled(db)) {
    const dup = findPossibleDuplicate(db, {
      title,
      workspace,
      excludeParentId: parentId,
      visible: id => {
        try { getBoardCard(ctx, id); return true } catch { return false }
      },
    })
    if (dup) {
      recordDedupe({ event: 'duplicate_refused', existingId: dup.id, title, workspace, source: 'chat create_objective (possible duplicate)' })
      return { filed: false, duplicate: dup, workspace }
    }
  }

  // obj 902704: a standalone card (no explicit loop_id, no parent) filed from chat
  // with no loop of its own belongs to an open loop: open one and link it in the
  // same filing transaction, the way an explicit loop_id does. A child inherits its
  // parent's loop automatically (linkInheritedLoop, called on every card insert), so
  // this only applies here. `skipAutoLoop` is for a caller (outcome-intake's own
  // approval) that already decides the card's loop itself.
  let autoLoopId: number | null = null
  const wantsAutoLoop = !loop && parentId == null && !opts.skipAutoLoop && getLoopsEnabled(db)
  // obj 902839: before opening a new loop, a card about work one of this bot's
  // open loops already tracks joins THAT loop (and the note says which).
  const related = wantsAutoLoop && !replay ? relatedLoopForNewCard(ctx, { workspace, title, doneWhen }) : null

  // obj 904959: a card filed in an AUTOMATIC turn (a follow-up, a card wake or a bot wake)
  // draws from the shared allowance. A turn a person's typed message started is never counted.
  const automaticTurn = !!ctx.botWake || !!ctx.cardWake || (!!ctx.followup && !ctx.followup.personSpoke)
  const allowanceLoopId = loop ? loop.id : related ? related.id : parentId != null ? cardBotAndGoal(db, parentId).loopId : null
  if (automaticTurn) {
    const allowance = checkSharedAllowance(db, { action: 'continuation_card', bot: ctx.agent.slug, loopId: allowanceLoopId, now: ctx.now?.() ?? new Date() })
    if (!allowance.allowed) {
      noteAllowanceUsed(db, allowance, 'continuation_card', ctx.now?.() ?? new Date())
      throw new ToolUseError(`${allowance.message}. The card was NOT filed. ${ALLOWANCE_STOP_LINE}`)
    }
  }

  // One guarded path for every bot (obj 900960).
  const r = fileBotJob(() => createBotJob(db, {
    userId: ctx.userId,
    agentSlug: ctx.agent.slug,
    ownerBot: bot ? bot.id : null,
    ...(bot ? {} : { chatBot: { name: ctx.agent.name, ownerBot: worker.ownedByBot ? chatOwnerBotName(ctx.agent, db) : null } }),
    workspace,
    title,
    description,
    idempotencyKey: key,
    completionGoal: doneWhen || null,
    // The number the bot asked for goes down, so a replay onto a card in another
    // workspace is capped by THAT workspace's cap; createBotJob clamps it again.
    timeLimitMinutes: limit.clamped ? limit.clamped.asked : limit.minutes,
    parentId,
    agentContext: worker.agentContext,
    model: chatCardModel(ctx.agent),
    force: !!opts.fileAnyway,
    mergeHold: opts.mergeHold === true,
    ...(loop
      ? { afterInsert: (_db, id) => linkFiledCard(ctx, loop.id, id) }
      : related
        ? { afterInsert: (_db, id) => linkFiledCard(ctx, related.id, id) }
      : wantsAutoLoop
        ? { afterInsert: (_db, id) => { autoLoopId = autoOpenLoopForNewCard(ctx, { workspace, title, goal: doneWhen || title, cardId: id }) } }
        : {}),
  }))
  if (!r.ok) {
    if (r.code === 'duplicate' && r.existingId != null) {
      const twin = db.prepare('SELECT id, status FROM objectives WHERE id = ?').get(r.existingId) as { id: number; status: string } | undefined
      if (twin) return { filed: false, duplicate: { id: twin.id, title, status: twin.status }, workspace }
    }
    throw new ToolUseError(r.error)
  }
  const row = db.prepare('SELECT * FROM objectives WHERE id = ?').get(r.objectiveId) as Objective
  if (!r.reused && automaticTurn) recordAutoCardFiled(db, { bot: ctx.agent.slug, objectiveId: r.objectiveId, workspace, loopId: allowanceLoopId, now: ctx.now?.() ?? new Date() })
  if (!r.reused) {
    try {
      broadcast({ type: 'objective_updated', payload: row })
    } catch {
      /* no WS server in tests */
    }
  }
  const id = r.objectiveId
  // (3) Filed is not started. Say which, so the bot never re-files to "start" it.
  // obj 902644: a replay that carried a limit for a still-queued card with none got it pinned (start.code is then a real decision, not 'replay').
  const limitAdded = r.reused && r.start.code !== 'replay'
  // What was actually put on the card: createBotJob's own answer when it pinned one
  // (its cap is the card's workspace's), else what this call checked.
  const applied = r.timeLimit ? { ok: true as const, minutes: r.timeLimit.minutes, clamped: r.timeLimit.clamped } : limit
  const appliedMinutes = applied.minutes
  const pinned = (!r.reused || limitAdded) && appliedMinutes !== null
  const clampNote = pinned ? timeLimitClampNote(applied) : ''
  const limitText = appliedMinutes !== null ? ` with a ${appliedMinutes}-minute time limit` : ''
  const notStarted = (): string =>
    r.start.code === 'auto_start_no_ceiling'
      ? `Card #${id} EXISTS on the board. It will NOT start by itself: ${noTimeLimitLine(db, workspace, 'create_objective')} Do not file it again as a new card. Until it has a limit it starts only when a person presses Start on it. If the person has to act, ask ONCE for the workspace limit at that page, never for a run limit per card.`
      : r.start.code === 'queue_autostart_disabled'
        // obj 904870: the queue never picks this card up, not even after the switch-on. Do not promise it.
        ? `Card #${id} EXISTS on the board. It will NOT start by itself: ${r.start.reason} Do not file it again while the switch is off: a new card would sit in queue the same way. Follow it with get_objective.`
        : `Card #${id} EXISTS on the board. It will NOT start by itself: ${r.start.reason} Do not file it again. It starts when the person presses Start on the card or the queue picks it up; follow it with get_objective.`
  const note = limitAdded
    ? r.start.allowed
      ? `This is card #${id}, which you already filed. NOTHING new was filed. It now has a ${appliedMinutes}-minute time limit and is cleared to start.`
      : `This is card #${id}, which you already filed. NOTHING new was filed. It now has a ${appliedMinutes}-minute time limit but will not start by itself: ${r.start.reason}`
    : r.reused
      ? `This is card #${id}, which you already filed for this request. It is ${row.status}. NOTHING new was filed. Do not file it again; follow this card.${limit.minutes !== null ? limitNotAppliedLine(db, id, row.status, limit.clamped ? limit.clamped.asked : limit.minutes) : ''}`
      : r.start.allowed
        ? `Filed as card #${id}${limitText} and cleared to start.`
        : notStarted()
  // obj 902704: the authoritative loop link for this card, however it got it —
  // explicit loop_id, this call's own auto-open, inheriting a parent's loop, or
  // (on a replay) a loop a PRIOR call already gave it.
  const loopLink = loop ? loop.id : related && !r.reused ? related.id : autoLoopId ?? (db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(id) as { loop_id: number } | undefined)?.loop_id ?? null
  const relatedNote = related && !r.reused && loopLink === related.id
    ? ` It went into your open loop ${formatLoopId(related.id)} "${related.title}" (same work), not a new loop: tell the person which loop.`
    : ''
  return { filed: true, id, status: row.status, reused: r.reused, will_start: (!r.reused || limitAdded) && r.start.allowed, workspace, ...under, ...(loopLink != null ? { loop_id: loopLink } : {}), ...(pinned ? { time_limit_minutes: appliedMinutes } : {}), ...(pinned && applied.clamped ? { time_limit_requested_minutes: applied.clamped.asked } : {}), note: note + clampNote + relatedNote }
}

// ── synchronous board-write tool handlers ──

export function runCreateObjectiveTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const title = reqStr(args, 'title', true)
  const card = createCard(ctx, title, reqStr(args, 'description'), args.workspace, args.parent_id, {
    idempotencyKey: args.idempotency_key,
    fileAnyway: args.file_anyway === true,
    doneWhen: args.done_when,
    stopConditions: args.stop_conditions,
    loopId: args.loop_id,
    timeLimitMinutes: args.time_limit_minutes,
    mergeHold: args.merge_hold === true,
  })
  if (!card.filed) {
    return {
      result: possibleDuplicateResult(card.duplicate, { tool: 'create_objective', workspace: card.workspace, followUp: followUpHint(ctx, card.duplicate.id) }),
      summary: `Possible duplicate of card #${card.duplicate.id}: nothing new was filed`,
    }
  }
  return {
    result: { filed: true, id: card.id, status: card.status, workspace: card.workspace, ...(card.parent_id ? { parent_id: card.parent_id } : {}), ...(card.loop_id ? { loop_id: card.loop_id } : {}), ...(args.merge_hold === true ? { merge_hold: true } : {}), ...(card.time_limit_minutes != null ? { time_limit_minutes: card.time_limit_minutes } : {}), ...(card.time_limit_requested_minutes != null ? { time_limit_requested_minutes: card.time_limit_requested_minutes } : {}), reused: card.reused, will_start: card.will_start, note: card.note },
    summary: card.reused ? `Card #${card.id} was already filed for this request: ${title}` : `Created card #${card.id}: ${title}`,
    objective_id: card.id,
  }
}

/**
 * What a bot is told when it passes `time_limit_minutes` to propose_outcome,
 * which does not take one. Never a refusal: '' when nothing was passed.
 */
function proposalTimeLimitNote(workspace: string, raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return ''
  const check = checkBotTimeLimit(getDb(), workspace, raw)
  const cap = check.ok && check.clamped ? ` You asked for ${check.clamped.asked}; the most a bot may set in ${workspace} is ${check.clamped.cap} minutes.` : ''
  return (
    'The time limit you passed was NOT put on this proposal: propose_outcome does not take one, and the proposal was made anyway. ' +
    `The cards it files on approval use the workspace's job time limit.${cap} Tell the person if the limit matters.`
  )
}

export function runProposeOutcomeTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  if (ctx.botWake || ctx.cardWake) throw new ToolUseError('propose_outcome is only for a chat with the person, who approves the breakdown there. Nothing was proposed.')
  const workspace = cardWorkspace(ctx, args.workspace)
  // obj 902704: an outcome proposal may name an open loop it attaches to on approval,
  // validated the same way create_objective's loop_id is (owner or helper, same workspace, open).
  let loopId: number | null = null
  if (args.loop_id != null && args.loop_id !== '') {
    const loop = loopForChatTool(ctx, args.loop_id)
    if (loop.workspace !== workspace) {
      throw new ToolUseError(`Loop ${formatLoopId(loop.id)} is in ${loop.workspace}; this proposal is for ${workspace}. Nothing was proposed.`)
    }
    loopId = loop.id
  }
  const out = createProposal(getDb() as never, {
    userId: ctx.userId,
    agentSlug: ctx.agent.slug,
    threadId: ctx.lane && ctx.lane.kind === 'thread' ? ctx.lane.id : null,
    workspace,
    raw: {
      outcome: args.outcome,
      card: { title: args.title, brief: args.brief, done_when: args.done_when, criteria: args.criteria, stop_conditions: args.stop_conditions },
      children: args.children,
      suggested_rules: args.standing_rules,
      loop_id: loopId,
    },
  })
  if (!out.ok) throw new ToolUseError(`Nothing was proposed. Fix these and call propose_outcome again: ${out.errors.join('; ')}`)
  const p = out.row.proposal
  const rules = activeRules(getDb() as never, workspace)
  // obj 904927: propose_outcome has no time limit of its own. A bot that passes one
  // anyway is not refused (the proposal stands) and is told plainly what happens instead.
  const timeLimitNote = proposalTimeLimitNote(workspace, args.time_limit_minutes)
  return {
    result: {
      proposal_id: out.row.id,
      workspace,
      cards: 1 + p.children.length,
      ...(p.loop_id ? { loop_id: p.loop_id } : {}),
      standing_rules_in_force: rules.map(r => ({ id: r.id, text: r.text, applies_to: r.applies_to, why: r.why ?? null, revisit: r.revisit ?? null })),
      ...(timeLimitNote ? { time_limit_note: timeLimitNote } : {}),
      note: 'The person now sees this breakdown in the chat, can edit any line, and presses "Approve and start". NOTHING is filed until they do; do not file these cards with create_objective. Tell them in one line that it is waiting for their approval. Standing rules in force are added to every card as criteria on approval.',
    },
    summary: `Proposed a breakdown for approval: ${p.card.title}${p.children.length ? ` (${p.children.length} child card${p.children.length === 1 ? '' : 's'})` : ''}`,
    outcome_proposal_id: out.row.id,
  }
}

// ── file and start (obj 904926) ──

/**
 * May this `propose_outcome` call file and start the cards NOW, with no
 * approval click? Returns the reason it may not (the proposal then waits for
 * the person's Approve click, exactly as before), or the bot's `clear_request`
 * when it may. Everything here is checked by the server from the turn itself,
 * never from the model's say-so alone:
 *
 *  - the switch is on (`outcome_file_and_start_enabled`, default on);
 *  - the turn delivers a message the person TYPED in their signed-in browser
 *    (not dictated, not a queued drain, not an API key; wakes are refused before this);
 *  - the bot named what, where and done from that message (`clear_request`);
 *  - no new standing rule rides along (a rule is saved only by the person's click).
 */
export function fileAndStartCheck(ctx: ToolContext, args: Record<string, unknown>): { ok: true; clear: ClearRequest } | { ok: false; reason: string } {
  if (!fileAndStartEnabled(getDb() as never)) return { ok: false, reason: 'filing without an approval click is switched off on this install' }
  if (!(ctx.turnMessageIds ?? []).some(n => Number.isInteger(n) && n > 0) || ctx.followup?.personSpoke === false) {
    return { ok: false, reason: 'this turn was not started by a message the person typed' }
  }
  if (ctx.browserSession !== true) return { ok: false, reason: 'the request did not come from the person typing in the app in their browser' }
  if (ctx.voiceTurn) return { ok: false, reason: 'the request was dictated, and dictation can be misheard' }
  if (Array.isArray(args.standing_rules) && args.standing_rules.length > 0) {
    return { ok: false, reason: 'it asks to save a standing rule for every card, and a standing rule is saved only by the person\'s own click' }
  }
  const clear = clearRequestGaps(args.clear_request)
  if (!clear.ok) return { ok: false, reason: `clear_request does not say ${clear.gaps.join(', or ')} from the person's message, so the request is not clear enough to start without them` }
  return { ok: true, clear: clear.clear }
}

/**
 * The start a bot may make with no click: the board's own Start, behind the
 * same finite-ceiling guard every bot-filed card's automatic start has
 * (`guardAutoStartCeiling`, the rule `create_objective` cards start under). No
 * ceiling = the card is filed and waits for the person's Start, and says so.
 */
async function startFiledCard(ctx: ToolContext, id: number, workspace: string): Promise<{ ok: boolean; status?: string; reason?: string }> {
  const db = getDb()
  const verdict = guardAutoStartCeiling(db, { id, workspace }, { path: 'bounded' })
  if (!verdict.allowed) {
    return { ok: false, reason: verdict.code === 'auto_start_no_ceiling'
      ? `it has no time limit (none passed as time_limit_minutes and none saved for ${workspace}), so a bot may not start it by itself. The person can press Start on the card`
      : verdict.reason ?? 'the automatic start was refused' }
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.userId) as User | undefined
  if (!user) return { ok: false, reason: 'your account was not found' }
  const req = { user, headers: {}, authVia: 'session' } as unknown as AuthRequest
  const r = await runStatusChange(req, id, 'working', { actor: `bot:${ctx.agent.slug} (chat, for ${ctx.username})`, pathway: 'outcome-intake-file-and-start', humanTerminal: false })
  const b = (r.body ?? {}) as { status?: string; error?: string }
  if (r.code === 200) return { ok: true, status: b.status }
  return { ok: false, reason: b.error ?? `start refused (${r.code})` }
}

/**
 * obj 904926: `propose_outcome` with `start_now`. A clear, specific request is
 * filed and started in the SAME turn through `approveProposal`, the code the
 * person's Approve click runs, so cards, parts, loops, standing rules and the
 * approved plan come out the same. A request that fails `fileAndStartCheck`, or
 * looks like an open card, becomes an ordinary proposal waiting for approval.
 * It files only what `create_objective` could file (`createCard`): it never
 * merges, deploys, answers a decision or widens access.
 */
export async function runProposeOutcomeStartNow(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (ctx.botWake || ctx.cardWake) throw new ToolUseError('propose_outcome is only for a chat with the person. Nothing was proposed or filed.')
  const check = fileAndStartCheck(ctx, args)
  // Not clear enough, or not the person at their keyboard: the approval step, unchanged.
  const proposed = runProposeOutcomeTool(ctx, args)
  const waiting = (reason: string, extra: Record<string, unknown> = {}): ToolOutcome => ({
    ...proposed,
    result: {
      ...(proposed.result as Record<string, unknown>),
      started: false,
      waiting_for_approval: true,
      why_not_started: reason,
      ...extra,
      note: `NOTHING was filed or started: ${reason}. The breakdown is now in the chat waiting for the person's "Approve and start" click, as usual. Tell them that in one line with the reason. Do not call propose_outcome or create_objective again for this.`,
    },
  })
  if (!check.ok) return waiting(check.reason)

  const db = getDb()
  const proposalId = proposed.outcome_proposal_id as number
  const workspace = (proposed.result as { workspace: string }).workspace
  const out = await approveProposal(
    db as never,
    proposalId,
    undefined,
    { userId: ctx.userId, mode: FILE_AND_START_MODE },
    {
      approvedBy: ctx.username,
      filedBy: ctx.agent.name,
      fileCard: input => {
        const r = createCard(ctx, input.title, input.description, workspace, input.parentId ?? undefined, {
          idempotencyKey: input.idempotencyKey,
          fileAnyway: input.fileAnyway,
          doneWhen: input.doneWhen,
          stopConditions: input.stopConditions,
          skipAutoLoop: true,
          timeLimitMinutes: args.time_limit_minutes,
          mergeHold: args.merge_hold === true,
        })
        return r.filed ? { filed: true, id: r.id, reused: r.reused } : { filed: false, duplicate: r.duplicate }
      },
      startCard: id => startFiledCard(ctx, id, workspace),
    },
  )
  if (!out.ok) {
    if (out.code === 'duplicate' && out.duplicate) {
      return waiting(`an open card looks like the same work: #${out.duplicate.id} "${out.duplicate.title}" (${out.duplicate.status})`, { possible_duplicate: out.duplicate })
    }
    // The filing path refused it (a rule create_objective has too). An Approve click would be refused the same way, so no panel is left behind.
    discardProposal(db as never, proposalId)
    throw new ToolUseError(`Nothing was filed. ${out.error}`)
  }
  const ids = [out.cardId, ...out.childIds]
  const idText = ids.map(n => `#${n}`).join(', ')
  for (const id of ids) {
    logObjectiveAudit(db, {
      objectiveId: id,
      eventType: 'agent_action',
      actor: `bot:${ctx.agent.slug} (chat, for ${ctx.username})`,
      pathway: 'outcome-intake-file-and-start',
      workspace,
      reason: `Filed from ${ctx.username}'s first message with no approval click (clear request). What: ${check.clear.what} Where: ${check.clear.where} Done: ${check.clear.done}`.slice(0, 1000),
    })
  }
  try {
    logActivity({
      project: 'operationkit',
      workspace,
      objective_id: out.cardId,
      event_type: 'milestone',
      title: `${ctx.agent.name} filed ${idText} from ${ctx.username}'s first message (clear request, no approval click)`,
      detail: out.startNote,
      metadata: { kind: 'outcome_file_and_start', outcome_proposal_id: proposalId, card_ids: ids, clear_request: check.clear, started: out.started },
    })
  } catch { /* the feed never decides the filing */ }
  const p = out.row.proposal
  return {
    result: {
      proposal_id: proposalId,
      workspace,
      filed: true,
      started: out.started,
      card_id: out.cardId,
      child_ids: out.childIds,
      ...(out.loopId != null ? { loop_id: out.loopId } : {}),
      ...(args.merge_hold === true ? { merge_hold: true } : {}),
      start_note: out.startNote,
      note: `Filed ${idText} with no approval click. ${out.startNote} The person now sees the breakdown in the chat with Edit and Stop. Tell them in one line which card(s) were filed and whether the work started. Do not file these again with create_objective or propose_outcome.`,
    },
    summary: `${out.started ? 'Filed and started' : 'Filed'} card #${out.cardId}: ${p.card.title}${out.childIds.length ? ` (${out.childIds.length} child card${out.childIds.length === 1 ? '' : 's'})` : ''}`,
    outcome_proposal_id: proposalId,
    objective_id: out.cardId,
  }
}

/**
 * obj 902671: revise a pending proposal in place. The proposal must be this
 * bot's own, for this person, in this chat lane, and still pending
 * (`reviseProposal` → `proposalForLane`). It writes ONLY the proposal row:
 * no card is filed, nothing starts, and the status stays `pending`.
 */
export function runReviseProposedOutcomeTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  if (ctx.botWake || ctx.cardWake) throw new ToolUseError('revise_proposed_outcome is only for a chat with the person, who approves the breakdown there. Nothing was changed.')
  const id = Number(args.proposal_id)
  if (!Number.isInteger(id) || id <= 0) throw new ToolUseError('proposal_id is required: the id of the proposed work to change. Nothing was changed.')
  const summary = typeof args.change_summary === 'string' ? args.change_summary.replace(/\s+/g, ' ').trim() : ''
  if (!summary) throw new ToolUseError('change_summary is required: one plain line saying what changed. Nothing was changed.')
  const out = reviseProposal(
    getDb() as never,
    id,
    { userId: ctx.userId, agentSlug: ctx.agent.slug, threadId: ctx.lane && ctx.lane.kind === 'thread' ? ctx.lane.id : null },
    {
      title: args.title,
      brief: args.brief,
      done_when: args.done_when,
      criteria: args.criteria,
      stop_conditions: args.stop_conditions,
      children: args.children,
      standing_rules: args.standing_rules,
    },
    summary,
  )
  if (!out.ok) {
    throw new ToolUseError(
      out.code === 'invalid'
        ? `Nothing was changed. Fix these and call revise_proposed_outcome again: ${out.error}`
        : `Nothing was changed. ${out.error}`,
    )
  }
  const p = out.row.proposal
  return {
    result: {
      proposal_id: out.row.id,
      revised: true,
      revision: out.row.revision_count ?? 1,
      changed_fields: out.changed,
      cards: 1 + p.children.length,
      status: out.row.status,
      note: 'The SAME proposal in the chat now shows the new content, marked as revised. NOTHING was filed and it is still waiting: only the person\'s "Approve and start" click files and starts the work. Tell them in one line what changed.',
    },
    summary: `Revised the proposed work: ${out.row.revision_note ?? summary}`,
    outcome_proposal_revised_id: out.row.id,
  }
}

export function runRaiseDecisionTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  const loopArg = args.loop_id == null || args.loop_id === '' ? null : Number(args.loop_id)
  if (loopArg != null && !getLoopsEnabled(getDb())) throw new ToolUseError('Loops are switched off on this install; raise the decision on a card instead.')
  const hasCard = args.card_id != null && args.card_id !== ''
  if (!hasCard && loopArg == null) throw new ToolUseError('Give card_id (a card) or loop_id (a decision about a loop as a whole).')
  const card = hasCard ? getBoardCard(ctx, Number(args.card_id)) : null
  const loop = !hasCard && loopArg != null ? loopForRaise(ctx, loopArg) : null
  const wording = chatActionWordingErrors(Array.isArray(args.options) ? (args.options as Array<{ key?: string; label: string; next: string }>) : [])
  if (wording.length) throw new ToolUseError(`The decision was not raised. Fix these and call raise_decision again: ${wording.join('; ')}`)
  const chores = decisionChoreErrors(args)
  if (chores.length) throw new ToolUseError(`The decision was not raised. ${chores.join('; ')}`)
  const out = raiseDecision(getDb(), {
    objective_id: card?.id ?? null,
    loop_id: loopArg,
    workspace: card ? (card.workspace ?? '') : (loop as { workspace: string }).workspace,
    source: 'bot',
    agent_slug: ctx.agent.slug,
    actor: { type: 'bot', slug: ctx.agent.slug, actsForUserId: ctx.userId },
    // obj 905164: a typed turn stamps the person in the chat; a wake stamps its card's owner or its thread's person.
    ...(ctx.cardWake || ctx.botWake ? { wake_user_id: wakePersonOf(getDb(), ctx) } : { chat_user_id: ctx.userId }),
    briefing: { context: args.context, question: args.question, options: args.options, recommended: args.recommended, recommended_why: args.recommended_why },
    ...(args.secret_request !== undefined ? { secret_request: args.secret_request } : {}),
  })
  if (!out.ok) throw new ToolUseError(`The decision was not raised. Fix these and call raise_decision again: ${out.errors.join('; ')}`)
  if (out.policy) {
    // obj 902656: the raise gate settled it; the person was not asked.
    return {
      result: {
        asked: false,
        decision_id: out.decision.id,
        policy: out.policy.action,
        ...(card ? { card: card.id } : {}),
        note: out.policy.action === 'merged'
          ? `${out.policy.text} Do not raise it again; tell the person nothing new is waiting.`
          : `${out.policy.text} The person was NOT asked. Carry on with that default and say in one line what you went with and why. Do not raise it again.`,
      },
      summary: `Not asked (${out.policy.action.replace(/_/g, ' ')}): ${out.decision.briefing.question}`.slice(0, 300),
      ...(card ? { objective_id: card.id } : {}),
      decision_id: out.decision.id,
    }
  }
  const on = card ? `card #${card.id}` : `loop L-${out.decision.loop_id}`
  return {
    result: {
      decision_id: out.decision.id,
      ...(card ? { card: card.id } : {}),
      ...(out.decision.loop_id != null ? { loop_id: out.decision.loop_id } : {}),
      note: card
        ? 'The person now sees the briefing on the card and in this chat, can ask you questions in its thread, and picks an option. Do not act on any option until they choose; tell them in one line that the decision is waiting.'
        : 'The person now sees the briefing on the loop and in their Needs you stack, can ask you questions in its thread, and picks an option. Their answer comes back to the loop\'s owner bot. Do not act on any option until they choose; say in one line that the decision is waiting on the loop.',
      ...(out.decision.flags.includes('long') ? { warning: 'The briefing is long. Aim for under about 200 words next time.' } : {}),
    },
    summary: `Asked for a decision on ${on}: ${out.decision.briefing.question}`,
    ...(card ? { objective_id: card.id } : {}),
    decision_id: out.decision.id,
  }
}
