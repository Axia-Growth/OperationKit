// ── Apps platform v1 (obj 905401): /apps/<slug>/ and the App API ──
//
// Two routers:
//   appsStaticRouter  → mounted at /apps      the app's static UI
//   appsApiRouter     → mounted at /api/apps  the App API the UI calls
//
// Both are for a PERSON signed in to the browser who is a member of one of the
// app's workspaces. No agent key, no card session, no card browser. Everything
// the API does is scoped to (app, workspace): its own storage and files, a side
// thread with an agent app.json lists, and outbound HTTPS to hosts app.json
// lists with secrets app.json names (filled in on the server by the secrets
// broker, which also blanks the value out of the reply).
import { Router, type Response, type NextFunction } from 'express'
import { requireAuth, isBrowserPerson, type AuthRequest } from '../middleware/auth.js'
import { personWorkspaces, botMayUseWorkspace } from '../services/agent-chat/bot-workspaces.js'
import { findAgent } from '../services/agent-chat/engine.js'
import { createThread, getThread, ThreadRejected } from '../services/agent-chat/threads.js'
import { callerMayUseAgent } from './agent-chat-access.js'
import { executeHttp, recordBrokerUse, callerForChat, PLACEHOLDER_RE } from '../services/secrets-broker.js'
import {
  loadApps, findApp, publicApp, resolveAppFile, isValidAppSlug,
  storageKeys, storageGet, storageSet, storageDelete,
  listAppFiles, readAppFile, writeAppFile, deleteAppFile, readPlatformJson, writePlatformJson,
  AppDataError, MAX_APP_FILE_BYTES, type AppManifest,
} from '../services/apps-platform.js'

interface AppRequest extends AuthRequest {
  appManifest?: AppManifest
  /** (the person's workspaces) ∩ (the app's workspaces). Never empty past the guard. */
  appWorkspaces?: string[]
  appWorkspace?: string
}

/** The app's workspaces this person is in. An admin counts as in every live workspace, as elsewhere. */
export function appWorkspacesFor(user: { id: number; role: string }, app: AppManifest): string[] {
  const mine = new Set(personWorkspaces({ id: user.id, role: user.role }))
  return app.workspaces.filter(w => mine.has(w))
}

function requirePerson(req: AuthRequest, res: Response, next: NextFunction): void {
  if (isBrowserPerson(req)) { next(); return }
  res.status(403).json({ error: 'Apps are for a person signed in to the app in the browser.', code: 'browser_person_only' })
}

/** Loads the app and checks membership. Unknown app and no access look the same (404). */
function requireApp(req: AppRequest, res: Response, next: NextFunction): void {
  const app = findApp(req.params.slug)
  const workspaces = app ? appWorkspacesFor(req.user!, app) : []
  if (!app || workspaces.length === 0) {
    res.status(404).json({ error: 'No such app', code: 'app_not_found' })
    return
  }
  req.appManifest = app
  req.appWorkspaces = workspaces
  next()
}

/** Exactly one workspace, named by the caller, that both the app and the person are in. */
function requireAppWorkspace(req: AppRequest, res: Response, next: NextFunction): void {
  const raw: unknown = req.query.workspace ?? (req.body as Record<string, unknown> | undefined)?.workspace
  if (typeof raw !== 'string' || !raw.trim()) {
    res.status(400).json({ error: 'workspace is required', code: 'workspace_required' })
    return
  }
  const ws = raw.trim()
  if (!req.appWorkspaces!.includes(ws)) {
    res.status(403).json({ error: 'This app is not available to you in that workspace.', code: 'app_workspace_denied' })
    return
  }
  req.appWorkspace = ws
  next()
}

function dataError(res: Response, err: unknown): void {
  if (err instanceof AppDataError) { res.status(err.status).json({ error: err.message }); return }
  console.error('[apps] storage error', err instanceof Error ? err.name : 'unknown')
  res.status(500).json({ error: 'App storage failed' })
}

// ── Static UI: /apps/<slug>/… ───────────────────────────────────────────────

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

export const appsStaticRouter = Router()

appsStaticRouter.use('/:slug', (req: AppRequest, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.status(405).json({ error: 'Method not allowed' }); return }
  // A bad slug never reaches the disk and never falls through to the app shell.
  if (!isValidAppSlug(req.params.slug)) { res.status(404).json({ error: 'No such app', code: 'app_not_found' }); return }
  next()
}, requireAuth, requirePerson, requireApp, (req: AppRequest, res) => {
  // /apps/<slug> → /apps/<slug>/ so the UI's relative links resolve inside the app.
  if (req.path === '/' && !req.originalUrl.split('?')[0].endsWith('/')) {
    res.redirect(308, `/apps/${req.appManifest!.slug}/`)
    return
  }
  const file = resolveAppFile(req.appManifest!, req.path)
  const ext = file ? file.slice(file.lastIndexOf('.')).toLowerCase() : ''
  if (!file || !STATIC_TYPES[ext]) { res.status(404).json({ error: 'Not found' }); return }
  res.setHeader('Content-Type', STATIC_TYPES[ext])
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'private, no-cache')
  res.sendFile(file, { dotfiles: 'deny' })
})

