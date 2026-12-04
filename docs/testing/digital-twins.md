# Headless end-to-end tests against digital twins

**Card:** obj 902048 · **Status:** plan + proof of concept (GitHub twin, one headless card-lifecycle test). Nothing here changes production behaviour or defaults.

**Idea** (from [Peter Albert](https://x.com/peter_albert_/status/2127679990468669698)): drive the product
headlessly, through its own API instead of its UI, and run it against **digital twins**. A digital twin is
a stateful fake of an outside service. It mirrors the real API routes, starts from seeded state and
remembers writes: a PR opened through the twin is listed, read back and merged by later calls, and a
message sent through a mail twin later shows up in its search. In a test the app only changes where it
sends requests (a base URL, or which `gh` binary it runs).

What a twin is not: a `vi.fn()` that returns a canned answer to one call. Canned answers cannot catch
"we wrote X, then read Y", and that is where most of our integration bugs live (PR linkage, review
routing, merge gates, decision delivery).

---

## 1. What the proof of concept shipped

| Path | What it is |
|---|---|
| `app/server/src/__twins__/github/github-twin.ts` | The GitHub twin: one in-process HTTP server with REST routes, a control API under `/_twin/*`, seeding, and signed webhooks back to the app. |
| `app/server/src/__twins__/github/gh-cli.ts` | `gh` CLI adapter. It turns `gh api …`, `gh pr view …` and `gh pr list …` into calls to the twin and prints what `gh` would print. Supports a small jq subset. |
| `app/server/src/__twins__/harness.ts` | The harness. `twinExecFile` routes `gh` to the twin and refuses every other binary. `guardNetwork()` allows loopback only. `WorkerTwin` stands in for a worker session (the jail `docker ps` answer plus the transcript). `idle()` waits for GitHub writes the server fires without awaiting. |
| `app/server/src/__twins__/github/github-twin.test.ts` | The twin's own contract: seeded state, remembered writes, the head-sha merge pin, signed and ordered webhooks, status rollup, loud 404 on unimplemented routes, determinism, and the `gh` adapter. |
| `app/server/src/__twins__/card-lifecycle.twin.test.ts` | **The headless lifecycle test** (below). |

Both test files run in the existing `unit (server)` job of `gate` (they match `**/*.test.ts`), so no CI
file, required check or CodeQL setting changed. Run them locally with:

```bash
cd app/server && npx vitest run src/__twins__/
```

### The headless card-lifecycle test

Everything below goes through the product's own code. The only parts swapped out are the spawn layer
(tmux/jail), the `gh` binary and outbound network.

1. **queue.** `POST /api/objectives` (real route, cookie auth) files a `task` with `create_pr`.
2. **working.** `PATCH /api/objectives/:id/status {working}` (real route and every gate in it).
   `startSession` is the `WorkerTwin`, which returns a session id and marks it as running in its jail.
   One real `pollActiveSessions()` tick while it runs leaves the card alone.
3. **PR opened.** The worker "pushes" (`twin.push`) and opens the PR with the same REST call `gh pr create`
   makes. The twin queues a signed `pull_request opened` delivery. `drainWebhooks()` sends it to the real
   `POST /api/webhooks/github` (raw body, real HMAC check), which links the PR to the card. A forged
   signature gets a 401.
4. **review.** The worker writes its transcript (`tool_use` + `result`) and leaves the jail. One real
   poller tick finds the session ended, asks GitHub for the PR's files (`gh api …/pulls/N/files`, answered
   by the twin) and routes the card. It also posts the `harness/test-agent` commit status, which lands in
   the twin and comes back as a signed `status` webhook.

The four cases:

| Case | Asserted outcome |
|---|---|
| Fresh install (card id 1) | The webhook is accepted but **cannot link** the PR (see finding F1). The poller's session-end backfill (`gh pr list --head <branch>`) finds it on the twin, so the card reaches `review` with the PR linked. |
| Board in use (card id 902001), backend-only PR | Linked by the webhook while still `working`. Green lane → `review`, no AI reviewer. The combined status on the head sha is `success` with `harness/test-agent`. |
| UI PR (`.tsx`) | Yellow lane → `ai_review`, reviewer spawned. The twin's file list is what changes the routing. |
| Hermetic check | `twin.unhandled == []` (every GitHub call was answered), no outbound fetch, no `gh` call fell through. |

**Deterministic by construction.** PR numbers, shas, delivery ids and timestamps come from counters and a
fixed clock. Webhooks are sent only when the test drains them. The poller is ticked by hand. The test
starts by deleting every credential-shaped env var (`TOKEN`, `SECRET`, `KEY`, `GH_*`, `GITHUB_*`) and
points every install path (`USER_HOME`, preview spool, jail homes, transcripts) at a temp dir. The only
"secrets" are made-up literals such as `twin-test-webhook-not-a-secret`. Locally: 14/14 tests pass, three
runs in a row, about 1.5 s.

### Findings the PoC surfaced

Each finding is real behaviour on `main`. None is fixed in this PR (the card is plan + PoC only), and each
one is a follow-up card in §6.

- **F1. On a fresh install the GitHub webhook cannot link a card's PR.** `autoLinkPullRequest` matches
  `objectives.branch_name` (the spawn records a `branch_leases` row but never that column), then falls back to `parseObjectiveIdCandidates`, which only
  reads **4–8 digit** ids. So `cc/obj-1-…` through `cc/obj-999-…` never link from the webhook. Linking then
  waits for the session-end backfill, so a check failure on such a PR while the session runs has no owner.
  Every new self-hosted install starts at id 1.
- **F2. Hard-coded host paths in the poller.** `HYGIENE_DIGEST_DIR` (`lib/hygiene-config.ts`) is a fixed
  absolute path that ignores `USER_HOME` / `AI_WORKSPACE_DIR`, and the preview spool falls back to a fixed
  host path unless `PREVIEW_SPOOL_DIR` is set. A test that ticks the poller on the real host would write
  there. (The PoC mocks the first and sets the second.)
- **F3. Poller behaviour depends on `HARNESS_REPO` in the environment.** With it unset (CI) the harness
  status is skipped silently. With it set (a dev shell or card sandbox) the status is posted for PR #N **of
  the harness repo**, even when the card's PR lives in another repo. Any test that ticks the poller must pin
  it, which the twin test does.
- **F4. There is no way to point GitHub traffic somewhere else.** About 44 `execFile('gh', …)` call sites,
  three different exec seams (`files-touched.realGhExec`, `poller-ai-review.realGhExec`,
  `ci-green-gate-github.defaultExec`) and some direct `execFile`. `gh` itself has no base-URL switch for
  github.com. The PoC swaps the binary at the `child_process` boundary, which works in Vitest but not for a
  booted server.

---

## 2. Inventory: every outside service the server calls

Paths are relative to `app/server/src/`. "Override" means a base URL can be changed today without a code
change.

| Service | Routes the app actually uses | How it is called | Base URL / override | Main files |
|---|---|---|---|---|
| **GitHub REST via `gh`** | `pulls/{n}`, `pulls/{n}/files` (paginated), `pulls/{n}/update-branch`, `commits/{sha}`, `commits/{sha}/pulls`, `commits/{sha}/check-runs`, `commits/{sha}/statuses`, `statuses/{sha}` (POST), `compare/{a}...{b}`, `rules/branches/{b}`, `branches/{b}/protection`, `actions/runs?head_sha=`, `actions/runs/{id}/jobs`, `actions/runs/{id}/rerun[-failed-jobs]`, `check-runs/{id}/annotations`, `code-scanning/alerts?pr=` | `execFile('gh', …)`, about 44 sites | **None** (no `GH_HOST` or `GITHUB_API_URL`) | `poller-ai-review.ts`, `pr-linkage.ts`, `files-touched.ts`, `ci-green-gate-github.ts`, `grant-merge*.ts`, `auto-merge.ts`, `dev-ops/*`, `external-remediation-act.ts`, `pr-health-sweep.ts`, `review-head.ts`, `code-health.ts`, `ci-feedback-bridge.ts` |
| GitHub `gh` porcelain | `pr view/list/merge --squash --match-head-commit/checks`, `run view --log-failed`, `run rerun` | `execFile` | none | same |
| GitHub GraphQL | review threads query + resolve mutation | `gh api graphql` | none | `dev-ops/repo-merge.ts` |
| GitHub REST via fetch | `GET /user`, `/user/emails`, `/orgs/{org}`, `/orgs/{org}/repos` | `fetch` (`__setFetchForTests`) | none | `user-github-tokens.ts`, `workspace-integrations.ts` |
| GitHub inbound webhook | `pull_request`, `check_run`, `check_suite`, `workflow_run`, `status`, `ping` | `POST /api/webhooks/github`, HMAC `GITHUB_WEBHOOK_SECRET` | n/a | `routes/github-webhook.ts` |
| git | `git fetch origin main`, `git fetch`, `git clone` (server side). Pushes and `gh pr create` happen **inside worker sessions** | CLI | remote URL | `drift-guard.ts`, `repo-git-auth.ts`, `project-provision.ts`, `connector-broker-shims.ts` |
| **Worker sessions: Claude** | `claude` CLI in tmux or jail; transcript `.jsonl` read back by the poller | tmux / `docker run` | n/a (binary) | `session-manager.ts`, `session-start.ts`, `session-jail.ts`, `poller-loop.ts` |
| Codex / Grok / Antigravity workers | `codex`, `grok`, `agy` CLIs; logins `codex login`, `grok login --device-auth`, agy OAuth paste-code | CLI | n/a | `account-router.ts`, `grok-device-auth.ts`, `antigravity-engine.ts`, `routes/admin-seats.ts` |
| Claude seat login | `claude.com/cai/oauth/authorize`, `POST platform.claude.com/v1/oauth/token` | fetch (`fetchImpl`) | **`CC_CLAUDE_OAUTH_TOKEN_URL`** (scratch + loopback only) | `claude-oauth-login.ts` |
| Anthropic API | `POST /v1/messages` (about 10 one-off callers), `GET /v1/models` | fetch | none | `agent-chat/providers.ts`, `changelog.ts`, `gmail-triage.ts`, `session-intel-summary.ts`, `routes/objectives-search.ts`, `model-refresh.ts` … |
| Chat LLM gateway | `claude -p` per model call | CLI | n/a | `llm-gateway/claude-cli-backend.ts` |
| OpenAI / xAI APIs | `/v1/chat/completions`, `/models` | fetch | none (fixed bases); OpenAI-compatible via **`AGENT_CHAT_OPENAI_COMPAT_BASE_URL`** | `agent-chat/providers.ts`, `model-refresh.ts` |
| Embeddings | OpenAI / Voyage `/v1/embeddings` | fetch (`fetchFn`) | **`kb_embed_base_url` setting** | `kb-semantic/providers.ts` |
| Gmail | `users/me/messages`, `messages/{id}`, `drafts` (create/update/send/delete), `messages/send`, `labels`, `messages/{id}/modify` | fetch | none | `agent-chat/google-connectors.ts`, `gmail-triage.ts` |
| Google Calendar | `calendars/primary/events` GET + POST `sendUpdates=none` | fetch | none | `agent-chat/google-connectors.ts` |
| Google OAuth | token exchange/refresh/revoke, userinfo | fetch (`__setFetchForTests`) | redirect base only (`APP_BASE_URL`) | `user-google-connections.ts` |
| Google Drive / Docs / Sheets | OAuth **scopes only**; the server makes no Drive calls | — | — | `user-google-connections.ts` |
| Slack | OAuth exchange only (`oauth.v2.access`) through the generic connector flow | fetch | per connector definition | `connectors/defs/slack.ts`, `generic-connector-oauth.ts` |
| Other OAuth connectors | Discord, HubSpot, Intercom, Microsoft 365 token URLs | fetch | per definition | `connectors/defs/*` |
| Remote MCP servers | DCR `/.well-known/oauth-authorization-server`, registration; MCP JSON-RPC | fetch (`fetchImpl`) | per connection URL | `connectors/dcr-client.ts`, `mcp-servers/mcp-client.ts` |
| Cloudflare API | `/accounts`, `/accounts/{a}/access/apps`, `…/policies` | fetch (`fetchImpl`) | none in the server; **`CF_API_BASE`** in `install/cloudflare.sh` | `lib/cf-access-policy.ts`, `lib/cf-access.ts`, `dev-ops/host-runner.sh` |
| Backblaze B2 / backups | `b2api/v2/b2_authorize_account`, then S3 through restic | curl / restic (install scripts, not the server) | **`OK_B2_API_BASE`** | `install/b2-setup.sh`, `install/backup.sh` |
| Outbound Command Center webhooks | POST to a user URL with `X-CC-Signature` | `pinnedHttpsPost` (`setAgentWebhookFetch`) | per subscription | `agent-webhooks.ts` |
| Email | Resend `/emails`, Postmark `/email`, SMTP | fetch / raw `net`+`tls` | SMTP host from `email_config`; HTTP fixed (`setMailerFetchForTests`; `mailer/smtp-sink.testkit.ts` exists) | `mailer/*`, `notifier.ts` |
| Telegram | `bot{t}/sendMessage` | fetch | none | `notifier.ts` |
| Web search | Tavily, Brave, Firecrawl, Exa, Serper | fetch (`deps.fetch`) | none | `agent-chat/web-tools.ts` |
| PostHog, Granola, Supabase Storage, Ollama | various | fetch | PostHog hosts, **`SUPABASE_URL`**, **`OLLAMA_URL`** overridable; Granola fixed | `posthog-*.ts`, `granola-client.ts`, `supabase-storage.ts` |
| Docker | `docker run/ps/exec` for jails, card browser, preview spool | CLI + socket | n/a | `session-jail.ts`, `session-tmux.ts`, `card-browser-spawn.ts`, `preview-spool.ts` |
| Inbound: UptimeRobot, production intake | `POST /api/webhooks/uptimerobot`, `POST /api/production-intake/signal` (Sentry / UptimeRobot / Alertmanager / generic) | inbound | n/a | `routes/webhooks.ts`, `routes/production-intake.ts` |
| **Ayrshare** | **Not called by this repo.** The key exists in the secrets store for client projects; no server code path. | — | — | — |

---

## 3. What the existing suites cover, and what they skip

| Suite | Runs | Real or faked | Skips because a real service is needed |
|---|---|---|---|
| `gate` → `unit (server/client)` (Vitest) | every PR, **required** | Per-test `vi.mock`, `__setFetchForTests` and fake `gh` exec functions, each a canned answer for one call (`grant-merge.test.ts` has the richest `FakePr`) | Cross-call state: PR opened → webhook → poller → review is never exercised in one run (until now) |
| `tests/e2e/app-audit` (Playwright, scratch server) | local; only `decision-answers.spec.ts` in CI (`e2e-decision-answers.yml`, not required) | `AGENT_CHAT_PROVIDER=demo`; `blockStatusChanges` stops Start/Approve in the browser | Any worker or reviewer session; the poller, schedulers and webhooks are off in scratch mode; no GitHub |
| `tests/e2e/seat-management` | local only | `stub-claude-token.mjs` via `CC_CLAUDE_OAUTH_TOKEN_URL`; `fake-bin/claude`, `fake-bin/runuser` | Real Claude OAuth and CLI auth |
| `install-smoke.yml` | PRs touching install/Docker files | `install/test/{cloudflare,claude-oauth,b2}-mock.mjs` via `CF_API_BASE`, `CLAUDE_OAUTH_TOKEN_URL`, `OK_B2_API_BASE`; fake Docker daemon | `--skip-cloudflare`, `verify.sh --skip-card`: **the test card never runs** (no Claude credential) |
| `session-jail-proof.yml`, `jail-browser-proof.yml` | PRs (jail paths) | Nothing faked: real Docker | No app server, no AI; isolation rows only |
| `tests/smoke/` | never executed | Committed screenshots and walkthroughs | — |

**The gap in one line:** nothing tests a card's whole life (start → worker → PR → CI → review → merge →
deploy) in one run, because each step needs GitHub or a model. The install scripts already use the twin
pattern (a mock server plus a base-URL env var), and the server mostly does not.

