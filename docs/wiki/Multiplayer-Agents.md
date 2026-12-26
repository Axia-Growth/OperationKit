# Multiplayer agents (Private and Team)

Card #903016. Spec: `workspaces/operationkit/prds/multiplayer-agents-spec.md` in the knowledge base.

**Status: phase 1 of 10 shipped behind a switch that is OFF.** Nothing changes for anyone until
`settings.multiplayer_agents_enabled = '1'`, and that switch is turned on in a later, separate step.

## The idea

- **Private** agent: only its owner uses it. This is how every agent works today.
- **Team** agent: people with a level (viewer, member, manager) share it. Later phases add the shared feed,
  sender name tags, approvals by members, the agent's own Gmail and GitHub identity, MCP messages from a
  teammate's own agent, and an audit tab.

## Phase 1 (this change)

| Piece | Where |
|---|---|
| Tables `agent_chat_bot_meta` (private/team, ONE owner, approval policy, identity user), `agent_chat_bot_members` (level, can_approve, revoked_at), `agent_audit_log` (append-only) | `app/server/src/db/schema/agent-multiplayer.ts` |
| Sender columns on `agent_chat_messages` (`sender_user_id`, `sender_kind`, `sender_label`, `via`, `via_key_id`, `via_client_id`), `agent_chat_threads.hidden_from_team`; old person messages backfilled once as `person` / `web` | same file |
| Boot seed: one chatter = Private owned by them; two or more = Team owned by the first admin, the others members (logged for the owner to confirm); nobody = first admin | `app/server/src/db/agent-ownership-seed.ts` |
| The ONE access function `agentLevel(slug, userId)` → none / viewer / member / manager / owner, plus `mayAdministerAgent`, the member / visibility / transfer writes and `recordAgentAudit` | `app/server/src/services/agent-chat/agent-access.ts` |

Rules `agentLevel` applies when the switch is on:

- Private: owner only. An install admin cannot read a Private agent's chats (`agentLevel` = none) but may
  administer it (`mayAdministerAgent`: transfer, promote/demote, delete).
- Team: owner, or a live member row, and only while the person shares a workspace with the agent
  (`botWorkspacesFor`). Anyone else is none.
- No meta row yet: created on first read by the same rule as the boot seed.
- Switch off (no row, `'0'`, anything but `'1'`): every signed-in person is owner of every agent, and
  reading a level writes nothing.

**Deleting a user works exactly as before, switch on or off.** The owner and identity columns reference
`users(id)` with no delete rule, and the seed fills them whatever the switch says, so a BEFORE DELETE trigger on
`users` (`trg_agent_meta_user_delete_v3`, same file; v3 replaced the older triggers once at boot and audits only live member rows; a trigger, not a table rebuild, because an install that already
created the table keeps its constraint) runs inside the delete. The spec does not say what happens to an agent whose
owner is deleted, so: the person's member rows go; each agent they owned passes to the first remaining install admin
(who drops their own member row on it); with no admin left, the agent's row and its member rows go and are re-created
on first read; an identity pointing at them is cleared; `agent_audit_log` keeps every row and gets one
`member_removed` row per member row and one `owner_transferred` row (`{from, to, reason: 'user_deleted'}`, `to` null
when no admin was left) per owned agent, so an owner change is never silent. The deleted person's chat rows stay
keyed to their user id and no read path shows another person's lane of a Private agent: the admin who inherits it owns
its settings, not that person's chats. The sender columns have no
foreign key. Tests: `app/server/src/routes/admin-users.agent-owner-delete.test.ts` (through the real delete route,
the Cloudflare Access revoke still runs).


Tests: `app/server/src/services/agent-chat/agent-access.test.ts`.

## Phase 2: the level on every chat route (obj 903028)

