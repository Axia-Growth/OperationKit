#!/usr/bin/env node
/**
 * Render the iPhone app icon, the launch-screen mark and the web/PWA icons
 * from the REAL Operation Kit logo (obj 902334, obj 902377).
 *
 * Source of truth: the sidebar wordmark, app/client/src/assets/brand/
 * wordmark.svg and wordmark-dark.svg. Their first two shapes are the "O" mark
 * (navy #16163A ring, light #F3F0E8 ring on dark, #FFC400 accent stroke) and are
 * copied out byte for byte here: the mark is EXTRACTED, never redrawn. Do not
 * take the mark from brand/icon.svg (the sample Calm mark, ring #2B2BE8).
 *
 * Writes:
 *   mobile/design/*.svg                    app icon + launch mark sources
 *   mobile/www/mark.svg, mark-dark.svg     the shell's offline page mark
 *   ios AppIcon.appiconset (1024, RGB, no alpha) + LaunchMark.imageset (@1x-3x)
 *   app/client/src/assets/brand/favicon.svg, favicon.ico (16/32/48),
 *     apple-touch-icon.png, app-icon-192.png, app-icon-512.png,
 *     app-icon-maskable-512.png
 *
 * The outputs are committed, so a build never needs this script. Run it again
 * only when the wordmark or the canvas colours change:
 *
 *   node mobile/scripts/render-assets.mjs
 *
 * It needs a Chromium through Playwright: set CC_BROWSER_LAUNCHER (a module
 * exporting `launch()`, as in an Operation Kit card session) or have the
 * `playwright` package resolvable. App Store icons must not carry an alpha
 * channel, so opaque icon PNGs are re-encoded as plain RGB (pngRgbaToRgb).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pngRgbaToRgb } from './png-rgb.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const mobile = path.resolve(here, '..')
const repo = path.resolve(mobile, '..')
const design = path.join(mobile, 'design')
const www = path.join(mobile, 'www')
const assets = path.join(mobile, 'ios/App/App/Assets.xcassets')
const brand = path.join(repo, 'app/client/src/assets/brand')

const NAVY = '#16163A' // wordmark.svg ring
const LIGHT = '#F3F0E8' // wordmark-dark.svg ring
const ACCENT = '#FFC400' // accent stroke, both wordmarks
const CANVAS_LIGHT = '#ffffff' // Calm bg-canvas, light (LaunchBackground)
const CANVAS_DARK = '#191919' // Calm bg-canvas, dark (LaunchBackground)

/**
 * The "O" mark out of a wordmark SVG: its <defs> (the two masks) plus the ring
 * group and the accent group, unchanged. Everything after them is the
 * "peration Kit" letters, which the icon does not use.
 */
export function extractMark(wordmarkSvg) {
  const defs = wordmarkSvg.match(/<defs>[\s\S]*?<\/defs>/)?.[0]
  const groups = [...wordmarkSvg.matchAll(/<g fill="(#[0-9A-Fa-f]{6})" mask="url\(#[^)]+\)">[\s\S]*?<\/g>/g)]
  const ring = groups.find(g => g[1].toUpperCase() !== ACCENT)?.[0]
  const accent = groups.find(g => g[1].toUpperCase() === ACCENT)?.[0]
  if (!defs || !ring || !accent) throw new Error('could not find the O mark (defs, ring, accent) in the wordmark')
  return { defs, ring, accent, ringFill: ring.match(/fill="(#[0-9A-Fa-f]{6})"/)[1] }
}

const wordmark = extractMark(fs.readFileSync(path.join(brand, 'wordmark.svg'), 'utf8'))
const wordmarkDark = extractMark(fs.readFileSync(path.join(brand, 'wordmark-dark.svg'), 'utf8'))
if (wordmark.ringFill.toUpperCase() !== NAVY || wordmarkDark.ringFill.toUpperCase() !== LIGHT) {
  throw new Error(`wordmark ring colours changed (${wordmark.ringFill} / ${wordmarkDark.ringFill}); update NAVY / LIGHT`)
}

