/**
 * Check a card's access BEFORE it starts (obj 902836).
 *
 * Cards kept starting without the access they needed (GitHub, Gmail / Drive
 * read, a saved secret) and then each one asked the owner its own question:
 * 32 decisions about GitHub, 13 about Gmail/Drive and 14 about other secrets in
 * a few days, several of them the same gap asked again and again.
 *
 * Now `startSession` calls `enforceCardAccess` first:
 *
 *  1. ONE check covers what the card needs (`checkCardAccess`):
 *       - GitHub: a `create_pr` card whose project is a repo linked to the card's
 *         workspace with a GitHub address. Same rules as the spawn and the
 *         session broker (`githubSessionAccess`, connector-guard); a Settings →
 *         Secrets `GH_TOKEN` the card may hold also counts.
 *       - The repo checkout itself (resolveWorkdir): a missing folder is a
 *         TOOLING gap (below).
 *       - Google: only when the card text names Gmail or a "Google <product>"
 *         explicitly; read access, through the decision-access state
 *         (`needStateForCard`, the same one the Connect button uses).
 *       - Secrets the card names as `$NAME` / `${NAME}` / `{{secret:NAME}}`.
 *  2. What the owner's existing rules already give is used as is (a workspace
 *     `GH_TOKEN`, the owner's GitHub connection, a saved secret). Nothing here
 *     widens a rule or a connector list.
 *  3. A gap that is still there: the card does NOT start (it stays queued).
 *     Every gap has a key per workspace (`gapKey`); the FIRST card that hits it
 *     raises ONE Needs-you decision, every later card that hits the same key
 *     attaches to it (`card_access_waits`) and raises nothing. When the gap is
 *     fixed the tick (`syncAccessGaps`, host only, 60 s) starts every waiting
 *     card again by itself and withdraws the decision if it is still open.
 *     Option B of the decision ("start them without it") waives the gap.
 *  4. A tooling gap a bot can fix (the repo folder is missing on this server)
 *     goes to the card's owner bot as ONE card wake (`access_tooling`), not to
 *     the owner; only when no bot can take it does it become a decision.
 *
 * Names and reasons only: this module never reads or writes a secret VALUE, and
 * nothing it logs, stores or puts in a decision contains one.
 *
 * GitHub on a PR card (obj 904732, card-github-guard.ts): push auth for its repo
 * AND a git identity, checked on EVERY spawn path, not only the fresh start:
 * `startSession` runs `enforceCardAccess`, and `sendFollowUp` (follow-ups, card
 * wakes, retries, resumes, decision restarts, reopen) runs the sync
 * `enforceGithubAccessForSpawn`. A gap marks the card blocked
 * (blocked_reason 'github-access', has_blockers), spawns nothing, has no
 * "start without it" option, and clears on the tick once GitHub works.
 *
 * Kill switch: settings.card_access_preflight_enabled='0'. Any error inside the
 * check lets the card start as before (fail open; the spawn's own guards still run).
 */
import type Database from 'better-sqlite3'
import type { CardSecretRequestState, DecisionBriefing, Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import { resolveSecretNames } from './secrets-store.js'
import { resolveActingUserId, safeBotScope, sessionSecretKeyFilter } from './session-spawn-env.js'
import { resolveWriteWorkspace } from './workspaces.js'
import { needStateForCard, type CardAccessNeed } from './decision-access.js'
import { raiseDecision, registerSecretNeedStateResolver, withdrawDecision } from './decisions.js'
import { registerExistingGrantChecker, type ExistingGrantChecker } from './decision-raise-policy.js'
import { logActivity } from './activity-log.js'
import { heldAliasFor } from './secret-aliases.js'
import { EXAMPLE_BOT_PACKS } from './bot-session-scope.js'
import { checkGithubAccess, GITHUB_BLOCKED_REASON, productionGithubPushProbe, refreshGithubPush, setGithubPushProbe } from './card-github-guard.js'

export const PREFLIGHT_SETTING = 'card_access_preflight_enabled'
/** The bot card-wake kind for a tooling gap (agent-chat/card-wakes.ts keeps it alive on a queued card). */
export const ACCESS_TOOLING_WAKE_NEED = 'access_tooling'
export const MAX_RESTARTS_PER_TICK = 10
/**
 * obj 905141 safety net: how many access decisions the check may raise for ONE
 * card in a rolling hour. Past it the check logs one line and raises nothing.
 */
export const MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR = 4

export type GapFixer = 'owner' | 'bot'

export interface AccessGap {
  /** One key per gap per workspace: the same key = the same fix. */
  key: string
  /** github | google | secret | secret_policy | repo_checkout */
  item: string
  /** What the person reads: "GitHub", "Gmail", "GHL_PIT", "the operationkit checkout". */
  label: string
  fixer: GapFixer
  /** Short machine reason (not_connected, no_grant, not_saved, …). */
  reason: string
  /** One plain sentence: what is missing and where it is fixed. Never a value. */
  text: string
  /** The Google need, for the Connect button. */
  need?: CardAccessNeed
  secretName?: string
  /** GitHub gaps: the owner/repo the card pushes to, and every cause found. */
  repo?: string
  causes?: string[]
}

export interface CardAccessReport {
  gaps: AccessGap[]
  /** What the check found in place, e.g. "github:connection", "secret:GHL_PIT". */
  supplied: string[]
}

// ── settings ─────────────────────────────────────────────────────────────────

function getSetting(db: Database.Database, key: string): string | null {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return r?.value ?? null
  } catch {
    return null
  }
}

export function cardAccessPreflightEnabled(db: Database.Database = getDb()): boolean {
  const env = process.env.CC_CARD_ACCESS_PREFLIGHT?.trim()
  if (env === '0') return false
  if (env === '1') return true
  return getSetting(db, PREFLIGHT_SETTING) !== '0'
}

// ── what a card needs ────────────────────────────────────────────────────────

/**
 * Google products a card explicitly names. Stricter than the decision wording
 * classifier on purpose: a bare "drive", "sheet" or "inbox" in a card brief is
 * ordinary English, and a false match here would hold a card back.
 */
const GOOGLE_WORDS: ReadonlyArray<{ re: RegExp; area: NonNullable<CardAccessNeed['area']>; label: string }> = [
  { re: /\bg-?mail\b/i, area: 'gmail', label: 'Gmail' },
  { re: /\bgoogle\s+drive\b/i, area: 'drive', label: 'Google Drive' },
  { re: /\bgoogle\s+docs?\b/i, area: 'docs', label: 'Google Docs' },
  { re: /\bgoogle\s+sheets?\b/i, area: 'sheets', label: 'Google Sheets' },
  { re: /\bgoogle\s+calendar\b/i, area: 'calendar', label: 'Google Calendar' },
]

