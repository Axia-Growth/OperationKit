# Autonomy Ladder, the Secrets switch and the secret access table (obj 902855)

Loop L-27, items B5 and C6 (option A). Three changes that belong together:

1. **Workspace secrets no longer depend on Full access.** They are two independent switches an admin sets.
2. **One Autonomy Ladder** in the agent drawer: three levels in plain words over the switches that already exist.
3. **One secret access table** per workspace: every agent against every secret name.

Nothing here gives an agent access it did not have. A level is a NAME for a set of existing switches.

## 1. Secrets and Full access are two switches

Before: an agent with Full access in a workspace could use no secret there. Switching Full access on silently
took away every secret an admin had given the agent, and nothing on screen said so.

Now each agent has a **Secrets** switch per workspace (`agent_chat_bot_secret_switch`; no row = on, which is what
every agent had before the switch existed). Full access is not consulted when the server decides secret access.

| | Before | After |
|---|---|---|
| Full access on, then a secret call | refused (always) | follows the Secrets switch |
| Switching Full access on | removed the agent's secret access | changes nothing about secrets |
| Switching Full access off | gave secret access back | changes nothing about secrets |
| Secrets switch off | (did not exist) | every broker call refused and logged, tools not offered, the picked list kept |
| Shared (install-wide) secrets for an agent with Full access anywhere | never | never (unchanged) |
| Connectors to secret stores, creating or revoking keys, DNS and Cloudflare Access under Full access | never | never (unchanged) |
| Billing under Full access | its own switch, off by default | its own switch, off by default (unchanged) |

**Existing installs.** A one-time, additive migration (`bot_secret_switch_decouple_full_access_v1`,
`decoupleSecretsFromFullAccess` in `db/schema/bot-secret-access.ts`) writes the Secrets switch as **off** for every
agent and workspace where Full access was on, so those agents keep exactly what they had: no secret access, until
an admin switches it on. It adds rows only (one switch row and one log line each); it deletes and rewrites nothing.
Undo = delete the rows whose `updated_by` is `system:decouple-migration`.

Code: `services/agent-chat/bot-secret-access.ts` (`botSecretsSwitch`, `setBotSecretsSwitch`), the Full access gate
in `full-access-exclusions.ts` (a plain broker call follows the switch; the permanent walls are unchanged).

## 2. The ladder

Agent drawer (open the agent, the menu, Settings), tab **Autonomy**, one workspace at a time.

| Level | Scheduled wakes (High Agency) | Full access | Full Auto | Approve merges on my behalf |
|---|---|---|---|---|
| 1. Ask first (default) | off | off | off | off |
| 2. Work autonomously | on | on | off | off |
| 3. Auto-ship routine work | on | on | on | on |
| Custom | any other combination, or a deploy / production migration approval | | | |

- The level is **worked out at read time** from the four switches (`autonomyLevelOf`, `shared/autonomy-ladder.ts`).
  It is never stored, so it cannot disagree with what the runtime reads.
- Of the 16 on/off combinations, 3 are a level and 13 are Custom. A deploy or production migration approval makes
  any combination Custom. A Custom agent's switches are left exactly as they are.
- **Choosing a level** (`applyAutonomyLevel`, `services/autonomy-ladder.ts`) flips only the switches that differ,
  by calling the same functions the single switches call (`setHighAgency`, `setFullAccess`, `setBotFullAuto`,
  `createGrant` / `revokeGrant`), so every check and every change log is the existing one. Switch-offs run first.
  All checks run before the first write: a level that cannot be set is refused (`409 level_blocked`) with the
  reason, and nothing moves.
- Auto-ship with no merge approval yet creates a **merge-only** grant; the admin picks the end date (a grant always
  ends). It is not "merge without asking each time": Full Auto is what makes the server merge by itself, exactly
  as before. Every merge still needs a passed AI review and green checks.
- An agent wakes in ONE workspace. If its wakes already land in another workspace, levels 2 and 3 are refused here
  with that reason.
- No level touches the Secrets switch or a connected account. No level includes creating or revoking keys, DNS or
  Cloudflare Access. Billing stays behind its own switch. Deploys and production migrations keep their approvals.

The single switches are still there, all in the agent drawer: High Agency (since obj 904181 inside the Autonomy tab,
under the levels; see [High Agency](High-Agency.md)), the Full access and Approve on my behalf tabs, and since obj 902858 a **Full Auto** switch at the bottom of the Autonomy tab for this one agent in this one
workspace. It calls the same route as Settings, Full Auto (`PUT /api/admin/full-auto/:workspace/bots/:slug`, its own
admin in the browser check and `full_auto_audit` row), then re-reads the level. A change to any single switch shows on
the ladder as the matching level or as Custom. Settings, Full Auto remains for the switch for every agent in a
workspace at once and for the Delivery loop. Repo rights, Long replies, Card wakes
stay under Advanced; the agent env list and the skill graph stay where they were.

## 3. The secret access table

