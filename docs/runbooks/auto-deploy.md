# Auto-deploy on merge (obj-1955)

**Armed 2026-06-29.** When a PR merges to `your-org/operationkit`'s `main`,
the org-level GitHub webhook (`pull_request` → `/api/webhooks/github`) triggers a
health-gated `scripts/self-deploy.sh`, so every merge ships in a small, self-verifying
batch that **auto-rolls-back** to the last-good commit if the server fails to serve.

This replaces the manual "merge, then remember to deploy" step that caused recurring
deploy-lag (the live checkout drifting many commits behind `main`).

## Control
- **Flag:** `settings.auto_deploy_enabled` — `1` = armed, `0` = dark (dry-run logs only).
  Read fresh on every webhook call (`isAutoDeployEnabled`), so it arms/disarms instantly
  with **no restart**. Env override: `CC_AUTO_DEPLOY=1`.
- **Disarm:** set the flag to `0`.
- **Scope:** the command-center self-repo only, base `main` only. Debounced 180s so a
  burst of merges coalesces into one deploy (each deploy fast-forwards to latest `main`).

## Fails closed (audit N11 / N29, 29 Nov 2026)
An error never deploys. `triggerAutoDeploy` (`app/server/src/services/auto-deploy.ts`)
returns `triggered: false` and logs `[auto-deploy] NOT deployed — …` when:
- `scripts/self-deploy.sh` is missing or unreadable at `$CC_REPO_DIR` (`script-missing`).
  The script is stripped from the public/sync tree (`scripts/oss-strip-paths.txt`), so an
  install running that tree cannot auto-deploy until it has the script; it is no longer
  reported as "triggered" while the detached `bash` exits 127.
- the deploy lock cannot be read (other than "not there yet") or written (`lock-unreadable`,
  `lock-write-failed`): without the lock the debounce cannot hold.
- the spawn throws (`spawn-error`).
- any check that could forbid the deploy cannot be read: the production-issue card, the
  grant-merge record (`decideMergeAutoDeploy` → `lookup_error`) or the code-health PR lookup.
The chat deploy (`chat-deploy.ts`) checks the same script before starting and records
`spawn_failed` with the reason.

## Safety net
The triggered deploy is health-gated (`self-deploy.sh`, obj-1955): it polls the server
for up to 75s after restart and, if it does not serve, `git reset --hard` back to the
pre-deploy commit and bounces — so a bad merge reverts itself instead of taking prod down.

> The PR that introduced this file was itself the end-to-end verification that the
> merge → webhook → health-gated-deploy loop fires with the flag armed.

## Host move (2026-11-18, obj 901408)
The live host is now `https://ai.exampleai.com` (OVH) and serves the **public**
`Axia-Growth/OperationKit` code. Both GitHub hooks were moved there, but Cloudflare Access
still answers `/api/webhooks/github` with its sign-in page, so no merge reaches this code yet.
See [github-webhooks.md](./github-webhooks.md) for the hook ids, delivery evidence, the
Access bypass that is needed, and the public-repo webhook proposal.