export function cardGoogleNeeds(text: string): CardAccessNeed[] {
  return GOOGLE_WORDS.filter(w => w.re.test(text)).map(w => ({ connector: 'google-workspace', area: w.area, label: w.label, level: 'read' as const }))
}

/** Names the platform hands every session itself; a card naming one never needs it saved. */
const PLATFORM_NAME = /^(?:CC_|GIT_|GH_|GITHUB_|GOOGLE_WORKSPACE|USER_GOOGLE|TESTCRED_|HOME$|PATH$|USER$|TERM$)/
const CREDENTIAL_WORD = /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PIT|COOKIE|CREDENTIALS?|API)(?:_|$)/

/** Secrets a card names explicitly: `$NAME`, `${NAME}` or `{{secret:NAME}}`. */
export function cardSecretNames(text: string): string[] {
  const out = new Set<string>()
  const add = (n: string) => {
    if (n.length < 3 || n.length > 64 || PLATFORM_NAME.test(n) || !CREDENTIAL_WORD.test(n)) return
    out.add(n)
  }
  for (const m of text.matchAll(/\{\{\s*secret:([A-Z][A-Z0-9_]+)\s*\}\}/g)) add(m[1])
  for (const m of text.matchAll(/\$\{?([A-Z][A-Z0-9_]+)\}?/g)) add(m[1])
  return [...out]
}

function cardText(o: Objective): string {
  const x = o as Objective & { completion_goal?: string | null; acceptance_criteria?: string | null; approved_plan?: string | null }
  return [o.title, o.description, x.completion_goal, x.acceptance_criteria, x.approved_plan].filter(Boolean).join('\n')
}

/**
 * Does THIS card's session hold NAME? The buckets the spawn resolves (card
 * workspace + acting user) and the same key filter (D4 allowlist, bot pack).
 * Names only: nothing is decrypted.
 */
export function cardHoldsSecret(objective: Objective): (name: string) => boolean {
  const userId = resolveActingUserId(objective)
  const names = new Set(resolveSecretNames({ workspace: resolveWriteWorkspace(objective.workspace), userId }))
  const filter = sessionSecretKeyFilter(objective, userId)
  return name => names.has(name) && (filter ? filter(name) : true)
}

/** Is NAME saved for this card's workspace or owner at all (whether or not the session may hold it)? */
export function secretSavedForCard(objective: Objective, name: string): boolean {
  try {
    return resolveSecretNames({ workspace: resolveWriteWorkspace(objective.workspace), userId: resolveActingUserId(objective) }).includes(name)
  } catch {
    return false
  }
}

/**
 * obj 902882: what one pending request really needs, for Needs you > Blocked work
 * and the request response. Null = the card holds the exact name (nothing to ask).
 * A saved name the agent may not hold is `saved_not_allowed` (one admin click,
 * never a value form); a name not saved but held under a near name is `alias`.
 * Only `missing` ever means "ask the owner for a value". Never throws.
 */
export function secretRequestState(
  o: Objective,
  name: string,
  holds: (n: string) => boolean = safeHolds(o),
  saved: (n: string) => boolean = n => secretSavedForCard(o, n),
): CardSecretRequestState | null {
  const safe = (f: (n: string) => boolean, n: string) => { try { return f(n) } catch { return false } }
  if (safe(holds, name)) return null
  const alias = heldAliasFor(name, holds)
  if (safe(saved, name)) return { name, state: 'saved_not_allowed', alias }
  if (alias) return { name, state: 'alias', alias }
  return { name, state: 'missing', alias: null }
}

/**
 * The `secret_env_allowlist` agent subject that lets THIS card's session hold a
 * name: a scoped bot's pack alias (e.g. `cto` for example-cto, where the existing
 * rows live) or its slug; an unscoped card's `agent_context`. Null when no single
 * subject can do it (a card scoped to two bots must match both).
 */
export function cardAllowlistSubject(o: Objective): string | null {
  const scope = safeBotScope(o)
  if (scope) {
    if (scope.slugs.length !== 1) return null
    const slug = scope.slugs[0]
    return EXAMPLE_BOT_PACKS[slug]?.allowlistSlugs?.[0] ?? slug
  }
  return String(o.agent_context || 'general')
}

function botLabel(o: Objective): string {
  const scope = safeBotScope(o)
  return scope?.slugs.join('+') || String(o.agent_context || 'general')
}

// ── the check ────────────────────────────────────────────────────────────────

export interface CheckDeps {
  /** The repo folder check (resolveWorkdir in production); throws when the folder is missing. */
  resolveWorkdir?: (o: Objective) => unknown
}

function safeHolds(o: Objective): (n: string) => boolean {
  let holds: (n: string) => boolean
  try { holds = cardHoldsSecret(o) } catch { return () => false }
  return n => {
    try { return holds(n) } catch { return false }
  }
}

/** The repo folder: a tooling gap a bot can fix. Null = present (or not a repo card). */
export function repoGap(o: Objective, deps: CheckDeps): AccessGap | null {
  if (!o.project || !deps.resolveWorkdir) return null
  try {
    deps.resolveWorkdir(o)
    return null
  } catch (err) {
    if ((err as { code?: string }).code !== 'repo_path_missing') return null
    return {
      key: `${resolveWriteWorkspace(o.workspace)}|repo_checkout|${String(o.project).toLowerCase()}`,
      item: 'repo_checkout', label: `the ${o.project} checkout`, fixer: 'bot', reason: 'repo_path_missing',
      text: `The ${o.project} repo folder is missing on this server (Settings → Workspaces → Repos & projects → Edit path / Fix paths).`,
    }
  }
}

/**
 * GitHub for a PR card (obj 904732): push auth for its repo (a Settings →
 * Secrets GH_TOKEN the card holds, else the broker's decision on the owner's
 * connection, plus the cached live push check) AND a git identity. Null gap =
 * the card can push and commit, or it needs no GitHub at all.
 */
