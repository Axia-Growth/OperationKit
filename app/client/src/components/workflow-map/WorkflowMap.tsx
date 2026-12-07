import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Background, Controls, Handle, Position, ReactFlow, type NodeProps, type NodeTypes,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '../jobs/flow-canvas.css'
import './workflow-map.css'
import { Bot, Brain, CircleCheck, CircleStop, CornerDownRight, GitBranch, Hourglass, Plug, Repeat, ShieldCheck, SquareTerminal, Workflow, Wrench, X, Zap, type LucideIcon } from 'lucide-react'
import { useBoardTheme } from '../../preview/BoardShell'
import { cn, EmptyState, IconButton } from '../ui'
import { STATUS_STYLE } from '../jobs/flow-colors'
import {
  flattenWorkflowMap, layoutWorkflowMap, MAP_CARD_H, MAP_CARD_W,
  type WorkflowMap as WorkflowMapTree, type WorkflowMapNodeData, type WorkflowMapRFNode, type WorkflowMapStep,
} from '../../lib/workflow-map'

/**
 * Read-only workflow map (obj 902548). A vertical canvas in the spirit of
 * Twenty CRM's workflow editor: trigger card at the top, one card per step
 * joined by lines, branches side by side, for-each loops as a frame around
 * their body. Our own components and layout; Twenty (AGPL-3.0) was a visual
 * reference only and none of its code is used.
 *
 * READ-ONLY BY CONSTRUCTION: no node/edge change, connect, drag, reconnect or
 * delete handler is registered, nodes are not draggable or connectable, there
 * is no add-step button. Clicking a card opens its details in a side panel;
 * edits still happen through chat.
 */

const ICON: Record<string, LucideIcon> = {
  trigger: Zap,
  tool: Wrench,
  mcp: Plug,
  llm: Brain,
  agent: Bot,
  branch: GitBranch,
  loop: Repeat,
  wait: Hourglass,
  check: CircleCheck,
  end: CircleStop,
  script: SquareTerminal,
  flow: Workflow,
}

/** Icon-tile colour per kind, all theme tokens (light + dark, white-label accent). */
const TILE: Record<string, string> = {
  trigger: 'var(--accent)',
  tool: 'var(--info)',
  mcp: 'var(--info)',
  script: 'var(--info)',
  flow: 'var(--info)',
  llm: 'var(--st-ai)',
  agent: 'var(--st-ai)',
  branch: 'var(--fg-2)',
  loop: 'var(--fg-2)',
  wait: 'var(--warning)',
  check: 'var(--success)',
  end: 'var(--fg-3)',
}

const EFFECT_WORD: Record<string, { text: string; color: string }> = {
  write: { text: 'writes', color: 'var(--warning)' },
  send: { text: 'sends', color: 'var(--danger)' },
  spend: { text: 'spends', color: 'var(--danger)' },
}

export function StepIcon({ kind, approval, size = 'md' }: { kind: string; approval?: boolean; size?: 'sm' | 'md' }) {
  const Icon = approval ? ShieldCheck : ICON[kind] ?? Wrench
  const color = TILE[kind] ?? 'var(--fg-2)'
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center rounded-md', size === 'md' ? 'h-9 w-9' : 'h-6 w-6')}
      style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}
      aria-hidden="true"
    >
      <Icon className={size === 'md' ? 'h-[18px] w-[18px]' : 'h-3.5 w-3.5'} />
    </span>
  )
}

function StatusDot({ step }: { step: WorkflowMapStep }) {
  if (!step.status) return null
  const s = STATUS_STYLE[step.status]
  return (
    <span
      className={cn('absolute right-2.5 top-2.5 h-2 w-2 rounded-full', step.status === 'running' && 'animate-pulse')}
      style={{ background: s.color }}
      title={`Last run: ${s.label}`}
      data-testid={`map-status-${step.id}`}
    />
  )
}

function CardBody({ step }: { step: WorkflowMapStep }) {
  const eff = step.effect ? EFFECT_WORD[step.effect] : undefined
  return (
    <>
      <StepIcon kind={step.kind} approval={step.typeLabel === 'Approval'} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
          <span className="truncate">{step.typeLabel}</span>
          {eff && <span className="shrink-0 font-medium" style={{ color: eff.color }}>· {eff.text}</span>}
          {step.orphan && <span className="shrink-0 font-medium text-warning">· not connected</span>}
        </div>
        <div className="truncate text-sm font-semibold text-fg-0" title={step.name}>{step.name}</div>
        {step.summary.length > 0 && <div className="truncate text-xs text-fg-2" title={step.summary.join(' · ')}>{step.summary.join(' · ')}</div>}
      </div>
    </>
  )
}

// Handles exist only so React Flow can anchor lines; they are never connectable.
const HIDDEN_HANDLE = '!h-1 !w-1 !min-h-0 !min-w-0 !border-0 !bg-transparent'
const HANDLE_PROPS = { isConnectable: false, isConnectableStart: false, isConnectableEnd: false, className: HIDDEN_HANDLE } as const

