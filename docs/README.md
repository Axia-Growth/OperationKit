# Documentation Index

Index of the top-level files and folders under `docs/`. The two main tables list what ships in the public repo; entries that exist only in the private upstream repository are listed separately at the [bottom](#not-in-the-public-repo).

**New here?** Start with [Teach Operation Kit your business](product/teach-your-business.md): the first thing to do after the install.

**Building on an install?** Start with [Build on Operation Kit: start here](BUILDERS.md): one page linking to the docs for agents, workflows, skills, tools, secrets, permissions and roles.

**Worked examples:** [connect the tools you already use](product/examples/README.md): approve email
replies before they go out (Instantly or similar), keep your CRM up to date from email and call notes,
and connect your own database.

## Directories

| Folder | Contents |
|---|---|
| [agents/](agents/) | Agent file format, [skill file format](agents/skill-file-format.md) (`SKILL.md` and the `skills:` list), starter templates, marketplace scoping, and roster docs |
| [api/](api/) | Operation Kit REST, MCP, and OpenAPI reference ([api/README.md](api/README.md)); [workflow file format](api/WORKFLOW-FORMAT.md) (`okflow/1`) |
| [apps/](apps/) | Apps platform: how to add an app in `apps/<slug>/` (folder layout, `app.json`, the App API) — [apps/README.md](apps/README.md) |
| [architecture/](architecture/) | System architecture, module map, contracts, and god-file split history ([architecture/README.md](architecture/README.md)) |
| [bench/](bench/) | Reproducible board-vs-single-agent benchmark docs and harnesses ([bench/README.md](bench/README.md)) |
| [bots/](bots/) | Built-in bot specs, acceptance matrices, and smoke runbooks |
| [connectors/](connectors/) | Connector setup and authoring guides ([connectors/README.md](connectors/README.md)); [Tool `run:` format](connectors/TOOL-RUN-FORMAT.md) for workflows |
| [design/](design/) | Architecture and feature design docs (event-log memory, bot messaging, secret scope, Calm UI) |
| [diagnostics/](diagnostics/) | Targeted performance and CI diagnostic notes |
| [evals/](evals/) | Evaluation sets and scoring docs (KB hybrid search, saved-answer checks, memory recall) |
| [knowledge-base/](knowledge-base/) | Knowledge base guide, hybrid search, and vault migration tool ([knowledge-base/README.md](knowledge-base/README.md)) |
| [migration/](migration/) | Host and infrastructure migration runbooks |
| [mobile/](mobile/) | Mobile PWA and native iOS wrapper setup and build guides |
| [navigation/](navigation/) | App navigation structure and layout history |
| [notifications/](notifications/) | Notification delivery rollout and verification runbooks |
| [ops/](ops/) | Operational runbooks (workspace merges and inventories) |
| [oss/](oss/) | Open-source release manifest and public-mirror notes |
| [plans/](plans/) | Plan docs for proposed features (plan only, nothing built) |
| [product/](product/) | User-facing Operation Kit product documentation ([product/README.md](product/README.md)) |
| [proposals/](proposals/) | Design proposals (native secrets store) |
| [runbooks/](runbooks/) | Day-to-day operational runbooks (auto-deploy, backups, board hygiene, GitHub webhooks) |
| [screenshots/](screenshots/) | Before/after UI screenshots cited from card work, grouped by objective id |
| [security/](security/) | Security threat-model and untrusted-content handling guides |
| [settings/](settings/) | Settings page organization and secrets cleanup specs |
| [testing/](testing/) | Digital-twin e2e testing docs and test-credential conventions |
| [wiki/](wiki/) | Public GitHub wiki source pages |

## Top-Level Guides & Reference Docs

| Document | Summary |
|---|---|
| [branding.md](branding.md) | White-label branding: logo, accent color, and product name customization |
| [CLOUDFLARE-API-ACCESS.md](CLOUDFLARE-API-ACCESS.md) | Cloudflare Access and API authentication troubleshooting |
| [CONNECT-CLAUDE-AND-CHATGPT.md](CONNECT-CLAUDE-AND-CHATGPT.md) | Adding Operation Kit as a custom connector in Claude or ChatGPT (sign-in, no key) |
| [CONNECT-YOUR-AGENT.md](CONNECT-YOUR-AGENT.md) | Connecting external AI agents and MCP clients to Operation Kit |
| [custom-domain.md](custom-domain.md) | Custom domain and DNS setup |
| [DEMO-RUNBOOK.md](DEMO-RUNBOOK.md) | 45-minute end-to-end Operation Kit demo runbook |
| [email.md](email.md) | Transactional outbound email configuration |
| [glossary.md](glossary.md) | Operation Kit terminology glossary |
| [MIGRATION.md](MIGRATION.md) | Migrating from hardcoded workspaces and agents to config-driven seeds |
| [MIGRATION-card-browser-lockdown.md](MIGRATION-card-browser-lockdown.md) | Migrating to the sandboxed, origin-restricted card browser |
| [oss-sync.md](oss-sync.md) | Plain-words guide: how a private merge reaches the public repo, the public-tree CodeQL check, the sync watcher |
| [PLANNING-AND-OBJECTIVE-TYPES.md](PLANNING-AND-OBJECTIVE-TYPES.md) | Planning step and objective type classification design |
| [RECOMMENDED-STACK.md](RECOMMENDED-STACK.md) | Recommended hosting stack (VPS, object storage, Cloudflare) |
| [security.md](security.md) | Detailed security controls and hardening reference |
| [SECURITY-OVERVIEW.md](SECURITY-OVERVIEW.md) | One-page Operation Kit security overview |
| [terminology-glossary.md](terminology-glossary.md) | Redirect pointer to [glossary.md](glossary.md) |
| [UNIFIED-TASK-ARCHITECTURE.md](UNIFIED-TASK-ARCHITECTURE.md) | Unified task and objective management architecture |

## Not in the public repo

These folders and files exist only in the private upstream repository. They are stripped when the public repo is built, so their links do not resolve there.

| Folder | Contents |
|---|---|
| [audits/](audits/) | Internal codebase, UI/UX, and quality audit archives |
| [evidence/](evidence/) | Verification evidence records for past objectives |
| [incidents/](incidents/) | Incident write-ups and root-cause analyses |
| [oss-audit/](oss-audit/) | Private OSS publish audits and CodeQL triage logs |
| [pr-health/](pr-health/) | PR triage and branch-health records |

| Document | Summary |
|---|---|
| [canary-harness-ENABLEMENT.md](canary-harness-ENABLEMENT.md) | Anti-signal canary harness enablement guide |
| [command-center-prd.md](command-center-prd.md) | Original product requirements document (written under the earlier product name) |
| [floor-pilot-ENABLEMENT.md](floor-pilot-ENABLEMENT.md) | Deterministic floor pilot enablement guide |
| [OSS-SYNC.md](OSS-SYNC.md) | Private-to-public gated one-way OSS sync architecture |
| [OSS-SYNC-ENABLE.md](OSS-SYNC-ENABLE.md) | Operator enablement and rollback runbook for OSS sync |
| [outcome-verification-ENABLEMENT.md](outcome-verification-ENABLEMENT.md) | Outcome verification enablement and rollback guide |
| [per-user-google-workspace.md](per-user-google-workspace.md) | Per-user Google Workspace OAuth connection setup |
| [PLANNING-AND-TYPES-IMPLEMENTATION-SUMMARY.md](PLANNING-AND-TYPES-IMPLEMENTATION-SUMMARY.md) | Implementation summary for planning and objective types |
| [pr-gate-rollout.md](pr-gate-rollout.md) | Repository PR-gate rollout plan and inventory |
| [showcase-small-things.md](showcase-small-things.md) | Design showcase notes for small UI details |
| [strategy-governance-ENABLEMENT.md](strategy-governance-ENABLEMENT.md) | Stage-0 human-confirm strategy governance enablement |
| [supabase-webhook-setup.md](supabase-webhook-setup.md) | Supabase webhook integration setup |
