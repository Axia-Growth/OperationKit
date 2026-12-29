// ── bot_load_file: load a reviewed bot file from the knowledge base (obj 903014) ──
//
// Build cards draft a bot file (front matter + instructions, the format the
// admin's "Paste agent file" control takes) and save it in the knowledge base.
// Before this tool every load landed on an admin by hand. Owner decision #531
// (option B): ONE chat tool, for ONE bot.
//
// Who may call it. All of these, re-read on every call:
//   - the bot's chat slug is `operation-kit-dev`. Any other bot is refused;
//   - it is not a bot-to-bot wake (another bot must not be able to have a file
//     loaded by messaging Dev);
//   - Dev holds Full access in the workspace the file lives in, which also
//     means it is acting for an install admin (`requireWorkspace`).
// Every refusal is one `ability_refused` row in the Full access audit table,
// like any other refused Full access call.
//
// What it does. It reads ONE file from that workspace's knowledge folder and
// hands the text to `installAgentFromText`: the same parser, validation and
// install the admin paste route (`POST /api/agent-templates/import`) calls.
// There is no second validator here. So, exactly as for a paste:
//   - a slug that already exists is REPLACED IN PLACE (the paste's Replace
//     button, `overwrite`): the bot's file, name and colour change; chat
//     history and every settings table stay;
//   - a tool name outside the built-in list is accepted with a warning ("only
//     works if a connector with that name is installed"); a malformed tool
//     name is an error;
//   - a file holding anything that looks like a secret value is refused by the
//     parser's own check.
//
// What it never does. It writes the agent file, the `agents` registry row, the
// `agent_files` row and the file's schedules (new ones start switched off):
// what a paste writes, and nothing else. It has no code path to Secret access,
// the per-workspace secret grants, High Agency, approve-on-my-behalf grants,
// connector rules, Full access or the bot's workspace list. It never loads a
// file whose slug is its own (`operation-kit-dev`), takes one file per call,
// and refuses to CREATE a bot whose slug already has workspace access saved
// (such a bot would start with that workspace's secrets): a new bot starts
// with no workspace at all, so it can use no workspace secret until an admin
// grants it one.
import fs from 'fs'
import path from 'path'
import { containedIn, realpathOrNull, workspaceScopeRoots } from '../../lib/kb-workspace-scope.js'
import { logActivity } from '../activity-log.js'
import { getAgent } from '../agent-registry.js'
import { formatProblems, parseAgentFile, type AgentFileDef, type AgentFileProblem } from '../agent-file.js'
import { AgentInstallError, installAgentFromText } from '../agent-templates.js'
import { workspaceKbRoot } from '../doc-ingest/kb-paths.js'
import { ALL_TOOLS_TOKENS } from '../../../../shared/bot-tools.js'
import { loadChatAgents, type ChatAgent } from './agent-defs.js'
import { writeFullAccessAudit } from './bot-full-access.js'
import { getBotWorkspaceAccess } from './bot-workspaces.js'
import { fullAccessWorkspaces, refuse, requireWorkspace } from './full-access-tools.js'
import { resolveKnowledgePath } from './kb-tools.js'
import { ToolUseError, fn, obj, type ToolContext, type ToolOutcome, type ToolSpec } from './tool-types.js'

export const BOT_LOAD_FILE_TOOL = 'bot_load_file'
/** The only bot that is ever offered, or may call, the tool. */
export const BOT_FILE_LOAD_BOT_SLUG = 'operation-kit-dev'
export const BOT_FILE_LOAD_FNS: ReadonlySet<string> = new Set([BOT_LOAD_FILE_TOOL])

const FILE_EXT = new Set(['.md', '.markdown', '.yaml', '.yml'])
/** The parser refuses over 200 KB; do not read a huge file just to hear that. */
const MAX_FILE_BYTES = 1_000_000