---

## 4. Design

### 4.1 Shape

```
  test (Vitest, or a script for a booted scratch server)
    │  drives the product ONLY through its own API: cards, status, approvals,
    │  decisions, chat, webhooks — plus `tick()` for the poller
    ▼
  Operation Kit server under test ──(gh / fetch / CLI)──▶ twin server (one per test file)
    ▲                                                       │ /repos/… /gmail/v1/… /v1/messages …
    └──────────── signed webhooks, on drainWebhooks() ◀─────┘ /_twin/{reset,seed,state,push,requests}
```

- **One twin server per test file**, on `127.0.0.1:0`. It holds every twin (GitHub first; Gmail,
  Anthropic and others later) behind path prefixes, so a test starts one process and gets one `baseUrl`.
  The PoC's `GithubTwin` already listens on its own port. The follow-up card mounts it under `/github/`
  in a shared `TwinServer`.
- **Control API** (`/_twin/*`, never GitHub-shaped): `reset`, `seed`, `state`, `requests` (the request
  log plus `unhandled`), and per-twin verbs that real users do outside the API (`push` = a `git push`;
  later `inbox/receive` = a mail arriving). A test reads state back from the twin, not from the mocks.
- **Seeding** is plain JSON (`GithubTwinSeed`): repos, branches, webhooks, the acting login. Later
  versions add fixtures per scenario (`fixtures/twins/<scenario>.json`).