// ── App API: /api/apps/… ────────────────────────────────────────────────────

export const appsApiRouter = Router()
appsApiRouter.use(requireAuth, requirePerson)
appsApiRouter.use((_req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next() })

// GET /api/apps — the apps this person may use (the Apps menu reads this).
appsApiRouter.get('/', (req: AuthRequest, res) => {
  const apps = loadApps().flatMap(app => {
    const ws = appWorkspacesFor(req.user!, app)
    return ws.length ? [{ slug: app.slug, name: app.name, icon: app.icon, description: app.description, url: `/apps/${app.slug}/`, workspaces: ws }] : []
  })
  res.json({ apps })
})

// GET /api/apps/:slug — this app, as the browser may see it (names only).
appsApiRouter.get('/:slug', requireApp, (req: AppRequest, res) => {
  res.json(publicApp(req.appManifest!, req.appWorkspaces!))
})

// Own storage: small JSON values by key, per (app, workspace).
appsApiRouter.get('/:slug/storage', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try { res.json({ keys: storageKeys(req.appManifest!, req.appWorkspace!) }) } catch (err) { dataError(res, err) }
})
appsApiRouter.get('/:slug/storage/:key', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try {
    const value = storageGet(req.appManifest!, req.appWorkspace!, String(req.params.key))
    if (value === undefined) { res.status(404).json({ error: 'No such key' }); return }
    res.json({ key: req.params.key, value })
  } catch (err) { dataError(res, err) }
})
appsApiRouter.put('/:slug/storage/:key', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try {
    storageSet(req.appManifest!, req.appWorkspace!, String(req.params.key), (req.body as Record<string, unknown> | undefined)?.value)
    res.json({ ok: true, key: req.params.key })
  } catch (err) { dataError(res, err) }
})
appsApiRouter.delete('/:slug/storage/:key', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try { res.json({ ok: true, deleted: storageDelete(req.appManifest!, req.appWorkspace!, String(req.params.key)) }) } catch (err) { dataError(res, err) }
})

// Own files: per (app, workspace). Sent and returned as text or base64 in JSON.
appsApiRouter.get('/:slug/files', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try { res.json({ files: listAppFiles(req.appManifest!, req.appWorkspace!) }) } catch (err) { dataError(res, err) }
})
appsApiRouter.get('/:slug/files/:name', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try {
    const data = readAppFile(req.appManifest!, req.appWorkspace!, String(req.params.name))
    if (!data) { res.status(404).json({ error: 'No such file' }); return }
    res.json({ name: req.params.name, size: data.length, content_base64: data.toString('base64') })
  } catch (err) { dataError(res, err) }
})
appsApiRouter.put('/:slug/files/:name', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    let data: Buffer
    if (typeof body.content_base64 === 'string') data = Buffer.from(body.content_base64, 'base64')
    else if (typeof body.text === 'string') data = Buffer.from(body.text, 'utf8')
    else { res.status(400).json({ error: 'Send text or content_base64' }); return }
    if (data.length > MAX_APP_FILE_BYTES) { res.status(413).json({ error: 'That file is too large (1 MB max).' }); return }
    writeAppFile(req.appManifest!, req.appWorkspace!, String(req.params.name), data)
    res.json({ ok: true, name: req.params.name, size: data.length })
  } catch (err) { dataError(res, err) }
})
appsApiRouter.delete('/:slug/files/:name', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try { res.json({ ok: true, deleted: deleteAppFile(req.appManifest!, req.appWorkspace!, String(req.params.name)) }) } catch (err) { dataError(res, err) }
})

// Side thread with an allowed chat agent.
//
// The app may open a side thread only with an agent that (1) app.json lists,
// (2) may work in this workspace, and (3) this person may already chat with.
// The thread is an ordinary chat side thread of this person with that agent:
// the UI then talks in it through the existing chat agent API
// (POST /api/agent-chat/agents/<agent>/messages with thread_id), which keeps
// its own checks. The platform keeps the app's thread ids per (app, workspace, person).
interface AppThreadRef { id: number; agent: string; user_id: number; title: string; created_at: string }

function appThreads(app: AppManifest, workspace: string): AppThreadRef[] {
  const raw = readPlatformJson(app, workspace, 'threads')
  return Array.isArray(raw) ? raw as AppThreadRef[] : []
}

