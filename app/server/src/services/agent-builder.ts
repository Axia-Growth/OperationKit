/**
 * Agent builder (L-27 B4, obj 902853): create and edit an agent from a form.
 *
 * Before this the only way to make or change an agent was to paste or edit a
 * YAML / Markdown agent file. The form sends plain fields (name, role, avatar,
 * colour, instructions, memory folders); this module turns them into the SAME
 * agent file the paste path writes and installs it through the SAME function
 * (`installAgentDef`, services/agent-templates.ts), after the SAME validation
 * (`parseAgentFile`, services/agent-file.ts: ID, colour, version, memory folder
 * and tool rules, and the "looks like a secret value" refusal).
 *
 * Nothing about where or how agent files are stored changes: one file,
 * `<agent files dir>/<slug>/agent.yaml`.
 *
 * Editing keeps everything the form does not show:
 *   - known fields (tools, model, provider, schedules, version, author,
 *     how_to_use, example_prompts) are written back with the values the file had;
 *   - front matter fields this release does not know are kept WORD FOR WORD
 *     (their raw lines are appended to the new file);
 *   - before anything is written the new text is read back and compared with
 *     the old file. A difference in a kept field refuses the save.
 *
 * A built-in agent ships read-only inside the app. Saving it from the form
 * writes this install's own copy with the same ID, which replaces the built-in
 * one (the documented override; deleting the copy brings the built-in back).
 *
 * This module never changes who may do what: workspace access, tools, secrets
 * and every autonomy switch keep their own routes and checks.
 */
import fs from 'fs'
import path from 'path'
import type {
  AgentBuilderOptions,
  AgentEditPayload,
  AgentFormColour,
  AgentFormFields,
  AgentFormProblem,
  AgentSaveResult,
} from '@operationkit/shared'
import { AGENT_FORM_COLOURS } from '@operationkit/shared'
import {
  AGENT_SLUG_RE,
  parseAgentFile,
  serializeAgentYaml,
  type AgentFileDef,
  type AgentFileProblem,
  type AgentProvider,
} from './agent-file.js'
import { AgentInstallError, installAgentDef } from './agent-templates.js'
import { getAgent } from './agent-registry.js'
import {
  BRAND_INITIALS_TOKEN,
  BRAND_TOKEN,
  BUILTIN_DIR,
  agentsDir,
  brandInitials,
  builtinsEnabled,
  parseAgentText,
  type ChatAgent,
} from './agent-chat/agent-defs.js'
import { parseMiniYaml, splitFrontMatter, type YamlValue } from './agent-chat/mini-yaml.js'
import { getBotConfig, setBotConfig } from './agent-chat/bot-config.js'
import { resolveBrandName } from './branding-config.js'
import { listWorkspaces } from './workspaces.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'

/** A new agent starts with read-only tools. An admin changes them under Model and tools. */
export const NEW_AGENT_DEFAULT_TOOLS: readonly string[] = [
  'search', 'list_folders', 'read_file', 'list_objectives', 'get_objective', 'board_briefing',
]

/** The keys the canonical file writes. Any other top-level key is "another field" and is kept as raw text. */
const WRITTEN_KEYS = new Set([
  'name', 'slug', 'description', 'avatar', 'colour', 'color', 'system_prompt', 'instructions',
  'knowledge_folders', 'tools', 'model', 'provider', 'schedules', 'version', 'author',
  'how_to_use', 'example_prompts',
])

/** The comment line written above the kept fields (and not kept a second time on the next save). */
const OTHER_FIELDS_NOTE = '# Other fields, kept as they were'

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  slug: 'Agent ID',
  description: 'Role',
  avatar: 'Avatar',
  colour: 'Colour',
  system_prompt: 'Instructions',
  knowledge_folders: 'Memory folders',
  tools: 'Tools',
  version: 'Version',
  author: 'Author',
  file: 'This agent',
}

