/**
 * "What it can reach" (L-27 B4, obj 902853): one live summary of what an agent
 * can actually use right now, for the person looking at it.
 *
 * Every line is the answer of the check the runtime itself makes, never a read
 * of a settings row on its own:
 *
 *   Workspaces          botWorkspacesFor(person, slug)      the one person ∩ agent rule
 *   Connected accounts  googleConnectorsFor / canUseConnectorCredential
 *                       (the viewer's OWN Google and GitHub; nobody else's)
 *   MCP tools           mcpToolSetFor(agent, workspace)     what a chat turn is offered
 *   Workspace secrets   secretAccessSummaryForBotRead       what the secrets broker allows
 *   Memory folders      resolveKnowledgeFolders + a look on disk
 *
 * READ ONLY. It grants nothing, changes no switch and never reads a secret
 * value: secrets are names and counts (names for an install admin only).
 * A section that cannot be read is reported as "missing", never as OK.
 */
import fs from 'fs'
import path from 'path'
import type { AgentReachSummary, ReachFix, ReachItem, ReachSection, ReachStatus } from '@operationkit/shared'
import { AUTONOMY_LEVEL_HELP, AUTONOMY_LEVEL_LABELS, AUTONOMY_SWITCHES, AUTONOMY_SWITCH_LABELS, autonomyLevelOf } from '@operationkit/shared'
import type { ChatAgent } from './agent-chat/agent-defs.js'
import { agentHasTool } from './agent-chat/tool-types.js'
import { botMayUseWorkspace, botWorkspacesFor, getBotWorkspaceAccess, personWorkspaces } from './agent-chat/bot-workspaces.js'
import { kbWorkspacesForChat } from './agent-chat/board-read-tools.js'
import { resolveKnowledgeFolders } from './agent-chat/knowledge-folders.js'
import { googleConnectorsFor } from './agent-chat/google-connectors.js'
import { mcpToolSetFor } from './agent-chat/mcp-tools.js'
import { secretAccessSummaryForBotRead } from './agent-chat/bot-secret-access.js'
import { autonomySwitchState } from './autonomy-ladder.js'
import { canUseConnectorCredential } from './connector-guard.js'
import { CONNECTOR_ID as GOOGLE_CONNECTOR, getForUser as googleFor } from './user-google-connections.js'
import { CONNECTOR_ID as GITHUB_CONNECTOR, getForUser as githubFor } from './user-github-tokens.js'
import { listServerRows } from './workspace-mcp-servers.js'
import { listWorkspaces } from './workspaces.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'

export interface ReachViewer {
  id: number
  role: string | null | undefined
}

const MAX_ITEMS = 40

