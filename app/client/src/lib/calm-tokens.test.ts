/**
 * Calm design tokens (obj 902309). The Figma variables on page "10 Tokens +
 * logo" (colour light 40:198, dark 40:353, type 40:2, spacing / radius /
 * elevation 40:40) are the source of truth. This pins:
 *   - every colour token exists in index.css with the spec value, light AND
 *     dark (the dark block is what the existing data-theme switch paints);
 *   - Tailwind maps each one, so components use tokens, never a hex;
 *   - the type scale, radius and elevation tokens;
 *   - Operator's rules: Needs you = orange, Ready for review = violet, the legacy
 *     status names point at them, and the sidebar grey is text-secondary.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import config from '../../tailwind.config'

const SRC = path.resolve(__dirname, '..')
const CSS = fs.readFileSync(path.join(SRC, 'index.css'), 'utf8')
const LIGHT = CSS.slice(CSS.indexOf(':root {'), CSS.indexOf(':root[data-theme="dark"],\n.theme-scope-dark {'))
const DARK = CSS.slice(CSS.indexOf(':root[data-theme="dark"],\n.theme-scope-dark {'), CSS.indexOf('.brand-scope {'))

/** The value a block declares for a custom property (the var() fallback when
 * the token is overridable by Settings › Branding, e.g. sig-ok / sig-bad). */
