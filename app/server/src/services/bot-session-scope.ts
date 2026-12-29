/**
 * Per-bot session scope for the Example Operation Kit bots (obj 901330).
 *
 * Problem this closes: in `migration` mode (every existing install, including
 * live OVH) a card session gets EVERY key the Secrets store resolves for its
 * workspace — Stripe, Railway, Twilio and the rest — and, with no
 * `connector_access` row, the card owner's Google and GitHub connections too. A
 * new Example bot starting a card inherited all of that.
 *
 * What this module does: a bot named in `EXAMPLE_BOT_PACKS` is a SCOPED bot. A
 * card session for a scoped bot is filtered to that bot's pack whatever the
 * global `secrets_session_env_mode` says:
 *
 *   keys        only names on the pack (exact names, or a `PREFIX_*` family),
 *               plus explicit `secret_env_allowlist` rows for that bot (agent
 *               subject = the bot slug, any `allowlistSlugs` declared on its
 *               pack, or the `*` baseline). Skill rows count only when the
 *               session's skills are an explicit list. A pack's `denyKeys`
 *               win over every allowlist row.
 *   connectors  only connectors on the pack, AND only when the owner's
 *               "Who can use it" rule (`connector_access`) covers the bot: it
 *               names the bot (slug or a pack `allowlistSlugs` alias), or, for
 *               GitHub only (obj 902823), it is "All agents" (no row). For
 *               Google "All agents" is still NOT a grant: it fails closed.
 *   MCP servers workspace MCP servers (Settings → Integrations) only when the
 *               pack lists their slug. None are listed today.
 *   broker      the secrets broker (`{{secret:NAME}}`) applies the same key
 *               filter to a scoped bot's session token, so a withheld key is
 *               not one HTTP call away.
 *
 * A key the pack names but the store does not hold yet (PostHog project key,
 * Meta system-user token) is simply absent: resolveSecrets only emits stored
 * keys. Nothing here creates, copies, rotates or reads a secret value — names
 * only.
 *
 * Which pack a card session gets (obj 902860, L-27 B7): exactly ONE bot's.
 *  1. The agent that WORKS the card (`agent_context`), when it is a scoped bot.
 *     Who owns the card (`owner_bot`) does not change that: the session is the
 *     working bot's, so it holds the working bot's own pack, no more, no less.
 *  2. Otherwise the scoped bot that OWNS the card by `cardOwnerBot()` (the one
 *     ownership rule), so a bot cannot widen its own session by filing a card
 *     under the `general` persona. Exception (obj 905142): on a card an agent
 *     API key filed (`origin = 'agent_api'`) the `owner_bot` text is the outside
 *     caller's display label and never selects a pack by name or slug match;
 *     see `agentApiBoundSlugs`.
 * Never the union of two packs. Before B7 an owner and a worker that were two
 * different scoped bots got the INTERSECTION of both packs, which stripped
 * access the working bot has on every other card it works. The new result is
 * the pack that same bot already gets alone, so no bot holds more than before.
 * (One registry bot that answers to several scoped slugs and is only the
 * owner, never the worker, still gets the intersection: there is no single
 * working bot to pick, so the narrowest reading stays.)
 *
 * Kill switch: `settings.bot_session_scope_enabled = '0'` (or env
 * `CC_BOT_SESSION_SCOPE=0`) turns per-bot scoping off and restores the global
 * policy for these bots. Default ON — this is the behaviour the owner approved.
 * It changes no live setting: the global mode stays whatever it is.
 *
 * Plan from migration → enforce mode for every agent: docs/design/BOT-SECRET-SCOPE.md.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { ALL_AGENTS, type SessionSubjects } from './secret-env-policy.js'
import { cardOwnerBot, installedChatBots } from './bots/card-owner.js'
import { isConnectorCredentialEnvKey } from '../lib/connector-credential-env.js'
import { isSeatSecretKey, isServerOnlySecretKey } from './secrets-store.js'

export const BOT_SCOPE_SETTING = 'bot_session_scope_enabled'
export const BOT_SCOPE_ENV = 'CC_BOT_SESSION_SCOPE'

/** Connector ids, as stored in `connector_access.connector_id`. */
export const GITHUB = 'github'
export const GOOGLE = 'google-workspace'

/** How the bot may use Google. A policy marker in the env, not an OAuth scope. */
export type GoogleUse = 'drafts_only' | 'read_and_drafts'