function allowedAgent(req: AppRequest, res: Response, raw: unknown): string | null {
  const app = req.appManifest!
  const slug = typeof raw === 'string' ? raw.trim() : ''
  if (!slug || !app.agents.includes(slug)) {
    res.status(403).json({ error: 'This app may not talk to that agent.', code: 'app_agent_not_listed' })
    return null
  }
  const agent = findAgent(slug)
  if (!agent || !botMayUseWorkspace(agent.slug, req.appWorkspace!) || !callerMayUseAgent(req, agent.slug, 'member')) {
    res.status(403).json({ error: 'That agent is not available in this workspace.', code: 'app_agent_not_available' })
    return null
  }
  return agent.slug
}

appsApiRouter.get('/:slug/threads', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  try {
    const mine = appThreads(req.appManifest!, req.appWorkspace!)
      .filter(t => t.user_id === req.user!.id && req.appManifest!.agents.includes(t.agent) && getThread(req.user!.id, t.agent, t.id))
      .map(({ user_id: _u, ...t }) => t)
    res.json({ threads: mine })
  } catch (err) { dataError(res, err) }
})

appsApiRouter.post('/:slug/threads', requireApp, requireAppWorkspace, (req: AppRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const agent = allowedAgent(req, res, body.agent)
  if (!agent) return
  try {
    const app = req.appManifest!
    const title = typeof body.title === 'string' && body.title.trim() ? body.title : app.name
    const thread = createThread(req.user!.id, agent, title)
    const ref: AppThreadRef = { id: thread.id, agent, user_id: req.user!.id, title: thread.title, created_at: new Date().toISOString() }
    writePlatformJson(app, req.appWorkspace!, 'threads', [...appThreads(app, req.appWorkspace!), ref].slice(-500))
    res.status(201).json({
      thread: { id: ref.id, agent: ref.agent, title: ref.title, created_at: ref.created_at },
      // Where the UI sends and reads messages: the existing chat agent API.
      messages_url: `/api/agent-chat/agents/${agent}/messages`,
      thread_id: thread.id,
    })
  } catch (err) {
    if (err instanceof ThreadRejected) { res.status(err.status).json({ error: err.message }); return }
    dataError(res, err)
  }
})

// Outbound HTTPS with named workspace secrets filled in server-side.
//   { workspace, method, url, headers?, body? } with {{secret:NAME}} placeholders.
// app.json narrows FIRST (host listed, every secret named), then the secrets
// broker applies its own rules for this workspace, injects the value, sends,
// and blanks the value out of the reply. The value never reaches this file.
function placeholderNames(v: unknown, into: Set<string>): void {
  if (typeof v === 'string') { for (const m of v.matchAll(PLACEHOLDER_RE)) into.add(m[1]) }
  else if (Array.isArray(v)) v.forEach(x => placeholderNames(x, into))
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) { placeholderNames(k, into); placeholderNames(x, into) }
  }
}

appsApiRouter.post('/:slug/http', requireApp, requireAppWorkspace, async (req: AppRequest, res) => {
  const app = req.appManifest!
  const body = (req.body ?? {}) as Record<string, unknown>
  let host = ''
  let protocol = ''
  try {
    const u = new URL(typeof body.url === 'string' ? body.url : '')
    host = u.hostname.toLowerCase()
    protocol = u.protocol
    if (u.username || u.password || u.port) host = ''
  } catch { /* refused below */ }
  if (protocol !== 'https:' || !host || !app.allowed_hosts.includes(host)) {
    res.status(403).json({ error: 'This app may not call that address. Only https to a host listed in app.json is allowed.', code: 'app_host_not_allowed' })
    return
  }
  const names = new Set<string>()
  placeholderNames({ url: body.url, headers: body.headers, body: body.body }, names)
  const notListed = [...names].filter(n => !app.secrets.includes(n))
  if (notListed.length) {
    res.status(403).json({ error: `This app may not use these secrets: ${notListed.join(', ')}`, code: 'app_secret_not_listed' })
    return
  }
  // Non-admin by construction and pinned to ONE workspace, whatever the person's role.
  const caller = callerForChat(req.user!.id, req.appWorkspace!)
  let outcome
  try {
    outcome = await executeHttp({ method: body.method, url: body.url, headers: body.headers, body: body.body, workspace: req.appWorkspace! }, caller)
  } catch (err) {
    // Never echo err.message: an unexpected throw could carry request material.
    console.error('[apps] outbound error', err instanceof Error ? err.name : 'unknown')
    res.status(500).json({ error: 'Outbound request failed' })
    return
  }
  recordBrokerUse(outcome, caller, { auth: 'session', key_last4: `app:${app.slug}`, username: req.user!.username })
  res.status(outcome.httpStatus).json(outcome.body)
})

// Anything else under /api/apps is a JSON 404, never the app shell.
appsApiRouter.use((_req, res) => { res.status(404).json({ error: 'Not found' }) })

