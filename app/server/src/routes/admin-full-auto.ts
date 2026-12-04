/**
 * Full Auto — per-bot, per-workspace admin switch (obj 901865). Mounted under
 * /api/admin, so the admin.ts facade already applies requireAuth + requireAdmin
 * (admin role only; agent keys are rejected there).
 *
 *   GET  /api/admin/full-auto
 *        → { workspaces: [{ workspace, name, bots: [...], on_count, audit }], can_manage, hard_stops, copy }
 *   PUT  /api/admin/full-auto/:workspace/bots/:slug { enabled }
 *        ONE bot in ONE workspace. No other bot, no other workspace.
 *   POST /api/admin/full-auto/:workspace/all-bots { enabled }
 *        "Turn on for all bots in this workspace" (and the off twin): a bulk
 *        action over the bots that may work in THIS workspace right now. Not a
 *        master switch: each bot can be turned off on its own afterwards, and a
 *        bot added later starts off.
 *
 * Both writes: an admin signed in in the browser ONLY (isOwnerBrowserSession:
 * admin + session cookie, no agent key / bearer). Every call is audited
 * (full_auto_audit, one row per bot + one activity line).
 *
 * Switching it on merges nothing by itself and creates no grant: see
 * services/full-auto.ts.
 */
import { Router, type Response } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { getDb } from '../db/index.js'
import { isOwnerBrowserSession } from './agent-chat-delegations.js'
import { logActivity } from './feed.js'
import { getWorkspace, listWorkspaces } from '../services/workspaces.js'
import { installedChatBots } from '../services/bots/card-owner.js'
import { botMayUseWorkspace } from '../services/agent-chat/bot-workspaces.js'
import {
  FULL_AUTO_HARD_STOPS,
  FULL_AUTO_LABEL,
  FULL_AUTO_NOT_FULL_ACCESS,
  FULL_AUTO_SHIPS_OFF,
  fullAutoStatus,
  isFullAutoOn,
  setBotFullAuto,
  setFullAutoForAllBots,
  type FullAutoChange,
} from '../services/full-auto.js'

const router = Router()

