import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle, CheckCircle2, ChevronRight, CircleSlash, Clock, ExternalLink, History, Loader2, PauseCircle, Workflow, X, XCircle,
} from 'lucide-react'
import type { FlowRunDetailResponse, FlowRunSummary, FlowStepSummary } from '../../../../shared/flow/api'
import type {
  JobExecutionDetailResponse, JobExecutionLogEntry, JobExecutionStatus, JobExecutionSummary, JobExecutionsResponse,
} from '../../../../shared/job-executions'
import { fetchFlowRun } from '../../hooks/useFlows'
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox'
import { Alert, Badge, Button, EmptyState, IconButton, Modal, Skeleton, SkeletonText, cn } from '../ui'
import { formatCost, formatDateTime, formatDuration, friendlyError, humanize } from '../../lib/format'
import { SegmentedControl } from '../ui/SegmentedControl'
import { WorkflowMap } from '../workflow-map/WorkflowMap'
import { routineToWorkflowMap, type RoutineMapInput } from '../../lib/workflow-map'

/**
 * Jobs → Executions (obj 900676) — every recorded run of a routine or workflow, and
 * the log of the one you click, in the style of n8n's executions view: the run list
 * on the left, what happened in the selected run on the right.
 *
 *  - routine target  → GET /api/admin/routines/:id/executions[/:key] (routine_runs +
 *                      older routine cards / flow runs); a workflow run additionally
 *                      shows its step log from GET /api/flows/:flowId/runs/:runId.
 *  - flow target     → GET /api/flows/:id/runs (live, manual and scheduled runs alike).
 */
export type ExecutionsTarget =
  | { type: 'routine'; routineId: number; title: string; focus?: { objectiveId?: number; flowRunId?: number } }
  | { type: 'flow'; flowId: number; title: string; focus?: { flowRunId?: number } }

const STATUS_META: Record<JobExecutionStatus, { label: string; tone: 'verify' | 'alarm' | 'info' | 'amber' | 'neutral'; icon: typeof CheckCircle2 }> = {
  running: { label: 'Running', tone: 'info', icon: Loader2 },
  waiting: { label: 'Waiting', tone: 'amber', icon: PauseCircle },
  succeeded: { label: 'Succeeded', tone: 'verify', icon: CheckCircle2 },
  needs_review: { label: 'Needs review', tone: 'amber', icon: AlertTriangle },
  alert: { label: 'Alert', tone: 'amber', icon: AlertTriangle },
  failed: { label: 'Failed', tone: 'alarm', icon: XCircle },
  skipped: { label: 'Skipped', tone: 'neutral', icon: CircleSlash },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: CircleSlash },
}

const STATUS_TEXT: Record<string, string> = {
  verify: 'text-success',
  alarm: 'text-danger',
  info: 'text-status-working',
  amber: 'text-warning',
  neutral: 'text-fg-3',
}

const LEVEL_DOT: Record<JobExecutionLogEntry['level'], string> = {
  info: 'bg-fg-3',
  success: 'bg-success',
  warn: 'bg-warning',
  error: 'bg-danger',
}

export function ExecutionStatusBadge({ status }: { status: JobExecutionStatus }) {
  const m = STATUS_META[status] ?? STATUS_META.running
  return <Badge tone={m.tone}>{m.label}</Badge>
}

/** Relative time with the absolute local time as the tooltip. */
function Stamp({ at, className }: { at: string | null | undefined; className?: string }) {
  const t = formatDateTime(at)
  return <span className={className} title={t.title}>{t.label}</span>
}

function span(a: string | null, b: string | null): number | null {
  if (!a || !b) return null
  const d = Date.parse(b) - Date.parse(a)
  return Number.isFinite(d) && d >= 0 ? d : null
}

/** A flow run as an execution row (the flow target lists GET /api/flows/:id/runs). */
export function flowRunToExecution(r: FlowRunSummary): JobExecutionSummary {
  const status: JobExecutionStatus =
    r.status === 'succeeded' ? (r.goal_met === 0 ? 'failed' : 'succeeded')
      : r.status === 'failed' ? 'failed'
        : r.status === 'cancelled' ? 'cancelled'
          : r.status === 'waiting' ? 'waiting'
            : 'running'
  const started = r.started_at ?? r.created_at
  return {
    key: `flow-${r.id}`,
    routine_id: null,
    routine_run_id: null,
    kind: 'flow',
    source: r.trigger_source === 'schedule' ? 'cron' : r.trigger_source ?? 'unknown',
    status,
    started_at: r.created_at,
    ended_at: r.ended_at,
    duration_ms: span(started, r.ended_at),
    reason: r.error ? r.error.title || humanize(r.error.type) : r.status === 'succeeded' && r.goal_met === 0 ? 'Goal not met' : null,
    objective_id: null,
    objective_title: null,
    flow_id: r.flow_id,
    flow_run_id: r.id,
    exit_code: null,
    cost_usd: r.spent_usd,
  }
}

