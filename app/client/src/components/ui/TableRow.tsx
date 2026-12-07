import type { CSSProperties, ReactNode } from 'react'
import { cn } from './cn'
import { FOCUS_RING } from './Button'

/* ─────────────────────────────────────────────────────────
   Calm table rows (Figma 32:333, obj 902310) — a document-like list table
   (the Memory notes list: Note · Source · Updated). Columns share one CSS
   grid template so the header and every row line up. States: default,
   hover (bg-hover), selected (bg-inset + text-primary, aria-selected),
   focus (accent-focus ring). For sorting / paging use ui/DataTable.
   ───────────────────────────────────────────────────────── */
export function TableHeaderRow({ columns, cells, className }: { columns: string; cells: ReactNode[]; className?: string }) {
  return (
    <div
      role="row"
      style={{ gridTemplateColumns: columns } as CSSProperties}
      className={cn('grid items-center gap-4 border-b border-line-default px-3 py-2', className)}
    >
      {cells.map((c, i) => (
        <span key={i} role="columnheader" className="truncate text-caption font-medium text-secondary">
          {c}
        </span>
      ))}
    </div>
  )
}

export function TableRow({
  columns,
  cells,
  selected,
  onSelect,
  className,
}: {
  /** CSS grid-template-columns, e.g. "minmax(0,2fr) minmax(0,1fr) 96px". */
  columns: string
  cells: ReactNode[]
  selected?: boolean
  onSelect?: () => void
  className?: string
}) {
  return (
    <div
      role="row"
      aria-selected={selected || undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={onSelect ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect() } } : undefined}
      style={{ gridTemplateColumns: columns } as CSSProperties}
      className={cn(
        'grid items-center gap-4 border-b border-line-default px-3 py-2.5 transition-colors duration-fast last:border-b-0',
        onSelect && 'cursor-pointer',
        selected ? 'bg-inset' : 'hover:bg-hover',
        FOCUS_RING,
        className,
      )}
    >
      {cells.map((c, i) => (
        <span key={i} role="cell" className={cn('min-w-0 truncate', i === 0 ? 'text-body-sm text-primary' : 'text-body-sm text-secondary')}>
          {c}
        </span>
      ))}
    </div>
  )
}
