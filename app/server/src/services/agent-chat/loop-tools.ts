// ── Loop chat tools (obj 902221, docs/design/LOOPS.md §5.3, §8.1, §8.2, §10) ──
//
// The bot side of loops: list_loops, get_loop, start_loop, post_loop_update,
// link_loop_cards, unlink_loop_card, add_loop_helper, remove_loop_helper,
// handoff_loop, complete_loop. The same operations as the REST routes
// (routes/loops.ts), deciding through the same file (services/loops/access.ts):
//
//   - The ACTING BOT is the chat bot running this turn, never a model argument.
//     It acts for the person of the turn; its view is the person's view ∩ the
//     bot's workspace list (∩ the wake's one workspace in a card / bot wake).
//   - A loop outside that view reads as "not found".
//   - Every write re-checks that the person may act in the loop's workspace and
//     the bot is installed and allowed there (`writeRefusal`). Owner / helper
//     rules are the service's (services/loops/).
//   - The requester, origin pointer and quoted request of a loop the bot starts
//     come from the turn itself (`ToolContext.turnMessageIds`), never from
//     arguments.
//   - No close, send back, drop or reopen: a person does those in the browser.
//
// Offered only while `settings.loops_enabled = '1'` and the bot has the `loops`
// tool (implied by create_objective). Off = no spec, no prompt block.
import { getDb } from '../../db/index.js'
import { formatLoopId, parseLoopId, LOOP_STATUS_FILTERS, LOOP_PLAIN_SUMMARY_HINT as PLAIN_SUMMARY_HINT, type LoopStatusFilter } from '../../../../shared/loops.js'
import {
  LoopError, loopsEnabled, createLoop, postLoopUpdate, linkCards, unlinkCard, addHelper, removeHelper,
  handoffLoop, completeLoop, type LoopActor,
} from '../loops/index.js'
import { loopBotRole } from '../loops/cards.js'
import { loopBotRefusal, loopViewerForBot, visibleCardIds, visibleLoop, writeRefusal, type LoopViewer } from '../loops/access.js'
import { listLoopFeed, loopDetailFor, loopUrl } from '../loops/feed.js'
import { findLoopByFingerprint, findPossibleDuplicateLoop, loopKeyFingerprint, parseLoopIdempotencyKey, sameLoopTitle } from '../loops/dedupe.js'
import { loopsPromptBlock } from '../loops/prompt.js'
import { findRelatedOpenLoop, type RelatedLoop } from '../loops/related.js'
import { completionNote, hostCardShippedNothing } from '../loops/complete-host.js'
import { agentHasTool, ToolUseError, type ToolContext, type ToolOutcome, type ToolSpec } from './tool-types.js'
import type { ChatAgent } from './agent-defs.js'
import { wakePersonOf } from '../decision-owner-stamp.js'

export const LOOP_TOOL = 'loops'

function obj(props: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties: props, required, additionalProperties: false }
}
function fn(name: string, description: string, parameters: Record<string, unknown>): ToolSpec {
  return { type: 'function', function: { name, description, parameters } }
}

const LOOP_ID = { type: 'integer', description: 'The loop number (L-<id> → <id>).' }
const CARD_IDS = { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 100, description: 'Card numbers.' }

