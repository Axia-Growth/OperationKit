/**
 * Workspace trust table (obj 904922): ONE view of what each bot may do without
 * asking. Nothing here is stored. Every level is DERIVED, at read time, from
 * settings that already exist:
 *
 *   Full Auto            bot_full_auto                (services/full-auto.ts)
 *   Autonomy Ladder      shared/autonomy-ladder.ts    (its Full access switch and billing switch)
 *   Trust gates          decision_trust_gates         (services/decision-trust-gates.ts)
 *   Approval grants      delegation_grants            (services/delegated-approvals.ts)
 *   Saved answers        decision_rules               (services/decision-raise-policy.ts)
 *
 * Each setting gives a VOTE for a row, or abstains when it has nothing to say
 * about that row. The cell is the STRICTEST vote; with no vote it is Ask (what
 * an install with nothing switched on does today).
 *
 *   row                     setting and state                                   vote
 *   merge                   merge grant, no standing merge, Full Auto off       Ask
 *   merge                   merge grant + standing merge, or + Full Auto        Tell me after
 *   merge                   trust gate `merge_pr` open                          Silent
 *   deploy                  deploy grant                                        Tell me after
 *   spend                   Full access on, billing switch off (refused)        Never
 *   access_keys             Full access on (keys are a permanent exclusion)     Never
 *   routine category rows   Full Auto on                                        Tell me after
 *   routine category rows   enabled saved answer in that category               Tell me after
 *   routine category rows   trust gate open                                     Silent
 *   github_access, destructive   enabled saved answer in that category          Tell me after
 *   legal, outbound_send    no setting can move them                            (Ask)
 *
 * A trust gate that is ask / proposed / tightened abstains, so the moment an
 * open gate tightens its Silent vote is gone and the cell drops with nothing to
 * sync.
 */
import type { AutonomySwitchState } from './autonomy-ladder.js'

export const TRUST_LEVELS = ['never', 'ask', 'tell_after', 'silent'] as const
export type TrustLevel = (typeof TRUST_LEVELS)[number]

export const TRUST_LEVEL_LABELS: Record<TrustLevel, string> = {
  never: 'Never',
  ask: 'Ask',
  tell_after: 'Tell me after',
  silent: 'Silent',
}

export function isTrustLevel(raw: unknown): raw is TrustLevel {
  return typeof raw === 'string' && (TRUST_LEVELS as readonly string[]).includes(raw)
}

/** Lower number = stricter. */
export function trustRank(level: TrustLevel): number {
  return TRUST_LEVELS.indexOf(level)
}

export function strictest(levels: readonly TrustLevel[]): TrustLevel | null {
  let out: TrustLevel | null = null
  for (const l of levels) if (out === null || trustRank(l) < trustRank(out)) out = l
  return out
}

/** The four action rows, then legal and destructive, then the trust-gate decision categories not already covered. */
export const TRUST_ACTION_ROWS = ['merge', 'deploy', 'outbound_send', 'spend', 'legal', 'destructive'] as const
export type TrustActionRow = (typeof TRUST_ACTION_ROWS)[number]

/** The trust-gate decision category an action row reads (null = a decision kind with no category). */
export const TRUST_ROW_CATEGORY: Record<TrustActionRow, string | null> = {
  merge: 'merge_pr',
  deploy: 'deploy',
  outbound_send: 'outbound_message',
  spend: null,
  legal: null,
  destructive: 'data_cleanup',
}

/** Rows this table can never raise above Ask, whatever the caller asks for. The server enforces it. */
export const TRUST_ASK_CEILING_ROWS: readonly string[] = ['deploy', 'spend', 'legal', 'destructive']

const ROW_LABELS: Record<string, string> = {
  merge: 'Merge',
  deploy: 'Deploy',
  outbound_send: 'Email or outside sends',
  spend: 'Spend money',
  legal: 'Legal',
  destructive: 'Delete or destroy data',
  access_keys: 'Keys and secrets',
  github_access: 'GitHub access',
  close_card: 'Close a card',
  run_limits: 'Run limits',
  bot_setup: 'Bot setup',
  timing: 'Timing',
  other: 'Other asks',
}

