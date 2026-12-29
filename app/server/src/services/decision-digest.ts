/**
 * Daily decision digest (obj 903259).
 *
 * Operation Kit Dev's 6:00am "Daily decision review" routine looks at what the
 * owner had to decide, correct or push back on, to spot kinds of decisions that
 * could come off his plate. A card worker cannot read decision history (the
 * event-log tools are off and a worker only sees its own card), so this job
 * reads the MAIN database inside the server and writes ONE markdown file the
 * review reads:
 *
 *   <operationkit KB>/autonomy/data/decision-digest-latest.md
 *   <operationkit KB>/autonomy/data/decision-digest-YYYY-MM-DD.md   (kept 60 days)
 *
 * Rules:
 * - Read-only on the database. The ONLY write is the one-time switch-on of the
 *   review routine (`maybeEnableDecisionReview`), through `resumeRoutine` (the
 *   same call the Workflows page's Resume / Turn on uses), guarded by a
 *   `schema_migrations` marker so a person who switches it off later stays off.
 * - No new access for card workers: nothing here widens `memory_worker_scope`
 *   or touches `memory_tools_enabled`.
 * - Every text taken from the database goes through `redactText` (known secret
 *   values + every secret pattern family) before it reaches the file.
 * - Host only (index.ts host-daemon block), never on a scratch server.
 *
 * Settings (read at point of use, no restart):
 *   decision_digest_enabled             '0' / 'off' stops the daily file. Default on.
 *   decision_digest_auto_enable_review  '0' / 'off' skips the one-time routine switch-on.
 *   decision_digest_owner_usernames     comma list of the owner's own logins. Default:
 *                                       only the `admin` login (Operator's own account), never
 *                                       every admin: another admin (e.g. Casey) answering a
 *                                       decision or pushing back is that person, not the owner.
 *
 * Size (obj 904210): the review reads this file about 20,000 characters a call, so it
 * stays under DIGEST_MAX_CHARS. A decision that was withdrawn WITHOUT being asked (a saved
 * answer covered it, not a person's call, replaced by a newer ask) is never a full row:
 * those are grouped, one row per workspace + category + question + reason. The 1000 full
 * rows go to answered and open decisions first. If the file would still be too long, the
 * oldest full rows are shown in the grouped form and one line near the top says so. The
 * Counts tables always count every decision, grouped or not.
 */
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import { hasMigration } from '../db/table-rebuild.js'
import { readSettingTrimmed } from '../lib/settings.js'
import { sqlTime, tableExists } from '../lib/sqlite-util.js'
import { logActivity } from './activity-log.js'
import { workspaceKbRoot } from './doc-ingest/kb-paths.js'
import { noteKbChanged } from './kb-semantic/service.js'
import { resumeRoutine } from './routine-auto-pause.js'
import { redactText } from './secret-redaction.js'
import { chownToVaultUser } from './vault-fs.js'
import { trustStreakDigestLines } from './decision-trust-streaks.js'

export const DIGEST_WORKSPACE = 'operationkit'
export const DIGEST_SUBDIR = path.join('autonomy', 'data')
export const DIGEST_LATEST = 'decision-digest-latest.md'
export const DIGEST_KEEP_DAYS = 60
/** Minutes after midnight, America/New_York: 5:55am, before the 6:00am review. */
export const DIGEST_DUE_MINUTE = 5 * 60 + 55
export const REVIEW_ROUTINE_NAME = 'agent:operation-kit-dev:Daily decision review'
export const REVIEW_ENABLE_MARKER = 'decision_digest_review_enabled_v1'
/** A latest file older than this does not count as "fresh" for the switch-on. */
export const FRESH_MS = 26 * 60 * 60_000
const EXCERPT_MAX = 200
const MAX_DECISION_ROWS = 1000
/** Withdrawn decisions read per window (counted and grouped; a flood never costs full rows). */
const MAX_WITHDRAWN_ROWS = 20_000
/** The written file stays under this many characters (obj 904210). */
export const DIGEST_MAX_CHARS = 60_000
/** Room kept for the one "size guard" line added after fitting. */
const GUARD_NOTE_ROOM = 600
const MAX_EXCERPTS = 80
const TZ = 'America/New_York'
const DATED_RE = /^decision-digest-(\d{4}-\d{2}-\d{2})\.md$/

export const DECISION_CATEGORIES = [
  'merge_pr', 'deploy', 'access_keys', 'github_access', 'close_card', 'outbound_message',
  'data_cleanup', 'run_limits', 'bot_setup', 'timing', 'other',
] as const
export type DecisionCategory = (typeof DECISION_CATEGORIES)[number]

