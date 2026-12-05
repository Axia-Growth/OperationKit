import { BrandLogo } from '../BrandLogo'
import type { LogoLayout } from '../BrandLogo'
import type { Branding } from '../../hooks/useBranding'

/* ─────────────────────────────────────────────────────────
   Logo (Figma 31:77, obj 902310) — the logo slot with its four kit
   orientations, swapped from Settings › Branding:
     mark + on="light"   the square mark on a light ground
     mark + on="dark"    the dark-ground mark (falls back to the light one)
     horizontal          the lockup used in the sidebar
     stacked             the two-line lockup (sign-in, empty states)
   A slot the install has not filled falls back as BrandLogo.pickLogo does
   (stacked → horizontal → mark → a monogram), so nothing is ever blank.
   ───────────────────────────────────────────────────────── */
export function Logo({
  layout = 'horizontal',
  on,
  size = 'sm',
  branding,
  className,
}: {
  layout?: LogoLayout
  /** The ground it sits on; default = the page theme. */
  on?: 'light' | 'dark'
  size?: 'sm' | 'md' | 'lg'
  /** A specific (e.g. draft) branding instead of the live one. */
  branding?: Branding
  className?: string
}) {
  return (
    <BrandLogo
      layout={layout}
      theme={on}
      size={size}
      showName={layout !== 'mark'}
      branding={branding}
      className={className}
    />
  )
}