export function trustRowLabel(row: string): string {
  return ROW_LABELS[row] ?? row.replace(/_/g, ' ')
}

/**
 * Every row of the table. `categories` is the list the trust gates use
 * (DECISION_CATEGORIES); the ones an action row already covers are not repeated.
 */
export function trustRows(categories: readonly string[]): string[] {
  const covered = new Set(Object.values(TRUST_ROW_CATEGORY).filter((c): c is string => !!c))
  return [...TRUST_ACTION_ROWS, ...categories.filter(c => !covered.has(c))]
}

export type TrustGateStateName = 'ask' | 'proposed' | 'open' | 'tightened'

/** The existing settings of ONE bot in ONE workspace, as read by the server. Nothing else decides a level. */
export interface TrustInputs {
  /** The Autonomy Ladder's switches (Full access and Full Auto among them). */
  switches: AutonomySwitchState
  /** Full access's billing switch. */
  billing: boolean
  /** Active "approve on my behalf" grants here. */
  grants: { merge: boolean; standing_merge: boolean; deploy: boolean }
  /** Trust gate state per decision category (the most open one when several owners have a gate). */
  gates: Record<string, TrustGateStateName | undefined>
  /** Decision categories with an enabled saved answer in this workspace. */
  saved_answers: readonly string[]
  /** Categories and rows the trust gates never open (their floor). */
  gate_floor: readonly string[]
}

export type TrustSource = 'full_auto' | 'autonomy_ladder' | 'trust_gate' | 'grant' | 'saved_answer'

export interface TrustVote {
  source: TrustSource
  level: TrustLevel
  why: string
}

export interface TrustCell {
  row: string
  level: TrustLevel
  votes: TrustVote[]
  /** Levels the table can move this cell to through an existing setting. Empty = read-only. */
  can_set: TrustLevel[]
  /** One line when the cell is read-only or capped. */
  reason: string | null
}

const ROUTINE_BLOCKED = new Set(['merge', 'deploy', 'outbound_send', 'spend', 'legal', 'destructive', 'access_keys', 'github_access'])

/** The votes of every setting for one row. Pure. */
export function trustVotes(row: string, s: TrustInputs): TrustVote[] {
  const votes: TrustVote[] = []
  const category = row in TRUST_ROW_CATEGORY ? TRUST_ROW_CATEGORY[row as TrustActionRow] : row
  const floor = s.gate_floor.includes(row) || (!!category && s.gate_floor.includes(category))
  const routine = !ROUTINE_BLOCKED.has(row)

  if (row === 'merge' && s.grants.merge) {
    if (s.grants.standing_merge) votes.push({ source: 'grant', level: 'tell_after', why: 'A merge grant with "Merge without asking me each time" is active.' })
    else if (s.switches.full_auto) votes.push({ source: 'full_auto', level: 'tell_after', why: 'Full Auto is on and a merge grant is active.' })
    else votes.push({ source: 'grant', level: 'ask', why: 'A merge grant is active, but it still waits to be asked each time.' })
  }
  if (row === 'deploy' && s.grants.deploy) votes.push({ source: 'grant', level: 'tell_after', why: 'A deploy grant is active.' })
  if (row === 'spend' && s.switches.full_access && !s.billing) {
    votes.push({ source: 'autonomy_ladder', level: 'never', why: 'Full access is on with its billing switch off: billing paths are refused.' })
  }
  if (row === 'access_keys' && s.switches.full_access) {
    votes.push({ source: 'autonomy_ladder', level: 'never', why: 'Full access never includes keys or secret values: those paths are refused.' })
  }
  if (routine && s.switches.full_auto) votes.push({ source: 'full_auto', level: 'tell_after', why: 'Full Auto is on: routine asks are not put to you.' })
  if (category && row !== 'merge' && row !== 'deploy' && row !== 'outbound_send' && s.saved_answers.includes(category)) {
    votes.push({ source: 'saved_answer', level: 'tell_after', why: 'A saved answer covers this kind of ask.' })
  }
  if (category && !floor && s.gates[category] === 'open') {
    votes.push({ source: 'trust_gate', level: 'silent', why: 'A trust gate is open for this kind of ask.' })
  }
  return votes
}

