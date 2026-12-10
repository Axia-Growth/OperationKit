import { execFileSync } from 'child_process'
import path from 'path'
import zlib from 'zlib'
import { readZip } from './zip.js'

/**
 * Document → plain-text/markdown extraction for the document-ingest starter
 * pack (obj 719936).
 *
 * Zero dependencies on purpose: Excel/Word are ZIP+XML (see zip.ts), CSV and
 * transcripts are text, and PDF text is pulled from the content streams with
 * zlib. Everything runs on the client's own server — no file content leaves
 * the box during extraction. `pdftotext` (poppler) is used when installed
 * because it handles exotic font encodings better; otherwise the built-in
 * reader covers ordinary text PDFs (Word/Google/LibreOffice exports).
 *
 * The output is faithful, not clever: every sheet, header row and cell value
 * is kept as found (messy column names included). Making sense of it is the
 * ingest agent's job, and it needs the raw shape to cite the source.
 */

export type DocKind = 'spreadsheet' | 'csv' | 'pdf' | 'word' | 'text'

export interface Extracted {
  kind: DocKind
  /** Markdown rendering of the document content. */
  markdown: string
  /** Sheet names (spreadsheets) — useful for "which tab said this". */
  sheets?: string[]
  pages?: number
  /** Non-fatal notes for the reader, e.g. "PDF had no extractable text". */
  warnings: string[]
}

export const SUPPORTED_EXTENSIONS = ['.xlsx', '.xlsm', '.csv', '.tsv', '.pdf', '.docx', '.txt', '.md', '.vtt', '.srt'] as const

export function kindForFile(name: string): DocKind | null {
  const ext = path.extname(name).toLowerCase()
  if (ext === '.xlsx' || ext === '.xlsm') return 'spreadsheet'
  if (ext === '.csv' || ext === '.tsv') return 'csv'
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'word'
  if (ext === '.txt' || ext === '.md' || ext === '.vtt' || ext === '.srt') return 'text'
  return null
}

export class UnsupportedFileError extends Error {}

/** Cap the rows rendered per sheet so one huge export cannot blow up a prompt. */
const MAX_ROWS_PER_SHEET = 2000

export function extractDocument(name: string, buf: Buffer): Extracted {
  const kind = kindForFile(name)
  if (!kind) {
    throw new UnsupportedFileError(
      `Can't read "${path.extname(name) || name}" files yet. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}. ` +
      `Old .xls/.doc files: open them and "Save As" .xlsx/.docx first.`,
    )
  }
  switch (kind) {
    case 'spreadsheet': return extractXlsx(buf)
    case 'csv': return extractCsv(buf, path.extname(name).toLowerCase() === '.tsv' ? '\t' : undefined)
    case 'pdf': return extractPdf(buf)
    case 'word': return extractDocx(buf)
    case 'text': return extractText(name, buf)
  }
}

