/**
 * The bot registry (obj 900323, constraint C1 / decision D2 / gate G4).
 *
 * `validateOwnerBot` in `@operationkit/shared` checks a STRING — length and
 * charset. It answers "is this text safe to store", never "is this a bot that
 * exists". So `owner_bot: "Operaton Kit"` is accepted today and the card is
 * owned by a typo; `"Operation Kit"` and `"Grok: Operation Kit"` are stored as
 * two different owners of the same thing. Four competing spellings with silent
 * misroutes is worse than no field.
 *
 * This module is the existence check. It is deliberately SMALL and deliberately
 * DATA:
 *
 *  - A bot is `{ id, name, aliases }`. `id` is the canonical form written to
 *    `objectives.owner_bot`; everything in `aliases` resolves to it.
 *  - Resolution is case-insensitive and whitespace-insensitive, so a model that
 *    writes "operation kit" is routed, not silently misfiled.
 *  - An unknown name is a REFUSAL that names the valid bots. It is never
 *    coerced to a default and never inferred from the calling credential: a
 *    shared agent key files for every bot, and a key LABEL is the key owner's
 *    free text — deriving ownership from it would be guessing with extra steps.
 *
 * ## What this registry does NOT claim
 *
 * Registry membership is an identity, not an assignment. The exposed connector
 * schema still carries no `owner_bot` field, so nothing here asserts that a
 * named bot is wired to a connector, a seat, or a webhook destination. A bot
 * that resolves is a bot whose NAME is known; what it can reach is decided
 * elsewhere, by the authorizing person's own access.
 *
 * ## Operator-extensible without a deploy
 *
 * `settings.bot_registry` may hold a JSON array of `{id, name, aliases}` which
 * REPLACES the built-in list. Malformed JSON falls back to the built-in list and
 * logs — a broken settings row must not make every card unownable.
 *
 * ## Install-local chat slugs (obj 900430)
 *
 * `settings.bot_agent_slugs` may hold a JSON object `{ "<bot>": ["slug", ...] }`
 * which ADDS chat-agent slugs to an existing bot (the key resolves like an
 * `owner_bot` value: id, name or alias). It never removes a slug, never
 * creates a bot, and never moves a slug another bot already owns.
 *
 * This is how an install registers chat bots under its OWN org-specific slugs
 * (e.g. `<org>-cfo`). Those slugs must not live in this file: the OSS public
 * sync name-scrubs business identity out of source, so an org's slugs written
 * here ship to a public install as placeholders that no real install can use.
 * As install DATA they are never scrubbed, and the public source stays generic.
 * The `your-org-*` slugs below are the shipped example files'
 * (`docs/bots/trial-roster/`) placeholders, generic in both trees.
 *
 * ## Built-in roles resolve to the agents installed here (obj 902860, L-27 B7)
 *
 * A built-in role whose only chat slug is a `your-org-<role>` placeholder
 * (chief of staff, CFO, CTO) used to route nowhere until someone hand-wrote
 * `settings.bot_agent_slugs`. `listBots(db)` now also gives such a role the ONE
 * installed chat agent whose slug ends in `-<role>` (an install's own copy of
 * the shipped example, e.g. `<org>-cto`), the same pairing "Register this bot"
 * pre-selects. Rules, in order (`resolveInstalledRoles`):
 *  1. an explicit `settings.bot_agent_slugs` entry for the role wins: nothing
 *     is resolved automatically for that role;
 *  2. a role that already has an installed agent under one of its own slugs is
 *     left as it is;
 *  3. exactly one installed, unowned agent matches: it becomes the role;
 *  4. none, or more than one: the role stays UNRESOLVED and says why. Never a
 *     guess, never the first match.
 * Nothing is written to settings: the result follows the installed agent files.
 * It is ONE-WAY and an identity only. It answers "which installed agent stands
 * behind this role name" (`listBots`, and through it `cardOwnerBot`: a card
 * owned by "CTO" reaches that agent's wakes and own-card tools). It does not
 * answer the reverse: `botForAgentSlug` reads the operator's own rows, so the
 * agent's threads, grants, registration and the owner written on cards it
 * files are unchanged. An automatically matched slug is marked
 * (`CardOwnerBot.autoSlugs`) and never counts for a merge or Full Auto check.
 * No tool, workspace, secret, connector or approval is read or granted here.
 * Off switch: `settings.bot_registry_auto_roles = '0'`.
 */