const SOURCE_LABEL: Record<string, string> = { cron: 'schedule', schedule: 'schedule', 'run-now': 'run now', manual: 'manual', unknown: '' }
const sourceLabel = (s: string): string => SOURCE_LABEL[s] ?? humanize(s).toLowerCase()

function pickFocus(list: JobExecutionSummary[], target: ExecutionsTarget): string | null {
  const f = target.focus
  if (f) {
    const hit = list.find(e =>
      (('objectiveId' in f) && f.objectiveId != null && e.objective_id === f.objectiveId) ||
      (f.flowRunId != null && e.flow_run_id === f.flowRunId))
    if (hit) return hit.key
  }
  return list[0]?.key ?? null
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { credentials: 'include' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return (await r.json()) as T
}

export function ExecutionsPanel({
  target,
  onClose,
  onOpenSession,
  onOpenDiagram,
  routine,
}: {
  target: ExecutionsTarget
  onClose: () => void
  /** obj 902548: the routine itself, so the panel can draw it as a map (Runs | Map toggle). */
  routine?: RoutineMapInput | null
  /** Open the card's session transcript (AI runs, script escalations). */
  onOpenSession?: (objectiveId: number) => void
  /** Open the workflow diagram (Jobs → Workflows). */
  onOpenDiagram?: (flowId: number) => void
}) {
  const [list, setList] = useState<JobExecutionSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)

  const listUrl = target.type === 'routine'
    ? `/api/admin/routines/${target.routineId}/executions?limit=200`
    : `/api/flows/${target.flowId}/runs?limit=200`

  const load = useCallback(async () => {
    try {
      const next = target.type === 'routine'
        ? (await getJson<JobExecutionsResponse>(listUrl)).executions
        : ((await getJson<{ runs: FlowRunSummary[] }>(listUrl)).runs ?? []).filter(r => r.mode === 'live').map(flowRunToExecution)
      setList(next)
      setError(null)
      setSelected(cur => (cur && next.some(e => e.key === cur) ? cur : pickFocus(next, target)))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load runs')
      setList(cur => cur ?? [])
    }
    // target identity changes on every parent render; its fields are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listUrl])

  useEffect(() => { void load() }, [load, nonce])

  // Keep a live run live: poll while anything is still running or waiting.
  const anyActive = !!list?.some(e => e.status === 'running' || e.status === 'waiting')
  useEffect(() => {
    if (!anyActive) return
    const t = setInterval(() => setNonce(n => n + 1), 5_000)
    return () => clearInterval(t)
  }, [anyActive])

  const current = useMemo(() => list?.find(e => e.key === selected) ?? null, [list, selected])
  const [tab, setTab] = useState<'runs' | 'map'>('runs')
  const routineMap = useMemo(() => (routine ? routineToWorkflowMap(routine) : null), [routine])

  return (
    <Modal
      open
      onClose={onClose}
      variant="sheet"
      labelledBy="executions-title"
      panelClassName="flex flex-col sm:w-[min(1080px,96vw)]"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Runs</div>
          <h2 id="executions-title" className="truncate text-lg font-semibold text-fg-0" title={target.title}>{target.title}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {routineMap && (
            <SegmentedControl
              label="Runs or map"
              items={[{ key: 'runs', label: 'Runs' }, { key: 'map', label: 'Map' }]}
              value={tab}
              onChange={k => setTab(k === 'map' ? 'map' : 'runs')}
            />
          )}
          <IconButton label="Close" onClick={onClose}>
            <X aria-hidden="true" className="h-4 w-4" />
          </IconButton>
        </div>
      </div>

      {error && <Alert tone="alarm" title="Could not load runs" className="m-3"><ErrorBody error={error} /></Alert>}

      {routineMap && tab === 'map' ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" data-testid="routine-map">
          <WorkflowMap map={routineMap} />
          {routine?.kind === 'flow' && routine.flow_id != null && onOpenDiagram && (
            <Button variant="secondary" size="sm" onClick={() => onOpenDiagram(routine.flow_id!)}>
              <Workflow aria-hidden="true" className="h-3.5 w-3.5" /> Open the workflow's own map
            </Button>
          )}
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        {/* Run list */}
        <nav aria-label="Runs" className="max-h-[38vh] shrink-0 overflow-y-auto border-b border-line sm:max-h-none sm:w-[300px] sm:border-b-0 sm:border-r">
          {list == null ? (
            <div className="space-y-1 p-2" role="status" aria-busy="true" aria-label="Loading runs" data-testid="executions-skeleton">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="flex items-center gap-2 rounded-md px-2 py-2">
                  <Skeleton className="h-4 w-4 shrink-0 rounded-full" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Skeleton className="h-3 w-3/5" />
                    <Skeleton className="h-2.5 w-2/5" />
                  </div>
                </div>
              ))}
            </div>
          ) : list.length === 0 ? (
            <EmptyState
              compact
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title="No runs yet"
              description="A run appears here the moment it fires."
              className="px-4"
            />
          ) : (
            // UI SDK listbox (obj 900819): one tab stop, Up/Down/Home/End and
            // typeahead move the selection, and the selection drives the log.
            <Listbox
              aria-label="Recorded runs"
              value={selected}
              onValueChange={v => { if (v != null) setSelected(v) }}
              className="outline-none"
            >
              {list.map(e => (
                <ExecutionRow key={e.key} e={e} active={e.key === selected} />
              ))}
            </Listbox>
          )}
        </nav>

        {/* Selected run */}
        <section aria-label="Run log" className="min-h-0 flex-1 overflow-y-auto p-4">
          {current ? (
            <ExecutionDetail
              key={current.key}
              routineId={target.type === 'routine' ? target.routineId : null}
              refresh={nonce}
              execution={current}
              onOpenSession={onOpenSession}
              onOpenDiagram={onOpenDiagram}
            />
          ) : list && list.length > 0 ? (
            <p className="text-sm text-fg-2">Pick a run on the left to read its log.</p>
          ) : null}
        </section>
      </div>
      )}
    </Modal>
  )
}

