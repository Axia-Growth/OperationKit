# Gemini 4 Neon on a Google AI subscription (Antigravity seats)

Cards can run on **Gemini 4 Neon** through Google's official Antigravity CLI (`agy`), signed in with a
**Google AI Ultra** (or Pro) subscription account. It works like the Claude, Codex and Grok seats: an admin
signs a Google account in once from **Settings → Models → Seats**, and cards set to a Neon model run on that
seat. Built in obj 901948.

**No API key is involved.** Neon cards never use `GEMINI_API_KEY`, a Google AI Studio key, Vertex / Cloud
billing or LiteLLM. Those paths are refused (see "What is refused" below).

> Status: this ships in a PR. It is not on the live server until that PR is merged and deployed, and the image
> is rebuilt (the `agy` CLI is installed by `app/Dockerfile` and `app/jail/Dockerfile`).

## Connect the Google AI Ultra subscription (admin)

1. Open **Settings → Models**, scroll to **Seats**, find the **Google AI** group and press **Add Google AI seat**.
2. The server starts `agy`'s own sign-in inside that seat's private home directory, picks **Google OAuth** (never
   the "Google Cloud project" option, which is pay-as-you-go billing), and shows a link to
   `accounts.google.com`.
3. Open the link, sign in with the **personal Google account that holds the AI Ultra plan**, and allow access.
4. Google then shows an **authorization code**. Paste it into the box under the link and press **Finish sign-in**.
5. The seat turns **Healthy**. The server runs `agy models` on that seat and the notice says which Gemini 4 Neon
   models the subscription offers.

The code is typed straight into the waiting `agy` sign-in. It is never stored, logged or written to the audit
log. Nothing is copied from another machine: each seat is its own fresh sign-in.

To sign a seat in again (expired login, different account), press **Sign in again** on the seat card. **Test**
re-checks the sign-in and re-reads the model list.

## Assign a card to Neon

- **Card model picker** (new card / edit card): pick a model under **Google Models (AI Ultra subscription)**,
  for example `Gemini 4 Neon (high) (gemini-4-neon-high)`.
- **Bot**: on the bot's settings page, **Default model** offers the same rows. A bot set to Neon files and works
  its **cards** on Neon. Its chat replies keep using the bot's AI provider (no chat provider runs Neon).

The Neon rows appear in these pickers **only while at least one Google AI seat is signed in**. With no
signed-in seat (or only disabled ones) they are hidden.

Effort: Antigravity puts the effort level in the model id (`gemini-4-neon-low` / `-medium` / `-high` /
`-xhigh`). The rows first come from a seed; after sign-in, `agy models` replaces them with what the subscription
actually lists (a seeded id it does not list is switched off; a listed non-Neon Gemini id is filed switched off
for an admin to turn on in Settings → Models).

## What happens when the seat has a problem

A Neon card **never moves to Claude** (or Codex / Grok), whatever the workspace failover setting says.

| Situation | What you see |
|---|---|
| No Google AI seat at all | The card fails to start with "No Google AI (Antigravity) seat is connected. Add one in Settings → Seats". |
| Seat added but signed out | "No Google AI (Antigravity) seat is signed in … this card runs only on Gemini 4 Neon and will not run on Claude." |
| Google quota / usage limit (`RESOURCE_EXHAUSTED`) | The seat cools down like any limited seat; the card queues until it frees up. |
| Google says the location is not supported | The seat is parked as **needs admin** with Google's message; the card shows the error. |
| `agy` signed out mid-run | The seat is parked as **needs reconnect**; press **Sign in again**. |
| `agy` set to API-key mode | The seat is not usable ("set to API-key mode … sign in again"). |

## What is refused

- **API keys.** The session wrapper unsets `GEMINI_API_KEY` (and `GOOGLE_API_KEY`), and a Neon session's env is
  stripped of `GEMINI_API_KEY`, `AGY_ADC_AUTH`, `GOOGLE_GENAI_USE_VERTEXAI` and `GOOGLE_GEMINI_BASE_URL` even when
  a workspace secret of that name exists. A seat whose `agy` settings select `"modelProvider": "gemini"` (API-key
  mode) does not count as signed in. Adding a Google seat with a pasted credential is a 400.
- **Board default / planner.** A Neon row cannot be made the board default or planner model: it runs on one
  subscription seat and has no failover, so every card that names no model would stall when the seat signs out.
- **Failover onto Neon.** Neon is never a failover target for a Claude / Codex / Grok card.

## Isolation and safety (unchanged rules)

