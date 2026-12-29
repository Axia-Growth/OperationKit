/**
 * The ONE rule for which bot owns a card (obj 900956, audit finding 3).
 *
 * Before this, three places answered "whose card is this?" three ways: the High
 * Agency supervisor and the wake brief read only `agent_context`, and bot
 * approval read `owner_bot` first and `agent_context` second. A card a bot
 * filed from chat carries `owner_bot` and may be worked by a different
 * `agent_context`, so the bot's own wake and the daily supervisor did not see
 * it as the bot's card.
 *
 * The rule, in order:
 *
 *  1. `owner_bot`, when set. It is resolved through the bot registry (id, name,
 *     alias or chat slug); a name the registry does not know is matched against
 *     the chat bots installed here (name or slug). A value nothing here answers
 *     to is still an owner: an outside bot with no chat slug. `agent_context` is
 *     NOT consulted once `owner_bot` is set, so the two can disagree and
 *     `owner_bot` wins.
 *  2. Else `agent_context`, when it is a bot's chat slug and not the default
 *     agent (`general` sits on every persona-less card and proves nothing). A
 *     chat slug is one the registry lists (matched as a slug only: a worker
 *     persona `cfo` is not the bot NAMED "CFO"), an installed chat bot's slug,
 *     or a slug that was given High Agency.
 *  3. Else no bot owns the card.
 *
 * One guard, carried over from bot approval (review of PR 797): when a chat bot
 * filed the card and works it under its own slug (`agent_chat_cards`), an
 * `owner_bot` that resolves to a bot which does NOT answer to that slug is a
 * display-name collision, not ownership. Such a card has no single owner here
 * (null), so no bot may close it as its own work.
 */
import type { Database } from 'better-sqlite3'
import { DEFAULT_AGENT_CONTEXT } from '@operationkit/shared'
import { loadChatAgents, builtinsEnabled } from '../agent-chat/agent-defs.js'
import { allBotConfigs, applyBotConfig } from '../agent-chat/bot-config.js'
import { listBots, listConfiguredBots, registryKey, type BotDefinition } from './bot-registry.js'

/** An installed chat bot: its slug and display name. */
export interface ChatBotRef {
  slug: string
  name: string
  /** Other names it answers to, e.g. a built-in bot's default-brand name (obj 901033). */
  aliases?: string[]
}

export interface CardOwnerBot {
  /** Registry id (the canonical `owner_bot` value) when the owner is a registered bot, else null. */
  botId: string | null
  /** What a person reads. */
  name: string
  /** Chat slugs the owner answers to, lower-cased. Empty for a bot with no chat agent here. */
  slugs: string[]
  /** Which card field named the owner. */
  via: 'owner_bot' | 'agent_context'
  /**
   * obj 902860: the slugs in `slugs` that come ONLY from the automatic match of
   * a built-in role to the installed agent (no `settings.bot_agent_slugs` entry
   * names them). They count for wakes and routing, never for an approval: see
   * `ownerHasSlug(..., { approval: true })`.
   */
  autoSlugs?: string[]
}

/** The card fields the rule reads. */
export interface OwnedCard {
  id?: number | null
  owner_bot?: string | null
  agent_context?: string | null
}

export interface CardOwnerOptions {
  /** Installed chat bots. Default: the agent files loaded on this install. */
  chatBots?: ChatBotRef[]
  /**
   * The chat bot the caller is acting as (a chat turn, a bot's Work tab). It is
   * installed by definition, so it counts as a chat bot even when the agent-file
   * list does not carry it (e.g. a bot-page-only or test bot). It also answers
   * to the registry bot `botForAgentSlug` gives it: that is the `owner_bot` the
   * platform writes on the cards this bot files (`ownerBotName`), matched by
   * id or name when no registry entry lists its slug.
   */
  actingBot?: ChatBotRef
}

const CHAT_BOT_CACHE_MS = 30_000
let chatBotCache: { at: number; bots: ChatBotRef[] } | null = null