export interface BotSessionPack {
  slug: string
  name: string
  /**
   * Additional `secret_env_allowlist` agent slugs that also apply to this
   * scoped bot (e.g. a worker persona slug written by Settings → Secrets →
   * Shared → Agent env access). Exact matches only; never widens `general` or
   * any other bot's pack.
   */
  allowlistSlugs?: readonly string[]
  /** Exact Secrets-store names. May name a key that is not saved yet. */
  keys: readonly string[]
  /** Key families, e.g. `RAILWAY_` for `RAILWAY_*`. */
  keyPrefixes?: readonly string[]
  /** Never injected for this bot, even if an allowlist row names it. */
  denyKeys?: readonly string[]
  denyPrefixes?: readonly string[]
  /**
   * obj 902947: exact names exempt from this pack's `denyPrefixes` (never from
   * `denyKeys` or the global deny list). Used so the CFO can hold exactly the
   * read-only Mercury / Ramp names while every other MERCURY_* / RAMP_* name
   * stays denied.
   */
  denyExceptKeys?: readonly string[]
  /** Connector ids this bot may receive (still needs the owner's explicit grant). */
  connectors: readonly string[]
  /** Set when GOOGLE is on the list. */
  google?: GoogleUse
  /**
   * obj 902821: this bot MAY be granted Google mode `search_and_read_only`
   * (Gmail search + thread read, nothing else) on one mailbox. The flag alone
   * changes nothing: a per-workspace, per-mailbox grant must also exist
   * (services/google-search-read-grants.ts).
   */
  gmailSearchRead?: boolean
  /** Workspace MCP server slugs this bot may receive. */
  mcpServers?: readonly string[]
  /** Names on the pack that are known NOT to be saved yet (documentation + report). */
  pending?: readonly string[]
}

/**
 * Not-yet-saved names. These are the NAMES the owner should save the new keys
 * under; nothing here supplies a value, and no other bot's key fills the gap.
 */
export const PENDING_KEYS = {
  /** PostHog project API key for Example project 584614. NOT Casey's POSTHOG_OK_TOKEN / POSTHOG_PERSONAL_KEY. */
  POSTHOG_EXAMPLE: 'POSTHOG_EXAMPLE_584614_PROJECT_KEY',
  /** Meta (Facebook) system-user token for paid ads. */
  META: 'META_SYSTEM_USER_TOKEN',
  /** obj 902947: Example PostHog personal API key, read-only, scoped to project 584614. NOT Casey's POSTHOG_PERSONAL_KEY. */
  POSTHOG_EXAMPLE_PERSONAL: 'POSTHOG_EXAMPLE_PERSONAL_KEY',
  /**
   * obj 902947: Google service-account JSON added as a Restricted (read-only)
   * user on the example.com Search Console property. The Google connector
   * has no Search Console tool or scope, so SEO reads it with this key.
   */
  SEARCH_CONSOLE: 'GSC_SERVICE_ACCOUNT_JSON',
  /** obj 902947: Mercury API token created with "Read only" access. */
  MERCURY_READONLY: 'MERCURY_READONLY_API_KEY',
  /** obj 902947: Ramp developer app with read scopes only (client-credentials). */
  RAMP_READONLY_CLIENT_ID: 'RAMP_READONLY_CLIENT_ID',
  RAMP_READONLY_CLIENT_SECRET: 'RAMP_READONLY_CLIENT_SECRET',
  /** obj 902947: an Operation Kit PostHog project key that is NOT Casey's (name proposed; which key is Operator's call). */
  POSTHOG_OK_MARKETING: 'POSTHOG_OK_MARKETING_PROJECT_KEY',
  /** obj 902947: Meta system-user token for the Operation Kit ad account. */
  META_OK: 'META_OK_SYSTEM_USER_TOKEN',
} as const

/**
 * obj 902947: names NO card session ever receives — scoped bot, unscoped bot,
 * `general` persona, reviewer, or the secrets broker — whatever the mode, the
 * pack, an allowlist row or "All secrets in this workspace" says. SSO / SSO_RW
 * are grok.com session cookies saved as your-org workspace secrets on
 * 2026-12-08 with no bot grant; they are scheduled for deletion once the owner
 * signs out of grok.com.
 */
export const SESSION_DENY_KEYS: readonly string[] = Object.freeze(['SSO', 'SSO_RW'])

