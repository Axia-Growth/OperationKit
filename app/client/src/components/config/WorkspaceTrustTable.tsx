/**
 * Workspace trust table (obj 904922): one view of what each agent may do
 * without asking, on the workspace detail card. Every level is worked out by
 * the server from the settings that already exist; choosing a level changes
 * that setting through its own route-side function, so its checks and audit
 * rows apply. Nothing is stored for this table.
 */
import { useCallback, useEffect, useState } from 'react'
import {
  DELEGATION_MAX_DAYS,
  TRUST_LEVEL_LABELS,
  trustRank,
  type TrustCell,
  type TrustLevel,
  type TrustTableView,
} from '@operationkit/shared'
import { api, requestErrorMessage } from '../../lib/api'
import { Alert, SettingsSection, Skeleton, cn } from '../ui'

const LEVEL_CLASS: Record<TrustLevel, string> = {
  never: 'border-danger/30 bg-danger/10 text-danger',
  ask: 'border-line bg-surface-1 text-fg-1',
  tell_after: 'border-warning/30 bg-warning/10 text-warning',
  silent: 'border-success/30 bg-success/10 text-success',
}

const GRANT_DAYS = Math.min(30, DELEGATION_MAX_DAYS)

/** What a change does to the real setting, in plain words, before the person confirms. */
export function trustChangeConfirmText(botName: string, rowLabel: string, row: string, cell: TrustCell, to: TrustLevel): string {
  const raising = trustRank(to) > trustRank(cell.level)
  if (to === 'silent') return `Accept the trust proposal: ${botName} handles "${rowLabel}" asks without asking you.`
  if (raising && row === 'merge') {
    return `Give ${botName} a merge grant with "Merge without asking me each time" for ${GRANT_DAYS} days. It merges its own passed cards and tells you after.`
  }
  if (raising) return `Turn on Full Auto for ${botName} in this workspace. Every day-to-day row for ${botName} moves to Tell me after.`
  if (cell.level === 'silent' && to === 'tell_after') return `Close the trust gate: ${botName} goes back to telling you after for "${rowLabel}".`
  if (row === 'merge' || row === 'deploy') return `End ${botName}'s ${row} grants in this workspace. It asks you each time again.`
  if (cell.votes.some(v => v.source === 'full_auto')) return `Turn off Full Auto for ${botName} in this workspace. Every day-to-day row for ${botName} goes back to Ask.`
  return `Close the trust gate: ${botName} asks you again for "${rowLabel}".`
}

function isView(v: unknown): v is TrustTableView {
  const t = v as Partial<TrustTableView> | null | undefined
  return !!t && Array.isArray(t.rows) && Array.isArray(t.bots)
}

export function WorkspaceTrustTable({ slug }: { slug: string }) {
  const [view, setView] = useState<TrustTableView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // An answer that is not a trust table (an older server) hides the section instead of breaking the card.
  const [hidden, setHidden] = useState(false)

  const load = useCallback(() => {
    api
      .get<TrustTableView>(`/admin/trust-table/${encodeURIComponent(slug)}`)
      .then(v => { setView(isView(v) ? v : null); setHidden(!isView(v)); setError(null) })
      .catch(e => setError(requestErrorMessage(e, 'Could not load the trust table')))
  }, [slug])
  useEffect(() => { load() }, [load])

  const change = (botSlug: string, botName: string, row: string, rowLabel: string, cell: TrustCell, to: TrustLevel) => {
    if (to === cell.level) return
    if (!window.confirm(trustChangeConfirmText(botName, rowLabel, row, cell, to))) return
    const key = `${botSlug}/${row}`
    setBusy(key)
    const body: { level: TrustLevel; expires_at?: string } = { level: to }
    if (row === 'merge' && to === 'tell_after') body.expires_at = new Date(Date.now() + GRANT_DAYS * 86_400_000).toISOString()
    api
      .put<{ table: TrustTableView }>(`/admin/trust-table/${encodeURIComponent(slug)}/bots/${encodeURIComponent(botSlug)}/cells/${encodeURIComponent(row)}`, body)
      .then(r => { if (isView(r?.table)) setView(r.table); else load(); setError(null) })
      .catch(e => { setError(requestErrorMessage(e, 'That change was refused')); load() })
      .finally(() => setBusy(null))
  }

  const reasons = view
    ? view.rows
        .map(r => ({ label: r.label, reason: view.bots.map(b => b.cells[r.key]?.reason).find(Boolean) ?? null }))
        .filter((r): r is { label: string; reason: string } => !!r.reason)
    : []

  if (hidden) return null
  return (
    <SettingsSection
      title="Trust table"
      level={3}
      description="What each agent may do here without asking. Worked out from Full Auto, the autonomy level, trust gates, approval grants and saved answers. Changing a level changes that setting."
    >
      {error && <Alert tone="alarm" title={error} className="mb-2" />}
      {!view && !error && <Skeleton className="h-24 w-full" />}
      {view && view.bots.length === 0 && <p className="text-sm text-fg-2">No agent may work in this workspace yet.</p>}
      {view && view.bots.length > 0 && (
        <>
          <div className="overflow-x-auto rounded-md border border-line" data-testid="trust-table">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-surface-1 text-left text-xs text-fg-2">
                  <th scope="col" className="sticky left-0 z-10 bg-surface-1 px-3 py-2 font-medium">Action</th>
                  {view.bots.map(b => (
                    <th key={b.slug} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{b.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {view.rows.map(r => (
                  <tr key={r.key} className="border-t border-line">
                    <th scope="row" className="sticky left-0 z-10 bg-surface-0 px-3 py-2 text-left font-normal text-fg-0">{r.label}</th>
                    {view.bots.map(b => {
                      const cell = b.cells[r.key]
                      const editable = view.can_manage && cell.can_set.length > 0
                      const label = `${r.label}, ${b.name}`
                      return (
                        <td key={b.slug} className="px-3 py-2" data-testid={`trust-cell-${b.slug}-${r.key}`} data-level={cell.level}>
                          {editable ? (
                            <select
                              aria-label={label}
                              value={cell.level}
                              disabled={busy === `${b.slug}/${r.key}`}
                              onChange={e => change(b.slug, b.name, r.key, r.label, cell, e.target.value as TrustLevel)}
                              className={cn('min-h-[36px] rounded-md border px-2 py-1 text-xs font-medium', LEVEL_CLASS[cell.level])}
                            >
                              {[cell.level, ...cell.can_set].map(l => (
                                <option key={l} value={l}>{TRUST_LEVEL_LABELS[l]}</option>
                              ))}
                            </select>
                          ) : (
                            <span
                              aria-label={`${label}: ${TRUST_LEVEL_LABELS[cell.level]}${cell.reason ? `. ${cell.reason}` : ''}`}
                              title={cell.reason ?? undefined}
                              className={cn('inline-block whitespace-nowrap rounded-md border px-2 py-1 text-xs font-medium', LEVEL_CLASS[cell.level])}
                            >
                              {TRUST_LEVEL_LABELS[cell.level]}
                            </span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!view.can_manage && <p className="mt-2 text-xs text-fg-2">Only an admin signed in to the app can change a level.</p>}
          {reasons.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-fg-2" data-testid="trust-table-reasons">
              {reasons.map(r => (
                <li key={r.label}><span className="font-medium text-fg-1">{r.label}:</span> {r.reason}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </SettingsSection>
  )
}