- **Strict by default.** An unimplemented route answers 404 and is recorded in `unhandled`. Every
  lifecycle test ends with `expect(twin.unhandled).toEqual([])`, so a new GitHub call the app starts
  making fails the test that reaches it instead of silently getting "no data".
- **Deterministic.** Counters, a fixed clock, and webhook delivery only on `drainWebhooks()`. No timers
  inside twins. Async writes the server fires without awaiting are waited for with `harness.idle()`.

### 4.2 Swapping base URLs without touching production defaults

Three kinds of call site, three swaps. A default changes in none of them: every override is
read only when its env var is set, and is refused outside a test/scratch instance where that matters.

1. **`fetch` callers with a fixed host** (Anthropic, Gmail, Calendar, Google OAuth, Resend/Postmark,
   Telegram, Cloudflare, GitHub `/user`): add a base-URL env var per service, read through **one**
   resolver, `lib/service-base-url.ts`:
   `serviceBaseUrl('anthropic')` returns `CC_TWIN_BASE_URL + '/anthropic'` when `CC_TWIN_BASE_URL` is set
   **and** the instance is a scratch/test instance (`isScratchInstance()` or `VITEST`) **and** the URL
   is loopback (same rule as `CC_CLAUDE_OAUTH_TOKEN_URL` today). Otherwise it returns the real host.
   With the env var unset (production) the function returns exactly today's constant. A unit test pins
   that byte-for-byte.