const SPECS: ToolSpec[] = [
  fn('list_loops', 'List loops: by default the open loops you OWN (open or waiting for review), with each one\'s status, card counts and latest update. role "helper" = loops you help on; "all" = every loop you and the person can see.',
    obj({
      role: { type: 'string', enum: ['owner', 'helper', 'all'], description: 'Default owner' },
      status: { type: 'string', enum: [...LOOP_STATUS_FILTERS], description: 'Default active (open + review)' },
      workspace: { type: 'string', description: 'Workspace slug to narrow to.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' },
    })),
  fn('get_loop', 'Read one loop in full: goal, context, the request that started it, helpers, its linked cards with live status and PRs, open decisions and the latest timeline.',
    obj({ loop_id: LOOP_ID }, ['loop_id'])),
  fn('start_loop', 'Start a loop for a piece of WORK the person asked for (not for a question). You own it. One loop per separate goal. The request that started it is recorded by the server from this turn. If an open loop already covers it, post an update there instead: a near-identical open title comes back as "possible duplicate L-N" with nothing started, and a request about the same feature as one of YOUR open loops (or naming it) is added to that loop as an update (result "attached") with nothing started.',
    obj({
      title: { type: 'string', description: 'Short name, e.g. "Knowledge base update"' },
      goal: { type: 'string', description: 'ONE checkable statement: what is true when the loop is done.' },
      context: { type: 'string', description: 'Why, constraints, what was agreed (a few sentences).' },
      origin_why: { type: 'string', description: 'Your one-line reading of why the person asked.' },
      plain_summary: { type: 'string', description: PLAIN_SUMMARY_HINT },
      card_ids: { ...CARD_IDS, description: 'Existing cards that already do this work (linked with their children).' },
      workspace: { type: 'string', description: 'Workspace slug. Omit for this chat\'s workspace.' },
      idempotency_key: { type: 'string', description: 'One key per loop you intend to start. Reuse it word for word on a retry: you get the same loop, never a second.' },
      file_anyway: { type: 'boolean', description: 'Only after a "possible duplicate L-N" or "attached" result, when that loop is genuinely different work.' },
    }, ['title', 'goal'])),
  fn('post_loop_update', 'Post ONE progress note on a loop you own or help on: what is done, what is pending, what is next. Only when something changed. At most 2,000 characters.',
    obj({ loop_id: LOOP_ID, body: { type: 'string' } }, ['loop_id', 'body'])),
  fn('link_loop_cards', 'Link existing cards to a loop you own (with their child cards unless include_children is false). On a loop you only help on you may link your own cards, never with move. A card is in at most one loop: a card in another loop is refused unless move is true, and you may only move it between two loops you own. To file a NEW card for a loop, use create_objective with loop_id.',
    obj({
      loop_id: LOOP_ID,
      card_ids: CARD_IDS,
      include_children: { type: 'boolean', description: 'Default true' },
      move: { type: 'boolean', description: 'Move a card that is in another loop you own.' },
    }, ['loop_id', 'card_ids'])),
  fn('unlink_loop_card', 'Take a card out of a loop you own (e.g. it turned out to be other work). On a loop you only help on you may take out only a card you linked yourself, without its children. Its inherited child cards stay unless include_children is true.',
    obj({ loop_id: LOOP_ID, card_id: { type: 'integer' }, include_children: { type: 'boolean', description: 'Default false' } }, ['loop_id', 'card_id'])),
  fn('add_loop_helper', 'Bring another bot in to help on a loop you own. It can read the loop, post updates, and file or link its own cards in it; message it with message_bot and loop_id.',
    obj({ loop_id: LOOP_ID, bot: { type: 'string', description: 'The helper bot\'s chat slug.' } }, ['loop_id', 'bot'])),
  fn('remove_loop_helper', 'Remove a helper bot from a loop you own (a helper may also remove itself).',
    obj({ loop_id: LOOP_ID, bot: { type: 'string', description: 'The helper bot\'s chat slug.' } }, ['loop_id', 'bot'])),
  fn('handoff_loop', 'Give a loop you own to another bot (e.g. the work turned out to be legal, not dev), with a note for it. You stay on as a helper unless keep_as_helper is false.',
    obj({
      loop_id: LOOP_ID,
      to_bot: { type: 'string', description: 'The new owner bot\'s chat slug.' },
      note: { type: 'string', description: 'What the new owner needs to know.' },
      keep_as_helper: { type: 'boolean', description: 'Default true' },
    }, ['loop_id', 'to_bot', 'note'])),
  fn('complete_loop', 'Mark a loop you own complete when its goal is met. A person then reviews and closes it, or sends it back. Refused while a linked card is queued or working, or a decision on the loop is open. Give a summary and one outcome line per part of the goal with its evidence (card numbers, PR links you checked are merged, a doc path).',
    obj({
      loop_id: LOOP_ID,
      summary: { type: 'string', description: 'What was done.' },
      outcomes: {
        type: 'array', minItems: 1, maxItems: 20,
        items: obj({
          criterion: { type: 'string', description: 'A part of the goal.' },
          evidence: { type: 'string', description: 'What shows it is met.' },
          card_ids: { type: 'array', items: { type: 'integer' } },
          pr_urls: { type: 'array', items: { type: 'string' } },
        }, ['criterion', 'evidence']),
      },
      fyi: { type: 'boolean', description: 'Set true ONLY when the loop shipped no change at all (read-only work: an audit, a check, a report; no pull request, nothing written, sent or spent outside the cards). The loop is then archived as Completed (FYI) and nobody has to close it. The server checks the cards itself and refuses when one has a pull request, waits for a sign-off, or may have changed something.' },
    }, ['loop_id', 'summary', 'outcomes'])),
]

