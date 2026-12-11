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
 *   2. at least two of the loop title's content words (filler and generic work
 *      words dropped, plain plurals / -ing folded) appear in the request, and they
 *      are at least half of the title's content words.
 * Only loops the BOT OWNS, in the same workspace, still open or in review, are
 * candidates. Two loops scoring the same at the top = unsure = null, and the
 * caller opens a new loop as before (#1158). Being wrong in the "new loop"
 * direction is the old behaviour; being wrong in the "attach" direction is
 * undone with `file_anyway` / `move`.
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
  const re = /\b(?:L[-\s]?|loop\s*#?\s*)(\d{1,9})\b/gi
  for (const m of text.matchAll(re)) ids.add(Number(m[1]))
  return [...ids].filter(n => Number.isSafeInteger(n) && n > 0)
}

const MIN_SHARED = 2
const MIN_SHARE = 0.5

/**
 * The open loop owned by `ownerBot` in `workspace` that `requestText` is about,
 * or null when none clearly is. `requestText` is the request itself (a card's
 * title, a loop's title and goal) and is matched by words AND by a named loop;
 * `namedText` (the person's whole message) is only searched for a named loop,
 * so one message that asks for several things does not pull every card it
 * spawns into whichever loop shares a word with the message. `excludeIds`
 * skips loops the caller already ruled out.
 */
export function findRelatedOpenLoop(db: Db, p: { ownerBot: string; workspace: string; requestText: string; namedText?: string; excludeIds?: number[] }): RelatedLoop | null {
  const text = (p.requestText ?? '').slice(0, 8000)
  const namedIn = `${text}\n${(p.namedText ?? '').slice(0, 8000)}`
  if (!namedIn.trim()) return null
  const exclude = new Set(p.excludeIds ?? [])
  const rows = db.prepare(
    `SELECT id, title, state, workspace, owner_bot FROM loops
      WHERE owner_bot = ? AND workspace = ? AND state IN ('open', 'review')
      ORDER BY id DESC LIMIT 500`,
  ).all(p.ownerBot, p.workspace) as Array<Omit<RelatedLoop, 'reason' | 'shared'>>
  const live = rows.filter(r => !exclude.has(r.id))
  if (!live.length) return null

  // 1. Named outright. Only one named loop of this bot counts; two = unsure.
  const named = new Set(namedLoopIds(namedIn))
  const namedHits = live.filter(r => named.has(r.id))
  if (namedHits.length === 1) return { ...namedHits[0], reason: 'named', shared: [] }
  if (namedHits.length > 1) return null

  // 2. Shares the loop title's words.
  const req = contentWords(text)
  if (req.size < MIN_SHARED) return null
  let best: { row: (typeof live)[number]; shared: string[]; share: number } | null = null
  let tie = false
  for (const r of live) {
    const words = contentWords(r.title)
    if (words.size === 0) continue
    const shared = [...words].filter(w => req.has(w))
    const share = shared.length / words.size
    if (shared.length < MIN_SHARED || share < MIN_SHARE) continue
    if (!best || share > best.share || (share === best.share && shared.length > best.shared.length)) {
      best = { row: r, shared, share }
      tie = false
    } else if (share === best.share && shared.length === best.shared.length) {
      tie = true
    }
  }
  if (!best || tie) return null
  return { ...best.row, reason: 'words', shared: best.shared }
}
