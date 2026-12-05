/**
 * One-accent white-label (obj 902309). Swapping the brand is ONE accent token
 * set; text on a solid accent flips white or black by contrast so any brand
 * colour stays readable, and Operator's rule holds: accent (blue) buttons have
 * WHITE text.
 *
 * Proof, end to end, with the Calm "Clay" alternate brand (Figma 40:532):
 *   1. apply the Clay kit through the real branding path (applyBrandTokens);
 *   2. render the real primary <Button>;
 *   3. compile its classes with the real tailwind.config;
 *   4. resolve the CSS variables the compiled rules read against index.css
 *      plus the published brand variables;
 * and check the button is Clay with white text (and the hover / press fills).
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import { renderToStaticMarkup } from 'react-dom/server'
import { contrastRatio, deriveAccent, onSolidFor } from '@operationkit/shared'
import config from '../../tailwind.config'
import { Button } from '../components/ui/Button'
import { applyBrandTokens, brandTokenVars, DEFAULT_BRANDING, type BrandTokens } from '../hooks/useBranding'

const CSS = fs.readFileSync(path.resolve(__dirname, '..', 'index.css'), 'utf8')

/** The Clay brand exactly as the Calm token page gives it. */
const CLAY_KIT = { solid: '#C8643F', hover: '#B35535', press: '#9A4729', tint: '#d977571f', text: '#b75939' }

/** What an install with the Clay accent publishes: the saved tokens (on-solid
 * derived from the accent, as Settings › Branding does) plus the kit's exact
 * tint and text. */
function clayTokens(): BrandTokens & { accentTint: string; accentText: string } {
  return {
    ...DEFAULT_BRANDING.tokens,
    accent: CLAY_KIT.solid,
    accentHover: CLAY_KIT.hover,
    accentPress: CLAY_KIT.press,
    accentFg: deriveAccent(CLAY_KIT.solid).fg,
    accentTint: CLAY_KIT.tint,
    accentText: CLAY_KIT.text,
  }
}

/** Custom properties declared in a CSS block (`--name: value;`). */
function declarations(block: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/gi)) out[m[1]] = m[2].trim()
  return out
}

const ROOT_LIGHT = declarations(CSS.slice(CSS.indexOf(':root {'), CSS.indexOf(':root[data-theme="dark"],\n.theme-scope-dark {')))
const ROOT_DARK = declarations(CSS.slice(CSS.indexOf(':root[data-theme="dark"],\n.theme-scope-dark {'), CSS.indexOf('.brand-scope {')))

/** Resolves var() (with fallbacks) and the Tailwind alpha color-mix wrapper
 * at full opacity, the way the browser would for these rules. */
function resolve(value: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 20) throw new Error(`var() loop resolving ${value}`)
  let v = value.trim()
  const alpha = /^color-mix\(in srgb,\s*(.+?)\s+calc\(var\(--tw-[a-z-]+-opacity(?:,\s*1)?\)\s*\*\s*100%\),\s*transparent\)$/.exec(v)
  if (alpha) v = alpha[1]
  const ref = /^var\((--[a-z0-9-]+)(?:,\s*(.+))?\)$/i.exec(v)
  if (!ref) return v
  const next = vars[ref[1]] ?? ref[2]
  if (next === undefined) throw new Error(`unresolved ${ref[1]}`)
  return resolve(next, vars, depth + 1)
}

/** Compiles a class list with the app's Tailwind config. */
async function compile(classes: string): Promise<string> {
  const result = await postcss([
    tailwindcss({ ...config, content: [{ raw: `<b class="${classes}"></b>`, extension: 'html' }], corePlugins: { preflight: false } }),
  ]).process('@tailwind utilities;', { from: undefined })
  return result.css
}

/** The value of `prop` in the rule for `.selector` (hover/active variants included). */
function ruleValue(css: string, selector: string, prop: string): string {
  const esc = selector.replace(/[:]/g, '\\\\:')
  const m = new RegExp(`\\.${esc}(?::[a-z]+)?\\s*\\{([^}]*)\\}`).exec(css)
  if (!m) throw new Error(`no rule for .${selector}`)
  const p = new RegExp(`(?:^|;|\\s)${prop}:\\s*([^;]+?)\\s*(?:;|$)`).exec(m[1])
  if (!p) throw new Error(`no ${prop} in .${selector}`)
  return p[1].trim()
}

function primaryButtonClasses(): string {
  const html = renderToStaticMarkup(<Button variant="primary">Approve</Button>)
  return /class="([^"]+)"/.exec(html)![1]
}

const hex = (c: string) => c.toLowerCase()

afterEach(() => {
  document.documentElement.removeAttribute('style')
})