const SPEC: ToolSpec = fn(
  BOT_LOAD_FILE_TOOL,
  'Load ONE reviewed bot file from the knowledge base onto the Agents page: it creates the bot, or replaces it in place when the slug already exists (chat history and every setting are kept). ' +
    'The file goes through the same checks as an admin\'s "Paste agent file". Always call it first with dry_run true (the default): you get the check result and what would change against the live bot (name, version, description, tools and knowledge folders added or removed) and nothing is changed. ' +
    'Call it with dry_run false only for a file the person asked you to load, after reading the dry run; say plainly if it adds tools. ' +
    'It never changes secret access, High Agency, approval grants, connector rules or which workspaces a bot may work in: a new bot starts with no workspace until an admin grants one. ' +
    'It cannot load your own file, and takes one file per call.',
  obj({
    path: { type: 'string', description: 'Knowledge-base path of ONE bot file (.md or .yaml), e.g. workspaces/<workspace>/bots/<slug>/agent-file.md. No wildcards.' },
    workspace: { type: 'string', description: 'The workspace whose knowledge folder holds the file. Omit to use the workspace the path is in. Only a workspace where you have Full access is accepted.' },
    dry_run: { type: 'boolean', description: 'true (default): check and compare only, change nothing. false: load the file.' },
  }, ['path']),
)

type Ctx = ToolContext

function eligible(ctx: Pick<Ctx, 'agent' | 'botWake'>): boolean {
  return ctx.agent.slug === BOT_FILE_LOAD_BOT_SLUG && !ctx.botWake
}

/** The tool spec, only for Operation Kit Dev in a turn where its Full access counts. */
export function botFileLoadToolSpecs(ctx: Ctx): ToolSpec[] {
  if (!eligible(ctx)) return []
  try {
    return fullAccessWorkspaces(ctx).length > 0 ? [SPEC] : []
  } catch {
    return []
  }
}

/** One ground-rules line for the system prompt, or '' when the tool is not offered this turn. */
export function botFileLoadPromptLine(ctx: Ctx): string {
  if (botFileLoadToolSpecs(ctx).length === 0) return ''
  return (
    `- ${BOT_LOAD_FILE_TOOL} loads a REVIEWED bot file saved in the knowledge base onto the Agents page (creates the bot, or replaces it in place), so the person does not have to paste it. ` +
    'Run it with dry_run true first and tell the person what would change, above all any tools it adds; load only a file they asked for. ' +
    'It never changes secret access, High Agency, grants, connectors or workspace access, and it cannot load your own file. A new bot has no workspace until an admin grants one on its settings panel: say so after creating one.'
  )
}

// ── helpers ──

function kbRootsOf(workspace: string, kbRoot: string): string[] {
  const out: string[] = []
  try { out.push(workspaceKbRoot(workspace)) } catch { /* bad slug */ }
  try { out.push(...workspaceScopeRoots(workspace, kbRoot)) } catch { /* no folder */ }
  const kb = realpathOrNull(kbRoot) ?? path.resolve(kbRoot)
  // Only a folder INSIDE the knowledge base counts, never the whole base.
  return [...new Set(out.map(r => realpathOrNull(r) ?? path.resolve(r)))].filter(r => r !== kb && containedIn(r, kb))
}

function liveBot(slug: string): ChatAgent | null {
  try {
    return loadChatAgents({ includeBuiltins: true, includeDemo: true }).agents.find(a => a.slug === slug) ?? null
  } catch {
    return null
  }
}

function listDiff(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  return { added: after.filter(x => !before.includes(x)), removed: before.filter(x => !after.includes(x)) }
}

export interface BotFileDiff {
  exists: boolean
  name: { before: string | null; after: string; changed: boolean }
  version: { before: string | null; after: string; changed: boolean }
  description: { before: string | null; after: string; changed: boolean }
  instructions_changed: boolean
  tools: { added: string[]; removed: string[]; gives_all_tools: boolean }
  knowledge_folders: { added: string[]; removed: string[] }
  schedules: { added: string[]; removed: string[] }
}

