import { useEffect, useRef, type ReactNode } from 'react'
import { Tabs as TabsRoot, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { cn } from './cn'

export interface TabItem {
  key: string
  label: string
  count?: number
  /** Optional lucide icon before the label (e.g. a pinned thread). */
  icon?: ReactNode
  /** Drawn in text-disabled and skipped by the arrow keys. */
  disabled?: boolean
}

/* Tabs — the Calm tab row (Figma 31:188, obj 902310) on the UI SDK tabs
   behavior (obj 900819): one Tab stop, Left/Right/Home/End move and select,
   and `children` render in the selected tab's panel (role=tabpanel, labelled
   by its tab). Plain labels on a line-default rule; text-secondary at rest,
   text-primary on hover, and the selected tab gets text-primary plus a 2px
   accent-solid underline (the accent drives selection). Focus = the
   accent-focus ring; a disabled tab is text-disabled. Scrolls sideways on a
   phone, never the page.

   For a choice that filters one view rather than switching panels (a date
   range, a run kind), use SegmentedControl instead. */
export function Tabs({
  items,
  value,
  onChange,
  label,
  activation = 'automatic',
  className,
  rootClassName,
  panelClassName,
  onTabIntent,
  children,
}: {
  items: TabItem[]
  value: string
  onChange: (key: string) => void
  /** Accessible name of the tab list, e.g. "Settings sections". */
  label?: string
  /** `manual` waits for Enter/Space, for tabs that navigate or load. */
  activation?: 'automatic' | 'manual'
  className?: string
  /** Classes on the root around list + panels (only with `children`), e.g. a
      flex column so the panel can scroll inside a fixed-height popover. */
  rootClassName?: string
  panelClassName?: string
  /** Called when a tab is hovered, focused or pressed, before it is chosen:
      a chance to start loading its code or data (Settings, obj 902550). */
  onTabIntent?: (key: string) => void
  /** Content of the selected tab. Without it the tabs still drive `value`. */
  children?: ReactNode
}) {
  // On a phone the track scrolls sideways; keep the selected segment in view so a
  // deep link (e.g. /settings/email) does not open with no visible active tab
  // (QA obj 900621). Only the track scrolls, never the page.
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = listRef.current
    const el = list?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!list || !el || list.scrollWidth <= list.clientWidth) return
    const lr = list.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    if (er.left < lr.left) list.scrollLeft -= lr.left - er.left + 12
    else if (er.right > lr.right) list.scrollLeft += er.right - lr.right + 12
  }, [value])
  return (
    <TabsRoot
      value={value}
      onValueChange={(next) => {
        if (next != null) onChange(next)
      }}
      activation={activation}
      className={children == null ? 'contents' : rootClassName}
    >
      <TabsList
        ref={listRef}
        aria-label={label}
        // Sideways scroll only, scrollbar hidden (obj 902550): `overflow-x-auto`
        // alone makes the y axis scrollable too, and any 1px of overflow drew a
        // vertical scrollbar at the right end of the row.
        className={cn(
          'flex max-w-full gap-5 overflow-x-auto overflow-y-hidden border-b border-line-default [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          className,
        )}
      >
        {items.map((t) => (
          <TabsTab
            key={t.key}
            value={t.key}
            disabled={t.disabled}
            onPointerEnter={onTabIntent ? () => onTabIntent(t.key) : undefined}
            onPointerDown={onTabIntent ? () => onTabIntent(t.key) : undefined}
            onFocus={onTabIntent ? () => onTabIntent(t.key) : undefined}
            className={cn(
              'relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-sm px-0.5 text-label text-secondary transition-colors duration-fast ease-out',
              'after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-pill after:bg-transparent after:content-[""]',
              'hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-focus',
              'data-[selected]:text-primary data-[selected]:after:bg-accent-solid',
              'disabled:cursor-not-allowed disabled:text-disabled data-[disabled]:cursor-not-allowed data-[disabled]:text-disabled',
            )}
          >
            {t.icon}
            {t.label}
            {typeof t.count === 'number' && (
              <span className={cn('text-caption tabular', t.key === value ? 'text-secondary' : 'text-tertiary')}>{t.count}</span>
            )}
          </TabsTab>
        ))}
      </TabsList>
      {children != null &&
        items.map((t) => (
          <TabsPanel key={t.key} value={t.key} className={cn('focus-visible:outline-none', panelClassName)}>
            {t.key === value ? children : null}
          </TabsPanel>
        ))}
    </TabsRoot>
  )
}