// ── XML helpers (OOXML is regular enough for targeted regexes) ───────────────

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&'
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'quot') return '"'
    if (e === 'apos') return "'"
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : ''
  })
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`))
  return m ? decodeXmlEntities(m[1]) : undefined
}

/** Concatenate every <t>…</t> (or <w:t>) run inside a fragment. */
function textRuns(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g')
  let out = ''
  for (const m of xml.matchAll(re)) out += decodeXmlEntities(m[1])
  return out
}

/**
 * Excel stores furigana (phonetic guides) for text typed with a Japanese IME as
 * <rPh> runs next to the real text. They are reading aids, not cell content.
 */
function stripPhonetic(xml: string): string {
  return xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
}

/**
 * One markdown table cell: newlines become spaces, and `\` and `|` get a
 * backslash in ONE pass, so a cell ending in `\` can no longer turn the `\|`
 * after it into an escaped backslash plus a live column break (CodeQL
 * js/incomplete-sanitization). Markdown renders `\\` as `\`, so the table reads
 * the same.
 */
export function mdCell(v: string): string {
  return v.replace(/\r?\n/g, ' ').replace(/[\\|]/g, '\\$&').trim()
}

function mdTable(rows: string[][]): string {
  if (!rows.length) return '_(empty)_'
  const width = Math.max(...rows.map(r => r.length))
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => mdCell(r[i] ?? ''))
  const [head, ...body] = rows
  const lines = [`| ${pad(head).join(' | ')} |`, `|${' --- |'.repeat(width)}`]
  for (const r of body) lines.push(`| ${pad(r).join(' | ')} |`)
  return lines.join('\n')
}

// ── Excel (.xlsx) ────────────────────────────────────────────────────────────

/** Built-in Excel number formats that are dates. */
const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 22, 27, 30, 36, 45, 46, 47, 50, 57])

function colIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? 'A'
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** Days between each Excel date system's day 0 and the Unix epoch (1970-01-01). */
const EXCEL_1900_UNIX_OFFSET = 25569 // serial 25569 = 1970-01-01 (1900 system, leap-bug included)
const EXCEL_1904_UNIX_OFFSET = 24107 // serial 0 = 1904-01-01 (1904 system)

/** Excel serial date → YYYY-MM-DD. `date1904` selects the workbook's 1904 date system. */
export function excelSerialToIso(serial: number, date1904 = false): string {
  const offset = date1904 ? EXCEL_1904_UNIX_OFFSET : EXCEL_1900_UNIX_OFFSET
  const ms = Math.round((serial - offset) * 86400 * 1000)
  return new Date(ms).toISOString().slice(0, 10)
}

/** Whether workbook.xml's `<workbookPr date1904="1|true">` puts the workbook on the 1904 date system. */
export function workbookUsesDate1904(workbookXml: string): boolean {
  const pr = workbookXml.match(/<(?:\w+:)?workbookPr\b[^>]*>/)?.[0]
  const v = pr ? attr(pr, 'date1904')?.trim().toLowerCase() : undefined
  return v === '1' || v === 'true'
}

function resolveZipPath(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = base.split('/').slice(0, -1)
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.') parts.push(seg)
  }
  return parts.join('/')
}

export function extractXlsx(buf: Buffer): Extracted {
  const zip = readZip(buf)
  const get = (p: string) => zip.get(p)?.toString('utf8')
  const workbook = get('xl/workbook.xml')
  if (!workbook) throw new UnsupportedFileError('This file is not an Excel workbook (no xl/workbook.xml).')

  const date1904 = workbookUsesDate1904(workbook)

  const shared: string[] = []
  const sst = get('xl/sharedStrings.xml')
  if (sst) for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textRuns(stripPhonetic(m[1]), 't'))

  // Which style indexes are dates: cellXfs[i].numFmtId → built-in or custom date format.
  const dateStyles = new Set<number>()
  const styles = get('xl/styles.xml')
  if (styles) {
    const customDate = new Set<number>()
    for (const m of styles.matchAll(/<numFmt\s[^>]*>/g)) {
      const id = Number(attr(m[0], 'numFmtId'))
      const code = (attr(m[0], 'formatCode') ?? '').replace(/"[^"]*"|\[[^\]]*\]/g, '').toLowerCase()
      if (/[dy]/.test(code) || /m{1,4}.*[dy]|[dy].*m/.test(code)) customDate.add(id)
    }
    const xfs = styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? ''
    let i = 0
    for (const m of xfs.matchAll(/<xf\s[^>]*?\/?>/g)) {
      const id = Number(attr(m[0], 'numFmtId') ?? 0)
      if (BUILTIN_DATE_FMTS.has(id) || customDate.has(id)) dateStyles.add(i)
      i++
    }
  }

  const rels = new Map<string, string>()
  for (const m of (get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attr(m[0], 'Id')
    const target = attr(m[0], 'Target')
    if (id && target) rels.set(id, resolveZipPath('xl/workbook.xml', target))
  }

  const sheets: string[] = []
  const sections: string[] = []
  const warnings: string[] = []
  for (const m of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    const name = attr(m[0], 'name') ?? `Sheet${sheets.length + 1}`
    const rid = attr(m[0], 'r:id')
    const xml = rid ? get(rels.get(rid) ?? '') : undefined
    sheets.push(name)
    if (!xml) { sections.push(`## Sheet: ${name}\n\n_(could not read this sheet)_`); continue }

    const rows: string[][] = []
    let truncated = 0
    for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const row: string[] = []
      for (const cm of (rm[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const head = cm[1]
        const body = cm[2] ?? ''
        const ref = attr(head, 'r')
        const t = attr(head, 't')
        const s = Number(attr(head, 's') ?? -1)
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1]
        let val = ''
        if (t === 's') val = shared[Number(v)] ?? ''
        else if (t === 'inlineStr') val = textRuns(stripPhonetic(body), 't')
        else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE'
        else if (v !== undefined) {
          val = decodeXmlEntities(v)
          const num = Number(val)
          if (t !== 'str' && t !== 'e' && dateStyles.has(s) && Number.isFinite(num)) val = excelSerialToIso(num, date1904)
        }
        const idx = ref ? colIndex(ref) : row.length
        while (row.length < idx) row.push('')
        row[idx] = val
      }
      if (row.every(c => c.trim() === '')) continue
      if (rows.length >= MAX_ROWS_PER_SHEET) { truncated++; continue }
      rows.push(row)
    }
    if (truncated) warnings.push(`Sheet "${name}": showing first ${MAX_ROWS_PER_SHEET} rows, ${truncated} more not shown.`)
    sections.push(`## Sheet: ${name}\n\n${rows.length} non-empty row(s).\n\n${mdTable(rows)}`)
  }
  return { kind: 'spreadsheet', sheets, markdown: sections.join('\n\n'), warnings }
}

