/**
 * Brand asset lookup: which logo / icon file an install serves for each slot,
 * honouring white-label rules (obj 900543, 902309), plus the original
 * single-logo API (obj 719935).
 *
 * Moved out of routes/branding.ts (obj 902489, audit F25) so the mailer
 * templates can find the logo without importing a route module.
 */
import fs from 'fs'
import path from 'path'
import { resolveBrandName, brandingDataDir, DEFAULT_BRAND_NAME } from './branding-config.js'

export const DEFAULT_ASSET_DIR = path.join(import.meta.dirname, '..', '..', '..', 'client', 'src', 'assets', 'brand')

/** Logo slots (obj 902309 adds the Calm logo kit's four orientations):
 *   icon / icon-dark          — the mark on a light / dark background
 *   wordmark / wordmark-dark  — the horizontal lockup (light / dark)
 *   stacked / stacked-dark    — the stacked lockup (light / dark)
 *   favicon                   — the browser tab icon */
export type Slot = 'wordmark' | 'wordmark-dark' | 'icon' | 'icon-dark' | 'stacked' | 'stacked-dark' | 'favicon'
export const SLOT_FILES: Record<Slot, Array<[string, string]>> = {
  wordmark: [['wordmark.svg', 'image/svg+xml'], ['wordmark.png', 'image/png']],
  'wordmark-dark': [['wordmark-dark.svg', 'image/svg+xml'], ['wordmark-dark.png', 'image/png']],
  icon: [['icon.svg', 'image/svg+xml'], ['icon.png', 'image/png']],
  'icon-dark': [['icon-dark.svg', 'image/svg+xml'], ['icon-dark.png', 'image/png']],
  stacked: [['stacked.svg', 'image/svg+xml'], ['stacked.png', 'image/png']],
  'stacked-dark': [['stacked-dark.svg', 'image/svg+xml'], ['stacked-dark.png', 'image/png']],
  favicon: [['favicon.ico', 'image/x-icon'], ['favicon.svg', 'image/svg+xml'], ['favicon.png', 'image/png']],
}

export const UPLOADABLE_SLOTS: Slot[] = ['wordmark', 'wordmark-dark', 'icon', 'icon-dark', 'stacked', 'stacked-dark', 'favicon']

/** The admin-uploaded file for a slot in the install's data dir, if any. */
export function findCustomAsset(slot: Slot, dataDir: string = brandingDataDir()): { file: string; type: string } | null {
  for (const [name, type] of SLOT_FILES[slot]) {
    const file = path.join(dataDir, name)
    if (fs.existsSync(file)) return { file, type }
  }
  return null
}

/** Looks in the install's data dir (admin upload) first, then — unless
 * `includeDefaults` is false — the shipped default asset dir. */
export function findAsset(
  slot: Slot,
  dataDir: string = brandingDataDir(),
  includeDefaults = true,
): { file: string; type: string } | null {
  const custom = findCustomAsset(slot, dataDir)
  if (custom || !includeDefaults) return custom
  for (const [name, type] of SLOT_FILES[slot]) {
    const file = path.join(DEFAULT_ASSET_DIR, name)
    if (fs.existsSync(file)) return { file, type }
  }
  return null
}

/** White-labeled = the install has its own name OR uploaded any logo/icon.
 * From that point the shipped default marks are never served (obj 900543):
 * a client who renamed the product but uploaded only an icon must not get the
 * default wordmark, favicon or arrow anywhere. */
export function isWhiteLabeled(env: NodeJS.ProcessEnv = process.env, dataDir: string = brandingDataDir(env)): boolean {
  if (resolveBrandName(env) !== DEFAULT_BRAND_NAME) return true
  return UPLOADABLE_SLOTS.some(s => findCustomAsset(s, dataDir))
}

/** The asset the UI should show for a slot, honouring white-label rules.
 * Favicon falls back to the install's own icon before anything else. */
export function resolveAsset(slot: Slot, env: NodeJS.ProcessEnv = process.env, dataDir: string = brandingDataDir(env)) {
  const includeDefaults = !isWhiteLabeled(env, dataDir)
  const hit = findAsset(slot, dataDir, includeDefaults)
  if (hit || slot !== 'favicon') return hit
  return findAsset('icon', dataDir, includeDefaults)
}

/** Back-compat for obj 719935 callers/tests: the original single-logo API. */
export function brandingDir(env: NodeJS.ProcessEnv = process.env): string {
  return brandingDataDir(env)
}
export function brandName(env: NodeJS.ProcessEnv = process.env): string {
  return resolveBrandName(env)
}
export function findLogo(dir: string = brandingDataDir()): { file: string; type: string } | null {
  return findAsset('wordmark', dir) || findAsset('icon', dir)
}
