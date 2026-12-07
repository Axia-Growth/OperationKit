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
import { protectedPrTextRefusal } from './bot-full-access.js'
import { fullAccessToolSpecs } from './full-access-tools.js'
import { decisionChoreErrors } from '../../lib/bot-chore-asks.js'
import { linkFiledCard, loopForChatTool } from './loop-tools.js'
import { createProposal, listRules } from '../outcome-intake.js'
import { boardUser, chatCardModel, chatOwnerBotName, getBoardCard, loopForRaise, writableWorkspaces } from './board-read-tools.js'
import { ToolUseError, noWorkspaceMessage, reqStr, type ToolContext, type ToolOutcome } from './tool-types.js'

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
  | { filed: true; id: number; status: string; reused: boolean; will_start: boolean; note: string; workspace: string; parent_id?: number; loop_id?: number }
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
  opts: { idempotencyKey?: unknown; fileAnyway?: boolean; doneWhen?: unknown; stopConditions?: unknown; loopId?: unknown } = {},
): CreateCardOutcome {
  const db = getDb()
  const loop = opts.loopId == null || opts.loopId === '' ? null : loopForChatTool(ctx, opts.loopId, 'owner')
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
    parentId,
    agentContext: worker.agentContext,
    model: chatCardModel(ctx.agent),
    force: !!opts.fileAnyway,
    ...(loop ? { afterInsert: (_db, id) => linkFiledCard(ctx, loop.id, id) } : {}),
  }))
  if (!r.ok) {
    if (r.code === 'duplicate' && r.existingId != null) {
      const twin = db.prepare('SELECT id, status FROM objectives WHERE id = ?').get(r.existingId) as { id: number; status: string } | undefined
      if (twin) return { filed: false, duplicate: { id: twin.id, title, status: twin.status }, workspace }
    }
    throw new ToolUseError(r.error)
  }
  const row = db.prepare('SELECT * FROM objectives WHERE id = ?').get(r.objectiveId) as Objective
  if (!r.reused) {
    try {
      broadcast({ type: 'objective_updated', payload: row })
    } catch {
      /* no WS server in tests */
    }
  }
  const id = r.objectiveId
  // (3) Filed is not started. Say which, so the bot never re-files to "start" it.
  const note = r.reused
    ? `This is card #${id}, which you already filed for this request. It is ${row.status}. NOTHING new was filed. Do not file it again; follow this card.`
    : r.start.allowed
      ? `Filed as card #${id} and cleared to start.`
      : `Card #${id} EXISTS on the board. It will NOT start by itself: ${r.start.reason} Do not file it again. It starts when the person presses Start on the card or the queue picks it up; follow it with get_objective.`
  return { filed: true, id, status: row.status, reused: r.reused, will_start: !r.reused && r.start.allowed, workspace, ...under, ...(loop ? { loop_id: loop.id } : {}), note }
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
  })
  if (!card.filed) {
    return {
      result: possibleDuplicateResult(card.duplicate, { tool: 'create_objective', workspace: card.workspace, followUp: followUpHint(ctx, card.duplicate.id) }),
      summary: `Possible duplicate of card #${card.duplicate.id}: nothing new was filed`,
    }
  }
  return {
    result: { filed: true, id: card.id, status: card.status, workspace: card.workspace, ...(card.parent_id ? { parent_id: card.parent_id } : {}), ...(card.loop_id ? { loop_id: card.loop_id } : {}), reused: card.reused, will_start: card.will_start, note: card.note },
    summary: card.reused ? `Card #${card.id} was already filed for this request: ${title}` : `Created card #${card.id}: ${title}`,
    objective_id: card.id,
  }
}

export function runProposeOutcomeTool(ctx: ToolContext, args: Record<string, unknown>): ToolOutcome {
  if (ctx.botWake || ctx.cardWake) throw new ToolUseError('propose_outcome is only for a chat with the person, who approves the breakdown there. Nothing was proposed.')
  const workspace = cardWorkspace(ctx, args.workspace)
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
    },
  })
  if (!out.ok) throw new ToolUseError(`Nothing was proposed. Fix these and call propose_outcome again: ${out.errors.join('; ')}`)
  const p = out.row.proposal
  const rules = listRules(getDb() as never, workspace)
  return {
    result: {
      proposal_id: out.row.id,
      workspace,
      cards: 1 + p.children.length,
      standing_rules_in_force: rules.map(r => ({ id: r.id, text: r.text, applies_to: r.applies_to, why: r.why ?? null, revisit: r.revisit ?? null })),
      note: 'The person now sees this breakdown in the chat, can edit any line, and presses "Approve and start". NOTHING is filed until they do; do not file these cards with create_objective. Tell them in one line that it is waiting for their approval. Standing rules in force are added to every card as criteria on approval.',
    },
    summary: `Proposed a breakdown for approval: ${p.card.title}${p.children.length ? ` (${p.children.length} child card${p.children.length === 1 ? '' : 's'})` : ''}`,
    outcome_proposal_id: out.row.id,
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
    briefing: { context: args.context, question: args.question, options: args.options, recommended: args.recommended, recommended_why: args.recommended_why },
  })
  if (!out.ok) throw new ToolUseError(`The decision was not raised. Fix these and call raise_decision again: ${out.errors.join('; ')}`)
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