// ── CSV / TSV ────────────────────────────────────────────────────────────────

export function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === delim) { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell); cell = ''
      rows.push(row); row = []
    } else cell += ch
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows.filter(r => r.some(c => c.trim() !== ''))
}

function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le')
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le')
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
  } catch {
    return new TextDecoder('windows-1252').decode(buf)
  }
}

export function sniffDelimiter(text: string): string {
  const candidates = [',', ';', '\t', '|']
  const counts = new Map<string, number>(candidates.map(c => [c, 0]))
  let quoted = false
  for (const ch of text.slice(0, 8192)) {
    if (ch === '"') quoted = !quoted
    else if (!quoted && (ch === '\n' || ch === '\r')) {
      if ([...counts.values()].some(n => n > 0)) break
    } else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1)
  }
  let best = ','
  for (const c of candidates) if (counts.get(c)! > counts.get(best)!) best = c
  return best
}

export function extractCsv(buf: Buffer, delim?: string): Extracted {
  const text = decodeText(buf)
  const rows = parseDelimited(text, delim ?? sniffDelimiter(text))
  const warnings: string[] = []
  const shown = rows.slice(0, MAX_ROWS_PER_SHEET)
  if (rows.length > shown.length) warnings.push(`Showing first ${MAX_ROWS_PER_SHEET} rows, ${rows.length - shown.length} more not shown.`)
  return { kind: 'csv', markdown: `${rows.length} non-empty row(s).\n\n${mdTable(shown)}`, warnings }
}

// ── Word (.docx) ─────────────────────────────────────────────────────────────

function docxParagraph(p: string): string {
  // Tabs and breaks inside a run become spaces/newlines; text lives in <w:t>.
  const text = decodeXmlEntities(
    p.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n')
      .replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g, '\u0000$1\u0001')
      // eslint-disable-next-line no-control-regex -- intentional: \u0000/\u0001 delimit text runs
      .replace(/[^\u0000\u0001]*?(?:\u0000([\s\S]*?)\u0001|$)/g, (_, t) => t ?? '')
  ).replace(/[\t ]+/g, ' ').trim()
  if (!text) return ''
  const style = p.match(/<w:pStyle w:val="([^"]+)"/)?.[1] ?? ''
  const h = style.match(/^(?:Heading|heading)\s?(\d)$/)?.[1] ?? (/^Title$/i.test(style) ? '1' : undefined)
  if (h) return `${'#'.repeat(Math.min(6, Number(h) + 1))} ${text}`
  if (/<w:numPr>/.test(p) || /List/i.test(style)) return `- ${text}`
  return text
}

export function extractDocx(buf: Buffer): Extracted {
  const zip = readZip(buf)
  const doc = zip.get('word/document.xml')?.toString('utf8')
  if (!doc) throw new UnsupportedFileError('This file is not a Word document (no word/document.xml).')
  const body = doc.match(/<w:body>([\s\S]*)<\/w:body>/)?.[1] ?? doc
  const blocks: string[] = []
  // Walk top-level tables and paragraphs in document order.
  for (const m of body.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>|<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g)) {
    if (m[1] !== undefined) {
      const rows: string[][] = []
      for (const tr of m[1].matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells: string[] = []
        for (const tc of tr[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          cells.push([...tc[1].matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g)].map(pm => docxParagraph(pm[1] ?? '')).filter(Boolean).join(' / '))
        }
        rows.push(cells)
      }
      blocks.push(mdTable(rows))
    } else {
      const para = docxParagraph(m[2] ?? '')
      if (para) blocks.push(para)
    }
  }
  return { kind: 'word', markdown: blocks.join('\n\n'), warnings: [] }
}

