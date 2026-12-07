import { forwardRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { cn } from './cn'
import { Tooltip } from './Tooltip'

/* Button — the Calm button (Figma 31:132, obj 902310). Variants:
     primary   = accent-solid fill, accent-on-solid text — WHITE on the Blue
                 default and on Clay (Operator, comment 8); hover / press step to
                 accent-solid-hover / -press. `bg-accent` / `text-accent-fg`
                 are the Tailwind names of exactly those Calm tokens.
     secondary = raised surface + line-strong hairline (the default button)
     ghost     = transparent, text-secondary, bg-hover on hover
     danger    = quiet destructive: raised surface, sig-bad-text, tints
                 sig-bad on hover (Retry, Deny, row removes)
     destructive = sig-bad fill, text-on-danger, sig-bad-hover on hover —
                 the one irreversible confirm (Confirm modal, Delete)
   States: hover, press (active), keyboard focus (accent-focus ring on the
   canvas), disabled (bg-inset + text-disabled, never a faded accent) and
   loading (spinner, keeps its variant). Sizes meet the 44px mobile hit
   target at `md` via min-h. */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'destructive'
type Variant = ButtonVariant
// Control heights (polish F1): xs 24px, sm 32px, md 36px (44px on touch).
type Size = 'xs' | 'sm' | 'md'

const VARIANT: Record<Variant, string> = {
  primary:
    'bg-accent text-accent-fg hover:bg-accent-hover active:bg-accent-press border border-transparent',
  secondary:
    'bg-raised text-primary border border-line-strong hover:bg-hover active:bg-inset',
  ghost:
    'bg-transparent text-secondary border border-transparent hover:bg-hover hover:text-primary active:bg-inset',
  danger:
    'bg-raised text-sig-bad-text border border-line-strong hover:border-sig-bad/40 hover:bg-sig-bad-tint active:bg-sig-bad-tint',
  destructive:
    'bg-sig-bad text-on-danger border border-transparent hover:bg-sig-bad-hover active:bg-sig-bad-hover',
}
/* The hover / press look of each variant as plain classes, so the components
   preview can draw those states without a pointer. Button.test.tsx checks
   VARIANT carries exactly these behind hover: / active:. */
export const BUTTON_FORCED_STATE: Record<Variant, { hover: string; press: string }> = {
  primary: { hover: 'bg-accent-hover', press: 'bg-accent-press' },
  secondary: { hover: 'bg-hover', press: 'bg-inset' },
  ghost: { hover: 'bg-hover text-primary', press: 'bg-inset' },
  danger: { hover: 'border-sig-bad/40 bg-sig-bad-tint', press: 'bg-sig-bad-tint' },
  destructive: { hover: 'bg-sig-bad-hover', press: 'bg-sig-bad-hover' },
}
/** The keyboard-focus look as plain classes (same ring as FOCUS_RING). */
export const FORCED_FOCUS = 'ring-2 ring-accent-focus ring-offset-2 ring-offset-canvas'

/** For tests and the preview: the class list of one variant. */
export function buttonVariantClasses(v: Variant): string {
  return VARIANT[v]
}

/* Standard disabled token (QA r3 #2): a disabled control of ANY variant reads as
   a muted neutral — bg-inset + hairline + text-disabled — never a faded accent.
   Ghost stays transparent (no box appears on a disabled toolbar icon). A
   loading button keeps its variant. */
export const DISABLED =
  'disabled:cursor-not-allowed disabled:border-line-default disabled:bg-inset disabled:text-disabled disabled:shadow-none'
const DISABLED_GHOST = 'disabled:cursor-not-allowed disabled:bg-transparent disabled:text-disabled'
const disabledFor = (v: Variant) => (v === 'ghost' ? DISABLED_GHOST : DISABLED)

const SIZE: Record<Size, string> = {
  xs: 'h-6 px-2 text-xs gap-1',
  sm: 'h-8 px-3 text-label gap-1.5',
  md: 'min-h-[44px] sm:min-h-9 px-4 text-label gap-2',
}

/** Keyboard focus ring shared by every Calm control: accent-focus, offset on the canvas. */
export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus focus-visible:ring-offset-2 focus-visible:ring-offset-canvas'

/* Spinner — token-bound loading glyph. Reduced-motion safe (`.cc-spin`
   freezes the rotation; the ring still reads as a pending affordance). */
export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'cc-spin h-3.5 w-3.5 shrink-0 rounded-full border-2 border-current border-t-transparent',
        className,
      )}
      aria-hidden="true"
    />
  )
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  leftIcon?: ReactNode
  /** Pending state: shows a spinner, disables the control (kills double-submit),
      sets aria-busy. Keeps the label so width stays stable — no layout shift (audit OK-7). */
  loading?: boolean
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', leftIcon, loading, disabled, className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        'inline-flex select-none items-center whitespace-nowrap justify-center rounded-md font-medium',
        'transition-colors duration-fast ease-out',
        FOCUS_RING,
        VARIANT[variant],
        loading ? 'disabled:cursor-wait' : disabledFor(variant),
        SIZE[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner /> : leftIcon && <span className="shrink-0">{leftIcon}</span>}
      {children}
    </button>
  )
})

/* IconButton — square, icon-only action. 44px tap target on mobile. */
interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  /** md = 36px desktop control, sm = 28px for dense rows; both stay 44px on touch. */
  size?: 'sm' | 'md'
  label: string
  children: ReactNode
}
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { variant = 'ghost', size = 'md', label, className, children, ...rest },
  ref,
) {
  // The label is the accessible name AND a tooltip that shows on hover and on
  // keyboard focus (ui/Tooltip, obj 900819); the native title= showed on hover only.
  return (
    <Tooltip content={label} type="label">
      <button
        ref={ref}
        type="button"
        aria-label={label}
        className={cn(
          'inline-grid min-h-[44px] min-w-[44px] place-items-center rounded-md',
          size === 'sm' ? 'sm:min-h-7 sm:min-w-7' : 'sm:min-h-9 sm:min-w-9',
          'transition-colors duration-fast ease-out',
          FOCUS_RING,
          VARIANT[variant],
          disabledFor(variant),
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    </Tooltip>
  )
})
