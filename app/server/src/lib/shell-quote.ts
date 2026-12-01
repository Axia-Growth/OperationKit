/**
 * Quote one value for a POSIX shell so it arrives byte-for-byte unchanged.
 *
 * Inside single quotes nothing is special except the quote itself, so a value
 * is wrapped in single quotes and every embedded `'` becomes `'\''` (close the
 * quote, an escaped quote, reopen). Double quotes are not safe for this: bash
 * still expands `$VAR`, `$(...)` and backticks inside them, and a JSON-encoded
 * `\n` stays a literal backslash-n (upstream issue #160).
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