// ── PDF ──────────────────────────────────────────────────────────────────────

/**
 * Too little text to be "readable": no run of three letters in any script
 * (Cyrillic, CJK, Arabic… count; combining marks may sit inside the run, as in
 * Devanagari). Used per page and for the whole document.
 */
function isPageEmpty(text: string): boolean {
  return !text.trim() || !/\p{L}[\p{L}\p{M}]{2,}/u.test(text)
}

/** Collapse consecutive page numbers into ranges, e.g. [2,3,4,9] -> [{label:'2-4',count:3},{label:'9',count:1}]. */
function toPageRanges(nums: number[]): { label: string; count: number }[] {
  const out: { label: string; count: number }[] = []
  let i = 0
  while (i < nums.length) {
    let j = i
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++
    out.push({ label: i === j ? `${nums[i]}` : `${nums[i]}-${nums[j]}`, count: j - i + 1 })
    i = j + 1
  }
  return out
}

function joinWithAnd(items: string[]): string {
  if (items.length <= 1) return items.join('')
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** One short warning naming the empty pages, capped so it stays one line even for many pages. */
function pageWarning(pageNums: number[]): string {
  if (pageNums.length === 1) {
    return `Page ${pageNums[0]} has no readable text. It may be a scanned image.`
  }
  const ranges = toPageRanges(pageNums)
  const MAX_GROUPS = 3
  const shown = ranges.slice(0, MAX_GROUPS)
  const shownCount = shown.reduce((s, r) => s + r.count, 0)
  const remaining = pageNums.length - shownCount
  const items = shown.map(r => r.label)
  if (remaining > 0) items.push(`${remaining} more`)
  return `Pages ${joinWithAnd(items)} have no readable text. They may be scanned images.`
}

function pdftotextAvailable(): boolean {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch {
    return false
  }
}

function decodePdfLiteral(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_, e: string) => {
    if (e === 'n') return '\n'
    if (e === 'r') return '\r'
    if (e === 't') return '\t'
    if (e === 'b' || e === 'f') return ''
    if (e === '(' || e === ')' || e === '\\') return e
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8))
    return '' // escaped line break = continuation
  })
}

function decodePdfHex(h: string): string {
  const clean = h.replace(/\s+/g, '')
  const bytes = Buffer.from(clean.length % 2 ? clean + '0' : clean, 'hex')
  // UTF-16BE with BOM, otherwise single-byte.
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return bytes.subarray(2).swap16().toString('utf16le')
  return bytes.toString('latin1')
}

