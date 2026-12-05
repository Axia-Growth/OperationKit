import { useState, useEffect, useMemo, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react'
import { Moon, Sun } from 'lucide-react'
import { useBoardTheme } from '../preview/BoardShell'
import { useBranding } from '../hooks/useBranding'
import { BrandLogo } from './BrandLogo'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../context/nav'
import { useWorkspaces, invalidateWorkspacesCache } from '../hooks/useWorkspaces'
import { api } from '../lib/api'
import { OrgSwitcher } from './OrgSwitcher'
import type { Workspace } from '@operationkit/shared'
import { CommandPalette } from './lazy-overlays'
import { AlertBell } from './AlertBell'
import { useNeedsYouCount } from './decisions/NeedsYouBadge'
import { displayName } from './decisions/home-view'
import { useLoopsSummary } from './loops/loops-api'
import { UsageChip } from './UsageChip'
import { NavIcon, type NavIconName } from './nav-icons'
import { Sidebar, BottomTabs, type NavEntry } from './ui/Navigation'
import { Avatar } from './ui/Avatar'
import { CalmIcon, type CalmIconName } from './ui/icons'
import { IconButton } from './ui/Button'
import { commandPaletteShortcut } from '../lib/platform'
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator, MenuTrigger } from './ui/Menu'
import { HAS_CHAT_PAGE } from '../lib/optional-pages'
import { useOnScreenKeyboard } from '../hooks/useOnScreenKeyboard'
import { prefetchContext } from '../lib/kbContextData'
import { SYSTEM_ROUTE, LEGACY_SYSTEM_ROUTES, AGENTS_ROUTE, JOBS_ROUTE, LOOPS_ROUTE, FEED_ROUTE, NEEDS_YOU_ROUTE, agentsTabRoute } from '../lib/routes'
import { SAFE_BOTTOM, SAFE_TOP, SHELL_SIDE_INSETS } from '../lib/safeArea'

interface LayoutProps {
  children: ReactNode
  /** Selected workspace slugs. An empty array means "All Workspaces". */
  selectedWorkspaces: Workspace[]
  onWorkspacesChange: (ws: Workspace[]) => void
  /**
   * Page-scroll mode (obj 900680): the DOCUMENT scrolls instead of <main>.
   * The shell grows with its content, both top bars stick to the top, and
   * <main> no longer clips. Routes opt in through usesPageScroll() in
   * lib/routes.ts. Off = the fixed-height shell the board needs.
   */
  pageScroll?: boolean
}

/* ─────────────────────────────────────────────────────────────────────────
   Navigation IA — Calm app shell (obj 902311, Figma Sidebar 32:356, Top bar
   32:1239, Bottom tabs 32:1282). Builds on Sprint 4a (obj 900495).
   ----------------------------------------------------------------------------
     • NAV_ITEMS — one model, three renderings:
         desktop  a left SIDEBAR (brand, Search, the nav, the person + workspace
                  at the foot). Icon-only rail below lg, full from lg up.
         desktop  a TOP BAR over the page: page title, org switcher (pages that
                  read it), usage, alerts, theme, the account avatar.
         phone    a minimal top bar + the BOTTOM TABS (the `phone` items).
       Order (Figma): Needs you · Bots · Board · Feed · Memory · Workflows ·
       Settings. Needs you carries the ORANGE count of decisions waiting (Operator,
       comment 9). Sidebar text is the lighter grey, plain grey lines (comment 10).
       The Feed slot is card 8's page (every loop; obj 902222, renamed from
       Loops in obj 902316), shown only while settings.loops_enabled is on.
       Labels: Context → Memory (the URL stays /knowledge, a bookmark).
     • ACCOUNT_MENU — the avatar dropdown, the same on desktop and phone:
       Settings for everyone, then System and Bot setup for global admins, then
       Log out. On the phone it also carries Workflows (admins; no room in the
       five bottom tabs) and "Jump to page or card".

   The unfinished surfaces (Contacts, Strategies, Development, Notes, Status,
   the old project Feed) were removed in obj 900543; their old URLs redirect to
   the board (REMOVED_ROUTES in lib/routes.ts). /feed is the new loops Feed
   (obj 902316), a different page that took the free URL.
   ───────────────────────────────────────────────────────────────────────── */

