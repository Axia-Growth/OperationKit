/**
 * The IO half of the status-claim guard (obj 901976). Pure rules: status-claims.ts.
 *
 * Before the server stores a summary or a wake report, it reads NOW — in the same
 * turn that writes the text — every PR the text names (and the card's own PR):
 * GitHub's state, mergeStateStatus and check rollup, plus the card's AI review
 * verdict from the board. Then `guardStatusClaims` marks every "green" /
 * "mergeable" the current state does not back and appends the current result
 * (`ai: fail`, `BLOCKED`, a red or pending check, or "not checked").
 *
 * Fail-safe: any read error becomes "not checked", which never backs a claim.
 * The guard itself never throws; on an internal error the text is returned as is.
 */
import type { Database } from 'better-sqlite3'
import type { ExecFn } from './ci-green-gate-decide.js'
import { reviewVerdictShown, runStopOf } from '../../../shared/run-stop.js'
import {
  ciFromRollup,
  findStatusClaims,
  guardStatusClaims,
  refKey,
  statusRefsIn,
  type GuardResult,
  type StatusFacts,
  type StatusRef,
} from './status-claims.js'

/** At most this many PRs are read for one text (each is one `gh pr view`). */
export const MAX_PRS_PER_TEXT = 8

const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i

interface CardRow { id: number; workspace: string | null; pr_url: string | null; status?: string | null; ai_review_verdict: string | null; ai_review_findings?: string | null; blocked_reason?: string | null; stop_detail?: string | null }

function parsePr(url: string | null | undefined): { repo: string; number: number } | null {
  const m = url ? PR_URL_RE.exec(url) : null
  return m ? { repo: m[1], number: Number(m[2]) } : null
}

/** obj 904958: the verdict to show, through the shared stop rule (a runner stop is never `blocked`). */
function aiOf(card: CardRow | undefined): StatusFacts['ai'] {
  return reviewVerdictShown(card)
}

/** obj 904958: the runner stop on the card in plain words, or null. */
function stopOf(card: CardRow | undefined): string | null {
  return runStopOf(card)?.text ?? null
}

/** The newest card that carries this PR, for its AI verdict. */
function cardForPr(db: Database, repo: string, n: number): CardRow | undefined {
  return db.prepare(
    `SELECT * FROM objectives
      WHERE pr_url IS NOT NULL AND lower(pr_url) LIKE ? ORDER BY id DESC LIMIT 1`,
  ).get(`%github.com/${repo.toLowerCase()}/pull/${n}`) as CardRow | undefined
}

/** "PR #975" with no repo: the one repo of that number on the board (same workspace first), else the card's own repo. */
function repoForBarePr(db: Database, n: number, workspace: string | null, ownRepo: string | null): string | null {
  const rows = db.prepare(
    `SELECT DISTINCT pr_url AS u, workspace FROM objectives WHERE pr_url IS NOT NULL AND (pr_url LIKE ? OR pr_url LIKE ?)`,
  ).all(`%/pull/${n}`, `%/pull/${n}/`) as { u: string; workspace: string | null }[]
  // One entry per repo (GitHub names are case-insensitive), keeping the case as written.
  const repos = (list: typeof rows) => {
    const m = new Map<string, string>()
    for (const r of list) { const repo = parsePr(r.u)?.repo; if (repo && !m.has(repo.toLowerCase())) m.set(repo.toLowerCase(), repo) }
    return [...m.values()]
  }
  const inWs = repos(rows.filter(r => r.workspace === workspace))
  if (inWs.length === 1) return inWs[0]
  if (ownRepo && (inWs.length === 0 ? repos(rows) : inWs).some(r => r.toLowerCase() === ownRepo.toLowerCase())) return ownRepo
  const all = repos(rows)
  if (all.length === 1) return all[0]
  return ownRepo
}