describe('accent-on-solid flips white or black by contrast', () => {
  it('white on the Calm Blue default and on Clay (Operator: white text on accent buttons)', () => {
    expect(onSolidFor('#1084FE')).toBe('#FFFFFF')
    expect(onSolidFor(CLAY_KIT.solid)).toBe('#FFFFFF')
    expect(deriveAccent(CLAY_KIT.solid).fg).toBe('#FFFFFF')
  })

  it('black on a light brand colour where white would wash out', () => {
    for (const light of ['#FFC400', '#A3E635', '#FDE68A', '#FFFFFF']) expect(onSolidFor(light), light).toBe('#191919')
  })

  it('whatever the brand, the text it picks reads at 3:1 or better on the fill', () => {
    for (const a of ['#1084FE', '#C8643F', '#FFC400', '#16A34A', '#E11D48', '#0D9488', '#7C3AED', '#38BDF8', '#808080', '#000000', '#FFFFFF']) {
      expect(contrastRatio(onSolidFor(a), a), a).toBeGreaterThanOrEqual(3)
    }
  })
})

describe('Clay brand swap: the real primary Button is Clay with white text', () => {
  it('the branding path publishes the whole Clay accent set on <html>', () => {
    applyBrandTokens(clayTokens())
    const s = document.documentElement.style
    expect(s.getPropertyValue('--accent-solid')).toBe(CLAY_KIT.solid)
    expect(s.getPropertyValue('--accent-solid-hover')).toBe(CLAY_KIT.hover)
    expect(s.getPropertyValue('--accent-solid-press')).toBe(CLAY_KIT.press)
    expect(s.getPropertyValue('--accent-on-solid')).toBe('#FFFFFF')
    expect(s.getPropertyValue('--brand-accent-tint')).toBe(CLAY_KIT.tint)
    expect(s.getPropertyValue('--brand-accent-text')).toBe(CLAY_KIT.text)
  })

  it('compiled through Tailwind and index.css, its fill is Clay and its text is white, light and dark', async () => {
    const classes = primaryButtonClasses()
    const css = await compile(classes)
    const published = brandTokenVars(clayTokens())
    for (const [theme, root] of [['light', ROOT_LIGHT], ['dark', { ...ROOT_LIGHT, ...ROOT_DARK }]] as const) {
      const vars = { ...root, ...published }
      const fill = resolve(ruleValue(css, 'bg-accent', 'background-color'), vars)
      const text = resolve(ruleValue(css, 'text-accent-fg', 'color'), vars)
      expect(hex(fill), theme).toBe(hex(CLAY_KIT.solid))
      expect(hex(text), theme).toBe('#ffffff')
      expect(contrastRatio(text, fill)).toBeGreaterThanOrEqual(3)
      expect(hex(resolve(ruleValue(css, 'hover:bg-accent-hover', 'background-color'), vars))).toBe(hex(CLAY_KIT.hover))
      expect(hex(resolve(ruleValue(css, 'active:bg-accent-press', 'background-color'), vars))).toBe(hex(CLAY_KIT.press))
      // White stays readable on the darker hover / press fills too.
      expect(contrastRatio('#ffffff', CLAY_KIT.hover)).toBeGreaterThan(contrastRatio('#ffffff', CLAY_KIT.solid))
    }
  })

  it('the Clay tint and accent text reach the Calm tokens components read', () => {
    const vars = { ...ROOT_LIGHT, ...brandTokenVars(clayTokens()) }
    expect(hex(resolve('var(--accent-tint)', vars))).toBe(CLAY_KIT.tint)
    expect(hex(resolve('var(--accent-text)', vars))).toBe(CLAY_KIT.text)
  })

  it('swapping back to the default brand gives the Calm Blue button, still with white text', async () => {
    const css = await compile(primaryButtonClasses())
    const vars = { ...ROOT_LIGHT, ...brandTokenVars(DEFAULT_BRANDING.tokens) }
    expect(hex(resolve(ruleValue(css, 'bg-accent', 'background-color'), vars))).toBe('#1084fe')
    expect(hex(resolve(ruleValue(css, 'text-accent-fg', 'color'), vars))).toBe('#ffffff')
  })

  it('a light brand colour gets black text on the same button, with no other change', async () => {
    const css = await compile(primaryButtonClasses())
    const yellow = { ...DEFAULT_BRANDING.tokens, accent: '#FFC400', accentHover: deriveAccent('#FFC400').hover, accentPress: deriveAccent('#FFC400').press, accentFg: deriveAccent('#FFC400').fg }
    const vars = { ...ROOT_LIGHT, ...brandTokenVars(yellow) }
    expect(hex(resolve(ruleValue(css, 'text-accent-fg', 'color'), vars))).toBe('#191919')
  })
})