/** True when NAME is on the global session deny list. Exact, case-sensitive store names. */
export function sessionDeniedKey(key: string): boolean {
  return SESSION_DENY_KEYS.includes(key)
}

/** Casey's PostHog keys. Never for the Example marketing bots. */
const AVA_POSTHOG = ['POSTHOG_OK_TOKEN', 'POSTHOG_PERSONAL_KEY'] as const
/** Full-write Stripe material. The CFO gets the read-only key only. */
const STRIPE_WRITE = ['STRIPE_SECRET_KEY', 'STRIPE_RESTRICTED_KEY', 'STRIPE_WEBHOOK_SECRET'] as const

const TWENTY_EXAMPLE = ['TWENTY_API_URL', 'TWENTY_API_KEY_EXAMPLE'] as const
const TWENTY_BD = ['TWENTY_API_URL', 'TWENTY_BD_API_KEY'] as const
/** obj 902947: Example's OWN PostHog names (project key, host, read-only personal key). */
const POSTHOG_EXAMPLE_KEYS = [PENDING_KEYS.POSTHOG_EXAMPLE, 'POSTHOG_HOST', PENDING_KEYS.POSTHOG_EXAMPLE_PERSONAL] as const
/** obj 902947: read-only Mercury / Ramp names; the only MERCURY_* / RAMP_* names the CFO may hold. */
const FINANCE_READONLY = [
  PENDING_KEYS.MERCURY_READONLY,
  PENDING_KEYS.RAMP_READONLY_CLIENT_ID,
  PENDING_KEYS.RAMP_READONLY_CLIENT_SECRET,
] as const

/**
 * The scoped bots and their packs. The eight your-org bots (owner-approved,
 * obj 901330), widened by obj 902947 (Operator, 2026-12-13: "give every bot enough
 * access to be effective"): General gets a pack, BD and Client Success
 * read Gmail, CTO / SEO / GTM / CFO gain named keys, and the two Operation Kit
 * bots get packs. Mercury and Ramp: read-only names only. No Instantly key for
 * GTM. Casey's PostHog keys are never on an Example or Operation Kit pack.
 */