Settings, Secrets, **Secret access by workspace and agent**: one row per secret NAME, one column per agent that
may work in the workspace. Each cell says whether the agent can use the name in chat (the answer comes from
`secretAccessStatus`, the function the broker's own checks mirror) and whether a card it works may hold the name
(the agent env list). A cell opens the reason in one sentence. Each agent column carries its Secrets switch.

Names only: the route returns no value, length or hint of one.

**The table is where one thing is changed (obj 902858).** Pressing a cell opens, under the table:

| Change | What it writes | Through |
|---|---|---|
| Picked for this agent: Not picked, Read only, Read and write, with the address | this agent's own entry for this name | `saveBotSecretAccess`, every other entry carried over unchanged |
| Address for every agent with All workspace secrets | the address confirmed for the name in this workspace | `saveBotSecretAccess` (`hosts`) |
| A card this agent works may hold this name | this agent's own entry on the agent env list | `addAllowlistEntry` / `removeAllowlistEntry` |
| All workspace secrets (on the agent's row): Only the names I pick, Read only, Read and write | the agent's All secrets choice | `saveBotSecretAccess` (`all_secrets`) |
| Secrets switch (on the agent's row) | the agent's Secrets switch | `setBotSecretsSwitch` |

One change is one call to `PUT /api/agent-chat/workspaces/:workspace/secret-matrix` (`saveSecretMatrixChange`). It has
no rule of its own: each change runs the save the older editor used, so the checks (exact address, never a wildcard
or an IP, at most 50 names per agent) and the log lines (`secret_access_log`, actions `bot_access` and `env_policy`)
are the existing ones, plus one `secret_matrix_changed` activity line. An address shown in a box is a suggestion
until Save. A name allowed for every agent cannot be taken from one agent in the table (409). Picking a first name
for an agent that had no secrets tool switches that tool on, as the old editor did, and the table says so.

One existing rule to know (unchanged here, from obj 902736): a Workspace name with no address takes its address from
the first entry any agent is given for it, so every agent with All workspace secrets in that workspace can then use
the name at that address. The cell editor says so before Save when the name has no address yet.

What happened to the four older editors:

| Older editor | Now |
|---|---|
| Agent drawer, Secret access (`SecretAccessSection`) | **Removed.** The tab shows the same table for that one agent (`AgentSecretAccessPane`, `?agent=<slug>`). |
| Settings, Secrets, per-agent list with "Grant all secrets" (`WorkspaceBotSecretsSection`) | **Folded in.** Its list is gone; each agent's row of the table has the All workspace secrets choice. The section keeps the workspace picker and the one bulk button for every agent. |
| Bot access on a secret row (`BotAccessModal`) | **Kept as the dialog** for a name's addresses for EVERY agent (and, for a Shared secret, which workspaces). It now also opens from the table ("Addresses for every agent"). |
| Agent env access (`AgentEnvAccessSection`) | **Kept** for what is not per agent and workspace: the mode, the secrets broker switch, every-agent and skill entries, and the asked-for list. One agent's entry for one name is changed in the table. |

## Who may call what

| Route | Who |
|---|---|
| `GET /api/agent-chat/agents/:slug/autonomy` | admin signed in in the browser |
| `PUT /api/agent-chat/agents/:slug/autonomy` `{workspace, level, grant_expires_at?}` | admin signed in in the browser |
| `PUT /api/agent-chat/agents/:slug/secret-access/switch` `{workspace, enabled}` | admin signed in in the browser |
| `GET /api/agent-chat/workspaces/:workspace/secret-matrix` (`?agent=<slug>` = one agent) | admin signed in in the browser |
| `PUT /api/agent-chat/workspaces/:workspace/secret-matrix` `{slug, name?, grant?, confirm_hosts?, all_secrets?, card_env?}` | admin signed in in the browser |

An agent key, a bearer token and a card session are refused (403) on all five; a member is refused. Every change
is logged: the switch's own audit table, `secret_access_log` (action `bot_access`) for the Secrets switch, and an
activity line (`autonomy_level_changed`, `bot_secrets_switch_changed`).

## Why a card has no connected account

`shared/connector-block-reason.ts` holds the plain words for the two causes that used to read as codes: the
card's agent has a fixed list of connected accounts and this one is not on it (`bot_scope`), or someone else
assigned the card and the owner has not allowed their account on work assigned by others (`delegated_card`). The
card note, the worker's note, the decision panel and the broker refusal all use it.

## What it can reach

`services/agent-reach.ts` reports secrets from the Secrets switch (never from Full access) and has an Autonomy
section with the level and each switch.

Tests: `shared/autonomy-ladder.test.ts`, `routes/agent-chat-autonomy.test.ts`,
`services/agent-chat/bot-full-access.test.ts`, `routes/agent-chat-secret-access.test.ts`,
`shared/connector-block-reason.test.ts`, client `AutonomySection.test.tsx`, `SecretAccessMatrix.test.tsx`; table changes: `routes/agent-chat-secret-matrix-edit.test.ts`.