/** One cell: the strictest vote, or Ask when no setting says anything. Pure. */
export function deriveTrustCell(row: string, s: TrustInputs): TrustCell {
  const votes = trustVotes(row, s)
  const level = strictest(votes.map(v => v.level)) ?? 'ask'
  const { can_set, reason } = trustCellOptions(row, level, s, votes)
  return { row, level, votes, can_set, reason }
}

const SAVED_ANSWER_REASON = 'A saved answer covers this for every bot here. Change it under Needs you, Saved answers.'

/** Rows whose Ask can be raised to Tell me after through Full Auto. */
export function isRoutineTrustRow(row: string): boolean {
  return !ROUTINE_BLOCKED.has(row)
}

/**
 * What the table may change a cell to, and the one-line reason when it may not. Pure.
 * Lowering closes the open trust gate first; Ask also ends what gave Tell me after
 * (the merge or deploy grants, or Full Auto). A saved answer is per workspace, not
 * per bot, so a cell it holds at Tell me after cannot go lower from here.
 */
export function trustCellOptions(row: string, level: TrustLevel, s: TrustInputs, votes: TrustVote[] = trustVotes(row, s)): { can_set: TrustLevel[]; reason: string | null } {
  if (row === 'legal' || row === 'outbound_send') return { can_set: [], reason: 'These always go to a person. No setting changes that.' }
  if (row === 'spend') {
    return { can_set: [], reason: level === 'never' ? 'Billing is switched off under Full access.' : 'Spending always goes to a person. It cannot be raised from this table.' }
  }
  if (row === 'access_keys') return { can_set: [], reason: level === 'never' ? 'Full access never includes keys or secrets.' : 'Keys and access always go to a person.' }
  const saved = votes.some(v => v.source === 'saved_answer')
  const base = strictest(votes.filter(v => v.source !== 'trust_gate').map(v => v.level)) ?? 'ask'
  const can: TrustLevel[] = []
  if (level === 'silent') {
    can.push(base === 'tell_after' ? 'tell_after' : 'ask')
    if (base === 'tell_after' && !saved) can.push('ask')
  } else if (level === 'tell_after' && !saved) can.push('ask')
  if (row === 'github_access') return { can_set: can, reason: saved ? SAVED_ANSWER_REASON : 'GitHub access asks always go to a person.' }
  if (TRUST_ASK_CEILING_ROWS.includes(row)) {
    return { can_set: can, reason: saved && level === 'tell_after' ? SAVED_ANSWER_REASON : 'This can never be raised above Ask from this table.' }
  }
  if (level === 'ask') can.push('tell_after')
  const gate = s.gates[row === 'merge' ? 'merge_pr' : row]
  if (gate === 'proposed' && level !== 'silent') can.push('silent')
  let reason: string | null = null
  if (saved && level === 'tell_after') reason = SAVED_ANSWER_REASON
  else if (level !== 'silent' && gate !== 'proposed') reason = 'Silent opens only when its owner accepts a trust proposal.'
  return { can_set: can, reason }
}

/** The server's hard rule for a requested change. Returns the refusal, or null. Pure. */
export function trustChangeRefusal(row: string, from: TrustLevel, to: TrustLevel): string | null {
  if (TRUST_ASK_CEILING_ROWS.includes(row) && trustRank(to) > trustRank('ask') && trustRank(to) > trustRank(from)) {
    return `${trustRowLabel(row)} can never be raised above Ask from the trust table.`
  }
  return null
}

export interface TrustTableBot {
  slug: string
  name: string
  cells: Record<string, TrustCell>
}

/** `GET /api/admin/trust-table/:workspace`. */
export interface TrustTableView {
  workspace: string
  rows: { key: string; label: string }[]
  bots: TrustTableBot[]
  /** True when this request may raise a level: an admin signed in in the browser. */
  can_manage: boolean
}