export function githubGap(
  o: Objective,
  holds: (n: string) => boolean = safeHolds(o),
  db: Database.Database = getDb(),
): { gap: AccessGap | null; supplied: string; needed: boolean } {
  const c = checkGithubAccess(db, o, holds)
  if (!c) return { gap: null, supplied: '', needed: false }
  if (!c.causes.length) return { gap: null, supplied: c.supplied, needed: true }
  const primary = c.causes[0]
  const owner = resolveActingUserId(o) ?? 0
  const perOwner = primary.code === 'not_connected' || primary.code === 'no_owner' || primary.code === 'no_git_identity' || primary.code === 'repo_not_linked'
  const who = perOwner ? `u${owner}` : `u${owner}|${botLabel(o)}`
  return {
    supplied: '',
    needed: true,
    gap: {
      key: `${resolveWriteWorkspace(o.workspace)}|github|${c.repo.toLowerCase()}|${primary.code}|${who}`,
      item: 'github', label: 'GitHub', fixer: 'owner', reason: primary.code,
      repo: c.repo, causes: c.causes.map(x => x.code),
      text: `This card needs GitHub access for ${c.repo}: ${c.causes.map(x => `${x.text} (${x.code})`).join('; ')}.`,
    },
  }
}

/** Google read for one product, through the same state the decision's Connect button uses. */
export async function googleGap(db: Database.Database, o: Objective, need: CardAccessNeed): Promise<AccessGap | null> {
  let state = 'blocked'
  let why = ''
  try {
    const v = await needStateForCard(db, o, need)
    state = v.state
    why = v.text
  } catch (err) {
    why = (err as Error).message.slice(0, 160)
  }
  if (state === 'ready') return null
  return {
    key: `${resolveWriteWorkspace(o.workspace)}|google|${need.area}|u${resolveActingUserId(o) ?? 0}|${botLabel(o)}`,
    item: 'google', label: need.label, fixer: 'owner', reason: state, need,
    text: why || `${need.label} read access is not available to this card.`,
  }
}

/** One named secret: held = fine; saved but not allowed for this agent = policy gap; not saved = secret gap. */
export function secretGap(o: Objective, name: string, holds: (n: string) => boolean = safeHolds(o)): AccessGap | null {
  if (holds(name)) return null
  const ws = resolveWriteWorkspace(o.workspace)
  const bot = botLabel(o)
  if (secretSavedForCard(o, name)) {
    return {
      key: `${ws}|secret_policy|${name}|${bot}`,
      item: 'secret_policy', label: name, fixer: 'owner', reason: 'not_allowed', secretName: name,
      text: `${name} is saved for ${ws}, but this card's agent (${bot}) is not allowed to hold it (Settings → Secrets → Shared → Agent env access, or the bot's Secret access).`,
    }
  }
  return {
    key: `${ws}|secret|${name}`,
    item: 'secret', label: name, fixer: 'owner', reason: 'not_saved', secretName: name,
    text: `${name} is not saved for ${ws} (Settings → Secrets).`,
  }
}

/** Everything the card needs and is missing. Reads only. */
export async function checkCardAccess(db: Database.Database, o: Objective, deps: CheckDeps = {}): Promise<CardAccessReport> {
  const gaps: AccessGap[] = []
  const supplied: string[] = []
  const holds = safeHolds(o)
  const repo = repoGap(o, deps)
  if (repo) gaps.push(repo)
  const gh = githubGap(o, holds, db)
  if (gh.gap) gaps.push(gh.gap)
  else if (gh.needed && gh.supplied) supplied.push(gh.supplied)
  const text = cardText(o)
  for (const need of cardGoogleNeeds(text)) {
    const g = await googleGap(db, o, need)
    if (g) gaps.push(g)
    else supplied.push(`google:${need.area}`)
  }
  for (const name of cardSecretNames(text)) {
    const g = secretGap(o, name, holds)
    if (g) gaps.push(g)
    else supplied.push(`secret:${name}`)
  }
  return { gaps, supplied }
}

/** Is THIS gap still there for this card? Re-checks only the gap's own item. */
export async function gapStillOpen(db: Database.Database, g: Pick<GapRow, 'gap_key' | 'item' | 'label'>, o: Objective, deps: CheckDeps = {}): Promise<boolean> {
  let fresh: AccessGap | null = null
  if (g.item === 'repo_checkout') fresh = repoGap(o, deps)
  else if (g.item === 'github') fresh = githubGap(o, safeHolds(o), db).gap
  else if (g.item === 'secret' || g.item === 'secret_policy') fresh = secretGap(o, g.label)
  else if (g.item === 'google') {
    const area = g.gap_key.split('|')[2]
    const w = GOOGLE_WORDS.find(x => x.area === area)
    if (w) fresh = await googleGap(db, o, { connector: 'google-workspace', area: w.area, label: w.label, level: 'read' })
  }
  return !!fresh && fresh.key === g.gap_key
}

// ── the gap registry ─────────────────────────────────────────────────────────

const ensured = new WeakSet<Database.Database>()