const FIX: Record<ReachSection['key'], ReachFix> = {
  workspaces: { label: 'Change in Workspace access', tab: 'workspaces' },
  accounts: { label: 'Open Settings, Integrations', href: '/settings/integrations' },
  mcp: { label: 'Open Settings, Integrations', href: '/settings/integrations' },
  secrets: { label: 'Change in Secret access', tab: 'secrets' },
  memory: { label: 'Change in Profile', tab: 'profile' },
  autonomy: { label: 'Change in Autonomy', tab: 'autonomy' },
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

function unreadable(key: ReachSection['key'], title: string): ReachSection {
  return { key, title, status: 'missing', summary: 'This could not be checked just now. Try again.', items: [], fix: FIX[key] }
}

function guarded(key: ReachSection['key'], title: string, build: () => ReachSection): ReachSection {
  try {
    return build()
  } catch (err) {
    console.warn(`[agent-reach] ${key} check failed:`, err instanceof Error ? err.message : err)
    return unreadable(key, title)
  }
}

function workspaceNames(): Map<string, string> {
  try { return new Map(listWorkspaces().map(w => [w.slug, w.name])) } catch { return new Map() }
}

function workspacesSection(agent: ChatAgent, viewer: ReachViewer, names: Map<string, string>): ReachSection {
  const access = getBotWorkspaceAccess(agent.slug)
  const mine = personWorkspaces(viewer)
  const usable = new Set(botWorkspacesFor(viewer, agent.slug))
  const items: ReachItem[] = mine.slice(0, MAX_ITEMS).map(ws => ({
    label: names.get(ws) ?? ws,
    status: usable.has(ws) ? 'ok' : 'not_set',
    detail: usable.has(ws) ? 'Can read, write and be woken here.' : 'Not granted to this agent.',
  }))
  const title = 'Workspaces'
  if (usable.size === 0) {
    return {
      key: 'workspaces',
      title,
      status: 'not_set',
      summary: mine.length === 0 ? 'You are not in any workspace yet.' : 'This agent cannot work in any of your workspaces yet.',
      items,
      fix: FIX.workspaces,
    }
  }
  const unrestricted = access.mode === 'unrestricted'
  return {
    key: 'workspaces',
    title,
    status: 'ok',
    summary: unrestricted
      ? `Can work in every workspace (${plural(usable.size, 'workspace')} of yours). It has no workspace list yet.`
      : `Can work in ${plural(usable.size, 'workspace')} of yours.`,
    items,
    fix: FIX.workspaces,
  }
}

function accountsSection(agent: ChatAgent, viewer: ReachViewer, workspace: string | null): ReachSection {
  const items: ReachItem[] = []
  const use = { agent: agent.slug, workspace }

  // Google: exactly what a chat turn's email and calendar tools would get.
  const google = googleFor(viewer.id)
  const wantsMail = agentHasTool(agent, 'email')
  const wantsCal = agentHasTool(agent, 'calendar')
  if (!google?.google_email) {
    items.push({ label: 'Google', status: 'not_set', detail: 'You have not connected a Google account.' })
  } else {
    const decision = canUseConnectorCredential({ connectorId: GOOGLE_CONNECTOR, ownerUserId: viewer.id, actor: { kind: 'user', userId: viewer.id }, use })
    const got = googleConnectorsFor({ userId: viewer.id, agent: agent.slug, workspace })
    if (!decision.allowed) {
      items.push({ label: 'Google', status: 'missing', detail: `Connected as ${google.google_email}, but your "Who can use it" rule does not cover this agent here.` })
    } else if (google.last_error) {
      items.push({ label: 'Google', status: 'missing', detail: `Connected as ${google.google_email}, but Google stopped answering. Reconnect it.` })
    } else if (!wantsMail && !wantsCal) {
      items.push({ label: 'Google', status: 'not_set', detail: `Connected as ${google.google_email}. This agent's email and calendar tools are off.` })
    } else {
      const parts: string[] = []
      const gaps: string[] = []
      if (wantsMail) (got.mail ? parts : gaps).push(got.mail ? 'email (drafts only, you press Send)' : 'email permission')
      if (wantsCal) (got.calendar ? parts : gaps).push(got.calendar ? 'calendar' : 'calendar permission')
      items.push(
        gaps.length
          ? { label: 'Google', status: 'missing', detail: `Connected as ${google.google_email}, but Google has not granted: ${gaps.join(', ')}.` }
          : { label: 'Google', status: 'ok', detail: `Connected as ${google.google_email}: ${parts.join(', ')}.` },
      )
    }
  }

  // GitHub: used by the cards this agent works for you, never by a chat turn.
  const github = githubFor(viewer.id)
  if (!github?.github_login) {
    items.push({ label: 'GitHub', status: 'not_set', detail: 'You have not connected a GitHub account.' })
  } else {
    const decision = canUseConnectorCredential({ connectorId: GITHUB_CONNECTOR, ownerUserId: viewer.id, actor: { kind: 'user', userId: viewer.id }, use })
    items.push(
      decision.allowed
        ? { label: 'GitHub', status: 'ok', detail: `Connected as ${github.github_login}. Cards this agent works for you can push and open pull requests.` }
        : { label: 'GitHub', status: 'missing', detail: `Connected as ${github.github_login}, but your "Who can use it" rule does not cover this agent here.` },
    )
  }

  const status: ReachStatus = items.some(i => i.status === 'missing') ? 'missing' : items.some(i => i.status === 'ok') ? 'ok' : 'not_set'
  const okCount = items.filter(i => i.status === 'ok').length
  return {
    key: 'accounts',
    title: 'Connected accounts',
    status,
    summary:
      status === 'missing'
        ? 'An account is connected but this agent cannot use it.'
        : status === 'ok'
          ? `Can use ${plural(okCount, 'account')} of yours. An agent only ever uses the accounts of the person it works for.`
          : 'No account of yours is in reach of this agent.',
    items,
    fix: FIX.accounts,
  }
}

function mcpSection(agent: ChatAgent, workspace: string | null): ReachSection {
  const title = 'MCP tools'
  if (!workspace) return { key: 'mcp', title, status: 'not_set', summary: 'No workspace to check.', items: [], fix: FIX.mcp }
  const rows = listServerRows(workspace)
  const toolOn = agentHasTool(agent, 'mcp')
  const offered = mcpToolSetFor(agent, workspace)
  const perServer = new Map<number, number>()
  for (const t of offered.targets.values()) perServer.set(t.serverId, (perServer.get(t.serverId) ?? 0) + 1)
  const items: ReachItem[] = rows.slice(0, MAX_ITEMS).map(r => {
    const live = Number(r.enabled) !== 0 && r.status === 'connected'
    if (!live) return { label: r.name, status: 'missing' as const, detail: Number(r.enabled) === 0 ? 'Switched off in this workspace.' : 'Not connected.' }
    if (!toolOn) return { label: r.name, status: 'not_set' as const, detail: 'Connected, but this agent’s Integrations tool is off.' }
    return { label: r.name, status: 'ok' as const, detail: `${plural(perServer.get(r.id) ?? 0, 'tool')} offered to this agent.` }
  })
  if (rows.length === 0) {
    return { key: 'mcp', title, status: 'not_set', summary: 'No MCP server is set up in this workspace.', items, fix: FIX.mcp }
  }
  if (!toolOn) {
    return {
      key: 'mcp',
      title,
      status: 'not_set',
      summary: `${plural(rows.length, 'MCP server')} in this workspace, but this agent’s Integrations tool is off.`,
      items,
      fix: { label: 'Turn on in Model and tools', tab: 'model' },
    }
  }
  const total = offered.specs.length
  return {
    key: 'mcp',
    title,
    status: total > 0 ? 'ok' : 'missing',
    summary: total > 0 ? `Can call ${plural(total, 'tool')} from ${plural(perServer.size, 'MCP server')}.` : 'No MCP server here is connected, so no tool is offered.',
    items,
    fix: FIX.mcp,
  }
}

function secretsSection(agent: ChatAgent, viewer: ReachViewer, workspace: string | null): ReachSection {
  const title = 'Workspace secrets'
  if (!workspace || !botMayUseWorkspace(agent.slug, workspace)) {
    return { key: 'secrets', title, status: 'not_set', summary: 'No workspace to check.', items: [], fix: FIX.secrets }
  }
  const s = secretAccessSummaryForBotRead(agent, workspace)
  // Names are for an install admin; everyone else gets the counts.
  const items: ReachItem[] = viewer.role === 'admin'
    ? s.secrets.slice(0, MAX_ITEMS).map(e => ({
        label: e.name,
        status: e.usable ? 'ok' as const : 'missing' as const,
        detail: e.usable ? (e.methods && e.methods.every(m => m === 'GET' || m === 'HEAD') ? 'Can use it to read.' : 'Can use it.') : 'Covered, but not usable yet (no trusted address or the tool is off).',
      }))
    : []
  // obj 902855: Full access no longer blocks secrets. The agent's own secret access switch does.
  if (!s.secrets_switch.enabled) {
    return {
      key: 'secrets',
      title,
      status: 'not_set',
      summary: 'Secret access is switched off for this agent in this workspace. Full access does not change that.',
      items: [],
      fix: { label: 'Switch on in Autonomy', tab: 'autonomy' },
    }
  }
  if (s.usable_count > 0) {
    return {
      key: 'secrets',
      title,
      status: 'ok',
      summary: `Can use ${s.usable_count} of ${plural(s.total_workspace_secrets, 'workspace secret')} by name. It never sees a value.`,
      items,
      fix: FIX.secrets,
    }
  }
  if (s.total_workspace_secrets === 0 && s.secrets.length === 0) {
    return { key: 'secrets', title, status: 'not_set', summary: 'This workspace has no secrets yet.', items, fix: { label: 'Open Settings, Secrets', href: '/settings/secrets' } }
  }
  return {
    key: 'secrets',
    title,
    status: s.all_secrets.enabled || s.secrets.length > 0 ? 'missing' : 'not_set',
    summary: s.all_secrets.enabled || s.secrets.length > 0
      ? `None of the ${plural(s.total_workspace_secrets, 'workspace secret')} is usable by this agent yet.`
      : 'Secret access is off for this agent in this workspace.',
    items,
    fix: FIX.secrets,
  }
}

/** The agent's autonomy level in this workspace (obj 902855), read from the same switches the runtime reads. */
function autonomySection(agent: ChatAgent, workspace: string | null): ReachSection {
  const title = 'Autonomy'
  if (!workspace || !botMayUseWorkspace(agent.slug, workspace)) {
    return { key: 'autonomy', title, status: 'not_set', summary: 'No workspace to check.', items: [], fix: FIX.autonomy }
  }
  const sw = autonomySwitchState(agent, workspace)
  const level = autonomyLevelOf(sw)
  const on = AUTONOMY_SWITCHES.filter(k => sw[k])
  const items: ReachItem[] = AUTONOMY_SWITCHES.map(k => ({ label: AUTONOMY_SWITCH_LABELS[k], status: sw[k] ? 'ok' as const : 'not_set' as const, detail: sw[k] ? 'On' : 'Off' }))
  if (sw.other_approvals) items.push({ label: 'Other approvals on your behalf', status: 'ok', detail: 'On' })
  return {
    key: 'autonomy',
    title,
    status: on.length > 0 || sw.other_approvals ? 'ok' : 'not_set',
    summary: `${AUTONOMY_LEVEL_LABELS[level]}. ${AUTONOMY_LEVEL_HELP[level]}`,
    items,
    fix: FIX.autonomy,
  }
}

function memorySection(agent: ChatAgent, viewer: ReachViewer): ReachSection {
  const title = 'Memory folders'
  if (agent.knowledge_folders.length === 0) {
    return { key: 'memory', title, status: 'not_set', summary: 'No memory folder is set, so it reads and writes no notes.', items: [], fix: FIX.memory }
  }
  const root = path.resolve(knowledgeBaseRoot())
  const resolved = resolveKnowledgeFolders(agent, root, kbWorkspacesForChat(viewer.id, agent.slug))
  const exists = (rel: string): boolean => {
    const full = path.resolve(root, rel)
    if (full !== root && !full.startsWith(root + path.sep)) return false
    try { return fs.statSync(full).isDirectory() } catch { return false }
  }
  const items: ReachItem[] = resolved.slice(0, MAX_ITEMS).map(f => (
    exists(f)
      ? { label: f, status: 'ok' as const, detail: agentHasTool(agent, 'write_doc') ? 'Can read and write notes here.' : 'Can read notes here.' }
      : { label: f, status: 'missing' as const, detail: 'This folder does not exist in Memory yet.' }
  ))
  const ok = items.filter(i => i.status === 'ok').length
  if (items.length === 0) {
    return { key: 'memory', title, status: 'missing', summary: 'Its memory folders do not match any workspace it can work in with you.', items, fix: FIX.memory }
  }
  return {
    key: 'memory',
    title,
    status: ok === items.length ? 'ok' : 'missing',
    summary: ok === items.length ? `Reaches ${plural(ok, 'memory folder')}.` : `${items.length - ok} of ${plural(items.length, 'memory folder')} cannot be found.`,
    items,
    fix: FIX.memory,
  }
}

/**
 * The live summary for one agent, as seen by one person. `workspace` picks
 * where accounts, MCP tools and secrets are checked; it must be a workspace the
 * person is in AND the agent may work in, else the first such workspace is used.
 */
export function agentReachSummary(agent: ChatAgent, viewer: ReachViewer, workspaceRaw?: unknown): AgentReachSummary {
  const names = workspaceNames()
  let usable: string[] = []
  try { usable = botWorkspacesFor(viewer, agent.slug) } catch { usable = [] }
  const asked = typeof workspaceRaw === 'string' ? workspaceRaw.trim() : ''
  const workspace = asked && usable.includes(asked) ? asked : usable[0] ?? null
  return {
    slug: agent.slug,
    workspace,
    workspace_options: usable.map(slug => ({ slug, name: names.get(slug) ?? slug })),
    checked_at: new Date().toISOString(),
    sections: [
      guarded('workspaces', 'Workspaces', () => workspacesSection(agent, viewer, names)),
      guarded('autonomy', 'Autonomy', () => autonomySection(agent, workspace)),
      guarded('accounts', 'Connected accounts', () => accountsSection(agent, viewer, workspace)),
      guarded('mcp', 'MCP tools', () => mcpSection(agent, workspace)),
      guarded('secrets', 'Workspace secrets', () => secretsSection(agent, viewer, workspace)),
      guarded('memory', 'Memory folders', () => memorySection(agent, viewer)),
    ],
  }
}