import type { Database } from 'better-sqlite3'
import { validateOwnerBot } from '@operationkit/shared'
import { installedChatBots } from './card-owner.js'

export interface BotDefinition {
  /** Canonical `owner_bot` value. Must satisfy validateOwnerBot. */
  id: string
  /** What a person sees. */
  name: string
  /** Other spellings that resolve to `id`. Matched case/space-insensitively. */
  aliases: string[]
  /** Chat agent slugs whose threads this bot owns. */
  agent_slugs: string[]
}

/**
 * The built-in registry. One entry per bot that actually exists as a thing a
 * person talks to. Keep it short: an entry here is a promise that the name
 * routes somewhere.
 */
export const BUILT_IN_BOTS: BotDefinition[] = [
  {
    id: 'Operation Kit',
    name: 'Operation Kit',
    aliases: ['Grok: Operation Kit', 'OperationKit', 'operation-kit', 'operationkit', 'okit'],
    agent_slugs: ['operation-kit', 'operationkit'],
  },
  {
    id: 'Grok: General',
    name: 'General',
    aliases: ['General', 'general', 'cos'],
    // 'your-org-general' is the trial example chat bot's slug (obj
    // 900371) — same identity, a second chat surface, scoped to one workspace.
    // An install adds its real slug via settings.bot_agent_slugs (obj 900430).
    agent_slugs: ['general', 'your-org-general'],
  },
  {
    id: 'Grok: General',
    name: 'General',
    aliases: ['General', 'grok-general'],
    agent_slugs: ['general'],
  },
  {
    // New bots (obj 900371, Operator-approved trial). Namespaced agent_slugs
    // deliberately avoid the bare 'cfo'/'cto' slugs: those already belong to
    // the session-worker executive roster in the `agents` registry table
    // (DEFAULT_AGENT_SEED / an operator's seed.agents.json) and reusing them
    // for a chat-bot agent file would either 409 on install or, with
    // overwrite:true, silently clobber the production card-routing roster.
    id: 'Grok: CFO',
    name: 'CFO',
    aliases: ['CFO', 'Example CFO', 'grok-cfo'],
    agent_slugs: ['your-org-cfo'],
  },
  {
    id: 'Grok: CTO',
    name: 'CTO',
    aliases: ['CTO', 'Example CTO', 'grok-cto'],
    agent_slugs: ['your-org-cto'],
  },
]

