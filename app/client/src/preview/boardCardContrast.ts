import { contrastRatio, parseHex, toHex } from '../../../shared/brand-color'

/**
 * Contrast of the board card's text tokens, read from index.css (obj 904934).
 * Resolves the small subset of CSS the tokens use: hex (with or without
 * alpha), `var(--x, fallback)`, and `color-mix(in srgb, A p%, B)`.
 * Used by boardCardContrast.test.ts; not part of the app bundle.
 */
export type Theme = 'light' | 'dark'
type Rgba = [number, number, number, number]

function block(css: string, startMarker: string): Record<string, string> {
  const start = css.indexOf(startMarker)
  if (start < 0) throw new Error(`index.css: no block "${startMarker}"`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('\n}', open)
  const out: Record<string, string> = {}
  for (const m of css.slice(open + 1, close).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim()
  return out
}

/** The token table of a theme: dark is the light table with the dark block's overrides. */
export function themeTokens(css: string, theme: Theme): Record<string, string> {
  // The branding inputs (--accent …) sit on `:root {`; the Calm core on `:root,\n.theme-scope-light`.
  const light = { ...block(css, ':root {'), ...block(css, ':root,\n.theme-scope-light') }
  return theme === 'light' ? light : { ...light, ...block(css, ':root[data-theme="dark"],\n.theme-scope-dark') }
}

function splitTop(s: string): string[] {
  const parts: string[] = []
  let depth = 0, cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = '' } else cur += ch
  }
  parts.push(cur.trim())
  return parts
}

function resolve(value: string, tokens: Record<string, string>): Rgba {
  const v = value.trim()
  if (v === 'transparent') return [0, 0, 0, 0]
  if (v === 'white') return [255, 255, 255, 1]
  if (v.startsWith('#')) {
    const rgb = parseHex(v)
    if (!rgb) throw new Error(`bad colour ${v}`)
    const hex = v.slice(1)
    return [...rgb, hex.length === 8 ? parseInt(hex.slice(6), 16) / 255 : 1]
  }
  if (v.startsWith('var(')) {
    const [name, ...fallback] = splitTop(v.slice(4, -1))
    const set = tokens[name]
    if (set !== undefined) return resolve(set, tokens)
    if (fallback.length) return resolve(fallback.join(','), tokens)
    throw new Error(`token ${name} is not set`)
  }
  if (v.startsWith('color-mix(')) {
    const [space, a, b] = splitTop(v.slice('color-mix('.length, -1))
    if (space !== 'in srgb') throw new Error(`unsupported ${v}`)
    const am = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(a)
    if (!am) throw new Error(`unsupported ${v}`)
    const p = Number(am[2]) / 100
    const A = resolve(am[1], tokens), B = resolve(b, tokens)
    // CSS color-mix: premultiplied by alpha.
    const alpha = A[3] * p + B[3] * (1 - p)
    if (alpha === 0) return [0, 0, 0, 0]
    const ch = (i: number) => (A[i] * A[3] * p + B[i] * B[3] * (1 - p)) / alpha
    return [ch(0), ch(1), ch(2), alpha]
  }
  throw new Error(`unsupported colour value ${v}`)
}

/** `top` drawn over the opaque colour `under`. */
function over(top: Rgba, under: Rgba): Rgba {
  const a = top[3]
  return [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a)).concat(1) as Rgba
}

/**
 * WCAG contrast of text token `fg` on the backgrounds `bgs`, stacked bottom to
 * top (e.g. the card surface, then a chip's tint).
 * `overrides` are tokens set at runtime (the branding hook's --brand-* values).
 */
export function tokenContrast(css: string, theme: Theme, fg: string, bgs: string[], overrides: Record<string, string> = {}): number {
  const tokens = { ...themeTokens(css, theme), ...overrides }
  let ground: Rgba = [255, 255, 255, 1]
  for (const bg of bgs) ground = over(resolve(`var(${bg})`, tokens), ground)
  const text = over(resolve(`var(${fg})`, tokens), ground)
  const hex = (c: Rgba) => toHex([c[0], c[1], c[2]])
  return contrastRatio(hex(text), hex(ground))
}