/** Mark recoloured (ring, accent), ids suffixed so two marks never collide. */
function markBody(src, { ring = src.ringFill, accent = ACCENT, ringClass = null } = {}) {
  const ids = [...src.defs.matchAll(/id="([^"]+)"/g)].map(m => m[1])
  let body = src.defs + src.ring.replace(/fill="#[0-9A-Fa-f]{6}"/, ringClass ? `class="${ringClass}"` : `fill="${ring}"`) +
    src.accent.replace(/fill="#[0-9A-Fa-f]{6}"/, `fill="${accent}"`)
  for (const id of ids) body = body.replaceAll(`"${id}"`, `"${id}m"`).replaceAll(`#${id})`, `#${id}m)`)
  return body
}

/** Square viewBox around the mark, measured in the browser (set below). */
let MARK_VIEWBOX = null

/**
 * A square SVG: optional background, the mark centred in a box that is
 * `scale` of the side. `size` is the nominal width/height attribute.
 */
function iconSvg({ size = 1024, bg = null, scale, body, style = '' }) {
  const box = Math.round(1024 * scale)
  const off = Math.round((1024 - box) / 2)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">${style}` +
    (bg ? `<rect width="1024" height="1024" fill="${bg}"/>` : '') +
    `<svg x="${off}" y="${off}" width="${box}" height="${box}" viewBox="${MARK_VIEWBOX}">${body}</svg></svg>\n`
}

async function launchBrowser() {
  if (process.env.CC_BROWSER_LAUNCHER) {
    const mod = await import(process.env.CC_BROWSER_LAUNCHER)
    return mod.launch()
  }
  const { chromium } = await import('playwright')
  return chromium.launch()
}