export const EXAMPLE_BOT_PACKS: Readonly<Record<string, BotSessionPack>> = Object.freeze({
  'example-cfo': {
    slug: 'example-cfo',
    name: 'Example CFO',
    keys: ['STRIPE_READONLY_BACKFILL_KEY', ...FINANCE_READONLY],
    denyKeys: [...STRIPE_WRITE],
    // Every other MERCURY_* / RAMP_* name stays denied: nothing that can move money.
    denyPrefixes: ['MERCURY_', 'RAMP_'],
    denyExceptKeys: [...FINANCE_READONLY],
    connectors: [GOOGLE],
    google: 'read_and_drafts',
    pending: [...FINANCE_READONLY],
  },
  'example-general-counsel': {
    slug: 'example-general-counsel',
    name: 'Example General Counsel',
    keys: ['DOCUSEAL_API_KEY', 'DOCUSEAL_API_URL'],
    connectors: [GOOGLE],
    google: 'drafts_only',
  },
  'example-seo': {
    slug: 'example-seo',
    name: 'Example SEO',
    keys: [...POSTHOG_EXAMPLE_KEYS, PENDING_KEYS.SEARCH_CONSOLE],
    denyKeys: [...AVA_POSTHOG],
    connectors: [],
    pending: [PENDING_KEYS.POSTHOG_EXAMPLE, PENDING_KEYS.POSTHOG_EXAMPLE_PERSONAL, PENDING_KEYS.SEARCH_CONSOLE],
  },
  'example-paid-ads': {
    slug: 'example-paid-ads',
    name: 'Example Paid Ads',
    keys: [PENDING_KEYS.POSTHOG_EXAMPLE, 'POSTHOG_HOST', PENDING_KEYS.META],
    denyKeys: [...AVA_POSTHOG],
    connectors: [],
    pending: [PENDING_KEYS.POSTHOG_EXAMPLE, PENDING_KEYS.META],
  },
  'example-client-success': {
    slug: 'example-client-success',
    name: 'Example Client Success',
    keys: [...TWENTY_BD, 'GRANOLA_API_KEY'],
    connectors: [GOOGLE],
    // obj 902947: reads client threads for the weekly update (Gmail read + drafts).
    google: 'read_and_drafts',
    gmailSearchRead: true,
  },
  'example-business-development': {
    slug: 'example-business-development',
    name: 'Example Business Development',
    keys: [...TWENTY_BD, 'GRANOLA_API_KEY'],
    connectors: [GOOGLE],
    // obj 902947 (decision #460 A, saved answer #41): Gmail read, and sheets_read_range.
    google: 'read_and_drafts',
  },
  'example-cto': {
    slug: 'example-cto',
    name: 'Example CTO',
    // obj 902684: Settings → Secrets → Shared → Agent env access saves
    // allows for CTO cards under the worker persona slug `cto` (from
    // objectives.agent_context); read those rows alongside `example-cto`
    // without touching any other bot's pack.
    allowlistSlugs: ['cto'],
    keys: [
      ...TWENTY_EXAMPLE,
      // obj 902947: Supabase migrations / checks, Slack hot-reply routing checks, weekday hot_owner refresh.
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_URL_PLATFORM',
      'SUPABASE_SERVICE_ROLE_KEY_PLATFORM',
      'SLACK_BOT_TOKEN',
      'SLACK_REPLIES_WEBHOOK_URL',
      ...POSTHOG_EXAMPLE_KEYS,
    ],
    keyPrefixes: ['RAILWAY_'],
    denyKeys: [...AVA_POSTHOG],
    // obj 905138: Google read + drafts so CTO cards can read the Drive / Docs /
    // Sheets they are asked to work from (Operations Overview cards #904770 /
    // #904772). Gmail stays draft-only: no Google mode has a send tool.
    connectors: [GITHUB, GOOGLE],
    google: 'read_and_drafts',
    pending: [PENDING_KEYS.POSTHOG_EXAMPLE, PENDING_KEYS.POSTHOG_EXAMPLE_PERSONAL],
  },
  'example-gtm-engineer': {
    slug: 'example-gtm-engineer',
    name: 'Example GTM Engineer',
    keys: [
      'EMAILBISON_API_KEY',
      'EMAILBISON_BASE_URL',
      'SENDIVO_API_KEY',
      'TELNYX_API_KEY',
      'APIFY_API_TOKEN',
      'GETLEADS_API_KEY',
      'MILLIONVERIFIER_API_KEY',
      'MILLIONVERIFIER_BASE_URL',
      'BOUNCEBAN_API_KEY',
      'BOUNCEBAN_BASE_URL',
      ...TWENTY_EXAMPLE,
      // obj 902947: daily outbound report covers Trellus calls; LeadMarina is a lead source.
      'TRELLUS_API_KEY',
      'LEADMARINA_API_KEY',
    ],
    denyPrefixes: ['INSTANTLY_'],
    connectors: [],
  },
  'your-org-general': {
    // obj 902947: the cross-company intake. Before this pack its card sessions
    // were unscoped (every key the store resolves, incl. SSO / SSO_RW). No keys
    // to start; reach across workspaces is unchanged (no workspace narrowing here).
    slug: 'your-org-general',
    name: 'General',
    keys: [],
    connectors: [GOOGLE],
    google: 'read_and_drafts',
    gmailSearchRead: true,
  },
  'operation-kit-product': {
    // obj 902947 (built by card #902945): GitHub for its own card PRs. Merging
    // after AI review passes is its agent file's rule; deploys still need Operator.
    slug: 'operation-kit-product',
    name: 'Operation Kit Product',
    keys: [],
    connectors: [GITHUB],
  },
  'operation-kit-marketing': {
    // obj 902947 (built by card #902946): Operation Kit PostHog + Meta. Which
    // PostHog key is still open: Casey's POSTHOG_OK_TOKEN / POSTHOG_PERSONAL_KEY
    // stay denied until she says yes.
    slug: 'operation-kit-marketing',
    name: 'Operation Kit Marketing',
    keys: ['POSTHOG_HOST', PENDING_KEYS.POSTHOG_OK_MARKETING, PENDING_KEYS.META_OK],
    denyKeys: [...AVA_POSTHOG],
    connectors: [],
    pending: [PENDING_KEYS.POSTHOG_OK_MARKETING, PENDING_KEYS.META_OK],
  },
} satisfies Record<string, BotSessionPack>)

export function packFor(slug: string | null | undefined): BotSessionPack | null {
  if (!slug) return null
  return EXAMPLE_BOT_PACKS[slug.trim().toLowerCase()] ?? null
}

