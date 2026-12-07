/**
 * Keep client and prospect call transcripts out of files that leave the event log
 * (obj 902185, docs/design/EVENT-LOG-MEMORY.md §12 "Client and prospect calls").
 *
 * The memory files are the only home of a call's words: the workspace file for calls
 * everyone in the workspace may read, the restricted file for the rest. Anything the
 * server WRITES OUT of the log — derived vault notes (the journal), knowledge
 * sync dumps, anything a later card renders into the knowledge base, which is synced and
 * may be published — must point at a call (`[src: call 42@00:12:05 …]`), never quote it.
 *
 * `findCallQuotes` finds lines of an outgoing text that repeat a run of words from a
 * client / prospect / unknown-type call turn of that workspace (either file), with an
 * FTS5 phrase query per window of words. `withholdCallQuotes` replaces those lines.
 * Internal calls are not checked (a team's own meeting may be quoted in its own notes).
 */
import type Database from 'better-sqlite3'
import { withMemoryReader, toMemoryFileRef } from './store.js'

/** Words in a row that count as a quote. Shorter runs are ordinary phrases. */
export const CALL_QUOTE_MIN_WORDS = 8
const GUARDED_TYPES = ['client', 'prospect', 'unknown'] as const

export interface CallQuote {
  /** 0-based line number in the checked text. */
  line: number
  /** `call 42` / `call r42` — the call it repeats (a pointer, never its words). */
  call: string
}

function words(line: string): string[] {
  return (line.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []).map(w => w.toLowerCase())
}

function windows(ws: string[], n: number): string[][] {
  if (ws.length < n) return []
  const out: string[][] = []
  for (let i = 0; i + n <= ws.length; i += Math.max(1, Math.floor(n / 2))) out.push(ws.slice(i, i + n))
  const last = ws.slice(ws.length - n)
  if (out.length === 0 || out[out.length - 1].join(' ') !== last.join(' ')) out.push(last)
  return out
}

/**
 * The first and the last run of `n` words of a text (none when it is shorter): what a
 * copy of that text elsewhere in the log is searched by (privacy.ts).
 */
export function quotePhrases(text: string, n = CALL_QUOTE_MIN_WORDS): string[] {
  const ws = words(text)
  if (ws.length < n) return []
  const first = ws.slice(0, n).join(' ')
  const last = ws.slice(ws.length - n).join(' ')
  return first === last ? [first] : [first, last]
}

function quoteIn(db: Database.Database, phrase: string[]): number | null {
  const q = `text : "${phrase.join(' ')}"`
  try {
    const r = db.prepare(
      `SELECT s.call_id AS id FROM call_segments_fts JOIN call_segments s ON s.id = call_segments_fts.rowid
         JOIN calls c ON c.id = s.call_id
        WHERE call_segments_fts MATCH ? AND c.meeting_type IN (${GUARDED_TYPES.map(() => '?').join(',')}) LIMIT 1`,
    ).get(q, ...GUARDED_TYPES) as { id: number } | undefined
    return r?.id ?? null
  } catch {
    return null
  }
}

/** Lines of `text` that quote a client / prospect / unknown call of `workspace`. */
export function findCallQuotes(workspace: string, text: string, opts: { minWords?: number } = {}): CallQuote[] {
  toMemoryFileRef(workspace)
  const n = Math.max(4, opts.minWords ?? CALL_QUOTE_MIN_WORDS)
  const lines = String(text ?? '').split('\n')
  const out: CallQuote[] = []
  const candidates = lines.map((l, i) => ({ i, ws: windows(words(l), n) })).filter(c => c.ws.length)
  if (!candidates.length) return out
  for (const file of ['workspace', 'restricted'] as const) {
    withMemoryReader({ kind: file, workspace }, db => {
      for (const c of candidates) {
        if (out.some(q => q.line === c.i)) continue
        for (const w of c.ws) {
          const id = quoteIn(db, w)
          if (id !== null) { out.push({ line: c.i, call: `call ${file === 'restricted' ? 'r' : ''}${id}` }); break }
        }
      }
    }, undefined)
  }
  return out.sort((a, b) => a.line - b.line)
}

/**
 * The text with every quoting line replaced by a pointer-free notice (the restricted
 * call's number is not shown either). Returns how many lines were withheld.
 */
export function withholdCallQuotes(workspace: string, text: string): { text: string; withheld: number } {
  const quotes = findCallQuotes(workspace, text)
  if (!quotes.length) return { text, withheld: 0 }
  const lines = text.split('\n')
  for (const q of quotes) {
    const indent = /^(\s*(?:[-*]|\d+\.)?\s*)/.exec(lines[q.line])?.[1] ?? ''
    lines[q.line] = `${indent}(line withheld: it repeated a client or prospect call; cite the call instead of quoting it)`
  }
  return { text: lines.join('\n'), withheld: quotes.length }
}
