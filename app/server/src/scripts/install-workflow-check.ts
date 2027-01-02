#!/usr/bin/env tsx
/**
 * install-workflow-check — the throw-away test workspace and access key that
 * install/workflow-check.sh (public issue #146, obj 901745) runs its sample job in.
 *
 * Reads ONE JSON object on stdin (never argv), run inside the app container:
 *   {"action":"setup","workspace":"ok-check-…","username":"ok-verify-wf"}
 *       → creates the workspace, gives the (already created) throw-away admin
 *         membership, and mints ONE agent key limited to that workspace.
 *         Prints ONE JSON line: {"workspace","key_id","token"}. The caller
 *         writes it to a 0600 file and never prints the token.
 *   {"action":"teardown","workspace":"ok-check-…"}
 *       → deletes every agent key minted for it, its memberships, the
 *         workspace row and its knowledge-base folder. Safe to run twice.
 *   {"action":"sweep"}
 *       → teardown for EVERY leftover ok-check-* workspace (a run that was
 *         killed with SIGKILL and never reached its own teardown).
 *   {"action":"list"}
 *       → the ok-check-* workspaces that exist, one JSON line.
 *
 * Guard rail: this script can only ever touch workspaces whose slug starts
 * with `ok-check-` and keys whose label starts with KEY_LABEL_PREFIX. Cards are
 * NOT deleted here: the shell deletes them through the API first, so the
 * running server stops their sessions. Prints no secret except the one token
 * on setup's stdout.
 */
import fs from 'fs'
import path from 'path'
import { getDb, initDb } from '../db/index.js'
import { createAgentKey } from '../lib/agent-keys.js'
import { createWorkspace, getWorkspace, invalidateWorkspacesCache } from '../services/workspaces.js'
import { defaultWorkspaceKbDir } from '../lib/knowledge-base-root.js'

export const CHECK_WORKSPACE = /^ok-check-[a-z0-9-]{4,30}$/
export const CHECK_USER = /^ok-verify[a-z0-9-]{0,20}$/
export const KEY_LABEL_PREFIX = 'Install workflow check'

/** The scopes the check needs: create, start, read, cancel and delete its own cards. Never done. */
export const CHECK_KEY_SCOPES = ['board:read', 'board:write', 'board:start', 'board:cancel', 'board:delete'] as const

export type WorkflowCheckInput =
  | { action: 'setup'; workspace: string; username: string }
  | { action: 'teardown'; workspace: string }
  | { action: 'sweep' }
  | { action: 'list' }

export function parseWorkflowCheckInput(raw: unknown): WorkflowCheckInput {
  const v = (raw || {}) as Record<string, unknown>
  const action = v.action
  if (action === 'sweep' || action === 'list') return { action }
  if (action !== 'setup' && action !== 'teardown') throw new Error('action must be setup, teardown, sweep or list')
  const workspace = typeof v.workspace === 'string' ? v.workspace : ''
  if (!CHECK_WORKSPACE.test(workspace)) throw new Error('workspace must start with ok-check-')
  if (action === 'teardown') return { action, workspace }
  const username = typeof v.username === 'string' ? v.username : ''
  if (!CHECK_USER.test(username)) throw new Error('username must start with ok-verify')
  return { action, workspace, username }
}

export interface SetupResult { workspace: string; key_id: number; token: string }
export interface TeardownResult { workspace: string; keys: number; members: number; workspace_row: boolean; kb_folder: boolean }

export function setupCheck(input: { workspace: string; username: string }): SetupResult {
  const db = getDb()
  const user = db.prepare('SELECT id, role FROM users WHERE username = ?').get(input.username) as { id: number; role: string } | undefined
  if (!user) throw new Error(`no user ${input.username} (create it with install-verify-user.ts first)`)
  if (getWorkspace(input.workspace)) throw new Error(`workspace ${input.workspace} already exists`)
  createWorkspace({
    slug: input.workspace,
    name: `Install workflow check ${input.workspace.slice('ok-check-'.length)}`,
    short_label: 'CHECK',
    archived: false,
  })
  db.prepare(
    `INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'admin')
     ON CONFLICT(user_id, workspace) DO UPDATE SET role = 'admin'`,
  ).run(user.id, input.workspace)
  const r = createAgentKey(
    { id: user.id, role: user.role as 'admin' },
    { label: `${KEY_LABEL_PREFIX} ${input.workspace}`, scopes: [...CHECK_KEY_SCOPES], workspaces: [input.workspace], connectors: [] },
  )
  if (!r.ok) throw new Error(`could not mint the access key: ${r.error}`)
  return { workspace: input.workspace, key_id: r.key.id, token: r.key.token }
}

/** Remove the folder only when it is really this workspace's own default folder. */
function removeKbFolder(workspace: string): boolean {
  let dir: string
  try { dir = path.resolve(defaultWorkspaceKbDir(workspace)) } catch { return false }
  if (path.basename(dir) !== workspace || !CHECK_WORKSPACE.test(path.basename(dir))) return false
  if (!fs.existsSync(dir)) return false
  fs.rmSync(dir, { recursive: true, force: true })
  return true
}

export function teardownCheck(workspace: string): TeardownResult {
  if (!CHECK_WORKSPACE.test(workspace)) throw new Error('workspace must start with ok-check-')
  const db = getDb()
  const label = `${KEY_LABEL_PREFIX} ${workspace}`
  const keys = db.prepare('DELETE FROM agent_api_keys WHERE label = ?').run(label).changes
  const members = db.prepare('DELETE FROM user_workspaces WHERE workspace = ?').run(workspace).changes
  const row = db.prepare('DELETE FROM workspaces WHERE slug = ?').run(workspace).changes > 0
  invalidateWorkspacesCache()
  const kb = removeKbFolder(workspace)
  return { workspace, keys, members, workspace_row: row, kb_folder: kb }
}

export function listCheckWorkspaces(): string[] {
  const rows = getDb().prepare("SELECT slug FROM workspaces WHERE slug LIKE 'ok-check-%' ORDER BY slug").all() as { slug: string }[]
  return rows.map(r => r.slug).filter(s => CHECK_WORKSPACE.test(s))
}

export function runWorkflowCheck(input: WorkflowCheckInput): unknown {
  switch (input.action) {
    case 'setup': return setupCheck(input)
    case 'teardown': return teardownCheck(input.workspace)
    case 'sweep': return { swept: listCheckWorkspaces().map(teardownCheck) }
    case 'list': return { workspaces: listCheckWorkspaces() }
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)
if (isMain) {
  try {
    const input = parseWorkflowCheckInput(JSON.parse(fs.readFileSync(0, 'utf8')))
    // stdout carries exactly ONE JSON line for the shell's jq. initDb logs its
    // migrations with console.log (a fresh or just-updated DB prints several
    // lines), so every log line goes to stderr instead.
    console.log = console.info = console.warn = console.error
    initDb()
    process.stdout.write(JSON.stringify(runWorkflowCheck(input)) + '\n')
  } catch (err) {
    console.error(`workflow-check: failed — ${(err as Error).message}`)
    process.exit(1)
  }
}