/** Which form field a validation problem belongs to. */
const FORM_FIELD: Record<string, string> = {
  system_prompt: 'instructions',
  knowledge_folders: 'knowledge_folders',
  colour: 'colour',
  name: 'name',
  slug: 'slug',
  description: 'description',
  avatar: 'avatar',
}

export class AgentBuilderError extends Error {
  constructor(
    public status: number,
    message: string,
    public problems: AgentFormProblem[] = [],
    public code?: string,
  ) {
    super(message)
  }
}

/** A validation problem from the agent file checker, as one plain sentence for the form. */
export function plainProblem(p: AgentFileProblem): AgentFormProblem {
  const base = p.field.replace(/\[\d+\].*$/, '')
  const label = FIELD_LABELS[base] ?? base
  // The checker writes for a file reader; the form has no file, no YAML and no dashes as punctuation.
  let text = p.message
    .replace(/\s+—\s+/g, '. ')
    .replace(/\(use "[a-z_]+: \|" and indent[^)]*\)/g, '')
    .replace(/agent files reference secrets by name only; store values in Settings → Secrets\.?/i, 'Agents refer to secrets by name only. Store the value in Settings, Secrets.')
    .replace(/the file appears to contain/i, 'the text appears to contain')
    .replace(/system_prompt/g, 'the instructions')
    .trim()
  text = text.replace(/\.\s+([a-z])/g, (_m, c: string) => `. ${c.toUpperCase()}`)
  const sentence = /^(is|must|are)\b/.test(text) ? `${label} ${text}` : `${label}: ${text}`
  return { field: FORM_FIELD[base] ?? (base === 'file' ? 'file' : base), message: /[.!?]$/.test(sentence) ? sentence : `${sentence}.` }
}

// ── Reading the agent the form opens ────────────────────────────────────────

interface AgentSource {
  text: string
  file: string
  source: 'file' | 'builtin'
}

function readFirst(dir: string): { text: string; file: string } | null {
  for (const name of ['agent.yaml', 'agent.yml', 'agent.md']) {
    const file = path.join(dir, name)
    try {
      return { text: fs.readFileSync(file, 'utf8'), file }
    } catch {
      continue
    }
  }
  return null
}

function sourceOf(slug: string): AgentSource | null {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return null
  const ownRoot = path.resolve(agentsDir())
  const ownDir = path.resolve(ownRoot, slug)
  if (!ownDir.startsWith(ownRoot + path.sep)) return null
  const own = readFirst(ownDir)
  if (own) return { ...own, source: 'file' }
  if (!builtinsEnabled()) return null
  const builtinRoot = path.resolve(BUILTIN_DIR)
  const builtinDir = path.resolve(builtinRoot, slug)
  if (!builtinDir.startsWith(builtinRoot + path.sep)) return null
  const shipped = readFirst(builtinDir)
  if (!shipped) return null
  // A built-in is written with brand tokens. The install's own copy holds the real name.
  const brand = resolveBrandName()
  return {
    text: shipped.text.split(BRAND_INITIALS_TOKEN).join(brandInitials(brand)).split(BRAND_TOKEN).join(brand),
    file: shipped.file,
    source: 'builtin',
  }
}

function yamlOf(src: AgentSource): string {
  if (!src.file.endsWith('.md')) return src.text.replace(/\r\n?/g, '\n')
  return splitFrontMatter(src.text)?.front ?? ''
}

/**
 * The raw lines of every top-level field the canonical file does not write.
 * A field starts at a `key:` in column 0 and runs to the next one; comment
 * lines right above a kept field stay with it.
 */
