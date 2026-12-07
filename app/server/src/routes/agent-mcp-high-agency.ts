/**
 * High Agency connector tools (obj 902337) — read and set a bot's High Agency
 * level from the MCP server, and see when it next wakes.
 *
 * Same rule as every other MCP tool: each one is a thin adapter over ONE REST
 * route (HIGH_AGENCY_TOOL_ROUTES), re-issued over loopback with the caller's
 * own key, so agentKeyGuard (scope + audit) and the route's own checks
 * (workspace reach, admin person, allowed fields) decide. Nothing here touches
 * the DB.
 *
 * There is deliberately NO wake-now tool: "Wake now" is a person's click in
 * the bot's settings in the browser.
 *
 * This file is registered in MCP_TOOLS with one spread line (routes/agent-mcp.ts).
 * It must not import agent-mcp.ts at module load (that file imports this one);
 * ToolError is loaded lazily inside the one place that throws it.
 */
import type { McpTool, RestCall } from './agent-mcp.js'

/** Each tool's one REST route. agent-mcp-high-agency.test.ts checks the map against the routers, guard and OpenAPI. */
export const HIGH_AGENCY_TOOL_ROUTES = {
  get_high_agency: { method: 'GET', path: '/api/agent-chat/agents/:slug/high-agency' },
  list_high_agency: { method: 'GET', path: '/api/agent-chat/high-agency' },
  set_high_agency: { method: 'PUT', path: '/api/agent-chat/agents/:slug/high-agency' },
} as const

export type HighAgencyToolName = keyof typeof HIGH_AGENCY_TOOL_ROUTES

const WHAT_IT_IS =
  'High Agency is a bot\'s self-directed wake: on a schedule it wakes on its own, closes out the cards it owns, then (when filing is on) files and runs at most one next project. ' +
  'The level (1-10) sets how often: 1 = once a day at night, 4 = 9 times a day, 7 = 16 times a day, 10 = every hour (wakes/day: 1, 4, 6, 9, 11, 14, 16, 19, 21, 24). ' +
  '"Wake now" is not a tool: it stays a person\'s click in the bot\'s settings in the browser.'

async function badArg(message: string): Promise<never> {
  const { ToolError } = await import('./agent-mcp.js')
  throw new ToolError(400, message)
}

async function slugArg(a: Record<string, unknown>): Promise<string> {
  const v = a.slug
  if (typeof v !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(v.trim())) {
    return badArg('slug is required: the bot\'s slug, e.g. from list_chat_agents or list_high_agency')
  }
  return v.trim()
}

function route(tool: HighAgencyToolName, slug?: string): string {
  const path: string = HIGH_AGENCY_TOOL_ROUTES[tool].path
  return slug === undefined ? path : path.replace(':slug', encodeURIComponent(slug))
}

async function call(rest: RestCall, tool: HighAgencyToolName, slug?: string, body?: unknown): Promise<Record<string, unknown>> {
  return rest(HIGH_AGENCY_TOOL_ROUTES[tool].method, route(tool, slug), body)
}

export const HIGH_AGENCY_TOOLS: McpTool[] = [
  {
    name: 'get_high_agency',
    access: 'read',
    scope: 'board:read',
    description: `${WHAT_IT_IS} Returns one bot's setting: on/off, level and what it means, the workspace its wake cards land in, filing on/off, permissions, whether the schedule is paused, the last wake (time, card, result) and the next wake (ISO time plus local text), and whether install-wide loops are on. A bot outside your key's workspaces is "not found".`,
    inputSchema: {
      type: 'object',
      required: ['slug'],
      properties: { slug: { type: 'string', description: 'The bot\'s slug (list_chat_agents / list_high_agency)' } },
    },
    run: async (a, rest) => {
      const r = await call(rest, 'get_high_agency', await slugArg(a))
      return r.summary
    },
  },
  {
    name: 'list_high_agency',
    access: 'read',
    scope: 'board:read',
    description: `Which bots run on their own: one row per installed bot that has High Agency configured (on or off) in a workspace you can see — slug, name, on/off, level and what it means, filing, next wake and last wake result. ${WHAT_IT_IS}`,
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, rest) => {
      const r = await call(rest, 'list_high_agency')
      return { bots: r.bots, enabled_count: r.enabled_count, timezone: r.timezone, loops_enabled: r.loops_enabled }
    },
  },
  {
    name: 'set_high_agency',
    access: 'write',
    scope: 'agents:admin',
    description: `Turn a bot's High Agency on or off, change its level, or switch filing (may it file and run its one next project). ${WHAT_IT_IS} ` +
      'Needs a named key with the agents:admin scope (off by default; granted in Settings → You → Agent keys) whose person is an install admin, on a bot whose wake workspace is in the key\'s list. ' +
      'It changes ONLY enabled, level and filing — never the workspace, permissions, secrets, repo rights or Full access. The wake workspace must already be chosen in the browser. ' +
      'Audited as "<person> via <key label>". dry_run:true checks everything and changes nothing. Returns the new setting including the next wake.',
    inputSchema: {
      type: 'object',
      required: ['slug'],
      properties: {
        slug: { type: 'string', description: 'The bot\'s slug' },
        enabled: { type: 'boolean', description: 'true = wake on the schedule; false = stop waking' },
        level: { type: 'integer', minimum: 1, maximum: 10, description: '1 = once a day at night … 10 = every hour' },
        filing: { type: 'boolean', description: 'May a wake file and run its one next project (at most one new card per wake)' },
        dry_run: { type: 'boolean', description: 'true = check and preview only, write nothing' },
      },
    },
    run: async (a, rest) => {
      const slug = await slugArg(a)
      const body: Record<string, unknown> = {}
      if (a.enabled !== undefined) body.enabled = a.enabled
      if (a.level !== undefined) body.level = a.level
      if (a.filing !== undefined) body.allow_cards = a.filing
      if (a.dry_run !== undefined) body.dry_run = a.dry_run
      if (body.enabled === undefined && body.level === undefined && body.allow_cards === undefined) {
        return badArg('Give at least one of enabled, level or filing')
      }
      const r = await call(rest, 'set_high_agency', slug, body)
      return r.dry_run
        ? { dry_run: true, written: false, would_change: r.would_change, would_be: r.would_be, current: r.summary }
        : { dry_run: false, written: true, changed: r.changed, high_agency: r.summary }
    },
  },
]
