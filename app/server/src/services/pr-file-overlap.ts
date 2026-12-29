/**
 * File overlap with open pull requests, shown BEFORE a card starts (obj 904957,
 * governance lesson 2: say who acts, before the collision).
 *
 * What happened on 2026-12-22: two cards built in parallel both changed the card
 * page header and one CLAUDE.md line (PR 1275 and the labels branch, now PR
 * 1278). Nobody was told until the branches clashed, and it took two decisions
 * to settle. The branch lease (branch-lease.ts) stops two sessions on ONE
 * branch; it says nothing about two branches editing the same files.
 *
 * At the start chokepoint (session-start.ts, beside the branch lease) this works
 * out which files other OPEN pull requests on the same repo already change and
 * compares them with the files this card is likely to change:
 *   - files named in its brief (title and description), and
 *   - on a restart or continuation, the files its own branch already changes
 *     (read from its own open PR in the same listing).
 *
 * Advisory, like the scope-bleed detector: it never blocks the start, never
 * raises a decision and never asks the person anything. On overlap it leaves one
 * `warning` line on the card and a block in the worker prompt next to the Scope
 * Boundary block. No overlap adds nothing: the prompt is byte-identical.
 *
 * Rate-limit bound (the shared GitHub limit is the scarce thing here):
 *   - ONE `gh pr list` call per repo per 10 minutes, however many cards start
 *     (in-memory cache, concurrent starts share the one in-flight read);
 *   - that call returns at most 30 open PRs with at most 100 files each;
 *   - a failed read is remembered for 2 minutes, so a broken credential or a
 *     rate limit is not retried by every start;
 *   - the read is given 8 seconds. Slower than that counts as failed.
 * So the worst case is 6 requests an hour per repo. The read goes through the
 * card's own GitHub connection (`cardGithubExec`), never a second credential.
 * If the read fails the card starts anyway and the card says the check did not run.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { ExecFn } from './ci-green-gate-decide.js'
import { deriveBranchName } from './branch-scope.js'

export const OVERLAP_CACHE_TTL_MS = 10 * 60 * 1000
export const OVERLAP_FAILURE_TTL_MS = 2 * 60 * 1000
export const OVERLAP_READ_TIMEOUT_MS = 8000
export const OVERLAP_MAX_PRS = 30
const MAX_PRS_SHOWN = 5
const MAX_FILES_SHOWN = 8

export interface OpenPrFiles {
  number: number
  title: string
  headRefName: string
  files: string[]
}

export interface OverlapEntry {
  pr: number
  title: string
  /** The card that owns the PR, when it can be told from the branch or title. */
  card: number | null
  files: string[]
}

export type OverlapResult =
  | { status: 'overlap'; repo: string; entries: OverlapEntry[] }
  | { status: 'none'; repo: string }
  | { status: 'failed'; repo: string; reason: string }
  | { status: 'skipped' }

type CacheEntry = { at: number; prs?: OpenPrFiles[]; error?: string; pending?: Promise<OpenPrFiles[]> }
const prCache = new Map<string, CacheEntry>()
/** The notice computed for a card's current start; read by buildPrompt (sync). */
const notices = new Map<number, OverlapResult>()

export function resetFileOverlapStateForTests(): void {
  prCache.clear()
  notices.clear()
}

const FILE_EXT = '(?:tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|html|sql|sh|ya?ml|py|toml|svg)'
const PATH_TOKEN = new RegExp(`(?<![\\w./@-])((?:[\\w.@-]+/)*[\\w.@-]+\\.${FILE_EXT})(?![\\w/-])`, 'g')

