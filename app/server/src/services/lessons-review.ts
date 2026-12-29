/**
 * Weekly lessons review (obj 904921).
 *
 * Once a week, per workspace, look back 7 days over five sources, group repeats
 * of the same mistake, and turn each repeat into ONE proposed standing rule a
 * person Accepts or Dismisses in Needs you.
 *
 * Sources (all read-only):
 *   - corrections: `session_corrections` + the curator's human-correction scan
 *     (`collectHumanCorrections`, kb-wiki/curator-corrections.ts)
 *   - failed AI reviews: `objective_reviews` with verdict 'fail'
 *   - learnings: `objective_learnings` (gotcha / pattern / decision; the long
 *     'summary' rows are narrative, not a mistake)
 *   - decisions and pushback: `collectWindow` from decision-digest.ts
 *   - deploy rollbacks: `dev_ops_deploys` with status rolled_back / rollback_failed
 *
 * Rules this file keeps:
 *   - Workspace wall: every signal is loaded with its workspace in the WHERE
 *     clause and grouped inside that one workspace. Nothing is grouped across.
 *   - A repeat is the same mistake seen 2 or more times. Once = nothing.
 *   - No repeats = nothing written: no batch, no Needs you item.
 *   - A proposal is NOT a rule. The only way one becomes a rule is
 *     `acceptProposal`, called from a signed-in admin's click, which saves it
 *     through `recordRule` (memory-log/rules.ts) authored as that admin.
 *     Nothing here accepts by itself.
 *   - Off by default: `settings.lessons_review_enabled` ('1' = on).
 *
 * Storage: pending proposals are one JSON value per workspace in the existing
 * `settings` table (`lessons_review:<workspace>`). No new table, no migration,
 * and no second rule store: an accepted rule lives only in the rule log.
 * The same value keeps what was dismissed or accepted, so a dismissed proposal
 * does not come back the next week.
 *
 * Grouping is deterministic (shared significant words, no model call).
 */
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { readSetting } from '../lib/settings.js'
import { sqlTime, tableExists } from '../lib/sqlite-util.js'
import { PUSHBACK_RE, clean, collectWindow, ownerSet } from './decision-digest.js'
import { collectHumanCorrections } from './kb-wiki/curator-corrections.js'
import { recordRule } from './memory-log/rules.js'

export const LESSONS_REVIEW_SETTING = 'lessons_review_enabled'
export const LESSONS_REVIEW_LAST_RUN = 'lessons_review_last_run'
export const LESSONS_WINDOW_DAYS = 7
export const LESSONS_MIN_REPEATS = 2
/** Two texts are the same mistake when they share at least this share of their significant words. */
export const LESSONS_SIMILARITY = 0.5
const WEEK_MS = LESSONS_WINDOW_DAYS * 86_400_000
const MAX_PROPOSALS = 20
const MAX_EVIDENCE = 12
const MAX_SUPPRESSED = 300

export type LessonSource =
  | 'correction'
  | 'human_correction'
  | 'failed_review'
  | 'learning'
  | 'decision_pushback'
  | 'deploy_rollback'

export interface LessonSignal {
  source: LessonSource
  /** The source row: "session_corrections#12", "objective_reviews#40", "decision#7". */
  ref: string
  card: number | null
  at: string
  text: string
}

export interface LessonEvidence { source: LessonSource; ref: string; card: number | null; excerpt: string }

export interface LessonProposal {
  id: string
  rule: string
  why: string
  evidence: LessonEvidence[]
  status: 'pending' | 'accepted' | 'dismissed'
  created_at: string
  decided_by?: string
  decided_at?: string
}

interface Suppressed { tokens: string[]; status: 'accepted' | 'dismissed'; at: string }

interface WorkspaceState {
  generated_at: string | null
  window_since: string | null
  proposals: LessonProposal[]
  /** Dismissed and accepted mistakes, by their significant words: never proposed again. */
  suppressed: Suppressed[]
}

export interface LessonBatch {
  workspace: string
  generated_at: string | null
  window_since: string | null
  proposals: LessonProposal[]
}

// ── the switch ───────────────────────────────────────────────────────────────

/** Off unless an admin turned it on. No row = off. */
export function lessonsReviewEnabled(db: Database.Database): boolean {
  return readSetting(db, LESSONS_REVIEW_SETTING) === '1'
}

function writeSetting(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}

// ── per-workspace state in `settings` ────────────────────────────────────────

export function lessonsStateKey(workspace: string): string {
  return `lessons_review:${workspace}`
}

