/**
 * Raw AI-review output never reaches a chat bubble (obj 905144).
 *
 * A job-finished message carries the card's last summary. When that summary is
 * the reviewer's own answer it holds machine tags (`<verdict>pass</verdict>`,
 * `<mode>api</mode>`, `<findings>…</findings>`) and, before them, the
 * reviewer's working notes. A person read all of that in the bot chat.
 *
 * One function, used on both sides:
 *   - the server runs it when it BUILDS the message, so the stored text is
 *     clean for every client (services/bots/bot-thread-delivery.ts);
 *   - the bot chat runs it again when it RENDERS a job message, so a message
 *     stored before this change is shown clean too (shared/chat-card-links.ts).
 *
 * This is display text only. The review gates read the verdict and findings
 * from the reviewer transcript through their own parser
 * (server/src/services/poller-decisions.ts), which this file does not touch.
 */

const REVIEW_TAGS = ['verdict', 'mode', 'findings', 'criteria_results'] as const
const ANY_REVIEW_TAG = new RegExp(`</?(?:${REVIEW_TAGS.join('|')})\\b[^>]*>`, 'i')
const ALL_REVIEW_TAGS = new RegExp(ANY_REVIEW_TAG.source, 'gi')

const VERDICT_WORDS: Record<string, string> = { pass: 'Passed', fail: 'Failed', blocked: 'Blocked' }

/** True when the text holds a raw review tag (open or close, any case). */
export function hasReviewTags(text: string | null | undefined): boolean {
  return ANY_REVIEW_TAG.test(text ?? '')
}

/**
 * The content of the LAST `<tag>` block. A block cut off before its closing tag
 * (a summary truncated in storage) runs to the next review tag or the end.
 */
function lastBlock(text: string, tag: string): string | null {
  const open = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
  let start = -1
  for (let m = open.exec(text); m; m = open.exec(text)) start = m.index + m[0].length
  if (start < 0) return null
  const rest = text.slice(start)
  const close = new RegExp(`</${tag}\\s*>`, 'i').exec(rest)
  if (close) return rest.slice(0, close.index).trim()
  const next = ANY_REVIEW_TAG.exec(rest)
  return (next ? rest.slice(0, next.index) : rest).trim()
}

/** Findings as short list items: one per non-empty line, list marks and stray tags removed. */
function findingItems(findings: string): string[] {
  return findings
    .replace(ALL_REVIEW_TAGS, ' ')
    .split('\n')
    .map(l => l.replace(/^\s*(?:[-*•]|\d{1,3}[.)])\s+/, '').trim())
    .filter(Boolean)
}

export interface ReviewDisplay {
  /** "Passed" / "Failed" / "Blocked", or null when the text names no known verdict. */
  verdict: string | null
  findings: string[]
}

/** What a person should see of a raw review answer, or null when the text has no review tags. */
export function reviewDisplay(text: string | null | undefined): ReviewDisplay | null {
  const t = text ?? ''
  if (!hasReviewTags(t)) return null
  const raw = (lastBlock(t, 'verdict') ?? '').toLowerCase()
  return { verdict: VERDICT_WORDS[raw] ?? null, findings: findingItems(lastBlock(t, 'findings') ?? '') }
}

/**
 * Replace a raw review answer with a plain verdict line and a findings list
 * (markdown). Text with no review tags comes back unchanged. Nothing outside
 * the verdict and findings blocks is kept: what stands before the verdict is
 * the reviewer's working notes, and the other blocks are for machines.
 */
export function plainReviewText(text: string | null | undefined): string {
  const t = text ?? ''
  const d = reviewDisplay(t)
  if (!d) return t
  const lines = [d.verdict ? `AI review: ${d.verdict}` : 'AI review: no verdict given']
  if (d.findings.length) lines.push('', 'Findings:', '', ...d.findings.map(f => `- ${f}`))
  return lines.join('\n')
}