/** What loading `next` would change against the live bot's FILE (admin bot-page overrides are not part of a file). */
export function botFileDiff(live: ChatAgent | null, next: AgentFileDef): BotFileDiff {
  const field = (before: string | null | undefined, after: string) => ({ before: before ?? null, after, changed: (before ?? null) !== after })
  const liveName = live ? live.file_name ?? live.name : null
  const tools = listDiff(live?.tools ?? [], next.tools)
  return {
    exists: !!live,
    name: field(liveName, next.name),
    version: field(live?.version, next.version),
    description: field(live?.description, next.description),
    instructions_changed: !live || live.system_prompt.trim() !== next.system_prompt.trim(),
    tools: { ...tools, gives_all_tools: tools.added.some(t => ALL_TOOLS_TOKENS.has(t.toLowerCase())) },
    knowledge_folders: listDiff(live?.knowledge_folders ?? [], next.knowledge_folders),
    schedules: listDiff((live?.schedules ?? []).map(s => s.name), next.schedules.map(s => s.name)),
  }
}

function diffSentence(d: BotFileDiff): string {
  if (!d.exists) return 'new bot'
  const parts: string[] = []
  if (d.name.changed) parts.push(`name "${d.name.before}" → "${d.name.after}"`)
  if (d.version.changed) parts.push(`version ${d.version.before ?? '(none)'} → ${d.version.after}`)
  if (d.description.changed) parts.push('description changed')
  if (d.instructions_changed) parts.push('instructions changed')
  if (d.tools.added.length) parts.push(`tools added: ${d.tools.added.join(', ')}`)
  if (d.tools.removed.length) parts.push(`tools removed: ${d.tools.removed.join(', ')}`)
  if (d.knowledge_folders.added.length) parts.push(`folders added: ${d.knowledge_folders.added.join(', ')}`)
  if (d.knowledge_folders.removed.length) parts.push(`folders removed: ${d.knowledge_folders.removed.join(', ')}`)
  if (d.schedules.added.length) parts.push(`schedules added: ${d.schedules.added.join(', ')}`)
  if (d.schedules.removed.length) parts.push(`schedules removed: ${d.schedules.removed.join(', ')}`)
  return parts.length ? parts.join('; ') : 'no change'
}

const UNCHANGED_NOTE =
  'Not changed by this tool: secret access, High Agency, approve-on-my-behalf grants, connector rules, Full access and which workspaces the bot may work in.'

// ── the tool ──