- A Neon card runs in the same worktree, jail, secret scoping, spend ceilings and hard stops as any other card.
  Merge, deploy, credentials, Cloudflare, PR 645, production-issue cards and unreviewed work are gated exactly as
  before; nothing here enables auto-merge or auto-deploy.
- In jail mode the only extra bind is that seat's own `~/.gemini` (mounted at `/home/jailuser/.gemini`). Another
  seat's login, the host keyring and any other path are never mounted; the jail refuses any other target.
- **The jail binds a per-card COPY of that `~/.gemini`, not the live dir (obj 902436).** The live dir belongs to
  the app user (uid 1001) at 0700/0600 and the jail runs as uid 1000, so a bind of the live dir left `agy` unable
  to read its own token: it fell into an interactive Google sign-in and the card died ("authentication failed or
  timed out", card #902434). At session start, after the card's old jail is gone and before `docker run`,
  `stageSeatLoginForJail` (`jail-seat-login.ts`) copies the seat dir to `/tmp/cc-jail-seat-logins/<card>-<seat
  hash>/.gemini` and hands every entry to the jail uid through `applyJailOwnership` (dirs 0700, files 0600). The
  live seat dir is only read (no chown, no chmod, nothing written back). Per file the newer copy wins, so a fresh
  sign-in reaches the card and a token `agy` refreshed inside the jail is kept; jail-only files (conversations)
  stay, so `--conversation` resume works on a follow-up. Symlinks are never followed on either side. A seat with
  no login dir fails before `docker run`. A stage unused for 24 h with no live session is swept
  (`CC_JAIL_SEAT_LOGIN_MAX_AGE_MIN`). `sandbox_run` refuses `~/.gemini` like `~/.codex` and `~/.grok`. This
  relies on Google not rotating the refresh token on use (its standard behaviour); a rotation inside one card's
  copy would not reach the seat. Codex / Grok seat mounts are unchanged.
- Two sandboxed sessions never share one Google seat at the same time (the login's refresh token rotates); the
  second takes another seat or queues.
- `agy` is told to keep its token in a file inside the seat home (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`), self-update
  is off, slash commands are off (text in a brief can never expand into an `agy` command), and
  `--dangerously-skip-permissions` is used because the jail is the boundary, as for Claude.

## How it is built

| Piece | Where |
|---|---|
| Engine constants, sign-in screen parser, token detection, spawn command, result parsing | `app/server/src/services/antigravity-engine.ts` |
| `agy models` → registry | `app/server/src/services/antigravity-models.ts` |
| Picker gate (Neon hidden until a seat is connected) | `listEnabledModels` in `model-registry.ts`, check registered by `account-router.ts` via `engine-connected.ts` |
| No failover in or out | `resolveEngineFailover` / `normalizeOrder` in `seat-pool.ts` |
| Sign-in routes | `POST /api/admin/seats/:id/login/start` (returns `flow: 'code'` and the Google URL), `POST /api/admin/seats/:id/login/code {code}`, `POST /api/admin/seats/:id/login/status` — `routes/admin-seats.ts` (admin only) |
| Jail mount | `seatJailMount` (`seat-credentials.ts`, sets `copyForJailUser`), staged copy `stageSeatLoginForJail` + sweep (`jail-seat-login.ts`), target allow-list in `session-jail.ts` |
| Spawn | `buildClaudeCommand` → `buildAntigravityCommand`; wrapper line `antigravityRunLine` (a brief over 96 KB is handed over as a file, since one argv string is capped at 128 KiB) |
| Resume | `agy --conversation <id>`; the id comes from agy's final `{"event":"result"}` line (`extractClaudeSessionId`) |
| Card thread | `handleAntigravityEvent` in `stream-parser.ts` |
| UI | Settings → Models → Seats (`SettingsSeats.tsx`, `SeatDeviceLogin.tsx` code flow), picker group in `lib/model-options.ts` |
| Migration | `ensureAntigravityEngine` + `seedAntigravityModels` in `db/schema/models.ts` (widens the `engine` CHECK, keeps every column) |

**Verified against the real CLI (agy 1.5.20):** the flags (`-p`, `--output-format stream-json`, `--model`,
`--effort low|medium|high|xhigh|max`, `--conversation`, `--dangerously-skip-permissions`,
`--disable-slash-commands`, `--print-timeout`, `--add-dir`), the signed-out sign-in screen and URL, file token
storage when there is no D-Bus, and the shape of the final result line. **Not yet verified** (needs a signed-in
seat): the in-flight stream-json event names (the parser reads them by field and tolerates unknown ones), the
exact `agy models` output, and the token file name (the server looks for any `*oauth*token*` file in the seat's
`~/.gemini`).
