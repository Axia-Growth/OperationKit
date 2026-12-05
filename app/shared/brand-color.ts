/**
 * Accent derivation for white-labeling (obj 900750).
 *
 * The UI is neutral (the Calm greys, obj 902309) in both themes; the install's brand
 * is ONE accent colour. Everything else an accent needs — hover / pressed
 * shades, a readable text-on-accent colour, and an accent TEXT colour that
 * stays legible on the light and dark neutral grounds — is derived from that
 * single hex here, so re-branding is "set the accent, upload a logo".
 *
 * Shared by the server (branding-config fills unset hover/press/fg from the
 * accent) and the client (applyBrandTokens sets the per-theme accent-text
 * tokens), so both sides always agree. Pure, dependency-free colour math.
 */

type RGB = [number, number, number]

/** Neutral grounds the accent has to read on (mirror the Calm tokens in
 * index.css, obj 902309). Every surface an accent-coloured link, icon or
 * selected-row marker can sit on is listed — canvas, sidebar, raised, inset,
 * hover, pressed and the selected row — so the derived accent text clears
 * 4.5:1 on all of them. `ink` is the text colour (the lift target), not a
 * ground. */
export const NEUTRAL_GROUNDS = {
  light: { canvas: '#ffffff', subtle: '#f7f7f5', inset: '#f4f4f2', hover: '#efefed', pressed: '#e8e8e5', selected: '#e3e3e0', ink: '#2c2c2b' },
  dark: { canvas: '#191919', subtle: '#202020', field: '#1c1c1c', inset: '#2a2a2a', hover: '#2f2f2f', pressed: '#353533', selected: '#383836', ink: '#ebebea' },
} as const

/** The grounds of a theme the derived accent text must clear 4.5:1 on. */
export function neutralGroundsFor(theme: 'light' | 'dark'): string[] {
  return Object.entries(NEUTRAL_GROUNDS[theme]).filter(([k]) => k !== 'ink').map(([, v]) => v)
}

export function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex.trim())
  if (!m) return null
  let h = m[1]
  if (h.length === 3) h = h.split('').map(c => c + c).join('')
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) as RGB
}

export function toHex([r, g, b]: RGB): string {
  return '#' + [r, g, b].map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('').toUpperCase()
}

/** sRGB mix: `p` of `a` + `1-p` of `b` (same maths as CSS color-mix in srgb). */
export function mixHex(a: string, b: string, p: number): string {
  const A = parseHex(a), B = parseHex(b)
  if (!A || !B) return a
  return toHex(A.map((v, i) => v * p + B[i] * (1 - p)) as RGB)
}