function readState(db: Database.Database, workspace: string): WorkspaceState {
  const empty: WorkspaceState = { generated_at: null, window_since: null, proposals: [], suppressed: [] }
  const raw = readSetting(db, lessonsStateKey(workspace))
  if (!raw) return empty
  try {
    const o = JSON.parse(raw) as Partial<WorkspaceState> | null
    if (!o || typeof o !== 'object') return empty
    return {
      generated_at: typeof o.generated_at === 'string' ? o.generated_at : null,
      window_since: typeof o.window_since === 'string' ? o.window_since : null,
      proposals: Array.isArray(o.proposals) ? o.proposals : [],
      suppressed: Array.isArray(o.suppressed) ? o.suppressed : [],
    }
  } catch {
    return empty
  }
}

function writeState(db: Database.Database, workspace: string, state: WorkspaceState): void {
  writeSetting(db, lessonsStateKey(workspace), JSON.stringify({ ...state, suppressed: state.suppressed.slice(-MAX_SUPPRESSED) }))
}

// ── grouping (pure) ──────────────────────────────────────────────────────────

const STOP = new Set(
  ('a an and are as at be been but by can card cards did do does for from had has have i if in into is it its just me my no not of on or our ' +
    'please so than that the their them then there these this those to too was we were what when which who will with you your again still ' +
    'also should would could must need needs now been being very about after before').split(' '),
)

/** The significant words of a text: lowercase, no numbers, ids, paths or stop words. Pure. */
export function lessonTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[#@]?\b\d[\w.-]*\b/g, ' ')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w))
    .map(w => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w))
  return [...new Set(words)].sort()
}

/** Share of words two token sets have in common (Jaccard). Pure. */
export function lessonSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const set = new Set(a)
  let both = 0
  for (const w of b) if (set.has(w)) both++
  return both / (a.length + b.length - both)
}

export interface LessonGroup { tokens: string[]; signals: LessonSignal[] }

/**
 * Group signals that describe the same mistake. A signal joins the first group
 * whose seed it matches; otherwise it starts a new one. Only groups with
 * `LESSONS_MIN_REPEATS` or more DISTINCT source rows are returned. Pure.
 */
export function groupLessons(signals: LessonSignal[]): LessonGroup[] {
  const groups: LessonGroup[] = []
  const seen = new Set<string>()
  for (const s of signals) {
    const key = `${s.source}|${s.ref}`
    if (seen.has(key)) continue
    seen.add(key)
    const tokens = lessonTokens(s.text)
    if (tokens.length < 2) continue
    const home = groups.find(g => lessonSimilarity(g.tokens, tokens) >= LESSONS_SIMILARITY)
    if (home) home.signals.push(s)
    else groups.push({ tokens, signals: [s] })
  }
  return groups.filter(g => g.signals.length >= LESSONS_MIN_REPEATS)
}

/** What a person typed leads; a machine signal only leads when no person said it. */
const LEAD_ORDER: LessonSource[] = ['correction', 'human_correction', 'decision_pushback', 'learning', 'failed_review', 'deploy_rollback']