type NavGate = 'admin' | 'chat' | 'loops'

interface NavItem {
  href: string
  label: string
  /** Shorter label for the 390px bottom bar, where the tabs share the width. */
  shortLabel?: string
  icon: CalmIconName
  aliases: string[]
  gate?: NavGate
  /** A count bubble: 'needs' = decisions waiting (orange), 'loops' = loops that need the person (grey). */
  badge?: 'needs' | 'loops'
  /** Shown in the phone bottom tabs (max five). */
  phone?: boolean
}

export const NAV_ITEMS: NavItem[] = [
  // The home of the Calm redesign: every decision waiting on the person, plus loops to close.
  { href: NEEDS_YOU_ROUTE, label: 'Needs you', icon: 'needs-you', aliases: [], badge: 'needs', phone: true },
  // Talking to a bot. Gated on the page being in the build. The href stays /chat (obj 900327).
  { href: '/chat', label: 'Bots', icon: 'bots', aliases: [], gate: 'chat', phone: true },
  { href: '/', label: 'Board', icon: 'board', aliases: ['/archive'], phone: true },
  // obj 902222, renamed Feed in obj 902316 (Calm redesign 8/9): every loop, decisions pinned. Only while
  // loops are on (the API answers 403 loops_disabled until settings.loops_enabled='1'). /loops redirects
  // here and a loop's page (/loops/<id>) lights this entry up.
  { href: FEED_ROUTE, label: 'Feed', icon: 'loops', aliases: [LOOPS_ROUTE], gate: 'loops', badge: 'loops', phone: true },
  // obj 900675 named it Context; the Calm design calls it Memory. URL unchanged.
  { href: '/knowledge', label: 'Memory', icon: 'memory', aliases: ['/docs'], phone: true },
  { href: JOBS_ROUTE, label: 'Workflows', icon: 'workflows', aliases: [], gate: 'admin' },
  { href: '/settings', label: 'Settings', icon: 'settings', aliases: [] },
]

/** One row of the avatar dropdown. */
export interface AccountMenuItem {
  href: string
  label: string
  icon: NavIconName
  /** Other paths that should light this row up (old URLs that redirect here). */
  aliases: string[]
  /** 'admin' rows are shown to global admins only. */
  section: 'account' | 'admin'
}

export const ACCOUNT_MENU: AccountMenuItem[] = [
  { href: '/settings',   label: 'Settings', icon: 'config',    aliases: [],                          section: 'account' },
  { href: SYSTEM_ROUTE,  label: 'System',   icon: 'dashboard', aliases: [...LEGACY_SYSTEM_ROUTES],    section: 'admin' },
  { href: AGENTS_ROUTE,  label: 'Bot setup', icon: 'system',    aliases: ['/agent-templates'],         section: 'admin' },
]


interface PaletteEntry {
  label: string
  keywords?: string[]
  onSelect: () => void
}

/** Extra words a palette row answers to — old names and close synonyms. */
const PALETTE_KEYWORDS: Record<string, string[]> = {
  '/chat': ['chat', 'assistant', 'running work', 'sessions'],
  '/': ['cards', 'kanban', 'home'],
  '/knowledge': ['context', 'knowledge base', 'docs', 'notes', 'wiki'],
  [NEEDS_YOU_ROUTE]: ['decisions', 'approvals', 'home', 'inbox'],
  [FEED_ROUTE]: ['loops', 'projects', 'goals', 'sign off'],
  [JOBS_ROUTE]: ['jobs', 'routines', 'runs'],
  '/settings': ['preferences', 'models', 'api', 'mcp', 'branding'],
  [SYSTEM_ROUTE]: ['health', 'status', 'usage', 'spend', 'cost'],
  [AGENTS_ROUTE]: ['agents', 'bots & skills', 'skills', 'registry'],
}