2. **`gh`** (about 44 sites): `gh` has no base-URL switch for github.com, so swap the **binary**.
   - In Vitest: `vi.mock('child_process')` with `twinExecFile` (the PoC).
   - In a booted scratch server: a `fake-bin/gh` shim first on `PATH` (the seat-management suite
     already does this for `claude`). It forwards argv to `POST /_twin/github/gh` and prints the answer.
     Both use the same adapter (`gh-cli.ts`). The server's own `ghExecEnv()` keeps `PATH`, so nothing in
     production changes.
3. **Worker CLIs** (`claude`, `codex`, `grok`, `agy`): a **worker twin**. In Vitest it is the PoC's
   `WorkerTwin` (spawn mocked; jail `docker ps` and transcript written to the paths the real poller reads).
   For a booted server it becomes `fake-bin/claude`, a script that reads a scenario
   (`CC_TWIN_WORKER_SCRIPT`), performs it against the twins (push, open PR, call `/api/internal/…` with its
   real `CC_SESSION_TOKEN`), writes a well-formed stream-json transcript and exits. That exercises
   spawn, env, prompt and token minting for real.

### 4.3 The headless control surface

The product's own API is the control surface. A test only reaches for something else when no API exists.

| Action | How |
|---|---|
| File / start / move cards | `POST /api/objectives`, `PATCH /:id/status` (cookie admin), or an agent key for bot paths |
| Worker progress, PR, memory | `/api/internal/…` with the session token the worker twin received |
| Approvals, decisions, grants | `POST /api/decisions/:id/decide`, grant routes (cookie admin) |
| Bot chat turns | `POST /api/agent-chat/…` with `AGENT_CHAT_PROVIDER` pointed at the Anthropic twin |
| GitHub events | the twin's own writes (PR merged, check run completed) → `drainWebhooks()` |
| **Advance time / loops** | Vitest: call `pollActiveSessions()` / sweeps directly. Booted server: a new `POST /api/internal/_twin/tick` that exists **only** when `CC_SCRATCH_SERVER=1` **and** `CC_TWIN_BASE_URL` is set (the poller is off in scratch mode, so the harness ticks it by hand) |