/** Ordered: the first rule that matches wins. Derived at read time; nothing is stored. */
const CATEGORY_RULES: Array<[DecisionCategory, RegExp]> = [
  ['github_access', /\b(github|gh)\b.{0,40}\b(access|login|token|sign[- ]?in|push|connect)|\b(cannot|can't|no) push\b/i],
  ['deploy', /\bdeploy|\bgo live\b|\brelease\b|\brestart the server\b/i],
  ['merge_pr', /\bmerge|\bpull request\b|\bPR\s*#?\d+|\bupdate[- ]branch\b/i],
  ['access_keys', /\b(secret|api key|token|credential|password|access|permission|sign[- ]?in|login|oauth|scope)\b/i],
  ['close_card', /\bclose (this|the) card\b|\bmark (it |the card )?done\b|\bclose card\b|\bcancel (the |this )?card\b/i],
  ['outbound_message', /\b(send|email|e-mail|sms|text message|message (the|a) (client|customer|lead)|outreach|reply to)\b/i],
  ['data_cleanup', /\b(delete|remove|purge|clean ?up|dedupe|duplicate|archive|wipe)\b/i],
  ['run_limits', /\b(budget|spend|cost|\$\d|limit|cap|ceiling|seat|usage|time limit|minutes)\b/i],
  ['bot_setup', /\b(bot|agent|skill|routine|workflow|high agency|full access|full auto|prompt)\b/i],
  ['timing', /\b(today|tomorrow|tonight|now or later|wait|later|schedule|when should|this week|next week)\b/i],
]

export function decisionCategory(text: string): DecisionCategory {
  for (const [cat, re] of CATEGORY_RULES) if (re.test(text)) return cat
  return 'other'
}

// ── small helpers ────────────────────────────────────────────────────────────

function settingOff(db: Database.Database, key: string): boolean {
  const v = readSettingTrimmed(db, key)
  return v != null && ['0', 'false', 'off', 'no'].includes(v.toLowerCase())
}

/** Secret-safe, one line, capped. */
export function clean(text: unknown, max = EXCERPT_MAX): string {
  if (text == null) return ''
  const red = redactText(String(text)).text
  const one = red.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** A markdown table cell: `\\` and `|` escaped (backslash first, so an input `\\|` cannot end the cell). */
export function cell(text: unknown, max = EXCERPT_MAX): string {
  return clean(text, max).replace(/\\/g, '\\\\').replace(/\|/g, '\\|') || '—'
}

function parseSqlTime(s: string | null | undefined): number | null {
  if (!s) return null
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

function etParts(d: Date): { date: string; minute: number; stamp: string } {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value])) as Record<string, string>
  const date = `${p.year}-${p.month}-${p.day}`
  const h = Number(p.hour) % 24
  return { date, minute: h * 60 + Number(p.minute), stamp: `${date} ${p.hour}:${p.minute} ET` }
}

/** ET calendar date of `d` (YYYY-MM-DD). */
export function etDate(d: Date): string {
  return etParts(d).date
}

function fmtWait(ms: number | null): string {
  if (ms == null || ms < 0) return '—'
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = m / 60
  return h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`
}

function columns(db: Database.Database, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name))
  } catch {
    return new Set()
  }
}

/** Run one read; a missing table or column makes that section empty, never a crash. */
function safeAll<T>(db: Database.Database, sql: string, ...args: unknown[]): T[] {
  try {
    return db.prepare(sql).all(...args) as T[]
  } catch {
    return []
  }
}

// ── who answered ─────────────────────────────────────────────────────────────

export interface OwnerSet {
  usernames: Set<string>
  ids: Set<number>
}

/** The default owner login when `decision_digest_owner_usernames` is unset (obj 904200). */
export const DEFAULT_OWNER_USERNAME = 'admin'

/**
 * The owner's own logins: `decision_digest_owner_usernames` (comma list), else only the
 * `admin` login. Never every admin: another admin's answers and messages are theirs.
 */
export function ownerSet(db: Database.Database): OwnerSet {
  const configured = (readSettingTrimmed(db, 'decision_digest_owner_usernames') ?? '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  const listed = configured.length ? configured : [DEFAULT_OWNER_USERNAME]
  const hasKind = columns(db, 'users').has('kind')
  const users = safeAll<{ id: number; username: string; role: string; kind?: string | null }>(
    db, `SELECT id, username, role${hasKind ? ', kind' : ''} FROM users`,
  )
  const pick = users.filter(u => listed.includes(u.username.toLowerCase()) && (u.kind ?? 'person') !== 'agent')
  return { usernames: new Set(pick.map(u => u.username.toLowerCase())), ids: new Set(pick.map(u => u.id)) }
}

export type AnsweredBy = 'owner_login' | 'key_relay' | 'other_person' | 'system' | 'none'

export function answeredBy(decidedBy: string | null, owners: OwnerSet): AnsweredBy {
  const by = (decidedBy ?? '').trim()
  if (!by) return 'none'
  if (/\svia key\s/i.test(by)) return 'key_relay'
  if (owners.usernames.has(by.toLowerCase())) return 'owner_login'
  if (/^(system|auto|server|bot:|chat:|standing:)/i.test(by)) return 'system'
  return 'other_person'
}

const ANSWERED_LABEL: Record<AnsweredBy, string> = {
  owner_login: 'owner (own login)',
  key_relay: 'relayed key',
  other_person: 'other person',
  system: 'system',
  none: '—',
}

/** "owner (own login): admin", "other person (casey)", "relayed key: admin via key …". */
function answeredLabel(x: { answered_by: AnsweredBy; decided_by: string | null }): string {
  if (!x.decided_by) return ANSWERED_LABEL[x.answered_by]
  if (x.answered_by === 'other_person') return `${ANSWERED_LABEL.other_person} (${x.decided_by})`
  return `${ANSWERED_LABEL[x.answered_by]}: ${x.decided_by}`
}

// ── data ─────────────────────────────────────────────────────────────────────

interface DecisionRow {
  id: number
  workspace: string
  agent_slug: string | null
  source: string
  state: string
  question: string
  options: string
  recommended: string | null
  chosen: string | null
  decided_by: string | null
  decided_at: string | null
  decision_note: string | null
  outcome: string | null
  outcome_text: string | null
  withdrawn_reason: string | null
  created_at: string
  objective_id: number | null
  loop_id: number | null
  flags: string | null
}

export interface DigestDecision {
  id: number
  workspace: string
  raiser: string
  source: string
  state: string
  category: DecisionCategory
  question: string
  option_keys: string[]
  recommended: string | null
  chosen: string | null
  answered_by: AnsweredBy
  decided_by: string | null
  decided_at: string | null
  wait_ms: number | null
  note: string
  questions: string[]
  outcome: string
  took_recommendation: boolean | null
  own_answer: boolean
  card: number | null
  loop: number | null
  created_at: string
  /** Withdrawn without ever being asked: never a full row, always grouped. */
  auto_withdrawn: boolean
  /** May be printed as a full row (answered and open first, inside the row cap). */
  full_row: boolean
}

/**
 * Withdrawn without being asked: the raise gate settled it (`auto_default` flag, reason
 * "Not asked: …") or a newer ask on the same card replaced it. A person's follow-up
 * question on it means they saw it, so it is not one of these.
 */
export function isAutoWithdrawn(r: { state: string; flags?: string | null; withdrawn_reason?: string | null }, humanQuestions = 0): boolean {
  if (r.state !== 'withdrawn' || humanQuestions > 0) return false
  if (/"auto_default"/.test(r.flags ?? '')) return true
  return /^\s*(not asked:|superseded by decision)/i.test(r.withdrawn_reason ?? '')
}

function loadDecisions(db: Database.Database, since: string, owners: OwnerSet): DigestDecision[] {
  if (!tableExists(db, 'decisions')) return []
  const cols = columns(db, 'decisions')
  const loopCol = cols.has('loop_id') ? 'loop_id' : 'NULL AS loop_id'
  const flagsCol = cols.has('flags') ? 'flags' : 'NULL AS flags'
  const select = `SELECT id, workspace, agent_slug, source, state, question, options, recommended, chosen, decided_by, decided_at,
            decision_note, outcome, outcome_text, withdrawn_reason, created_at, objective_id, ${loopCol}, ${flagsCol}
       FROM decisions
      WHERE (created_at >= ? OR decided_at >= ?)`
  // Answered and open decisions first: a flood of withdrawn rows can never push them out.
  const live = safeAll<DecisionRow>(db, `${select} AND state != 'withdrawn' ORDER BY id DESC LIMIT ?`, since, since, MAX_DECISION_ROWS)
  const withdrawn = safeAll<DecisionRow>(db, `${select} AND state = 'withdrawn' ORDER BY id DESC LIMIT ?`, since, since, MAX_WITHDRAWN_ROWS)
  const rows = [...live, ...withdrawn].sort((x, y) => y.id - x.id)
  const msgs = tableExists(db, 'decision_messages')
    ? safeAll<{ decision_id: number; body: string }>(
      db,
      `SELECT decision_id, body FROM decision_messages
        WHERE role = 'human' AND decision_id IN (SELECT id FROM decisions WHERE created_at >= ? OR decided_at >= ?)
        ORDER BY id`,
      since, since,
    )
    : []
  const byDecision = new Map<number, string[]>()
  for (const m of msgs) {
    const list = byDecision.get(m.decision_id) ?? []
    list.push(clean(m.body))
    byDecision.set(m.decision_id, list)
  }
  // Identical text (a repeated ask) is redacted once.
  const memo = new Map<string, string>()
  const cleanOnce = (text: unknown, max = EXCERPT_MAX): string => {
    if (text == null) return ''
    const k = `${max}\u0000${String(text)}`
    let v = memo.get(k)
    if (v === undefined) memo.set(k, (v = clean(text, max)))
    return v
  }
  const catMemo = new Map<string, DecisionCategory>()
  let fullLeft = MAX_DECISION_ROWS - live.length
  return rows.map(r => {
    const auto = isAutoWithdrawn(r, byDecision.get(r.id)?.length ?? 0)
    // Withdrawn rows a person may have seen take what is left of the row cap, newest first.
    const fullRow = r.state !== 'withdrawn' ? true : !auto && fullLeft-- > 0
    let opts: Array<{ key?: string; label?: string }> = []
    try { opts = JSON.parse(r.options || '[]') } catch { opts = [] }
    const optionKeys = opts.map(o => String(o.key ?? '')).filter(Boolean)
    const created = parseSqlTime(r.created_at)
    const decided = parseSqlTime(r.decided_at)
    const own = r.chosen === 'own'
    const took = r.state === 'decided' && r.chosen && r.recommended && !own ? r.chosen === r.recommended : null
    // The question decides; option labels only when the question alone says nothing.
    const catKey = `${r.question}\u0000${r.options}`
    let category = catMemo.get(catKey)
    if (!category) {
      const qCat = decisionCategory(r.question)
      category = qCat !== 'other' ? qCat : decisionCategory(opts.map(o => o.label ?? '').join(' '))
      catMemo.set(catKey, category)
    }
    const outcome = r.state === 'withdrawn'
      ? `withdrawn${r.withdrawn_reason ? `: ${r.withdrawn_reason}` : ''}`
      : [r.outcome, r.outcome_text].filter(Boolean).join(': ') || r.state
    return {
      id: r.id,
      workspace: r.workspace || '(none)',
      raiser: r.agent_slug || '(person / worker)',
      source: r.source,
      state: r.state,
      category,
      question: cleanOnce(r.question, 140),
      option_keys: optionKeys,
      recommended: r.recommended,
      chosen: r.chosen,
      answered_by: r.state === 'decided' ? answeredBy(r.decided_by, owners) : 'none',
      decided_by: r.decided_by ? cleanOnce(r.decided_by, 80) : null,
      decided_at: r.decided_at,
      wait_ms: created != null && decided != null ? decided - created : null,
      note: cleanOnce(r.decision_note),
      questions: byDecision.get(r.id) ?? [],
      outcome: cleanOnce(outcome, 120),
      took_recommendation: took,
      own_answer: r.state === 'decided' && own,
      card: r.objective_id,
      loop: r.loop_id,
      created_at: r.created_at,
      auto_withdrawn: auto,
      full_row: fullRow,
    }
  })
}

interface CountRow { key: string; answered: number; took: number; other: number; own: number; notes: number; open: number; withdrawn: number }

export function countBy(list: DigestDecision[], key: (d: DigestDecision) => string): CountRow[] {
  const m = new Map<string, CountRow>()
  for (const d of list) {
    const k = key(d)
    const c = m.get(k) ?? { key: k, answered: 0, took: 0, other: 0, own: 0, notes: 0, open: 0, withdrawn: 0 }
    if (d.state === 'decided') {
      c.answered++
      if (d.own_answer) c.own++
      else if (d.took_recommendation === true) c.took++
      else if (d.took_recommendation === false) c.other++
      if (d.note) c.notes++
    } else if (d.state === 'open') c.open++
    else if (d.state === 'withdrawn') c.withdrawn++
    m.set(k, c)
  }
  return [...m.values()].sort((a, b) => b.answered - a.answered || a.key.localeCompare(b.key))
}

interface CardEventRow { objective_id: number; workspace: string | null; title: string | null; kind: string; from_value: string | null; to_value: string | null; detail: string | null; created_at: string }

function loadCardSignals(db: Database.Database, since: string) {
  const failures = tableExists(db, 'session_end_reasons')
    ? safeAll<{ objective_id: number; workspace: string | null; title: string | null; reason: string; sentence: string; created_at: string }>(
      db,
      `SELECT r.objective_id, o.workspace, o.title, r.reason, r.sentence, r.created_at
         FROM session_end_reasons r LEFT JOIN objectives o ON o.id = r.objective_id
        WHERE r.created_at >= ? AND r.reason IN ('usage_limit', 'no_output', 'budget', 'crash', 'startup_failure', 'time_limit')
        ORDER BY r.created_at DESC LIMIT 300`,
      since,
    )
    : []
  const verdicts = tableExists(db, 'objective_reviews')
    ? safeAll<{ objective_id: number; workspace: string | null; title: string | null; verdict: string; created_at: string }>(
      db,
      `SELECT r.objective_id, o.workspace, o.title, r.verdict, r.created_at
         FROM objective_reviews r LEFT JOIN objectives o ON o.id = r.objective_id
        WHERE r.created_at >= ? AND r.verdict IN ('pass', 'fail', 'blocked')
        ORDER BY r.created_at DESC LIMIT 500`,
      since,
    )
    : []
  const events = tableExists(db, 'objective_events')
    ? safeAll<CardEventRow>(
      db,
      `SELECT e.objective_id, COALESCE(e.workspace, o.workspace) AS workspace, o.title, e.kind, e.from_value, e.to_value, e.detail, e.created_at
         FROM objective_events e LEFT JOIN objectives o ON o.id = e.objective_id
        WHERE e.created_at >= ?
          AND ((e.kind = 'status' AND e.from_value IN ('review', 'done', 'ai_review') AND e.to_value = 'working')
               OR e.kind = 'stalled')
        ORDER BY e.id DESC LIMIT 300`,
      since,
    )
    : []
  return {
    failures,
    verdicts,
    movedBack: events.filter(e => e.kind === 'status'),
    stalled: events.filter(e => e.kind === 'stalled'),
  }
}

/** Words that mark a person pushing back, reporting a bug, or saying it was already done. */
export const PUSHBACK_RE =
  /\b(already (done|did|have|exists|merged|fixed|said|told)|i (already|just) (did|said|told)|not what i|that'?s (not|wrong)|wrong|incorrect|bug|broken|doesn'?t work|does not work|didn'?t work|not working|still (not|broken|failing|says|shows)|again\?|why (did|are|is|do|would) (you|it)|stop|don'?t do|do not do|you said|told you|never asked|i said|undo|revert)\b/i

interface Excerpt { at: string; where: string; who: string; text: string }

function loadCorrections(db: Database.Database, since: string, owners: OwnerSet): Excerpt[] {
  const out: Excerpt[] = []
  const ids = [...owners.ids]
  if (ids.length && tableExists(db, 'agent_chat_messages')) {
    // obj 904207 (review R2): only what the person typed is an owner correction. A row
    // an outside agent sent over MCP (or any other non-person sender) is left out.
    const cols = columns(db, 'agent_chat_messages')
    const personOnly = (cols.has('sender_kind') ? ` AND (sender_kind IS NULL OR sender_kind = 'person')` : '')
      + (cols.has('meta') ? ` AND (meta IS NULL OR json_valid(meta) = 0 OR json_extract(meta, '$.outside_agent') IS NULL)` : '')
    const rows = safeAll<{ agent_slug: string; content: string; created_at: string; user_id: number }>(
      db,
      `SELECT agent_slug, content, created_at, user_id FROM agent_chat_messages
        WHERE role = 'user' AND created_at >= ? AND user_id IN (${ids.map(() => '?').join(',')})${personOnly}
        ORDER BY id DESC LIMIT 3000`,
      since, ...ids,
    )
    for (const r of rows) {
      if (!PUSHBACK_RE.test(r.content)) continue
      out.push({ at: r.created_at, where: `bot chat: ${r.agent_slug}`, who: 'owner', text: clean(r.content) })
    }
  }
  if (tableExists(db, 'followup_queue')) {
    const rows = safeAll<{ objective_id: number; message: string; sender_json: string | null; created_at: string }>(
      db,
      `SELECT objective_id, message, sender_json, created_at FROM followup_queue
        WHERE created_at >= ? ORDER BY id DESC LIMIT 2000`,
      // followup_queue stores ISO time ('…T…Z'); compare on the same shape.
      since.replace(' ', 'T'),
    )
    for (const r of rows) {
      let sender: { kind?: string; username?: string | null } = {}
      try { sender = r.sender_json ? JSON.parse(r.sender_json) : {} } catch { sender = {} }
      // A message counts as the owner's only when its username is one of the owner's logins;
      // another admin's stamped message (kind 'owner', username 'casey') is theirs, not the owner's.
      const isOwner = sender.kind === 'owner' && !!sender.username && owners.usernames.has(String(sender.username).toLowerCase())
      if (!isOwner || !PUSHBACK_RE.test(r.message)) continue
      out.push({ at: r.created_at, where: `card #${r.objective_id}`, who: 'owner', text: clean(r.message) })
    }
  }
  return out.sort((a, b) => (parseSqlTime(b.at) ?? 0) - (parseSqlTime(a.at) ?? 0)).slice(0, MAX_EXCERPTS)
}

