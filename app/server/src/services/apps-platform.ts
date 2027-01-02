// ── Apps platform v1 (obj 905401) ──
//
// An app is ONE folder, apps/<slug>/, holding app.json and a static UI. There
// is no app server code: the UI talks to the App API (routes/apps.ts), which
// scopes everything to (app, workspace). This file is the folder side: finding
// apps, validating app.json, safe file paths, and the app's own data.
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { CC_REPO_DIR } from '../config.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const APP_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MAX_APP_SLUG = 64
const WORKSPACE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/
// Exact host names only: no scheme, port, path, wildcard or IP literal.
const HOST_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MANIFEST_FIELDS = new Set(['name', 'icon', 'workspaces', 'agents', 'secrets', 'allowed_hosts', 'description'])

export const MAX_STORAGE_VALUE_BYTES = 256 * 1024
export const MAX_STORAGE_KEYS = 500
export const MAX_APP_FILE_BYTES = 1024 * 1024
export const MAX_APP_FILES = 200

export interface AppManifest {
  slug: string
  name: string
  icon: string
  description: string
  workspaces: string[]
  agents: string[]
  /** Secret NAMES the app may ask the server to fill in. Never a value. */
  secrets: string[]
  /** The only outbound hosts the app may call. */
  allowed_hosts: string[]
  /** Absolute folder of the app's static UI. Server-side only. */
  dir: string
}

export class AppManifestError extends Error {}

export function isValidAppSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && slug.length <= MAX_APP_SLUG && APP_SLUG_RE.test(slug)
}

/**
 * Where app folders live: CC_APPS_DIR, else `apps/` at the repo root. In the
 * container CC_APPS_DIR is always set: both compose files mount repo-root
 * apps/ at /app/apps and point CC_APPS_DIR there (obj 905483), because apps/
 * is outside the app/ build context and the image never holds it. Without
 * CC_APPS_DIR (local development) the repo root is found next to this source
 * tree, or at the install's repo checkout. Never depends on the working folder.
 */
export function appsDir(): string {
  if (process.env.CC_APPS_DIR) return path.resolve(process.env.CC_APPS_DIR)
  const beside = path.resolve(HERE, '../../../../apps')
  if (fs.existsSync(beside)) return beside
  const checkout = path.join(CC_REPO_DIR, 'apps')
  return fs.existsSync(checkout) ? checkout : beside
}

/** Where apps keep their own data: CC_APPS_DATA_DIR, else `<data dir>/apps-data`. */
export function appsDataDir(): string {
  return process.env.CC_APPS_DATA_DIR ? path.resolve(process.env.CC_APPS_DATA_DIR) : path.join(process.env.DB_PATH ? path.dirname(path.resolve(process.env.DB_PATH)) : path.resolve(HERE, '../../data'), 'apps-data')
}

function stringList(raw: unknown, field: string, re: RegExp, opts: { required?: boolean; lower?: boolean } = {}): string[] {
  if (raw === undefined && !opts.required) return []
  if (!Array.isArray(raw)) throw new AppManifestError(`${field} must be a list`)
  if (opts.required && raw.length === 0) throw new AppManifestError(`${field} must name at least one entry`)
  if (raw.length > 50) throw new AppManifestError(`${field} has more than 50 entries`)
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string') throw new AppManifestError(`${field} entries must be text`)
    const s = opts.lower ? v.trim().toLowerCase() : v.trim()
    if (!re.test(s)) throw new AppManifestError(`${field} has an entry that is not allowed: ${JSON.stringify(v).slice(0, 80)}`)
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/** Validate a parsed app.json. Throws AppManifestError with a plain reason. */
export function validateManifest(slug: string, raw: unknown, dir: string): AppManifest {
  if (!isValidAppSlug(slug)) throw new AppManifestError('folder name must be lowercase letters, digits and dashes')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppManifestError('app.json must be an object')
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (!MANIFEST_FIELDS.has(k)) throw new AppManifestError(`app.json has an unknown field: ${k.slice(0, 40)}`)
  }
  if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 60) throw new AppManifestError('name is required (60 characters max)')
  if (o.icon !== undefined && (typeof o.icon !== 'string' || o.icon.length > 16)) throw new AppManifestError('icon must be short text (an emoji or 1-2 letters)')
  if (o.description !== undefined && (typeof o.description !== 'string' || o.description.length > 200)) throw new AppManifestError('description must be text (200 characters max)')
  return {
    slug,
    name: o.name.trim(),
    icon: typeof o.icon === 'string' ? o.icon.trim() : '',
    description: typeof o.description === 'string' ? o.description.trim() : '',
    workspaces: stringList(o.workspaces, 'workspaces', WORKSPACE_RE, { required: true }),
    agents: stringList(o.agents, 'agents', AGENT_RE),
    secrets: stringList(o.secrets, 'secrets', SECRET_NAME_RE),
    allowed_hosts: stringList(o.allowed_hosts, 'allowed_hosts', HOST_RE, { lower: true }),
    dir,
  }
}

