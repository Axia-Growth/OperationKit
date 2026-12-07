import type { LucideIcon, LucideProps } from 'lucide-react'
import {
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronRight,
  Inbox,
  LayoutGrid,
  MoreHorizontal,
  Paperclip,
  Plus,
  Repeat,
  Search,
  Settings,
  Square,
  TriangleAlert,
  Workflow,
  X,
} from 'lucide-react'

/* ─────────────────────────────────────────────────────────
   The 17 Calm icons (Figma 31:6 – 31:76, obj 902310), drawn from lucide —
   the app's one icon family. Lucide strokes with `currentColor`, so every
   icon follows the text colour of whatever it sits in (a nav item's
   text-secondary, a primary button's accent-on-solid…). The stroke width is
   the app-wide default from main.tsx's LucideProvider.

   Use the Calm name, never a raw lucide import, for these slots so a later
   glyph swap is one line here:  <CalmIcon name="needs-you" />
   ───────────────────────────────────────────────────────── */
export const CALM_ICONS = {
  'needs-you': Inbox,
  bots: Bot,
  board: LayoutGrid,
  loops: Repeat,
  memory: Brain,
  workflows: Workflow,
  settings: Settings,
  search: Search,
  plus: Plus,
  attach: Paperclip,
  send: ArrowUp,
  stop: Square,
  chevron: ChevronRight,
  close: X,
  check: Check,
  alert: TriangleAlert,
  more: MoreHorizontal,
} satisfies Record<string, LucideIcon>

export type CalmIconName = keyof typeof CALM_ICONS

export const CALM_ICON_NAMES = Object.keys(CALM_ICONS) as CalmIconName[]

/** Icon sizes on the Calm grid: sm 14px (chips, meta), md 16px (nav, buttons), lg 20px (empty states). */
const SIZE = { sm: 14, md: 16, lg: 20 } as const

export function CalmIcon({
  name,
  size = 'md',
  ...rest
}: { name: CalmIconName; size?: keyof typeof SIZE } & Omit<LucideProps, 'size' | 'ref'>) {
  const Icon = CALM_ICONS[name]
  return <Icon aria-hidden="true" width={SIZE[size]} height={SIZE[size]} {...rest} />
}
