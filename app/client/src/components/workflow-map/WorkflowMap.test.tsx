import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { THIRTY_NODE_FLOW } from '../../../../shared/flow/__tests__/thirty-nodes'
import { okflowToWorkflowMap, routineToWorkflowMap } from '../../lib/workflow-map'

/**
 * obj 902548 — the workflow map is read-only: no drag / connect / change /
 * delete handler, nothing draggable or connectable; clicking a card opens its
 * details in a side panel. Two angles, like FlowCanvas.test.tsx: the props
 * handed to <ReactFlow> through a pass-through mock, and a real render.
 */

const captured: { props: Record<string, unknown> | null } = { props: null }
let useMock = true

vi.mock('@xyflow/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@xyflow/react')>()
  const ReactFlow = (props: Record<string, unknown>) => {
    captured.props = props
    if (!useMock) {
      const Real = actual.ReactFlow as unknown as React.ComponentType<Record<string, unknown>>
      return <Real {...props} />
    }
    const nodes = props.nodes as { id: string; type: string; data: { selected?: boolean } }[]
    return (
      <div data-testid="rf-mock">
        {nodes.map(n => (
          <button key={n.id} data-testid={`rf-node-${n.id}`} data-selected={n.data.selected ? '1' : ''}
            onClick={() => (props.onNodeClick as (e: unknown, n: unknown) => void)?.({}, n)} />
        ))}
        <button data-testid="rf-pane" onClick={() => (props.onPaneClick as () => void)?.()} />
      </div>
    )
  }
  return { ...actual, ReactFlow }
})

const { WorkflowMap, WorkflowStepList } = await import('./WorkflowMap')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false

const EDIT_HANDLERS = [
  'onNodesChange', 'onEdgesChange', 'onConnect', 'onConnectStart', 'onConnectEnd', 'onClickConnectStart', 'onClickConnectEnd',
  'onReconnect', 'onReconnectStart', 'onReconnectEnd', 'onNodeDragStart', 'onNodeDrag', 'onNodeDragStop',
  'onSelectionDragStart', 'onSelectionDrag', 'onSelectionDragStop', 'onNodesDelete', 'onEdgesDelete', 'onDelete',
  'onBeforeDelete', 'onDrop', 'onDragOver', 'isValidConnection',
]

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  container.style.width = '1000px'
  document.body.appendChild(container)
  root = createRoot(container)
  captured.props = null
})
afterEach(() => {
  flushSync(() => root.unmount())
  container.remove()
  useMock = true
})

const click = (id: string) => flushSync(() => (container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click())

describe('WorkflowMap — read-only', () => {
  it('registers only click-to-inspect and pane-click; every editing switch is off', () => {
    flushSync(() => root.render(<WorkflowMap map={okflowToWorkflowMap(THIRTY_NODE_FLOW)} />))
    const p = captured.props!
    for (const h of EDIT_HANDLERS) expect(p[h], `${h} must not be registered`).toBeUndefined()
    expect(p).toMatchObject({
      nodesDraggable: false, nodesConnectable: false, edgesReconnectable: false, connectOnClick: false,
      selectNodesOnDrag: false, deleteKeyCode: null, selectionKeyCode: null, multiSelectionKeyCode: null,
    })
    const handlers = Object.keys(p).filter(k => /^on[A-Z]/.test(k) && typeof p[k] === 'function').sort()
    expect(handlers).toEqual(['onNodeClick', 'onPaneClick'])
    // no add-step / edit affordance anywhere
    expect(container.textContent).not.toMatch(/add (a )?step|\+ step/i)
  })

  it('clicking a card opens its details in the side panel; clicking again or the pane closes it', () => {
    flushSync(() => root.render(<WorkflowMap map={routineToWorkflowMap({ id: 1, title: 'Nightly check', cron_expr: '0 3 * * *', enabled: true, kind: 'script', script_command: 'bash check.sh' })} />))
    expect(container.querySelector('[data-testid="map-step-panel"]')).toBeNull()
    click('rf-node-run')
    const panel = container.querySelector('[data-testid="map-step-panel"]')!
    expect(panel.textContent).toContain('Script')
    expect(panel.textContent).toContain('Nightly check')
    expect(panel.textContent).toContain('bash check.sh')
    expect(container.querySelector('[data-testid="rf-node-run"]')!.getAttribute('data-selected')).toBe('1')
    click('rf-node-run')
    expect(container.querySelector('[data-testid="map-step-panel"]')).toBeNull()
    click('rf-node-trigger')
    expect(container.querySelector('[data-testid="map-step-panel"]')!.textContent).toContain('0 3 * * * (UTC)')
    click('rf-pane')
    expect(container.querySelector('[data-testid="map-step-panel"]')).toBeNull()
    // a case chip is not a step and opens nothing
    click('rf-node-result__case1')
    expect(container.querySelector('[data-testid="map-step-panel"]')).toBeNull()
  })

  it('a custom panel replaces the default one (the okflow inspector path)', () => {
    flushSync(() => root.render(
      <WorkflowMap map={okflowToWorkflowMap(THIRTY_NODE_FLOW)} renderPanel={s => <div data-testid="custom-panel">{s.id}</div>} />,
    ))
    click('rf-node-score')
    expect(container.querySelector('[data-testid="custom-panel"]')!.textContent).toBe('score')
    expect(container.querySelector('[data-testid="map-step-panel"]')).toBeNull()
  })

  it('in a real React Flow render, nothing is draggable or connectable and the trigger card is drawn', async () => {
    useMock = false
    const g = globalThis as unknown as Record<string, unknown>
    g.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
    g.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} }
    flushSync(() => root.render(<WorkflowMap map={okflowToWorkflowMap(THIRTY_NODE_FLOW)} />))
    for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0))
    expect(container.querySelectorAll('.react-flow__node').length).toBeGreaterThanOrEqual(30)
    expect(container.querySelectorAll('.react-flow__node.draggable').length).toBe(0)
    expect(container.querySelectorAll('.react-flow__handle.connectable').length).toBe(0)
    expect(container.querySelectorAll('.react-flow__handle.connectablestart').length).toBe(0)
    expect(container.querySelectorAll('.react-flow__handle.connectableend').length).toBe(0)
    expect(container.querySelector('[data-testid="map-node-start"]')?.getAttribute('data-kind')).toBe('trigger')
    expect(container.querySelector('[data-testid="map-node-score_each"]')?.getAttribute('data-kind')).toBe('loop')
    expect(container.querySelector('.react-flow__controls-interactive')).toBeNull()
  })
})

describe('WorkflowStepList', () => {
  it('lists every step in reading order, indented under branches and loops', () => {
    const onSelect = vi.fn()
    flushSync(() => root.render(<WorkflowStepList map={okflowToWorkflowMap(THIRTY_NODE_FLOW)} onSelect={onSelect} />))
    const rows = [...container.querySelectorAll<HTMLElement>('[data-testid^="map-row-"]')]
    expect(rows).toHaveLength(THIRTY_NODE_FLOW.nodes.length)
    expect(rows[0]!.getAttribute('data-testid')).toBe('map-row-start')
    const enrich = container.querySelector<HTMLElement>('[data-testid="map-row-enrich"]')!
    expect(enrich.textContent).toContain('for each item')
    expect(parseInt(enrich.style.paddingLeft)).toBeGreaterThan(parseInt(rows[0]!.style.paddingLeft))
    click('map-row-enrich')
    expect(onSelect).toHaveBeenCalledWith('enrich')
  })
})
