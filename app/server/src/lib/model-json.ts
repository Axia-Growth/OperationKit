/**
 * Shared JSON extraction from LLM replies (audit F20, obj 902484).
 *
 * One parser for bare JSON, ```json fenced blocks, and JSON embedded in prose
 * (balanced `{…}` / `[…]` with string-escape tracking). Replaces the local
 * `indexOf('{')` / `balancedEnd` copies across services and routes.
 */

export interface ParseModelJsonOptions {
  /** Strip trailing commas before `}` / `]` (useful for weaker local models like Ollama). */
  allowTrailingCommas?: boolean
}

function tryParse(raw: string, allowTrailingCommas: boolean): unknown {
  const s = allowTrailingCommas ? raw.replace(/,(\s*[}\]])/g, '$1') : raw
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** Find the matching closing brace/bracket for `text[start]` (skipping JSON strings). */
function balancedEnd(text: string, start: number, open: '{' | '[', close: '}' | ']'): number {
  let depth = 0
  let inStr = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === open) depth++
    else if (c === close && --depth === 0) return i
  }
  return -1
}

/**
 * Pull one JSON value out of a model reply. Accepts bare JSON, a reply wrapped
 * in a ```json fence, or JSON with prose around it (the first balanced
 * object/array that parses). Returns `undefined` when nothing parses.
 */
export function parseModelJson(text: string | null | undefined, opts?: ParseModelJsonOptions): unknown {
  const t = (text ?? '').trim()
  if (!t) return undefined
  const loose = !!opts?.allowTrailingCommas

  const whole = tryParse(t, loose)
  if (whole !== undefined) return whole

  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(t)
  if (fence) {
    const v = tryParse(fence[1].trim(), loose)
    if (v !== undefined) return v
  }

  for (let i = 0; i < t.length; i++) {
    const open = t[i]
    if (open !== '{' && open !== '[') continue
    const end = balancedEnd(t, i, open, open === '{' ? '}' : ']')
    if (end < 0) continue
    const v = tryParse(t.slice(i, end + 1), loose)
    if (v !== undefined) return v
  }
  return undefined
}

/**
 * Return every parseable balanced JSON plain object found in `text`, in order.
 * Useful when a model reply may contain prose or decoy braces before the target
 * object (e.g. searching for an object carrying a required array field).
 */
export function parseModelJsonObjects(
  text: string | null | undefined,
  opts?: ParseModelJsonOptions,
): Record<string, unknown>[] {
  const t = (text ?? '').trim()
  if (!t) return []
  const loose = !!opts?.allowTrailingCommas
  const out: Record<string, unknown>[] = []

  const whole = tryParse(t, loose)
  if (isPlainObject(whole)) return [whole]

  for (let start = t.indexOf('{'); start >= 0; start = t.indexOf('{', start + 1)) {
    const end = balancedEnd(t, start, '{', '}')
    if (end < 0) continue
    const v = tryParse(t.slice(start, end + 1), loose)
    if (isPlainObject(v)) {
      out.push(v)
      start = end
    }
  }
  return out
}

/**
 * Pull the first balanced JSON plain object out of a model reply.
 * Returns `null` when no JSON object parses.
 */
export function parseModelJsonObject(
  text: string | null | undefined,
  opts?: ParseModelJsonOptions,
): Record<string, unknown> | null {
  const t = (text ?? '').trim()
  if (!t) return null
  const loose = !!opts?.allowTrailingCommas

  const whole = tryParse(t, loose)
  if (isPlainObject(whole)) return whole

  const fence = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(t)
  if (fence) {
    const v = tryParse(fence[1].trim(), loose)
    if (isPlainObject(v)) return v
  }

  for (let start = t.indexOf('{'); start >= 0; start = t.indexOf('{', start + 1)) {
    const end = balancedEnd(t, start, '{', '}')
    if (end < 0) continue
    const v = tryParse(t.slice(start, end + 1), loose)
    if (isPlainObject(v)) return v
  }
  return null
}