export const LOOP_FNS: ReadonlySet<string> = new Set(SPECS.map(s => s.function.name))

function hasLoops(agent: Pick<ChatAgent, 'tools' | 'slug'>): boolean {
  return agentHasTool(agent, LOOP_TOOL)
}

/** The loop tool specs this bot's tools grant, whatever the install switch says (the catalogue test reads this). */
export function loopToolSpecsFor(agent: Pick<ChatAgent, 'tools' | 'slug'>): ToolSpec[] {
  return hasLoops(agent) ? SPECS.map(s => ({ ...s, function: { ...s.function } })) : []
}

/** The loop tools for this turn: [] unless loops are on and the bot has the tool. */
export function loopToolSpecs(ctx: Pick<ToolContext, 'agent'>): ToolSpec[] {
  if (!hasLoops(ctx.agent)) return []
  if (!loopsEnabled(getDb())) return []
  return loopToolSpecsFor(ctx.agent)
}

/** What the loop checks read from a turn. */
type LoopTurn = Pick<ToolContext, 'agent' | 'userId' | 'workspace'> & Partial<Pick<ToolContext, 'botWake' | 'cardWake'>>

/** A wake stays in its one workspace; a chat turn sees every workspace of person ∩ bot. */
function wakeScope(ctx: LoopTurn): string[] | null {
  return ctx.botWake || ctx.cardWake ? [ctx.workspace].filter(Boolean) : null
}

/** The view and the actor of this turn. */
function caller(ctx: LoopTurn): { viewer: LoopViewer; actor: LoopActor } {
  const viewer = loopViewerForBot(getDb(), { userId: ctx.userId, slug: ctx.agent.slug, workspaces: wakeScope(ctx) })
  if (!viewer) throw new ToolUseError('Your person was not found.')
  return { viewer, actor: { type: 'bot', slug: ctx.agent.slug, actsForUserId: ctx.userId } }
}

function loopIdArg(raw: unknown): number {
  const id = parseLoopId(raw)
  if (!id) throw new ToolUseError('loop_id must be a loop number (L-<id>).')
  return id
}

function visible(v: LoopViewer, raw: unknown) {
  const id = loopIdArg(raw)
  const loop = visibleLoop(getDb(), v, id)
  if (!loop) throw new ToolUseError(`Loop ${formatLoopId(id)} not found.`)
  return loop
}

/** Visible, and the person + bot may write in its workspace. */
function writable(c: { viewer: LoopViewer }, raw: unknown) {
  const loop = visible(c.viewer, raw)
  const why = writeRefusal(getDb(), c.viewer, loop.workspace)
  if (why) throw new ToolUseError(why)
  return loop
}

function cardIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  return raw.map(v => (typeof v === 'string' ? Number(v.replace(/^#/, '')) : v)).filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0)
}

/** Every named card must be one the person and the bot may open in that workspace. */
function requireVisibleCards(v: LoopViewer, raw: unknown, workspace: string): void {
  const ids = cardIds(raw)
  const seen = visibleCardIds(getDb(), v, ids, workspace)
  const hidden = ids.find(id => !seen.has(id))
  if (hidden != null) throw new ToolUseError(`Card #${hidden} was not found in ${workspace}.`)
}

function asToolError(err: unknown): never {
  if (err instanceof LoopError) {
    const d = err.details ?? {}
    const extra = typeof d.loop_id === 'number' ? ` (loop ${formatLoopId(d.loop_id)})` : ''
    throw new ToolUseError(`${err.message}${extra}. Nothing was changed.`)
  }
  throw err
}

/** Where a loop the bot starts lives: this chat's workspace, or a named one this view may write in. */
function startWorkspace(ctx: ToolContext, v: LoopViewer, raw: unknown): string {
  const named = typeof raw === 'string' && raw.trim() && raw.trim() !== 'all' ? raw.trim() : ''
  const ws = named || ctx.workspace
  if (!ws) throw new ToolUseError(`${ctx.agent.name || ctx.agent.slug} has no workspace it may work in with this person, so no loop can be started.`)
  if (ctx.workspace && named && named !== ctx.workspace && wakeScope(ctx)) {
    throw new ToolUseError(`In this wake you can only start loops in ${ctx.workspace}.`)
  }
  const why = writeRefusal(getDb(), v, ws)
  if (why) throw new ToolUseError(why)
  return ws
}

interface Origin {
  kind: 'chat' | 'wake'
  ref: string | null
  excerpt: string | null
  requestedBy: number | null
}

/**
 * The server-derived origin (design §8.1 step 2). A chat turn: the person who
 * typed, and their message as typed. A wake: the pointer says which card or bot
 * conversation woke the bot, and the person is the wake card's owner, else the
 * wake thread's person (obj 905164; before, a wake-opened goal had no person).
 */
export function originOf(ctx: ToolContext): Origin {
  if (ctx.cardWake) return { kind: 'wake', ref: ctx.cardWake.objectiveId > 0 ? `wake:${ctx.cardWake.objectiveId}` : `wake:L-${ctx.cardWake.loopId ?? '?'}`, excerpt: null, requestedBy: wakePersonOf(getDb(), ctx) }
  if (ctx.botWake) return { kind: 'wake', ref: `bot_conversation:${ctx.botWake.conversationId}`, excerpt: null, requestedBy: wakePersonOf(getDb(), ctx) }
  const ids = ctx.turnMessageIds ?? []
  const last = ids.length ? ids[ids.length - 1] : null
  if (last == null) return { kind: 'chat', ref: null, excerpt: null, requestedBy: ctx.userId }
  let excerpt: string | null = null
  try {
    const row = getDb().prepare("SELECT content FROM agent_chat_messages WHERE id = ? AND user_id = ? AND role = 'user'").get(last, ctx.userId) as { content?: string } | undefined
    excerpt = row?.content?.trim() || null
  } catch { /* no excerpt rather than no loop */ }
  return { kind: 'chat', ref: `chat:${last}`, excerpt, requestedBy: ctx.userId }
}

function shortLoop(l: { id: number; title: string; state: string; workspace: string; owner_bot: string }) {
  return { id: l.id, ref: formatLoopId(l.id), title: l.title, state: l.state, workspace: l.workspace, owner_bot: l.owner_bot, url: loopUrl(l.id) }
}

function boolArg(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

export async function runLoopTool(ctx: ToolContext, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (!hasLoops(ctx.agent)) throw new ToolUseError(`Tool "${fnName}" is not allowed for this agent.`)
  const db = getDb()
  if (!loopsEnabled(db)) throw new ToolUseError('Loops are switched off on this install.')
  const c = caller(ctx)
  try {
    switch (fnName) {
      case 'list_loops': {
        const role = args.role === 'helper' || args.role === 'all' ? args.role : 'owner'
        const status = typeof args.status === 'string' && (LOOP_STATUS_FILTERS as readonly string[]).includes(args.status) ? [args.status as LoopStatusFilter] : undefined
        const workspace = typeof args.workspace === 'string' && args.workspace.trim() ? args.workspace.trim() : undefined
        const limit = Math.min(50, Math.max(1, Math.trunc(Number(args.limit) || 20)))
        const out = listLoopFeed(db, c.viewer, {
          workspace,
          status,
          limit,
          ...(role === 'owner' ? { ownerBot: ctx.agent.slug } : role === 'helper' ? { helperBot: ctx.agent.slug } : {}),
        })
        return { result: { loops: out.loops, more: out.next_before != null }, summary: `Listed loops (${out.loops.length})` }
      }
      case 'get_loop': {
        const loop = visible(c.viewer, args.loop_id)
        return { result: loopDetailFor(db, c.viewer, loop), summary: `Read loop ${formatLoopId(loop.id)} (${loop.state})` }
      }
      case 'start_loop': {
        const workspace = startWorkspace(ctx, c.viewer, args.workspace)
        if (args.card_ids != null) requireVisibleCards(c.viewer, args.card_ids, workspace)
        const key = parseLoopIdempotencyKey(args.idempotency_key)
        const title = typeof args.title === 'string' ? args.title : ''
        const fingerprint = key ? loopKeyFingerprint({ userId: c.viewer.userId, keyId: null, bot: ctx.agent.slug }, workspace, key) : null
        const origin = originOf(ctx)
        const outcome = db.transaction(() => {
          if (fingerprint) {
            const prior = findLoopByFingerprint(db, workspace, fingerprint)
            if (prior) {
              if (!sameLoopTitle(prior.title, title)) {
                throw new ToolUseError(`idempotency_key already started ${formatLoopId(prior.id)} "${prior.title}". Use a new key for different work. Nothing was started.`)
              }
              return { reused: prior }
            }
          }
          if (args.file_anyway !== true) {
            const dup = findPossibleDuplicateLoop(db, c.viewer, workspace, title)
            if (dup) return { duplicate: dup }
            // obj 902839: a chat request about work one of this bot's open loops
            // already tracks goes INTO that loop (an update quoting the request, and
            // any cards linked there) instead of opening a second loop.
            const related = relatedChatLoop(ctx, workspace, `${title}\n${typeof args.goal === 'string' ? args.goal : ''}`, origin)
            if (related) {
              const body = relatedRequestUpdate(title, args.goal, origin)
              postLoopUpdate(db, related.id, { actor: c.actor, body })
              const linked = args.card_ids != null ? linkCards(db, related.id, args.card_ids, { actor: c.actor, includeChildren: true }) : null
              return { attached: related, linked }
            }
          }
          return {
            created: createLoop(db, {
              actor: c.actor,
              workspace,
              title: args.title,
              goal: args.goal,
              context: args.context,
              requestedByUserId: origin.requestedBy,
              originKind: origin.kind,
              originRef: origin.ref,
              originExcerpt: origin.excerpt,
              originWhy: args.origin_why,
              plainSummary: args.plain_summary,
              cardIds: args.card_ids,
              includeChildren: true,
              eventMeta: fingerprint ? { idem: fingerprint } : undefined,
            }),
          }
        })()
        if ('reused' in outcome && outcome.reused) {
          const l = outcome.reused
          return {
            result: { started: false, reused: true, loop: shortLoop(l), note: `This is ${formatLoopId(l.id)}, which you already started for this request. Nothing new was started.` },
            summary: `${formatLoopId(l.id)} was already started for this request: ${l.title}`,
          }
        }
        if ('duplicate' in outcome && outcome.duplicate) {
          const d = outcome.duplicate
          return {
            result: {
              started: false,
              possible_duplicate: { id: d.id, ref: formatLoopId(d.id), title: d.title, state: d.state, owner_bot: d.owner_bot, url: loopUrl(d.id) },
              note: `${formatLoopId(d.id)} "${d.title}" is already open in ${workspace}. Nothing was started. If it is the same work, post the request as an update on it; if it is genuinely different, call start_loop again with file_anyway: true.`,
            },
            summary: `Possible duplicate of ${formatLoopId(d.id)}: nothing was started`,
          }
        }
        if ('attached' in outcome && outcome.attached) {
          const a = outcome.attached
          const ref = formatLoopId(a.id)
          return {
            result: {
              started: false,
              attached: true,
              loop: shortLoop(a),
              matched_by: a.reason === 'named' ? 'the request names it' : `shared words: ${a.shared.join(', ')}`,
              ...(outcome.linked ? { cards: outcome.linked } : {}),
              note: `${ref} "${a.title}" is your open loop for this work, so the request was added to it as an update instead of starting a new loop. Tell the person in one line ("Added to ${ref} ${a.title}.") and do the work on ${ref}: file its cards with loop_id ${a.id}. Only if this is genuinely separate work, call start_loop again with file_anyway: true.`,
            },
            summary: `Added the request to ${ref}: ${a.title}`,
          }
        }
        const created = (outcome as { created: ReturnType<typeof createLoop> }).created
        const l = created.loop
        return {
          result: {
            started: true,
            loop: shortLoop(l),
            cards: created.cards,
            note: `Started ${formatLoopId(l.id)}. Tell the person in one line ("Started ${formatLoopId(l.id)} ${l.title}. I'll track it there.") and track the work on the loop from now on.`,
          },
          summary: `Started loop ${formatLoopId(l.id)}: ${l.title}`,
        }
      }
      case 'post_loop_update': {
        const loop = writable(c, args.loop_id)
        const r = postLoopUpdate(db, loop.id, { actor: c.actor, body: args.body })
        return { result: { ok: true, ...r, ref: formatLoopId(loop.id), url: loopUrl(loop.id) }, summary: `Posted an update on ${formatLoopId(loop.id)}` }
      }
      case 'link_loop_cards': {
        const loop = writable(c, args.loop_id)
        requireVisibleCards(c.viewer, args.card_ids, loop.workspace)
        const r = linkCards(db, loop.id, args.card_ids, { actor: c.actor, includeChildren: boolArg(args.include_children, true), move: args.move === true })
        return { result: { ok: true, ...r, ref: formatLoopId(loop.id) }, summary: `Linked ${r.linked.length + r.inherited.length} card(s) to ${formatLoopId(loop.id)}` }
      }
      case 'unlink_loop_card': {
        const loop = writable(c, args.loop_id)
        const cardId = Number(args.card_id)
        if (!Number.isSafeInteger(cardId) || cardId <= 0) throw new ToolUseError('card_id must be a card number.')
        requireVisibleCards(c.viewer, [cardId], loop.workspace)
        const r = unlinkCard(db, loop.id, cardId, { actor: c.actor, includeChildren: args.include_children === true })
        return { result: { ok: true, ...r, ref: formatLoopId(loop.id) }, summary: `Took card #${cardId} out of ${formatLoopId(loop.id)}` }
      }
      case 'add_loop_helper': {
        const loop = writable(c, args.loop_id)
        const r = addHelper(db, loop.id, args.bot, { actor: c.actor, checkBot: (slug, ws) => loopBotRefusal(slug, ws) })
        return { result: { ok: true, ...r, ref: formatLoopId(loop.id) }, summary: `Added ${String(args.bot)} as a helper on ${formatLoopId(loop.id)}` }
      }
      case 'remove_loop_helper': {
        const loop = writable(c, args.loop_id)
        const r = removeHelper(db, loop.id, args.bot, { actor: c.actor })
        return { result: { ok: true, ...r, ref: formatLoopId(loop.id) }, summary: `Removed ${String(args.bot)} from ${formatLoopId(loop.id)}` }
      }
      case 'handoff_loop': {
        const loop = writable(c, args.loop_id)
        const after = handoffLoop(db, loop.id, {
          actor: c.actor,
          toBot: args.to_bot,
          note: args.note,
          keepOldOwnerAsHelper: boolArg(args.keep_as_helper, true),
          checkBot: (slug, ws) => loopBotRefusal(slug, ws),
        })
        // The new owner is woken with the note (design §5.1 handoff).
        try {
          const { enqueueLoopWake } = await import('./loop-wakes.js')
          enqueueLoopWake(db, { loopId: after.id, kind: 'handoff', why: `${ctx.agent.name || ctx.agent.slug} handed this loop to you`, userId: ctx.userId })
        } catch { /* the new owner still sees it in its loops block */ }
        return { result: { ok: true, loop: shortLoop(after) }, summary: `Handed ${formatLoopId(loop.id)} to ${after.owner_bot}` }
      }
      case 'complete_loop': {
        const loop = writable(c, args.loop_id)
        const after = completeLoop(db, loop.id, { actor: c.actor, summary: args.summary, outcomes: args.outcomes, fyi: args.fyi }, hostCardShippedNothing(db))
        return {
          result: { ok: true, loop: shortLoop(after), note: completionNote(formatLoopId(after.id), after.state) },
          summary: after.state === 'closed' ? `Completed ${formatLoopId(after.id)} as FYI; it is archived` : `Marked ${formatLoopId(after.id)} complete; it waits for review`,
        }
      }
    }
  } catch (err) {
    if (err instanceof ToolUseError) throw err
    asToolError(err)
  }
  throw new ToolUseError(`Unknown tool "${fnName}".`)
}

/**
 * The loop a chat tool names (create_objective / repo_session_start /
 * message_bot `loop_id`): visible to this turn's view, open or in review, in a
 * workspace the person and the bot may write in, and one this bot works on as
 * its owner or an active helper. Since obj 902860 (L-27 B7) a helper may file a
 * card into the loop as well; `writable` already refused a bot that may not work
 * in the loop's workspace, so being a helper opens no workspace.
 */
export function loopForChatTool(ctx: LoopTurn, raw: unknown): { id: number; workspace: string; owner_bot: string; title: string } {
  const db = getDb()
  if (!loopsEnabled(db)) throw new ToolUseError('Loops are switched off on this install; leave loop_id out.')
  const c = caller(ctx)
  const loop = writable(c, raw)
  if (loop.state !== 'open' && loop.state !== 'review') throw new ToolUseError(`Loop ${formatLoopId(loop.id)} is ${loop.state}; a person must reopen it first. Nothing was changed.`)
  if (!loopBotRole(db, loop, ctx.agent.slug)) throw new ToolUseError(`Loop ${formatLoopId(loop.id)} is not one you work on. Nothing was changed.`)
  return { id: loop.id, workspace: loop.workspace, owner_bot: loop.owner_bot, title: loop.title }
}

/** Link a freshly filed card to a loop, as the bot of this turn (inside the filing transaction). */
export function linkFiledCard(ctx: Pick<ToolContext, 'agent' | 'userId'>, loopId: number, cardId: number): void {
  linkCards(getDb(), loopId, [cardId], { actor: { type: 'bot', slug: ctx.agent.slug, actsForUserId: ctx.userId }, includeChildren: false, filedByActor: true })
}

/**
 * obj 902839: post a plain-language note on a loop this bot may write (owner or
 * helper), e.g. "an action you asked for did not run". Never throws: returns
 * whether the note landed. Off / no loop tools / not writable / an outside-agent
 * turn = false.
 */
export function noteOnLoop(ctx: ToolContext, loopId: unknown, body: string): boolean {
  // obj 904207: a turn that delivers an outside agent's message writes nothing on a loop.
  if (ctx.outsideAgentTurn) return false
  try {
    const db = getDb()
    if (!hasLoops(ctx.agent) || !loopsEnabled(db)) return false
    const c = caller(ctx)
    const loop = writable(c, loopId)
    postLoopUpdate(db, loop.id, { actor: c.actor, body })
    return true
  } catch {
    return false
  }
}

/**
 * obj 902839: the open loop of THIS bot a chat request belongs to, or null.
 * Only for a chat turn with a person (a wake has no request from the owner) and
 * only a loop the bot may still write as its owner. `requestText` is matched by
 * words and by a named loop (`L-21`); the person's own message only by a named
 * loop (see `findRelatedOpenLoop`).
 */
function relatedChatLoop(ctx: ToolContext, workspace: string, requestText: string, origin: Origin = originOf(ctx)): RelatedLoop | null {
  if (ctx.cardWake || ctx.botWake || origin.kind !== 'chat') return null
  const db = getDb()
  if (!hasLoops(ctx.agent) || !loopsEnabled(db)) return null
  const related = findRelatedOpenLoop(db, { ownerBot: ctx.agent.slug, workspace, requestText, namedText: origin.excerpt ?? '' })
  if (!related) return null
  try {
    loopForChatTool(ctx, related.id)
  } catch {
    return null
  }
  return related
}

/** The update a related request leaves on its loop: what was asked, in the person's words when there are some. */
function relatedRequestUpdate(title: string, goal: unknown, origin: Origin): string {
  const quoted = origin.excerpt ? `\n\nThe request, as typed: "${origin.excerpt.slice(0, 1500)}"` : ''
  const goalLine = typeof goal === 'string' && goal.trim() ? ` Goal: ${goal.trim().slice(0, 500)}` : ''
  return `New request on this loop from chat: ${title.slice(0, 200)}.${goalLine}${quoted}`
}

/**
 * The open loop a standalone card filed from chat goes to instead of a new
 * one (obj 902839), or null. The card's own title and done-when are its request.
 */
export function relatedLoopForNewCard(ctx: ToolContext, p: { workspace: string; title: string; doneWhen?: string | null }): RelatedLoop | null {
  return relatedChatLoop(ctx, p.workspace, `${p.title}\n${p.doneWhen ?? ''}`)
}

/**
 * Open a new loop for a standalone card filed from chat with no loop_id of its
 * own (obj 902704): every card started from chat belongs to an open loop. Owned
 * by the bot of this turn, in the card's own workspace; the origin (requester,
 * pointer, quoted request) comes from the turn itself the same way start_loop's
 * does, never from an argument. Called inside the card's own filing transaction;
 * returns the new loop's id.
 */
export function autoOpenLoopForNewCard(ctx: ToolContext, p: { workspace: string; title: string; goal: string; cardId: number }): number {
  const origin = originOf(ctx)
  const created = createLoop(getDb(), {
    actor: { type: 'bot', slug: ctx.agent.slug, actsForUserId: ctx.userId },
    workspace: p.workspace,
    title: p.title.slice(0, 200) || 'Untitled',
    goal: (p.goal || p.title).slice(0, 2000) || 'Finish this card.',
    originKind: origin.kind,
    originRef: origin.ref,
    originExcerpt: origin.excerpt,
    requestedByUserId: origin.requestedBy,
    cardIds: [p.cardId],
    includeChildren: false,
  })
  return created.loop.id
}

/**
 * The bot's loops block for a chat turn, card wake or bot-to-bot wake (design
 * §8.4). '' unless loops are on and this bot has the loop tools. The old
 * open-loops.md block was removed (obj 902226), so nothing else fills the slot.
 */
export function chatLoopsPromptBlock(p: { agent: Pick<ChatAgent, 'tools' | 'slug'>; userId: number; username: string; workspace?: string | null; wake?: boolean; now?: Date }): string {
  try {
    if (!hasLoops(p.agent)) return ''
    const db = getDb()
    if (!loopsEnabled(db)) return ''
    const viewer = loopViewerForBot(db, { userId: p.userId, slug: p.agent.slug, workspaces: p.wake ? [p.workspace ?? ''].filter(Boolean) : null })
    if (!viewer) return ''
    return loopsPromptBlock({ db, viewer, slug: p.agent.slug, username: p.username, now: p.now })
  } catch {
    return ''
  }
}
