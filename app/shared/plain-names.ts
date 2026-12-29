/**
 * Plain names for the app's faces (obj 904933, design review 2026-12-22).
 *
 * Internal codes were showing everywhere: card titles starting "READ-ONLY
 * (L-12):", sender lines reading "internal relay (unattributed) · not
 * verified", accounts called "s8". The helpers here turn those into plain
 * words FOR DISPLAY ONLY. Nothing here changes stored data, an id, a stamp the
 * session reads, or what any API returns: every helper also hands back the raw
 * value so the page can keep it in a tooltip or a details area.
 *
 * Trust is never decided here. `plainSender` words a line a person reads; who
 * may approve what stays in server/src/lib/message-provenance.ts.
 */
import type { MessageSender } from './types-core.js'
import { DELEGATION_ACTION_LABELS } from './delegation.js'

// ── Card titles ──────────────────────────────────────────────────────────────

export type CardTitleTagKey = 'read_only' | 'plan' | 'pr_only'

export interface CardTitleTag {
  key: CardTitleTagKey
  /** The plain words shown as a small tag. */
  label: string
  /** One line for the tag's tooltip. */
  hint: string
}

export interface CardTitleDisplay {
  /** The title to show: the stored title without its leading machine prefixes. */
  text: string
  /** The stored title, unchanged. Show it in a tooltip or details area. */
  raw: string
  /** True when `text` differs from `raw`. */
  stripped: boolean
  /** What the stripped prefixes meant, in order, without repeats. */
  tags: CardTitleTag[]
  /** The goal (loop) the prefix named, e.g. 12 for "L-12"; null when none. */
  loopId: number | null
}

const TITLE_TAGS: Record<CardTitleTagKey, CardTitleTag> = {
  read_only: { key: 'read_only', label: 'Read-only', hint: 'This card only looks things up. It changes nothing.' },
  plan: { key: 'plan', label: 'Plan', hint: 'This card writes a plan. It does not do the work.' },
  pr_only: { key: 'pr_only', label: 'PR only', hint: 'This card opens a pull request. It does not merge or deploy.' },
}

/**
 * Every leading mode word a bot writes in front of a title. Upper case only:
 * "PLAN: Q1" is a machine prefix, "Plan: a trip to Lisbon" is a title.
 * Exported so the test can prove each one is stripped.
 */
export const CARD_TITLE_MODE_PREFIXES: ReadonlyArray<{ word: string; tag: CardTitleTagKey }> = [
  { word: 'READ-ONLY', tag: 'read_only' },
  { word: 'READ ONLY', tag: 'read_only' },
  { word: 'READONLY', tag: 'read_only' },
  { word: 'PLAN-ONLY', tag: 'plan' },
  { word: 'PLAN ONLY', tag: 'plan' },
  { word: 'PLAN', tag: 'plan' },
  { word: 'PR-ONLY', tag: 'pr_only' },
  { word: 'PR ONLY', tag: 'pr_only' },
]

// "READ-ONLY (L-12): …", "[PLAN] …", "PR ONLY - …". The separator is required
// unless the word sat in square brackets, so "PLAN B for launch" is untouched.
const MODE_WORDS = CARD_TITLE_MODE_PREFIXES.map(p => p.word).join('|')
const MODE_PLAIN = new RegExp(`^(${MODE_WORDS})(?: ?\\((L-\\d{1,9})\\))? ?(?::|-|\u2013|\u2014) ?`)
const MODE_BRACKET = new RegExp(`^\\[(${MODE_WORDS})(?: ?\\((L-\\d{1,9})\\))?\\] ?(?::|-|\u2013|\u2014)? ?`)
// "L-13: …", "L-13 - …", "[L-13] …", "(L-13) …".
const LOOP_PLAIN = /^(L-\d{1,9}) ?(?::|-|\u2013|\u2014) ?/
const LOOP_WRAPPED = /^(?:\[(L-\d{1,9})\]|\((L-\d{1,9})\)) ?(?::|-|\u2013|\u2014)? ?/

