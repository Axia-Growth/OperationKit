import type { MouseEvent, ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from './cn'

export interface BreadcrumbItem {
  /** Visible text. */
  label: ReactNode
  /** Where it goes. The last item (the page you are on) has none. */
  href?: string
  /** Full text for the hover tip and screen readers when `label` is cut short. */
  title?: string
  /** Stable hook for tests. */
  testId?: string
  /** Narrow screens cut the middle of the trail first: this item may shrink. */
  shrink?: boolean
  /** Extra classes on the item, e.g. a max width. */
  className?: string
}

/* Breadcrumb (obj 904935) — where this page sits: "Workspace > Board > Goal >
   Card". One row at every width: the items that may `shrink` are cut with an
   ellipsis, the rest keep their full text, so a phone still shows the whole
   trail on one line. The last item is the current page (`aria-current`) and is
   plain text. Every other item is a real link, so Cmd / middle click opens a
   new tab; a plain click goes through `onNavigate` (no page reload). */
export function Breadcrumb({
  items,
  onNavigate,
  className,
  label = 'Breadcrumb',
}: {
  items: BreadcrumbItem[]
  /** In-app navigation for a plain left click. Without it the link loads the page. */
  onNavigate?: (href: string) => void
  className?: string
  label?: string
}) {
  if (items.length === 0) return null
  const last = items.length - 1
  return (
    <nav aria-label={label} data-testid="breadcrumb" className={cn('min-w-0', className)}>
      <ol className="flex min-w-0 items-center gap-1 text-caption text-secondary">
        {items.map((item, i) => {
          const current = i === last
          const cut = item.shrink || current
          return (
            <li
              key={i}
              data-testid={item.testId}
              className={cn('flex items-center gap-1', cut ? 'min-w-0' : 'shrink-0', item.className)}
            >
              {i > 0 && <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0 text-tertiary" />}
              {item.href && !current ? (
                <a
                  href={item.href}
                  title={item.title}
                  onClick={(e: MouseEvent<HTMLAnchorElement>) => {
                    if (!onNavigate || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                    e.preventDefault()
                    onNavigate(item.href as string)
                  }}
                  className={cn(
                    'rounded-sm transition-colors duration-fast hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus',
                    cut ? 'min-w-0 truncate' : 'whitespace-nowrap',
                  )}
                >
                  {item.label}
                </a>
              ) : (
                <span
                  aria-current={current ? 'page' : undefined}
                  title={item.title}
                  className={cn(cut ? 'min-w-0 truncate' : 'whitespace-nowrap', current && 'text-primary')}
                >
                  {item.label}
                </span>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