/** Pull text out of one decoded content stream (BT … ET text objects). */
export function pdfContentToText(content: string): string {
  let out = ''
  const tokenRe = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|\[[^\]]*\]|-?\d*\.?\d+|\/[^\s/<>[\]()]+|[A-Za-z'"*]+/g
  const stack: string[] = []
  for (const m of content.matchAll(tokenRe)) {
    const tok = m[0]
    if (/^[A-Za-z'"*]+$/.test(tok) && !tok.startsWith('/')) {
      switch (tok) {
        case 'Tj': case "'": case '"': {
          const s = stack[stack.length - 1] ?? ''
          if (tok !== 'Tj') out += '\n'
          out += s
          break
        }
        case 'TJ': {
          const arr = stack[stack.length - 1] ?? ''
          for (const part of arr.matchAll(/\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|-?\d*\.?\d+/g)) {
            const p = part[0]
            if (p.startsWith('(')) out += decodePdfLiteral(p.slice(1, -1))
            else if (p.startsWith('<')) out += decodePdfHex(p.slice(1, -1))
            else if (Number(p) < -200) out += ' ' // big negative kern = word gap
          }
          break
        }
        case 'Td': case 'TD': {
          const ty = Number(stack[stack.length - 1])
          out += ty !== 0 ? '\n' : ' '
          break
        }
        case 'T*': case 'Tm': out += '\n'; break
        case 'ET': out += '\n'; break
      }
      stack.length = 0
      continue
    }
    if (tok.startsWith('(')) stack.push(decodePdfLiteral(tok.slice(1, -1)))
    else if (tok.startsWith('<')) stack.push(decodePdfHex(tok.slice(1, -1)))
    else stack.push(tok)
  }
  return out
}

export function extractPdfBuiltin(buf: Buffer): { text: string; pages: number; warnings: string[] } {
  const raw = buf.toString('latin1')
  const pages = (raw.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length
  const parts: string[] = []
  let readableStreams = 0
  const streamRe = /<<((?:[^<>]|<<(?:[^<>]|<<[^<>]*>>)*>>|<[^<>]*>)*)>>\s*stream\r?\n/g
  for (const m of raw.matchAll(streamRe)) {
    const dict = m[1]
    if (/\/Subtype\s*\/(Image|XML)|\/Type\s*\/(XObject|Metadata|XRef|ObjStm)|\/Length1|\/FontFile/.test(dict)) continue
    const start = (m.index ?? 0) + m[0].length
    const lenMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/)
    const end = lenMatch ? start + Number(lenMatch[1]) : raw.indexOf('endstream', start)
    if (end <= start) continue
    let data = buf.subarray(start, end)
    if (/\/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data) } catch {
        try { data = zlib.inflateRawSync(data.subarray(2)) } catch { continue }
      }
    } else if (/\/Filter/.test(dict)) continue // other filters (DCT, LZW…) aren't text
    const text = pdfContentToText(data.toString('latin1'))
    if (text.trim()) {
      parts.push(text)
      if (!isPageEmpty(text)) readableStreams++
    }
  }
  const text = parts.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  // We don't know WHICH pages are image-only here (a content stream isn't reliably
  // 1:1 with a /Type /Page), so this is a general heads-up, not named page numbers.
  const warnings = text.trim() && pages > readableStreams
    ? ['Some pages may be scanned images with no readable text.']
    : []
  return { text, pages, warnings }
}

export function extractPdf(buf: Buffer): Extracted {
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new UnsupportedFileError('This file is not a PDF.')
  const warnings: string[] = []
  let text = ''
  let pages = 0
  if (pdftotextAvailable()) {
    try {
      const raw = execFileSync('pdftotext', ['-layout', '-q', '-', '-'], { input: buf, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }).toString('utf8')
      const pageTexts = raw.split('\f')
      if (pageTexts.length && pageTexts[pageTexts.length - 1].trim() === '') pageTexts.pop()
      pages = pageTexts.length
      const emptyPages = pageTexts.flatMap((t, i) => isPageEmpty(t) ? [i + 1] : [])
      if (emptyPages.length > 0 && emptyPages.length < pageTexts.length) {
        warnings.push(pageWarning(emptyPages))
      }
      text = pageTexts.join('\n\n').trim()
    } catch { text = '' }
  }
  if (!text) {
    const r = extractPdfBuiltin(buf)
    text = r.text
    pages = r.pages
    warnings.push(...r.warnings)
  }
  if (isPageEmpty(text)) {
    warnings.push('No readable text found in this PDF. It may be a scanned image — ask for the original document or an OCR\'d copy.')
    text = ''
  }
  return { kind: 'pdf', markdown: text, pages, warnings }
}

// ── Transcripts and plain text ───────────────────────────────────────────────

/**
 * Remove WebVTT cue tags (`<c>`, `<i>`, `</b>`, `<00:01.000>` …) from one line,
 * repeated until nothing changes: a single pass let a nested fragment such as
 * `<scr<b>ipt>` re-form a tag once the inner one was cut (CodeQL
 * js/incomplete-multi-character-sanitization). A line whose tags do not nest
 * comes out exactly as one pass made it.
 */
export function stripCueTags(line: string): string {
  let out = line
  let before: string
  do {
    before = out
    out = out.replace(/<\/?[^>]+>/g, '')
  } while (out !== before)
  return out
}

export function extractText(name: string, buf: Buffer): Extracted {
  let text = decodeText(buf)
  const ext = path.extname(name).toLowerCase()
  if (ext === '.vtt' || ext === '.srt') {
    // Drop cue numbers, timestamps and the WEBVTT header; keep speaker lines.
    text = text
      .split(/\r?\n/)
      .filter(l => !/^(WEBVTT|NOTE\b|\d+$|\d{1,2}:\d{2}(:\d{2})?[.,]\d{3}\s*-->)/.test(l.trim()))
      .map(l => stripCueTags(l.replace(/<v\s+([^>]+)>/g, '$1: ')))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
  }
  return { kind: 'text', markdown: text.trim(), warnings: [] }
}
