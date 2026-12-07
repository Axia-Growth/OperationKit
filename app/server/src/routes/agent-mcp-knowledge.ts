/**
 * Knowledge-base, files, link-graph and event-log memory MCP tools
 * (obj 716490, obj 718417, obj 720162, obj 901767, obj 902183).
 */
import fs from 'node:fs'
import {
  ID_SCHEMA,
  MAX_BINARY_INLINE_BYTES,
  MAX_TEXT_CHARS,
  SEARCH_CARDS_SCHEMA,
  ToolError,
  clipMcp,
  compact,
  getCard,
  isTextMime,
  limitArg,
  memoryFramed,
  qs,
  searchCards,
  strArg,
  type McpTool,
} from './agent-mcp-helpers.js'

export const KNOWLEDGE_TOOLS: McpTool[] = [
  // ── knowledge (obj 716490 — names and behaviour are a stable contract) ──
  {
    name: 'search',
    access: 'read',
    scope: 'vault:read',
    description: 'Search the knowledge base (one place: imported files, chat/call imports, wiki pages, saved answers, decisions, notes). Hybrid by default: finds notes by meaning even when the words differ, and exact names, IDs and card numbers always rank first. Returns paths, snippets and scores; open a hit with read_file.',
    inputSchema: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string' },
        workspace: { type: 'string', description: 'Restrict to one workspace slug' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Default 8' },
        mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'], description: 'hybrid (default) = keyword + semantic, exact matches first; keyword = full-text only; semantic = by meaning only' },
      },
    },
    run: async (a, rest) => {
      const mode = strArg(a, 'mode')
      const r = await rest('GET', `/api/docs/search${qs({ q: strArg(a, 'q', true), workspace: strArg(a, 'workspace'), limit: limitArg(a, 8, 20), mode: mode || undefined })}`)
      return {
        // The REST route returns realpath'd paths (/private/var/... on macOS); MCP
        // clients hold the lexical spelling they configured (/var/...), so rewrite
        // each hit when both spellings resolve to the same file. Wart, kept local.
        results: (r.results ?? []).map((h: Record<string, unknown>) => {
          const c = compact(h, 500)
          if (typeof c.path === 'string') {
            try {
              const real = fs.realpathSync(c.path)
              const stripped = c.path.replace(/^\/private(?=\/)/, '')
              if (stripped !== c.path && fs.realpathSync(stripped) === real) c.path = stripped
            } catch { /* keep server spelling */ }
          }
          return c
        }),
        ...(r.mode_used ? { mode: r.mode, mode_used: r.mode_used } : {}),
        ...(r.semantic && r.semantic.available === false && r.semantic.reason ? { note: `Semantic search unavailable: ${r.semantic.reason}` } : {}),
      }
    },
  },
  {
    name: 'search_files',
    access: 'read',
    scope: 'vault:read',
    description: 'Find a non-markdown VPS file (pptx, pdf, key, images, spreadsheets, archives) by name/glob, extension, type group, folder, or modified date. Returns metadata only (path, size, mime, mtime); open one with read_file. Named agent keys must pass workspace unless pinned to one.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Filename substring' },
        glob: { type: 'string' },
        ext: { type: 'string', description: 'Comma list, e.g. "pptx,pdf"' },
        type: { type: 'string', description: 'Comma list of type groups, e.g. "presentation,document,image"' },
        path_prefix: { type: 'string', description: 'Absolute directory to search under' },
        modified_after: { type: 'string', description: 'ISO-8601' },
        modified_before: { type: 'string', description: 'ISO-8601' },
        workspace: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' },
      },
    },
    run: async (a, rest) => {
      const r = await rest('GET', `/api/files/search${qs({
        q: strArg(a, 'q'),
        glob: strArg(a, 'glob'),
        ext: strArg(a, 'ext'),
        type: strArg(a, 'type'),
        path_prefix: strArg(a, 'path_prefix'),
        modified_after: strArg(a, 'modified_after'),
        modified_before: strArg(a, 'modified_before'),
        workspace: strArg(a, 'workspace'),
        limit: limitArg(a, 50, 200),
      })}`)
      return { results: (r.results ?? []).map((h: Record<string, unknown>) => { const c = compact(h, 300); if (typeof c.path === 'string') { try { const real = fs.realpathSync(c.path); const s = c.path.replace(/^\/private(?=\/)/, ''); if (s !== c.path && fs.realpathSync(s) === real) c.path = s } catch {} } return c }), total: r.total, truncated: r.truncated }
    },
  },
  {
    name: 'list_folders',
    access: 'read',
    scope: 'vault:read',
    description: 'Browse the knowledge base tree (folders + .md pages). Omit root for the whole knowledge base; pass a folder path from a previous call to go deeper. There is one knowledge base — no source to pick.',
    inputSchema: { type: 'object', properties: { root: { type: 'string', description: 'Absolute directory path' } } },
    run: async (a, rest) => {
      const r = await rest('GET', `/api/docs/tree${qs({ root: strArg(a, 'root') })}`)
      return { root: r.root, roots: r.roots, tree: r.tree }
    },
  },
  {
    name: 'read_file',
    access: 'read',
    scope: 'vault:read',
    description: `Read (download) one file by absolute path. Markdown (.md) is read as plain text (clipped at ${MAX_TEXT_CHARS} chars). Anything else goes through the files reader: text-ish content is inlined as UTF-8 (clipped), other content is inlined base64 up to ${MAX_BINARY_INLINE_BYTES} bytes; larger files return metadata only (path/size/mime) with no content.`,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' }, workspace: { type: 'string' } },
    },
    run: async (a, rest) => {
      const filePath = strArg(a, 'path', true)!
      const workspace = strArg(a, 'workspace')
      if (filePath.toLowerCase().endsWith('.md')) {
        const f = await rest('GET', `/api/docs/file${qs({ path: filePath })}`)
        return { path: f.path, mime: 'text/markdown', size: f.size, modifiedAt: f.modifiedAt, mtime_ms: f.mtime_ms, encoding: 'utf8', content: clipMcp(f.content, MAX_TEXT_CHARS) }
      }
      const stat = await rest('GET', `/api/files/stat${qs({ path: filePath, workspace })}`)
      const meta = { path: stat.path ?? filePath, name: stat.name, mime: stat.mime, size: stat.size, mtime: stat.mtime, workspace: stat.workspace }
      if (typeof stat.size !== 'number' || (!isTextMime(stat.mime) && stat.size > MAX_BINARY_INLINE_BYTES)) {
        return { ...meta, encoding: null, content: null, truncated: true, note: `${stat.size ?? '?'} bytes; over the ${MAX_BINARY_INLINE_BYTES}-byte inline cap for non-text content. Use search_files for metadata only.` }
      }
      if (isTextMime(stat.mime) && stat.size > MAX_BINARY_INLINE_BYTES * 4) {
        return { ...meta, encoding: null, content: null, truncated: true, note: `${stat.size} bytes of text; too large to inline.` }
      }
      const dl = await rest('GET', `/api/files/download${qs({ path: filePath, workspace })}`, undefined, undefined, { raw: true })
      if (isTextMime(stat.mime)) {
        return { ...meta, encoding: 'utf8', content: clipMcp(dl.buffer.toString('utf8'), MAX_TEXT_CHARS) }
      }
      return { ...meta, encoding: 'base64', content: dl.buffer.toString('base64') }
    },
  },
  {
    name: 'get_card',
    access: 'read',
    scope: 'board:read',
    aliasOf: 'get_objective',
    description: 'Alias of get_objective (kept for connectors set up before the board tools). Fetch one board card by id: description, status, plan, last session summary, AI review findings, PR. Stuck in review with a stale verdict (the PR moved since its AI review): request_ai_review.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID_SCHEMA } },
    run: getCard,
  },
  {
    name: 'search_cards',
    access: 'read',
    scope: 'board:read',
    aliasOf: 'search_objectives',
    description: 'Alias of search_objectives (kept for connectors set up before the board tools). Keyword search over every card, including done/cancelled.',
    inputSchema: SEARCH_CARDS_SCHEMA,
    run: searchCards,
  },

  // ── knowledge additions (obj 718417) ──
  {
    name: 'file_info',
    access: 'read',
    scope: 'vault:read',
    description: 'Details for one non-markdown file without downloading it: size, mime, modified/created time, optional sha256.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute path as returned by search_files' },
        workspace: { type: 'string' },
        sha256: { type: 'boolean', description: 'Also compute the SHA-256 of the content' },
      },
    },
    run: async (a, rest) => compact(await rest('GET', `/api/files/stat${qs({ path: strArg(a, 'path', true), workspace: strArg(a, 'workspace'), sha256: a.sha256 === true ? '1' : undefined })}`), 500),
  },
  {
    name: 'write_doc',
    access: 'write',
    scope: 'vault:write',
    description: 'Create or overwrite one markdown page in the knowledge base (e.g. append a decision to a workspace\'s active.md — read it first and send the full new content). Path must be absolute, end in .md and sit inside the knowledge base folders list_folders returns (writable ones only).',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string', description: 'Full file content (replaces the file)' },
        expected_mtime_ms: { type: 'number', description: 'Optional mtime_ms returned by read_file; returns 409 Conflict if the file changed on disk since read' },
      },
    },
    run: async (a, rest) => {
      const body: Record<string, unknown> = {
        path: strArg(a, 'path', true),
        content: typeof a.content === 'string' ? a.content : strArg(a, 'content', true),
      }
      if (a.expected_mtime_ms !== undefined) body.expected_mtime_ms = a.expected_mtime_ms
      const r = await rest('PUT', '/api/docs/file', body)
      const warnings = Array.isArray(r.warnings) ? r.warnings : []
      return { confirmation: `Saved ${r.path} (${r.size} bytes).`, path: r.path, size: r.size, modifiedAt: r.modifiedAt, mtime_ms: r.mtime_ms, warnings }
    },
  },
  {
    name: 'file_answer',
    access: 'write',
    scope: 'vault:write',
    description: 'Save a good answer into a workspace knowledge base as a wiki page (answers/<date>-<question>.md), linked from the pages it used, so later questions can build on it. sources = knowledge-base-relative page paths the answer used (e.g. "people/dana-ruiz.md"). The answer is checked against the pages it cites first; one that cites a missing page or makes claims its pages do not back up is saved but kept out of search until a person reviews it (check = "held").',
    inputSchema: {
      type: 'object',
      required: ['workspace', 'question', 'answer'],
      properties: {
        workspace: { type: 'string' },
        question: { type: 'string' },
        answer: { type: 'string', description: 'The answer in markdown; cite pages as [[folder/page.md]]' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Knowledge-base-relative paths of the pages used' },
      },
    },
    run: async (a, rest) => {
      const sources = Array.isArray(a.sources) ? a.sources.filter((s): s is string => typeof s === 'string') : []
      const r = await rest('POST', '/api/kb-wiki/answers', { workspace: strArg(a, 'workspace', true), question: strArg(a, 'question', true), answer: strArg(a, 'answer', true), sources })
      const check = r.check as { status?: string; reason?: string } | undefined
      const held = check?.status === 'held'
      return {
        confirmation: held ? `Saved the answer as ${r.rel}, but it is kept out of search until someone reviews it: ${check?.reason ?? ''}`.trim() : `Saved the answer as ${r.rel}.`,
        path: r.rel, title: r.title, check: check?.status ?? null, ...(held ? { reason: check?.reason ?? null } : {}),
      }
    },
  },

  // ── knowledge-gap flags (obj 901767) ──
  {
    name: 'flag_knowledge',
    access: 'write',
    scope: 'vault:write',
    description: 'Report that something in a workspace knowledge base is MISSING, WRONG or STALE (out of date), with an optional suggested fix and the card or trace it came from. The flag lands on the Knowledge base Cleanup tab and in the curator queue (list_knowledge_flags). It does NOT edit any page: flag instead of quietly rewriting a fact. Filing the same open defect again returns the existing flag with reused=true.',
    inputSchema: {
      type: 'object',
      required: ['workspace', 'kind', 'subject', 'detail'],
      properties: {
        workspace: { type: 'string' },
        kind: { type: 'string', enum: ['missing', 'wrong', 'stale'] },
        subject: { type: 'string', description: 'What knowledge is affected, in a few words' },
        detail: { type: 'string', description: 'What is missing / wrong / out of date, and how you noticed' },
        page: { type: 'string', description: 'Optional knowledge-base-relative page path, e.g. "organizations/acme.md"' },
        suggested_fix: { type: 'string', description: 'Optional proposed correction; never applied automatically' },
        objective_id: { type: 'integer', description: 'Optional card number in the same workspace' },
        trace: { type: 'string', description: 'Optional session id, run id or URL of the trace' },
      },
    },
    run: async (a, rest) => {
      const body: Record<string, unknown> = { workspace: strArg(a, 'workspace', true), kind: strArg(a, 'kind', true), subject: strArg(a, 'subject', true), detail: strArg(a, 'detail', true) }
      for (const k of ['page', 'suggested_fix', 'trace'] as const) { const v = strArg(a, k); if (v) body[k] = v }
      if (a.objective_id !== undefined) body.objective_id = a.objective_id
      const r = await rest('POST', '/api/kb-wiki/flags', body)
      return { confirmation: r.reused ? `Flag #${r.flag.id} already open; counted it again.` : `Filed flag #${r.flag.id}. No page was changed.`, flag: r.flag, reused: r.reused }
    },
  },
  {
    name: 'list_knowledge_flags',
    access: 'read',
    scope: 'vault:read',
    description: 'The knowledge-gap flag queue for one workspace, oldest first: what agents and people reported as missing, wrong or stale, with suggested fixes and the card they came from. Default status=open. Use after_id as a cursor to read only new flags. Returns {flags, total, open}.',
    inputSchema: {
      type: 'object',
      required: ['workspace'],
      properties: {
        workspace: { type: 'string' },
        status: { type: 'string', enum: ['open', 'resolved', 'dismissed', 'all'] },
        kind: { type: 'string', enum: ['missing', 'wrong', 'stale'] },
        objective_id: { type: 'integer' },
        after_id: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' },
      },
    },
    run: async (a, rest) => rest('GET', `/api/kb-wiki/flags${qs({
      workspace: strArg(a, 'workspace', true), status: strArg(a, 'status'), kind: strArg(a, 'kind'),
      objective_id: typeof a.objective_id === 'number' ? a.objective_id : undefined,
      after_id: typeof a.after_id === 'number' ? a.after_id : undefined,
      limit: limitArg(a, 50, 200),
    })}`),
  },

  // ── knowledge-base link graph (obj 720162) ──
  {
    name: 'kb_related',
    access: 'read',
    scope: 'vault:read',
    description: 'Pages in a workspace knowledge base connected to one page, with how they connect: kind = related (from the page\'s Related list, label like "works for" / "supplier of"), mentions ([[wikilink]]), cited_by (a source that cites the page) or answer_used (a saved answer that used it). depth 2 also returns pages one step further out. page = a knowledge-base-relative path ("people/dana-ruiz.md") or a page name.',
    inputSchema: {
      type: 'object',
      required: ['workspace', 'page'],
      properties: {
        workspace: { type: 'string' },
        page: { type: 'string', description: 'Path like "organizations/acme.md", or a page title / alias' },
        depth: { type: 'integer', minimum: 1, maximum: 2, description: 'Default 1' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' },
      },
    },
    run: async (a, rest) => rest('GET', `/api/kb-wiki/graph/related${qs({
      workspace: strArg(a, 'workspace', true), page: strArg(a, 'page', true), depth: limitArg(a, 1, 2, 'depth'), limit: limitArg(a, 50, 200),
    })}`),
  },
  {
    name: 'kb_who_knows',
    access: 'read',
    scope: 'vault:read',
    description: 'Who knows about a topic: person pages in a workspace knowledge base linked to it, ranked by how many sources (documents, chats, calls, saved answers) connect them to it, then by how recent the newest one is. topic = a page name ("Greenway Growers") or words ("supplier"); matched lists the pages it was read as.',
    inputSchema: {
      type: 'object',
      required: ['workspace', 'topic'],
      properties: {
        workspace: { type: 'string' },
        topic: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10' },
      },
    },
    run: async (a, rest) => rest('GET', `/api/kb-wiki/graph/who-knows${qs({ workspace: strArg(a, 'workspace', true), topic: strArg(a, 'topic', true), limit: limitArg(a, 10, 50) })}`),
  },

  // ── event-log memory (obj 902183, docs/design/EVENT-LOG-MEMORY.md §8) ──
  // Read-only. The REST route takes the workspace from the key (its list ∩ the
  // user's memberships); the result reaches the model inside an untrusted frame
  // (boundary 20), because the log holds chat, tool output and call transcripts.
  {
    name: 'memory_search',
    access: 'read',
    scope: 'board:read',
    description: 'Search the permanent event log of ONE workspace (card status changes, session summaries, decisions, approvals, messages, call transcripts) by keywords. Plain words by default (each word must appear). Returns hits with id, time, kind, card/session/call refs, a snippet and a `cite` string to paste into notes; open one with memory_read. workspace: one slug you may search; omit it only when you reach exactly one workspace, otherwise the error (400 workspace_required) lists the slugs you may use. A key with no workspace list searches as its person. Off unless the install switched memory search on: then every memory tool answers 403 code memory_tools_disabled.',
    inputSchema: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string', description: 'Words to search for' },
        workspace: { type: 'string', description: 'Workspace slug (required unless you reach exactly one workspace; the error lists the ones you may use)' },
        kinds: { type: 'string', description: 'Comma list: exact kinds (card.status) or groups (card, session, decision, approval, call) or call.segment' },
        card: { type: 'integer', description: 'Only events of this card' },
        call: { type: 'integer', description: 'Only this call' },
        company: { type: 'string', description: 'Only call segments of this company (name or email domain)' },
        since: { type: 'string', description: 'ISO-8601, inclusive' },
        until: { type: 'string', description: 'ISO-8601, exclusive' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10' },
        cursor: { type: 'string', description: 'next_cursor from the previous page' },
      },
    },
    run: async (a, rest) => {
      const workspace = strArg(a, 'workspace')
      const r = await rest('GET', `/api/memory/search${qs({
        q: strArg(a, 'q', true), workspace, kinds: strArg(a, 'kinds'),
        card: typeof a.card === 'number' ? a.card : undefined, call: typeof a.call === 'number' ? a.call : undefined,
        company: strArg(a, 'company'), since: strArg(a, 'since'), until: strArg(a, 'until'),
        limit: limitArg(a, 10, 50), cursor: strArg(a, 'cursor'),
      })}`)
      return memoryFramed(r, 'memory_search')
    },
  },
  {
    name: 'memory_read',
    access: 'read',
    scope: 'board:read',
    description: 'Read the event log in full: one event with `context` rows around it (event_id, e.g. 123 or r123), one call with its transcript segments in a time range (call_id, from/to as hh:mm:ss), or one card\'s whole timeline oldest first (card_id). Give exactly one of event_id, call_id, card_id. Returns the rows as untrusted text plus the workspace they came from. workspace: one slug you may search; omit it only when you reach exactly one workspace, otherwise the error (400 workspace_required) lists the slugs you may use. A key with no workspace list searches as its person. Off unless the install switched memory search on: then every memory tool answers 403 code memory_tools_disabled.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace slug (required unless you reach exactly one workspace; the error lists the ones you may use)' },
        event_id: { type: ['integer', 'string'], description: 'An event number from memory_search (123, or r123 for a restricted call)' },
        call_id: { type: ['integer', 'string'] },
        card_id: { type: 'integer' },
        context: { type: 'integer', minimum: 0, maximum: 20, description: 'event_id only: rows before and after, default 0' },
        from: { type: 'string', description: 'call_id only: start offset hh:mm:ss' },
        to: { type: 'string', description: 'call_id only: end offset hh:mm:ss' },
        since: { type: 'string', description: 'card_id only: ISO-8601' },
        cursor: { type: 'string', description: 'card_id only: next_cursor from the previous page' },
      },
    },
    run: async (a, rest) => {
      const workspace = strArg(a, 'workspace')
      const given = ['event_id', 'call_id', 'card_id'].filter(k => a[k] !== undefined && a[k] !== null && a[k] !== '')
      if (given.length !== 1) throw new ToolError(400, 'Give exactly one of event_id, call_id or card_id')
      // Accept a pasted ref too: "ev r12", "call 4@00:14:32".
      const id = encodeURIComponent(String(a[given[0]]).trim().replace(/^(ev|call)\s+/i, '').replace(/@.*$/, ''))
      let r: unknown
      if (given[0] === 'event_id') r = await rest('GET', `/api/memory/events/${id}${qs({ workspace, context: typeof a.context === 'number' ? a.context : undefined })}`)
      else if (given[0] === 'call_id') r = await rest('GET', `/api/memory/calls/${id}${qs({ workspace, from: strArg(a, 'from'), to: strArg(a, 'to') })}`)
      else r = await rest('GET', `/api/memory/cards/${id}/timeline${qs({ workspace, since: strArg(a, 'since'), cursor: strArg(a, 'cursor') })}`)
      return memoryFramed(r, 'memory_read')
    },
  },
  {
    name: 'memory_sql',
    access: 'read',
    scope: 'board:read',
    description: 'Run ONE read-only SQL query (SELECT or WITH) on one workspace\'s event log, for counts, timelines and joins memory_search cannot do. Call it WITHOUT sql first to get the tables, columns and example queries. Refused: ATTACH, PRAGMA, writes, more than one statement, load_extension/randomblob/zeroblob, and tables outside the log. At most 500 rows / 256 KB, 3 s. Returns columns + rows as untrusted text. Only for callers who may see every card in the workspace (else 403 sql_not_allowed). workspace: one slug you may search; omit it only when you reach exactly one workspace, otherwise the error (400 workspace_required) lists the slugs you may use. A key with no workspace list searches as its person. Off unless the install switched memory search on: then every memory tool answers 403 code memory_tools_disabled.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Workspace slug (required unless you reach exactly one workspace; the error lists the ones you may use)' },
        sql: { type: 'string', description: 'One SELECT / WITH statement. Omit to get the schema.' },
        params: { type: 'array', items: { type: ['string', 'number', 'null'] }, description: 'Positional ? parameters' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Row cap, default 500' },
      },
    },
    run: async (a, rest) => {
      const workspace = strArg(a, 'workspace')
      const sql = strArg(a, 'sql')
      if (!sql) return memoryFramed(await rest('GET', `/api/memory/schema${qs({ workspace })}`), 'memory_schema')
      const body: Record<string, unknown> = { sql }
      if (workspace) body.workspace = workspace
      if (Array.isArray(a.params)) body.params = a.params
      if (typeof a.limit === 'number') body.limit = a.limit
      return memoryFramed(await rest('POST', '/api/memory/sql', body), 'memory_sql')
    },
  },
]
