import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { cn } from './cn'
import { CalmIcon, type CalmIconName } from './icons'
import { FOCUS_RING } from './Button'

/* ─────────────────────────────────────────────────────────
   Calm navigation (obj 902310): NavItem (Figma 31:197), Sidebar (32:356),
   TopBar (32:1239) and BottomTabs (32:1282). Presentation only: the app
   shell card wires them to routes, gates and live counts.

   Operator's rule (comment 10): sidebar text is the lighter grey
   (text-secondary), never black; plain grey lines (line-default), no tan
   border. The selected item lifts to text-primary on bg-hover; a count on
   "Needs you" is ORANGE (sig-needs).
   ───────────────────────────────────────────────────────── */

export interface NavEntry {
  key: string
  label: string
  icon: CalmIconName
  href?: string
  /** A count bubble; `needs` paints it orange, `neutral` quiet grey. */
  count?: number
  countTone?: 'needs' | 'neutral'
  /** Shorter label for the phone bottom tabs. */
  shortLabel?: string
  /** Accessible name when it says more than the label (e.g. "Needs you, 3 waiting"). */
  ariaLabel?: string
  /** Called on hover / focus / touch-down: warm the page before the click. */
  onPrefetch?: () => void
}

function Count({ n, tone = 'neutral', floating = false }: { n: number; tone?: 'needs' | 'neutral'; floating?: boolean }) {
  if (n <= 0) return null
  return (
    <span
      data-tone={tone}
      data-testid="nav-count"
      className={cn(
        'inline-grid h-[18px] min-w-[18px] place-items-center rounded-pill px-1 text-caption font-medium tabular',
        tone === 'needs' ? 'bg-sig-needs text-on-inverse' : 'bg-inset text-secondary',
        floating && 'absolute -right-2 -top-1 ring-2 ring-[color:var(--bg-canvas)]',
      )}
    >
      {n > 99 ? '99+' : n}
    </span>
  )
}

/** One sidebar row: icon, label, optional count. A link when `href` is set. */
export function NavItem({
  label,
  icon,
  href,
  count,
  countTone,
  selected,
  disabled,
  onSelect,
  className,
  ariaLabel,
  onPrefetch,
  collapsible,
}: Omit<NavEntry, 'key' | 'shortLabel'> & {
  selected?: boolean
  disabled?: boolean
  onSelect?: (e: MouseEvent) => void
  className?: string
  /** Icon-only below lg (the label stays for screen readers and the tooltip). */
  collapsible?: boolean
}) {
  const cls = cn(
    'group relative flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label transition-colors duration-fast ease-out',
    collapsible && 'justify-center lg:justify-start',
    selected ? 'bg-hover text-primary' : 'text-secondary hover:bg-hover hover:text-primary active:bg-inset',
    disabled && 'pointer-events-none text-disabled',
    FOCUS_RING,
    className,
  )
  const body = (
    <>
      <CalmIcon name={icon} className="shrink-0" />
      <span className={cn('min-w-0 flex-1 truncate text-left', collapsible && 'sr-only lg:not-sr-only')}>{label}</span>
      {typeof count === 'number' && (
        <span aria-hidden="true" className={cn('inline-flex', collapsible && 'absolute right-0 top-0 lg:static')}>
          <Count n={count} tone={countTone} />
        </span>
      )}
    </>
  )
  const prefetch = onPrefetch ? { onPointerEnter: onPrefetch, onFocus: onPrefetch, onTouchStart: onPrefetch } : undefined
  const a11y = { 'aria-label': ariaLabel, title: collapsible ? (ariaLabel ?? label) : undefined }
  if (href && !disabled) {
    return (
      <a href={href} aria-current={selected ? 'page' : undefined} onClick={onSelect} className={cls} {...a11y} {...prefetch}>
        {body}
      </a>
    )
  }
  return (
    <button type="button" aria-current={selected ? 'page' : undefined} disabled={disabled} onClick={onSelect} className={cls} {...a11y} {...prefetch}>
      {body}
    </button>
  )
}

