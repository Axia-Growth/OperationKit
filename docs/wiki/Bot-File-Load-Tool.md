# Bot-file load tool (`bot_load_file`)

Operation Kit Dev can load a reviewed bot file that is saved in the knowledge base onto the Agents page, so an admin does not have to paste it by hand. Owner decision #531 on loop L-35, card #903014.

## What it does

`bot_load_file {path, workspace?, dry_run?}` (chat tool, `services/agent-chat/bot-file-load-tool.ts`):

1. Reads ONE file (`.md` with front matter, or `.yaml`) from the knowledge folder of a workspace.
2. Checks it with the same parser the admin "Paste agent file" control uses (`parseAgentFile`). There is no second validator.
3. `dry_run: true` (the default) changes nothing. It returns the check result and what would change against the live bot: name, version, description, instructions changed or not, tools added and removed, knowledge folders added and removed, schedules added and removed.
4. `dry_run: false` installs the file through the paste path's own install (`installAgentFromText`). A new slug creates the bot. An existing slug is replaced in place, like the paste's Replace button: chat history and every setting are kept. It returns the name, slug, version and `created` or `updated`.

## Same behaviour as the paste

| Case | Paste | This tool |
|---|---|---|
| Slug already exists | Refused (409) until the admin presses Replace, then replaced in place | Replaced in place (a dry run shows the difference first) |
| Tool name outside the built-in list (for example a connector name) | Accepted with the warning "only works if a connector with that name is installed" | Same, and the warning is in the result |
| Badly formed tool name, slug, version, knowledge folder | Refused with the field messages | Same messages |
| File holds something that looks like a secret value | Refused | Refused (the parser's own check) |

`flag_knowledge` is on the built-in list, so it is accepted with no warning.

## Limits

- Only the bot with chat slug `operation-kit-dev` is offered the tool or may call it, and only in a workspace where it holds Full access while acting for an install admin. Never in a bot-to-bot wake.
- The file must be inside the knowledge folder of that workspace.
- It never changes Secret access, the per-workspace secret grants, High Agency, approve-on-my-behalf grants, connector rules, Full access or a bot's workspace list. It has no code path to those tables.
- A newly created bot has no workspace, so it can use no workspace secret until an admin grants it a workspace. If the slug already has workspace access saved from earlier, the create is refused and an admin decides.
- It refuses a file whose slug is `operation-kit-dev` (no self-edit), a slug that belongs to a worker agent, a wildcard or a list of paths.
- One file per call.

## Audit

Every call writes one row to the Full access audit table (`agent_chat_bot_full_access_audit`, ability `bot_load_file`): `ability_used` for a dry run or a load (who it acted for, the path, the slug, created or updated, version before and after), `ability_refused` for every refusal with the reason. A real load also writes one activity line (`metadata.kind = 'bot_file_loaded'`).

## Tests

`services/agent-chat/bot-file-load-tool.test.ts`.
