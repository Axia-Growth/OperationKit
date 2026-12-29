# Workspaces & Multi-tenancy / RBAC

OperationKit isolates work by **workspace** — one per team, business unit, or client. Each workspace has its own cards, its own linked repos, its own knowledge context, and its own members.

## Schema

Workspaces are rows in a `workspaces` table keyed by a slug (`app/server/src/db/schema/workspaces.ts`). Membership lives in the `user_workspaces` join table (`app/server/src/db/schema/core.ts`), one row per person per workspace:

| Column | Values | Default | What it is |
| --- | --- | --- | --- |
| `role` | `admin`, `member` | `member` | The person's role in that workspace |
| `objective_visibility` | `own`, `all` | `own` | Which cards the person sees in that workspace (see below) |

A person also has one install-wide role in `users.role` (`admin` or `member`, default `member`). "Global admin" below means `users.role = 'admin'`.

## What role gates

| Role | Can do |
| --- | --- |
| **member** | See and act on cards in workspaces they belong to (which cards: see `objective_visibility` below). Create cards in their own workspaces; edit, move and delete only cards they own (`requireOwnership`, `app/server/src/services/objectives-helpers.ts`) |
| **admin** (workspace) | Everything a member can. It is a narrow role: it does not open the admin API (`/api/admin/*`) and it does not widen which cards the person sees. In code it is used for workspace test credentials, decision routing and decision owners, the approve-to-merge decision, and closing loops |
| **admin** (global) | Sees every card in every workspace. Workspaces, users, linked repos (Settings → Workspaces), bot roster, templates and the advanced skill graph (sidebar → Admin → Bot setup), host cron and queue auto-start (Workflows → Runs, `/jobs`). Passes `requireAdmin` (`app/server/src/middleware/auth.ts`) |

Settings is split by scope. Everyone gets **API & MCP** (API key and agent keys), **Integrations** (their own GitHub, Google and other connected accounts), **Secrets** (their own under *Mine*; shared ones for admins) and **Phone app**. Global admins also get **Models**, **Workspaces**, **Branding**, **Email**, **Notifications**, **Browser**, **Knowledge search** and **Full Auto** (tab list: `app/client/src/components/settings/SettingsPage.tsx`). A user only ever sees cards and context for the workspaces they're a member of.

## `objective_visibility`: which cards a member sees

Each membership row carries `objective_visibility`. It is set per person, per workspace.

| Value | The person sees, in that workspace |
| --- | --- |
| `own` (default) | Only cards they created, cards assigned to them, and cards where they are listed as an assignee (`userOwnsObjective`, `app/server/src/services/objectives-helpers.ts`) |
| `all` | Every card in the workspace |

- **Global admins are not affected.** They see every card whatever the value. A workspace admin gets no bypass: the visibility checks never read the workspace role.
- **Who can change it:** a global admin only. In the app: Settings → Workspaces → Users → a person's *Workspace access* → the **Sees** field, with the choices **Own cards** and **All in workspace** (`app/client/src/components/config/UsersTab.tsx`). Over the API: `POST /api/admin/workspaces/:workspace/users` with `objective_visibility: "own" | "all"`; any other value is a `400` (`app/server/src/routes/admin-workspaces.ts`).
- **Database:** `objective_visibility TEXT NOT NULL DEFAULT 'own' CHECK(objective_visibility IN ('own', 'all'))` (`app/server/src/db/schema/core.ts`).

**Known gap: `all` is not honoured everywhere yet.** The shared membership read `getUserWorkspaces` (`app/server/src/middleware/workspace.ts`) selects only `workspace` and `role`, so the places that rely on it treat every member as `own`. A test records this as a known bug (`app/server/src/routes/objectives-progress.test.ts`).

| Surface | Honours `all` today? | Code |
| --- | --- | --- |
| Board list (`GET /api/objectives`) | No: members get the own-cards rule | `routes/objectives-crud.ts` |
| Card page (`canReadObjective`) | No | `services/objectives-helpers.ts` |
| Agent changes / attention, bot board tools, Running work | No | `lib/agent-control.ts` |
| Card search | Yes | `routes/objectives-search.ts` |
| Feed | Yes | `routes/feed.ts` |
| Loops | Yes | `services/loops/access.ts` |
| Event-log memory | Yes | `services/memory-log/access.ts` |
| Needs you blockers | Yes | `services/needs-you-blockers.ts` |
| A bot's Work view | Yes | `services/agent-chat/bot-work.ts` |
| Card browser session | Yes | `lib/card-browser-session.ts` |

