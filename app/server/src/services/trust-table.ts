/**
 * Workspace trust table (obj 904922): reads the EXISTING settings of every bot
 * that may work in a workspace and derives one level per bot and action
 * (`shared/trust-table.ts`, pure). Nothing is stored here and there is no table
 * of its own: a change calls the owning setting's own service function, so that
 * setting's checks and audit rows apply unchanged.
 *
 *   cell change                               service function
 *   routine row  Ask <-> Tell me after        setBotFullAuto            (full-auto.ts, full_auto_audit)
 *   merge        Ask  -> Tell me after        createGrant, standing     (delegated-approvals.ts, delegation audit)
 *   merge/deploy Tell me after -> Ask         revokeGrant               (delegated-approvals.ts, delegation audit)
 *   any row      -> Silent                    acceptTrustGate           (decision-trust-gates.ts, owner only)
 *   any row      Silent -> lower              closeTrustGate / tightenTrustGate
 *
 * The caller (routes/admin-trust-table.ts) has already checked: an admin signed
 * in in the browser.
 */
import type Database from 'better-sqlite3'
import {
  deriveTrustCell,
  isRoutineTrustRow,
  isTrustLevel,
  trustChangeRefusal,
  trustRank,
  trustRowLabel,
  trustRows,
  TRUST_ROW_CATEGORY,
  type TrustActionRow,
  type TrustCell,
  type TrustGateStateName,
  type TrustInputs,
  type TrustLevel,
  type TrustTableBot,
  type TrustTableView,
} from '@operationkit/shared'
import { getFullAccess } from './agent-chat/bot-full-access.js'
import { botMayUseWorkspace } from './agent-chat/bot-workspaces.js'
import { autonomySwitchState } from './autonomy-ladder.js'
import { installedChatBots } from './bots/card-owner.js'
import { chatBotIdentity } from './bots/register-chat-bot.js'
import { DECISION_CATEGORIES, decisionCategory } from './decision-digest.js'
import { decisionRulesEnabled, listDecisionRules } from './decision-raise-policy.js'
import { acceptTrustGate, closeTrustGate, tightenTrustGate } from './decision-trust-gates.js'
import { TRUST_FLOOR_CATEGORIES, trustCategoryText, trustGatesEnabled } from './decision-trust-streaks.js'
import { createGrant, DelegationError, revokeGrant, sqliteUtc } from './delegated-approvals.js'
import { setBotFullAuto } from './full-auto.js'

export class TrustTableError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

const slugOf = (v: unknown): string => String(v ?? '').trim().toLowerCase()

/** The trust gates' floor, plus the decision kinds they never open (the rows of the same name). */
const GATE_FLOOR: readonly string[] = [...TRUST_FLOOR_CATEGORIES, 'spend', 'legal', 'destructive']

export interface TrustBotRef { slug: string; name: string; file_name?: string }