function ExecutionRow({ e, active }: { e: JobExecutionSummary; active: boolean }) {
  const m = STATUS_META[e.status] ?? STATUS_META.running
  const Icon = m.icon
  const src = sourceLabel(e.source)
  return (
    <ListboxItem
      value={e.key}
      label={`${formatDateTime(e.started_at).label} ${m.label}`}
      data-testid={`execution-${e.key}`}
      className={cn(
        'flex w-full cursor-pointer items-start gap-2.5 border-b border-line px-3 py-2.5 text-left outline-none hover:bg-surface-3',
        'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60',
        active && 'bg-surface-selected shadow-[inset_2px_0_0_var(--accent-text)]',
      )}
    >
      <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', STATUS_TEXT[m.tone], e.status === 'running' && 'animate-spin')} strokeWidth={1.75} />
      <span className="min-w-0 flex-1">
        <Stamp className="block text-sm text-fg-0" at={e.started_at} />
        <span className="block text-xs text-fg-2">
          <span className={STATUS_TEXT[m.tone]}>{m.label}</span>
          {e.duration_ms != null && e.status !== 'skipped' ? ` in ${formatDuration(e.duration_ms)}` : ''}
          {src ? <span className="text-fg-3"> · {src}</span> : null}
        </span>
        {e.reason && (e.status === 'failed' || e.status === 'skipped' || e.status === 'alert') && (
          <span className="mt-0.5 block truncate text-xs text-fg-3" title={e.reason}>{e.reason}</span>
        )}
      </span>
      <span className="shrink-0 font-mono text-xs text-fg-3">{runLabel(e)}</span>
    </ListboxItem>
  )
}

function runLabel(e: JobExecutionSummary): string {
  if (e.flow_run_id != null) return `run #${e.flow_run_id}`
  if (e.objective_id != null) return `card #${e.objective_id}`
  return ''
}