/** Is per-bot scoping on? Env wins; a `'0'` row turns it off; default ON. */
export function botSessionScopeEnabled(db?: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  const e = env[BOT_SCOPE_ENV]?.trim()
  if (e === '0' || e === 'off') return false
  if (e === '1' || e === 'on') return true
  try {
    const row = (db ?? getDb()).prepare('SELECT value FROM settings WHERE key = ?').get(BOT_SCOPE_SETTING) as
      | { value: string }
      | undefined
    return row?.value !== '0'
  } catch {
    // Unreadable settings must not widen a scoped bot.
    return true
  }
}

/** The effective scope for one session. */
export interface BotScope {
  /** The bot whose pack this is. More than one only for an owner that answers to several scoped slugs. */
  slugs: string[]
  keys: Set<string>
  keyPrefixes: string[]
  denyKeys: Set<string>
  denyPrefixes: string[]
  /** Exact names exempt from `denyPrefixes` (not from `denyKeys`). */
  denyExceptKeys: Set<string>
  connectors: Set<string>
  /** Per slug: other names it answers to in a "Who can use it" list (pack `allowlistSlugs`). */
  aliases: Record<string, readonly string[]>
  google: GoogleUse | null
  mcpServers: Set<string>
}

function fromPack(p: BotSessionPack): BotScope {
  return {
    slugs: [p.slug],
    keys: new Set(p.keys),
    keyPrefixes: [...(p.keyPrefixes ?? [])],
    denyKeys: new Set(p.denyKeys ?? []),
    denyPrefixes: [...(p.denyPrefixes ?? [])],
    denyExceptKeys: new Set(p.denyExceptKeys ?? []),
    connectors: new Set(p.connectors),
    aliases: { [p.slug]: [...(p.allowlistSlugs ?? [])] },
    google: p.connectors.includes(GOOGLE) ? (p.google ?? 'drafts_only') : null,
    mcpServers: new Set(p.mcpServers ?? []),
  }
}

/**
 * Two packs for ONE owner bot (it answers to two scoped slugs and no scoped bot
 * works the card): keep only what BOTH allow; deny what EITHER denies.
 */
function intersect(a: BotScope, b: BotScope): BotScope {
  const allowsA = (k: string) => a.keys.has(k) || a.keyPrefixes.some(p => k.startsWith(p))
  const allowsB = (k: string) => b.keys.has(k) || b.keyPrefixes.some(p => k.startsWith(p))
  const keys = new Set([...a.keys].filter(allowsB).concat([...b.keys].filter(allowsA)))
  const prefixes = a.keyPrefixes.filter(p => b.keyPrefixes.includes(p))
  const google = a.google && b.google ? (a.google === 'drafts_only' || b.google === 'drafts_only' ? 'drafts_only' : a.google) : null
  return {
    slugs: [...a.slugs, ...b.slugs].sort(),
    keys,
    keyPrefixes: prefixes,
    denyKeys: new Set([...a.denyKeys, ...b.denyKeys]),
    denyPrefixes: [...new Set([...a.denyPrefixes, ...b.denyPrefixes])],
    // An exemption survives only when BOTH packs exempt the name (narrowest reading).
    denyExceptKeys: new Set([...a.denyExceptKeys].filter(k => b.denyExceptKeys.has(k))),
    connectors: new Set([...a.connectors].filter(c => b.connectors.has(c))),
    aliases: { ...a.aliases, ...b.aliases },
    google,
    mcpServers: new Set([...a.mcpServers].filter(s => b.mcpServers.has(s))),
  }
}

export type ScopedCard = Pick<Objective, 'agent_context'> & { id?: number | null; owner_bot?: string | null; origin?: string | null }

/**
 * Slugs a card answers to: its `agent_context`, plus every slug of its owning
 * bot by the one ownership rule. `ownerSlugs` is injectable for tests.
 */
export function cardBotSlugs(card: ScopedCard, ownerSlugs?: (card: ScopedCard) => string[]): string[] {
  const out = new Set<string>()
  if (card.agent_context) out.add(String(card.agent_context).trim().toLowerCase())
  try {
    for (const s of (ownerSlugs ?? defaultOwnerSlugs)(card)) out.add(s.trim().toLowerCase())
  } catch {
    /* ownership lookup is best-effort; agent_context still counts */
  }
  return [...out]
}