### 4.4 Guard rails

- No real credential in a test or fixture. Secrets are made-up literals named `*-not-a-secret`, and the
  harness deletes credential-shaped env vars before importing the server.
- `guardNetwork()` refuses any non-loopback fetch, and `twinExecFile` refuses every binary except `gh`.
  A test asserts both lists stay empty, or names exactly what it expects in them.
- Twins live under `__twins__/` and are imported only by tests (and later the scratch harness). A
  follow-up adds a guard test that fails if any production module imports from `__twins__/`.
- Never port 3002, never the live DB, never `pkill` (the CLAUDE.md scratch-server rules).

---

## 5. Which twins catch the most breakage

The ranking weighs how often the path changes (from recent cards/PRs), how bad a silent break is, and how
little today's tests see of it.

| # | Twin | Why it ranks here | Breakage it would catch |
|---|---|---|---|
| 1 | **GitHub (REST + `gh` + webhooks + checks)** | Every PR card, review, merge, auto-merge, grant merge, Dev merge queue, CI feedback and deploy-waiting runs through it. About 44 call sites, all faked per test today. | PR linkage (F1), lane routing, `--match-head-commit` / `review_stale`, update-branch merge queue, CI gate red/pending/absent, merged-PR close, harness status (F3) |
| 2 | **Worker sessions (Claude CLI + jail/tmux + transcript)** | The core loop. Spawn, no-op respawn, limit rotation, stall watchdog, abnormal-end retry and reviewer verdict parsing all key off transcripts. | No-op spawn loops, verdict parsing, resume cap, seat rotation, session-token scope |
| 3 | **Anthropic Messages API (+ `claude -p` gateway)** | Chat bots, card wakes, decision answerer, autobrief, KB answer check. All AI-gated features are untested end to end. | Tool-loop regressions, long-turn budgets, seat-empty rotation, bot-to-bot wakes |
| 4 | **Gmail + Calendar + Google OAuth** | Drafts-only promises (`drafts_only`, no send tool) are safety properties; refresh-failure UX. | A send path appearing, token-refresh handling, per-person connection scoping |
| 5 | **Cloudflare API** (server-side Dev tools) | Owner-protected Access addresses, DNS walls; an install mock already exists to reuse. | Removing a protected address, DNS edit outside zone |
| 6 | Email (Resend / Postmark / SMTP sink) | `smtp-sink.testkit.ts` already exists; needs a stateful HTTP twin. | Test-email flow, notifier |
| 7 | Outbound Command Center webhooks (receiver twin) | Signature, retry and ordering for agent integrations | `X-CC-Signature`, retries, needs_agent routing |
| 8 | Codex / Grok / Antigravity CLIs | Same worker twin with a different engine; the "no failover for Neon" rules | Engine failover rules, seat sign-in states |
| 9 | Slack / other OAuth connectors, MCP servers | Generic OAuth flow; DCR | Connector access rules |
| 10 | B2 / backups, Telegram, web search, PostHog, Granola | Low churn, already mocked at install level, or best-effort | — |