function ExecutionDetail({
  routineId,
  refresh,
  execution: e,
  onOpenSession,
  onOpenDiagram,
}: {
  routineId: number | null
  /** Bumped by the list poll so a live run's log keeps up. */
  refresh: number
  execution: JobExecutionSummary
  onOpenSession?: (objectiveId: number) => void
  onOpenDiagram?: (flowId: number) => void
}) {
  const [detail, setDetail] = useState<JobExecutionDetailResponse | null>(null)
  const [flowRun, setFlowRun] = useState<FlowRunDetailResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setError(null)
    if (routineId != null) {
      getJson<JobExecutionDetailResponse>(`/api/admin/routines/${routineId}/executions/${encodeURIComponent(e.key)}`)
        .then(d => { if (!cancelled) setDetail(d) })
        .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the run') })
    }
    if (e.flow_id != null && e.flow_run_id != null) {
      fetchFlowRun(e.flow_id, e.flow_run_id)
        .then(d => { if (!cancelled) setFlowRun(d) })
        .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the workflow run') })
    }
    return () => { cancelled = true }
  }, [routineId, refresh, e.key, e.flow_id, e.flow_run_id])

  const objectiveId = detail?.objective?.id ?? e.objective_id
  return (
    <div className="space-y-4" data-testid="execution-detail">
      <header className="flex flex-wrap items-center gap-2">
        <ExecutionStatusBadge status={e.status} />
        <Stamp className="text-sm text-fg-0" at={e.started_at} />
        <span className="text-xs text-fg-2">
          {e.status === 'skipped' ? 'nothing ran' : `took ${e.ended_at ? formatDuration(e.duration_ms) : '…'}`}
          {sourceLabel(e.source) ? ` · ${sourceLabel(e.source)}` : ''}
          {e.cost_usd ? ` · ${formatCost(e.cost_usd)}` : ''}
          {e.exit_code != null ? ` · exit ${e.exit_code}` : ''}
        </span>
        <span className="ml-auto flex gap-2">
          {objectiveId != null && onOpenSession && (
            <Button variant="secondary" size="sm" onClick={() => onOpenSession(objectiveId)} leftIcon={<ExternalLink className="h-3.5 w-3.5" />}>
              Open card #{objectiveId}
            </Button>
          )}
          {e.flow_id != null && onOpenDiagram && (
            <Button variant="secondary" size="sm" onClick={() => onOpenDiagram(e.flow_id as number)} leftIcon={<Workflow className="h-3.5 w-3.5" />}>
              Diagram
            </Button>
          )}
        </span>
      </header>

      {/* A failed workflow run shows its error (with the failing node) above its step log instead. */}
      {e.reason && !(e.flow_run_id != null && e.status === 'failed') &&
        (e.status === 'failed' || e.status === 'skipped' || e.status === 'alert' || e.status === 'needs_review') && (
        <Alert tone={e.status === 'failed' ? 'alarm' : 'amber'} title={e.status === 'skipped' ? 'Why it did not run' : 'Outcome'}>
          {e.reason}
        </Alert>
      )}

      {error && <Alert tone="alarm" title="Could not load this run"><ErrorBody error={error} /></Alert>}

      {detail && detail.log.length > 0 && <Timeline entries={detail.log} />}

      {detail?.command && (
        <div>
          <h4 className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Command</h4>
          <code className="block break-all rounded-md border border-line bg-surface-2 px-2 py-1.5 font-mono text-xs text-fg-1">{detail.command}</code>
        </div>
      )}

      {detail && e.kind === 'script' && (
        <div>
          <h4 className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">
            Output{detail.output_truncated ? ' (last 64KB)' : ''}
          </h4>
          {detail.output
            ? <pre data-testid="execution-output" className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-surface-0 p-3 font-mono text-xs leading-relaxed text-fg-1">{detail.output}</pre>
            : <p className="text-sm text-fg-3">{e.status === 'running' ? 'The script is still running.' : e.routine_run_id == null ? 'Output was not kept for runs from before run history started.' : 'No output.'}</p>}
        </div>
      )}

      {flowRun && <FlowSteps run={flowRun} />}

      {!detail && !flowRun && !error && (
        <div className="space-y-3" role="status" aria-busy="true" aria-label="Loading the run">
          <Skeleton className="h-4 w-1/3" />
          <SkeletonText lines={4} />
        </div>
      )}
    </div>
  )
}

