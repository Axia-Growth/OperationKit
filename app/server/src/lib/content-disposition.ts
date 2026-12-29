/**
 * A Content-Disposition value that is always a legal header (obj 903015).
 *
 * A header value must be ASCII: a chat attachment whose name held a narrow
 * no-break space or an accented letter made `res.set` throw
 * `ERR_INVALID_CHAR`. The plain `filename=` gets an ASCII-safe copy (quotes,
 * backslashes and control/non-ASCII characters become `_`) and the real name
 * rides in RFC 5987 `filename*=UTF-8''…`, which browsers prefer.
 */
export function attachmentDisposition(disposition: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
  let encoded: string
  try {
    // RFC 5987 attr-char excludes ' ( ) *, which encodeURIComponent leaves as is.
    encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  } catch {
    return `${disposition}; filename="${ascii}"` // a lone surrogate: the ASCII name only
  }
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