/** What GitHub says about one PR now. Never throws. */
export async function readPrFacts(exec: ExecFn, repo: string, n: number): Promise<Omit<StatusFacts, 'label' | 'ai'>> {
  try {
    const raw = await exec('gh', ['pr', 'view', String(n), '--repo', repo, '--json', 'state,mergeStateStatus,statusCheckRollup'])
    const j = JSON.parse(raw) as { state?: string; mergeStateStatus?: string; statusCheckRollup?: unknown }
    const state = String(j.state ?? '').toUpperCase() || null
    if (!state) return { state: null, ci: null, failed: [], pending: [], merge: null, error: 'no state in reply' }
    return { state, ...ciFromRollup(j.statusCheckRollup), merge: j.mergeStateStatus ? String(j.mergeStateStatus).toUpperCase() : null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { state: null, ci: null, failed: [], pending: [], merge: null, error: msg.split('\n')[0] }
  }
}

export interface GuardContext {
  /** The card the text belongs to (its own PR is the default subject). */
  objectiveId?: number | null
  exec?: ExecFn
  now?: Date
}

/**
 * Read the facts for every PR `text` names and apply the guard.
 * Text that names no PR and claims nothing is returned unchanged with no GitHub call.
 */
export async function checkStatusClaims(db: Database, text: string, ctx: GuardContext = {}): Promise<GuardResult> {
  const unchanged: GuardResult = { text, changed: false, unbacked: [], shown: [] }
  if (!text || !text.trim()) return unchanged
  try {
    const own = ctx.objectiveId != null
      ? db.prepare('SELECT * FROM objectives WHERE id = ?').get(ctx.objectiveId) as CardRow | undefined
      : undefined
    const ownPr = parsePr(own?.pr_url)
    const refs = statusRefsIn(text)
    const claims = findStatusClaims(text)
    if (!claims.length && !refs.length) return unchanged

    // ref key → (repo, n, label, ai)
    type Target = { repo: string; n: number; label: string; ai: StatusFacts['ai']; stop: string | null }
    const targets = new Map<string, Target>()
    const byPr = new Map<string, Target>()
    const add = (key: string, repo: string, n: number, label: string, card: CardRow | undefined) => {
      const prKey = `${repo.toLowerCase()}#${n}`
      let t = byPr.get(prKey)
      if (!t) {
        if (byPr.size >= MAX_PRS_PER_TEXT) return
        const c = card ?? cardForPr(db, repo, n)
        t = { repo, n, label, ai: aiOf(c), stop: stopOf(c) }
        byPr.set(prKey, t)
      }
      targets.set(key, t)
    }
    if (ownPr) add('own', ownPr.repo, ownPr.number, `PR #${ownPr.number}`, own)
    for (const ref of refs as StatusRef[]) {
      if (ref.kind === 'pr_url') add(refKey(ref), ref.repo, ref.number, `PR #${ref.number}`, undefined)
      else if (ref.kind === 'pr') {
        const repo = repoForBarePr(db, ref.number, own?.workspace ?? null, ownPr?.repo ?? null)
        if (repo) add(refKey(ref), repo, ref.number, `PR #${ref.number}`, undefined)
      } else {
        const card = db.prepare('SELECT * FROM objectives WHERE id = ?').get(ref.id) as CardRow | undefined
        const pr = parsePr(card?.pr_url)
        if (card && pr) add(refKey(ref), pr.repo, pr.number, `#${card.id} (PR #${pr.number})`, card)
      }
    }
    if (!claims.length && byPr.size === 0) return unchanged

    // No injected runner: the server's gh login, else the GitHub connection of the
    // card that wrote the text, as the session broker uses it (obj 902308).
    const { cardGithubExec } = ctx.exec ? { cardGithubExec: null } : await import('./card-github-exec.js')
    const execFor = (t: Target): ExecFn =>
      ctx.exec ?? cardGithubExec!(db, ctx.objectiveId ?? cardForPr(db, t.repo, t.n)?.id ?? null, t.repo).exec
    const read = new Map<Target, StatusFacts>()
    await Promise.all([...byPr.values()].map(async t => {
      read.set(t, { label: t.label, ai: t.ai, stop: t.stop, ...(await readPrFacts(execFor(t), t.repo, t.n)) })
    }))
    const facts = new Map<string, StatusFacts>()
    let ownFacts: StatusFacts | null = null
    for (const [key, t] of targets) {
      const f = read.get(t)!
      if (key === 'own') ownFacts = f
      else facts.set(key, f)
    }
    const checkedAt = `${(ctx.now ?? new Date()).toISOString().slice(0, 16).replace('T', ' ')} UTC, this turn`
    return guardStatusClaims(text, facts, { own: ownFacts, checkedAt })
  } catch (e) {
    console.warn(`[status-claims] guard skipped: ${e instanceof Error ? e.message : String(e)}`)
    return unchanged
  }
}