const logged = new Set<string>()
function skip(folder: string, reason: string): void {
  const line = `[apps] skipped app folder ${JSON.stringify(folder)}: ${reason}`
  if (logged.has(line)) return
  logged.add(line)
  console.warn(line)
}

/** Test seam: forget which skip lines were already logged. */
export function resetAppsLogForTests(): void {
  logged.clear()
}

/**
 * Every valid app on disk. Read on each call (a handful of small files) so an
 * app can be added or changed without a restart. An invalid app is skipped
 * with one clear log line and is never served.
 */
export function loadApps(): AppManifest[] {
  const root = appsDir()
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const apps: AppManifest[] = []
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.')) continue
    // A symlinked folder is not followed: an app is a real folder under apps/.
    if (!e.isDirectory()) continue
    if (!isValidAppSlug(e.name)) { skip(e.name, 'folder name must be lowercase letters, digits and dashes'); continue }
    const dir = path.join(root, e.name)
    const file = path.join(dir, 'app.json')
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size > 64 * 1024) throw new AppManifestError('app.json must be a regular file under 64 KB')
      apps.push(validateManifest(e.name, JSON.parse(fs.readFileSync(file, 'utf8')), dir))
    } catch (err) {
      const reason = err instanceof AppManifestError ? err.message
        : (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'app.json is missing'
        : 'app.json is not valid JSON'
      skip(e.name, reason)
    }
  }
  return apps
}

export function findApp(slug: unknown): AppManifest | null {
  if (!isValidAppSlug(slug)) return null
  return loadApps().find(a => a.slug === slug) ?? null
}

/** What the browser may know about an app. Secret NAMES only; no server path. */
export function publicApp(app: AppManifest, workspaces: string[]) {
  return {
    slug: app.slug,
    name: app.name,
    icon: app.icon,
    description: app.description,
    url: `/apps/${app.slug}/`,
    workspaces,
    agents: app.agents,
    secrets: app.secrets,
    allowed_hosts: app.allowed_hosts,
  }
}

// ── Static files ────────────────────────────────────────────────────────────

/**
 * Resolve a URL path inside an app's folder, or null. Refuses anything that is
 * not a plain relative path: `..`, a NUL byte, a backslash, a dotfile, app.json
 * itself, and any path whose real location (after symlinks) leaves the folder.
 */
export function resolveAppFile(app: AppManifest, urlPath: string): string | null {
  let rel: string
  try {
    rel = decodeURIComponent(urlPath)
  } catch {
    return null
  }
  if (rel.includes('\0') || rel.includes('\\')) return null
  const parts = rel.split('/').filter(p => p !== '')
  if (rel.endsWith('/') || parts.length === 0) parts.push('index.html')
  if (parts.some(p => p === '.' || p === '..' || p.startsWith('.'))) return null
  if (parts.length === 1 && parts[0].toLowerCase() === 'app.json') return null
  const root = app.dir
  const full = path.resolve(root, ...parts)
  if (!full.startsWith(root + path.sep)) return null
  try {
    const realRoot = fs.realpathSync(root)
    const real = fs.realpathSync(full)
    if (!real.startsWith(realRoot + path.sep)) return null
    if (!fs.statSync(real).isFile()) return null
    return real
  } catch {
    return null
  }
}

// ── The app's own data: <data>/apps-data/<slug>/<workspace>/ ────────────────

export class AppDataError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export function isValidDataKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_RE.test(key) && !key.includes('..')
}

/** The ONE folder an (app, workspace) pair may read and write. */
function scopeDir(app: AppManifest, workspace: string): string {
  if (!isValidAppSlug(app.slug) || !WORKSPACE_RE.test(workspace) || !app.workspaces.includes(workspace)) {
    throw new AppDataError('This app is not available in that workspace.', 403)
  }
  const root = appsDataDir()
  const dir = path.resolve(root, app.slug, workspace)
  if (!dir.startsWith(root + path.sep)) throw new AppDataError('Bad storage path.', 400)
  return dir
}