/** Lower-cased, collapsed whitespace, `:` and `-`/`_` folded out — the match key. */
export function registryKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .replace(/:/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseOverride(raw: string | null | undefined): BotDefinition[] | null {
  if (!raw || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const out: BotDefinition[] = []
    for (const item of parsed) {
      const b = item as Partial<BotDefinition>
      if (typeof b.id !== 'string' || !validateOwnerBot(b.id).ok) return null
      out.push({
        id: b.id.trim(),
        name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : b.id.trim(),
        aliases: Array.isArray(b.aliases) ? b.aliases.filter((a): a is string => typeof a === 'string') : [],
        agent_slugs: Array.isArray(b.agent_slugs) ? b.agent_slugs.filter((a): a is string => typeof a === 'string') : [],
      })
    }
    return out
  } catch {
    return null
  }
}

/** The settings key holding install-local chat slugs per bot. */
export const BOT_AGENT_SLUGS_SETTING = 'bot_agent_slugs'

/** Same shape rule as an agent file's slug (`AGENT_SLUG_RE` in agent-file.ts). */
const CHAT_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
export function isValidChatSlug(raw: unknown): raw is string {
  return typeof raw === 'string' && CHAT_SLUG_RE.test(raw)
}

/**
 * Parse `settings.bot_agent_slugs`. Returns null when the row is not a JSON
 * object; otherwise each key with its valid, de-duplicated slugs (invalid
 * slugs are dropped with a warning — never coerced).
 */
export function parseInstallSlugMap(raw: string | null | undefined): Record<string, string[]> | null {
  if (!raw || !raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const out: Record<string, string[]> = {}
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    const list = Array.isArray(val) ? val : [val]
    const slugs: string[] = []
    for (const s of list) {
      if (!isValidChatSlug(s)) {
        console.warn(`[bots] settings.${BOT_AGENT_SLUGS_SETTING}: ignoring invalid slug ${JSON.stringify(s)} for "${key}"`)
        continue
      }
      if (!slugs.includes(s)) slugs.push(s)
    }
    out[key] = slugs
  }
  return out
}

/** The raw install slug map (`{}` when unset or unreadable). */
export function readInstallSlugMap(db?: Database): Record<string, string[]> {
  if (!db) return {}
  let raw: string | null = null
  try {
    raw = (db.prepare('SELECT value FROM settings WHERE key = ?').get(BOT_AGENT_SLUGS_SETTING) as { value: string } | undefined)?.value ?? null
  } catch {
    return {}
  }
  const map = parseInstallSlugMap(raw)
  if (!map) {
    console.warn(`[bots] settings.${BOT_AGENT_SLUGS_SETTING} is not a JSON object — ignoring it`)
    return {}
  }
  return map
}

/** First bot whose id, name or alias matches `raw` — the same order `resolveBot` uses. */
export function findBotIndex(bots: BotDefinition[], raw: string): number {
  const key = registryKey(raw)
  return bots.findIndex(b => registryKey(b.id) === key || registryKey(b.name) === key || b.aliases.some(a => registryKey(a) === key))
}

function findBot(bots: BotDefinition[], raw: string): BotDefinition | undefined {
  const key = registryKey(raw)
  return bots.find(b => registryKey(b.id) === key || registryKey(b.name) === key || b.aliases.some(a => registryKey(a) === key))
}

/**
 * Fold the install slug map into a bot list. Additive only: an unknown bot key
 * is skipped, and a slug that already belongs to a DIFFERENT bot stays with
 * that bot (first owner wins), so a settings row can never reroute an
 * existing thread.
 */
export function applyInstallSlugs(bots: BotDefinition[], map: Record<string, string[]>): BotDefinition[] {
  const out = bots.map(b => ({ ...b, agent_slugs: [...b.agent_slugs] }))
  const owner = new Map<string, string>()
  for (const b of out) for (const s of b.agent_slugs) if (!owner.has(registryKey(s))) owner.set(registryKey(s), b.id)
  for (const [botKey, slugs] of Object.entries(map)) {
    const bot = findBot(out, botKey)
    if (!bot) {
      console.warn(`[bots] settings.${BOT_AGENT_SLUGS_SETTING}: "${botKey}" is not a bot in this registry — ignoring its slugs`)
      continue
    }
    for (const slug of slugs) {
      const held = owner.get(registryKey(slug))
      if (held && held !== bot.id) {
        console.warn(`[bots] settings.${BOT_AGENT_SLUGS_SETTING}: "${slug}" already belongs to ${held} — not adding it to ${bot.id}`)
        continue
      }
      if (!held) {
        bot.agent_slugs.push(slug)
        owner.set(registryKey(slug), bot.id)
      }
    }
  }
  return out
}

/**
 * Every bot this install knows about: built-ins unless an operator overrode
 * them, plus the install-local chat slugs from `settings.bot_agent_slugs`.
 */
export function listBots(db?: Database, opts: ListBotsOptions = {}): BotDefinition[] {
  const configured = listConfiguredBots(db)
  // obj 902860: only with a database (an install), never for the bare built-in list.
  if (!db || !autoRolesEnabled(db)) return configured
  return resolveInstalledRoles(configured, opts.installed ?? installedSlugs(), readInstallSlugMap(db)).bots
}

/**
 * The registry exactly as the operator's own rows make it (built-ins or
 * `bot_registry`, plus additions and `bot_agent_slugs`), WITHOUT the automatic
 * role resolution. A settings write validates against this, so an explicit
 * entry can always claim a slug the automatic match would have given elsewhere.
 */
export function listConfiguredBots(db?: Database): BotDefinition[] {
  const base = baseBots(db)
  const additions = readRegistryAdditions(db)
  const withAdditions = additions.length ? applyRegistryAdditions(base, additions) : base
  const map = readInstallSlugMap(db)
  return Object.keys(map).length ? applyInstallSlugs(withAdditions, map) : withAdditions
}

export interface ListBotsOptions {
  /** Chat agent slugs installed here. Default: the agent files loaded on this install. Injectable for tests. */
  installed?: string[]
}

/** The placeholder prefix of a shipped example agent's slug (`your-org-<role>`). */
export const ROLE_PLACEHOLDER_PREFIX = 'your-org-'
export const AUTO_ROLES_SETTING = 'bot_registry_auto_roles'

function autoRolesEnabled(db: Database): boolean {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(AUTO_ROLES_SETTING) as { value: string } | undefined
    return row?.value?.trim() !== '0'
  } catch {
    return false // unreadable settings: leave the registry exactly as configured
  }
}