/** Chat bots installed on this board (slug + display name), cached for 30s. */
export function installedChatBots(): ChatBotRef[] {
  const now = Date.now()
  if (!chatBotCache || now - chatBotCache.at > CHAT_BOT_CACHE_MS) {
    let bots: ChatBotRef[] = []
    try {
      const loaded = loadChatAgents({ env: process.env, includeDemo: false, includeBuiltins: builtinsEnabled(process.env) })
      let configs: ReturnType<typeof allBotConfigs> = new Map()
      try { configs = allBotConfigs() } catch { /* no table yet → every bot is its file */ }
      bots = loaded.agents.map(a => applyBotConfig(a, configs.get(a.slug))).map(a => ({ slug: a.slug, name: a.name, aliases: a.aliases }))
    } catch {
      bots = []
    }
    chatBotCache = { at: now, bots }
  }
  return chatBotCache.bots
}

/** Test seam: forget the cached chat bot list. */
export function clearInstalledChatBotCache(): void {
  chatBotCache = null
}

const lower = (v: unknown): string => String(v ?? '').trim().toLowerCase()

/**
 * Build the rule once (registry, chat bots and High Agency slugs are read a
 * single time) and apply it to many cards. `cardOwnerBot` is the one-card form.
 */
export function cardOwnerResolver(db: Database, opts: CardOwnerOptions = {}): (card: OwnedCard) => CardOwnerBot | null {
  let bots: BotDefinition[]
  // A caller that names the installed chat bots gets the role match computed from that same list.
  const roleOpts = opts.chatBots ? { installed: opts.chatBots.map(c => c.slug) } : {}
  try { bots = listBots(db, roleOpts) } catch { bots = listBots() }
  // obj 902860: what the operator's own rows give each bot, to tell an
  // automatically matched role slug from a configured one (same order, 1:1).
  let configured: BotDefinition[] = bots
  try { configured = listConfiguredBots(db) } catch { configured = bots }
  const autoSlugsOf = (b: BotDefinition): string[] => {
    const base = configured[bots.indexOf(b)]
    if (!base || base.id !== b.id) return []
    const own = new Set(base.agent_slugs.map(lower))
    return b.agent_slugs.map(lower).filter(s => !own.has(s))
  }
  const listed = opts.chatBots ?? installedChatBots()
  const acting = opts.actingBot
  const chatBots = acting && !listed.some(c => lower(c.slug) === lower(acting.slug)) ? [...listed, acting] : listed

  const highAgency = new Set<string>()
  try {
    for (const r of db.prepare('SELECT slug FROM agent_chat_high_agency').all() as { slug: string }[]) highAgency.add(lower(r.slug))
  } catch { /* no High Agency table */ }

  let filedBy: { get(id: number): unknown } | null = null
  try { filedBy = db.prepare('SELECT agent_slug FROM agent_chat_cards WHERE objective_id = ?') } catch { filedBy = null }

  /**
   * The registry bot a chat slug belongs to BY THE OPERATOR'S OWN ROWS. The
   * automatic role match (obj 902860) is deliberately one-way: it makes a card
   * owned by a role NAME the installed agent's card, and changes nothing about
   * a card that names the agent's own slug or chat name.
   */
  function configuredBySlug(key: string): BotDefinition | undefined {
    const i = configured.findIndex(b => b.agent_slugs.some(s => registryKey(s) === key))
    return i >= 0 && bots[i]?.id === configured[i].id ? bots[i] : undefined
  }
  const actingKey = acting ? registryKey(acting.slug) : ''
  const actingReg = acting
    ? configuredBySlug(actingKey) ??
      bots.find(b => registryKey(b.id) === actingKey || registryKey(b.name) === actingKey)
    : undefined
  const fromRegistry = (b: BotDefinition, via: CardOwnerBot['via']): CardOwnerBot => {
    const slugs = b.agent_slugs.map(lower)
    if (acting && b === actingReg && !slugs.includes(lower(acting.slug))) slugs.push(lower(acting.slug))
    const autoSlugs = autoSlugsOf(b)
    return autoSlugs.length ? { botId: b.id, name: b.name, slugs, via, autoSlugs } : { botId: b.id, name: b.name, slugs, via }
  }
  /** The registry bot a chat slug belongs to. Slug match only: never by id or name. */
  const bySlug = (slug: string): BotDefinition | undefined => configuredBySlug(registryKey(slug))
  const fromChat = (c: ChatBotRef, via: CardOwnerBot['via']): CardOwnerBot => {
    const reg = bySlug(c.slug)
    return reg ? fromRegistry(reg, via) : { botId: null, name: c.name, slugs: [lower(c.slug)], via }
  }

  /** The chat slug that filed this card AND works it, or null. */
  const chatFiledSlug = (card: OwnedCard, ctx: string): string | null => {
    if (!filedBy || card.id == null || !ctx || ctx === DEFAULT_AGENT_CONTEXT) return null
    try {
      const row = filedBy.get(Number(card.id)) as { agent_slug: string } | undefined
      return row && lower(row.agent_slug) === ctx ? ctx : null
    } catch {
      return null
    }
  }

  return (card) => {
    const explicit = String(card.owner_bot ?? '').trim()
    const ctx = lower(card.agent_context)

    if (explicit) {
      const key = registryKey(explicit)
      const reg = bots.find(b =>
        registryKey(b.id) === key || registryKey(b.name) === key || b.aliases.some(a => registryKey(a) === key),
      ) ?? bySlug(explicit)
      const chat = reg ? undefined : chatBots.find(c =>
        registryKey(c.name) === key || registryKey(c.slug) === key || (c.aliases ?? []).some(a => registryKey(a) === key))
      const owner: CardOwnerBot = reg
        ? fromRegistry(reg, 'owner_bot')
        : chat
          ? fromChat(chat, 'owner_bot')
          : { botId: null, name: explicit, slugs: [], via: 'owner_bot' }
      const filed = chatFiledSlug(card, ctx)
      if (filed && !owner.slugs.includes(filed)) return null
      return owner
    }

    if (!ctx || ctx === DEFAULT_AGENT_CONTEXT) return null
    const reg = bySlug(ctx)
    if (reg) return fromRegistry(reg, 'agent_context')
    const chat = chatBots.find(c => lower(c.slug) === ctx)
    if (chat) return fromChat(chat, 'agent_context')
    if (highAgency.has(ctx)) return { botId: null, name: ctx, slugs: [ctx], via: 'agent_context' }
    return null
  }
}