function readKv(app: AppManifest, workspace: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(scopeDir(app, workspace), 'storage.json'), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch (err) {
    if (err instanceof AppDataError) throw err
    return {}
  }
}

function writeKv(app: AppManifest, workspace: string, kv: Record<string, unknown>): void {
  const dir = scopeDir(app, workspace)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `storage.json.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(kv))
  fs.renameSync(tmp, path.join(dir, 'storage.json'))
}

export function storageKeys(app: AppManifest, workspace: string): string[] {
  return Object.keys(readKv(app, workspace)).sort()
}

export function storageGet(app: AppManifest, workspace: string, key: string): unknown {
  if (!isValidDataKey(key)) throw new AppDataError('Bad storage key.')
  const kv = readKv(app, workspace)
  return Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : undefined
}

export function storageSet(app: AppManifest, workspace: string, key: string, value: unknown): void {
  if (!isValidDataKey(key)) throw new AppDataError('Bad storage key.')
  if (value === undefined) throw new AppDataError('value is required.')
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_STORAGE_VALUE_BYTES) throw new AppDataError('That value is too large (256 KB max).', 413)
  const kv = readKv(app, workspace)
  if (!Object.prototype.hasOwnProperty.call(kv, key) && Object.keys(kv).length >= MAX_STORAGE_KEYS) {
    throw new AppDataError(`An app may keep ${MAX_STORAGE_KEYS} keys per workspace.`, 409)
  }
  kv[key] = value
  writeKv(app, workspace, kv)
}

export function storageDelete(app: AppManifest, workspace: string, key: string): boolean {
  if (!isValidDataKey(key)) throw new AppDataError('Bad storage key.')
  const kv = readKv(app, workspace)
  if (!Object.prototype.hasOwnProperty.call(kv, key)) return false
  delete kv[key]
  writeKv(app, workspace, kv)
  return true
}

function filesDir(app: AppManifest, workspace: string): string {
  return path.join(scopeDir(app, workspace), 'files')
}

function filePath(app: AppManifest, workspace: string, name: string): string {
  if (!isValidDataKey(name)) throw new AppDataError('Bad file name.')
  const dir = filesDir(app, workspace)
  const full = path.resolve(dir, name)
  if (path.dirname(full) !== dir) throw new AppDataError('Bad file name.')
  return full
}

export function listAppFiles(app: AppManifest, workspace: string): Array<{ name: string; size: number; modified_at: string }> {
  const dir = filesDir(app, workspace)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names.filter(isValidDataKey).sort().flatMap(name => {
    const st = fs.lstatSync(path.join(dir, name))
    return st.isFile() ? [{ name, size: st.size, modified_at: st.mtime.toISOString() }] : []
  })
}

export function readAppFile(app: AppManifest, workspace: string, name: string): Buffer | null {
  const full = filePath(app, workspace, name)
  try {
    if (!fs.lstatSync(full).isFile()) return null
    return fs.readFileSync(full)
  } catch {
    return null
  }
}

export function writeAppFile(app: AppManifest, workspace: string, name: string, data: Buffer): void {
  const full = filePath(app, workspace, name)
  if (data.length > MAX_APP_FILE_BYTES) throw new AppDataError('That file is too large (1 MB max).', 413)
  const existing = listAppFiles(app, workspace)
  if (!existing.some(f => f.name === name) && existing.length >= MAX_APP_FILES) {
    throw new AppDataError(`An app may keep ${MAX_APP_FILES} files per workspace.`, 409)
  }
  fs.mkdirSync(path.dirname(full), { recursive: true })
  // Never write through a symlink someone planted in the data folder.
  try { if (fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full) } catch { /* not there yet */ }
  fs.writeFileSync(full, data)
}

export function deleteAppFile(app: AppManifest, workspace: string, name: string): boolean {
  const full = filePath(app, workspace, name)
  try {
    fs.unlinkSync(full)
    return true
  } catch {
    return false
  }
}

// ── Platform bookkeeping the app itself cannot write (its side thread ids) ──

/** Read a platform-owned JSON file of this (app, workspace). `name` is fixed by the caller, never user input. */
export function readPlatformJson(app: AppManifest, workspace: string, name: 'threads'): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(scopeDir(app, workspace), `_${name}.json`), 'utf8'))
  } catch (err) {
    if (err instanceof AppDataError) throw err
    return null
  }
}

export function writePlatformJson(app: AppManifest, workspace: string, name: 'threads', value: unknown): void {
  const dir = scopeDir(app, workspace)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `_${name}.json.${process.pid}.tmp`)
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, path.join(dir, `_${name}.json`))
}