---

## 6. Rollout: follow-up cards

Each step is one card, one PR, gated by `gate`. **These cards were not filed** (the card asked for the plan
only). Order matters: 1–3 make the GitHub twin solid, 4–5 make the worker twin real, the rest add twins.

1. **GitHub twin v1: cover the whole PR surface.** Add the remaining `gh` routes from §2 (`rules/branches`,
   `branches/{b}/protection`, `compare`, `update-branch`, `actions/runs[/jobs|/rerun]`,
   `check-runs/{id}/annotations`, `code-scanning/alerts`, `gh pr merge --squash --match-head-commit`,
   `gh pr checks`, `gh run view --log-failed`, GraphQL review threads). Move `grant-merge.test.ts`'s
   `FakePr` cases onto the twin. *Done when:* the merge paths (grant, standing, auto-merge, Dev merge
   queue) each have one twin-backed test, and `unhandled` is empty in all of them.
2. **Fix F1 (fresh-install PR linking).** Persist `objectives.branch_name` at spawn (or have
   `autoLinkPullRequest` consult the live `branch_leases` row) so the webhook's exact-branch match works for
   any id, and/or accept 1–3 digit ids in the `obj-<id>` token.
   *Done when:* the twin test's fresh-install case asserts the PR is linked by the **webhook**.