export async function runBotFileLoadTool(ctx: Ctx, fnName: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  if (fnName !== BOT_LOAD_FILE_TOOL) throw new ToolUseError(`Unknown tool "${fnName}".`)
  const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
  const pathNote = rawPath ? `path ${rawPath.slice(0, 200)}` : 'no path'

  // 1. Only Operation Kit Dev, and never because another bot asked.
  if (ctx.agent.slug !== BOT_FILE_LOAD_BOT_SLUG) {
    refuse(ctx, BOT_LOAD_FILE_TOOL, ctx.workspace || null, `not the ${BOT_FILE_LOAD_BOT_SLUG} bot; ${pathNote}`,
      'Only the Operation Kit Dev bot can load a bot file. An admin can add this one at Agents → Templates → Paste agent file.')
  }
  if (ctx.botWake) {
    refuse(ctx, BOT_LOAD_FILE_TOOL, ctx.workspace || null, `asked for in a bot-to-bot wake; ${pathNote}`,
      'A bot file is never loaded because another bot asked. The person asks for it in this bot\'s own chat.')
  }
  // 2. Full access somewhere, for an admin (logged refusal otherwise).
  if (fullAccessWorkspaces(ctx).length === 0) requireWorkspace(ctx, BOT_LOAD_FILE_TOOL, args.workspace)
  const wantedWs = typeof args.workspace === 'string' && args.workspace.trim() ? requireWorkspace(ctx, BOT_LOAD_FILE_TOOL, args.workspace) : null

  // 3. ONE file, inside the knowledge folder of a workspace where Full access counts.
  const fail = (workspace: string | null, detail: string, message: string): never => refuse(ctx, BOT_LOAD_FILE_TOOL, workspace, `${detail}; ${pathNote}`, message)
  if (!rawPath) throw new ToolUseError('path is required: the knowledge-base path of one bot file.')
  if (Array.isArray(args.path) || /[*?[\]{}\n,]/.test(rawPath)) {
    fail(wantedWs, 'not a single file path', 'bot_load_file takes exactly one file path per call: no wildcards and no lists.')
  }
  let abs: string
  let rel: string
  try {
    ({ abs, rel } = resolveKnowledgePath(ctx, rawPath))
  } catch (err) {
    return fail(wantedWs, 'path outside the reachable knowledge folders', err instanceof Error ? err.message : 'That path is not reachable.')
  }
  const on = fullAccessWorkspaces(ctx)
  const workspace = (wantedWs ? [wantedWs] : on).find(ws => kbRootsOf(ws, ctx.kbRoot).some(root => containedIn(abs, root))) ?? null
  if (!workspace) {
    return fail(wantedWs, 'file is not in the knowledge folder of a workspace where Full access is on',
      wantedWs
        ? `"${rel}" is not inside the knowledge folder of the "${wantedWs}" workspace.`
        : `"${rel}" is not inside the knowledge folder of a workspace where you have Full access (${on.join(', ')}). Save the bot file in that workspace's folder first.`)
  }
  if (!FILE_EXT.has(path.extname(abs).toLowerCase())) {
    return fail(workspace, 'not a .md or .yaml file', 'A bot file is a .md file with front matter, or a .yaml file.')
  }
  let text: string
  try {
    const st = fs.statSync(abs)
    if (!st.isFile()) throw new Error('not a file')
    if (st.size > MAX_FILE_BYTES) return fail(workspace, 'file too large', 'That file is too large to be a bot file (limit 200 KB).')
    text = fs.readFileSync(abs, 'utf8')
  } catch {
    return fail(workspace, 'file does not exist', `File "${rel}" does not exist. Use list_folders to find the bot file.`)
  }

  // 4. The paste path's own parser and validation (secret check included).
  const parsed = parseAgentFile(text, { filename: rel })
  if (!parsed.ok) {
    return fail(workspace, `file failed validation: ${parsed.errors.map(e => e.field).join(', ')}`.slice(0, 300),
      `The bot file has problems, so nothing was changed:\n${formatProblems(parsed.errors)}`)
  }
  const def = parsed.agent
  const slugNote = `slug ${def.slug}`

  // 5. Never its own file.
  if (def.slug === BOT_FILE_LOAD_BOT_SLUG) {
    return fail(workspace, `${slugNote}: self-edit refused`, 'bot_load_file cannot load a file for operation-kit-dev itself. An admin changes this bot at Agents → Templates → Paste agent file.')
  }

  const live = liveBot(def.slug)
  const registered = getAgent(def.slug)
  if (!live && registered && !registered.archived) {
    return fail(workspace, `${slugNote}: slug belongs to an agent that is not a chat bot`,
      `"${def.slug}" is already the slug of a worker agent, not a chat bot, so loading this file would overwrite that agent's entry. Change the slug in the file, or have an admin add it by hand.`)
  }
  // 6. A NEW bot must start with no workspace, so it can use no workspace secret.
  if (!live) {
    let access: { mode: string; workspaces: string[] } = { mode: 'restricted', workspaces: [] }
    try { access = getBotWorkspaceAccess(def.slug) } catch { /* table missing = no access saved */ }
    if (access.mode === 'unrestricted' || access.workspaces.length > 0) {
      return fail(workspace, `${slugNote}: create refused, the slug already has workspace access saved`,
        `No bot called "${def.slug}" exists, but that slug already has workspace access saved (${access.mode === 'unrestricted' ? 'every workspace' : access.workspaces.join(', ')}), so a bot created now would start with that access, including those workspaces' secrets. Nothing was changed. An admin decides: remove the saved access first, or add the bot by hand.`)
    }
  }

  const diff = botFileDiff(live, def)
  const action: 'created' | 'updated' = live ? 'updated' : 'created'
  const dryRun = args.dry_run !== false
  const versions = `version ${diff.version.before ?? '(none)'} → ${def.version}`
  const who = `for ${ctx.username || `user ${ctx.userId}`}`

  if (dryRun) {
    writeFullAccessAudit({
      event: 'ability_used', slug: ctx.agent.slug, workspace, actor: `bot:${ctx.agent.slug}`, actor_user_id: ctx.userId, ability: BOT_LOAD_FILE_TOOL,
      detail: `dry run ${who}: ${rel} → ${slugNote} (would be ${action}), ${versions}`,
    })
    return {
      result: {
        ok: true, dry_run: true, changed_nothing: true, valid: true, path: rel, workspace,
        would: action === 'created' ? 'create' : 'update_in_place',
        name: def.name, slug: def.slug, version: def.version, before_version: diff.version.before,
        diff, warnings: parsed.warnings,
        note: `${diff.tools.added.length ? `This file ADDS tools (${diff.tools.added.join(', ')}): tell the person before loading it. ` : ''}${action === 'created' ? 'A new bot starts with no workspace: an admin grants one on its settings panel. ' : ''}${UNCHANGED_NOTE}`,
      },
      summary: `Checked bot file ${rel}: ${def.slug} would be ${action} (${diffSentence(diff)}). Nothing changed.`,
    }
  }

  // 7. The paste path's own install. `overwrite` only for a live bot: the Replace button.
  let warnings: AgentFileProblem[] = parsed.warnings
  try {
    const installed = installAgentFromText(text, rel, { overwrite: !!live, workspace, origin: 'import' })
    warnings = installed.warnings
  } catch (err) {
    const message = err instanceof AgentInstallError
      ? `${err.message}${err.errors?.length ? `\n${formatProblems(err.errors)}` : ''}`
      : `The bot file could not be loaded: ${err instanceof Error ? err.message : String(err)}`
    return fail(workspace, `${slugNote}: install refused`, message)
  }
  const detail = `loaded ${who}: ${rel} → ${slugNote} ${action}, ${versions}`
  writeFullAccessAudit({ event: 'ability_used', slug: ctx.agent.slug, workspace, actor: `bot:${ctx.agent.slug}`, actor_user_id: ctx.userId, ability: BOT_LOAD_FILE_TOOL, detail })
  try {
    logActivity({
      project: 'operationkit',
      workspace,
      objective_id: null,
      event_type: 'decision',
      title: `${ctx.agent.name || ctx.agent.slug} (Full access): bot file ${action === 'created' ? 'created' : 'updated'} "${def.slug}" (${versions})`.slice(0, 200),
      detail: null,
      metadata: {
        kind: 'bot_file_loaded', slug: ctx.agent.slug, ability: BOT_LOAD_FILE_TOOL, workspace, acting_for_user_id: ctx.userId,
        path: rel, loaded_slug: def.slug, action, before_version: diff.version.before, after_version: def.version, tools_added: diff.tools.added,
      },
    })
  } catch { /* the activity feed is best-effort */ }
  return {
    result: {
      ok: true, dry_run: false, action, path: rel, workspace,
      name: def.name, slug: def.slug, version: def.version, before_version: diff.version.before,
      diff, warnings,
      note: `${action === 'created' ? 'The new bot has no workspace yet: an admin grants one on its settings panel (Agents → the bot → Settings → Workspace access). ' : 'Replaced in place: chat history and settings are kept. '}${UNCHANGED_NOTE}`,
    },
    summary: `Bot file loaded: ${def.name} (${def.slug}) ${action}, ${versions}.`,
  }
}
