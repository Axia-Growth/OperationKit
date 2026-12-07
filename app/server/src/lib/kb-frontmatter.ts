/**
 * Non-blocking YAML frontmatter validation for knowledge-base markdown pages
 * (audit F23, Dec 4 finding #14).
 *
 * Pure helper with zero runtime dependencies (consistent with kb-answer-hold.ts)
 * so every write path (`PUT /api/docs/file`, chat `write_doc`, MCP `write_doc`)
 * can flag missing recommended frontmatter fields without blocking the save.
 */

export const REQUIRED_KB_FRONTMATTER_FIELDS = ['title', 'type', 'workspace'] as const
export type RequiredKbFrontmatterField = typeof REQUIRED_KB_FRONTMATTER_FIELDS[number]

/** True when a single-line YAML scalar holds a non-empty, non-null value. */
function hasInlineValue(raw: string): boolean {
  if (!raw) return false
  if (raw.startsWith('"')) {
    // Double-quoted scalar: scan to closing unescaped quote.
    let inner = ''
    let closed = false
    for (let i = 1; i < raw.length; i++) {
      const ch = raw[i]
      if (ch === '\\' && i + 1 < raw.length) {
        inner += raw[i + 1]
        i++
        continue
      }
      if (ch === '"') {
        closed = true
        break
      }
      inner += ch
    }
    return closed ? inner.trim().length > 0 : raw.slice(1).trim().length > 0
  }
  if (raw.startsWith("'")) {
    // Single-quoted scalar: '' escapes a literal single quote.
    let inner = ''
    let closed = false
    for (let i = 1; i < raw.length; i++) {
      if (raw[i] === "'") {
        if (raw[i + 1] === "'") {
          inner += "'"
          i++
          continue
        }
        closed = true
        break
      }
      inner += raw[i]
    }
    return closed ? inner.trim().length > 0 : raw.slice(1).trim().length > 0
  }
  if (raw.startsWith('#')) return false
  const uncommented = raw.replace(/[ \t]+#.*$/, '').trim()
  if (!uncommented) return false
  if (/^(?:null|~)$/i.test(uncommented)) return false
  return true
}

/** True when indented continuation lines after a key or block scalar hold content. */
function hasIndentedContent(lines: string[], startIndex: number, isBlockScalar: boolean): boolean {
  for (let j = startIndex; j < lines.length; j++) {
    const next = lines[j]
    if (/^[ \t]*$/.test(next)) continue
    if (!/^[ \t]+/.test(next)) break
    const trimmed = next.trim()
    if (!isBlockScalar && trimmed.startsWith('#')) continue
    if (!isBlockScalar && /^(?:null|~)$/i.test(trimmed)) continue
    if (trimmed.length > 0) return true
  }
  return false
}

/**
 * Validate YAML frontmatter on a knowledge-base markdown document.
 *
 * Returns an array of human-readable warning strings (empty when frontmatter is
 * present and includes non-empty `title`, `type`, and `workspace` fields).
 * Always non-blocking: callers should still save the file and surface warnings.
 */
export function validateKbFrontmatter(content: string): string[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')

  if (!/^---[ \t]*$/.test(lines[0] ?? '')) {
    return [`Missing YAML frontmatter block (expected fields: ${REQUIRED_KB_FRONTMATTER_FIELDS.join(', ')})`]
  }

  let closingLine = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closingLine = i
      break
    }
  }

  if (closingLine === -1) {
    return [`Unclosed YAML frontmatter block (missing closing "---"; expected fields: ${REQUIRED_KB_FRONTMATTER_FIELDS.join(', ')})`]
  }

  const fmLines = lines.slice(1, closingLine)
  const fields = new Map<string, boolean>()

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i]
    if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(.*)$/)
    if (!match) continue
    const key = match[1]
    const rawVal = match[2].trim()

    let nonEmpty: boolean
    if (rawVal === '') {
      nonEmpty = hasIndentedContent(fmLines, i + 1, false)
    } else if (/^[|>][+-]?\d*(?:[ \t]+#.*)?$/.test(rawVal)) {
      nonEmpty = hasIndentedContent(fmLines, i + 1, true)
    } else {
      nonEmpty = hasInlineValue(rawVal)
    }
    fields.set(key, nonEmpty)
  }

  const warnings: string[] = []
  for (const field of REQUIRED_KB_FRONTMATTER_FIELDS) {
    if (!fields.get(field)) {
      warnings.push(`Missing frontmatter field: ${field}`)
    }
  }
  return warnings
}
