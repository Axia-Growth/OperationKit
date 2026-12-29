import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { NEEDS_YOU_PART_LABELS, type NeedsYouPart, type NeedsYouRow } from '@operationkit/shared'
import { Modal } from '../ui/Modal'
import { loopRoute, needsYouDecisionRoute } from '../../lib/routes'
import { fetchNeedsYouPartRows } from './useNeedsYouTotal'

/**
 * obj 904952 — the filtered list behind one of the three Needs-you parts.
 * Opened from the sidebar badge, the Board header, the Goals page or
 * Notifications; every one of them opens the SAME modal over the SAME rows
 * the count call itself returned, so the list's length is always exactly the
 * number the caller showed (acceptance c3).
 */
export function rowHref(row: NeedsYouRow): string {
  if (row.kind === 'decision') return needsYouDecisionRoute(row.id)
  if (row.kind === 'goal' || row.kind === 'blocked_goal') return row.loop_id != null ? loopRoute(row.loop_id) : '#'
  // access, blocked_card, card: the card page.
  return row.objective_id != null ? `/o/${row.objective_id}` : '#'
}

export function NeedsYouPartListModal({
  part,
  workspace,
  onClose,
}: {
  part: NeedsYouPart
  workspace?: string | null
  onClose: () => void
}) {
  const [rows, setRows] = useState<NeedsYouRow[] | null>(null)
  const [error, setError] = useState(false)
  const titleId = `needs-you-part-${part}-title`

  useEffect(() => {
    let cancelled = false
    setRows(null)
    setError(false)
    fetchNeedsYouPartRows(part, workspace)
      .then(r => { if (!cancelled) setRows(r) })
      .catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [part, workspace])

  return (
    <Modal open onClose={onClose} labelledBy={titleId} size="sm">
      <div className="flex flex-col gap-3 p-4">
        <h2 id={titleId} className="text-heading text-primary">{NEEDS_YOU_PART_LABELS[part]}</h2>
        {error && <p className="text-body-sm text-secondary">Could not load the list.</p>}
        {!error && rows === null && <p className="text-body-sm text-secondary">Loading…</p>}
        {!error && rows !== null && rows.length === 0 && (
          <p className="text-body-sm text-secondary">Nothing here right now.</p>
        )}
        {!error && rows !== null && rows.length > 0 && (
          <ul data-testid={`needs-you-part-list-${part}`} className="flex flex-col gap-1">
            {rows.map(row => (
              <li key={row.key}>
                <Link
                  to={rowHref(row)}
                  onClick={onClose}
                  className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-body-sm text-primary hover:bg-hover"
                >
                  <span className="truncate font-medium">{row.title}</span>
                  <span className="truncate text-caption text-tertiary">{row.note}{row.workspace ? ` · ${row.workspace}` : ''}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  )
}