const SOURCE_LABEL: Record<LessonSource, string> = {
  correction: 'correction',
  human_correction: 'correction typed on a card',
  failed_review: 'failed AI review',
  learning: 'learning',
  decision_pushback: 'decision pushback',
  deploy_rollback: 'deploy rollback',
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** One group → one proposal (rule text, a one-sentence why, the evidence). Pure. */
export function proposalFromGroup(g: LessonGroup, nowIso: string): LessonProposal {
  const lead = [...g.signals].sort(
    (a, b) => LEAD_ORDER.indexOf(a.source) - LEAD_ORDER.indexOf(b.source) || b.at.localeCompare(a.at),
  )[0]
  const counts = new Map<LessonSource, number>()
  for (const s of g.signals) counts.set(s.source, (counts.get(s.source) ?? 0) + 1)
  const parts = LEAD_ORDER.filter(k => counts.has(k)).map(k => plural(counts.get(k) ?? 0, SOURCE_LABEL[k]))
  const cards = [...new Set(g.signals.map(s => s.card).filter((c): c is number => c != null))]
  const leadText = clean(lead.text, 400)
  const rule =
    lead.source === 'deploy_rollback' ? `Before a deploy, check what made the last ones roll back: ${leadText}`
    : lead.source === 'failed_review' ? `Before sending work to review, check this, which failed review more than once: ${leadText}`
    : leadText
  const why = `The same mistake came up ${g.signals.length} times in the past ${LESSONS_WINDOW_DAYS} days (${parts.join(', ')}${cards.length ? `; cards ${cards.slice(0, 8).map(c => `#${c}`).join(', ')}` : ''}).`
  return {
    id: createHash('sha256').update(g.tokens.join(' ')).digest('hex').slice(0, 12),
    rule,
    why,
    evidence: g.signals.slice(0, MAX_EVIDENCE).map(s => ({ source: s.source, ref: s.ref, card: s.card, excerpt: clean(s.text, 200) })),
    status: 'pending',
    created_at: nowIso,
  }
}

// ── the five sources (each scoped to ONE workspace in SQL) ───────────────────

function rows<T>(db: Database.Database, table: string, sql: string, ...args: unknown[]): T[] {
  if (!tableExists(db, table)) return []
  try { return db.prepare(sql).all(...args) as T[] } catch { return [] }
}

function failedCriteria(criteriaJson: string, body: string): string {
  try {
    const list = JSON.parse(criteriaJson) as unknown
    if (Array.isArray(list)) {
      const failed = list
        .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
        .filter(c => c.pass === false || c.passed === false || c.status === 'fail' || c.verdict === 'fail')
        .map(c => [c.criterion, c.name, c.text, c.reason, c.notes].filter((v): v is string => typeof v === 'string').join(' '))
        .filter(Boolean)
      if (failed.length) return failed.join(' ')
    }
  } catch { /* not JSON: fall back to the review text */ }
  return body
}

export async function collectLessonSignals(
  db: Database.Database,
  workspace: string,
  since: Date,
  opts: { transcriptDir?: string | null } = {},
): Promise<LessonSignal[]> {
  const s = sqlTime(since)
  const out: LessonSignal[] = []

  for (const r of rows<{ id: number; objective_id: number; label: string; created_at: string }>(
    db, 'session_corrections',
    `SELECT sc.id, sc.objective_id, sc.label, sc.created_at
       FROM session_corrections sc JOIN objectives o ON o.id = sc.objective_id
      WHERE o.workspace = ? AND (sc.workspace IS NULL OR sc.workspace = ?) AND sc.created_at >= ?
      ORDER BY sc.id DESC LIMIT 500`, workspace, workspace, s,
  )) out.push({ source: 'correction', ref: `session_corrections#${r.id}`, card: r.objective_id, at: r.created_at, text: r.label })

  if (opts.transcriptDir) {
    try {
      for (const c of await collectHumanCorrections(db, workspace, since, opts.transcriptDir)) {
        out.push({ source: 'human_correction', ref: `transcript:${c.id}`, card: c.objective_id, at: c.at, text: c.text })
      }
    } catch { /* an unreadable transcript folder is not a reason to skip the other sources */ }
  }

  for (const r of rows<{ id: number; objective_id: number; criteria_results: string; markdown_body: string; created_at: string }>(
    db, 'objective_reviews',
    `SELECT r.id, r.objective_id, r.criteria_results, r.markdown_body, r.created_at
       FROM objective_reviews r JOIN objectives o ON o.id = r.objective_id
      WHERE o.workspace = ? AND r.verdict = 'fail' AND r.created_at >= ?
      ORDER BY r.id DESC LIMIT 500`, workspace, s,
  )) out.push({ source: 'failed_review', ref: `objective_reviews#${r.id}`, card: r.objective_id, at: r.created_at, text: failedCriteria(r.criteria_results, r.markdown_body) })

  for (const r of rows<{ id: number; objective_id: number; content: string; created_at: string }>(
    db, 'objective_learnings',
    `SELECT l.id, l.objective_id, l.content, l.created_at
       FROM objective_learnings l JOIN objectives o ON o.id = l.objective_id
      WHERE o.workspace = ? AND l.learning_type IN ('gotcha', 'pattern', 'decision') AND l.created_at >= ?
      ORDER BY l.id DESC LIMIT 500`, workspace, s,
  )) out.push({ source: 'learning', ref: `objective_learnings#${r.id}`, card: r.objective_id, at: r.created_at, text: r.content })

  try {
    const w = collectWindow(db, `${LESSONS_WINDOW_DAYS}d`, since, ownerSet(db))
    for (const d of w.decisions) {
      if (d.workspace !== workspace || d.auto_withdrawn) continue
      const pushed = d.took_recommendation === false || d.own_answer || PUSHBACK_RE.test(d.note)
      if (!pushed) continue
      out.push({ source: 'decision_pushback', ref: `decision#${d.id}`, card: d.card, at: d.decided_at ?? d.created_at, text: [d.note, d.question].filter(Boolean).join(' — ') })
    }
    // Owner pushback typed on a card. A bot-chat excerpt names no workspace, so it is left out
    // rather than guessed into one.
    const cardWs = db.prepare('SELECT workspace FROM objectives WHERE id = ?')
    w.corrections.forEach((c, i) => {
      const m = /^card #(\d+)$/.exec(c.where)
      if (!m) return
      const card = Number(m[1])
      const o = cardWs.get(card) as { workspace: string } | undefined
      if (o?.workspace !== workspace) return
      out.push({ source: 'decision_pushback', ref: `followup:${card}:${c.at}:${i}`, card, at: c.at, text: c.text })
    })
  } catch { /* the digest reader is best-effort here */ }

  for (const r of rows<{ id: number; status: string; step: string | null; detail: string | null; created_at: string }>(
    db, 'dev_ops_deploys',
    `SELECT id, status, step, detail, created_at FROM dev_ops_deploys
      WHERE workspace = ? AND status IN ('rolled_back', 'rollback_failed') AND created_at >= ?
      ORDER BY id DESC LIMIT 200`, workspace, s,
  )) out.push({ source: 'deploy_rollback', ref: `dev_ops_deploys#${r.id}`, card: null, at: r.created_at, text: `deploy rollback at step ${r.step ?? 'unknown'}: ${r.detail ?? r.status}` })

  return out
}

// ── the weekly run ───────────────────────────────────────────────────────────

export function lessonWorkspaces(db: Database.Database): string[] {
  return rows<{ workspace: string }>(db, 'objectives', `SELECT DISTINCT workspace FROM objectives WHERE workspace IS NOT NULL AND workspace != '' ORDER BY workspace`).map(r => r.workspace)
}

export interface LessonsRunResult { workspace: string; signals: number; repeats: number; proposed: number }

/** One workspace: read its 7 days, group, and add new proposals to its batch. Writes nothing when there is nothing new. */
export async function reviewWorkspaceLessons(
  db: Database.Database,
  workspace: string,
  opts: { now?: Date; transcriptDir?: string | null } = {},
): Promise<LessonsRunResult> {
  const now = opts.now ?? new Date()
  const since = new Date(now.getTime() - WEEK_MS)
  const signals = await collectLessonSignals(db, workspace, since, { transcriptDir: opts.transcriptDir })
  const groups = groupLessons(signals)
  const state = readState(db, workspace)
  const known: string[][] = [
    ...state.suppressed.map(x => x.tokens),
    ...state.proposals.filter(p => p.status === 'pending').map(p => lessonTokens(p.rule)),
  ]
  const pendingIds = new Set(state.proposals.map(p => p.id))
  const fresh: LessonProposal[] = []
  for (const g of groups) {
    if (fresh.length >= MAX_PROPOSALS) break
    const p = proposalFromGroup(g, now.toISOString())
    if (pendingIds.has(p.id)) continue
    if (known.some(t => lessonSimilarity(t, g.tokens) >= LESSONS_SIMILARITY)) continue
    fresh.push(p)
    known.push(g.tokens)
  }
  if (fresh.length) {
    writeState(db, workspace, {
      ...state,
      generated_at: now.toISOString(),
      window_since: since.toISOString(),
      proposals: [...state.proposals.filter(p => p.status === 'pending'), ...fresh],
    })
  }
  return { workspace, signals: signals.length, repeats: groups.length, proposed: fresh.length }
}

/** Every workspace, one at a time. Each is read and written on its own. */
export async function runLessonsReview(opts: { db: Database.Database; now?: Date; transcriptDir?: string | null }): Promise<LessonsRunResult[]> {
  const out: LessonsRunResult[] = []
  for (const ws of lessonWorkspaces(opts.db)) out.push(await reviewWorkspaceLessons(opts.db, ws, opts))
  return out
}

// ── Needs you: read, Accept, Dismiss ─────────────────────────────────────────

/** One batch per workspace that has pending proposals. A workspace with none is not listed. */
export function listLessonBatches(db: Database.Database, workspace?: string | null): LessonBatch[] {
  const names = workspace && workspace !== 'all' ? [workspace] : lessonWorkspaces(db)
  const out: LessonBatch[] = []
  for (const ws of names) {
    const st = readState(db, ws)
    const pending = st.proposals.filter(p => p.status === 'pending')
    if (pending.length) out.push({ workspace: ws, generated_at: st.generated_at, window_since: st.window_since, proposals: pending })
  }
  return out
}

export type LessonActionResult =
  | { ok: true; proposal: LessonProposal }
  | { ok: false; status: 404 | 409 | 500; error: string }

function settle(db: Database.Database, workspace: string, id: string, status: 'accepted' | 'dismissed', by: string, now: Date): LessonProposal {
  const st = readState(db, workspace)
  const p = st.proposals.find(x => x.id === id)
  if (!p) throw new Error('proposal vanished')
  const done: LessonProposal = { ...p, status, decided_by: by, decided_at: now.toISOString() }
  writeState(db, workspace, {
    ...st,
    proposals: st.proposals.filter(x => x.id !== id),
    suppressed: [...st.suppressed, { tokens: lessonTokens(p.rule), status, at: done.decided_at ?? '' }],
  })
  return done
}

function pendingProposal(db: Database.Database, workspace: string, id: string): LessonProposal | null {
  return readState(db, workspace).proposals.find(p => p.id === id && p.status === 'pending') ?? null
}

/**
 * A signed-in admin pressed Accept. Saves the rule through `recordRule`,
 * authored as that person (`owner_click`), then takes the proposal off the batch.
 * The caller must be a browser session of a real user: this is never called by a job.
 */
export function acceptProposal(db: Database.Database, workspace: string, id: string, user: { id: number; username?: string | null }, now: Date = new Date()): LessonActionResult {
  const p = pendingProposal(db, workspace, id)
  if (!p) return { ok: false, status: 404, error: 'No pending proposal with that id in this workspace.' }
  let outcome: { written: number; errors: number }
  try {
    outcome = recordRule(
      db,
      workspace,
      {
        uid: `lessons-review:${workspace}:${id}`,
        occurred_at: now.toISOString(),
        text: p.rule,
        why: p.why,
        raw_ref: `settings:${lessonsStateKey(workspace)}#${id}`,
        meta: { origin: 'lessons_review', evidence: p.evidence.map(e => e.ref) },
      },
      { kind: 'user', userId: user.id, browser: true },
    )
  } catch (err) {
    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) }
  }
  if (outcome.errors > 0) return { ok: false, status: 500, error: 'The rule could not be saved. The proposal is still pending.' }
  return { ok: true, proposal: settle(db, workspace, id, 'accepted', `user:${user.username ?? user.id}`, now) }
}