export function otherFieldBlocks(yamlText: string): { keys: string[]; text: string } {
  const keys: string[] = []
  const out: string[] = []
  let pending: string[] = []
  let keeping = false
  for (const line of yamlText.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(\s|$)/.exec(line)
    if (m) {
      keeping = !WRITTEN_KEYS.has(m[1])
      if (keeping) {
        keys.push(m[1])
        out.push(...pending.filter(l => l.trim() !== '' && l !== OTHER_FIELDS_NOTE), line)
      }
      pending = []
    } else if (/^#/.test(line) || line.trim() === '') {
      if (keeping && line.trim() === '') out.push(line)
      else pending.push(line)
    } else if (keeping) {
      out.push(line)
    }
  }
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  return { keys, text: out.join('\n') }
}

interface Loaded {
  src: AgentSource
  agent: ChatAgent
  def: AgentFileDef
  other: { keys: string[]; text: string }
  raw: Record<string, YamlValue>
}

function loadForEdit(slug: string): Loaded {
  const src = sourceOf(slug)
  if (!src) throw new AgentBuilderError(404, `There is no agent with the ID "${slug}" that can be edited here.`, [], 'not_found')
  // The text already has its brand tokens filled in, so it is read as an install file.
  const r = parseAgentText(src.text, src.file, slug, 'file')
  if (!r.agent) {
    throw new AgentBuilderError(
      422,
      'This agent’s file has problems, so it cannot be opened in the form. Nothing was changed.',
      r.errors.map(message => ({ field: 'file', message })),
      'unreadable',
    )
  }
  const yaml = yamlOf(src)
  let raw: Record<string, YamlValue> = {}
  try { raw = parseMiniYaml(yaml) } catch { /* parseAgentText already accepted it */ }
  const a = r.agent
  const colourSet = typeof raw.colour === 'string' || typeof raw.color === 'string'
  const def: AgentFileDef = {
    name: a.name,
    slug,
    description: a.description,
    avatar: raw.avatar === undefined || raw.avatar === null || raw.avatar === '' ? null : a.avatar,
    colour: colourSet ? a.colour : null,
    system_prompt: a.system_prompt,
    knowledge_folders: a.knowledge_folders,
    tools: a.tools,
    model: a.model,
    provider: a.provider as AgentProvider | null,
    schedules: a.schedules,
    version: a.version ?? '1.0.0',
    author: a.author ?? 'unknown',
    how_to_use: a.how_to_use || null,
    example_prompts: a.example_prompts,
  }
  return { src, agent: a, def, other: otherFieldBlocks(yaml), raw }
}

function isColour(v: unknown): v is AgentFormColour {
  return typeof v === 'string' && (AGENT_FORM_COLOURS as readonly string[]).includes(v)
}

/** What the edit form opens with. `displayName` = the name people see (an admin's rename wins over the file). */
export function agentForEdit(slug: string): AgentEditPayload {
  const l = loadForEdit(slug)
  let shown = l.def.name
  try { shown = getBotConfig(slug)?.name ?? shown } catch { /* no table yet */ }
  return {
    slug,
    source: l.src.source,
    form: {
      name: shown,
      slug,
      description: l.def.description,
      avatar: l.def.avatar ?? '',
      colour: l.def.colour ?? 'grey',
      instructions: l.def.system_prompt,
      knowledge_folders: [...l.def.knowledge_folders],
    },
    kept: {
      tools: [...l.def.tools],
      model: l.def.model,
      provider: l.def.provider,
      schedules: l.def.schedules.length,
      version: l.agent.version,
      author: l.agent.author,
      how_to_use: !!l.def.how_to_use,
      example_prompts: l.def.example_prompts?.length ?? 0,
      other_fields: l.other.keys,
    },
  }
}

// ── Reading the form ────────────────────────────────────────────────────────