async function measureMark(page) {
  // Tight box of the ring + accent (child transforms included), squared and padded 2%.
  await page.setContent(`<!doctype html><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><g id="m">${markBody(wordmark)}</g></svg>`)
  const b = await page.evaluate(() => { const r = document.getElementById('m').getBBox(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
  const side = Math.max(b.w, b.h) * 1.02
  const cx = b.x + b.w / 2
  const cy = b.y + b.h / 2
  const f = n => n.toFixed(2)
  return `${f(cx - side / 2)} ${f(cy - side / 2)} ${f(side)} ${f(side)}`
}

async function render(page, svg, size, { transparent }) {
  const sized = svg.replace(/width="\d+" height="\d+"/, `width="${size}" height="${size}"`)
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${sized}</body></html>`)
  return page.screenshot({ omitBackground: transparent, clip: { x: 0, y: 0, width: size, height: size } })
}

/** An ICO file holding PNG images (supported by every current browser). */
function pngIco(pngs) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)
  const dir = Buffer.alloc(16 * pngs.length)
  let offset = 6 + dir.length
  pngs.forEach(({ size, png }, i) => {
    const o = 16 * i
    dir[o] = size >= 256 ? 0 : size
    dir[o + 1] = size >= 256 ? 0 : size
    dir.writeUInt16LE(1, o + 4) // colour planes
    dir.writeUInt16LE(32, o + 6) // bits per pixel
    dir.writeUInt32LE(png.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += png.length
  })
  return Buffer.concat([header, dir, ...pngs.map(p => p.png)])
}

function write(file, data) {
  fs.writeFileSync(file, data)
  console.log('wrote', path.relative(repo, file))
}

const browser = await launchBrowser()
try {
  const page = await browser.newPage()
  MARK_VIEWBOX = await measureMark(page)

  // --- SVG sources -------------------------------------------------------
  const ICON_SCALE = 0.6 // mark box = 60% of the icon, inside iOS's rounded mask
  const sources = {
    'app-icon.svg': iconSvg({ bg: CANVAS_LIGHT, scale: ICON_SCALE, body: markBody(wordmark) }),
    'app-icon-dark.svg': iconSvg({ bg: CANVAS_DARK, scale: ICON_SCALE, body: markBody(wordmarkDark) }),
    // iOS tints a grayscale icon: white ring, grey accent, on black.
    'app-icon-tinted.svg': iconSvg({ bg: '#000000', scale: ICON_SCALE, body: markBody(wordmark, { ring: '#FFFFFF', accent: '#BDBDB8' }) }),
    'launch-mark.svg': iconSvg({ scale: 1, body: markBody(wordmark) }),
    'launch-mark-dark.svg': iconSvg({ scale: 1, body: markBody(wordmarkDark) }),
  }
  for (const [name, svg] of Object.entries(sources)) write(path.join(design, name), svg)
  write(path.join(www, 'mark.svg'), sources['launch-mark.svg'].replace('width="1024" height="1024"', 'width="96" height="96"'))
  write(path.join(www, 'mark-dark.svg'), sources['launch-mark-dark.svg'].replace('width="1024" height="1024"', 'width="96" height="96"'))

  // Browser tab icon: navy ring, light ring when the OS is dark (as before).
  const favicon = iconSvg({
    size: 32,
    scale: 1,
    style: `<style>.ring{fill:${NAVY}}@media (prefers-color-scheme:dark){.ring{fill:${LIGHT}}}</style>`,
    body: markBody(wordmark, { ringClass: 'ring' }),
  })
  write(path.join(brand, 'favicon.svg'), favicon)

  // --- iPhone app ----------------------------------------------------------
  const ICONS = [
    { svg: 'app-icon.svg', out: 'AppIcon.appiconset/AppIcon-1024.png' },
    { svg: 'app-icon-dark.svg', out: 'AppIcon.appiconset/AppIcon-1024-dark.png' },
    { svg: 'app-icon-tinted.svg', out: 'AppIcon.appiconset/AppIcon-1024-tinted.png' },
  ]
  for (const icon of ICONS) {
    write(path.join(assets, icon.out), pngRgbaToRgb(await render(page, sources[icon.svg], 1024, { transparent: false })))
  }
  /** The launch mark is 120pt on screen: @1x, @2x, @3x, light and dark. */
  const MARK_PT = 120
  for (const [svg, base] of [['launch-mark.svg', 'LaunchMark.imageset/launch-mark'], ['launch-mark-dark.svg', 'LaunchMark.imageset/launch-mark-dark']]) {
    for (const scale of [1, 2, 3]) {
      const out = `${base}${scale === 1 ? '' : `@${scale}x`}.png`
      write(path.join(assets, out), await render(page, sources[svg], MARK_PT * scale, { transparent: true }))
    }
  }

  // --- Web / PWA -----------------------------------------------------------
  const plain = iconSvg({ scale: 0.86, body: markBody(wordmark) }) // transparent, Android "any"
  const touch = iconSvg({ bg: CANVAS_LIGHT, scale: 0.7, body: markBody(wordmark) }) // iPhone Home Screen, opaque
  const maskable = iconSvg({ bg: CANVAS_LIGHT, scale: 0.56, body: markBody(wordmark) }) // inside the 80% safe circle
  write(path.join(brand, 'apple-touch-icon.png'), pngRgbaToRgb(await render(page, touch, 180, { transparent: false })))
  write(path.join(brand, 'app-icon-192.png'), await render(page, plain, 192, { transparent: true }))
  write(path.join(brand, 'app-icon-512.png'), await render(page, plain, 512, { transparent: true }))
  write(path.join(brand, 'app-icon-maskable-512.png'), pngRgbaToRgb(await render(page, maskable, 512, { transparent: false })))
  const icoSvg = iconSvg({ scale: 1, body: markBody(wordmark) })
  const ico = []
  for (const size of [16, 32, 48]) ico.push({ size, png: await render(page, icoSvg, size, { transparent: true }) })
  write(path.join(brand, 'favicon.ico'), pngIco(ico))
} finally {
  await browser.close()
}