// ── render ───────────────────────────────────────────────────────────────────

export interface DigestWindow {
  label: string
  since: string
  decisions: DigestDecision[]
  cards: ReturnType<typeof loadCardSignals>
  corrections: Excerpt[]
}

export function collectWindow(db: Database.Database, label: string, since: Date, owners: OwnerSet): DigestWindow {
  const s = sqlTime(since)
  return {
    label,
    since: s,
    decisions: loadDecisions(db, s, owners),
    cards: loadCardSignals(db, s),
    corrections: loadCorrections(db, s, owners),
  }
}

function renderCounts(title: string, rows: CountRow[]): string[] {
  const lines = [`#### ${title}`, '']
  if (!rows.length) return [...lines, '_None._', '']
  lines.push('| | answered | took recommendation | picked another option | own answer | with a note | still open | withdrawn |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const r of rows) lines.push(`| ${cell(r.key, 60)} | ${r.answered} | ${r.took} | ${r.other} | ${r.own} | ${r.notes} | ${r.open} | ${r.withdrawn} |`)
  return [...lines, '']
}

function cardRef(id: number | null, title: string | null | undefined): string {
  return id == null ? '—' : `#${id}${title ? ` ${cell(title, 70)}` : ''}`
}

/** How much detail one window prints. The size guard lowers these; the default is everything. */
export interface RenderLimits {
  /** Full rows for withdrawn decisions a person may have seen (newest first). */
  withdrawnFull: number
  /** Full rows for answered decisions (newest first). Open decisions are always full rows. */
  decidedFull: number
  /** Entries per list under the window (failures, verdicts, moved back, stalled). */
  list: number
  /** Owner correction excerpts per list. */
  excerpts: number
  /** Grouped rows printed (largest groups first). */
  groups: number
}

export const FULL_DETAIL: RenderLimits = { withdrawnFull: Infinity, decidedFull: Infinity, list: 60, excerpts: MAX_EXCERPTS, groups: 25 }

/** Which decisions get a full row and which go into grouped rows, newest first. */
export function splitRows(d: DigestDecision[], lim: RenderLimits = FULL_DETAIL): { full: DigestDecision[]; grouped: DigestDecision[]; shortened: number } {
  const full: DigestDecision[] = []
  const grouped: DigestDecision[] = []
  let nW = 0
  let nD = 0
  let shortened = 0
  for (const x of d) {
    if (x.state === 'withdrawn') {
      if (x.auto_withdrawn || !x.full_row) grouped.push(x)
      else if (nW++ < lim.withdrawnFull) full.push(x)
      else { grouped.push(x); shortened++ }
    } else if (x.state === 'decided') {
      if (nD++ < lim.decidedFull) full.push(x)
      else { grouped.push(x); shortened++ }
    } else full.push(x)
  }
  return { full, grouped, shortened }
}

export interface DecisionGroup {
  count: number
  workspace: string
  category: DecisionCategory
  source: string
  question: string
  what: string
  firstId: number
  lastId: number
  firstAt: string
  lastAt: string
}

function chosenText(x: DigestDecision): string {
  const chosen = x.state !== 'decided' ? `(${x.state})` : x.own_answer ? 'own answer' : (x.chosen ?? '—')
  return `${chosen}${x.took_recommendation === false ? ' ≠rec' : ''}`
}

/** One row per workspace + category + question + what happened (the reason, or the answer). */
export function groupDecisions(list: DigestDecision[]): DecisionGroup[] {
  const m = new Map<string, DecisionGroup>()
  for (const x of list) {
    const what = x.state === 'decided' ? `answered ${chosenText(x)} · ${ANSWERED_LABEL[x.answered_by]}` : x.outcome
    // Card, decision and PR numbers differ per ask; they do not make a different reason.
    const key = [x.workspace, x.category, x.source, x.question, what.replace(/\b(card|decision|PR) #\d+/gi, '$1 #')].join('\u0000')
    const g = m.get(key)
    if (!g) {
      m.set(key, { count: 1, workspace: x.workspace, category: x.category, source: x.source, question: x.question, what, firstId: x.id, lastId: x.id, firstAt: x.created_at, lastAt: x.created_at })
      continue
    }
    g.count++
    if (x.id < g.firstId) { g.firstId = x.id; g.firstAt = x.created_at }
    if (x.id > g.lastId) { g.lastId = x.id; g.lastAt = x.created_at }
  }
  return [...m.values()].sort((a, b) => b.count - a.count || b.lastId - a.lastId)
}

export function renderWindow(w: DigestWindow, lim: RenderLimits = FULL_DETAIL): string[] {
  const L: string[] = [`## ${w.label} (since ${w.since} UTC)`, '']
  const d = w.decisions
  const answered = d.filter(x => x.state === 'decided')
  const owner = answered.filter(x => x.answered_by === 'owner_login').length
  const withdrawnAll = d.filter(x => x.state === 'withdrawn')
  L.push(
    `**${d.length}** decision(s) raised or answered; **${answered.length}** answered ` +
    `(${owner} by the owner's own login, ${answered.filter(x => x.answered_by === 'key_relay').length} through a relayed key, ` +
    `${answered.filter(x => x.answered_by === 'other_person').length} by another person, ${answered.filter(x => x.answered_by === 'system').length} by the system); ` +
    `${d.filter(x => x.state === 'open').length} still open, ${withdrawnAll.length} withdrawn.`,
    '',
  )
  if (d.length - withdrawnAll.length >= MAX_DECISION_ROWS) L.push(`_Only the newest ${MAX_DECISION_ROWS} answered or open decisions are listed._`, '')
  if (withdrawnAll.length >= MAX_WITHDRAWN_ROWS) L.push(`_Only the newest ${MAX_WITHDRAWN_ROWS} withdrawn decisions are counted._`, '')

  L.push('### Counts', '')
  L.push(...renderCounts('By category', countBy(d, x => x.category)))
  L.push(...renderCounts('By raising bot or agent', countBy(d, x => `${x.raiser} (${x.workspace})`)))
  L.push(...renderCounts('By workspace', countBy(d, x => x.workspace)))
  L.push(...renderCounts('Answered by the owner\'s own login only, by category', countBy(answered.filter(x => x.answered_by === 'owner_login'), x => x.category)))

  L.push('### Every decision', '')
  const { full, grouped } = splitRows(d, lim)
  if (!d.length) L.push('_None in this window._', '')
  else if (!full.length) L.push('_No answered or open decisions in this window; see the grouped rows below._', '')
  else {
    L.push('| id | workspace | raised by | source | category | question | options | rec | chosen | answered by | decided at (UTC) | wait | note | owner follow-up questions | outcome |')
    L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (const x of full) {
      const who = x.state === 'decided' ? answeredLabel(x) : '—'
      L.push(
        `| ${x.id} | ${cell(x.workspace, 40)} | ${cell(x.raiser, 50)} | ${x.source} | ${x.category} | ${cell(x.question, 140)} | ` +
        `${cell(x.option_keys.join(', '), 30)} | ${cell(x.recommended, 10)} | ${cell(chosenText(x), 26)} | ${cell(who, 90)} | ` +
        `${cell(x.decided_at, 25)} | ${fmtWait(x.wait_ms)} | ${cell(x.note)} | ${cell(x.questions.join(' / '), 300)} | ${cell(x.outcome, 120)} |`,
      )
    }
    L.push('')
  }
  if (grouped.length) {
    const groups = groupDecisions(grouped)
    L.push('#### Grouped rows', '')
    L.push(
      `${grouped.length} decision(s) in ${groups.length} group(s), one row per workspace, category, question and reason. ` +
      'Grouped: decisions withdrawn without being asked (a saved answer covered it, not a call only a person can make, replaced by a newer ask), ' +
      'and older rows shortened to keep this file small. They are all in the Counts tables above.',
      '',
    )
    L.push('| count | workspace | category | source | question | what happened | ids | first raised (UTC) | last raised (UTC) |')
    L.push('|---|---|---|---|---|---|---|---|---|')
    for (const g of groups.slice(0, lim.groups)) {
      const ids = g.firstId === g.lastId ? String(g.firstId) : `${g.firstId}-${g.lastId}`
      L.push(`| ${g.count} x | ${cell(g.workspace, 40)} | ${g.category} | ${g.source} | ${cell(g.question, 110)} | ${cell(g.what, 110)} | ${ids} | ${cell(g.firstAt, 25)} | ${cell(g.lastAt, 25)} |`)
    }
    const rest = groups.slice(lim.groups)
    if (rest.length) L.push('', `_${rest.length} smaller group(s) covering ${rest.reduce((n, g) => n + g.count, 0)} decision(s) are not printed._`)
    L.push('')
  }

  const c = w.cards
  L.push('### Sessions that stopped with a failure', '')
  if (!c.failures.length) L.push('_None._', '')
  else {
    const byReason = new Map<string, number>()
    for (const f of c.failures) byReason.set(f.reason, (byReason.get(f.reason) ?? 0) + 1)
    L.push(`By reason: ${[...byReason].map(([k, v]) => `${k} ${v}`).join(', ')}.`, '')
    for (const f of c.failures.slice(0, lim.list)) L.push(`- ${f.created_at} · ${cell(f.workspace, 40)} · ${cardRef(f.objective_id, f.title)} · ${f.reason}: ${cell(f.sentence, 160)}`)
    L.push('')
  }

  L.push('### AI review verdicts', '')
  if (!c.verdicts.length) L.push('_None._', '')
  else {
    const n = (v: string) => c.verdicts.filter(x => x.verdict === v).length
    L.push(`pass ${n('pass')}, fail ${n('fail')}, blocked ${n('blocked')}.`, '')
    for (const v of c.verdicts.filter(x => x.verdict !== 'pass').slice(0, lim.list)) {
      L.push(`- ${v.created_at} · ${cell(v.workspace, 40)} · ${cardRef(v.objective_id, v.title)} · ${v.verdict}`)
    }
    L.push('')
  }

  L.push('### Cards moved back to working (from review, AI review or done)', '')
  if (!c.movedBack.length) L.push('_None._', '')
  else for (const e of c.movedBack.slice(0, lim.list)) L.push(`- ${e.created_at} · ${cell(e.workspace, 40)} · ${cardRef(e.objective_id, e.title)} · ${e.from_value} → ${e.to_value}`)
  if (c.movedBack.length) L.push('')

  L.push('### Stalled cards', '')
  if (!c.stalled.length) L.push('_None._', '')
  else for (const e of c.stalled.slice(0, lim.list)) L.push(`- ${e.created_at} · ${cell(e.workspace, 40)} · ${cardRef(e.objective_id, e.title)}${e.detail ? ` · ${cell(e.detail, 160)}` : ''}`)
  if (c.stalled.length) L.push('')

  L.push('### Owner correction signals', '')
  const notes = answered.filter(x => x.note)
  const asked = d.filter(x => x.questions.length)
  if (!notes.length && !asked.length && !w.corrections.length) L.push('_None._', '')
  if (notes.length) {
    L.push('Decision notes from the answerer:', '')
    for (const x of notes.slice(0, lim.excerpts)) L.push(`- decision ${x.id} (${x.workspace}, ${answeredLabel(x)}): ${cell(x.note)}`)
    L.push('')
  }
  if (asked.length) {
    L.push('Follow-up questions the owner asked before choosing:', '')
    for (const x of asked.slice(0, lim.excerpts)) for (const q of x.questions) L.push(`- decision ${x.id} (${x.workspace}): ${cell(q)}`)
    L.push('')
  }
  if (w.corrections.length) {
    L.push('Owner messages that pushed back, said something was already done, or reported a bug (bot chats and queued card messages):', '')
    for (const e of w.corrections.slice(0, lim.excerpts)) L.push(`- ${e.at} · ${cell(e.where, 60)}: ${cell(e.text)}`)
    L.push('')
  }
  return L
}

/** Largest n in [0, max] for which `fits(n)` holds (fits is monotone: fewer rows = shorter). */
function largestThatFits(max: number, fits: (n: number) => boolean): number {
  if (fits(max)) return max
  let lo = 0
  let hi = Math.max(0, max - 1)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid - 1
  }
  return lo
}

export function buildDecisionDigest(db: Database.Database, now: Date = new Date(), maxChars: number = DIGEST_MAX_CHARS): string {
  const owners = ownerSet(db)
  const day = collectWindow(db, 'Last 24 hours', new Date(now.getTime() - 24 * 60 * 60_000), owners)
  const month = collectWindow(db, 'Rolling 30 days', new Date(now.getTime() - 30 * 24 * 60 * 60_000), owners)
  const workspaces = [...new Set(month.decisions.map(x => x.workspace))].sort()
  const et = etParts(now)
  // obj 904839: the per-owner / agent / category streak table (only while trust gates are on).
  const trust = trustStreakDigestLines(db, { categoryOf: decisionCategory, nowMs: now.getTime() })
  const render = (dayLim: RenderLimits, monthLim: RenderLimits, guardNote: string | null): string => {
    const lines = [
      '---',
      `title: "Decision digest ${et.date}"`,
      'type: decision-digest',
      `workspace: ${DIGEST_WORKSPACE}`,
      `generated_at: "${now.toISOString()}"`,
      `generated_at_et: "${et.stamp}"`,
      'source: server job decision-digest (obj 903259), read-only on the main database',
      '---',
      '',
      `# Decision digest — generated ${et.stamp}`,
      '',
      `Written by the server every day at about 5:55am ET for Operation Kit Dev's 6:00am decision-pattern review. ` +
      `Read-only summary; secret-looking text is redacted. Workspaces with decisions in the last 30 days: ${workspaces.length ? workspaces.join(', ') : 'none'}. ` +
      `"owner (own login)" = answered by the owner signed in himself (owner login: ${[...owners.usernames].sort().join(', ') || 'none found'}); ` +
      `"relayed key" = answered through an agent key on his behalf; "other person (name)" = anyone else, including another admin.`,
      '',
      `Categories are derived from each decision's question and option labels by fixed rules (${DECISION_CATEGORIES.join(', ')}); nothing is stored.`,
      '',
      ...(guardNote ? [guardNote, ''] : []),
      ...trust,
      ...renderWindow(day, dayLim),
      ...renderWindow(month, monthLim),
    ]
    return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`
  }

  // Size guard (obj 904210). Shorten in this order until the file fits; open decisions
  // are never shortened: in the 30-day window the withdrawn rows a person may
  // have seen, then shorter lists, then the oldest answered rows of the 30-day window,
  // then the shortest lists, and last the same rows of the last 24 hours.
  const dayLim: RenderLimits = { ...FULL_DETAIL }
  const monthLim: RenderLimits = { ...FULL_DETAIL }
  const first = render(dayLim, monthLim, null)
  if (first.length <= maxChars) return first
  const budget = maxChars - GUARD_NOTE_ROOM
  const fits = () => render(dayLim, monthLim, null).length <= budget
  const count = (w: DigestWindow, state: string) => w.decisions.filter(x => x.state === state && x.full_row && !x.auto_withdrawn).length
  let listsCut = false
  const fitCount = (w: DigestWindow, lim: RenderLimits, field: 'withdrawnFull' | 'decidedFull', state: string) => {
    lim[field] = largestThatFits(count(w, state), k => { lim[field] = k; return fits() })
  }
  const steps: Array<() => void> = [
    () => fitCount(month, monthLim, 'withdrawnFull', 'withdrawn'),
    () => { for (const l of [dayLim, monthLim]) Object.assign(l, { list: 20, excerpts: 30, groups: 15 }); listsCut = true },
    () => fitCount(month, monthLim, 'decidedFull', 'decided'),
    () => { for (const l of [dayLim, monthLim]) Object.assign(l, { list: 5, excerpts: 10, groups: 8 }) },
    () => fitCount(day, dayLim, 'withdrawnFull', 'withdrawn'),
    () => fitCount(day, dayLim, 'decidedFull', 'decided'),
  ]
  for (const step of steps) {
    step()
    if (fits()) break
  }
  const shortened = splitRows(day.decisions, dayLim).shortened + splitRows(month.decisions, monthLim).shortened
  const stillOver = !fits()
  const note =
    `_Size guard: this file is kept under ${maxChars.toLocaleString('en-US')} characters. To fit, ${shortened} of the oldest full decision row(s) ` +
    `are shown in the grouped form${listsCut ? ` and the lists under each window stop at ${monthLim.list} entries` : ''}. ` +
    `Open decisions are always listed in full and the Counts tables still count everything.` +
    `${stillOver ? ' The open decisions alone are longer than the limit, so this file is over it.' : ''}_`
  return render(dayLim, monthLim, note)
}

// ── write ────────────────────────────────────────────────────────────────────

export function digestDir(kbDir?: string): string {
  return path.join(kbDir ?? workspaceKbRoot(DIGEST_WORKSPACE), DIGEST_SUBDIR)
}

function writeAtomic(absPath: string, content: string): void {
  const tmp = path.join(path.dirname(absPath), `.${path.basename(absPath)}.tmp.${process.pid}.${Date.now()}`)
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, absPath)
  noteKbChanged(absPath)
  chownToVaultUser(absPath)
}

export interface DigestWriteResult {
  latest: string
  dated: string
  pruned: string[]
  bytes: number
}

export function writeDecisionDigest(opts: { db?: Database.Database; now?: Date; kbDir?: string } = {}): DigestWriteResult {
  const db = opts.db ?? getDb()
  const now = opts.now ?? new Date()
  const dir = digestDir(opts.kbDir)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
    chownToVaultUser(dir)
  }
  const content = buildDecisionDigest(db, now)
  const latest = path.join(dir, DIGEST_LATEST)
  const dated = path.join(dir, `decision-digest-${etDate(now)}.md`)
  writeAtomic(dated, content)
  writeAtomic(latest, content)
  return { latest, dated, pruned: pruneDigests(dir, now), bytes: Buffer.byteLength(content) }
}

/** Remove dated copies older than DIGEST_KEEP_DAYS. Only names this job writes. */
export function pruneDigests(dir: string, now: Date = new Date()): string[] {
  const cutoff = now.getTime() - DIGEST_KEEP_DAYS * 24 * 60 * 60_000
  const removed: string[] = []
  let names: string[] = []
  try { names = fs.readdirSync(dir) } catch { return removed }
  for (const name of names) {
    const m = DATED_RE.exec(name)
    if (!m) continue
    const t = Date.parse(`${m[1]}T12:00:00Z`)
    if (!Number.isFinite(t) || t >= cutoff) continue
    const abs = path.join(dir, name)
    fs.unlinkSync(abs)
    noteKbChanged(abs)
    removed.push(name)
  }
  return removed
}

/** Is today's (ET) digest due and not yet written? */
export function digestDue(now: Date, dir: string): boolean {
  const et = etParts(now)
  if (et.minute < DIGEST_DUE_MINUTE) return false
  return !fs.existsSync(path.join(dir, `decision-digest-${et.date}.md`))
}

export function latestIsFresh(dir: string, now: Date = new Date()): boolean {
  try {
    const st = fs.statSync(path.join(dir, DIGEST_LATEST))
    return now.getTime() - st.mtimeMs < FRESH_MS
  } catch {
    return false
  }
}

// ── one-time switch-on of the review routine ─────────────────────────────────

export type EnableOutcome =
  | 'enabled'
  | 'already_on'
  | 'marker_set'
  | 'missing_routine'
  | 'no_fresh_digest'
  | 'disabled_by_setting'

/**
 * Switch the review routine on ONCE, through `resumeRoutine` (the Workflows
 * page's Resume / Turn on path; it writes the `routine_resumed` activity line).
 * - Marker already set → never again (a person who turned it off stays off).
 * - Routine missing → nothing, no marker (tries again on a later run).
 * - Routine already on → marker only.
 * The cron and the prompt are never touched.
 */
export function maybeEnableDecisionReview(opts: { db?: Database.Database; dir?: string; now?: Date } = {}): EnableOutcome {
  const db = opts.db ?? getDb()
  if (settingOff(db, 'decision_digest_auto_enable_review')) return 'disabled_by_setting'
  if (hasMigration(db, REVIEW_ENABLE_MARKER)) return 'marker_set'
  if (!latestIsFresh(opts.dir ?? digestDir(), opts.now ?? new Date())) return 'no_fresh_digest'
  const r = db.prepare('SELECT id, enabled FROM routines WHERE name = ?').get(REVIEW_ROUTINE_NAME) as
    | { id: number; enabled: number }
    | undefined
  if (!r) return 'missing_routine'
  const mark = () => db.prepare('INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)').run(REVIEW_ENABLE_MARKER)
  if (Number(r.enabled) === 1) {
    mark()
    return 'already_on'
  }
  if (!resumeRoutine(r.id, 'decision-digest job (obj 903259)')) return 'missing_routine'
  mark()
  try {
    logActivity({
      project: 'operationkit',
      workspace: DIGEST_WORKSPACE,
      event_type: 'decision',
      title: `Daily decision review switched on by the decision-digest job`,
      detail: `The digest file exists, so routine '${REVIEW_ROUTINE_NAME}' (#${r.id}) was turned on once. It will not be turned on again by this job.`,
      metadata: { kind: 'decision_digest_review_enabled', routine_id: r.id, actor: 'decision-digest' },
    })
  } catch { /* the activity feed is best-effort */ }
  return 'enabled'
}

// ── scheduler ────────────────────────────────────────────────────────────────

/** One tick: write today's digest when due, then try the one-time switch-on. Never throws. */
export function decisionDigestTick(opts: { db?: Database.Database; now?: Date; kbDir?: string } = {}): {
  wrote: DigestWriteResult | null
  enable: EnableOutcome | null
  error?: string
} {
  const db = opts.db ?? getDb()
  const now = opts.now ?? new Date()
  try {
    if (settingOff(db, 'decision_digest_enabled')) return { wrote: null, enable: null }
    const dir = digestDir(opts.kbDir)
    let wrote: DigestWriteResult | null = null
    if (digestDue(now, dir)) {
      wrote = writeDecisionDigest({ db, now, kbDir: opts.kbDir })
      console.log(`[decision-digest] wrote ${wrote.latest} (${wrote.bytes} bytes)${wrote.pruned.length ? `, pruned ${wrote.pruned.length}` : ''}`)
    }
    const enable = maybeEnableDecisionReview({ db, dir, now })
    if (enable === 'enabled') console.log(`[decision-digest] switched on routine '${REVIEW_ROUTINE_NAME}' (one time)`)
    return { wrote, enable }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[decision-digest] tick failed:', msg)
    return { wrote: null, enable: null, error: msg }
  }
}

let timer: ReturnType<typeof setInterval> | null = null

export function startDecisionDigest(): void {
  if (timer) return
  decisionDigestTick()
  timer = setInterval(() => decisionDigestTick(), 60_000)
  timer.unref?.()
  console.log('[decision-digest] scheduled — daily from 05:55 America/New_York')
}