/** One row per label: the first one wins (the gated nav order). */
export function dedupePaletteItems<T extends { label: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter(i => {
    const k = i.label.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Pages that read the org selection, and so show the top-bar org switcher
 * (obj 900666): the board family plus Knowledge, Jobs and Agents.
 */
export function isOrgScopedPath(path: string): boolean {
  return path === '/' || path === '/archive'
    || /^\/w\/[\w-]+\/?$/.test(path)
    || /^\/o\/\d+\/?$/.test(path)
    || path === '/knowledge' || path.startsWith('/knowledge/')
    || path === FEED_ROUTE
    || path === JOBS_ROUTE || path === AGENTS_ROUTE
}

/** Visible height (keyboard open) under which the phone top bar also steps aside (obj 901376). */
const TIGHT_VISIBLE_PX = 520

/**
 * The top bar's title for a path: the nav page it belongs to, else the admin
 * page's own name, else the product name. Pages keep their own headings below.
 */
export function pageTitleFor(path: string, brandName: string): string {
  if (path === NEEDS_YOU_ROUTE) return 'Needs you'
  if (path === '/chat' || path.startsWith('/chat/')) return 'Bots'
  if (path === '/' || path === '/archive' || /^\/w\//.test(path) || /^\/o\//.test(path)) return 'Board'
  if (path === FEED_ROUTE || path === LOOPS_ROUTE) return 'Feed'
  if (path.startsWith(`${LOOPS_ROUTE}/`)) return 'Loop'
  if (path === '/knowledge' || path.startsWith('/knowledge/')) return 'Memory'
  if (path === JOBS_ROUTE) return 'Workflows'
  if (path === '/settings' || path.startsWith('/settings/')) return 'Settings'
  if (path === SYSTEM_ROUTE || (LEGACY_SYSTEM_ROUTES as readonly string[]).includes(path)) return 'System'
  if (path === AGENTS_ROUTE) return 'Bot setup'
  if (path === '/setup' || path.startsWith('/setup/')) return 'Setup'
  return brandName
}

export function Layout({ children, selectedWorkspaces, onWorkspacesChange, pageScroll = false }: LayoutProps) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const { workspaces: orgRecords, loading: orgsLoading, refresh: refreshOrgs, shortOf } = useWorkspaces()
  const currentPath = window.location.pathname
  // obj 901376: the phone keyboard covers the bottom of the layout viewport
  // without resizing it. While it is up the shell shrinks to the visible
  // height (fixed-height pages only; a page-scroll route scrolls the document
  // as before) and the bottom tab bar steps aside.
  const keyboard = useOnScreenKeyboard()
  const shellHeight = pageScroll ? null : keyboard.height
  const tightForTyping = shellHeight !== null && shellHeight < TIGHT_VISIBLE_PX
  useEffect(() => {
    if (shellHeight === null) return
    // iOS Safari also pans the page up to reveal the focused field. The shell
    // already fits the visible area, so that pan only pushes the top bar off
    // screen: put the page back at the top whenever it happens.
    const vv = window.visualViewport
    const pin = () => { if (window.scrollY !== 0 || (vv && vv.offsetTop !== 0)) window.scrollTo(0, 0) }
    pin()
    vv?.addEventListener('scroll', pin)
    window.addEventListener('scroll', pin)
    return () => {
      vv?.removeEventListener('scroll', pin)
      window.removeEventListener('scroll', pin)
    }
  }, [shellHeight])

  // Intercept plain left-clicks on nav anchors → in-app navigation (no reload).
  // Modified clicks (cmd/ctrl/shift/alt) and non-primary buttons fall through to
  // the real <a href> so middle/cmd-click still opens a new tab and URLs stay
  // shareable. Closes any open menus on a successful in-app nav.
  const onNavClick = (href: string) => (e: ReactMouseEvent<HTMLElement>) => {
    if (e.defaultPrevented) return
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(href)
    setUserMenu(null)
  }
  const isAdmin = user?.role === 'admin'
  const isSystemPath = currentPath === SYSTEM_ROUTE || (LEGACY_SYSTEM_ROUTES as readonly string[]).includes(currentPath)
  const { theme, toggleTheme } = useBoardTheme()
  const brandName = useBranding().name
  // The org switcher scopes the whole app (obj 900666). It shows on every page
  // that reads the selection: the board family plus Knowledge, Loops, Jobs and
  // Agents. Settings and admin pages do not read it.
  const showWorkspace = isOrgScopedPath(currentPath)

  const canSeeSettings = useMemo(() => {
    if (isAdmin) return true
    return user?.workspaces?.some(w => w.role === 'admin') ?? false
  }, [isAdmin, user?.workspaces])

  // Loops (obj 902222): the summary says whether loops are on (403 loops_disabled = off) and
  // how many need the person. Scoped to the top bar's workspace when exactly one is picked.
  const { summary: loopSummary, enabled: loopsOn } = useLoopsSummary({
    workspace: user && selectedWorkspaces.length === 1 ? selectedWorkspaces[0] : undefined,
  })
  const loopsBadge = loopSummary?.needs_person ?? 0
  // Decisions waiting on the person, across every bot and card (obj 901084).
  const { count: needsCount } = useNeedsYouCount()
  const needsBadge = needsCount ?? 0

  // Apply permission gating once, against the single nav model.
  const gatePass = (item: NavItem) => {
    if (item.gate === 'admin') return isAdmin
    if (item.gate === 'chat') return HAS_CHAT_PAGE
    if (item.gate === 'loops') return loopsOn === true
    return true
  }

  const navItems = useMemo(
    () => NAV_ITEMS.filter(gatePass),
    // gatePass reads isAdmin and loopsOn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isAdmin, loopsOn]
  )
  const badgeOf = (item: NavItem): number => (item.badge === 'loops' ? loopsBadge : item.badge === 'needs' ? needsBadge : 0)
  const navLabel = (item: NavItem): string => {
    const n = badgeOf(item)
    if (n <= 0) return item.label
    if (item.badge === 'needs') return `${item.label}, ${n} decision${n === 1 ? '' : 's'} waiting`
    return `${item.label}, ${n} need${n === 1 ? 's' : ''} you`
  }

  // Avatar dropdown rows the caller may see: account rows for everyone, the
  // Admin section for global admins only (same gate the items had under "More").
  const accountRows = useMemo(() => ACCOUNT_MENU.filter(i => i.section === 'account'), [])
  const adminRows = useMemo(() => (isAdmin ? ACCOUNT_MENU.filter(i => i.section === 'admin') : []), [isAdmin])

  const isActive = (item: NavItem) => {
    if (item.href === '/') return currentPath === '/' || currentPath === '/archive' || /^\/w\//.test(currentPath) || /^\/o\//.test(currentPath)
    if (item.href === FEED_ROUTE) return currentPath === FEED_ROUTE || currentPath === LOOPS_ROUTE || currentPath.startsWith(`${LOOPS_ROUTE}/`)
    if (item.href === '/knowledge') return currentPath === '/knowledge' || currentPath.startsWith('/knowledge/') || item.aliases.includes(currentPath)
    if (item.href === '/settings') return currentPath === '/settings' || currentPath.startsWith('/settings/')
    return currentPath === item.href || item.aliases.includes(currentPath)
  }
  const activeItem = navItems.find(isActive)
  const isMenuActive = (item: AccountMenuItem) =>
    currentPath === item.href || currentPath.startsWith(item.href + '/') || item.aliases.includes(currentPath)
  const menuActive = [...accountRows, ...adminRows].some(isMenuActive)

  const toEntry = (item: NavItem): NavEntry => ({
    key: item.href,
    href: item.href,
    label: item.label,
    shortLabel: item.shortLabel,
    icon: item.icon,
    count: item.badge ? badgeOf(item) : undefined,
    countTone: item.badge === 'needs' ? 'needs' : 'neutral',
    ariaLabel: badgeOf(item) > 0 ? navLabel(item) : undefined,
    // Memory (obj 900867): reaching for its link starts loading the page and its data.
    onPrefetch: item.href === '/knowledge' ? prefetchContext : undefined,
  })
  const sidebarEntries = useMemo(() => navItems.map(toEntry),
    // toEntry reads the badges.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [navItems, loopsBadge, needsBadge])
  const phoneEntries = useMemo(() => sidebarEntries.filter(e => navItems.find(i => i.href === e.key)?.phone), [sidebarEntries, navItems])
  const onEntryNav = (entry: NavEntry, e: ReactMouseEvent) => onNavClick(entry.href ?? '/')(e as ReactMouseEvent<HTMLElement>)

  // Organizations this caller may switch between. Admins see every org; a
  // member only the ones they belong to.
  const orgChoices = useMemo(() => {
    const memberSlugs = new Set((user?.workspaces ?? []).map(w => w.workspace))
    return (orgRecords ?? [])
      .filter(w => isAdmin || memberSlugs.has(w.slug))
      .map(w => ({ slug: w.slug, label: w.name || w.slug, short: shortOf(w.slug) }))
    // shortOf reads orgRecords, which is already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgRecords, isAdmin, user?.workspaces])
  // A member of exactly one org has nothing to switch to. Admins always get the
  // switcher — it is also where they create an organization (obj 900197 was
  // the bug where it vanished for an admin with a single org).
  const hideWorkspaceSelector = !isAdmin && orgChoices.length <= 1
  const createOrg = async (name: string, slug: string) => {
    await api.post('/admin/workspaces', { slug, name })
    // The roster is cached process-wide; drop it so the new org appears.
    invalidateWorkspacesCache()
    await refreshOrgs()
  }
  const orgSwitcherProps = {
    organizations: orgChoices,
    selected: selectedWorkspaces as string[],
    onChange: (next: string[]) => onWorkspacesChange(next as Workspace[]),
    canCreate: isAdmin,
    onCreate: createOrg,
    loading: orgsLoading,
  }
  // The workspace line under the person in the sidebar foot.
  const workspaceLine = selectedWorkspaces.length === 1
    ? (orgChoices.find(o => o.slug === selectedWorkspaces[0])?.label ?? selectedWorkspaces[0])
    : selectedWorkspaces.length > 1 ? `${selectedWorkspaces.length} workspaces` : 'All workspaces'

  // Which avatar menu is open. Desktop and mobile each have their own trigger.
  const [userMenu, setUserMenu] = useState<'desktop' | 'mobile' | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const paletteShortcut = useMemo(() => commandPaletteShortcut(), [])

  // ⌘K / Ctrl+K. A phone has no shortcut; it opens the palette from the
  // avatar menu instead (obj 901869).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen(o => !o)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // ⌘K palette lists the full gated nav set: the nav, avatar menu, then a
  // few deep links. Plain names only (obj 900807): no URL paths on screen, and
  // each page once. Old names (Knowledge, Context, Jobs…) still match through keywords.
  const paletteItems = useMemo(() => {
    const items: PaletteEntry[] = [...navItems, ...accountRows, ...adminRows].map(n => ({
      label: n.label,
      keywords: PALETTE_KEYWORDS[n.href],
      onSelect: () => { navigate(n.href) },
    }))
    items.push({ label: 'Integrations', keywords: ['connectors', 'github', 'google'], onSelect: () => { navigate('/settings/integrations') } })
    // obj 902333: put the app on the phone Home Screen (and connect it).
    items.push({ label: 'Phone app', keywords: ['home screen', 'iphone', 'install', 'add to home screen'], onSelect: () => { navigate('/settings/phone-app') } })
    if (canSeeSettings) {
      items.push({ label: 'Secrets', keywords: ['keys', 'credentials'], onSelect: () => { navigate('/settings/secrets') } })
    }
    if (isAdmin) {
      items.push(
        { label: 'Workspace settings', keywords: ['users', 'members'], onSelect: () => { navigate('/settings/workspaces') } },
        { label: 'Bot templates', keywords: ['starter', 'import'], onSelect: () => { navigate(agentsTabRoute('templates')) } },
        // obj 901869: one tap from the palette on a phone, where the Settings tab row scrolls.
        { label: 'Full Auto', keywords: ['auto merge', 'stop asking'], onSelect: () => { navigate('/settings/full-auto') } },
      )
    }
    return dedupePaletteItems(items)
  }, [navItems, accountRows, adminRows, canSeeSettings, isAdmin, navigate])

  // The avatar dropdown, identical on desktop and mobile, on the UI SDK menu
  // behavior (obj 900819): arrows, typeahead, Escape, focus back to the avatar.
  // Rows stay real links, so Cmd/middle-click still opens a new tab.
  // The phone menu also carries Workflows (admins; not one of the five bottom
  // tabs) and the palette (obj 901869: no keyboard shortcut on a phone).
  // Opened a frame later so the closing menu's focus return does not steal it.
  const renderAccountMenu = (username: string, phone = false) => {
    const rows: AccountMenuItem[] = [...accountRows, ...adminRows]
    const workflows = phone ? navItems.find(i => i.href === JOBS_ROUTE) : undefined
    return (
      <MenuContent aria-label="Account" side="bottom" align="end" className="w-60">
        <MenuGroup>
          <MenuGroupLabel className="mb-1 border-b border-line-default px-2.5 pb-2">
            <span className="block text-label text-primary">{displayName(username)}</span>
            <span className="block truncate text-caption text-tertiary">{workspaceLine}</span>
          </MenuGroupLabel>
          {rows.map(item => {
            const active = isMenuActive(item)
            return (
              <MenuItem
                key={item.href}
                value={item.href}
                label={item.label}
                current={active}
                icon={<NavIcon name={item.icon} variant={active ? 'solid' : 'outline'} className="h-4 w-4" />}
                onSelect={() => navigate(item.href)}
                render={<a href={item.href} onClick={e => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) e.preventDefault() }} />}
              >
                {item.label}
              </MenuItem>
            )
          })}
          {workflows && (
            <MenuItem
              value="workflows"
              label="Workflows"
              current={isActive(workflows)}
              icon={<CalmIcon name="workflows" className="h-4 w-4" />}
              onSelect={() => navigate(JOBS_ROUTE)}
            >
              Workflows
            </MenuItem>
          )}
        </MenuGroup>
        {phone && (
          <MenuItem
            value="jump"
            label="Jump to page or card"
            icon={<NavIcon name="search" className="h-4 w-4" />}
            onSelect={() => { requestAnimationFrame(() => setPaletteOpen(true)) }}
          >
            Jump to page or card
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem value="logout" label="Log out" onSelect={() => logout()}>
          Log out
        </MenuItem>
      </MenuContent>
    )
  }

  const themeButton = (size?: 'sm') => (
    <IconButton
      size={size}
      label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
      onClick={toggleTheme}
      className="text-secondary"
    >
      {theme === 'light' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
    </IconButton>
  )
  const pageTitle = pageTitleFor(currentPath, brandName)

  return (
    // overflow-x-hidden: platform-wide guarantee that no route can introduce a
    // horizontal scrollbar at 390px (the W8 mobile-clean shell constraint).
    // In page-scroll mode it is overflow-x-clip instead: same guarantee, but
    // clip does not make this div a scroll container, so the document scrolls
    // and the sticky top bars stick to the viewport.
    <div
      data-scroll-mode={pageScroll ? 'page' : 'container'}
      data-keyboard={keyboard.open ? 'open' : undefined}
      className={pageScroll
        ? 'flex min-h-full overflow-x-clip bg-canvas'
        : 'flex h-full overflow-x-hidden bg-canvas'}
      // obj 901376: with the phone keyboard up, the fixed-height shell is as
      // tall as the VISIBLE viewport, so a page's composer sits on the keyboard.
      // obj 902333: side insets for the notch / rounded corners in landscape
      // (index.html has viewport-fit=cover, so the page runs edge to edge).
      style={shellHeight !== null ? { ...SHELL_SIDE_INSETS, height: shellHeight } : SHELL_SIDE_INSETS}
    >
      {/* ── Desktop sidebar (Figma 32:356) ──
          Brand, Search (the ⌘K palette: pages, settings and cards by number),
          the nav with the orange Needs you count, and the person + workspace
          at the foot. An icon rail below lg so the page keeps its width. */}
      <Sidebar
        label="Primary"
        collapsible
        className={`hidden sm:flex ${pageScroll ? 'sticky top-0 h-screen' : ''}`}
        brand={
          <a href="/" aria-label={`${brandName} home`} onClick={onNavClick('/')} className="flex min-w-0 items-center rounded-md">
            <span className="lg:hidden"><BrandLogo theme={theme} size="sm" showName={false} allowWordmark={false} /></span>
            <span className="hidden lg:flex"><BrandLogo theme={theme} size="sm" /></span>
          </a>
        }
        items={sidebarEntries}
        activeKey={activeItem?.href}
        onNavigate={onEntryNav}
        onSearch={() => setPaletteOpen(true)}
        searchHint={paletteShortcut}
        footer={user ? (
          <div data-testid="sidebar-person" className="flex items-center justify-center gap-2.5 px-0 py-1 lg:justify-start lg:px-2" title={`${displayName(user.username)} · ${workspaceLine}`}>
            <Avatar name={user.username} kind="person" size="sm" />
            <span className="hidden min-w-0 flex-1 lg:block">
              <span className="block truncate text-label text-secondary">{displayName(user.username)}</span>
              <span className="block truncate text-caption text-tertiary">{workspaceLine}</span>
            </span>
          </div>
        ) : undefined}
      />

      <div className={pageScroll ? 'flex min-w-0 flex-1 flex-col' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
      {/* ── Desktop top bar (Figma 32:1239) ──
          The page title on the left; on the right the org switcher (pages that
          read it), today's usage, alerts, theme and the account avatar. */}
      <header
        data-testid="desktop-top-bar"
        className={`${pageScroll ? 'sticky top-0 z-30 ' : ''}hidden min-h-14 shrink-0 items-center gap-3 border-b border-line-default bg-canvas px-4 sm:flex lg:px-6`}
        // obj 902333: an unfolded phone (or a tablet) is wide enough for this bar; keep it below the status bar.
        style={{ paddingTop: `${SAFE_TOP}` }}
      >
        <h1 data-testid="top-bar-title" className="min-w-0 flex-1 truncate text-heading text-primary">{pageTitle}</h1>
        <div className="flex min-w-0 shrink-0 items-center justify-end gap-1">
          {showWorkspace && !hideWorkspaceSelector && (
            <div data-testid="top-bar-workspace" className="mr-1 min-w-0">
              <OrgSwitcher {...orgSwitcherProps} align="right" triggerClassName="text-xs max-w-[10rem] lg:max-w-[16rem]" />
            </div>
          )}
          {user && (
            <>
              {/* Today's usage, always on screen for admins (obj 901866). */}
              <UsageChip enabled={isAdmin} className="mr-1" active={isSystemPath} onClick={onNavClick(SYSTEM_ROUTE)} />
              <AlertBell />
              {themeButton()}
              <Menu open={userMenu === 'desktop'} onOpenChange={o => setUserMenu(o ? 'desktop' : null)}>
                <MenuTrigger
                  aria-label="Account menu"
                  className={`ml-1 inline-flex items-center rounded-pill outline-none ring-offset-2 ring-offset-[color:var(--bg-canvas)] transition-shadow duration-fast focus-visible:ring-2 focus-visible:ring-accent-focus ${
                    menuActive || userMenu === 'desktop' ? 'ring-2 ring-[color:var(--line-strong)]' : ''
                  }`}
                >
                  <Avatar name={user.username} kind="person" size="md" />
                </MenuTrigger>
                {renderAccountMenu(user.username)}
              </Menu>
            </>
          )}
        </div>
      </header>

      {/* ── Phone top bar (minimal) ── */}
      {/* obj 901376: on a short screen the keyboard leaves ~330px (iPhone, Safari
          bars showing). The page being typed in needs all of it, so this bar
          steps aside until the keyboard closes. */}
      <header className={`${pageScroll ? 'sticky top-0 z-30 ' : ''}${tightForTyping ? 'hidden' : 'flex'} shrink-0 items-center justify-between gap-2 border-b border-line-default bg-canvas px-3 py-0.5 sm:hidden`}
        style={{ paddingTop: `calc(0.125rem + ${SAFE_TOP})` }}
      >
        <a href="/" aria-label={`${brandName} home`} onClick={onNavClick('/')} className="flex shrink-0 items-center rounded-md">
          <BrandLogo theme={theme} size="sm" showName={false} allowWordmark={false} />
        </a>
        {showWorkspace && !hideWorkspaceSelector ? (
          // obj 901866: an admin's bar also carries the usage chip, so the
          // switcher gives up 2rem to keep the row inside 390px.
          <OrgSwitcher {...orgSwitcherProps} triggerClassName={`text-xs py-1 ${isAdmin ? 'max-w-[9rem]' : 'max-w-[11rem]'}`} />
        ) : (
          <span data-testid="phone-title" className="min-w-0 flex-1 truncate text-heading text-primary">{pageTitle}</span>
        )}

        {user && (
          <div className="flex items-center">
            <UsageChip enabled={isAdmin} compact className="mr-0.5" active={isSystemPath} onClick={onNavClick(SYSTEM_ROUTE)} />
            <AlertBell />
            {/* 44px tap target on the phone bar (obj 900807); IconButton is 44px below sm. */}
            {themeButton('sm')}
            <Menu open={userMenu === 'mobile'} onOpenChange={o => setUserMenu(o ? 'mobile' : null)}>
              <MenuTrigger
                aria-label="Account menu"
                // 44px tap target (obj 900807); the visible circle stays 28px.
                className="group flex h-11 w-11 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent-focus"
              >
                <span className={menuActive || userMenu === 'mobile' ? 'rounded-pill ring-2 ring-[color:var(--line-strong)]' : ''}>
                  <Avatar name={user.username} kind="person" size="sm" />
                </span>
              </MenuTrigger>
              {renderAccountMenu(user.username, true)}
            </Menu>
          </div>
        )}
      </header>

      {/* ── Main content ── */}
      <main className={`flex-1 ${pageScroll ? '' : 'min-h-0 overflow-hidden '}${keyboard.open ? '' : 'pb-[calc(3.5rem+env(safe-area-inset-bottom))] '}sm:pb-0`}>{children}</main>
      </div>

      {/* ── Phone bottom tabs (Figma 32:1282): Needs you, Bots, Board, Feed, Memory ── */}
      {/* obj 901376: gone while the phone keyboard is up — it was drawn half
          behind the keyboard and took room from the page; back when it closes. */}
      <BottomTabs
        label="Primary"
        className={`fixed bottom-0 left-0 right-0 z-40 sm:hidden${keyboard.open ? ' hidden' : ''}`}
        items={phoneEntries}
        style={{ ...SHELL_SIDE_INSETS, paddingBottom: SAFE_BOTTOM }}
        activeKey={activeItem?.href}
        onNavigate={onEntryNav}
      />

      {/* ⌘K palette. Desktop: the shortcut or Search in the sidebar. Phone: the
          avatar menu's "Jump to page or card" row (obj 901869). */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={paletteItems}
        onOpenCard={id => navigate(`/o/${id}`)}
      />
    </div>
  )
}