function defaultOwnerSlugs(card: ScopedCard): string[] {
  if (!card.owner_bot) return []
  return cardOwnerBot({ id: card.id ?? null, owner_bot: card.owner_bot, agent_context: card.agent_context ?? null }, getDb())?.slugs ?? []
}

/** `objectives.origin` of a card an agent API key filed (routes/objectives-crud.ts). */
export const AGENT_API_ORIGIN = 'agent_api'

/**
 * obj 905142: is this card's `owner_bot` only a LABEL an outside caller typed?
 *
 * A card filed through the agent API (`origin = 'agent_api'`) carries whatever
 * `owner_bot` string the caller sent. `cardOwnerBot()` matches that string to an
 * installed chat bot by display name or slug, which is right for "whose card is
 * this" on the board, but it must not pick a session pack: on 2026-12-27 card
 * #905132 (agent API, owner_bot "Operation Kit Marketing", worked by `general`)
 * was held to the internal operation-kit-marketing pack and refused GitHub.
 *
 * Returns the chat slugs the SERVER bound to the card (`agent_chat_cards`: the
 * bot filed or took it from chat), or null when the card is not an agent API
 * card and `owner_bot` keeps its old meaning. For an agent API card only those
 * server-bound slugs may select the owner's pack; with none, no owner pack
 * applies and the scope is the working agent's plus the key's own connector
 * list (`spawnActor`). The origin is read from the live row first, so a caller
 * that passes a partial card cannot change the answer. An unreadable row keeps
 * the old, narrower behaviour.
 */
export function agentApiBoundSlugs(card: ScopedCard, db?: Database.Database): string[] | null {
  let origin: string | null | undefined = card.origin
  let bound: string[] = []
  if (card.id != null) {
    try {
      const d = db ?? getDb()
      const row = d.prepare('SELECT origin FROM objectives WHERE id = ?').get(Number(card.id)) as { origin: string | null } | undefined
      if (row) origin = row.origin
      if (origin === AGENT_API_ORIGIN) {
        try {
          const filed = d.prepare('SELECT agent_slug FROM agent_chat_cards WHERE objective_id = ?').get(Number(card.id)) as
            | { agent_slug: string }
            | undefined
          if (filed?.agent_slug) bound = [filed.agent_slug.trim().toLowerCase()]
        } catch {
          /* no chat-card table: nothing is server-bound */
        }
      }
    } catch {
      /* unreadable row: fall back to the card object as given */
    }
  }
  return origin === AGENT_API_ORIGIN ? bound : null
}

/**
 * The bot scope for a card session, or null when the card belongs to no scoped
 * bot (or scoping is switched off). Never throws.
 */
export function sessionBotScope(
  card: ScopedCard | null | undefined,
  opts: { db?: Database.Database; env?: NodeJS.ProcessEnv; ownerSlugs?: (card: ScopedCard) => string[] } = {},
): BotScope | null {
  if (!card) return null
  if (!botSessionScopeEnabled(opts.db, opts.env)) return null
  // 1. The bot that works the card: its own pack, whoever owns the card.
  const worker = packFor(card.agent_context ? String(card.agent_context) : null)
  if (worker) return fromPack(worker)
  // 2. No scoped bot works it: the scoped bot that owns it. On an agent API
  //    card (obj 905142) `owner_bot` is the caller's label, so only a slug the
  //    server itself bound to the card counts as the owner here.
  const bound = agentApiBoundSlugs(card, opts.db)
  const packs = cardBotSlugs(card, opts.ownerSlugs)
    .filter(s => bound === null || bound.includes(s))
    .map(packFor)
    .filter((p): p is BotSessionPack => !!p)
  const unique = [...new Map(packs.map(p => [p.slug, p])).values()]
  if (unique.length === 0) return null
  return unique.map(fromPack).reduce(intersect)
}

function matches(key: string, exact: Set<string>, prefixes: string[]): boolean {
  return exact.has(key) || prefixes.some(p => key.startsWith(p))
}

function allowlistSubjectsForSlug(slug: string): readonly string[] {
  const aliases = EXAMPLE_BOT_PACKS[slug]?.allowlistSlugs
  return aliases?.length ? [slug, ...aliases] : [slug]
}

/**
 * Allowlist rows that also count for a scoped bot: the bot's own agent rows
 * (plus any `allowlistSlugs` declared on its pack), the `*` baseline, and
 * skill rows only when the session's skills are an explicit list (an
 * unrestricted session would otherwise pick up every skill's list). Read
 * failure → none.
 */