export function ensureAccessGapSchema(db: Database.Database): void {
  if (ensured.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_access_gaps (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      gap_key      TEXT    NOT NULL,
      workspace    TEXT    NOT NULL,
      item         TEXT    NOT NULL,
      label        TEXT    NOT NULL DEFAULT '',
      fixer        TEXT    NOT NULL,
      reason       TEXT    NOT NULL DEFAULT '',
      detail       TEXT    NOT NULL DEFAULT '',
      state        TEXT    NOT NULL DEFAULT 'open',
      decision_id  INTEGER,
      wake_id      INTEGER,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      resolved_at  TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_card_access_gaps_live ON card_access_gaps(gap_key) WHERE state IN ('open', 'waived');
    CREATE TABLE IF NOT EXISTS card_access_waits (
      objective_id INTEGER NOT NULL,
      gap_id       INTEGER NOT NULL,
      created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
      released_at  TEXT,
      PRIMARY KEY (objective_id, gap_id)
    );
    CREATE INDEX IF NOT EXISTS idx_card_access_waits_gap ON card_access_waits(gap_id) WHERE released_at IS NULL;
  `)
  ensured.add(db)
}

export interface GapRow {
  id: number
  gap_key: string
  workspace: string
  item: string
  label: string
  fixer: GapFixer
  reason: string
  detail: string
  state: 'open' | 'waived' | 'resolved'
  decision_id: number | null
  wake_id: number | null
}

function liveGap(db: Database.Database, key: string): GapRow | null {
  return (db.prepare("SELECT * FROM card_access_gaps WHERE gap_key = ? AND state IN ('open', 'waived')").get(key) as GapRow | undefined) ?? null
}

function waitingIds(db: Database.Database, gapId: number): number[] {
  return (db.prepare('SELECT objective_id FROM card_access_waits WHERE gap_id = ? AND released_at IS NULL ORDER BY created_at, objective_id').all(gapId) as { objective_id: number }[]).map(r => r.objective_id)
}

/** Plain briefing for ONE gap. Option A names the service so the decision shows its Connect button. */
export function gapBriefing(gap: Pick<AccessGap, 'item' | 'label' | 'text' | 'reason'>, card: Pick<Objective, 'id' | 'title' | 'workspace'>): DecisionBriefing {
  const ws = resolveWriteWorkspace(card.workspace)
  const intro = `Card #${card.id} ("${String(card.title).slice(0, 80)}") did not start: ${gap.text}`
  const rest = ' Every other card in this workspace that hits the same gap waits on this one decision, and they all restart by themselves once it is fixed.'
  const hold = {
    key: 'B',
    label: `Start the waiting cards without ${gap.label}`,
    pros: ['The cards run now', 'Nothing else changes'],
    cons: [`Any step that needs ${gap.label} fails or is skipped and reported`],
    next: `The waiting cards start now without ${gap.label}; later cards with the same gap start too until it is fixed.`,
  }
  if (gap.item === 'secret') {
    return {
      context: intro + rest,
      question: `Will you save ${gap.label} once for ${ws}?`,
      options: [
        { key: 'A', label: `Save ${gap.label} once`, pros: ['Every card in this workspace gets it', 'Asked once, never again'], cons: ['You need the value at hand'], next: `You paste it in the form on this decision; the waiting cards restart by themselves.` },
        hold,
      ],
      recommended: 'A',
      recommended_why: 'The card named this secret, so it most likely cannot finish without it.',
    }
  }
  if (gap.item === 'secret_policy') {
    return {
      context: intro + rest,
      question: `Should cards of this agent hold ${gap.label}?`,
      options: [
        { key: 'A', label: `Let this agent hold ${gap.label}`, pros: ['Nothing new to paste: the value is already saved'], cons: ['One more agent holds this secret'], next: 'You add the name to the agent env list in Settings → Secrets → Shared (or tick it on the bot\'s secret list); the waiting cards restart by themselves.' },
        hold,
      ],
      recommended: 'A',
      recommended_why: 'The value is already saved for this workspace; only the agent list is in the way.',
    }
  }
  if (gap.item === 'repo_checkout') {
    return {
      context: intro + rest,
      question: `How should cards get ${gap.label}?`,
      options: [
        { key: 'A', label: 'Fix the repo folder path', pros: ['Cards run in the right checkout'], cons: ['Someone has to find the right folder'], next: 'You use Edit path or Fix paths in Settings → Workspaces → Repos & projects; the waiting cards restart by themselves.' },
        { key: 'B', label: 'Keep the cards waiting', pros: ['Nothing runs in the wrong place'], cons: ['The cards stay queued'], next: 'Nothing changes until the folder is fixed.' },
      ],
      recommended: 'A',
      recommended_why: 'A card cannot work on a repo whose folder is missing.',
    }
  }
  if (gap.item === 'github') {
    // obj 904732: a PR card cannot deliver without GitHub, so there is no "start without it".
    const fixable = gap.reason === 'bot_scope'
      ? "Put GitHub on the working agent's own connector list (Settings → Connectors → GitHub → Who can use it), or move the card to an agent that has it"
      : gap.reason === 'no_git_identity'
        ? 'Connect GitHub for the card owner (Settings → Connectors → GitHub), or set FALLBACK_GIT_NAME / FALLBACK_GIT_EMAIL in the install config'
        : gap.reason === 'repo_not_linked'
          ? 'Link the repo to this workspace (Settings → Workspaces → Repos & projects)'
          : 'Connect or grant GitHub with push access to the repo (Settings → Connectors → GitHub)'
    return {
      context: intro + ' The card is blocked: no session runs and nothing is spent until this is fixed.' + rest,
      question: `How should cards in ${ws} get GitHub push access?`,
      options: [
        {
          key: 'A',
          label: 'Give these cards GitHub access',
          pros: ['The waiting cards restart by themselves', 'Later cards get it too: asked once'],
          cons: ['Takes a change in Settings from you'],
          next: `${fixable}; the waiting cards restart by themselves within a minute.`,
        },
        {
          key: 'B',
          label: 'Keep the cards blocked',
          pros: ['Nothing runs or spends money'],
          cons: ['The cards cannot open their pull requests'],
          next: 'Nothing changes; the cards stay blocked until GitHub access works.',
        },
      ],
      recommended: 'A',
      recommended_why: 'A card that opens a pull request cannot deliver anything without GitHub.',
    }
  }
  const verb = gap.reason === 'grant' || gap.reason === 'no_grant' || gap.reason === 'access_rule' ? 'Grant' : 'Connect'
  const level = gap.item === 'google' ? ' read' : ''
  return {
    context: intro + rest,
    question: `How should cards in ${ws} get ${gap.label}${level} access?`,
    options: [
      {
        key: 'A',
        label: `${verb} ${gap.label}${level} access`,
        pros: ['The waiting cards restart by themselves', 'Later cards get it too: asked once'],
        cons: [gap.item === 'github' && gap.reason === 'bot_scope' ? "Needs GitHub on the bot's own list (a code change)" : 'Takes one click or one sign-in from you'],
        next: `You use the button on this decision (or Settings → Connectors → ${gap.item === 'github' ? 'GitHub' : 'Google Workspace'}); the waiting cards restart by themselves.`,
      },
      hold,
    ],
    recommended: 'A',
    recommended_why: `The card needs ${gap.label} to do its work.`,
  }
}

export interface GapAttach {
  gapId: number
  state: 'open' | 'waived'
  /** The one decision for this gap (null = a bot is on it, or raising failed and the tick retries). */
  decisionId: number | null
  wakeId: number | null
  /** This call created the gap (the first card to hit it). */
  created: boolean
  /** This card was not waiting on it before. */
  newWait: boolean
}

export interface AttachDeps {
  /** Route a tooling gap to the card's owner bot; returns the wake id, or null when no bot can take it. */
  wakeOwnerBot?: (db: Database.Database, card: Objective, gap: AccessGap, gapId: number) => number | null
}

/** Record that `card` waits on `gap`; the first card to hit a gap raises its ONE decision (or wake). */
export function attachCardToGap(db: Database.Database, card: Objective, gap: AccessGap, deps: AttachDeps = {}): GapAttach {
  ensureAccessGapSchema(db)
  const tx = db.transaction((): GapAttach => {
    let row = liveGap(db, gap.key)
    let created = false
    if (!row) {
      const id = Number(db.prepare(
        `INSERT INTO card_access_gaps (gap_key, workspace, item, label, fixer, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(gap.key, resolveWriteWorkspace(card.workspace), gap.item, gap.label, gap.fixer, gap.reason, gap.text.slice(0, 500)).lastInsertRowid)
      row = db.prepare('SELECT * FROM card_access_gaps WHERE id = ?').get(id) as GapRow
      created = true
    }
    const ins = db.prepare('INSERT OR IGNORE INTO card_access_waits (objective_id, gap_id) VALUES (?, ?)').run(card.id, row.id)
    let newWait = ins.changes > 0
    if (!newWait) {
      const re = db.prepare('UPDATE card_access_waits SET released_at = NULL WHERE objective_id = ? AND gap_id = ? AND released_at IS NOT NULL').run(card.id, row.id)
      newWait = re.changes > 0
    }
    return { gapId: row.id, state: row.state === 'waived' ? 'waived' : 'open', decisionId: row.decision_id, wakeId: row.wake_id, created, newWait }
  })
  const out = tx()
  if (out.state === 'open' && out.decisionId == null && out.wakeId == null) {
    const routed = routeGap(db, out.gapId, card, gap, deps)
    out.decisionId = routed.decisionId
    out.wakeId = routed.wakeId
  }
  return out
}

function routeGap(db: Database.Database, gapId: number, card: Objective, gap: AccessGap, deps: AttachDeps): { decisionId: number | null; wakeId: number | null } {
  if (gap.fixer === 'bot' && deps.wakeOwnerBot) {
    let wakeId: number | null = null
    try { wakeId = deps.wakeOwnerBot(db, card, gap, gapId) } catch { wakeId = null }
    if (wakeId != null) {
      db.prepare("UPDATE card_access_gaps SET wake_id = ?, updated_at = datetime('now') WHERE id = ?").run(wakeId, gapId)
      return { decisionId: null, wakeId }
    }
  }
  const decisionId = raiseGapDecision(db, gapId, card, gap)
  return { decisionId, wakeId: null }
}

/** Access decisions this check raised for `cardId` in the last hour (source job_disposition, no agent: only server jobs raise those). */
export function accessDecisionsLastHour(db: Database.Database, cardId: number): number {
  const r = db.prepare(
    "SELECT COUNT(*) AS n FROM decisions WHERE objective_id = ? AND source = 'job_disposition' AND agent_slug IS NULL AND created_at >= datetime('now', '-1 hour')",
  ).get(cardId) as { n: number }
  return r.n
}

/** Card id → when its cap line was last logged (one line per card per hour, not one per pass). */
const capLogged = new Map<number, number>()
/** Test hook: forget which cards already logged their cap line. */
export function resetAccessDecisionCapLog(): void { capLogged.clear() }

function raiseGapDecision(db: Database.Database, gapId: number, card: Objective, gap: Pick<AccessGap, 'item' | 'label' | 'text' | 'reason' | 'secretName'>): number | null {
  try {
    // obj 905141 — at most ONE open decision per gap: if this gap's decision is still open, that is the one.
    const own = db.prepare(
      "SELECT d.id FROM card_access_gaps g JOIN decisions d ON d.id = g.decision_id WHERE g.id = ? AND d.state = 'open'",
    ).get(gapId) as { id: number } | undefined
    if (own) return own.id
    // obj 905141 — hard cap per card per rolling hour: log one line, raise nothing.
    if (accessDecisionsLastHour(db, card.id) >= MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR) {
      const last = capLogged.get(card.id) ?? 0
      if (Date.now() - last >= 3_600_000) {
        capLogged.set(card.id, Date.now())
        console.warn(`[card-access] cap reached: card #${card.id} already has ${MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR} access decisions in the last hour; not raising another (gap #${gapId}, ${gap.item})`)
      }
      return null
    }
    // obj 905141 — the open decisions of OTHER live access gaps stay open: a gap on
    // connector B never withdraws the decision for connector A (raiseDecision
    // otherwise supersedes every open decision on the same card).
    const keepOpen = (db.prepare(
      "SELECT decision_id FROM card_access_gaps WHERE id != ? AND state IN ('open', 'waived') AND decision_id IS NOT NULL",
    ).all(gapId) as { decision_id: number }[]).map(r => r.decision_id)
    const r = raiseDecision(db, {
      keepOpen,
      objective_id: card.id,
      workspace: resolveWriteWorkspace(card.workspace),
      source: 'job_disposition',
      agent_slug: null,
      actor: { type: 'system', job: 'card-access' },
      briefing: gapBriefing(gap, card),
      ...(gap.item === 'secret' && gap.secretName
        ? { secret_request: { name: gap.secretName, label: gap.secretName, instructions: `Paste ${gap.secretName} once; it is saved for the whole workspace and every waiting card restarts by itself.`, scope: 'workspace' } }
        : {}),
      skipPolicy: true,
    })
    if (!r.ok) {
      console.warn(`[card-access] decision for gap #${gapId} not raised: ${r.errors.join('; ').slice(0, 200)}`)
      return null
    }
    db.prepare("UPDATE card_access_gaps SET decision_id = ?, updated_at = datetime('now') WHERE id = ?").run(r.decision.id, gapId)
    return r.decision.id
  } catch (err) {
    console.warn(`[card-access] decision for gap #${gapId} not raised:`, (err as Error).message.slice(0, 200))
    return null
  }
}

// ── the start guard ──────────────────────────────────────────────────────────

/** Thrown by startSession: the card stays queued until its access is fixed. */
export class CardAccessBlockedError extends Error {
  readonly code = 'access_blocked'
  constructor(
    message: string,
    readonly objectiveId: number,
    readonly gaps: Array<{ item: string; label: string; reason: string; decision_id: number | null; wake_id: number | null; repo?: string }>,
  ) {
    super(message)
    this.name = 'CardAccessBlockedError'
  }
}

export interface EnforceDeps extends CheckDeps, AttachDeps {}

/**
 * The start guard. Returns when the card may start; throws
 * CardAccessBlockedError (card stays queued) when an open gap remains, or
 * re-throws the repo folder error after recording its tooling gap.
 */
export async function enforceCardAccess(o: Objective, deps: EnforceDeps = {}, db: Database.Database = getDb()): Promise<CardAccessReport | null> {
  if (!cardAccessPreflightEnabled(db)) return null
  let report: CardAccessReport
  try {
    report = await checkCardAccess(db, o, deps)
  } catch (err) {
    console.warn(`[card-access] check for card #${o.id} failed; starting it as before:`, (err as Error).message.slice(0, 200))
    return null
  }
  if (!report.gaps.length) {
    releaseCardWaits(db, o.id)
    clearGithubBlock(db, o.id)
    return report
  }
  if (!report.gaps.some(g => g.item === 'github')) clearGithubBlock(db, o.id)
  const blocking = recordGaps(db, o, report.gaps, deps)
  if (!blocking.length) return report
  // A missing repo folder keeps its own error (and 409 contract) once recorded.
  const repoErr = blocking.length === 1 && blocking[0].item === 'repo_checkout' ? captureRepoError(o, deps) : null
  if (repoErr) throw repoErr
  throw new CardAccessBlockedError(blockedMessage(o, blocking), o.id, blocking)
}

/**
 * obj 904732 — the GitHub half of the guard, SYNC, for every respawn that does
 * not go through startSession (sendFollowUp: follow-ups, card wakes, usage-limit
 * and overload resumes, abnormal-end and no-output retries, decision restarts,
 * reopen). Same gap, same ONE decision, same block as the start guard. Throws
 * CardAccessBlockedError before any side effect; returns when the card may spawn.
 */
export function enforceGithubAccessForSpawn(o: Objective, db: Database.Database = getDb()): void {
  if (!cardAccessPreflightEnabled(db)) return
  let gap: AccessGap | null
  try {
    gap = githubGap(o, safeHolds(o), db).gap
  } catch (err) {
    console.warn(`[card-access] GitHub check for card #${o.id} failed; respawning as before:`, (err as Error).message.slice(0, 200))
    return
  }
  if (!gap) {
    clearGithubBlock(db, o.id)
    return
  }
  const blocking = recordGaps(db, o, [gap], {})
  if (!blocking.length) return
  throw new CardAccessBlockedError(blockedMessage(o, blocking), o.id, blocking)
}

function blockedMessage(o: Objective, blocking: CardAccessBlockedError['gaps']): string {
  const gh = blocking.find(b => b.item === 'github')
  const head = gh?.repo
    ? `Card #${o.id} is blocked: needs GitHub access for ${gh.repo} (${gh.reason}).`
    : `Card #${o.id} did not start: it is missing ${blocking.map(b => b.label).join(', ')}.`
  return `${head} ` +
    blocking.map(b => (b.decision_id != null ? `${b.label}: waiting on decision #${b.decision_id}` : b.wake_id != null ? `${b.label}: its owner bot is fixing it` : `${b.label}: waiting`)).join('; ') +
    '. No session was started. It restarts by itself once the access is fixed.'
}

/** Attach the card to each gap (ONE decision per gap), note it once per gap, mark a GitHub block. */
function recordGaps(db: Database.Database, o: Objective, gaps: AccessGap[], deps: AttachDeps): CardAccessBlockedError['gaps'] {
  const blocking: CardAccessBlockedError['gaps'] = []
  for (const gap of gaps) {
    let a: GapAttach
    try {
      a = attachCardToGap(db, o, gap, deps)
    } catch (err) {
      if (gap.item === 'github') {
        // A PR card never spawns without GitHub, even when the registry write failed.
        markGithubBlocked(db, o.id)
        blocking.push({ item: gap.item, label: gap.label, reason: gap.reason, decision_id: null, wake_id: null, repo: gap.repo })
        continue
      }
      console.warn(`[card-access] gap ${gap.item} for card #${o.id} not recorded; starting as before:`, (err as Error).message.slice(0, 200))
      continue
    }
    // obj 904732: a GitHub gap is never waived: a PR card cannot deliver without it.
    if (a.state === 'waived' && gap.item !== 'github') continue
    blocking.push({ item: gap.item, label: gap.label, reason: gap.reason, decision_id: a.decisionId, wake_id: a.wakeId, ...(gap.repo ? { repo: gap.repo } : {}) })
    if (gap.item === 'github') markGithubBlocked(db, o.id)
    if (a.newWait) {
      const where = a.decisionId != null ? `decision #${a.decisionId}` : a.wakeId != null ? 'its owner bot (card wake)' : 'the access check'
      try {
        logActivity({
          project: o.project || 'operationkit',
          workspace: o.workspace,
          objective_id: o.id,
          event_type: 'blocker',
          title: `Waiting for access before start: ${gap.label}`,
          detail: `${gap.text} Waiting on ${where}; this card restarts by itself once it is fixed.`,
          metadata: { kind: 'card_access_wait', item: gap.item, reason: gap.reason, gap_id: a.gapId, decision_id: a.decisionId, wake_id: a.wakeId, first: a.created, ...(gap.causes ? { repo: gap.repo, causes: gap.causes } : {}) },
        })
      } catch { /* the wait row is the record */ }
    }
  }
  return blocking
}

/**
 * Mark the card blocked for GitHub (has_blockers + blocked_reason 'github-access')
 * and, if it was `working` with nothing spawned, park it in `queue` so no path
 * treats it as a live run. Never overwrites another blocked_reason.
 */
function markGithubBlocked(db: Database.Database, objectiveId: number): void {
  try {
    db.prepare(
      `UPDATE objectives
          SET has_blockers = 1,
              blocked_reason = CASE WHEN blocked_reason IS NULL OR blocked_reason = ? THEN ? ELSE blocked_reason END,
              status = CASE WHEN status = 'working' THEN 'queue' ELSE status END,
              updated_at = datetime('now')
        WHERE id = ? AND status NOT IN ('done', 'cancelled')`,
    ).run(GITHUB_BLOCKED_REASON, GITHUB_BLOCKED_REASON, objectiveId)
  } catch (err) {
    console.warn(`[card-access] could not mark card #${objectiveId} blocked:`, (err as Error).message.slice(0, 200))
  }
}

/** GitHub works for the card again: drop OUR block (another blocked_reason is left alone). */
export function clearGithubBlock(db: Database.Database, objectiveId: number): void {
  try {
    db.prepare(
      "UPDATE objectives SET blocked_reason = NULL, has_blockers = 0, updated_at = datetime('now') WHERE id = ? AND blocked_reason = ?",
    ).run(objectiveId, GITHUB_BLOCKED_REASON)
  } catch { /* nothing to clear */ }
}

function captureRepoError(o: Objective, deps: CheckDeps): Error | null {
  try {
    deps.resolveWorkdir?.(o)
    return null
  } catch (err) {
    return err as Error
  }
}

function releaseCardWaits(db: Database.Database, objectiveId: number): void {
  try {
    ensureAccessGapSchema(db)
    db.prepare("UPDATE card_access_waits SET released_at = datetime('now') WHERE objective_id = ? AND released_at IS NULL").run(objectiveId)
  } catch { /* nothing waiting */ }
}

// ── the tick ─────────────────────────────────────────────────────────────────

const STARTABLE = new Set(['queue', 'planning'])
const FINISHED = new Set(['done', 'cancelled'])

export interface SyncDeps extends CheckDeps, AttachDeps {
  /** Start a waiting card (the internal status route in production). */
  startCard?: (id: number) => Promise<boolean>
}

export interface SyncResult {
  resolved: number[]
  waived: number[]
  reraised: number[]
  restarted: number[]
}

function loadCard(db: Database.Database, id: number): Objective | null {
  return (db.prepare('SELECT * FROM objectives WHERE id = ? AND deleted_at IS NULL').get(id) as Objective | undefined) ?? null
}

/** One pass over every live gap. Never throws. */
export async function syncAccessGaps(db: Database.Database, deps: SyncDeps = {}): Promise<SyncResult> {
  const out: SyncResult = { resolved: [], waived: [], reraised: [], restarted: [] }
  try {
    ensureAccessGapSchema(db)
    const gaps = db.prepare("SELECT * FROM card_access_gaps WHERE state IN ('open', 'waived') ORDER BY id").all() as GapRow[]
    let budget = MAX_RESTARTS_PER_TICK
    for (const g of gaps) {
      // Drop waits of cards that started some other way, finished or were deleted.
      const cards: Objective[] = []
      for (const id of waitingIds(db, g.id)) {
        const c = loadCard(db, id)
        if (c && !FINISHED.has(String(c.status))) cards.push(c)
        else db.prepare("UPDATE card_access_waits SET released_at = datetime('now') WHERE objective_id = ? AND gap_id = ?").run(id, g.id)
      }
      const dec = g.decision_id != null
        ? (db.prepare('SELECT id, state, chosen FROM decisions WHERE id = ?').get(g.decision_id) as { id: number; state: string; chosen: string | null } | undefined)
        : undefined

      // Is the gap still there? Re-check against a card that waits on it.
      let fixed = false
      if (cards.length) {
        try {
          if (g.item === 'github') await refreshGithubPush(db, cards[0], { force: true })
          fixed = !(await gapStillOpen(db, g, cards[0], deps))
        } catch { fixed = false }
      }

      if (fixed || (!cards.length && g.state === 'open')) {
        db.prepare("UPDATE card_access_gaps SET state = 'resolved', resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(g.id)
        if (dec?.state === 'open') withdrawDecision(db, dec.id, fixed ? `${g.label} works now; the waiting cards restart by themselves` : 'no card waits on this any more')
        out.resolved.push(g.id)
      } else if (g.state === 'open' && dec?.state === 'decided' && dec.chosen === 'B' && g.item !== 'repo_checkout' && g.item !== 'github') {
        db.prepare("UPDATE card_access_gaps SET state = 'waived', updated_at = datetime('now') WHERE id = ?").run(g.id)
        out.waived.push(g.id)
      } else if (g.state === 'waived') {
        // Waived earlier: start whoever still waits (a tick's restart budget may have left some).
      } else if (g.state === 'open' && cards.length && g.wake_id == null && (!dec || dec.state === 'withdrawn')) {
        // The decision went away (its card was cancelled) while others still wait: ask once more on the next card.
        db.prepare('UPDATE card_access_gaps SET decision_id = NULL WHERE id = ?').run(g.id)
        const id = raiseGapDecision(db, g.id, cards[0], { item: g.item, label: g.label, text: g.detail, reason: g.reason, secretName: g.item === 'secret' ? g.label : undefined })
        if (id != null) out.reraised.push(g.id)
        continue
      } else {
        continue
      }

      // Fixed or waived: start the cards that waited on it.
      if (fixed && g.item === 'github') for (const c of cards) clearGithubBlock(db, c.id)
      for (const c of cards) {
        if (!STARTABLE.has(String(c.status))) {
          // A running worker (it asked from inside its session): nothing to restart.
          db.prepare("UPDATE card_access_waits SET released_at = datetime('now') WHERE objective_id = ? AND gap_id = ?").run(c.id, g.id)
          continue
        }
        if (budget <= 0 || !deps.startCard) break
        budget--
        let ok = false
        try { ok = await deps.startCard(c.id) } catch { ok = false }
        if (ok) {
          out.restarted.push(c.id)
          db.prepare("UPDATE card_access_waits SET released_at = datetime('now') WHERE objective_id = ? AND gap_id = ?").run(c.id, g.id)
        }
      }
    }
    // A waived gap whose access now works is resolved, so a later gap asks again.
    for (const g of db.prepare("SELECT * FROM card_access_gaps WHERE state = 'waived'").all() as GapRow[]) {
      if (waitingIds(db, g.id).length) continue
      const recent = db.prepare('SELECT objective_id FROM card_access_waits WHERE gap_id = ? ORDER BY created_at DESC LIMIT 1').get(g.id) as { objective_id: number } | undefined
      const c = recent ? loadCard(db, recent.objective_id) : null
      if (!c) continue
      try {
        if (!(await gapStillOpen(db, g, c, deps))) {
          db.prepare("UPDATE card_access_gaps SET state = 'resolved', resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(g.id)
          out.resolved.push(g.id)
        }
      } catch { /* try again next tick */ }
    }
  } catch (err) {
    console.warn('[card-access] tick failed:', (err as Error).message.slice(0, 200))
  }
  return out
}

/** Open gaps, for a worker's request_secret: the one gap a saved-but-not-allowed secret already waits on. */
export function openGapDecisionFor(db: Database.Database, key: string): number | null {
  try {
    ensureAccessGapSchema(db)
    return liveGap(db, key)?.decision_id ?? null
  } catch {
    return null
  }
}

// ── host wiring ──────────────────────────────────────────────────────────────

/** Production tooling route: ONE card wake to the card's owner bot (null = no bot can take it). */
export async function productionWakeOwnerBot(): Promise<NonNullable<AttachDeps['wakeOwnerBot']>> {
  const { resolveCardWakeRoute, enqueueCardWake } = await import('./agent-chat/card-wake-routing.js')
  return (db, card, gap, gapId) => {
    const route = resolveCardWakeRoute(card as Objective & { workspace: string | null }, db)
    if (!route.ok) return null
    const w = enqueueCardWake(db, {
      event_id: `card-access-gap:${gapId}`,
      slug: route.slug,
      objective_id: card.id,
      workspace: route.workspace,
      user_id: route.userId,
      source_event_id: null,
      need_kind: ACCESS_TOOLING_WAKE_NEED,
      need_why: `${gap.text} Card #${card.id} (and any card with the same gap) waits and restarts by itself once it is fixed. Fix it with your tools if you can; raise a decision only for a real owner call.`,
    })
    return w && w.status !== 'skipped' ? w.id : null
  }
}

let timer: ReturnType<typeof setInterval> | null = null

/** Host instance only (index.ts). Every minute: re-check gaps, restart cards whose access works now. */
export function startCardAccessTick(getDbFn: () => Database.Database): void {
  if (timer) return
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      const { startChildViaInternalApi } = await import('./fanout-runtime.js')
      const { resolveWorkdir } = await import('./prompt-builder.js')
      const r = await syncAccessGaps(getDbFn(), { startCard: startChildViaInternalApi, resolveWorkdir, wakeOwnerBot: await productionWakeOwnerBot() })
      if (r.resolved.length || r.waived.length || r.reraised.length || r.restarted.length) {
        console.log(`[card-access] resolved=${r.resolved.join(',') || '-'} waived=${r.waived.join(',') || '-'} reraised=${r.reraised.join(',') || '-'} restarted=${r.restarted.join(',') || '-'}`)
      }
    } catch (err) {
      console.warn('[card-access] tick failed:', (err as Error).message.slice(0, 200))
    } finally {
      running = false
    }
  }
  // obj 904732: the live push check runs on the host only (never a scratch server or a test).
  setGithubPushProbe(productionGithubPushProbe(getDbFn))
  timer = setInterval(() => { void tick() }, 60_000)
  timer.unref()
  void startSecretRequestSweep(getDbFn)
  void startGoogleRequestSweep(getDbFn)
}

/** obj 902883: stale Google access requests, once at boot and every minute. */
async function startGoogleRequestSweep(getDbFn: () => Database.Database): Promise<void> {
  try {
    const { sweepStaleGoogleAccessRequests } = await import('./google-access-request-sweep.js')
    const run = () => {
      const r = sweepStaleGoogleAccessRequests(getDbFn())
      if (r.cleared.length) console.log(`[google-access-sweep] cleared ${r.cleared.map(c => `#${c.objective_id}`).join(' ')}`)
    }
    run()
    const t = setInterval(run, 60_000)
    t.unref()
  } catch (err) {
    console.warn('[google-access-sweep] failed to start:', (err as Error).message.slice(0, 200))
  }
}

/** Stale secret requests: once at boot, after every secret save, and on each tick. */
async function startSecretRequestSweep(getDbFn: () => Database.Database): Promise<void> {
  try {
    const { sweepSatisfiedSecretRequests } = await import('./secret-request-sweep.js')
    const { onSecretSaved } = await import('./secrets-store.js')
    const run = (workspace?: string | null) => {
      const r = sweepSatisfiedSecretRequests(getDbFn(), { workspace: workspace ?? null })
      if (r.cleared.length) console.log(`[secret-request-sweep] cleared ${r.cleared.map(c => `#${c.objective_id}:${c.names.join('+')}`).join(' ')}`)
      if (r.chat.length) console.log(`[secret-request-sweep] closed chat forms ${r.chat.map(c => `${c.agent_slug}@${c.workspace}:${c.name}`).join(' ')}`)
    }
    run()
    onSecretSaved(e => run(e.scopeType === 'workspace' || e.scopeType === 'workspace_user' ? e.workspace : null))
    const t = setInterval(run, 60_000)
    t.unref()
  } catch (err) {
    console.warn('[secret-request-sweep] failed to start:', (err as Error).message.slice(0, 200))
  }
}

// obj 902882: the decision secret form asks this module what each name really needs.
registerSecretNeedStateResolver((objectiveId, names) => {
  const out = new Map<string, { state: CardSecretRequestState['state']; alias: string | null }>()
  if (names.length === 0) return out
  const o = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId) as Objective | undefined
  if (!o) return out
  const holds = safeHolds(o)
  for (const n of names) {
    const st = secretRequestState(o, n, holds)
    if (st) out.set(n, { state: st.state, alias: st.alias })
  }
  return out
})

/**
 * obj 904834 (decision #2164): the grant a card's decision says it is missing,
 * when this card already has it. The same checks the pre-start check uses
 * (`cardHoldsSecret`, `checkGithubAccess`); read-only. Null = missing, or cannot tell.
 * GitHub counts only for the card's OWN linked repo: an ask that names another
 * repo is a widening and goes to the person.
 */
export const existingGrantForCard: ExistingGrantChecker = (db, objectiveId, key) => {
  const o = db.prepare('SELECT * FROM objectives WHERE id = ? AND deleted_at IS NULL').get(objectiveId) as Objective | undefined
  if (!o) return null
  if (key.type === 'secret') {
    if (!safeHolds(o)(key.subject)) return null
    return `The secret ${key.subject} is already saved and this card's sessions may use it (as $${key.subject} in a new session, or {{secret:${key.subject}}} through the secrets broker).`
  }
  if (key.type === 'github_access') {
    let c: ReturnType<typeof checkGithubAccess>
    try { c = checkGithubAccess(db, o, safeHolds(o)) } catch { return null }
    if (!c || c.causes.length) return null
    const repo = c.repo
    if (key.subject !== 'github' && !repo.toLowerCase().endsWith(key.subject)) return null
    return c.supplied === 'github:secret'
      ? `GitHub for ${repo} is already available to this card through a saved GitHub token it may use.`
      : `GitHub for ${repo} is already available to this card through the card owner's GitHub connection, which covers this agent in this workspace.`
  }
  return null
}
registerExistingGrantChecker(existingGrantForCard)
