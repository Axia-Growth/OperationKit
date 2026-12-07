import { DEFAULT_BRAND_NAME, useBrandingState, type Branding } from '../hooks/useBranding'
import { cn } from './ui/cn'

export type BrandMarkChoice =
  | { kind: 'wordmark'; src: string }
  | { kind: 'stacked'; src: string }
  | { kind: 'icon'; src: string }
  | { kind: 'monogram'; letter: string }

/** The logo kit's layouts (Calm logo kit, Figma 40:102, obj 902309). Each one
 * resolves to a light- or dark-background file per theme, from the logos set in
 * Settings › Branding:
 *   mark        icon (light bg) / icon_dark (dark bg)
 *   horizontal  wordmark / wordmark_dark   (the horizontal lockup)
 *   stacked     stacked / stacked_dark     (the stacked lockup)
 * The default is the shipped Operation Kit logo set. */
export type LogoLayout = 'mark' | 'horizontal' | 'stacked'

/** The mark (square icon) for a theme: the dark-bg file on dark when set. */
function markFor(b: Branding, theme: 'light' | 'dark'): BrandMarkChoice {
  const icon = theme === 'dark' ? (b.icon_dark_url || b.icon_url) : b.icon_url
  if (icon) return { kind: 'icon', src: icon }
  return { kind: 'monogram', letter: (b.name.trim()[0] || '•').toUpperCase() }
}

/**
 * Which logo file to show for a layout and theme (obj 902309). Every brand
 * surface goes through this, so nothing hardcodes a logo. A layout whose file
 * is not set falls back: stacked → horizontal → mark → a monogram of the brand
 * name on the install's accent. The server stops sending the shipped default
 * files once an install is white-labeled (own name or any upload), so a
 * renamed install without uploads gets the monogram — never the default mark.
 */
export function pickLogo(b: Branding, layout: LogoLayout, theme: 'light' | 'dark'): BrandMarkChoice {
  if (layout === 'stacked') {
    const stacked = theme === 'dark' ? (b.stacked_dark_url || b.stacked_url) : b.stacked_url
    if (stacked) return { kind: 'stacked', src: stacked }
  }
  if (layout !== 'mark') {
    const wordmark = theme === 'dark' ? (b.wordmark_dark_url || b.wordmark_url) : b.wordmark_url
    if (wordmark) return { kind: 'wordmark', src: wordmark }
  }
  return markFor(b, theme)
}

/**
 * Which mark to show for this install (obj 900543) — the header / sign-in
 * rule: the horizontal lockup when allowed, else the mark. Kept for existing
 * callers; it is pickLogo with the horizontal or mark layout.
 */
export function pickBrandMark(b: Branding, theme: 'light' | 'dark', opts: { allowWordmark?: boolean } = {}): BrandMarkChoice {
  return pickLogo(b, (opts.allowWordmark ?? true) ? 'horizontal' : 'mark', theme)
}

function currentTheme(): 'light' | 'dark' {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

const SIZES = {
  sm: { box: 'h-7 w-7 text-sm', word: 'h-6 max-w-[150px]', stack: 'h-12 max-w-[120px]', name: 'max-w-[200px] text-base' },
  md: { box: 'h-8 w-8 text-base', word: 'h-7 max-w-[200px]', stack: 'h-16 max-w-[160px]', name: 'text-lg' },
  lg: { box: 'h-11 w-11 text-xl', word: 'h-10 max-w-[260px]', stack: 'h-24 max-w-[220px]', name: 'text-2xl' },
} as const

/** The install's logo lockup. `showName` adds the brand name beside an icon
 * or monogram (a wordmark already contains it). */
export function BrandLogo({
  theme,
  size = 'sm',
  showName = true,
  allowWordmark = true,
  layout,
  branding: override,
  className,
}: {
  theme?: 'light' | 'dark'
  size?: keyof typeof SIZES
  showName?: boolean
  allowWordmark?: boolean
  /** Logo kit layout; default = horizontal (or mark when allowWordmark is false). */
  layout?: LogoLayout
  /** Render a specific (e.g. draft) branding instead of the live one. */
  branding?: Branding
  className?: string
}) {
  const live = useBrandingState()
  const branding = override ?? live.branding
  const loaded = override ? true : live.loaded
  const sz = SIZES[size]
  if (!loaded) {
    // Neutral placeholder until /api/branding answers — never the default brand.
    return <span data-testid="brand-logo-pending" aria-hidden="true" className={cn('inline-block rounded-md bg-surface-3', sz.box, className)} />
  }
  const mark = pickLogo(branding, layout ?? (allowWordmark ? 'horizontal' : 'mark'), theme ?? currentTheme())
  const name = branding.name || DEFAULT_BRAND_NAME
  return (
    <span data-testid="brand-logo" data-mark={mark.kind} className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      {mark.kind === 'wordmark' && (
        <img src={mark.src} alt={name} className={cn('w-auto object-contain object-left', sz.word)} />
      )}
      {mark.kind === 'stacked' && (
        <img src={mark.src} alt={name} className={cn('w-auto object-contain', sz.stack)} />
      )}
      {mark.kind === 'icon' && (
        <img src={mark.src} alt={showName ? '' : name} className={cn('shrink-0 rounded-md object-contain', sz.box)} />
      )}
      {mark.kind === 'monogram' && (
        <span
          aria-hidden={showName ? 'true' : undefined}
          aria-label={showName ? undefined : name}
          className={cn('grid shrink-0 place-items-center rounded-md bg-accent font-brand font-bold leading-none text-accent-fg', sz.box)}
        >
          {mark.letter}
        </span>
      )}
      {mark.kind !== 'wordmark' && mark.kind !== 'stacked' && showName && (
        <span className={cn('truncate font-brand font-semibold leading-none tracking-tight text-fg-0', sz.name)}>{name}</span>
      )}
    </span>
  )
}