export function scopedAllowlistRows(scope: BotScope, subjects: SessionSubjects | null, db: Database.Database = getDb()): Set<string> {
  const out = new Set<string>()
  let rows: { subject_type: string; subject: string; key: string }[] = []
  try {
    rows = db.prepare('SELECT subject_type, subject, key FROM secret_env_allowlist').all() as typeof rows
  } catch {
    return out
  }
  const skills = subjects?.skills ? new Set(subjects.skills) : null
  for (const r of rows) {
    if (
      r.subject_type === 'agent' &&
      (r.subject === ALL_AGENTS || scope.slugs.every(s => allowlistSubjectsForSlug(s).includes(r.subject)))
    ) {
      out.add(r.key)
    } else if (r.subject_type === 'skill' && skills?.has(r.subject)) {
      out.add(r.key)
    }
  }
  return out
}

/**
 * Workspace-scope secrets of `workspace` that a scoped bot gets because its
 * "All secrets in this workspace" setting is active there (default ON unless
 * explicitly set to `'off'` in `agent_chat_bot_secret_all`, obj 902736).
 *
 * Strictly workspace-scoped (`scope_type = 'workspace' AND workspace = ?`):
 * never global/Shared secrets, never other workspaces, never connector
 * credentials (GH_TOKEN/GOOGLE_*), never seat/server-only keys. A pack's
 * `denyKeys`/`denyPrefixes` still win over this set in `botKeyFilter`.
 */
function workspaceAllSecretNames(scope: BotScope, workspace: string | null | undefined, db: Database.Database): Set<string> {
  const out = new Set<string>()
  if (!workspace || scope.slugs.length === 0) return out
  try {
    // Every scoped bot on the card must have workspace All secrets active (not explicitly 'off').
    for (const slug of scope.slugs) {
      const row = db
        .prepare('SELECT mode FROM agent_chat_bot_secret_all WHERE slug = ? AND workspace = ?')
        .get(slug, workspace) as { mode: string } | undefined
      if (row && row.mode === 'off') return out
    }
    const rows = db
      .prepare("SELECT key FROM secrets WHERE scope_type = 'workspace' AND workspace = ?")
      .all(workspace) as { key: string }[]
    for (const r of rows) {
      if (isConnectorCredentialEnvKey(r.key) || isSeatSecretKey(r.key) || isServerOnlySecretKey(r.key)) continue
      out.add(r.key)
    }
  } catch {
    return out
  }
  return out
}

/**
 * The Secrets-store key filter for a scoped bot's session. Deny lists win over
 * everything (the global SESSION_DENY_KEYS, the pack's denyKeys, then its
 * denyPrefixes unless the name is in denyExceptKeys); then the pack; then explicit allowlist rows for that bot; then
 * workspace-scope secrets of THIS workspace when the bot has All secrets on.
 */
export function botKeyFilter(
  scope: BotScope,
  subjects: SessionSubjects | null = null,
  db: Database.Database = getDb(),
  workspace?: string | null,
): (key: string) => boolean {
  const extra = scopedAllowlistRows(scope, subjects, db)
  const wsAll = workspaceAllSecretNames(scope, workspace, db)
  return (key: string) => {
    if (sessionDeniedKey(key)) return false
    if (scope.denyKeys.has(key)) return false
    if (scope.denyPrefixes.some(p => key.startsWith(p)) && !scope.denyExceptKeys.has(key)) return false
    return matches(key, scope.keys, scope.keyPrefixes) || extra.has(key) || wsAll.has(key)
  }
}

/** Is this connector on the scoped bot's pack at all? (The owner's grant is checked separately.) */
export function packAllowsConnector(scope: BotScope, connectorId: string): boolean {
  return scope.connectors.has(connectorId)
}

/**
 * Scoped bots the owner's saved "Who can use it" rule does NOT reach although
 * it reads as if it did (obj 902823), for Settings → Connectors. Only GitHub
 * and Google are gated per bot. `grant` is `scopedBotGrant` (connector-guard),
 * passed in so this module stays free of the guard. Empty when scoping is off.
 * `installed` is injectable for tests.
 */