/** File paths and file names a card's brief names (`branch-lease.ts`, `app/x/y.tsx`, `CLAUDE.md`). */
export function filesNamedInBrief(objective: Pick<Objective, 'title' | 'description'>): string[] {
  const text = `${objective.title ?? ''}\n${objective.description ?? ''}`.slice(0, 60_000)
  const out = new Set<string>()
  for (const m of text.matchAll(PATH_TOKEN)) {
    const p = m[1].replace(/^\.\//, '')
    if (p.length > 2 && p.length < 300 && !/^https?:/i.test(p)) out.add(p)
    if (out.size >= 200) break
  }
  return [...out]
}

/** Does a file a PR changes match a file the brief names (full path, path suffix or bare name)? */
function briefNames(prFile: string, briefFiles: string[]): boolean {
  return briefFiles.some(b => prFile === b || prFile.endsWith(`/${b}`))
}

/** Pure: which other open PRs change files this card is likely to change. */
export function computeOverlap(p: { prs: OpenPrFiles[]; ownBranch: string | null; briefFiles: string[]; cardOf: (pr: OpenPrFiles) => number | null; ownCardId: number }): OverlapEntry[] {
  const own = p.ownBranch ? p.prs.filter(pr => pr.headRefName === p.ownBranch) : []
  const ownFiles = new Set(own.flatMap(pr => pr.files))
  const entries: OverlapEntry[] = []
  for (const pr of p.prs) {
    if (own.includes(pr)) continue
    const card = p.cardOf(pr)
    if (card === p.ownCardId) continue
    const files = pr.files.filter(f => ownFiles.has(f) || briefNames(f, p.briefFiles))
    if (files.length) entries.push({ pr: pr.number, title: pr.title, card, files })
  }
  return entries.sort((a, b) => b.files.length - a.files.length || a.pr - b.pr)
}

function parsePrList(raw: string): OpenPrFiles[] {
  const rows = JSON.parse(raw) as Array<{ number?: number; title?: string; headRefName?: string; files?: Array<{ path?: string }> }>
  if (!Array.isArray(rows)) throw new Error('unexpected gh pr list output')
  return rows
    .filter(r => typeof r.number === 'number')
    .map(r => ({
      number: r.number as number,
      title: String(r.title ?? ''),
      headRefName: String(r.headRefName ?? ''),
      files: (r.files ?? []).map(f => String(f.path ?? '')).filter(Boolean),
    }))
}

/** Open PRs with their files: one bounded, cached read per repo. Throws when the read fails. */
export async function readOpenPrFiles(repo: string, exec: ExecFn, now: () => number = Date.now): Promise<OpenPrFiles[]> {
  const hit = prCache.get(repo)
  if (hit) {
    if (hit.pending) return hit.pending
    const age = now() - hit.at
    if (hit.prs && age < OVERLAP_CACHE_TTL_MS) return hit.prs
    if (hit.error && age < OVERLAP_FAILURE_TTL_MS) throw new Error(hit.error)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = Promise.race([
    exec('gh', ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(OVERLAP_MAX_PRS), '--json', 'number,title,headRefName,files']),
    new Promise<string>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${OVERLAP_READ_TIMEOUT_MS / 1000}s`)), OVERLAP_READ_TIMEOUT_MS) }),
  ]).then(parsePrList).then(
    prs => { prCache.set(repo, { at: now(), prs }); return prs },
    err => {
      const reason = String((err as Error)?.message ?? err).split('\n')[0].slice(0, 200)
      prCache.set(repo, { at: now(), error: reason })
      throw new Error(reason)
    },
  ).finally(() => { if (timer) clearTimeout(timer) })
  prCache.set(repo, { at: now(), pending })
  return pending
}

/** The card behind a PR: the card whose branch it is, else the `obj <id>` in its branch or title. */
function cardOfPr(db: Database.Database, pr: OpenPrFiles): number | null {
  try {
    const row = db.prepare('SELECT id FROM objectives WHERE branch_name = ? ORDER BY id DESC LIMIT 1').get(pr.headRefName) as { id: number } | undefined
    if (row) return row.id
  } catch { /* fall through to the name */ }
  const m = /\bobj[-\s#]*(\d{2,9})\b/i.exec(pr.headRefName) ?? /\bobj[-\s#]*(\d{2,9})\b/i.exec(pr.title) ?? /-(\d{6,9})$/.exec(pr.headRefName)
  return m ? Number(m[1]) : null
}

export interface FileOverlapDeps {
  exec?: ExecFn
  now?: () => number
}

/**
 * Run the check for a card that is about to start and remember the result for
 * this start's prompt. Never throws; a failure is a result, not an error.
 */
export async function checkFileOverlapBeforeStart(
  db: Database.Database,
  objective: Objective,
  repo: string | null | undefined,
  deps: FileOverlapDeps = {},
): Promise<OverlapResult> {
  notices.delete(objective.id)
  let result: OverlapResult
  const ownBranch = deriveBranchName(objective)
  if (!repo || !ownBranch) {
    result = { status: 'skipped' }
  } else {
    try {
      // Loaded on use: prompt-builder imports this module for the prompt block and
      // must not pull the credential resolver's import graph in with it.
      const exec = deps.exec ?? (await import('./card-github-exec.js')).cardGithubExec(db, objective.id, repo).exec
      const prs = await readOpenPrFiles(repo, exec, deps.now)
      const entries = computeOverlap({ prs, ownBranch, briefFiles: filesNamedInBrief(objective), cardOf: pr => cardOfPr(db, pr), ownCardId: objective.id })
      result = entries.length ? { status: 'overlap', repo, entries } : { status: 'none', repo }
    } catch (err) {
      result = { status: 'failed', repo, reason: String((err as Error)?.message ?? err).split('\n')[0].slice(0, 200) }
    }
  }
  if (result.status === 'overlap') notices.set(objective.id, result)
  return result
}

function entryLine(e: OverlapEntry): string {
  const shown = e.files.slice(0, MAX_FILES_SHOWN).map(f => `\`${f}\``).join(', ')
  const more = e.files.length > MAX_FILES_SHOWN ? ` and ${e.files.length - MAX_FILES_SHOWN} more` : ''
  return `PR ${e.pr}${e.card ? ` (card #${e.card})` : ''}: ${shown}${more}`
}

/** The one line left on the card. Null when there is nothing to say. */
export function fileOverlapCardLine(result: OverlapResult): string | null {
  if (result.status === 'overlap') {
    const shown = result.entries.slice(0, MAX_PRS_SHOWN).map(entryLine).join('; ')
    const more = result.entries.length > MAX_PRS_SHOWN ? `; and ${result.entries.length - MAX_PRS_SHOWN} more open PRs` : ''
    return `File overlap with open pull requests (advisory, the card still starts): ${shown}${more}. The worker was told to build around them or stop and report.`
  }
  if (result.status === 'failed') {
    return `File overlap check did not run (could not read open pull requests on ${result.repo}: ${result.reason}). The card started anyway.`
  }
  return null
}

/**
 * The worker-prompt block, placed next to the Scope Boundary block. Empty when
 * this card's start found no overlap, so the prompt is byte-identical.
 */
export function fileOverlapPromptLines(objectiveId: number): string[] {
  const result = notices.get(objectiveId)
  if (!result || result.status !== 'overlap') return []
  const lines = [
    '',
    `## File overlap with open pull requests (obj ${objectiveId} — read before editing)`,
    '',
    'Other OPEN pull requests on this repo already change files this card is likely to change. Checked before you started:',
    ...result.entries.slice(0, MAX_PRS_SHOWN).map(e => `- ${entryLine(e)}${e.title ? ` — "${e.title.slice(0, 120)}"` : ''}`),
  ]
  if (result.entries.length > MAX_PRS_SHOWN) lines.push(`- and ${result.entries.length - MAX_PRS_SHOWN} more open PRs that share files with this card.`)
  lines.push(
    '',
    'Those PRs have their own owners. Do NOT edit their branches. Either build around the shared files (keep your change to those files as small as you can, and say in your PR which open PRs touch the same files so they are merged in a known order), or, if the card cannot be done without rewriting what one of them changes, STOP and report `FILE-OVERLAP: <PR number> <files>` instead of building it. This is advisory: it is not a reason to ask the owner for a decision.',
  )
  return lines
}

/** Record the card line as an advisory `warning` event (never a blocker, never a decision). */
export function recordFileOverlapOnCard(db: Database.Database, objective: Pick<Objective, 'id'>, sessionId: string, result: OverlapResult): void {
  const line = fileOverlapCardLine(result)
  if (!line) return
  try {
    // event_type MUST be 'warning': 'blocker' rows are injected into OTHER cards'
    // prompts by context-builder.ts (the same rule the scope-bleed detector follows).
    db.prepare(
      `INSERT INTO session_events (session_id, objective_id, event_type, description, metadata, created_at)
       VALUES (?, ?, 'warning', ?, ?, datetime('now'))`,
    ).run(sessionId, objective.id, line, JSON.stringify({
      kind: 'file_overlap',
      status: result.status,
      prs: result.status === 'overlap' ? result.entries.map(e => ({ pr: e.pr, card: e.card, files: e.files.slice(0, 50) })) : [],
    }))
  } catch (err) {
    console.warn(`[file-overlap] could not record the note for obj ${objective.id}:`, (err as Error).message)
  }
}