function text(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Take the form body as untrusted input. Only shape is checked here; the agent file checker judges the values. */
export function readForm(body: unknown): AgentFormFields {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const problems: AgentFormProblem[] = []
  const folders: string[] = []
  if (b.knowledge_folders !== undefined && !Array.isArray(b.knowledge_folders)) {
    problems.push({ field: 'knowledge_folders', message: 'Memory folders must be a list of folder names.' })
  } else {
    for (const f of (b.knowledge_folders as unknown[] | undefined) ?? []) {
      if (typeof f !== 'string') problems.push({ field: 'knowledge_folders', message: 'Memory folders must be a list of folder names.' })
      else if (f.trim() && !folders.includes(f.trim())) folders.push(f.trim())
    }
  }
  const colourRaw = text(b.colour).trim().toLowerCase() || 'grey'
  if (!isColour(colourRaw)) problems.push({ field: 'colour', message: `Colour must be one of ${AGENT_FORM_COLOURS.join(', ')}.` })
  if (problems.length) throw new AgentBuilderError(400, 'Some fields need fixing. Nothing was saved.', problems, 'invalid')
  return {
    name: text(b.name).trim(),
    slug: text(b.slug).trim().toLowerCase(),
    description: text(b.description).trim(),
    avatar: text(b.avatar).trim(),
    colour: colourRaw as AgentFormColour,
    instructions: text(b.instructions).replace(/\r\n?/g, '\n').trim(),
    knowledge_folders: folders,
  }
}

function validated(textOut: string, slug: string): { def: AgentFileDef; warnings: AgentFileProblem[] } {
  const parsed = parseAgentFile(textOut, { filename: `${slug}/agent.yaml` })
  if (!parsed.ok) {
    throw new AgentBuilderError(400, 'Some fields need fixing. Nothing was saved.', parsed.errors.map(plainProblem), 'invalid')
  }
  return { def: parsed.agent, warnings: parsed.warnings }
}

/** Equal apart from whitespace at the ends of a text (a block of text is written back with one final newline). */
function same(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => JSON.stringify(v ?? null, (_k, x: unknown) => (typeof x === 'string' ? x.trim() : x))
  return norm(a) === norm(b)
}

/** The warnings worth showing on a form (a missing description; never file-format chatter). */
function formWarnings(ws: AgentFileProblem[]): AgentFormProblem[] {
  return ws.filter(w => w.field === 'description').map(() => ({ field: 'description', message: 'Role is empty. One line on what the agent does helps people pick the right one.' }))
}

function install(def: AgentFileDef, opts: Parameters<typeof installAgentDef>[1]): ReturnType<typeof installAgentDef> {
  try {
    return installAgentDef(def, opts)
  } catch (err) {
    if (err instanceof AgentInstallError) {
      throw new AgentBuilderError(err.status, err.status === 409 ? `An agent with the ID "${def.slug}" already exists. Pick another ID.` : err.message, err.errors.map(plainProblem), err.status === 409 ? 'exists' : undefined)
    }
    throw err
  }
}

// ── Create ──────────────────────────────────────────────────────────────────

export function createAgentFromForm(body: unknown, actor: { username: string }): AgentSaveResult {
  const form = readForm(body)
  if (!form.slug) throw new AgentBuilderError(400, 'Some fields need fixing. Nothing was saved.', [{ field: 'slug', message: 'Agent ID is required. It is a short name like "sales-follow-up".' }], 'invalid')
  // Never over an agent that already answers to this ID: an install file, a built-in, or a board agent.
  const reg = AGENT_SLUG_RE.test(form.slug) ? getAgent(form.slug) : undefined
  if (sourceOf(form.slug) || (reg && !reg.archived)) {
    throw new AgentBuilderError(409, `An agent with the ID "${form.slug}" already exists. Pick another ID.`, [{ field: 'slug', message: `An agent with the ID "${form.slug}" already exists. Pick another ID.` }], 'exists')
  }
  const def: AgentFileDef = {
    name: form.name,
    slug: form.slug,
    description: form.description,
    avatar: form.avatar || null,
    colour: form.colour,
    system_prompt: form.instructions,
    knowledge_folders: form.knowledge_folders,
    tools: [...NEW_AGENT_DEFAULT_TOOLS],
    model: null,
    provider: null,
    schedules: [],
    version: '1.0.0',
    author: actor.username || 'unknown',
    how_to_use: null,
    example_prompts: [],
  }
  const fileText = serializeAgentYaml(def)
  const ok = validated(fileText, form.slug)
  install(ok.def, { overwrite: false, origin: 'import', fileText })
  return { slug: form.slug, action: 'created', warnings: formWarnings(ok.warnings) }
}

// ── Edit ────────────────────────────────────────────────────────────────────

const KEPT_FIELDS = ['tools', 'model', 'provider', 'schedules', 'version', 'author', 'how_to_use', 'example_prompts'] as const

export function updateAgentFromForm(slug: string, body: unknown, actor: { username: string }): AgentSaveResult {
  const l = loadForEdit(slug)
  const form = readForm(body)
  if (form.slug && form.slug !== slug) {
    throw new AgentBuilderError(400, 'Some fields need fixing. Nothing was saved.', [{ field: 'slug', message: 'An agent’s ID cannot be changed after it is created.' }], 'invalid')
  }
  const def: AgentFileDef = {
    ...l.def,
    name: form.name,
    description: form.description,
    avatar: form.avatar || null,
    colour: form.colour,
    system_prompt: form.instructions,
    knowledge_folders: form.knowledge_folders,
  }
  let fileText = serializeAgentYaml(def)
  if (l.other.text) fileText += `${OTHER_FIELDS_NOTE}\n${l.other.text}\n`
  const ok = validated(fileText, slug)

  // Round trip check: read the new text the way chat reads it and compare every
  // field the form did not touch with the old file. A difference refuses the save.
  const back = parseAgentText(fileText, path.join(slug, 'agent.yaml'), slug, 'file')
  const lost: string[] = []
  if (!back.agent) lost.push('the file')
  else {
    for (const k of KEPT_FIELDS) {
      const before = k === 'how_to_use' ? l.agent.how_to_use : l.agent[k]
      const after = k === 'how_to_use' ? back.agent.how_to_use : back.agent[k]
      // A file with no version or author gets the defaults written; that adds, it does not lose.
      if ((k === 'version' || k === 'author') && before === null) continue
      if (!same(before, after)) lost.push(k)
    }
    let rawBack: Record<string, YamlValue> = {}
    try { rawBack = parseMiniYaml(fileText) } catch { lost.push('other fields') }
    for (const k of l.other.keys) if (!same(l.raw[k], rawBack[k])) lost.push(k)
  }
  if (lost.length) {
    throw new AgentBuilderError(
      422,
      `Saving would lose part of this agent’s file (${lost.join(', ')}), so nothing was saved. Edit the file with Paste an agent file instead.`,
      [],
      'would_lose_fields',
    )
  }

  install(ok.def, { overwrite: true, origin: 'import', keepOrigin: true, fileText })
  // The form shows the name people see. An admin's earlier rename (an override on
  // top of the file) would hide the name just saved, so it is cleared.
  try {
    if (getBotConfig(slug)?.name) setBotConfig(slug, { name: null }, actor.username)
  } catch { /* no override table → nothing to clear */ }
  return { slug, action: 'updated', warnings: formWarnings(ok.warnings) }
}

// ── What the form offers ────────────────────────────────────────────────────

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/** Workspaces and memory folders a person can tick. Folder NAMES only; nothing is read from inside them. */
export function agentBuilderOptions(): AgentBuilderOptions {
  let workspaces: Array<{ slug: string; name: string }> = []
  try { workspaces = listWorkspaces().map(w => ({ slug: w.slug, name: w.name })) } catch { workspaces = [] }
  const root = knowledgeBaseRoot()
  const top = subdirs(root).filter(n => n !== 'workspaces')
  const perWorkspace = subdirs(path.join(root, 'workspaces')).map(n => `workspaces/${n}`)
  return { workspaces, folders: [...perWorkspace, ...top].slice(0, 200), default_tools: [...NEW_AGENT_DEFAULT_TOOLS] }
}
