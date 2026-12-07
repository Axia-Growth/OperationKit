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
