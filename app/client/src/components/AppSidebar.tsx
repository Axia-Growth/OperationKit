import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { ChevronsUpDown, LogOut, Moon, Sun } from 'lucide-react'
import { Sidebar, type NavEntry, type SidebarSection } from './ui/Navigation'
import { Avatar } from './ui/Avatar'
import { Tooltip } from './ui/Tooltip'
import { FOCUS_RING } from './ui/Button'
import { cn } from './ui/cn'
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuTrigger } from './ui/Menu'
import { OrgSwitcher } from './OrgSwitcher'
import { AlertBell } from './AlertBell'
import { UsageChip } from './UsageChip'
import { UpdateSidebarLink } from './settings/UpdateNotice'
import { SYSTEM_ROUTE } from '../lib/routes'
import { AppsSidebarSection, type MyApp } from './AppsNav'
import { displayName } from './decisions/home-view'

/* ─────────────────────────────────────────────────────────────────────────
   The ONE desktop navigation surface (obj 902359). Operator, 2026-12-05: "move the
   full menu to the left side navbar instead of having both. And then add a
   toggle to open/close the navbar and when closed just have icons."

   Top to bottom: brand + collapse toggle, the workspace switcher, Search (⌘K),
   the main nav, the admin pages (System, Agent setup), today's usage,
   notifications, the theme switch, and the person (Log out). Everything the
   old top bar and avatar menu held now lives here; the top bar keeps only the
   page title. Collapsed = icons with tooltips, counts still on the icons.
   The phone (below sm) keeps its own top bar and bottom tabs.
   ───────────────────────────────────────────────────────────────────────── */

export interface AppSidebarOrgSwitcher {
  organizations: { slug: string; label: string; short?: string }[]
  selected: string[]
  onChange: (next: string[]) => void
  canCreate: boolean
  onCreate: (name: string, slug: string) => Promise<unknown>
  loading: boolean
}

export function AppSidebar({
  collapsed,
  onToggleCollapsed,
  brand,
  items,
  sections,
  activeKey,
  onNavigate,
  onSearch,
  searchHint,
  org,
  username,
  workspaceLine,
  isAdmin,
  usageActive,
  onUsageClick,
  theme,
  onToggleTheme,
  onLogout,
  apps = [],
  className,
}: {
  collapsed: boolean
  onToggleCollapsed: () => void
  brand: ReactNode
  items: NavEntry[]
  sections: SidebarSection[]
  activeKey?: string
  onNavigate: (entry: NavEntry, e: ReactMouseEvent) => void
  onSearch: () => void
  searchHint?: string
  /** The workspace switcher, or null when there is nothing to switch to. */
  org: AppSidebarOrgSwitcher | null
  /** Null while signed out (no tools, no person). */
  username: string | null
  workspaceLine: string
  isAdmin: boolean
  usageActive: boolean
  onUsageClick: (e: ReactMouseEvent<HTMLAnchorElement>) => void
  theme: 'light' | 'dark'
  onToggleTheme: () => void
  onLogout: () => void
  /** Apps this person may use (obj 905401). Each opens in its own tab. */
  apps?: MyApp[]
  className?: string
}) {
  const themeLabel = theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'
  const ThemeIcon = theme === 'light' ? Moon : Sun
  const row = cn(
    'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary',
    collapsed && 'justify-center',
    FOCUS_RING,
  )
  const themeButton = (
    <button type="button" onClick={onToggleTheme} aria-label={themeLabel} data-testid="sidebar-theme" className={row}>
      <ThemeIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
      {!collapsed && <span aria-hidden="true" className="flex-1 text-left">{theme === 'light' ? 'Dark mode' : 'Light mode'}</span>}
    </button>
  )

  const tools = username ? (
    <div data-testid="sidebar-tools" className={cn('flex flex-col gap-0.5', collapsed && 'items-center')}>
      {/* Apps this person may use (obj 905401); nothing when there are none. */}
      <AppsSidebarSection apps={apps} collapsed={collapsed} />
      {/* Today's usage, always on screen for admins (obj 901866). */}
      <UsageChip
        enabled={isAdmin}
        iconOnly={collapsed}
        active={usageActive}
        onClick={onUsageClick}
        className={collapsed ? undefined : 'mb-1 w-full'}
      />
      {/* A newer version is waiting (obj 904177): admins only, shown only then. */}
      <UpdateSidebarLink enabled={isAdmin} collapsed={collapsed} href={SYSTEM_ROUTE} onClick={onUsageClick} />
      <AlertBell
        side="right"
        align="end"
        showLabel={!collapsed}
        className={collapsed ? 'h-8 w-8' : 'h-8 w-full px-2 text-label text-secondary'}
      />
      {collapsed ? <Tooltip content={themeLabel} side="right" type="description" delay={300}>{themeButton}</Tooltip> : themeButton}
    </div>
  ) : undefined

  const footer = username ? (
    <Menu>
      {/* obj 904935: collapsed = avatar only, so a tip (hover and keyboard focus) says whose menu it is. */}
      <Tooltip content={`Account menu: ${displayName(username)} · ${workspaceLine}`} side="right" type="description" delay={300} disabled={!collapsed}>
      <MenuTrigger
        aria-label="Account menu"
        data-testid="sidebar-person"
        className={cn(
          'flex w-full items-center gap-2.5 rounded-md py-1 text-left transition-colors duration-fast hover:bg-hover',
          collapsed ? 'justify-center px-0' : 'px-2',
          FOCUS_RING,
        )}
      >
        <Avatar name={username} kind="person" size="sm" />
        {!collapsed && (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-label text-secondary">{displayName(username)}</span>
              <span className="block truncate text-caption text-tertiary">{workspaceLine}</span>
            </span>
            <ChevronsUpDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-tertiary" />
          </>
        )}
      </MenuTrigger>
      </Tooltip>
      <MenuContent aria-label="Account" side={collapsed ? 'right' : 'top'} align={collapsed ? 'end' : 'start'} className="w-56">
        <MenuGroup>
          <MenuGroupLabel className="mb-1 border-b border-line-default px-2.5 pb-2">
            <span className="block text-label text-primary">{displayName(username)}</span>
            <span className="block truncate text-caption text-tertiary">{workspaceLine}</span>
          </MenuGroupLabel>
          <MenuItem value="logout" label="Log out" icon={<LogOut className="h-4 w-4" />} onSelect={onLogout}>
            Log out
          </MenuItem>
        </MenuGroup>
      </MenuContent>
    </Menu>
  ) : undefined

  const top = org ? (
    <div data-testid="sidebar-workspace" className={collapsed ? 'flex justify-center' : undefined}>
      <OrgSwitcher
        {...org}
        // obj 904935: the list opens directly under the switcher, lined up with
        // its left edge. It used to open to the right, over the board's filters.
        side="bottom"
        align="left"
        iconOnly={collapsed}
        triggerClassName={collapsed ? 'h-8 w-8 justify-center border-transparent bg-transparent px-0 hover:bg-hover' : 'w-full max-w-none text-xs'}
      />
    </div>
  ) : undefined

  return (
    <Sidebar
      label="Primary"
      collapsed={collapsed}
      onToggleCollapsed={onToggleCollapsed}
      className={className}
      brand={brand}
      top={top}
      items={items}
      sections={sections}
      activeKey={activeKey}
      onNavigate={onNavigate}
      onSearch={onSearch}
      searchHint={searchHint}
      tools={tools}
      footer={footer}
    />
  )
}
