/**
 * "A newer version is available" for a self-hosted install (obj 904177).
 *
 * Admins only. Reads GET /api/admin/update-status (read-only; the server asks
 * GitHub at most once every 6 hours). Nothing here updates anything: it shows the
 * one command a person runs on the server, and links to the update steps.
 *
 *   UpdateNotice      — the System page card (always says where the install stands)
 *   UpdateSidebarLink — one sidebar row, only while a newer version is waiting
 */
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { ArrowUpCircle } from 'lucide-react'
import { api } from '../../lib/api'
import { Alert } from '../ui/Alert'
import { CopyButton } from '../ui/CopyButton'
import { Tooltip } from '../ui/Tooltip'
import { FOCUS_RING } from '../ui/Button'
import { cn } from '../ui/cn'

export interface UpdateStatusView {
  state: 'off' | 'current' | 'behind' | 'unknown'
  message: string
  repo: string | null
  branch: string | null
  running: string | null
  latest: string | null
  latest_date: string | null
  behind_by: number
  steps_url: string | null
  changes_url: string | null
  checked_at: string | null
  update_command: string
  check_command: string
}

// One read per page load, shared by the sidebar row and the System card.
let shared: Promise<UpdateStatusView | null> | null = null
function loadUpdateStatus(): Promise<UpdateStatusView | null> {
  if (!shared) shared = api.get<UpdateStatusView>('/admin/update-status').catch(() => null)
  return shared
}
/** Test hook. */
export function __resetUpdateStatusForTests(): void { shared = null }

export function useUpdateStatus(enabled: boolean): UpdateStatusView | null {
  const [view, setView] = useState<UpdateStatusView | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    void loadUpdateStatus().then(v => { if (live) setView(v) })
    return () => { live = false }
  }, [enabled])
  return enabled ? view : null
}

/** A safe https GitHub link from the server, or null. */
function githubLink(u: string | null): string | null {
  return u && /^https:\/\/github\.com\//.test(u) ? u : null
}

function CommandLine({ command, testId }: { command: string; testId: string }) {
  return (
    <div className="mt-2 flex items-center gap-2 rounded-md border border-line-soft bg-surface-2 px-2 py-1">
      <code className="min-w-0 flex-1 select-all break-all font-mono text-xs text-fg-1" data-testid={testId}>{command}</code>
      <CopyButton value={command} label="Copy command" />
    </div>
  )
}

export function UpdateNotice({ isAdmin }: { isAdmin: boolean }) {
  const view = useUpdateStatus(isAdmin)
  if (!view || view.state === 'off') return null
  const steps = githubLink(view.steps_url)
  const changes = githubLink(view.changes_url)

  if (view.state === 'behind') {
    return (
      <section id="update" className="mt-6" data-testid="update-notice">
        <Alert tone="accent" title="A newer version is available">
          <p>{view.message}</p>
          <p className="mt-2">
            Updating is one command on your server. It backs everything up first and takes about
            10 minutes; the app restarts once, so do it when no cards are running. Nothing updates
            by itself.
          </p>
          <CommandLine command={view.update_command} testId="update-command" />
          <p className="mt-2 text-xs text-fg-2">
            To see what is new first (changes nothing): <code className="select-all font-mono">{view.check_command}</code>
          </p>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {steps && <a className="underline" href={steps} target="_blank" rel="noreferrer">How to update</a>}
            {changes && <a className="underline" href={changes} target="_blank" rel="noreferrer">What changed</a>}
          </p>
        </Alert>
      </section>
    )
  }
  return (
    <section id="update" className="mt-6 text-sm text-fg-2" data-testid="update-notice">
      <p>
        {view.state === 'current' ? 'You are running the newest version.' : view.message}
        {steps && <> <a className="underline" href={steps} target="_blank" rel="noreferrer">How updates work</a></>}
      </p>
    </section>
  )
}

export function UpdateSidebarLink({
  enabled,
  collapsed,
  href,
  onClick,
}: {
  enabled: boolean
  collapsed: boolean
  href: string
  onClick: (e: ReactMouseEvent<HTMLAnchorElement>) => void
}) {
  const view = useUpdateStatus(enabled)
  if (!view || view.state !== 'behind') return null
  const label = 'Update available'
  const link = (
    <a
      href={`${href}#update`}
      onClick={onClick}
      aria-label={collapsed ? label : undefined}
      data-testid="sidebar-update"
      className={cn(
        'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label text-accent-hover transition-colors duration-fast hover:bg-hover',
        collapsed && 'justify-center',
        FOCUS_RING,
      )}
    >
      <ArrowUpCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
      {!collapsed && <span className="flex-1 text-left">{label}</span>}
    </a>
  )
  return collapsed ? <Tooltip content={label} side="right" type="description" delay={300}>{link}</Tooltip> : link
}