function installedSlugs(): string[] {
  try {
    return installedChatBots().map(b => b.slug)
  } catch {
    return []
  }
}

export type RoleState = 'configured' | 'installed' | 'resolved' | 'unresolved'

/** How one built-in role (a bot with a `your-org-<role>` placeholder slug) is wired on this install. */
export interface RoleResolution {
  id: string
  name: string
  /** The role suffix, e.g. `cto`. */
  role: string
  /**
   * `configured` = settings.bot_agent_slugs names it (the override);
   * `installed` = an agent is installed under one of its own slugs;
   * `resolved` = matched automatically to the one installed agent;
   * `unresolved` = no agent stands behind this role here.
   */
  state: RoleState
  /** Installed chat agents that answer to the role. Empty when unresolved. */
  slugs: string[]
  /** Plain words: what it resolved to, or why it did not. */
  detail: string
}

/**
 * Give each built-in role its installed agent (see the file header). Pure: it
 * reads the three inputs and writes nothing. `configured` is the registry after
 * the operator's own rows; `map` is `settings.bot_agent_slugs` as stored.
 */
export function resolveInstalledRoles(
  configured: BotDefinition[],
  installed: string[],
  map: Record<string, string[]> = {},
): { bots: BotDefinition[]; roles: RoleResolution[] } {
  const bots = configured.map(b => ({ ...b, agent_slugs: [...b.agent_slugs] }))
  const here = [...new Set(installed.filter(isValidChatSlug))]
  const hereKeys = new Set(here.map(registryKey))
  const overridden = new Set<number>()
  for (const [key, slugs] of Object.entries(map)) {
    const idx = findBotIndex(bots, key)
    if (idx >= 0 && slugs.length > 0) overridden.add(idx)
  }
  // Every role on the list, longest first, so `x-general` is never read as some shorter role.
  const roleOf = (b: BotDefinition): string | null => {
    const p = b.agent_slugs.find(s => s.startsWith(ROLE_PLACEHOLDER_PREFIX) && s.length > ROLE_PLACEHOLDER_PREFIX.length + 1)
    return p ? p.slice(ROLE_PLACEHOLDER_PREFIX.length) : null
  }
  const allRoles = bots.map(roleOf).filter((r): r is string => !!r).sort((a, b) => b.length - a.length)
  const bestRole = (slug: string): string | null => allRoles.find(r => slug.endsWith(`-${r}`) && !slug.startsWith(ROLE_PLACEHOLDER_PREFIX)) ?? null

  const roles: RoleResolution[] = []
  bots.forEach((bot, idx) => {
    const role = roleOf(bot)
    if (!role) return
    const own = bot.agent_slugs.filter(s => hereKeys.has(registryKey(s)))
    if (overridden.has(idx)) {
      roles.push({ id: bot.id, name: bot.name, role, state: 'configured', slugs: own, detail: own.length ? `${bot.name} is set in settings.${BOT_AGENT_SLUGS_SETTING}: ${own.join(', ')}.` : `${bot.name} is set in settings.${BOT_AGENT_SLUGS_SETTING}, but none of the agents it names is installed here.` })
      return
    }
    if (own.length) {
      roles.push({ id: bot.id, name: bot.name, role, state: 'installed', slugs: own, detail: `${bot.name} is the installed agent ${own.join(', ')}.` })
      return
    }
    const matches = here.filter(s => bestRole(s) === role && slugOwnerIndex(bots, s) < 0)
    if (matches.length === 1) {
      bot.agent_slugs.push(matches[0])
      roles.push({ id: bot.id, name: bot.name, role, state: 'resolved', slugs: [matches[0]], detail: `${bot.name} is the installed agent ${matches[0]}.` })
      return
    }
    roles.push({
      id: bot.id,
      name: bot.name,
      role,
      state: 'unresolved',
      slugs: [],
      detail: matches.length === 0
        ? `No agent is installed for ${bot.name}. Install one whose slug ends in -${role}, or name it in settings.${BOT_AGENT_SLUGS_SETTING}.`
        : `More than one installed agent could be ${bot.name} (${matches.join(', ')}), so none was picked. Name the right one in settings.${BOT_AGENT_SLUGS_SETTING}.`,
    })
  })
  return { bots, roles }
}