function decl(block: string, name: string): string | undefined {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(block)
  if (!m) return undefined
  const raw = m[1].trim()
  const fallback = /^var\(--brand-[a-z-]+,\s*(#[0-9a-fA-F]+)\)$/.exec(raw)
  return (fallback ? fallback[1] : raw).toLowerCase()
}

// Light / dark, exactly as the spec lists them.
const COLOURS: Record<string, [string, string]> = {
  '--bg-canvas': ['#ffffff', '#191919'],
  '--bg-sidebar': ['#f7f7f5', '#202020'],
  '--bg-raised': ['#ffffff', '#202020'],
  '--bg-inset': ['#f4f4f2', '#2a2a2a'],
  '--bg-hover': ['#efefed', '#2f2f2f'],
  '--bg-field': ['#ffffff', '#1c1c1c'],
  '--bg-inverse': ['#2c2c2b', '#ebebea'],
  '--bg-scrim': ['#00000040', '#00000080'],
  '--text-primary': ['#2c2c2b', '#ebebea'],
  '--text-secondary': ['#6b6b67', '#a8a8a4'],
  '--text-tertiary': ['#9a9a95', '#7a7a76'],
  '--text-disabled': ['#bdbdb8', '#55554f'],
  '--text-on-inverse': ['#ffffff', '#191919'],
  '--text-on-danger': ['#ffffff', '#191919'],
  '--line-default': ['#edece9', '#2f2f2f'],
  '--line-strong': ['#d9d8d4', '#454541'],
  '--sig-ok': ['#1f8a4c', '#4fbf7f'],
  '--sig-ok-text': ['#1b7a43', '#6fd09a'],
  '--sig-ok-tint': ['#1f8a4c1a', '#4fbf7f26'],
  '--sig-warn': ['#c4850a', '#e0a33a'],
  '--sig-warn-text': ['#8a5a00', '#e8b455'],
  '--sig-warn-tint': ['#c4850a22', '#e0a33a26'],
  '--sig-bad': ['#d12b2b', '#f26b6b'],
  '--sig-bad-hover': ['#b82424', '#e55353'],
  '--sig-bad-text': ['#b52424', '#f58a8a'],
  '--sig-bad-tint': ['#d12b2b1a', '#f26b6b26'],
  '--sig-needs': ['#ea580c', '#ff8a3d'],
  '--sig-needs-text': ['#c2410c', '#ffa766'],
  '--sig-needs-tint': ['#ffeddd', '#3a2414'],
  '--sig-review': ['#7c5cff', '#a28bff'],
  '--sig-review-text': ['#6342e0', '#b8a6ff'],
  '--sig-review-tint': ['#efebff', '#2a2442'],
}

describe('Calm colour tokens (light 40:198, dark 40:353)', () => {
  for (const [name, [light, dark]] of Object.entries(COLOURS)) {
    it(`${name} is ${light} light and ${dark} dark`, () => {
      expect(decl(LIGHT, name)).toBe(light)
      expect(decl(DARK, name)).toBe(dark)
    })
  }

  it('the default accent is the Calm Blue brand, with white text on it', () => {
    expect(decl(LIGHT, '--accent')).toBe('#1084fe')
    expect(decl(LIGHT, '--accent-hover')).toBe('#0572e0')
    expect(decl(LIGHT, '--accent-press')).toBe('#0460c2')
    expect(decl(LIGHT, '--accent-fg')).toBe('#ffffff')
  })

  it('declares the whole accent set, each read from the one branding input', () => {
    for (const [name, value] of [
      ['--accent-solid', 'var(--accent)'],
      ['--accent-solid-hover', 'var(--accent-hover)'],
      ['--accent-solid-press', 'var(--accent-press)'],
      ['--accent-on-solid', 'var(--accent-fg)'],
    ]) expect(decl(LIGHT, name), name).toBe(value)
    for (const name of ['--accent-tint', '--accent-text', '--accent-focus']) {
      expect(decl(LIGHT, name), name).toBeDefined()
      expect(decl(DARK, name), `${name} dark`).toBeDefined()
    }
  })

  it('Needs you is orange and Ready for review is violet, through the legacy status names too', () => {
    expect(decl(LIGHT, '--st-human')).toBe('var(--sig-needs)')
    expect(decl(LIGHT, '--st-review')).toBe('var(--sig-needs)')
    expect(decl(LIGHT, '--st-ai')).toBe('var(--sig-review)')
    expect(decl(LIGHT, '--t-human')).toBe('var(--sig-needs-text)')
    expect(decl(LIGHT, '--t-ai')).toBe('var(--sig-review-text)')
  })

  it('the legacy surfaces, text and hairlines alias the Calm tokens (no tan, no second palette)', () => {
    expect(decl(LIGHT, '--surface-0')).toBe('var(--bg-canvas)')
    expect(decl(LIGHT, '--surface-1')).toBe('var(--bg-raised)')
    expect(decl(LIGHT, '--surface-3')).toBe('var(--bg-hover)')
    expect(decl(LIGHT, '--surface-inset')).toBe('var(--bg-inset)')
    expect(decl(LIGHT, '--fg-0')).toBe('var(--text-primary)')
    expect(decl(LIGHT, '--fg-2')).toBe('var(--text-secondary)')
    expect(decl(LIGHT, '--line')).toBe('var(--line-default)')
    expect(decl(LIGHT, '--shadow-float')).toBe('var(--elevation-modal)')
    // The dark block changes only the Calm tokens, so every alias follows.
    expect(decl(DARK, '--surface-0')).toBeUndefined()
    expect(decl(DARK, '--fg-0')).toBeUndefined()
  })
})

describe('Calm type, spacing, radius and elevation (40:2, 40:40)', () => {
  it('Inter is the UI face (self-hosted, licence shipped) and JetBrains Mono the mono face', () => {
    expect(CSS).toMatch(/@font-face\{font-family:"Inter";src:url\(\.\/fonts\/inter-var\.woff2\)/)
    expect(fs.existsSync(path.join(SRC, 'fonts', 'inter-var.woff2'))).toBe(true)
    expect(fs.readFileSync(path.join(SRC, 'fonts', 'OFL-Inter.txt'), 'utf8')).toMatch(/SIL Open Font License/)
    expect(decl(LIGHT, '--font-ui')).toMatch(/^"inter",/)
    expect(decl(LIGHT, '--font-mono')).toMatch(/^"jetbrains mono",/)
  })

  it('the type scale has every role at the spec size / line height / weight / tracking', () => {
    const fs_ = config.theme.fontSize as Record<string, [string, { lineHeight: string; fontWeight?: string; letterSpacing?: string }]>
    const want: Record<string, [string, string, string, string?]> = {
      'page-title': ['32px', '40px', '600', '-0.5px'],
      title: ['24px', '32px', '600', '-0.3px'],
      heading: ['16px', '24px', '600'],
      body: ['15px', '24px', '400'],
      'body-strong': ['15px', '24px', '500'],
      'body-sm': ['13px', '20px', '400'],
      label: ['13px', '16px', '500'],
      caption: ['12px', '16px', '400'],
      mono: ['12px', '16px', '400'],
    }
    for (const [role, [size, lh, weight, tracking]] of Object.entries(want)) {
      const [s, o] = fs_[role]
      expect([s, o.lineHeight, o.fontWeight, o.letterSpacing], role).toEqual([size, lh, weight, tracking])
    }
  })

  it('spacing, radius and elevation tokens match the spec', () => {
    for (const [n, px] of [[1, 4], [2, 8], [3, 12], [4, 16], [5, 20], [6, 24]]) expect(decl(LIGHT, `--sp-${n}`)).toBe(`${px}px`)
    for (const [k, px] of [['xs', 2], ['sm', 4], ['md', 6], ['lg', 8], ['composer', 10], ['xl', 12], ['pill', 999]] as const) {
      expect(decl(LIGHT, `--radius-${k}`), k).toBe(`${px}px`)
      expect((config.theme.extend.borderRadius as Record<string, string>)[k]).toBe(`var(--radius-${k})`)
    }
    expect(decl(LIGHT, '--elevation-popover')).toBe('0 4px 12px #00000014, 0 1px 2px #0000000a')
    expect(decl(LIGHT, '--elevation-modal')).toBe('0 16px 40px -8px #00000029, 0 2px 6px #0000000f')
    expect(decl(LIGHT, '--elevation-drawer')).toBe('0 0 32px -4px #00000024')
    const shadow = config.theme.extend.boxShadow as Record<string, string>
    expect([shadow.popover, shadow.modal, shadow.drawer]).toEqual(['var(--elevation-popover)', 'var(--elevation-modal)', 'var(--shadow-drawer)'])
  })
})

describe('Tailwind maps every Calm token (components use tokens, not hex)', () => {
  const ext = config.theme.extend as unknown as Record<string, Record<string, unknown>>
  const flat = (o: unknown, pre = ''): Record<string, string> =>
    Object.entries(o as Record<string, unknown>).reduce<Record<string, string>>((acc, [k, v]) => {
      const key = k === 'DEFAULT' ? pre : pre ? `${pre}-${k}` : k
      if (typeof v === 'string') acc[key] = v
      else Object.assign(acc, flat(v, key))
      return acc
    }, {})
  const bg = flat(ext.backgroundColor)
  const colors = flat(ext.colors)
  const text = flat(ext.textColor)
  const uses = (v: string | undefined, token: string) => expect(v ?? '', token).toContain(`var(${token})`)

  it('surfaces: bg-canvas, bg-sidebar, bg-raised, bg-inset, bg-hover, bg-field, bg-inverse, bg-scrim', () => {
    for (const k of ['canvas', 'sidebar', 'raised', 'inset', 'hover', 'field', 'inverse', 'scrim']) uses(bg[k], `--bg-${k}`)
  })

  it('text: text-primary, -secondary, -tertiary, -disabled, -on-inverse, -on-danger', () => {
    for (const k of ['primary', 'secondary', 'tertiary', 'disabled', 'on-inverse', 'on-danger']) uses(text[k], `--text-${k}`)
  })

  it('lines and signals', () => {
    uses(colors['line-default'], '--line-default')
    uses(colors['line-strong'], '--line-strong')
    for (const s of ['ok', 'warn', 'bad', 'needs', 'review']) {
      uses(colors[`sig-${s}`], `--sig-${s}`)
      uses(colors[`sig-${s}-text`], `--sig-${s}-text`)
      uses(colors[`sig-${s}-tint`], `--sig-${s}-tint`)
    }
  })

  it('the accent set, and the older accent names resolve to it', () => {
    for (const k of ['solid', 'solid-hover', 'solid-press', 'tint', 'on-solid', 'text', 'focus']) uses(colors[`accent-${k}`], `--accent-${k}`)
    uses(colors.accent, '--accent-solid')
    uses(colors['accent-hover'], '--accent-solid-hover')
    uses(colors['accent-fg'], '--accent-on-solid')
    uses(text['accent-fg'], '--accent-on-solid')
  })

  it('no Calm token is written as a hex in the Tailwind config', () => {
    for (const map of [bg, colors, text]) for (const v of Object.values(map)) expect(v).not.toMatch(/#[0-9a-f]{3,8}/i)
  })
})
