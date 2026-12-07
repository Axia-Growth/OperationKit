/**
 * Fixture harness for the read-only workflow map (obj 902548), drawn by the REAL
 * WorkflowMap / WorkflowStepList against the okflow test fixtures. No server.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/workflow-map.html?flow=thirty&select=score
 *
 * flow = thirty | triage | kitchen | routine-script | routine-ai ; view = map | steps ; theme = dark | light
 * page=workflows draws the REAL Jobs → Workflows detail (WorkflowsPanel) with a stubbed /api/flows.
 */
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import '../src/index.css'
import { BoardThemeProvider } from '../src/preview/BoardShell'
import { WorkflowMap, WorkflowStepList } from '../src/components/workflow-map/WorkflowMap'
import { okflowToWorkflowMap, routineToWorkflowMap, type WorkflowMap as Tree } from '../src/lib/workflow-map'
import { THIRTY_NODE_FLOW } from '../../shared/flow/__tests__/thirty-nodes'
import { DAILY_BOOKING_TRIAGE } from '../../shared/flow/__tests__/example'
import { KITCHEN_SINK } from '../../shared/flow/__tests__/kitchen-sink'
import { WorkflowsPanel } from '../src/components/jobs/WorkflowsPanel'
import type { FlowDetailResponse, FlowSummary } from '../../shared/flow/api'

const params = new URLSearchParams(location.search)
const flow = params.get('flow') ?? 'thirty'
const maps: Record<string, Tree> = {
  thirty: okflowToWorkflowMap(THIRTY_NODE_FLOW, { status: { start: 'succeeded', accounts: 'succeeded', route: 'succeeded', score_each: 'running', enrich: 'succeeded', score: 'running' } }),
  triage: okflowToWorkflowMap(DAILY_BOOKING_TRIAGE, { status: { start: 'succeeded', fetch: 'succeeded', each: 'succeeded', upsert: 'failed' } }),
  kitchen: okflowToWorkflowMap(KITCHEN_SINK),
  'routine-script': routineToWorkflowMap({ id: 6, title: 'Disk check', cron_expr: '*/30 * * * *', enabled: true, kind: 'script', script_command: 'bash check-disk.sh', alert_marker: 'ALERT:' }),
  'routine-ai': routineToWorkflowMap({ id: 5, title: 'Nightly research brief', cron_expr: '3 6 * * *', enabled: true, kind: 'ai', agent_context: 'research', workspace: 'acme' }),
}

// Sample data only: a stubbed /api/flows/12 for page=workflows.
const NOW = new Date().toISOString()
const FLOW = {
  id: 12, slug: 'daily-booking-triage', name: 'Daily booking triage', workspace: 'acme', status: 'active',
  published_version: 3, latest_version: 3, objective_id: 500, created_by: 'user:1', created_at: NOW, updated_at: NOW, notes: null, tools: [],
  trigger: { on: 'schedule', cron: '0 8 * * 1-5' }, node_count: 8, kinds: { trigger: 1, tool: 1, loop: 1, llm: 1, mcp: 2, check: 1, end: 1 }, routine: null, last_run: null,
} as unknown as FlowSummary
const DETAIL = {
  flows_enabled: true, flow: FLOW, version: 3, definition: DAILY_BOOKING_TRIAGE,
  versions: [{ version: 3, author: 'user:1', sha256: 'a', parent_version: null, created_at: NOW, published: true }],
  mermaid: 'flowchart TD\n', node_status: { start: 'succeeded', fetch: 'succeeded', each: 'succeeded', upsert: 'failed' }, status_run_id: null, runs: [],
  publish: null, changes: null,
} as unknown as FlowDetailResponse
if (params.get('page') === 'workflows') {
  const real = window.fetch.bind(window)
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input)
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (u.startsWith('/api/flows/12/nodes/') || u.includes('/nodes/')) {
      const id = u.split('/nodes/')[1]!.split('?')[0]!
      return json({ run_id: null, version: 3, node_id: id, kind: 'llm', config: JSON.stringify(DAILY_BOOKING_TRIAGE.nodes.find(n => n.id === id), null, 2), status: null, attempts: [], attempt_count: 0, last_good: null })
    }
    if (u.startsWith('/api/flows/12')) return json(DETAIL)
    if (u.startsWith('/api/')) return json({})
    return real(input, init)
  }) as typeof fetch
}

function App() {
  if (params.get('page') === 'workflows') {
    return (
      <BoardThemeProvider>
        <div className="mx-auto max-w-6xl p-6">
          <WorkflowsPanel flows={[FLOW]} flowsEnabled loading={false} labelOf={s => s} selectedId={12} onSelect={() => {}} onRunNow={async () => ({ ok: true })} />
        </div>
      </BoardThemeProvider>
    )
  }
  const [sel, setSel] = useState<string | null>(params.get('select'))
  const map = maps[flow] ?? maps.thirty!
  return (
    <BoardThemeProvider>
      <div className="mx-auto max-w-6xl space-y-3 p-6">
        <h1 className="text-lg font-semibold text-fg-0">Workflow map · {flow}</h1>
        {params.get('view') === 'steps'
          ? <WorkflowStepList map={map} selectedId={sel} onSelect={setSel} />
          : <WorkflowMap map={map} selectedId={sel} onSelect={setSel} />}
      </div>
    </BoardThemeProvider>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