/**
 * How each built-in role is wired on this install, optionally for ONE
 * workspace: `mayWork(slug, workspace)` says whether that agent may work there
 * (the caller passes the real check; this file grants nothing). A role whose
 * agent may not work in the workspace is unresolved THERE and says so.
 */
export function builtInRoleStatus(
  db: Database,
  opts: ListBotsOptions & { workspace?: string | null; mayWork?: (slug: string, workspace: string) => boolean } = {},
): RoleResolution[] {
  const installed = opts.installed ?? installedSlugs()
  const roles = resolveInstalledRoles(listConfiguredBots(db), autoRolesEnabled(db) ? installed : [], readInstallSlugMap(db)).roles
  const ws = opts.workspace?.trim()
  if (!ws || !opts.mayWork) return roles
  return roles.map(r => {
    if (r.state === 'unresolved') return r
    const allowed = r.slugs.filter(s => opts.mayWork!(s, ws))
    if (allowed.length) return { ...r, slugs: allowed }
    return { ...r, state: 'unresolved' as const, slugs: [], detail: `${r.name} has no agent that may work in the ${ws} workspace${r.slugs.length ? ` (${r.slugs.join(', ')} is not granted it)` : ''}.` }
  })
}

/**
 * Bots registered from the app (obj 900862).
 *
 * `settings.bot_registry_additions` holds a JSON array of
 * `{ id, name?, aliases?, agent_slugs? }`. It is written by the owner's
 * one-click "Register this bot" on a bot's settings page
 * (`services/bots/register-chat-bot.ts`), so nobody has to hand-edit
 * `settings.bot_registry` or `settings.bot_agent_slugs` for a grant to work.
 *
 * ADDITIVE, like `bot_agent_slugs`, and unlike `bot_registry` (which replaces
 * the built-in list):
 *  - an entry whose `id` resolves to a bot already in the list LINKS to it: its
 *    aliases and chat slugs are added to that bot;
 *  - any other entry appends a NEW bot.
 * An alias or slug another bot already answers to stays with that bot (first
 * owner wins), so a row here can never reroute an existing bot's name or
 * thread. A malformed row is ignored with a warning, never fatal.
 */
export const BOT_REGISTRY_ADDITIONS_SETTING = 'bot_registry_additions'

export interface RegistryAddition {
  id: string
  name?: string
  aliases?: string[]
  agent_slugs?: string[]
}

