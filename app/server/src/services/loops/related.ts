/**
 * Which open loop of a bot a new chat request belongs to (obj 902839).
 *
 * Operator's ask (Dev chat, 2026-12-10): when he says something about work an open
 * loop already tracks, it goes INTO that loop instead of opening a second one.
 * The near-duplicate guard (`dedupe.ts`, title similarity >= 0.8) only catches a
 * second loop with almost the same title; a request in other words about the
 * same feature slipped through and became its own loop or a loose card.
 *
 * Deterministic, no model call. A loop is "related" when:
 *   1. the request names it (`L-21`, `L 21`, `loop 21`) and the bot owns it, or
 *   2. it is the same open work, judged by words in BOTH directions:
 *      a. at least two of the loop title's content words (filler and generic
 *         work words dropped, plain plurals / -ing folded) appear in the
 *         request, and they are at least half of the title's content words; and
 *      b. at least half of the content words of the request's own first line
 *         (its title) appear in the loop's title or goal. A request that is
 *         mostly about something else does not join a loop because it happens
 *         to mention two of its words.
 *
 * Tightened in obj 904957 (governance lesson 2) after two wrong attaches on
 * 2026-12-22: the workspace charter card joined a loop whose goal had been met
 * eleven days earlier, and the design fixes first joined the scorecard loop.
 *   - By words, a loop is a candidate only while it is `open` and not marked
 *     complete (`completed_at IS NULL`): its goal is not yet met. A loop that is
 *     complete and waiting for review joins only when it is NAMED. A closed or
 *     dropped loop never joins (nothing can be filed into it).
 *   - A request that says it must be its own loop ("its own loop", "a new
 *     loop", "a separate loop") is never attached, named loop or not.
 *   - A loop the request says it must NOT join ("not L-17", "do not attach to
 *     L-17 or L-60", "separate from L-17") is never a candidate.
 *   - The person's words outrank the bot's: a loop the person names in their own
 *     message is not ruled out by a "not L-n" the bot wrote into the card text.
 * Only loops the BOT OWNS, in the same workspace, are candidates. Two loops
 * scoring the same at the top = unsure = null, and the caller opens a new loop
 * as before (#1158). Precision over recall: being wrong in the "new loop"
 * direction costs one extra loop; being wrong in the "attach" direction hides
 * work inside a goal it does not belong to.
 */
import type Database from 'better-sqlite3'
import { normalizeTitle } from '../../lib/title-normalize.js'

type Db = Database.Database

export interface RelatedLoop {
  id: number
  title: string
  state: string
  workspace: string
  owner_bot: string
  /** How it matched: the request named the loop, or shared its words. */
  reason: 'named' | 'words'
  /** The loop title's content words the request also used (empty for 'named'). */
  shared: string[]
}

/** Filler and generic "do some work" words that say nothing about WHICH work. */
const FILLER = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'and', 'or', 'with', 'at', 'by', 'from', 'is', 'be', 'it', 'that', 'this',
  'as', 'are', 'was', 'were', 'so', 'if', 'then', 'than', 'but', 'not', 'no', 'yes', 'do', 'does', 'did', 'done', 'can', 'could',
  'should', 'would', 'will', 'must', 'need', 'needs', 'want', 'wants', 'please', 'pls', 'we', 'you', 'i', 'me', 'my', 'our', 'us',
  'your', 'they', 'them', 'their', 'he', 'she', 'his', 'her', 'its', 'all', 'any', 'each', 'every', 'some', 'more', 'also',
  'just', 'now', 'when', 'what', 'which', 'who', 'how', 'why', 'where', 'there', 'here', 'into', 'out', 'up', 'down', 'over',
  'new', 'make', 'made', 'add', 'added', 'fix', 'fixed', 'build', 'built', 'get', 'got', 'set', 'use', 'used', 'work', 'one',
  'loop', 'loops', 'card', 'cards', 'thing', 'things', 'stuff', 'way', 'like', 'same', 'other', 'it', 'pr', 'only',
])

/** Content words of a text: normalised, filler dropped, plain plural / -ing / -ed folded. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of normalizeTitle(text).split(' ')) {
    if (!raw || raw.length < 2 || FILLER.has(raw)) continue
    let w = raw
    if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3)
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2)
    else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1)
    if (!FILLER.has(w)) out.add(w)
  }
  return out
}

/** Loop ids a request names: `L-21`, `L 21`, `L21`, `loop 21`, `loop #21`. */
export function namedLoopIds(text: string): number[] {
  const ids = new Set<number>()
  for (const m of text.matchAll(LOOP_REF)) ids.add(Number(m[1]))
  return [...ids].filter(n => Number.isSafeInteger(n) && n > 0)
}

const MIN_SHARED = 2
const MIN_SHARE = 0.5
/** Share of the request's own first-line content words the loop's title or goal must cover. */
const MIN_REQUEST_COVERAGE = 0.5