const MapStepNode = memo(function MapStepNode({ data }: NodeProps<WorkflowMapRFNode>) {
  const d = data as WorkflowMapNodeData
  return (
    <div
      className={cn(
        'ok-map-card relative flex h-full w-full cursor-pointer items-center gap-3 rounded-lg border bg-surface-1 px-3 text-left shadow-sm transition-colors',
        d.selected ? 'border-accent ring-1 ring-accent' : 'border-line hover:border-line-strong',
        d.step.orphan && 'border-dashed',
      )}
      data-testid={`map-node-${d.step.id}`}
      data-kind={d.step.kind}
    >
      <Handle type="target" position={Position.Top} {...HANDLE_PROPS} />
      <CardBody step={d.step} />
      <StatusDot step={d.step} />
      <Handle type="source" position={Position.Bottom} {...HANDLE_PROPS} />
    </div>
  )
})

const MapLoopNode = memo(function MapLoopNode({ data }: NodeProps<WorkflowMapRFNode>) {
  const d = data as WorkflowMapNodeData
  return (
    <div
      className={cn(
        'relative h-full w-full rounded-xl border border-dashed bg-surface-2/30',
        d.selected ? 'border-accent' : 'border-line-strong',
      )}
      data-testid={`map-node-${d.step.id}`}
      data-kind="loop"
    >
      <Handle type="target" position={Position.Top} {...HANDLE_PROPS} />
      <div
        className={cn(
          'ok-map-card relative mx-auto mt-0 flex cursor-pointer items-center gap-3 rounded-lg border bg-surface-1 px-3 shadow-sm',
          d.selected ? 'border-accent ring-1 ring-accent' : 'border-line hover:border-line-strong',
        )}
        style={{ width: MAP_CARD_W, height: MAP_CARD_H }}
      >
        <CardBody step={d.step} />
        <StatusDot step={d.step} />
        <Handle id="body" type="source" position={Position.Bottom} {...HANDLE_PROPS} />
      </div>
      <div className="pointer-events-none absolute bottom-2 left-0 right-0 flex items-center justify-center gap-1 text-xs text-fg-3">
        <Repeat className="h-3 w-3" aria-hidden="true" /> repeats for every item, then continues
      </div>
      <Handle id="out" type="source" position={Position.Bottom} {...HANDLE_PROPS} />
    </div>
  )
})