/** The bot that owns this card, or null when no bot does. See the rule at the top of this file. */
export function cardOwnerBot(card: OwnedCard, db: Database, opts: CardOwnerOptions = {}): CardOwnerBot | null {
  return cardOwnerResolver(db, opts)(card)
}

/**
 * Does the bot with this chat slug own the card?
 *
 * `approval: true` (obj 902860) is for a check that lets a bot MERGE or act
 * under Full Auto: a slug the bot got only from the automatic built-in role
 * match does not count there, so that match never widens what a grant covers.
 * An explicit `settings.bot_agent_slugs` entry still does, as before.
 */
export function ownerHasSlug(owner: CardOwnerBot | null, slug: string, opts: { approval?: boolean } = {}): boolean {
  if (!owner || !owner.slugs.includes(lower(slug))) return false
  return !(opts.approval && (owner.autoSlugs ?? []).includes(lower(slug)))
}

/** Of these cards, the ids the bot with this chat slug owns ("your cards"). */
export function cardIdsOwnedByBot(db: Database, slug: string, cards: OwnedCard[], opts: CardOwnerOptions = {}): number[] {
  const owner = cardOwnerResolver(db, opts)
  return cards.filter(c => c.id != null && ownerHasSlug(owner(c), slug)).map(c => Number(c.id))
}

/**
 * Does a stored `agent_slug` value (as written on a `decisions` row) name the
 * bot with this chat slug?
 *
 * A worker raising a decision writes `decisions.agent_slug` straight from the
 * card's `owner_bot` field (`POST /api/decisions`), which can be the chat slug
 * OR the display name a card was filed with (e.g. "Operation Kit Dev" instead
 * of "operation-kit-dev") — unlike `agent_context`, `owner_bot` is free text
 * resolved only at READ time, by this same rule. A plain case-insensitive
 * string match against the wake's slug therefore missed decision #2243 (obj
 * 905231): its `agent_slug` was the display name. Resolve it through the same
 * owner rule `cardOwnerBot` uses for `owner_bot` (registry id/name/alias, then
 * installed chat bots by slug/name/alias) before comparing, so a decision
 * works whichever form its `agent_slug` was written in — no data migration
 * needed for rows written before this fix.
 */
export function agentSlugAnswersTo(db: Database, agentSlug: string | null | undefined, slug: string): boolean {
  const value = String(agentSlug ?? '').trim()
  const target = lower(slug)
  if (!value || !target) return false
  if (lower(value) === target) return true
  return ownerHasSlug(cardOwnerBot({ owner_bot: value }, db), slug)
}