function loopIdOf(ref: string | undefined): number | null {
  if (!ref) return null
  const n = Number(ref.slice(2))
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * The title to show for a card, with its leading machine prefixes ("READ-ONLY
 * (L-12):", "L-13:", "PLAN:") taken off and their meaning returned as tags.
 * Display only: callers keep `raw` reachable (tooltip, details). A title that
 * would be empty after stripping is shown as stored.
 */
export function displayCardTitle(title: string | null | undefined): CardTitleDisplay {
  const raw = typeof title === 'string' ? title : ''
  let rest = raw.trimStart()
  const tags: CardTitleTag[] = []
  let loopId: number | null = null
  // A title carries at most a few prefixes; the cap only bounds a pathological one.
  for (let i = 0; i < 6; i++) {
    const mode = MODE_PLAIN.exec(rest) ?? MODE_BRACKET.exec(rest)
    if (mode) {
      const key = CARD_TITLE_MODE_PREFIXES.find(p => p.word === mode[1])?.tag
      if (key && !tags.some(t => t.key === key)) tags.push(TITLE_TAGS[key])
      loopId = loopId ?? loopIdOf(mode[2])
      rest = rest.slice(mode[0].length)
      continue
    }
    const loop = LOOP_PLAIN.exec(rest) ?? LOOP_WRAPPED.exec(rest)
    if (loop) {
      loopId = loopId ?? loopIdOf(loop[1] ?? loop[2])
      rest = rest.slice(loop[0].length)
      continue
    }
    break
  }
  const text = rest.trim()
  if (!text || text === raw) return { text: raw, raw, stripped: false, tags: [], loopId: null }
  return { text, raw, stripped: true, tags, loopId }
}

/** Just the words to show, for places with no room for tags (lists, aria labels). */
export function plainCardTitle(title: string | null | undefined): string {
  return displayCardTitle(title).text
}

// ── Message senders ──────────────────────────────────────────────────────────

export interface PlainSender {
  /** The line on the face of the message. */
  text: string
  /** Tooltip / details: how the server knows (or does not know) who sent it, and the raw label. */
  detail: string
  /** True only for a verified owner: the one sender whose message counts as approval. */
  verifiedOwner: boolean
  /** True for any bot, script or automatic sender. Never true together with `verifiedOwner`. */
  machine: boolean
}

/** What the unattributed internal relay is called on the server. Raw; shown only in details. */
export const UNATTRIBUTED_RELAY_LABEL = 'internal relay (unattributed)'

export const NOT_OWNER_NOTE = 'Not verified, and not the owner\'s approval.'

// The first line the server's chat tools put in front of a bot's card message
// (services/agent-chat/full-access-tools.ts, card-wake-tools.ts):
//   [From the bot Operation Kit Dev (Full access in operationkit), acting for admin. …]
//   [From the bot Scout (@scout), the owner of this card, in a card wake, acting for admin. …]
const BOT_HEADER = /^\[From the bot ([^\n()[\],]{1,80}?)(?: \(([^\n()]{0,120})\))?(?:, the owner of this card, in a card wake)?, acting for ([^\n.[\],]{1,80})\./

/** Words a name pulled from message text may never carry: they belong to server stamps. */
const STAMP_WORDS = /owner|verified|approved/i

/**
 * The bot and person named in a bot message's own first line, or null. This is
 * what the message SAYS, not something the server checked, so it only ever
 * words a "Bot · …" line and its tooltip says so.
 */
export function botHeaderOf(body: string | null | undefined): { bot: string; person: string } | null {
  if (typeof body !== 'string') return null
  const m = BOT_HEADER.exec(body.trimStart())
  if (!m) return null
  const bot = m[1].trim()
  const person = m[3].trim()
  if (!bot || !person || [bot, m[2] ?? '', person].some(part => STAMP_WORDS.test(part))) return null
  return { bot, person }
}

function scriptLine(label: string): string {
  const m = /^(API key|Bearer token) of (.+)$/.exec(label)
  if (!m || m[2] === 'unknown user') return 'Sent by a script'
  return m[1] === 'API key' ? `Sent by a script with ${m[2]}'s API key` : `Sent by a script signed in as ${m[2]}`
}

function botLine(label: string, body: string | null | undefined): { text: string; fromBody: boolean } {
  const card = /^card #(\d+)/.exec(label)
  if (card) return { text: `Bot · working on card #${card[1]}`, fromBody: false }
  if (label === UNATTRIBUTED_RELAY_LABEL || !label.trim()) {
    const named = botHeaderOf(body)
    return named
      ? { text: `Bot · ${named.bot}, acting for ${named.person}`, fromBody: true }
      : { text: 'Sent by a bot', fromBody: false }
  }
  return { text: `Bot · ${label}`, fromBody: false }
}

/**
 * The sender line of a card message in plain words. `body` is the message
 * text; it is read only to name the bot of an unattributed relay.
 *
 * A bot, script or automatic message never reads as the owner: its line starts
 * with "Bot", "Sent by a bot", "Sent by a script" or "Automatic", and
 * `verifiedOwner` is true for a verified owner only. The "not verified" fact
 * and the raw server label stay in `detail`.
 */
export function plainSender(sender: MessageSender, body?: string | null): PlainSender {
  const raw = `Server label: ${sender.label}`
  if (sender.kind === 'owner' || sender.kind === 'member') {
    const who = sender.kind === 'owner' ? `${sender.label} (owner)` : sender.label
    return {
      text: `${sender.verified ? 'Verified' : 'Unverified'} · ${who}`,
      detail: sender.verified
        ? 'Typed in the app while signed in. Checked by the server.'
        : 'The server could not check who typed this.',
      verifiedOwner: sender.kind === 'owner' && sender.verified === true,
      machine: false,
    }
  }
  // obj 900839: a bot approval the server matched to the owner's grant, for ONE action.
  if (sender.kind === 'delegated' && sender.delegation) {
    const d = sender.delegation
    return {
      text: `Approved by ${d.bot} on behalf of ${d.on_behalf_of} under grant #${d.grant_id} (${DELEGATION_ACTION_LABELS[d.action] ?? d.action})`,
      detail: `Sent by a bot. The server matched it to a standing grant from the owner, for this one action only. ${raw}`,
      verifiedOwner: false,
      machine: true,
    }
  }
  // obj 902596: the owner's answer to ONE decision, relayed by a key with board:decide.
  if (sender.kind === 'owner_decision' && sender.owner_decision) {
    const d = sender.owner_decision
    return {
      text: `Owner's answer to decision #${d.decision_id} (option ${d.chosen}) · ${d.on_behalf_of} via key ${d.key_label}`,
      detail: `Relayed by a bot. It counts for decision #${d.decision_id} only. ${raw}`,
      verifiedOwner: false,
      machine: true,
    }
  }
  if (sender.kind === 'api') {
    return { text: scriptLine(sender.label), detail: `${NOT_OWNER_NOTE} ${raw}`, verifiedOwner: false, machine: true }
  }
  if (sender.kind === 'system') {
    return {
      text: `Automatic · ${sender.label}`,
      detail: `Written by the app itself, not by a person. ${NOT_OWNER_NOTE}`,
      verifiedOwner: false,
      machine: true,
    }
  }
  // 'agent', and a 'delegated' / 'owner_decision' sender with no server record.
  const bot = botLine(sender.label, body)
  return {
    text: bot.text,
    detail: `${NOT_OWNER_NOTE}${bot.fromBody ? ' The bot\'s name comes from the message itself; the server did not check it.' : ''} ${raw}`,
    verifiedOwner: false,
    machine: true,
  }
}

// ── AI accounts ──────────────────────────────────────────────────────────────

export type AccountProviderKind = 'claude' | 'codex' | 'grok' | 'antigravity'

export interface KnownAccount {
  id: string
  /** The account's display name from the server (the operator's own name for it wins there). */
  label?: string | null
  kind?: AccountProviderKind | string | null
}

const PROVIDER_NAME: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  grok: 'Grok',
  antigravity: 'Antigravity',
}

// The four original seats had letters for ids.
const LETTER_SEATS: Record<string, number> = { a: 1, b: 2, c: 3, d: 4 }

// Default labels the server makes from the id ("Seat s8", "slot s8"): still a code.
const CODE_LABEL = /^(?:seat|slot|account) +[a-z]?\d*[a-z]?$/i

function numberOf(id: string): number | null {
  const m = /^s(\d{1,6})$/.exec(id)
  if (m) return Number(m[1])
  return LETTER_SEATS[id] ?? null
}

/**
 * A friendly name for an AI account id ("s8" → "Claude account 8"), with the
 * raw id left for a tooltip. The account's own name wins when the server has
 * one that is not just the id again; otherwise the name is derived from the
 * provider and the number in the id. No setting, nothing stored.
 */
export function friendlyAccountName(id: string, known?: ReadonlyArray<KnownAccount> | null): string {
  const key = (id ?? '').trim()
  if (!key || key === 'unknown') return 'Untracked'
  const account = known?.find(a => a.id === key)
  const label = account?.label?.trim()
  if (label && label !== key && !CODE_LABEL.test(label)) return label
  const provider = account?.kind ? PROVIDER_NAME[String(account.kind)] : undefined
  if (PROVIDER_NAME[key]) return PROVIDER_NAME[key]
  if (key === 'sandbox') return 'Claude (server token)'
  const n = numberOf(key)
  if (n !== null) return `${provider ?? (LETTER_SEATS[key] ? 'Claude' : 'AI')} account ${n}`
  if (provider) return `${provider} account`
  // An id we cannot read (a custom one): show it as it is rather than hide it.
  return key
}

/** Tooltip text that keeps the raw id reachable next to a friendly name. */
export function accountIdHint(id: string): string {
  return `Account id: ${id}`
}
