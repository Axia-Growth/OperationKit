/**
 * Shared text clipping utilities (audit F20, obj 902484).
 */

export interface ClipOptions {
  /** Collapse internal whitespace runs and trim before measuring. */
  collapseWhitespace?: boolean
  /** Trim leading/trailing whitespace before measuring (implied by collapseWhitespace). */
  trim?: boolean
  /** Cut on the last space past 60% of max and strip trailing punctuation. */
  wordBoundary?: boolean
  /**
   * Suffix appended when truncated. Either a fixed string (default `'…'`) or a
   * callback receiving the number of omitted characters.
   */
  suffix?: string | ((omitted: number) => string)
  /**
   * When true (default), the returned string's length fits within `max` when
   * `suffix` is a fixed string (slices to `max - suffix.length`). When false,
   * slices to `max` and appends `suffix` after it.
   */
  fitWithinMax?: boolean
}

/**
 * Truncate `text` to `max` characters with configurable whitespace handling,
 * word-boundary snapping, and truncation suffix.
 */
export function clip(text: string, max: number, opts?: ClipOptions): string {
  let s = text
  if (opts?.collapseWhitespace) s = s.replace(/\s+/g, ' ').trim()
  else if (opts?.trim) s = s.trim()
  if (s.length <= max) return s

  const fit = opts?.fitWithinMax ?? true
  const rawSuffix = opts?.suffix ?? '…'
  const cutAt = fit && typeof rawSuffix === 'string'
    ? Math.max(0, max - rawSuffix.length)
    : Math.max(0, max)
  let head = s.slice(0, cutAt)
  if (opts?.wordBoundary) {
    const sp = head.lastIndexOf(' ')
    head = (sp > max * 0.6 ? head.slice(0, sp) : head).replace(/[\s,;:.-]+$/, '')
  }
  const omitted = s.length - head.length
  const suffix = typeof rawSuffix === 'function' ? rawSuffix(omitted) : rawSuffix
  return `${head}${suffix}`
}

/** Clip when `value` is a string; pass non-string values through unchanged. */
export function clipUnknown(value: unknown, max: number, opts?: ClipOptions): unknown {
  return typeof value === 'string' ? clip(value, max, opts) : value
}

/**
 * Markdown to plain words, for one-line previews (obj 904932). A preview in a
 * list or on a card is plain text, so `**bold**` or a `# heading` would show
 * its markers. Full views still render the markdown; only previews call this.
 *
 * Drops: bold / italic / strikethrough markers, inline and fenced code marks
 * (the code words stay), heading hashes, list dashes and numbers, task boxes,
 * block quotes, horizontal rules, HTML tags. A link or image keeps its text
 * (`[the PR](https://…)` reads "the PR"); a bare URL is left as it is.
 */
export function stripMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(raw => {
    let line = raw
    // A fence line (``` or ~~~, with an optional language) carries no words.
    if (/^\s*(```|~~~)/.test(line)) return ''
    // A horizontal rule or a table divider row.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line) || /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)) return ''
    line = line.replace(/^\s*(>\s*)+/, '')
    line = line.replace(/^\s*#{1,6}\s+/, '').replace(/\s+#+\s*$/, '')
    line = line.replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/, '')
    line = line.replace(/^\s*\[[ xX]\]\s+/, '')
    return line
  })
  let s = lines.join('\n')
  // Images and links keep their text; a reference link `[text][ref]` too.
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
  s = s.replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
  // Until nothing changes: removing a tag can join the text around it into a new one (`<<b>script>`).
  let beforeTags: string
  do {
    beforeTags = s
    s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '')
  } while (s !== beforeTags)
  // Inline code: the words stay, the backticks go.
  s = s.replace(/`+([^`]*)`+/g, '$1').replace(/`/g, '')
  // Bold, italic and strikethrough. Underscores inside a word (snake_case) stay.
  s = s.replace(/(\*\*\*|\*\*|___|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
  s = s.replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
  // Markers left unpaired (a bold cut off mid-sentence by an earlier clip).
  s = s.replace(/\*\*+|~~+/g, '')
  s = s.replace(/\|/g, ' ')
  return s.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * The ONE preview rule (obj 904932): markdown markers stripped, whitespace
 * collapsed to one line, cut on a word boundary with "…". Empty in = ''.
 */
export function plainPreview(text: string | null | undefined, max = 140): string {
  if (!text) return ''
  return clip(stripMarkdown(text), max, { collapseWhitespace: true, wordBoundary: true })
}