export function relativeLuminance(hex: string): number {
  const c = parseHex(hex)
  if (!c) return 0
  const [r, g, b] = c.map(v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.1 contrast ratio, 1..21. */
export function contrastRatio(a: string, b: string): number {
  const [x, y] = [relativeLuminance(a), relativeLuminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

/** Mixes `color` toward `target` in 5% steps until it reaches `min` contrast on
 * EVERY ground (or hits the target). Keeps as much of the hue as possible. */
function liftUntil(color: string, target: string, grounds: string[], min: number, startAt = 1): string {
  for (let p = startAt; p >= 0; p -= 0.05) {
    const c = mixHex(color, target, p)
    if (grounds.every(g => contrastRatio(c, g) >= min)) return c
  }
  return target.toUpperCase()
}

export interface DerivedAccent {
  /** Hover fill: a touch darker than the accent (both themes). */
  hover: string
  /** Pressed fill: darker again. */
  press: string
  /** Text/icon colour ON the accent fill (accent-on-solid): white or black. */
  fg: string
  /** Accent-coloured text/links/icons on the LIGHT neutral grounds (≥ 4.5:1). */
  textLight: string
  /** Accent-coloured text/links/icons on the DARK neutral grounds (≥ 4.5:1). */
  textDark: string
  /** Focus ring on the light grounds: the accent itself when it clears 3:1
   * (WCAG non-text contrast) on the canvas and sidebar, else the readable
   * accent text. */
  focusLight: string
  /** Focus ring on the dark grounds (same rule). */
  focusDark: string
}

export const ON_SOLID_WHITE = '#FFFFFF'
export const ON_SOLID_BLACK = '#191919'

/** The minimum contrast white text needs on a solid accent to be used
 * (WCAG AA for large text and UI components). Calm buttons are medium
 * weight; Operator's rule is white text on accent buttons, so white wins
 * whenever it is readable, and black only on light accents (yellow, lime,
 * pale pastels) where white would wash out. */
export const ON_SOLID_WHITE_MIN = 3

/** accent-on-solid: white or black text on a solid accent fill, by contrast. */
export function onSolidFor(accent: string): string {
  const base = parseHex(accent) ? toHex(parseHex(accent)!) : DEFAULT_ACCENT
  const white = contrastRatio(ON_SOLID_WHITE, base)
  return white >= ON_SOLID_WHITE_MIN || white >= contrastRatio(ON_SOLID_BLACK, base) ? ON_SOLID_WHITE : ON_SOLID_BLACK
}

/** The shipped accent: the Calm "Blue" brand (Figma node 40:508). */
export const DEFAULT_ACCENT = '#1084FE'

/** Everything an install's single accent needs, derived from that one hex. */
export function deriveAccent(accent: string): DerivedAccent {
  const base = parseHex(accent) ? toHex(parseHex(accent)!) : DEFAULT_ACCENT
  const L = NEUTRAL_GROUNDS.light
  const textLight = liftUntil(base, L.ink, neutralGroundsFor('light'), 4.5)
  const textDark = liftUntil(base, '#ffffff', neutralGroundsFor('dark'), 4.5, 0.8)
  // A focus ring is drawn around a control on the page / sidebar ground.
  const clears = (c: string, theme: 'light' | 'dark') =>
    [NEUTRAL_GROUNDS[theme].canvas, NEUTRAL_GROUNDS[theme].subtle].every(g => contrastRatio(c, g) >= 3)
  return {
    hover: mixHex(base, '#000000', 0.88),
    press: mixHex(base, '#000000', 0.78),
    fg: onSolidFor(base),
    textLight,
    textDark,
    focusLight: clears(base, 'light') ? base : textLight,
    focusDark: clears(base, 'dark') ? base : textDark,
  }
}

/** The eight saved branding tokens (server branding-config / client useBranding). */
export interface BrandTokenInput {
  accent: string
  accentHover: string
  accentPress: string
  accentFg: string
  verify: string
  verifyOnDark: string
  caution: string
  cautionOnDark: string
  /** Optional exact values from a designed brand kit (e.g. the Calm "Clay"
   * brand, Figma 40:532). When absent — the normal case: Settings › Branding
   * saves only the eight tokens above — they are derived from the accent. */
  accentTint?: string
  accentText?: string
  accentTextDark?: string
}

/** The CSS custom properties one branding token set publishes (obj 902309).
 * ONE function for both the server's first-paint `<style id="brand-tokens">`
 * (routes/branding.ts) and the client's applyBrandTokens / live preview
 * (hooks/useBranding.ts), so the two can never disagree.
 *
 * Carries the Calm accent set (accent-solid, -solid-hover, -solid-press,
 * -on-solid) directly, plus the legacy inputs (--accent, --accent-hover, …)
 * and the per-theme derived text / focus colours index.css reads
 * (--brand-accent-text[-dark], --brand-accent-focus[-dark]). accent-tint is
 * computed in CSS from accent-solid unless a brand kit gives it exactly
 * (--brand-accent-tint). */
export function brandCssVars(tokens: BrandTokenInput): Record<string, string> {
  const d = deriveAccent(tokens.accent)
  const kit: Record<string, string> = {}
  if (tokens.accentTint) kit['--brand-accent-tint'] = tokens.accentTint
  return {
    ...kit,
    '--accent': tokens.accent,
    '--accent-hover': tokens.accentHover,
    '--accent-press': tokens.accentPress,
    '--accent-fg': tokens.accentFg,
    '--accent-solid': tokens.accent,
    '--accent-solid-hover': tokens.accentHover,
    '--accent-solid-press': tokens.accentPress,
    '--accent-on-solid': tokens.accentFg,
    '--brand-accent-text': tokens.accentText || d.textLight,
    '--brand-accent-text-dark': tokens.accentTextDark || d.textDark,
    '--brand-accent-focus': d.focusLight,
    '--brand-accent-focus-dark': d.focusDark,
    '--brand-verify': tokens.verify,
    '--brand-verify-on-dark': tokens.verifyOnDark,
    '--brand-caution': tokens.caution,
    '--brand-caution-on-dark': tokens.cautionOnDark,
  }
}
