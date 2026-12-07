import { cn } from './cn'

/* ─────────────────────────────────────────────────────────
   Avatar (Figma 31:101, obj 902310). Two kinds:
     person = a round initial on bg-inverse (the "M" in the top bar)
     bot    = a rounded square with up to two initials on bg-inset
   An image (`src`) replaces the initials; the shape stays. `status` puts a
   small dot on the corner: working (accent), needs (orange), ok, off.
   Sizes: xs 20, sm 24, md 32, lg 40.
   ───────────────────────────────────────────────────────── */
export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg'
export type AvatarStatus = 'working' | 'needs' | 'ok' | 'off'

const BOX: Record<AvatarSize, string> = {
  xs: 'h-5 w-5 text-caption',
  sm: 'h-6 w-6 text-caption',
  md: 'h-8 w-8 text-label',
  lg: 'h-10 w-10 text-heading',
}
const DOT: Record<AvatarStatus, string> = {
  working: 'bg-accent-solid',
  needs: 'bg-sig-needs',
  ok: 'bg-sig-ok',
  off: 'bg-[color:var(--text-disabled)]',
}
const STATUS_LABEL: Record<AvatarStatus, string> = {
  working: 'working', needs: 'needs you', ok: 'idle', off: 'off',
}

/** "Example CTO" → "AC", "Operator" → "M" (persons take one letter, bots up to two). */
export function initialsOf(name: string, max: 1 | 2 = 2): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean)
  if (words.length === 0) return '?'
  const letters = max === 1 || words.length === 1 ? [words[0][0]] : [words[0][0], words[1][0]]
  return letters.join('').toUpperCase()
}

export function Avatar({
  name,
  kind = 'person',
  size = 'md',
  src,
  status,
  className,
}: {
  name: string
  kind?: 'person' | 'bot'
  size?: AvatarSize
  src?: string | null
  status?: AvatarStatus
  className?: string
}) {
  const label = status ? `${name}, ${STATUS_LABEL[status]}` : name
  return (
    <span
      role="img"
      aria-label={label}
      data-kind={kind}
      className={cn(
        'relative inline-grid shrink-0 select-none place-items-center font-medium',
        kind === 'person' ? 'rounded-pill bg-inverse text-on-inverse' : 'rounded-md border border-line-default bg-inset text-secondary',
        BOX[size],
        className,
      )}
    >
      {src ? (
        <img src={src} alt="" className={cn('h-full w-full object-cover', kind === 'person' ? 'rounded-pill' : 'rounded-md')} />
      ) : (
        <span aria-hidden="true">{initialsOf(name, kind === 'person' ? 1 : 2)}</span>
      )}
      {status && (
        <span
          aria-hidden="true"
          data-status={status}
          className={cn('absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-pill ring-2 ring-[color:var(--bg-canvas)]', DOT[status])}
        />
      )}
    </span>
  )
}
