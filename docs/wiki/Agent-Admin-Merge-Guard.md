# Agent admin-merge guard

Card #901971. Agents must not merge a pull request past branch protection.

## What went wrong

A card session's `gh` commands run with the card owner's GitHub credential through the connector
broker ([Connector Credential Broker](./Connector-Credential-Broker)); since obj 901943 they run on the
host and the session never holds the credential. The owner is an admin on the repo.
The `main` ruleset (`harness-gate-main`) lists the **Repository admin** role as a bypass actor with
mode `always`. So `gh pr merge --admin` from a session merged PRs that were behind (#901140) or red
(#714688). GitHub printed "Bypassed rule violations" on PR 456.

## The guard in the shell (shipped)

The `gh` wrapper that every card session runs ahead of the real `gh`
(`app/server/src/services/connector-broker-shims.ts`, `GH_ADMIN_MERGE_GUARD`) refuses these before
anything is sent to the broker and before a local `gh` starts:

| Refused | Why |
|---|---|
| `gh pr merge … --admin` (also `--admin=<anything but false/0>`) | the bypass itself |
| `gh api …/pulls/<n>/merge` | a REST merge by an admin bypasses the ruleset with no flag |
| `gh api graphql … mergePullRequest …` | the GraphQL merge, same reason |
| `gh alias set|import` with either of the above | an alias could bring it back |

Still allowed: a plain `gh pr merge` (gh refuses on its own when the PR is behind or its checks are
red), `gh pr merge --auto`, and every other `gh` command. Server merges (grant merge, standing merge,
Dev bot tools, auto-merge) run in the server process, not through the shim, and never use `--admin`.

It holds with `CC_GH_BROKER=0` (an install bot login can be an admin too), and an unbrokered
session gets the shim on `PATH` as well (`ghGuardSessionEnv`, wired in `session-tmux.ts`). The shim
is written by the server and is root-owned inside a jail.

Tests: `app/server/src/services/connector-broker-shims.test.ts` → "admin-merge guard (obj 901971)"
runs the real wrapper against a fake `gh` and a fake broker and checks that a refused form never
reaches the broker or starts the real `gh`, and that allowed forms reach the broker unchanged.

## What the shell guard does not cover

It is a second layer, not a permission. The host broker relay (`services/github-broker-relay.ts`)
refuses `--admin` and `gh api graphql` on its own, but it still runs a REST
`gh api -X PUT repos/<repo>/pulls/<n>/merge` sent to it directly (e.g. with `curl`, skipping the
wrapper), and `git push` through the relay can still reach `main`. With the admin bypass in the
ruleset, GitHub accepts that. Only GitHub can close it fully:

1. **Remove the admin bypass from the `main` ruleset** (Settings → Rules → `harness-gate-main` →
   Bypass list → remove *Repository admin*). Then nobody bypasses, the owner included; an emergency
   merge means editing the ruleset first. Server merges are unaffected (they already require CI green
   and a `CLEAN` PR).
2. **Give agents a non-admin GitHub identity**: a machine account with the *Write* role (or a GitHub
   App installation token without Administration) used by the broker instead of the owner's PAT.
   A Write role cannot bypass a ruleset whose only bypass actor is the admin role. Changes PR
   authorship to that account.

A personal access token cannot be scoped below its user's repo role for rule bypass, so with the
owner's PAT the token-level fix has to be one of the two above. Neither is in this PR: both are
changes on GitHub, not in this code, and are the owner's call.