function Timeline({ entries }: { entries: JobExecutionLogEntry[] }) {
  return (
    <div>
      <h4 className="mb-2 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">What happened</h4>
      <ol className="relative space-y-2.5 border-l border-line pl-4" data-testid="execution-log">
        {entries.map((l, i) => (
          <li key={i} className="relative">
            <span className={cn('absolute -left-[21px] top-1.5 h-2 w-2 rounded-full ring-2 ring-surface-1', LEVEL_DOT[l.level])} aria-hidden />
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className={cn('text-sm font-medium', l.level === 'error' ? 'text-danger' : l.level === 'warn' ? 'text-warning' : 'text-fg-0')}>{l.label}</span>
              {l.at && <Stamp className="text-xs text-fg-3" at={l.at} />}
            </div>
            {l.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-sm leading-snug text-fg-2">{l.detail}</p>}
          </li>
        ))}
      </ol>
    </div>
  )
}

function stepTone(status: string): 'verify' | 'alarm' | 'info' | 'amber' | 'neutral' {
  if (status === 'succeeded') return 'verify'
  if (status === 'failed') return 'alarm'
  if (status === 'running') return 'info'
  if (status === 'unknown' || status === 'interrupted') return 'amber'
  return 'neutral'
}

function prettyJson(s: string | null): string | null {
  if (!s) return null
  try { return JSON.stringify(JSON.parse(s), null, 2) } catch { return s }
}

/** The workflow run's step log — one row per node attempt, like n8n's node list. */
function FlowSteps({ run }: { run: FlowRunDetailResponse }) {
  const steps = run.steps
  return (
    <div>
      <h4 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">
        <Workflow className="h-3.5 w-3.5" /> Workflow run #{run.run.id} · v{run.run.version} · {steps.length} {steps.length === 1 ? 'step' : 'steps'}
      </h4>
      {run.run.error && (
        <Alert tone="alarm" title={`${humanize(run.run.error.type)}${run.run.error.node_id ? ` at step ${run.run.error.node_id}` : ''}`} className="mb-2">
          {run.run.error.title}
        </Alert>
      )}
      {steps.length === 0 ? (
        <p className="text-sm text-fg-3">{run.run.status === 'queued' ? 'Queued — the engine has not started it yet.' : 'No steps recorded.'}</p>
      ) : (
        <ol className="space-y-1.5" data-testid="execution-steps">
          {steps.map((s, i) => <FlowStepRow key={`${s.node_id}-${s.iteration}-${s.attempt}-${i}`} step={s} />)}
        </ol>
      )}
      {run.waits.length > 0 && (
        <p className="mt-2 flex items-center gap-1.5 text-sm text-warning">
          <Clock className="h-3.5 w-3.5" /> Waiting on {run.waits.map(w => `${w.node_id} (${humanize(w.reason).toLowerCase()})`).join(', ')} — resolve it from the workflow diagram.
        </p>
      )}
    </div>
  )
}

function FlowStepRow({ step: s }: { step: FlowStepSummary }) {
  const [open, setOpen] = useState(s.status === 'failed')
  const input = prettyJson(s.input_preview)
  const output = prettyJson(s.output_preview)
  const hasBody = !!(input || output || s.error)
  return (
    <li className="rounded-md border border-line bg-surface-1">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        disabled={!hasBody}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left disabled:cursor-default"
        aria-expanded={open}
      >
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform', open && 'rotate-90', !hasBody && 'opacity-0')} />
        <span className="min-w-0 flex-1 truncate font-mono text-sm text-fg-0">
          {s.node_id}
          {s.iteration > 0 && <span className="text-fg-3"> [{s.iteration}]</span>}
          {s.attempt > 1 && <span className="text-fg-3"> · attempt {s.attempt}</span>}
        </span>
        {s.simulated && <Badge tone="neutral">{humanize(s.simulated)}</Badge>}
        {s.effect && s.effect !== 'read' && <Badge tone="neutral">{humanize(s.effect)}</Badge>}
        <Badge tone={stepTone(s.status)}>{humanize(s.status)}</Badge>
        <span className="w-16 shrink-0 text-right text-xs text-fg-3">{formatDuration(span(s.started_at, s.ended_at))}</span>
      </button>
      {open && hasBody && (
        <div className="space-y-2 border-t border-line px-3 py-2">
          {s.error && (
            <p className="text-sm text-danger">
              {s.error.title || humanize(s.error.type)}
              {s.error.detail ? <span className="block whitespace-pre-wrap text-fg-2">{s.error.detail}</span> : null}
            </p>
          )}
          {input && <JsonBlock label="Input" body={input} />}
          {output && <JsonBlock label="Output" body={output} />}
          {s.cost_usd > 0 && <p className="text-xs text-fg-3">Cost {formatCost(s.cost_usd)}</p>}
        </div>
      )}
    </li>
  )
}

/** A plain sentence for a failure, with the technical detail collapsed. */
function ErrorBody({ error }: { error: string }) {
  const f = friendlyError(error)
  return (
    <>
      {f.message}
      {f.detail && <details className="mt-1 text-xs text-fg-3"><summary>Details</summary>{f.detail}</details>}
    </>
  )
}

function JsonBlock({ label, body }: { label: string; body: string }) {
  return (
    <div>
      <div className="mb-0.5 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">{label}</div>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-surface-0 p-2 font-mono text-xs text-fg-1">{body}</pre>
    </div>
  )
}
