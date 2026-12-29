/**
 * Decision inbox Phase 3/3 (obj 904839): approval streaks per (workspace, agent,
 * category, owner). Deterministic, no model. The ONE place the numbers are
 * computed: the trust-gate state machine (decision-trust-gates.ts) and the daily
 * digest table (decision-digest.ts) both read `computeTrustStreaks`, so the 6am
 * review reads the same numbers the gates use instead of re-deriving them.
 *
 * Counted: decisions with state = 'decided', answered in the last 30 days, raised
 * by an agent (agent_slug), with a recommended option, whose kind and category are
 * not a hard floor. Category = `decisionCategory(question + context)`, kind =
 * `askableKind` (the gate's own rules). The owner is `decided_by` mapped to a
 * PERSON by exact username: an answer relayed through an agent key
 * ("<name> via key <label>"), by the system, or by an unknown / agent user counts
 * for nobody. A streak qualifies at >= 8 answers with >= 90% choosing the
 * recommended option (integer maths: 9 of 10 qualifies, 89 of 100 does not).
 *
 * A gate that was tightened or declined counts only answers AFTER that moment
 * (the streak is reset; re-opening needs a fresh qualifying streak).
 *
 * This module imports nothing from decision-digest.ts: the category function is
 * passed in, so the digest can call it without an import cycle.
 */
import type Database from 'better-sqlite3'
import { askableKind, type RealDecisionKind } from '@operationkit/shared'
import { readSettingTrimmed } from '../lib/settings.js'
import { sqlTime } from '../lib/sqlite-util.js'
import { initDecisionTrustGatesSchema } from '../db/schema/decision-trust-gates.js'

export const TRUST_GATES_SETTING = 'decision_trust_gates_enabled'
export const TRUST_GATES_ENV = 'CC_DECISION_TRUST_GATES'

export const TRUST_WINDOW_DAYS = 30
export const TRUST_MIN_ANSWERS = 8
/** As a fraction: 9 of 10. Compared with integers (rec * 10 >= n * 9). */
export const TRUST_MIN_RATE = 0.9

/**
 * The hard floor: never proposed, never opened, never settled by a gate.
 * Kinds: deploy, money, legal, destructive, sign_in. Categories: deploy, external
 * sends (outbound_message), and the two access categories (a gate never widens
 * access).
 */
export const TRUST_FLOOR_KINDS: readonly RealDecisionKind[] = ['deploy', 'money', 'legal', 'destructive', 'sign_in']
export const TRUST_FLOOR_CATEGORIES: readonly string[] = ['deploy', 'outbound_message', 'access_keys', 'github_access']

/** Default OFF: only '1' / 'on' / 'true' turns it on. Env `CC_DECISION_TRUST_GATES` wins. */
export function trustGatesEnabled(db: Database.Database): boolean {
  const on = (v: string | null | undefined) => ['1', 'on', 'true'].includes((v ?? '').trim().toLowerCase())
  const env = process.env[TRUST_GATES_ENV]
  if (env != null && env.trim() !== '') return on(env)
  try {
    return on(readSettingTrimmed(db, TRUST_GATES_SETTING))
  } catch {
    return false
  }
}

export function isTrustFloor(kind: RealDecisionKind | null, category: string): boolean {
  return (!!kind && TRUST_FLOOR_KINDS.includes(kind)) || TRUST_FLOOR_CATEGORIES.includes(category)
}

/** The streak threshold. Pure. */
export function streakQualifies(count: number, recommended: number): boolean {
  return count >= TRUST_MIN_ANSWERS && recommended * 10 >= count * 9
}

export type CategoryFn = (text: string) => string

/** The text a decision's category is read from (the same for streaks and raises). */
export function trustCategoryText(b: { question?: string | null; context?: string | null }): string {
  return `${b.question ?? ''}\n${b.context ?? ''}`
}

export interface TrustStreak {
  workspace: string
  agent_slug: string
  category: string
  owner_user_id: number
  owner_username: string
  count: number
  recommended: number
  rate: number
  qualifies: boolean
  /** The ISO-ish SQL time counting started from (window start, or the reset). */
  counted_from: string
  last_answer_at: string | null
}