/** A signed-in admin pressed Dismiss. Writes NO rule; remembers the mistake so it is not proposed again. */
export function dismissProposal(db: Database.Database, workspace: string, id: string, user: { id: number; username?: string | null }, now: Date = new Date()): LessonActionResult {
  if (!pendingProposal(db, workspace, id)) return { ok: false, status: 404, error: 'No pending proposal with that id in this workspace.' }
  return { ok: true, proposal: settle(db, workspace, id, 'dismissed', `user:${user.username ?? user.id}`, now) }
}

// ── scheduler (the decision-digest pattern: a minute timer that checks "is it due") ──

export function lessonsReviewDue(db: Database.Database, now: Date): boolean {
  const last = Date.parse(readSetting(db, LESSONS_REVIEW_LAST_RUN) ?? '')
  return !Number.isFinite(last) || now.getTime() - last >= WEEK_MS
}

/** One tick. Does nothing while the switch is off or the week is not up. Never throws. */
export async function lessonsReviewTick(opts: { db: Database.Database; now?: Date; transcriptDir?: string | null }): Promise<LessonsRunResult[] | null> {
  const now = opts.now ?? new Date()
  try {
    if (!lessonsReviewEnabled(opts.db) || !lessonsReviewDue(opts.db, now)) return null
    // Stamp first: a run that fails is tried again next week, not every tick.
    writeSetting(opts.db, LESSONS_REVIEW_LAST_RUN, now.toISOString())
    const res = await runLessonsReview({ ...opts, now })
    console.log(`[lessons-review] weekly run: ${res.map(r => `${r.workspace}=${r.proposed}`).join(' ') || 'no workspaces'}`)
    return res
  } catch (err) {
    console.error('[lessons-review] tick failed:', err instanceof Error ? err.message : String(err))
    return null
  }
}

let timer: ReturnType<typeof setInterval> | null = null

export function startLessonsReview(getDb: () => Database.Database, transcriptDir: string): void {
  if (timer) return
  timer = setInterval(() => void lessonsReviewTick({ db: getDb(), transcriptDir }), 10 * 60_000)
  timer.unref?.()
  console.log('[lessons-review] scheduled — weekly, off until an admin turns it on')
}
