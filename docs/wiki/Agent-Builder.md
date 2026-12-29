# Agent builder: create and edit an agent from a form (obj 902853)

Before this, an agent was made by pasting an agent file (YAML front matter plus instructions) or by
asking the Dev agent to write one, and changed by editing the file on the server. Now an admin fills
in a form. The file format, where files live and every permission check are unchanged.

## What a person sees

| Task | Before | Now |
|---|---|---|
| Create an agent | Agent setup → Templates → Paste agent file → write or paste YAML → Check → Add agent | **New agent → Fill in a form** → name, role, instructions → **Create agent** |
| Change instructions | Edit `agent.yaml` on the server (or re-paste the whole file with "replace") | Agent → ⋯ → **Settings → Profile** → edit → **Save profile** |
| See what an agent can use | Five places: Workspace access, Secret access, Settings → Integrations, the agent file, Memory | Agent → ⋯ → **Settings → What it can reach** (one live list) |

"Paste an agent file", templates and "Ask the Dev agent" are all still there.

## The form

Name, role (the one-line description), avatar, colour, instructions, workspaces, memory folders and,
when creating, the agent ID (suggested from the name; it cannot be changed later). The form is
`client/src/components/agent-builder/AgentForm.tsx`; the create dialog opens at `/agents?new=1`.

- **Workspaces are not part of the agent file.** The form saves them through the existing
  `PUT /api/agent-chat/agents/:slug/workspaces` (admin in the browser only), so that route's checks and
  side effects apply unchanged. An agent that has no workspace list yet ("works everywhere") is never
  narrowed from the form, because narrowing is one-way; the form links to the Workspace access tab.
- **A new agent starts with read-only tools** (`NEW_AGENT_DEFAULT_TOOLS`: search and read Memory, read
  the board). More tools are given under Model and tools, as before.

## Endpoints

All under `/api/agent-builder` (`routes/agent-builder.ts`, `services/agent-builder.ts`,
`services/agent-reach.ts`). None is on the agent-key surface.

| Route | Who | What |
|---|---|---|
| `GET /options` | admin signed in in the browser | workspaces and Memory folders the form offers |
| `GET /agents/:slug` | admin in the browser | the agent's form fields, plus what the form keeps untouched |
| `POST /agents` | admin in the browser | create from form fields |
| `PUT /agents/:slug` | admin in the browser | update from form fields (the ID never changes) |
| `GET /agents/:slug/reach?workspace=` | any signed-in person in the browser | the live "What it can reach" summary, read-only |

"Admin in the browser" is `requireBrowserAdmin`: an agent key, a bearer token, a card session and a
card browser are refused (403), the same rule as the paste path. A bot has no way to call these.

## How a save stays safe

1. The form fields become the same canonical YAML the paste path writes (`serializeAgentYaml`).
2. On edit, every top-level field the form does not know (`house_rules:`, a field from a newer
   release) is appended **as its raw text**, unchanged.
3. The result goes through the paste path's validator (`parseAgentFile`): slug, colour, version,
   knowledge folder and tools rules, and the refusal of anything that looks like a password or key.
4. On edit, the new text is read back with the chat loader and compared with the agent as it was. If
   any field the form does not show would change (tools, model, provider, schedules, version, author,
   how to use, example prompts), the save is refused with `would_lose_fields` and nothing is written.
5. `installAgentDef` writes the file (same folder, same registry and `agent_files` rows as paste).

A built-in agent opens in the form like any other. Saving writes this install's own copy of it (brand
name filled in); deleting that copy brings the built-in back.

Problems come back as `{error, problems: [{field, message}]}` in plain words, and the form shows each
next to its field.

Two limits were loosened so existing agents round-trip: instructions may be up to 60,000 characters
(was 20,000; the built-in Dev agent's are about 34,000) and `provider: gemini` is accepted by the file
validator (the chat loader already ran it).

## What it can reach

`agentReachSummary` asks the same functions a real turn asks, for the person looking and one
workspace: `botWorkspacesFor`, `canUseConnectorCredential` and the person's own Google and GitHub
connections, the workspace's MCP servers and the agent's `mcp` tool, `secretAccessSummaryForBotRead`
plus the Full access wall, and `resolveKnowledgeFolders` with a check that each folder exists. Each of
the five sections has a status (**OK**, **Missing** = set up but blocked, **Not set**), one sentence,
its items, and the place it is fixed (a tab of the drawer or a Settings page). A section that cannot
be read reports Missing, never OK. Secrets are names and counts only (names for admins, counts for
members); no value is read. The endpoint writes nothing.

## One drawer

The agent's Settings panel (`BotSettingsPanel`) is the one drawer, opened from the chat (⋯ →
Settings) and from the Agents page roster ("Open profile and what it can reach";
`/chat/<slug>?view=setup&section=<tab>`). Tabs: **Profile**, **What it can reach**, Model and tools,
Autonomy (with High Agency inside it since obj 904181), Workspace access, Full access, Secret access, Approve on my
behalf, and **Advanced**
(Card wakes, Long replies, and for the Dev agent DevOps and Repo rights). This is a regrouping only:
each section is the same component with its own Save, routes and checks.

## Also in this change

- Agent setup → Assignments: the raw "User ID" number box is a **Person** picker.
- Automations → New scheduled task: an **Agent** picker (left on "Default agent", nothing changes).

## Not in this change

The Full access and Secrets decoupling and the three-level autonomy ladder. They shipped separately:
see [Autonomy Ladder](Autonomy-Ladder.md). No permission switch changed meaning here.
