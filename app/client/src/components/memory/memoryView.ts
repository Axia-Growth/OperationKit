/* Pure helpers for the Memory page (obj 902314, Calm redesign 6/9): the
   folder "tag" of a note, a short plain-text excerpt of a note, a friendly
   date, and which notes a "Viewing as" role cannot open / which are restricted. */
import { isRestricted, noteAccess, topFolder, type MemoryRole } from '../../../../shared/memory-access'

/** The tag a note carries today: its top-level folder ("#decisions"), or "#top level". */
export function folderTag(relOrFolder: string, isFolder = false): string {
  const f = isFolder ? relOrFolder : topFolder(relOrFolder)
  return f ? `#${f}` : '#top level'
}

/**
 * Remove HTML comments, including one left open at the end and one that only
 * appears once an inner comment is cut (`<!<!-- -->-- x -->`). A single regex
 * pass left that second kind behind (CodeQL js/incomplete-multi-character-sanitization,
 * obj 902541), so this repeats until no `<!--` is left.
 */
export function stripHtmlComments(input: string): string {
  let s = input
  for (;;) {
    const open = s.indexOf('<!--')
    if (open < 0) return s
    const close = s.indexOf('-->', open + 4)
    s = close < 0 ? s.slice(0, open) : s.slice(0, open) + s.slice(close + 3)
  }
}

/**
 * A note's first paragraph as plain text, for the details panel: no
 * frontmatter, headings, code, images, link syntax or emphasis marks. Cut at
 * `max` characters on a word.
 */
export function noteExcerpt(markdown: string, max = 280): string {
  let s = markdown.replace(/\r\n/g, '\n')
  s = s.replace(/^---\n[\s\S]*?\n---\n?/, '')
  s = s.replace(/```[\s\S]*?```/g, '')
  s = stripHtmlComments(s)
  const para = s
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .find(p => p && !/^#{1,6}\s/.test(p) && !/^(\||[-*_]{3,}$)/.test(p))
  if (!para) return ''
  const text = para
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, (_m, t: string) => t.split('/').pop() ?? t)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const sp = cut.lastIndexOf(' ')
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:]+$/, '')}…`
}

const DAY = 86_400_000
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * "Today", "Yesterday", a weekday within the last week, else "Dec 4" (this
 * year) or "Dec 4, 2025". A note's date is usually a plain YYYY-MM-DD from its
 * frontmatter, read as that calendar day. '' for nothing / not a date.
 */
export function friendlyDate(value: string | null | undefined, now: Date = new Date()): string {
  if (!value) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((day(now) - day(d)) / DAY)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Yesterday'
  if (diff > 1 && diff < 7) return WEEKDAYS[d.getDay()]
  const md = `${MONTHS[d.getMonth()]} ${d.getDate()}`
  return d.getFullYear() === now.getFullYear() ? md : `${md}, ${d.getFullYear()}`
}

/** The notes `role` cannot open (null for no role / a role that reaches everything): left out of the graph. */
export function hiddenFor(rels: readonly string[], role: MemoryRole | null | undefined): Set<string> | null {
  if (!role) return null
  if (role.grants.some(g => g.prefix === '')) return null
  const out = new Set<string>()
  for (const rel of rels) if (noteAccess(rel, role.grants) === 'none') out.add(rel)
  return out
}

/** The notes some role here cannot open: drawn dashed. */
export function restrictedOf(rels: readonly string[], roles: readonly MemoryRole[]): Set<string> {
  const out = new Set<string>()
  if (!roles.length) return out
  for (const rel of rels) if (isRestricted(rel, roles)) out.add(rel)
  return out
}