/** The chat bots that may work in this workspace right now: the table's columns. */
export function trustTableBots(workspace: string): TrustBotRef[] {
  return installedChatBots()
    .filter(b => {
      try { return botMayUseWorkspace(b.slug, workspace) } catch { return false }
    })
    .map(b => ({ ...b, slug: slugOf(b.slug), name: b.name || b.slug }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

interface GrantRow { id: number; bot_name: string; allow_merge: number; allow_deploy: number; standing_merge: number | null }
interface GateRow { id: number; category: string; owner_user_id: number; state: TrustGateStateName }

/** Unrevoked, unexpired grants of this bot here, from an admin who is still an admin (what the merge paths honour). */
function activeGrants(db: Database.Database, bot: TrustBotRef, workspace: string, now: Date): GrantRow[] {
  let botName = ''
  try { botName = chatBotIdentity({ slug: bot.slug, name: bot.name, file_name: bot.file_name ?? '' }, db)?.bot.id ?? '' } catch { botName = '' }
  try {
    return db
      .prepare(
        `SELECT g.id, g.bot_name, g.allow_merge, g.allow_deploy, g.standing_merge
           FROM delegation_grants g JOIN users u ON u.id = g.granting_user_id
          WHERE g.workspace = ? AND g.revoked_at IS NULL AND g.expires_at > ? AND u.role = 'admin'
            AND (lower(coalesce(g.agent_slug, '')) = ? OR g.bot_name = ?)
          ORDER BY g.id`,
      )
      .all(workspace, sqliteUtc(now), bot.slug, botName || '\u0000') as GrantRow[]
  } catch {
    return []
  }
}

function gateRows(db: Database.Database, slug: string, workspace: string): GateRow[] {
  try {
    return db
      .prepare('SELECT id, category, owner_user_id, state FROM decision_trust_gates WHERE workspace = ? AND lower(agent_slug) = ? ORDER BY id')
      .all(workspace, slug) as GateRow[]
  } catch {
    return []
  }
}

const GATE_OPENNESS: Record<TrustGateStateName, number> = { ask: 0, tightened: 0, proposed: 1, open: 2 }

/** Decision categories with an enabled saved answer in this workspace (none while saved answers are switched off). */
function savedAnswerCategories(db: Database.Database, workspace: string): string[] {
  try {
    if (!decisionRulesEnabled(db)) return []
    return [...new Set(listDecisionRules(db, workspace, { enabledOnly: true }).map(r => decisionCategory(trustCategoryText({ question: r.question }))))]
  } catch {
    return []
  }
}

/** The existing settings of one bot in one workspace. Read only; every read fails closed to "off". */
export function trustInputsFor(db: Database.Database, bot: TrustBotRef, workspace: string, now = new Date(), saved?: string[]): TrustInputs {
  const switches = autonomySwitchState({ slug: bot.slug, name: bot.name, file_name: bot.file_name ?? '' }, workspace, now)
  let billing = false
  try { billing = getFullAccess(bot.slug, workspace, now).allow.billing === true } catch { billing = false }
  const grants = activeGrants(db, bot, workspace, now)
  const gates: Record<string, TrustGateStateName> = {}
  let gatesOn = false
  try { gatesOn = trustGatesEnabled(db) } catch { gatesOn = false }
  if (gatesOn) {
    for (const g of gateRows(db, bot.slug, workspace)) {
      const cur = gates[g.category]
      if (!cur || GATE_OPENNESS[g.state] > GATE_OPENNESS[cur]) gates[g.category] = g.state
    }
  }
  return {
    switches,
    billing,
    grants: {
      merge: grants.some(g => Number(g.allow_merge) === 1),
      standing_merge: grants.some(g => Number(g.allow_merge) === 1 && Number(g.standing_merge ?? 0) === 1),
      deploy: grants.some(g => Number(g.allow_deploy) === 1),
    },
    gates,
    saved_answers: saved ?? savedAnswerCategories(db, workspace),
    gate_floor: GATE_FLOOR,
  }
}

export function trustTableRowKeys(): string[] {
  return trustRows(DECISION_CATEGORIES)
}

/** The whole table for one workspace, derived now. */
export function trustTableView(db: Database.Database, workspace: string, canManage: boolean, now = new Date()): TrustTableView {
  const rows = trustTableRowKeys()
  const saved = savedAnswerCategories(db, workspace)
  const bots: TrustTableBot[] = trustTableBots(workspace).map(b => {
    const inputs = trustInputsFor(db, b, workspace, now, saved)
    const cells: Record<string, TrustCell> = {}
    for (const row of rows) cells[row] = deriveTrustCell(row, inputs)
    return { slug: b.slug, name: b.name, cells }
  })
  return { workspace, rows: rows.map(key => ({ key, label: trustRowLabel(key) })), bots, can_manage: canManage }
}

function gateCategory(row: string): string {
  return row in TRUST_ROW_CATEGORY ? (TRUST_ROW_CATEGORY[row as TrustActionRow] ?? row) : row
}

export interface TrustChangeInput {
  workspace: string
  slug: string
  row: string
  level: unknown
  /** Needed only when the change creates a merge grant: every grant must end. */
  expiresAt?: unknown
  actor: { id: number; username: string }
  now?: Date
}

export interface TrustChangeResult {
  from: TrustLevel
  to: TrustLevel
  /** What was called, in order, for the response and the activity line. */
  applied: string[]
  cell: TrustCell
}

/**
 * Change one cell. Every write is the owning setting's own service function.
 * Refuses: an unknown row / bot / level, a level the cell cannot be set to, and
 * ANY raise of deploy, spend, legal or destructive above Ask.
 */
export function changeTrustCell(db: Database.Database, input: TrustChangeInput): TrustChangeResult {
  const now = input.now ?? new Date()
  const { workspace, row, actor } = input
  if (!trustTableRowKeys().includes(row)) throw new TrustTableError(404, 'unknown_row', `No trust table row "${row}".`)
  const bot = trustTableBots(workspace).find(b => b.slug === slugOf(input.slug))
  if (!bot) throw new TrustTableError(404, 'unknown_bot', `No bot "${input.slug}" may work in ${workspace}.`)
  if (!isTrustLevel(input.level)) throw new TrustTableError(400, 'level_invalid', 'level must be never, ask, tell_after or silent.')
  const to = input.level
  const before = deriveTrustCell(row, trustInputsFor(db, bot, workspace, now))
  const from = before.level
  const ceiling = trustChangeRefusal(row, from, to)
  if (ceiling) throw new TrustTableError(403, 'above_ask_refused', ceiling)
  if (to === from) return { from, to, applied: [], cell: before }
  if (!before.can_set.includes(to)) {
    throw new TrustTableError(409, 'not_available', before.reason ?? `${trustRowLabel(row)} cannot be set to that level from this table.`)
  }

  const applied: string[] = []
  const category = gateCategory(row)
  const gates = gateRows(db, bot.slug, workspace).filter(g => g.category === category)
  const raising = trustRank(to) > trustRank(from)

  if (!raising) {
    if (from === 'silent') {
      for (const g of gates.filter(x => x.state === 'open')) {
        if (g.owner_user_id === actor.id) {
          const r = closeTrustGate(db, g.id, actor)
          if (!r.ok) throw new TrustTableError(r.status, r.code, r.error)
          applied.push(`closeTrustGate #${g.id}`)
        } else {
          tightenTrustGate(db, g.id, `lowered in the trust table by ${actor.username}`, actor.username)
          applied.push(`tightenTrustGate #${g.id}`)
        }
      }
    }
    if (to === 'ask') {
      if (row === 'merge' || row === 'deploy') {
        for (const g of activeGrants(db, bot, workspace, now)) {
          if (Number(row === 'merge' ? g.allow_merge : g.allow_deploy) !== 1) continue
          if (revokeGrant(db, g.id, g.bot_name, actor.username, now).changed) applied.push(`revokeGrant #${g.id}`)
        }
      } else if (isRoutineTrustRow(row) && before.votes.some(v => v.source === 'full_auto')) {
        setBotFullAuto(db, { workspace, slug: bot.slug, enabled: false, actor: actor.username, userId: actor.id, now })
        applied.push('setBotFullAuto off')
      }
    }
  } else if (to === 'silent') {
    const own = gates.find(g => g.state === 'proposed' && g.owner_user_id === actor.id)
    if (!own) throw new TrustTableError(409, 'not_gate_owner', 'Only the person the trust proposal was made to can accept it (Needs you, Stop asking me?).')
    const r = acceptTrustGate(db, own.id, actor, now.getTime())
    if (!r.ok) throw new TrustTableError(r.status, r.code, r.error)
    applied.push(`acceptTrustGate #${own.id}`)
  } else if (row === 'merge') {
    let botName: string | null = null
    try { botName = chatBotIdentity({ slug: bot.slug, name: bot.name, file_name: bot.file_name ?? '' }, db)?.bot.id ?? null } catch { botName = null }
    if (!botName) throw new TrustTableError(409, 'bot_not_registered', `${bot.name} has no bot identity a grant can name.`)
    try {
      const grant = createGrant(db, {
        grantor: actor,
        botName,
        agentSlug: bot.slug,
        workspace,
        actions: ['merge'],
        expiresAt: input.expiresAt,
        standingMerge: true,
        allowedWorkspaces: [workspace],
        now,
      })
      applied.push(`createGrant #${grant.id} (merge, standing)`)
    } catch (e) {
      if (e instanceof DelegationError) throw new TrustTableError(e.status, e.code, e.message)
      throw e
    }
  } else {
    setBotFullAuto(db, { workspace, slug: bot.slug, enabled: true, actor: actor.username, userId: actor.id, now })
    applied.push('setBotFullAuto on')
  }

  return { from, to, applied, cell: deriveTrustCell(row, trustInputsFor(db, bot, workspace, now)) }
}