/** The desktop sidebar: brand, search, nav, and who/where at the foot. */
export function Sidebar({
  brand,
  items,
  activeKey,
  onNavigate,
  onSearch,
  searchHint,
  footer,
  className,
  label = 'Main',
  collapsible = false,
}: {
  brand: ReactNode
  items: NavEntry[]
  activeKey?: string
  /** Called on a nav click (the shell does client-side routing). */
  onNavigate?: (entry: NavEntry, e: MouseEvent) => void
  onSearch?: () => void
  /** Keyboard hint beside Search, e.g. "Ctrl K". */
  searchHint?: string
  /** The person + workspace row at the bottom. */
  footer?: ReactNode
  className?: string
  /** Accessible name of the nav landmark. */
  label?: string
  /** Icon-only rail below lg, full sidebar from lg up. */
  collapsible?: boolean
}) {
  return (
    <nav
      aria-label={label}
      className={cn(
        'flex h-full shrink-0 flex-col border-r border-line-default bg-sidebar px-2 py-3',
        collapsible ? 'w-14 lg:w-60' : 'w-60',
        className,
      )}
    >
      <div className={cn('flex h-9 items-center', collapsible ? 'justify-center lg:justify-start lg:px-2' : 'px-2')}>{brand}</div>
      {onSearch && (
        <button
          type="button"
          onClick={onSearch}
          aria-label={collapsible ? 'Search' : undefined}
          title={collapsible ? `Search${searchHint ? ` (${searchHint})` : ''}` : undefined}
          className={cn(
            'mt-2 flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary',
            collapsible && 'justify-center lg:justify-start',
            FOCUS_RING,
          )}
        >
          <CalmIcon name="search" className="shrink-0" />
          <span className={cn('flex-1 text-left', collapsible && 'hidden lg:inline')}>Search</span>
          {searchHint && <kbd data-testid="palette-shortcut" className={cn('font-mono text-mono text-tertiary', collapsible && 'hidden lg:inline')}>{searchHint}</kbd>}
        </button>
      )}
      <ul className="mt-3 flex flex-col gap-0.5">
        {items.map((it) => (
          <li key={it.key}>
            <NavItem
              label={it.label}
              icon={it.icon}
              href={it.href}
              count={it.count}
              countTone={it.countTone}
              ariaLabel={it.ariaLabel}
              onPrefetch={it.onPrefetch}
              collapsible={collapsible}
              selected={it.key === activeKey}
              onSelect={onNavigate ? (e) => onNavigate(it, e) : undefined}
            />
          </li>
        ))}
      </ul>
      {footer && <div className="mt-auto border-t border-line-default pt-3">{footer}</div>}
    </nav>
  )
}

/** The person + workspace row used at the foot of the Sidebar. */
export function SidebarFooter({ avatar, name, workspace, onClick }: { avatar: ReactNode; name: string; workspace?: string; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn('flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-fast hover:bg-hover', FOCUS_RING)}
    >
      {avatar}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-label text-secondary">{name}</span>
        {workspace && <span className="block truncate text-caption text-tertiary">{workspace}</span>}
      </span>
    </button>
  )
}

/** The page top bar: title on the left, page actions and the person on the right. */
export function TopBar({
  title,
  leading,
  actions,
  trailing,
  className,
}: {
  title: ReactNode
  /** A back button or menu toggle before the title (phone). */
  leading?: ReactNode
  actions?: ReactNode
  /** Usually the person's Avatar. */
  trailing?: ReactNode
  className?: string
}) {
  return (
    <header
      className={cn('flex h-14 shrink-0 items-center gap-3 border-b border-line-default bg-canvas px-4 sm:px-6', className)}
    >
      {leading}
      <h1 className="min-w-0 flex-1 truncate text-heading text-primary">{title}</h1>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      {trailing && <div className="shrink-0">{trailing}</div>}
    </header>
  )
}

/** The phone tab bar: icon over label, up to five tabs. */
export function BottomTabs({
  items,
  activeKey,
  onNavigate,
  className,
  style,
  label = 'Main',
}: {
  items: NavEntry[]
  activeKey?: string
  onNavigate?: (entry: NavEntry, e: MouseEvent) => void
  className?: string
  /** Inline style (the shell passes the safe-area insets). */
  style?: CSSProperties
  /** Accessible name of the nav landmark. */
  label?: string
}) {
  return (
    <nav
      aria-label={label}
      style={style}
      className={cn('w-full border-t border-line-default bg-canvas pb-[env(safe-area-inset-bottom)]', className)}
    >
      <div className="flex h-14 items-stretch">
      {items.map((it) => {
        const selected = it.key === activeKey
        const cls = cn(
          'flex min-w-0 flex-1 flex-col items-center justify-center gap-1 text-caption transition-colors duration-fast',
          selected ? 'font-medium text-primary' : 'text-secondary hover:text-primary',
          FOCUS_RING,
        )
        const body = (
          <>
            <span className="relative">
              <CalmIcon name={it.icon} size="lg" />
              {typeof it.count === 'number' && <span aria-hidden="true"><Count n={it.count} tone={it.countTone} floating /></span>}
            </span>
            <span className="max-w-full truncate">{it.shortLabel ?? it.label}</span>
          </>
        )
        const prefetch = it.onPrefetch ? { onPointerEnter: it.onPrefetch, onFocus: it.onPrefetch, onTouchStart: it.onPrefetch } : undefined
        return it.href ? (
          <a key={it.key} href={it.href} aria-current={selected ? 'page' : undefined} aria-label={it.ariaLabel} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </a>
        ) : (
          <button key={it.key} type="button" aria-current={selected ? 'page' : undefined} aria-label={it.ariaLabel} onClick={onNavigate ? (e) => onNavigate(it, e) : undefined} className={cls} {...prefetch}>
            {body}
          </button>
        )
      })}
      </div>
    </nav>
  )
}
