# Talk to your sessions (obj 901868)

From **Bots → Running work** in the sidebar you can send a message or a command into any of
your own sessions in the current workspace and read the reply in the same place. No extra
"are you sure" step: if it is your session, in this workspace, it goes.

## How to use it

1. Open **Bots** and pick one workspace in the top bar (or in the Running work picker).
2. Press the speech-bubble **Talk** button on a row (a card worker or one of your bot chats).
3. Read the last lines said, type your message, press Enter (Shift+Enter for a new line).
4. The reply appears in the panel within a few seconds.

The message is delivered exactly as if you had typed it on the card page or in the bot chat.

## Who may send

| Step | Rule | Refusal code |
|---|---|---|
| 1 | A person signed in to the app. A card's session token, an agent API key and a card browser are never a person. | `not_a_person` (or `cross_workspace` when a card token's own card is in another workspace) |
| 2 | One workspace the person belongs to (an admin: any that exists). `all` is not a workspace. | `bad_request`, `not_in_workspace`, `unknown_workspace` |
| 3 | The session's live row belongs to THAT workspace. Admins too. | `cross_workspace` |
| 4 | The person owns the session (created / assigned the card, their own bot chat) or is an install admin. | `not_owner` |
| 5 | The text names no hard stop. | `hard_stop` |
| 6 | The session kind can take a message (terminals / other machines cannot yet). | `no_command_channel` |

Every send and every refusal is a row in `session_command_audit` (who, how they signed in, the
caller's own workspace for a card token, the workspace asked for, where the session really lives,
the outcome and reason). The text itself is not stored there; a sent message already lives in the
card transcript or the chat.

## Hard stops

A command that asks the session to do one of these is refused and never delivered, for the owner
and for admins:

- move money, pay, or enter bank or payment details
- revoke, rotate, mint or replace a credential, or widen a scope or permission
- change Cloudflare DNS or Access
- deploy (as an instruction, e.g. "merge and deploy")
- merge or deploy on a production-issue card
- merge PR 645

These keep the approval paths they already have (a decision on the card, a delegation grant,
Deploy on your word in the bot chat, a person on GitHub). This list is its own classifier
(`lib/session-command-hard-stops.ts`); the Full Auto list is unchanged.

It is cautious on purpose. Known false refusals: "update the DNS docs", "add a Cloudflare section to
the README", "add a payment details form". Type those on the card page or in the chat instead.

## Code

- Client: `app/client/src/components/sessions/SessionCommandPanel.tsx`, opened from `RunningWorkSection.tsx`.
- Server: `app/server/src/routes/sessions.ts` (`GET /thread`, `POST /command`, re-dispatch to the existing routes),
  `app/server/src/services/session-command.ts` (the wall, audit), `app/server/src/lib/session-command-hard-stops.ts`.
- Contract: `app/shared/session-command.ts`.
- Tests: `app/server/src/routes/sessions-command.test.ts` (allow + every refusal, including a workspace-B user and a
  workspace-B card token), `app/server/src/lib/session-command-hard-stops.test.ts`,
  `app/client/src/components/sessions/RunningWorkSection.test.tsx`.