3. **Fix F2 and F3.** Make `HYGIENE_DIGEST_DIR` derive from `AI_WORKSPACE_DIR` and the preview spool default
   derive from install paths; scope the harness status to the card's own repo. *Done when:* the twin
   test drops its `hygiene-config` mock, and a cross-repo case asserts no status is posted on the wrong
   repo.
4. **Lifecycle to merge and deploy.** Extend the headless test: reviewer twin writes a PASS verdict →
   card to `review` → CI checks go green on the twin → grant merge → merged-PR webhook → card `done` →
   "Merged, waiting for deploy" lists it. *Done when:* one test covers queue → done with only twins.
5. **Worker twin for a booted server.** `fake-bin/claude` scripted worker + `fake-bin/gh` shim +
   `POST /api/internal/_twin/tick` (scratch + `CC_TWIN_BASE_URL` only) + `scripts/twin-e2e.sh` that boots
   a scratch server with them. *Done when:* the lifecycle runs against a booted server from a shell script,
   and a unit test proves the tick route is absent without both env vars.
6. **`lib/service-base-url.ts` resolver.** One function, loopback + scratch/test only, byte-identical
   defaults (pinned by a test), adopted first by the Anthropic callers and the Google connectors.
7. **Anthropic twin.** Messages API with scripted tool-use turns, recording requests. Then headless tests
   for a chat turn with tools, a card wake and the decision answerer.
8. **Gmail + Calendar + Google OAuth twin.** A mailbox that remembers drafts (and proves nothing is ever
   sent), an events list, a token endpoint that can fail a refresh. Headless test for the chat `email`
   tool.
9. **Cloudflare twin in the server** (reuse `install/test/cloudflare-mock.mjs` state) for the Dev operator
   tools' protected-address and DNS walls.
10. **Import guard and CI.** A test fails if production code imports `__twins__/`. Optionally, once the
    suite is large, a separate non-required `twins` job (a CI change needs its own owner decision; until
    then everything rides in `unit (server)`).
11. **Promote `install-smoke` to run the verify test card** with the worker twin + GitHub twin instead of
    `--skip-card`.

---

## 7. Non-goals and rules for this work

- No real credentials anywhere in tests, fixtures or twin seeds.
- No production behaviour or default changes without a test proving the default is byte-identical.
- No change to CodeQL, branch protection or required checks from these cards.
- No executed Playwright/e2e browser suite: twins are API-level. Browser checks stay ad hoc (CLAUDE.md).
- Existing tests are never deleted. A canned-answer test is migrated to the twin only when the twin
  covers the same assertions.