(Paths in the table are under `app/server/src/`.) Until the gap is closed, a member set to **All in workspace** can find a teammate's card in search or the feed and still be refused when opening it.

## Who can do what: person, agent key, card session, bot

Four kinds of caller act on an install. Every cell below was checked against the code files listed under the table. "Could not verify" marks what the check did not settle.

- **Person**: someone signed in to the app in a browser.
- **Agent key**: a named, scoped `cc_live_…` key a person makes in Settings → API & MCP → Agent keys, used by an outside agent over REST or MCP.
- **Card session**: the AI work session running one board card, holding that card's `CC_SESSION_TOKEN`. The column describes a sandboxed session (`SESSION_ISOLATION=docker`, the value `.env.example` ships). With the variable unset the code falls back to `tmux`, where a session is an ordinary process on the server and the route allow-list below does not confine it.
- **Bot**: a chat bot on the Bots page. It has no credential of its own: it runs inside the server for the signed-in person who is chatting with it.

| | Person | Agent key | Card session (sandboxed) | Bot |
| --- | --- | --- | --- | --- |
| **Signs in with** | Browser sign-in cookie | `Authorization: Bearer cc_live_…` | `X-CC-Session-Token` (signed, tied to one card, its workspace and its acting person) | Nothing of its own; acts for the person in the chat |
| **Workspaces it reaches** | Global admin: all. Member: their memberships | The owning person's workspaces, narrowed to the key's workspace list when it has one ("Only some") | Its card's one workspace | Workspaces the person may use that are also on the bot's workspace list |
| **Cards it can read** | Global admin: all. Member: per `objective_visibility` above | Same as the owning person, inside the key's workspaces; needs `board:read` | Its own card only. No board list, no other card | Same as the person, narrowed to the bot's workspaces. With Full access on (per bot, per workspace, off by default, counts only when the person is a global admin): any card in that workspace |
| **Create cards** | Yes, in their workspaces | With `board:write`; starting one also needs `board:start` | Yes: follow-up cards pinned to its own workspace and linked to its card | Yes, if the bot has the `create_objective` tool, in a workspace the person and the bot share |
| **Edit, move, close cards** | Cards they own; a global admin any card | The person's rule plus the matching scope. `board:cancel` retires a card. Marking done needs `board:done`, and a card with a PR also needs a passing AI review or a stated override reason | Cannot change card status, not even on its own card. It reports through its notes, artifact and progress | No general edit tool. On a card wake a bot can set status and message its own cards; Full access adds taking over, commenting on and restarting cards in that workspace |
| **Answer a decision** | The decision's owner (when the decision has one), else the card's owner, or a global admin; only when signed in to the web app | Only with `board:decide`, a quoted note from the person, and only where that person could answer. The legacy full-access key cannot | No. It can raise, read and withdraw decisions on its own card | No answering tool found. A bot can raise a decision |
| **Approve a merge or deploy** | Yes. The server-side merge on approval is a switch that is off by default and needs a global or workspace admin; it never deploys | Not by itself. A bot message on a named key can approve a merge, production migration or deploy only under a grant that an admin issued in the browser | No approval of its own. Could not verify: `gh pr merge` is on the session's allowed GitHub command list for repos linked to its workspace (never with `--admin`), and the check found no server-side approval test in that relay. The deploy route needs the internal secret, which a sandbox does not hold | Merge only under an active merge grant, on its own card, with a passing AI review and green CI. Deploy only when the switch is on (off by default) and an admin asks in that chat |
| **Knowledge base** | Read and write markdown in their workspaces | `vault:read` to read, `vault:write` to write, inside the key's workspaces | Read and write its own workspace (markdown only). A reviewer session is read-only | Read and write inside the bot's `knowledge_folders`, with the tools its file lists |
| **Secrets** | Never shown a saved value. Members manage their own and their workspace's secrets; install-wide ones are admin-only | Never a value. `secrets:use` lists names and makes brokered HTTPS calls; `board:secrets_request` relays a write-only upload link. The secrets store itself is off-limits | Gets secret values for its workspace as environment variables (subject to the env allow or deny list); GitHub and Google credentials are held back and brokered instead. A reviewer session gets none. Can ask for a missing secret by name | Never a value. Can use a secret by name and ask the person for one through a masked form |
| **Users, workspaces, settings** | Global admin only | No. Admin endpoints refuse every agent key, including a global admin's. `agents:admin` changes only a bot's High Agency settings | No. Admin endpoints refuse session tokens | No user or workspace tool found. The `setup` tool applies setup changes such as branding for an admin who is chatting |
| **GitHub and Google identity** | Their own connected accounts | The owning person's connections, limited to the key's connector list (default: follows the owner's access) | The card's acting person (assignee, else creator), through the host-side broker | Google: the chatting person's account, or a Team agent's own mailbox; drafts only. GitHub identity used for a granted merge: could not verify |

**Agent key scopes.** The full list and the default set a new key gets are defined in `app/shared/types-agent-keys.ts` (`AGENT_SCOPES`, `DEFAULT_AGENT_SCOPES`). The default leaves out `board:done`, `board:delete`, `board:secrets_request`, `secrets:use`, `agents:admin`, `board:decide` and `agents:chat`: a person ticks those per key. Scopes are enforced in one place, `app/server/src/middleware/agent-key-guard.ts`; a route that is not on its map is refused.

**The legacy full-access key.** Each person can also hold one older, unscoped key (Settings → API & MCP → Generate API key). It acts as that person everywhere, admin routes included when the person is a global admin, but it cannot answer decisions.

**Two more things about card sessions.**

- The secret broker and "ask for a secret" routes work only when `session_secret_access` is on. The code default is off.
- A High Agency wake is the one case where a card session may list, read, start, hold, close and message other cards: only cards its bot owns, in its own workspace (`app/server/src/lib/high-agency-wake-scope.ts`).

**Checked against:** `app/shared/types-agent-keys.ts`, `app/shared/bot-tools.ts`, and under `app/server/src/`: `db/schema/core.ts`, `middleware/auth.ts`, `middleware/workspace.ts`, `middleware/agent-key-guard.ts`, `middleware/session-file-access.ts`, `lib/agent-keys.ts`, `lib/card-session-scope.ts`, `lib/session-trust.ts`, `lib/high-agency-wake-scope.ts`, `routes/objectives-crud.ts`, `routes/admin-workspaces.ts`, `routes/decisions.ts`, `routes/secrets.ts`, `routes/secrets-broker.ts`, `routes/docs.ts`, `services/objectives-helpers.ts`, `services/objectives-status-service.ts`, `services/decision-key-answer.ts`, `services/decision-approve-merge.ts`, `services/delegated-approvals.ts`, `services/session-spawn-env.ts`, `services/session-jail.ts`, `services/connector-broker.ts`, `services/github-broker-relay.ts`, and under `services/agent-chat/`: `tools.ts`, `bot-workspaces.ts`, `board-read-tools.ts`, `objective-create-tool.ts`, `kb-tools.ts`, `card-wake-tools.ts`, `full-access-tools.ts`, `grant-merge-tool.ts`, `google-connectors.ts`. See also [Bot full access](./Bot-Full-Access), [Bot workspace access](./Bot-Workspace-Access) and [External agents](./External-Agents).

## Why this matters for self-hosting an SMB

A single OperationKit install can run work for multiple teams or clients without them seeing each other's cards, repos, or knowledge base — the isolation is a schema-level property, not a convention you have to enforce by discipline. That's what makes "self-hosted, multi-tenant" a real claim rather than a hopeful one: you're not running N separate installs to keep N teams apart.

See [Board & Objectives Lifecycle](./Board-and-Objectives-Lifecycle) for how cards move inside a workspace, and [Knowledge Base & Context Loading](./Knowledge-Base-and-Context-Loading) for how per-workspace context is kept separate.

## Archiving and deleting

Archive hides a workspace from the board; archived ones are listed at the bottom of Settings → Organizations. An archived workspace can then be **deleted** (a reversible soft-delete that removes nothing else) — see [Deleting archived workspaces](Deleting-Archived-Workspaces.md).
