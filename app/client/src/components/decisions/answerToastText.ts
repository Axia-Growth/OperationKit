/**
 * obj 904886: a decision's answered confirmation is one short line, at most
 * this many characters. It names the CHOSEN option only, never the decision's
 * question or the server's outcome text (those stay in Recent decisions and
 * the card thread). Operator: "notification should be smaller it doesnt have to
 * show the full decision".
 */
export const TOAST_TITLE_MAX = 44

/** One line, cut cleanly at TOAST_TITLE_MAX with an ellipsis. */
export function clipToastTitle(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > TOAST_TITLE_MAX ? `${t.slice(0, TOAST_TITLE_MAX - 1).trimEnd()}…` : t
}