const MapCaseNode = memo(function MapCaseNode({ data }: NodeProps<WorkflowMapRFNode>) {
  const d = data as WorkflowMapNodeData
  return (
    <div
      className={cn(
        'flex h-full w-full items-center justify-center gap-1 rounded-full border px-2.5 font-mono text-xs',
        d.empty ? 'border-dashed border-line bg-surface-0 text-fg-3' : 'border-line bg-surface-2 text-fg-1',
      )}
      data-testid={`map-node-${d.step.id}`}
      data-kind="case"
      title={d.step.details[0]?.value}
    >
      <Handle type="target" position={Position.Top} {...HANDLE_PROPS} />
      {d.empty && <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
      <span className="truncate">{d.step.name}</span>
      <Handle type="source" position={Position.Bottom} {...HANDLE_PROPS} />
    </div>
  )
})

const NODE_TYPES: NodeTypes = { mapStep: MapStepNode, mapLoop: MapLoopNode, mapCase: MapCaseNode }

/** Default side panel: the step's own label/value rows. */
export function WorkflowMapStepPanel({ step, onClose }: { step: WorkflowMapStep; onClose: () => void }) {
  return (
    <aside className="space-y-3 rounded-lg border border-line bg-surface-1 p-3" data-testid="map-step-panel" aria-label={`${step.typeLabel}: ${step.name}`}>
      <div className="flex items-start gap-3">
        <StepIcon kind={step.kind} approval={step.typeLabel === 'Approval'} />
        <div className="min-w-0 flex-1">
          <div className="text-xs text-fg-3">{step.typeLabel}</div>
          <div className="break-words text-sm font-semibold text-fg-0">{step.name}</div>
        </div>
        <IconButton label="Close details" size="sm" onClick={onClose}><X className="h-4 w-4" /></IconButton>
      </div>
      {step.summary.length > 0 && <p className="text-xs text-fg-2">{step.summary.join(' · ')}</p>}
      <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
        {step.details.map((r, i) => (
          <div key={`${r.label}-${i}`} className="contents">
            <dt className="text-fg-3">{r.label}</dt>
            <dd className="break-words font-mono text-fg-1">{r.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-fg-3">Read-only. To change this step, ask in chat.</p>
    </aside>
  )
}

export interface WorkflowMapProps {
  map: WorkflowMapTree
  selectedId?: string | null
  onSelect?: (id: string | null) => void
  /** Side panel for the selected step; default `WorkflowMapStepPanel`. */
  renderPanel?: (step: WorkflowMapStep, close: () => void) => ReactNode
  className?: string
}

/** The map canvas plus its side panel. Selection can be controlled or left to the component. */
export function WorkflowMap({ map, selectedId, onSelect, renderPanel, className }: WorkflowMapProps) {
  const { theme } = useBoardTheme()
  const [ownSel, setOwnSel] = useState<string | null>(null)
  const sel = selectedId !== undefined ? selectedId : ownSel
  const select = (id: string | null) => { if (selectedId === undefined) setOwnSel(id); onSelect?.(id) }
  const layout = useMemo(() => layoutWorkflowMap(map), [map])
  const stepById = useMemo(() => new Map(flattenWorkflowMap(map).map(s => [s.step.id, s.step])), [map])
  const selStep = sel ? stepById.get(sel) ?? null : null
  const nodes = useMemo(
    () => (sel ? layout.nodes.map(n => (n.id === sel ? { ...n, data: { ...n.data, selected: true } } : n)) : layout.nodes),
    [layout.nodes, sel],
  )

  // Open legible at the trigger: fit the WIDTH (zoom 0.5–1), anchor at the top.
  const wrapRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const hasNodes = layout.nodes.length > 0
  const panelOpen = !!selStep
  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const set = () => setWidth(el.clientWidth)
    set()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(set) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [hasNodes, panelOpen])
  const PAD = 32
  const zoom = width > 0 ? Math.min(1, Math.max(0.5, (width - 2 * PAD) / Math.max(1, layout.width))) : 1
  const height = Math.round(Math.min(860, Math.max(300, layout.height * zoom + 2 * PAD)))
  const viewport = { x: Math.max(PAD, (width - layout.width * zoom) / 2), y: PAD, zoom }

  if (layout.nodes.length === 0) {
    return (
      <EmptyState
        compact
        icon={<Workflow className="h-5 w-5" aria-hidden="true" />}
        title="Nothing to draw yet"
        description="This workflow has no steps yet."
        className={cn('rounded-lg border border-line', className)}
      />
    )
  }
  return (
    <div className={cn('grid gap-3', selStep && 'lg:grid-cols-[minmax(0,1fr)_340px]', className)}>
      <div ref={wrapRef} className="ok-flow ok-map overflow-hidden rounded-lg border border-line bg-surface-0" style={{ height }} data-testid="workflow-map">
        <ReactFlow
          key={width > 0 ? `w${Math.round(width / 50)}-${layout.nodes.length}` : 'measuring'}
          defaultViewport={viewport}
          nodes={nodes}
          edges={layout.edges}
          nodeTypes={NODE_TYPES}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable
          edgesFocusable={false}
          edgesReconnectable={false}
          elementsSelectable
          selectNodesOnDrag={false}
          connectOnClick={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          zoomOnDoubleClick={false}
          zoomOnScroll={false}
          panOnScroll={false}
          preventScrolling={false}
          panOnDrag
          fitView={width === 0}
          fitViewOptions={{ padding: 0.12 }}
          minZoom={0.2}
          maxZoom={1.6}
          onNodeClick={(_, n) => { if (n.type !== 'mapCase') select(n.id === sel ? null : n.id) }}
          onPaneClick={() => select(null)}
          colorMode={theme}
          // MIT-licensed; the attribution stays, muted in our tokens (flow-canvas.css).
          proOptions={{ hideAttribution: false }}
        >
          <Background gap={22} size={1} />
          <Controls showInteractive={false} position="bottom-right" />
        </ReactFlow>
      </div>
      {selStep && (renderPanel ? renderPanel(selStep, () => select(null)) : <WorkflowMapStepPanel step={selStep} onClose={() => select(null)} />)}
    </div>
  )
}

/** The same map as an indented list (the "Steps" view). Clicking a row selects the step. */
export function WorkflowStepList({ map, selectedId, onSelect, className }: {
  map: WorkflowMapTree
  selectedId?: string | null
  onSelect?: (id: string | null) => void
  className?: string
}) {
  const rows = flattenWorkflowMap(map)
  if (rows.length === 0) {
    return <EmptyState compact icon={<Workflow className="h-5 w-5" aria-hidden="true" />} title="No steps yet" className={cn('rounded-lg border border-line', className)} />
  }
  return (
    <ol className={cn('divide-y divide-line rounded-lg border border-line bg-surface-1', className)} data-testid="workflow-step-list">
      {rows.map(({ step, depth, via }, i) => (
        <li key={step.id}>
          <button
            type="button"
            className={cn('flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-surface-2', selectedId === step.id && 'bg-surface-2')}
            style={{ paddingLeft: 12 + depth * 24 }}
            onClick={() => onSelect?.(selectedId === step.id ? null : step.id)}
            aria-pressed={selectedId === step.id}
            data-testid={`map-row-${step.id}`}
          >
            <span className="w-5 shrink-0 text-right font-mono text-xs text-fg-3">{i + 1}</span>
            <StepIcon kind={step.kind} approval={step.typeLabel === 'Approval'} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-fg-0">{step.name}</span>
              <span className="block truncate text-xs text-fg-3">
                {[via, step.typeLabel, ...step.summary, step.orphan && 'not connected'].filter(Boolean).join(' · ')}
              </span>
            </span>
            {step.status && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: STATUS_STYLE[step.status].color }} title={STATUS_STYLE[step.status].label} />}
          </button>
        </li>
      ))}
    </ol>
  )
}