const LOOP_REF = /\b(?:L[-\s]?|loop\s*#?\s*)(\d{1,9})\b/gi
/** Words that end the reach of a "not": the clause after them is a new statement. */
const CLAUSE_BREAK = /[.;:!?\n]|\b(?:but|instead|rather|put|use)\b/gi
const NEGATION = /\b(?:not|never|without|except|excluding|unrelated to|nothing to do with|separate from|apart from|other than|instead of|outside)\b|n't\b|n\u2019t\b/i

/**
 * Loop ids a text says the request must NOT join: a loop reference with a
 * negation before it in the same clause ("not L-17", "do not attach this to
 * L-17 or L-60", "separate from loop 17", "keep it out of... not part of L-17").
 */
export function excludedLoopIds(text: string): number[] {
  const ids = new Set<number>()
  for (const m of text.matchAll(LOOP_REF)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 160), m.index ?? 0)
    let clauseStart = 0
    for (const b of before.matchAll(CLAUSE_BREAK)) clauseStart = (b.index ?? 0) + b[0].length
    if (NEGATION.test(before.slice(clauseStart))) ids.add(Number(m[1]))
  }
  return [...ids].filter(n => Number.isSafeInteger(n) && n > 0)
}

/** Does the text say this request must be a loop of its own? */
export function asksForOwnLoop(text: string): boolean {
  return /\b(?:its|it\u2019s|it's|their|his|her|an?|the)\s+own\s+loop\b/i.test(text)
    || /\b(?:a|an|one)\s+(?:brand[-\s])?(?:new|separate|fresh|different|standalone|stand-alone)\s+loop\b/i.test(text)
    || /\b(?:open|start|create|make|file)\s+(?:a\s+)?(?:brand[-\s])?(?:new|separate|fresh)\s+loop\b/i.test(text)
    || /\b(?:not|never|don't|don\u2019t|do not)\s+(?:attach|join|add|link|put)\b[^.;!?\n]{0,40}\b(?:any|an existing|another|an open|other)\s+loops?\b/i.test(text)
}

/**
 * The open loop owned by `ownerBot` in `workspace` that `requestText` is about,
 * or null when none clearly is. `requestText` is the request itself (a card's
 * title, a loop's title and goal) and is matched by words AND by a named loop;
 * `namedText` (the person's whole message) is only searched for a named loop
 * and for "its own loop" / "not L-n", so one message that asks for several
 * things does not pull every card it spawns into whichever loop shares a word
 * with the message. `excludeIds` skips loops the caller already ruled out.
 */
export function findRelatedOpenLoop(db: Db, p: { ownerBot: string; workspace: string; requestText: string; namedText?: string; excludeIds?: number[] }): RelatedLoop | null {
  const text = (p.requestText ?? '').slice(0, 8000)
  const personText = (p.namedText ?? '').slice(0, 8000)
  const namedIn = `${text}\n${personText}`
  if (!namedIn.trim()) return null
  // "Make this its own loop": never attached, whatever else it names or shares.
  if (asksForOwnLoop(namedIn)) return null

  // Loops the request must not join. What the person typed always counts; what
  // the bot wrote into the card text does not overrule a loop the person named.
  const personExcluded = new Set(excludedLoopIds(personText))
  const personNamed = new Set(namedLoopIds(personText).filter(id => !personExcluded.has(id)))
  const exclude = new Set<number>([...(p.excludeIds ?? []), ...personExcluded])
  for (const id of excludedLoopIds(text)) if (!personNamed.has(id)) exclude.add(id)

  // `review` = marked complete, waiting for the person: only reachable by name.
  const rows = db.prepare(
    `SELECT id, title, goal, state, workspace, owner_bot, completed_at FROM loops
      WHERE owner_bot = ? AND workspace = ? AND state IN ('open', 'review')
      ORDER BY id DESC LIMIT 500`,
  ).all(p.ownerBot, p.workspace) as Array<Omit<RelatedLoop, 'reason' | 'shared'> & { goal: string | null; completed_at: string | null }>
  const live = rows.filter(r => !exclude.has(r.id))
  if (!live.length) return null
  const pick = (r: (typeof live)[number]): Omit<RelatedLoop, 'reason' | 'shared'> =>
    ({ id: r.id, title: r.title, state: r.state, workspace: r.workspace, owner_bot: r.owner_bot })

  // 1. Named outright. Only one named loop of this bot counts; two = unsure.
  const named = new Set(namedLoopIds(namedIn))
  const namedHits = live.filter(r => named.has(r.id))
  if (namedHits.length === 1) return { ...pick(namedHits[0]), reason: 'named', shared: [] }
  if (namedHits.length > 1) return null

  // 2. The same open work, by words. Only a loop whose goal is not yet met.
  const req = contentWords(text)
  if (req.size < MIN_SHARED) return null
  const reqTitle = contentWords(text.split('\n').find(l => l.trim()) ?? '')
  let best: { row: (typeof live)[number]; shared: string[]; share: number } | null = null
  let tie = false
  for (const r of live) {
    if (r.state !== 'open' || r.completed_at) continue
    const words = contentWords(r.title)
    if (words.size === 0) continue
    const shared = [...words].filter(w => req.has(w))
    const share = shared.length / words.size
    if (shared.length < MIN_SHARED || share < MIN_SHARE) continue
    // The other direction: is the request itself mostly about this loop?
    const loopWords = new Set([...words, ...contentWords((r.goal ?? '').slice(0, 4000))])
    const covered = [...reqTitle].filter(w => loopWords.has(w)).length
    if (reqTitle.size === 0 || covered / reqTitle.size < MIN_REQUEST_COVERAGE) continue
    if (!best || share > best.share || (share === best.share && shared.length > best.shared.length)) {
      best = { row: r, shared, share }
      tie = false
    } else if (share === best.share && shared.length === best.shared.length) {
      tie = true
    }
  }
  if (!best || tie) return null
  return { ...pick(best.row), reason: 'words', shared: best.shared }
}
