import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { REACH_STATUS_LABEL, type AgentReachSummary, type ReachFix, type ReachStatus } from '@operationkit/shared'
import { api } from '../../lib/api'
import { Alert, Button, SkeletonText, StatusChip, type ChipTone } from '../ui'
import { Select } from '../ui/Select'

/* "What it can reach" (L-27 B4, obj 902853): one live answer to "what can this
   agent get to right now?".

   Five sections: Workspaces, Connected accounts, MCP tools, Workspace secrets
   and Memory folders. Each carries a status (OK / Missing / Not set), one plain
   sentence, and a link to the place where it is fixed. The server works it out
   from the same access checks a real turn runs (GET
   /api/agent-builder/agents/:slug/reach), so this panel never guesses. Secrets
   are names and counts only: no value ever reaches the browser.

   Read-only. Nothing here changes access. */

const TONE: Record<ReachStatus, ChipTone> = { ok: 'ok', missing: 'bad', not_set: 'neutral' }

export function ReachStatusChip({ status }: { status: ReachStatus }) {
  return <StatusChip tone={TONE[status]}>{REACH_STATUS_LABEL[status]}</StatusChip>
}

function errorText(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'The summary could not be loaded.'
}

export function AgentReachPanel({
  slug,
  agentName,
  version = 0,
  onOpenTab,
}: {
  slug: string
  agentName: string
  /** Bump to re-read (a save elsewhere in the drawer changed access). */
  version?: number
  /** Open another tab of the agent drawer. Without it, tab fixes are shown as text. */
  onOpenTab?: (tab: string) => void
}) {
  const [workspace, setWorkspace] = useState('')
  const [data, setData] = useState<AgentReachSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''
      const r = await api.get<AgentReachSummary>(`/agent-builder/agents/${encodeURIComponent(slug)}/reach${q}`)
      // An older server (or a proxy error page) has no summary: say so, never show a guess.
      if (!r || !Array.isArray(r.sections) || !Array.isArray(r.workspace_options)) throw new Error('The summary could not be loaded.')
      setData(r)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [slug, workspace])

  useEffect(() => { void load() }, [load, version, tick])

  const fixControl = (fix: ReachFix) => {
    if (fix.tab && onOpenTab) {
      return (
        <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab(fix.tab!)}>
          {fix.label}
        </Button>
      )
    }
    if (fix.href) {
      return (
        <Link
          to={fix.href}
          className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface-0 px-3 text-sm text-fg-0 hover:border-line-strong sm:min-h-[32px]"
        >
          {fix.label}
        </Link>
      )
    }
    return <span className="text-xs text-fg-2">{fix.label}</span>
  }

  return (
    <section aria-labelledby={`agent-reach-title-${slug}`} data-testid="agent-reach-panel" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h4 id={`agent-reach-title-${slug}`} className="font-display text-sm font-semibold text-fg-0">What it can reach</h4>
          <p className="mt-0.5 text-xs leading-relaxed text-fg-2">
            What {agentName} can get to right now, checked live when you open this tab. Nothing here changes its access.
          </p>
        </div>
        <Button variant="ghost" size="sm" className="min-h-[44px] sm:min-h-0" loading={loading && !!data} onClick={() => setTick(t => t + 1)}>
          Check again
        </Button>
      </div>

      {data && data.workspace_options.length > 1 && (
        <div className="sm:max-w-xs">
          <label htmlFor={`agent-reach-ws-${slug}`} className="text-label text-primary">Checked in workspace</label>
          <Select
            id={`agent-reach-ws-${slug}`}
            aria-label="Checked in workspace"
            value={workspace || data.workspace || ''}
            onChange={v => setWorkspace(v)}
          >
            {data.workspace_options.map(w => <option key={w.slug} value={w.slug}>{w.name}</option>)}
          </Select>
          <p className="mt-1 text-caption text-secondary">Connected accounts, MCP tools and secrets are per workspace.</p>
        </div>
      )}

      {error && <Alert tone="alarm">{error}</Alert>}
      {!data && loading && <SkeletonText lines={5} />}

      {data && (
        <ul className="flex flex-col gap-3">
          {data.sections.map(s => (
            <li key={s.key} data-testid={`reach-section-${s.key}`} data-status={s.status} className="rounded-lg border border-line bg-surface-0 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h5 className="text-sm font-semibold text-fg-0">{s.title}</h5>
                  <ReachStatusChip status={s.status} />
                </div>
                {fixControl(s.fix)}
              </div>
              <p className="mt-1 text-sm leading-relaxed text-fg-1">{s.summary}</p>
              {s.items.length > 0 && (
                <ul className="mt-2 flex flex-col divide-y divide-line">
                  {s.items.map((it, i) => (
                    <li key={`${it.label}-${i}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
                      <span className="min-w-0 break-words text-sm text-fg-0">{it.label}</span>
                      <span className="flex min-w-0 items-center gap-2">
                        {it.detail && <span className="min-w-0 break-words text-xs text-fg-2">{it.detail}</span>}
                        <ReachStatusChip status={it.status} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      {data && (
        <p className="text-xs text-fg-2">
          {data.workspace ? `Checked in ${data.workspace_options.find(w => w.slug === data.workspace)?.name ?? data.workspace}. ` : ''}
          Secrets are shown by name only. Their values never leave the server.
        </p>
      )}
    </section>
  )
}