export function connectorAccessExceptions(
  connectorId: string,
  listedAgents: string[] | null,
  grant: (slugs: string[], aliases: Record<string, readonly string[]>) => string,
  db?: Database.Database,
  installed: () => string[] = () => installedChatBots().map(b => b.slug.toLowerCase()),
): { slug: string; name: string; reason: 'bot_scope' | 'no_grant' }[] {
  if (connectorId !== GITHUB && connectorId !== GOOGLE) return []
  if (!botSessionScopeEnabled(db)) return []
  // Only bots this install actually has: another install never sees these names.
  const here = new Set(installed())
  const out: { slug: string; name: string; reason: 'bot_scope' | 'no_grant' }[] = []
  for (const p of Object.values(EXAMPLE_BOT_PACKS)) {
    if (!here.has(p.slug)) continue
    const aliases = { [p.slug]: [...(p.allowlistSlugs ?? [])] }
    const named = listedAgents !== null && [p.slug, ...aliases[p.slug]].some(s => listedAgents.includes(s))
    // A list that leaves the bot out already reads as "not this bot".
    if (listedAgents !== null && !named) continue
    if (!p.connectors.includes(connectorId)) out.push({ slug: p.slug, name: p.name, reason: 'bot_scope' })
    else if (!['named', 'everyone'].includes(grant([p.slug], aliases))) out.push({ slug: p.slug, name: p.name, reason: 'no_grant' })
  }
  return out
}

/** Env markers a scoped session gets, so the worker can tell what it holds and why. */
export function botScopeEnv(scope: BotScope): Record<string, string> {
  const env: Record<string, string> = { CC_BOT_SESSION_SCOPE: scope.slugs.join(',') }
  if (scope.google) env.CC_GOOGLE_USE = scope.google
  return env
}

/** Names-only view for the review report / design note. */
export function describePack(p: BotSessionPack): {
  slug: string
  keys: string[]
  key_families: string[]
  denied: string[]
  connectors: string[]
  google: GoogleUse | null
  pending: string[]
} {
  return {
    slug: p.slug,
    keys: [...p.keys],
    key_families: (p.keyPrefixes ?? []).map(x => `${x}*`),
    denied: [...(p.denyKeys ?? []), ...(p.denyPrefixes ?? []).map(x => `${x}*`)],
    connectors: [...p.connectors],
    google: p.connectors.includes(GOOGLE) ? (p.google ?? 'drafts_only') : null,
    pending: [...(p.pending ?? [])],
  }
}

/**
 * Broker narrowing for a card session token (routes/secrets-broker.ts). Reads
 * the LIVE card row, so an agent_context change applies at once. A card that
 * cannot be read gets no extra narrowing here (the broker's own workspace scope
 * still applies) — EXCEPT that a read failure never widens a scoped bot,
 * because no row means no bot to scope. An unscoped card gets only the global
 * SESSION_DENY_KEYS filter (obj 902947); undefined when the card is unreadable.
 */
export function sessionBrokerKeyFilter(objectiveId: number, db: Database.Database = getDb()): ((key: string) => boolean) | undefined {
  let row: { id: number; agent_context: string | null; owner_bot: string | null; workspace: string | null } | undefined
  try {
    row = db.prepare('SELECT id, agent_context, owner_bot, workspace FROM objectives WHERE id = ?').get(objectiveId) as typeof row
  } catch {
    try {
      row = db.prepare('SELECT id, agent_context, NULL AS owner_bot, workspace FROM objectives WHERE id = ?').get(objectiveId) as typeof row
    } catch {
      return undefined
    }
  }
  if (!row) return undefined
  const scope = sessionBotScope(row as ScopedCard, { db })
  // obj 902947: an unscoped card still never reaches a globally denied name.
  return scope ? botKeyFilter(scope, null, db, row.workspace) : (key: string) => !sessionDeniedKey(key)
}

/**
 * tmux mode (no jail): the wrapper script inherits the tmux server's env, which
 * on a host that hydrated the Secrets store into process.env at boot carries
 * every store key. For a scoped bot the wrapper therefore `unset`s every store
 * name that its own env does not carry. Names only; '' when not scoped.
 */
export function withheldUnsetLine(env: Record<string, string>, db?: Database.Database): string {
  if (!env.CC_BOT_SESSION_SCOPE) return ''
  let names: string[] = []
  try {
    names = ((db ?? getDb()).prepare('SELECT DISTINCT key FROM secrets').all() as { key: string }[]).map(r => r.key)
  } catch {
    return ''
  }
  const drop = names.filter(k => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !(k in env)).sort()
  return drop.length ? `\nunset ${drop.join(' ')}` : ''
}