interface Row {
  id: number
  workspace: string
  agent_slug: string
  question: string
  context: string
  options: string
  recommended: string | null
  recommended_why: string | null
  chosen: string | null
  decided_by: string | null
  decided_at: string | null
}

interface Person { id: number; username: string }

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col)
  } catch {
    return false
  }
}

/** Username → person. Agent identities (users.kind != 'person') are never owners. */
export function personByUsername(db: Database.Database): Map<string, Person> {
  const personOnly = hasColumn(db, 'users', 'kind') ? " WHERE COALESCE(kind, 'person') = 'person'" : ''
  const out = new Map<string, Person>()
  for (const u of db.prepare(`SELECT id, username FROM users${personOnly}`).all() as Person[]) out.set(u.username, u)
  return out
}

/** decided_by → the person it names, or null (key relays, system, unknown users). */
export function ownerOfDecidedBy(decidedBy: string | null | undefined, people: Map<string, Person>): Person | null {
  const v = (decidedBy ?? '').trim()
  if (!v || / via key /i.test(v)) return null
  return people.get(v) ?? null
}

function parseOptions(raw: string): unknown[] {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/** Per-key reset moments (tightened / declined) from the gates table. */
function resetsByKey(db: Database.Database): Map<string, string> {
  const out = new Map<string, string>()
  try {
    initDecisionTrustGatesSchema(db)
    const rows = db.prepare('SELECT workspace, agent_slug, category, owner_user_id, tightened_at, declined_at FROM decision_trust_gates').all() as Array<{
      workspace: string; agent_slug: string; category: string; owner_user_id: number; tightened_at: string | null; declined_at: string | null
    }>
    for (const r of rows) {
      const t = [r.tightened_at, r.declined_at].filter((x): x is string => !!x).sort().pop()
      if (t) out.set(keyOf(r.workspace, r.agent_slug, r.category, r.owner_user_id), t)
    }
  } catch {
    /* no gates yet */
  }
  return out
}

export function keyOf(workspace: string, agent: string, category: string, owner: number): string {
  return `${workspace}\u0000${agent}\u0000${category}\u0000${owner}`
}

/**
 * Every streak in the window. Pure reads. `categoryOf` = decision-digest's
 * `decisionCategory` (passed in to avoid an import cycle).
 */
export function computeTrustStreaks(
  db: Database.Database,
  opts: { categoryOf: CategoryFn; nowMs?: number; workspace?: string },
): TrustStreak[] {
  const now = opts.nowMs ?? Date.now()
  const windowStart = sqlTime(now - TRUST_WINDOW_DAYS * 24 * 60 * 60_000)
  const args: unknown[] = [windowStart]
  let wsClause = ''
  if (opts.workspace) {
    wsClause = ' AND workspace = ?'
    args.push(opts.workspace)
  }
  const rows = db.prepare(
    `SELECT id, workspace, agent_slug, question, context, options, recommended, recommended_why, chosen, decided_by, decided_at
       FROM decisions
      WHERE state = 'decided' AND incomplete = 0 AND agent_slug IS NOT NULL AND TRIM(agent_slug) != ''
        AND recommended IS NOT NULL AND TRIM(recommended) != '' AND chosen IS NOT NULL
        AND decided_at IS NOT NULL AND decided_at >= ?${wsClause}
      ORDER BY id LIMIT 20000`,
  ).all(...args) as Row[]
  const people = personByUsername(db)
  const resets = resetsByKey(db)
  const acc = new Map<string, TrustStreak>()
  for (const r of rows) {
    const owner = ownerOfDecidedBy(r.decided_by, people)
    if (!owner) continue
    const category = opts.categoryOf(trustCategoryText(r))
    let kind: RealDecisionKind | null = null
    try {
      kind = askableKind({ question: r.question, context: r.context, options: parseOptions(r.options) as never, recommended_why: r.recommended_why ?? '' })
    } catch {
      kind = null
    }
    if (isTrustFloor(kind, category)) continue
    const agent = r.agent_slug.trim().toLowerCase()
    const key = keyOf(r.workspace, agent, category, owner.id)
    const reset = resets.get(key)
    const from = reset && reset > windowStart ? reset : windowStart
    if (reset && (r.decided_at as string) <= reset) continue
    let s = acc.get(key)
    if (!s) {
      s = { workspace: r.workspace, agent_slug: agent, category, owner_user_id: owner.id, owner_username: owner.username, count: 0, recommended: 0, rate: 0, qualifies: false, counted_from: from, last_answer_at: null }
      acc.set(key, s)
    }
    s.count++
    if (r.chosen === r.recommended) s.recommended++
    if (!s.last_answer_at || (r.decided_at as string) > s.last_answer_at) s.last_answer_at = r.decided_at
  }
  const out = [...acc.values()]
  for (const s of out) {
    s.rate = s.count ? s.recommended / s.count : 0
    s.qualifies = streakQualifies(s.count, s.recommended)
  }
  return out.sort((a, b) => a.workspace.localeCompare(b.workspace) || a.owner_username.localeCompare(b.owner_username) || a.agent_slug.localeCompare(b.agent_slug) || a.category.localeCompare(b.category))
}

/** A markdown table cell: `\\` and `|` escaped (backslash first, so an input `\\|` cannot end the cell). */
export function cell(v: unknown): string {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '—'
}

/**
 * The digest section: one table per owner / agent / category, with the gate state.
 * Only rendered while the switch is on (switch off = the digest is unchanged).
 */
export function trustStreakDigestLines(db: Database.Database, opts: { categoryOf: CategoryFn; nowMs?: number; maxRows?: number }): string[] {
  if (!trustGatesEnabled(db)) return []
  let streaks: TrustStreak[]
  try {
    streaks = computeTrustStreaks(db, opts)
  } catch {
    return ['## Trust streaks (last 30 days)', '', '_Could not be read this run._', '']
  }
  const states = new Map<string, string>()
  try {
    for (const g of db.prepare('SELECT workspace, agent_slug, category, owner_user_id, state FROM decision_trust_gates').all() as Array<{ workspace: string; agent_slug: string; category: string; owner_user_id: number; state: string }>) {
      states.set(keyOf(g.workspace, g.agent_slug, g.category, g.owner_user_id), g.state)
    }
  } catch { /* no gates */ }
  const max = opts.maxRows ?? 60
  const shown = [...streaks].sort((a, b) => b.count - a.count).slice(0, max)
  const lines = [
    '## Trust streaks (last 30 days, per owner / agent / category)',
    '',
    `Computed by the server (decision-trust-streaks.ts), the same numbers the trust gates use. A streak qualifies at ${TRUST_MIN_ANSWERS}+ answers with ${Math.round(TRUST_MIN_RATE * 100)}%+ choosing the recommended option. ` +
    `Only the owner's own answers count; floor categories and kinds (${TRUST_FLOOR_CATEGORIES.join(', ')}; ${TRUST_FLOOR_KINDS.join(', ')}) are never counted.`,
    '',
  ]
  if (!shown.length) return [...lines, '_No answered agent decisions in the window._', '']
  lines.push('| Workspace | Owner | Agent | Category | Answers | Took recommended | Rate | Qualifies | Gate |', '|---|---|---|---|---|---|---|---|---|')
  for (const s of shown) {
    lines.push(`| ${cell(s.workspace)} | ${cell(s.owner_username)} | ${cell(s.agent_slug)} | ${cell(s.category)} | ${s.count} | ${s.recommended} | ${Math.round(s.rate * 100)}% | ${s.qualifies ? 'yes' : 'no'} | ${states.get(keyOf(s.workspace, s.agent_slug, s.category, s.owner_user_id)) ?? 'ask'} |`)
  }
  if (streaks.length > shown.length) lines.push('', `_${streaks.length - shown.length} smaller streak(s) not shown._`)
  lines.push('')
  return lines
}