/** The chat bots that may work in this workspace right now (the "all bots" set). */
export function botsInWorkspace(workspace: string): { slug: string; name: string }[] {
  return installedChatBots()
    .filter(b => {
      try {
        return botMayUseWorkspace(b.slug, workspace)
      } catch {
        return false
      }
    })
    .map(b => ({ slug: b.slug.toLowerCase(), name: b.name || b.slug }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function payload(req: AuthRequest) {
  const db = getDb()
  const workspaces = listWorkspaces().map(w => ({ slug: w.slug, name: w.name }))
  return {
    label: FULL_AUTO_LABEL,
    workspaces: fullAutoStatus(db, workspaces, botsInWorkspace),
    can_manage: isOwnerBrowserSession(req),
    hard_stops: FULL_AUTO_HARD_STOPS,
    copy: { not_full_access: FULL_AUTO_NOT_FULL_ACCESS, ships_off: FULL_AUTO_SHIPS_OFF },
  }
}

/** Shared checks for both writes. Returns the workspace slug + enabled, or null after answering. */
function guard(req: AuthRequest, res: Response): { workspace: string; enabled: boolean } | null {
  if (!isOwnerBrowserSession(req)) {
    res.status(403).json({ error: 'Only an admin signed in to the app in the browser can switch Full Auto on or off. A bot or an API key never can.', code: 'owner_only' })
    return null
  }
  const enabled = req.body?.enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be true or false' })
    return null
  }
  const slug = String(req.params.workspace || '').trim()
  const ws = slug ? getWorkspace(slug) : undefined
  if (!ws) {
    res.status(404).json({ error: `No workspace "${slug}"` })
    return null
  }
  return { workspace: ws.slug, enabled }
}

function feed(req: AuthRequest, workspace: string, title: string, detail: string, metadata: Record<string, unknown>): void {
  try {
    logActivity({
      project: 'operationkit',
      workspace,
      event_type: 'decision',
      title,
      detail,
      metadata: { kind: 'full_auto_setting', workspace, user_id: req.user?.id ?? null, ...metadata },
    })
  } catch {
    /* the switch and its audit rows are written; the feed line is best-effort */
  }
}

router.get('/full-auto', (req: AuthRequest, res) => {
  res.json(payload(req))
})

router.put('/full-auto/:workspace/bots/:slug', (req: AuthRequest, res) => {
  const g = guard(req, res)
  if (!g) return
  const slug = String(req.params.slug || '').trim().toLowerCase()
  const db = getDb()
  // Turning ON needs a bot that may work here now. Turning OFF is always
  // allowed for a bot that has a row here, so an admin can clear a bot that
  // lost access or was uninstalled.
  const inWorkspace = botsInWorkspace(g.workspace).some(b => b.slug === slug)
  if (!inWorkspace && (g.enabled || !isFullAutoOn(db, g.workspace, slug))) {
    res.status(404).json({ error: `No bot "${slug}" works in workspace "${g.workspace}". Give it this workspace first (Bots → the bot → Settings → Workspace access).` })
    return
  }
  const actor = req.user?.username ?? 'unknown'
  const change = setBotFullAuto(db, { workspace: g.workspace, slug, enabled: g.enabled, actor, userId: req.user?.id ?? null })
  feed(req, g.workspace, `Full Auto ${g.enabled ? 'ON' : 'OFF'} for ${slug} in ${g.workspace}`, `Switched ${g.enabled ? 'on' : 'off'} by ${actor}${change.changed ? '' : ' (no change)'}.`, {
    slug,
    enabled: g.enabled,
    changed: change.changed,
    via: 'bot',
  })
  console.log(`[full-auto] ${g.workspace}/${slug} switched ${g.enabled ? 'ON' : 'OFF'} by ${actor}`)
  res.json({ ...payload(req), changed: [change] satisfies FullAutoChange[] })
})

router.post('/full-auto/:workspace/all-bots', (req: AuthRequest, res) => {
  const g = guard(req, res)
  if (!g) return
  const db = getDb()
  const slugs = botsInWorkspace(g.workspace).map(b => b.slug)
  // The off twin also clears bots that lost access but still have Full Auto on here.
  if (!g.enabled) {
    try {
      for (const r of db.prepare('SELECT slug FROM bot_full_auto WHERE workspace = ? AND enabled = 1').all(g.workspace) as { slug: string }[]) {
        if (!slugs.includes(r.slug)) slugs.push(r.slug)
      }
    } catch {
      /* no table: nothing extra to clear */
    }
  }
  if (slugs.length === 0) {
    res.status(409).json({ error: `No bot works in workspace "${g.workspace}" yet, so there is nothing to switch.`, code: 'no_bots' })
    return
  }
  const actor = req.user?.username ?? 'unknown'
  const changes = setFullAutoForAllBots(db, { workspace: g.workspace, slugs, enabled: g.enabled, actor, userId: req.user?.id ?? null })
  const changed = changes.filter(c => c.changed).map(c => c.slug)
  feed(
    req,
    g.workspace,
    `Full Auto ${g.enabled ? 'ON' : 'OFF'} for all bots in ${g.workspace}`,
    `${actor} switched Full Auto ${g.enabled ? 'on' : 'off'} for ${slugs.length} bot${slugs.length === 1 ? '' : 's'} in ${g.workspace}${changed.length ? ` (changed: ${changed.join(', ')})` : ' (no change)'}.`,
    { slugs, changed_slugs: changed, enabled: g.enabled, via: 'all_bots' },
  )
  console.log(`[full-auto] ${g.workspace} all bots (${slugs.join(', ')}) switched ${g.enabled ? 'ON' : 'OFF'} by ${actor}`)
  res.json({ ...payload(req), changed: changes })
})

export default router