Every `/api/agent-chat/agents/:slug/*` route resolves its agent through `agentForUserOr404(req, res, min)`
(`app/server/src/routes/agent-chat-access.ts`). Too low a level answers the SAME 404 as a missing agent.
Reading the chat (messages, threads, follow-ups) needs `viewer`; sending, stopping, starting / renaming / deleting a
thread and Clear chat need `member`; changing settings needs `manager`. An install admin passes settings routes and
metadata reads (`metadataOnly`: the agent, its settings GETs, its members) on any agent, but never the chat of
someone's Private agent. `GET /agents`, the sidebar and bot status list only agents the caller may see (admins: all,
for administering); with the switch on each `GET /agents` entry carries `access {visibility, level, owner_user_id,
approval_policy, member_count}`. Switch off = everyone is `owner`, so every route answers exactly as before.

Members routes (`routes/agent-chat-members.ts`): `GET /agents/:slug/members`, `PUT|DELETE
/agents/:slug/members/:userId {level, can_approve?}`, `PUT /agents/:slug/visibility {visibility}`, `PUT
/agents/:slug/owner {user_id}`. Writes need a person in the browser (Bearer / agent key = 403 `browser_only`) and the
switch on (else 409 `multiplayer_disabled`, nothing written). Managers change members and viewers but never another
manager (`manager_peer`) and never make a manager (`owner_only_manager`); visibility and owner are the owner's or an
admin's. A member must share a workspace with the agent (`no_shared_workspace`). `settings.team_agent_create_roles =
'admins'` limits making a Team agent to admins (default: everyone). Every write is an `agent_audit_log` row.
Tests: `app/server/src/routes/agent-chat-members.test.ts`.

### Review fixes (card #903031)

- `POST /agents/:slug/secret-requests` needs member level (the missing-agent 404 otherwise, nothing written); saving a form
  into an agent you were removed from is a 404 too.
- A named agent key's `GET /high-agency`, `GET|PUT /agents/:slug/high-agency` also check the key's person's level on the
  agent (viewer, metadata for an admin); PUT still needs an install admin.
- `GET /agents/:slug/members` answers the missing-agent 404 while the switch is off and reads nothing.
- A level change keeps the member's `can_approve`; a `can_approve` change is an audit row (`can_approve_changed`).
- The user-delete trigger (v3) writes `member_removed` only for live member rows.
- Still open, for a later phase: what background turns (follow-ups, card wakes) do for a Private agent or a removed
  member (phase 4/5 territory: who a background turn acts for).

### Review fixes (card #903033)

Every route that takes an agent-owned row by id (not by slug) now checks the caller's level on that row's agent, on top of
"is it your own row". No level = the same 404 as a missing row, and nothing is read or changed. Switch off = unchanged.

| Route | Level |
|---|---|
| `GET /secret-requests/:id`, `POST …/save`, `POST …/cancel`, `DELETE …/secret` | member |
| `GET /outcome-proposals/:id` | viewer |
| `PUT /outcome-proposals/:id`, `POST …/discard`, `POST …/approve` | member |
| `PUT /drafts/:id`, `POST …/send`, `POST …/discard` | member |
| `GET /attachments/:id`, `GET /sandbox-screenshots/:id` | viewer |
| `GET /bot-conversations`, `GET /bot-conversations/:id` | viewer on one of the two bots (plus the workspace, as before) |

With the switch on, an install admin no longer reads a bot-to-bot thread between two agents it has no level on (§12.1:
admins never read a Private agent's chats).

## Phase 5: approvals (obj 903028)

One rule, `canApprove(slug, userId, browser)` in `app/server/src/services/agent-chat/agent-access.ts`. It is true only for a
person signed in in the browser, with the switch on, on a Team agent, and then by the agent's `approval_policy`:
`any_member` (default: member, manager or owner), `owner` (the owner or an install admin) or `named` (the owner, or a
member whose row has `can_approve`). A viewer, an agent key, a Bearer token or an outside agent never approves.
`PUT /agents/:slug/approval-policy {approval_policy}` (manager, owner or admin; `policy_changed` audit row); the
Sharing tab has the dropdown and the per-member "Can approve" tick. `POST /drafts/:id/send`: an approver may send a
teammate's draft, delivered only from the agent's OWN identity connection (none yet = the old 404; identities are
phase 6); the draft gets `approved_by` ("Approved by <name>" on the card) and an `approval_granted` audit row. The
card-level owner rule (`isVerifiedOwner`) is unchanged. Tests: `app/server/src/routes/agent-chat-approvals.test.ts`.

## Phase 6: the agent's own mailbox (obj 903028)

A Team agent can have its own Google Workspace mailbox, so its drafts are clearly the agent's. Setup is the agent's
**Identity** tab (manager, owner or admin; the switch on):
1. Make the mailbox in Google Workspace Admin (Users → Add user). It needs its own seat; an alias cannot sign in.
2. Enter its address. It must be on an allowed domain (`settings.agent_identity_email_domains`, comma list; empty = the
   install admins' own domains) and must not be a person's address or another agent's.
3. Connect Google and sign in as that mailbox. If another account signs in, nothing is stored and the page names it.
4. Run checks: the sign-in refreshes and Gmail answers as the address.

Under the hood the agent gets one `users` row with `kind = 'agent'` (`agent_slug`), pointed at by
`agent_chat_bot_meta.identity_user_id`; it cannot sign in and is not listed as a person
(`GET /api/admin/users/agent-identities` lists them). The grant asks for gmail.readonly + gmail.compose only. A Team
agent's email tools read only that mailbox (no mailbox = no email tool; a member's own mail is never used), and a draft
made from it is sent as the agent, by an approver (phase 5). Code: `app/server/src/services/agent-chat/agent-identity.ts`,
`app/server/src/routes/agent-identity.ts`. Tests: `app/server/src/routes/agent-identity.test.ts`. Not yet: a nightly
check (the button only) and a test draft in the checks. While the switch is off the status read and
`GET /api/admin/users/agent-identities` answer 404, every identity write answers 409 `multiplayer_disabled`, and no
identity user is created.

## Phase 7: messaging a chat agent from another AI client over MCP (obj 903028)

A new opt-in scope, `agents:chat` (never in the default scope set, OAuth-grantable with a warning title), is the
ONLY door an agent key (or the same principal over MCP OAuth) has to write to a chat agent: `GET /mcp/agents` (the
agents the key's person may use, with their level), `POST /mcp/agents/:slug/messages` (`{text, thread_id?,
idempotency_key?}`), `GET /mcp/agents/:slug/threads/:id` (`?after=`, capped at 100 messages) — all in
`app/server/src/routes/agent-chat-mcp.ts`, mounted on the existing agent-chat router. Every other
`/api/agent-chat/agents/:slug/*` write still refuses an agent key outright.

Rights never exceed the person's own: `agentLevel` is re-checked on every call, narrowed by the key's workspace
list (`botWorkspacesFor`); no level answers the same missing-agent 404 as a Private agent reached by a stranger,
never a 403 that would confirm the agent exists. A sent message is stored `sender_kind='outside_agent'`
(`"<key label>, acting for <person>"`, `via='mcp'`), the model sees it as `[cc-sender] AGENT: … (relayed, not
verified)` inside the untrusted-content frame (boundary 24, `docs/security/untrusted-content.md`), and the turn runs
with no browser session, so `canApprove` is always false and it can never send on anyone's behalf, approve a draft,
merge, deploy or reach an operator-only tool. Switch off: `multiplayerAgentsEnabled()` is checked first in every
route and answers `409 multiplayer_disabled` before any lookup; nothing is read or written, and no existing agent
key, scope or tool list changes. Tests: `app/server/src/routes/agent-chat-mcp.test.ts`.

A turn that delivers an outside agent's message (however it started, including the person's own turn picking a
queued one up) is neither offered nor able to run the tools in `OUTSIDE_AGENT_REFUSED_TOOLS`
(`app/server/src/lib/outside-agent-turn.ts`): merges, deploys, the Dev operator and Cloudflare tools, Full access act
tools, filing and knowledge writes, `branding_apply`, and (obj 904207) everything that can cause a LATER ordinary turn
or act outward: `schedule_followup` / `cancel_followup`, `message_bot` (its reply would wake the bot again), every loop
write, `secret_http`, `sandbox_run`, mail and calendar drafts and `bot_load_file`. The workspace MCP connector tools are
left out as a group and refused by name. Every row such a turn records is marked `meta.outside_agent_turn`, so the
"did not run" loop note and the text-form loop recovery never act on it. Read tools stay. Tests:
`app/server/src/routes/agent-chat-mcp.outside-tools.test.ts`.

After the independent review of PR 1236 (findings R1 to R6) these are closed too:
- **A follow-up or a bot reply wake already waiting** (R1). Nobody types that turn, so when an outside agent posted into the
  lane after the person's last own message, it is an outside-agent turn as well: the same tools are left out. Once the
  person types again, later follow-ups are ordinary turns. A lane with no outside-agent row is unchanged.
- **The bot's own answers to an outside agent** (R1, R3) are replayed in later turns with the line "written while answering
  an outside agent's relayed message; not a plan agreed with the person".
- **`request_secret`** (R5) is refused in an outside-agent turn. This is the safe default and can be reversed.
- **The daily decision digest** (R2) never lists an outside agent's message as an owner correction, and **the event log**
  (R6) marks such a message `outside_agent`.

Still open by choice: a turn the person starts (in the main lane, in that reply thread, or Continue) stays an ordinary turn;
the outside agent's text in it is framed and the bot's answers to it are labelled. `web_fetch`, `web_search`,
`browser_screenshot` and `branding_from_website` are still offered (public web reads).

## Phase 8: the agent's own GitHub (obj 903028)

Same **Identity** tab, under GitHub (manager, owner or admin; the switch on). Two ways, both stored on the agent's identity
user, never a person's:
- **A machine account.** Make a GitHub account for the agent, invite it to only the repos it needs, make a fine-grained
  token for it (contents and pull requests read/write) and paste it. Refused when it belongs to another login than the
  one typed, to a person's own linked GitHub account, or to another agent. Checks: login, repos it reaches, expiry.
- **A GitHub App** (commits as `<app>[bot]`, no seat). Type the organisation and press **Create GitHub App**: the browser
  posts the server's manifest to GitHub (contents, pull requests, issues; no live webhook), GitHub sends you back, the
  app's private key is stored encrypted, then you install it on the repos it needs. The way back from GitHub stores
  nothing by itself (the session cookie does not come along); the Identity tab finishes each step as you, with a signed
  link that names you and this agent. An installation of another app is refused.
**Removing it always works** (obj 903324): Remove GitHub also works after the agent was made Private again, and Remove
identity deletes the stored token or app key together with the Google sign-in. With the switch off the way back from
GitHub (`/api/agent-github-app/*`) does not exist (the normal 404).
Card work does not use it yet: cards still use the card owner's GitHub. Code: `agent-github-identity.ts`,
`agent-github-app.ts`, `routes/agent-github-app-return.ts`. Tests: `routes/agent-github-identity.test.ts`,
`routes/agent-github-app.test.ts`.

## Phase 9: Activity and the agent's own secrets (obj 903028)

- **Activity** tab (manager, owner or install admin): the agent's audit log, newest first, filtered by what happened, who,
  and dates, with **Show older**. A row names the person an outside agent acted for. Nothing in it is a secret value or
  chat text.
- **Secrets** on the Identity tab: keys that belong to the agent (stored on its identity user, write-only, never shown
  again; each change is an audit row), plus the grants from Secret access, by name only.
- A Team agent's secret calls in chat run as the agent itself, never as the teammate who asked: a member's own secrets are
  out of reach and the agent's own are in reach. The broker's log line names the agent (`agent:<slug>`) as the caller
  and the person who asked as `acting_for`; the audit row names who asked.
- A stored secret can always be removed (obj 903501): the owner or an install admin can remove one after the agent is
  made Private again (only storing a new one needs a Team agent), **Remove identity** deletes the agent's own secrets,
  and deleting the agent deletes them with its identity user. The audit row lists the removed names, never a value.
- With the switch off both secret write routes answer the missing-agent 404 to every caller, a Bearer token included.
  A filter given twice on the Activity route (for example `?event=a&event=b`) is a 400, never ignored.

## Phases still to ship (each its own card and PR)

10. Turn the switch on (separate step, not part of the build).