/** Parse the additions row: `[]` when unset, null when it is not a JSON array. Bad entries are dropped. */
export function parseRegistryAdditions(raw: string | null | undefined): RegistryAddition[] | null {
  if (!raw || !raw.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const out: RegistryAddition[] = []
  for (const item of parsed) {
    const e = (item ?? {}) as Partial<RegistryAddition>
    if (typeof e.id !== 'string' || !e.id.trim() || !validateOwnerBot(e.id).ok) {
      console.warn(`[bots] settings.${BOT_REGISTRY_ADDITIONS_SETTING}: ignoring an entry with an invalid id ${JSON.stringify(e.id)}`)
      continue
    }
    out.push({
      id: e.id.trim(),
      name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : undefined,
      aliases: Array.isArray(e.aliases) ? e.aliases.filter((a): a is string => typeof a === 'string' && !!a.trim()).map(a => a.trim()) : [],
      agent_slugs: Array.isArray(e.agent_slugs) ? e.agent_slugs.filter(isValidChatSlug) : [],
    })
  }
  return out
}

/** The stored additions (`[]` when unset or unreadable). */
export function readRegistryAdditions(db?: Database): RegistryAddition[] {
  if (!db) return []
  let raw: string | null = null
  try {
    raw = (db.prepare('SELECT value FROM settings WHERE key = ?').get(BOT_REGISTRY_ADDITIONS_SETTING) as { value: string } | undefined)?.value ?? null
  } catch {
    return []
  }
  const list = parseRegistryAdditions(raw)
  if (!list) {
    console.warn(`[bots] settings.${BOT_REGISTRY_ADDITIONS_SETTING} is not a JSON array — ignoring it`)
    return []
  }
  return list
}

/** Index of the bot a chat slug routes to — the order `botForAgentSlug` uses — or -1. */
export function slugOwnerIndex(bots: BotDefinition[], slug: string): number {
  const k = registryKey(slug)
  return bots.findIndex(b => b.agent_slugs.some(x => registryKey(x) === k) || registryKey(b.id) === k || registryKey(b.name) === k)
}

/** Fold registry additions into a bot list (see BOT_REGISTRY_ADDITIONS_SETTING). Never removes or reroutes. */
export function applyRegistryAdditions(bots: BotDefinition[], additions: RegistryAddition[]): BotDefinition[] {
  const out = bots.map(b => ({ ...b, aliases: [...b.aliases], agent_slugs: [...b.agent_slugs] }))
  for (const add of additions) {
    let idx = findBotIndex(out, add.id)
    if (idx < 0) {
      const name = add.name ?? add.id
      // A new bot's display name must not already answer for another bot.
      if (findBotIndex(out, name) >= 0) {
        console.warn(`[bots] settings.${BOT_REGISTRY_ADDITIONS_SETTING}: "${name}" already names another bot — not adding ${add.id}`)
        continue
      }
      out.push({ id: add.id, name, aliases: [], agent_slugs: [] })
      idx = out.length - 1
    }
    const bot = out[idx]
    for (const alias of add.aliases ?? []) {
      const held = findBotIndex(out, alias)
      if (held < 0) bot.aliases.push(alias) // held by this bot already = nothing to do; by another = first owner wins
    }
    for (const slug of add.agent_slugs ?? []) {
      const held = slugOwnerIndex(out, slug)
      if (held >= 0 && held !== idx) {
        console.warn(`[bots] settings.${BOT_REGISTRY_ADDITIONS_SETTING}: "${slug}" already belongs to ${out[held].id} — not adding it to ${bot.id}`)
        continue
      }
      if (!bot.agent_slugs.some(s => registryKey(s) === registryKey(slug))) bot.agent_slugs.push(slug)
    }
  }
  return out
}

function baseBots(db?: Database): BotDefinition[] {
  if (!db) return BUILT_IN_BOTS
  let raw: string | null = null
  try {
    raw = (db.prepare('SELECT value FROM settings WHERE key = ?').get('bot_registry') as { value: string } | undefined)?.value ?? null
  } catch {
    return BUILT_IN_BOTS
  }
  if (raw === null) return BUILT_IN_BOTS
  const parsed = parseOverride(raw)
  if (!parsed) {
    console.warn('[bots] settings.bot_registry is not a valid bot list — using the built-in registry')
    return BUILT_IN_BOTS
  }
  return parsed
}

export type BotResolution =
  | { ok: true; bot: BotDefinition }
  | { ok: false; error: string; known: string[] }

/**
 * Resolve a caller-supplied owner name to a registry bot.
 *
 * Two layers, in this order, because they answer different questions:
 *   1. `validateOwnerBot` — is the string safe to store at all?
 *   2. the registry — does that bot exist?
 * A failure at either layer is a 400 that NAMES the valid bots, so a typo is a
 * loud, self-correcting error instead of a card owned by nobody.
 */
export function resolveBot(raw: unknown, db?: Database): BotResolution {
  const bots = listBots(db)
  const known = bots.map(b => b.id)
  const shape = validateOwnerBot(raw)
  if (!shape.ok) return { ok: false, error: shape.error, known }
  if (shape.value === undefined || shape.value === null) {
    return {
      ok: false,
      error: 'owner_bot is required for a bot-created job and must name a bot in the registry',
      known,
    }
  }
  const key = registryKey(shape.value)
  for (const bot of bots) {
    if (registryKey(bot.id) === key) return { ok: true, bot }
    if (registryKey(bot.name) === key) return { ok: true, bot }
    if (bot.aliases.some(a => registryKey(a) === key)) return { ok: true, bot }
  }
  return {
    ok: false,
    error: `Unknown owner_bot "${shape.value}". Known bots: ${known.join(', ')}.`,
    known,
  }
}

/**
 * The bot that owns a chat agent's threads, or null when the agent is not a
 * registered bot. Returning null is the honest answer — the caller must then
 * refuse rather than invent an owner.
 */
export function botForAgentSlug(slug: string, db?: Database): BotDefinition | null {
  const key = registryKey(slug)
  // The operator's own rows, WITHOUT the automatic role match (obj 902860). That
  // match is one-way: it says which installed agent stands behind a role NAME
  // (`listBots`, `cardOwnerBot`). It never changes which bot a chat agent "is"
  // for threads, grants, registration or the owner written on a card it files.
  for (const bot of listConfiguredBots(db)) {
    if (bot.agent_slugs.some(s => registryKey(s) === key)) return bot
    if (registryKey(bot.id) === key || registryKey(bot.name) === key) return bot
  }
  return null
}
