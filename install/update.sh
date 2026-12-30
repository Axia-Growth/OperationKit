#!/usr/bin/env bash
# install/update.sh — move an Operation Kit install to newer code, safely.
#
#   sudo bash install/update.sh [--config client.conf] [--ref main|<branch>|<tag>|<sha>]
#        [--remote origin] [--skip-backup] [--dry-run] [-- <extra install.sh options>]
#   sudo bash install/update.sh --check      # what is new? changes nothing
#
# --config defaults to client.conf in the code folder (/opt/operationkit-src/client.conf
# on a standard install), so the whole update is: sudo bash install/update.sh
# --check fetches and lists the newer changes waiting on --ref, and the command to
# install them. It backs nothing up, builds nothing and restarts nothing.
#
# In order:
#   0. checks there is room on the disk for the backup and the new images
#      (DEPLOY_MIN_FREE_GB, default 10); with too little it stops before changing
#      anything and says how much is free, how much is needed and what is using it
#   1. backs up the database (SQLite online backup, integrity-checked), the seat
#      logins (cc-accounts), secrets/stack.env and client.conf into
#      INSTALL_DIR/backups/pre-update-<UTC time>/   (install/backup.sh), then
#      removes all but the newest BACKUP_KEEP_PRE_UPDATE (default 2) finished ones
#   2. tags the running images operationkit-app:pre-update-<time>,
#      ok-jail:pre-update-<time> and ok-jail-browser:pre-update-<time> (the card
#      browser sandbox), so the old version can be started again
#   3. fetches --ref (default: main) and checks it out. When the code folder
#      belongs to a normal user (e.g. cloned as `ubuntu`) git runs as that user,
#      so the folder never ends up owned by root; safe.directory is set either way
#   4. re-runs ./install.sh --config client.conf (it lives at the REPO ROOT),
#      which rebuilds ok-jail-browser:local whenever the browser pins moved —
#      with --skip-cloudflare again if the install was made that way. This is
#      also what RECONCILES Cloudflare: pulling new code changes nothing in your
#      Cloudflare account on its own, so anything the newer version wants there
#      — the key-auth Access app, the narrow browser-integrity exception — is
#      brought into line here. Every step is idempotent and looks its object up
#      before touching it, so an install that is already correct is unchanged.
#   5. reports the PINNED Playwright/Chromium versions now running and how to
#      move them on their own when a browser advisory lands between releases,
#      and runs the card browser smoke test (open a page, read its title). An
#      install that had no card-browser container gets one from step 4 (plain
#      `docker compose up -d`); its saved logins live in the app's data folder
#      (card-browser/), which an update never touches
#   6. shows which nightly backup this server really runs (install/backup.sh
#      status): schedule, off-site target, how home is kept, the age of the
#      newest nightly folder, and any hand-made backup job still beside it
#   Holds the server's deploy lock for the whole run (install/lib.sh ok_deploy_lock),
#   so it never overlaps Dev's deploy or the delivery loop's host deploy watcher;
#   step 4 also (re)installs that watcher (ok-loop-deploy.*, obj 902638).
#   7. prints the exact rollback steps (also on failure). Those cover the code,
#      the images and the database. The Cloudflare side is rolled back with its
#      own commands, which are printed at the end of the run.
# Nothing in INSTALL_DIR is deleted except old pre-update / pre-restore folders in
# INSTALL_DIR/backups beyond the kept count (never the newest finished one, never
# the one this run took). Re-running is safe.
set -euo pipefail
# shellcheck source=install/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=install/card-browser-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/card-browser-lib.sh"

CONFIG=; REF=main; REMOTE=origin; SKIP_BACKUP=0; CHECK_ONLY=0
INSTALL_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --config) shift; CONFIG=${1:-} ;;
    --ref) shift; REF=${1:-} ;;
    --remote) shift; REMOTE=${1:-} ;;
    --skip-backup) SKIP_BACKUP=1 ;;
    --check) CHECK_ONLY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --) shift; INSTALL_ARGS=("$@"); break ;;
    -h|--help) sed -n '2,47p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done
# Any stop from here on ends with a plain "where it stopped, what to do next" box
# (install/lib.sh ok_fail_help, obj 904177).
trap 'rc=$?; [ "$rc" -eq 0 ] || ok_fail_help update "$rc"' EXIT
[[ "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || die "--ref looks wrong: '$REF' (use a branch, tag or commit, for example main or v1.4.0)"
# The standard install keeps client.conf in the code folder (INSTALL.md step 4).
if [ -z "$CONFIG" ] && [ -f "$OK_REPO_DIR/client.conf" ]; then
  CONFIG=$OK_REPO_DIR/client.conf
  [ "$CHECK_ONLY" -eq 1 ] || log "Using the config file $CONFIG"
fi

# git as the owner of the code folder (root-owned objects in a user's clone
# would break that user's next `git pull`); safe.directory covers the rest.
REPO_OWNER=$(stat -c %U "$OK_REPO_DIR")
g() {
  if [ "$REPO_OWNER" != root ] && [ "$(id -u)" -eq 0 ] && command -v sudo >/dev/null 2>&1; then
    sudo -u "$REPO_OWNER" -H git -c safe.directory='*' -C "$OK_REPO_DIR" "$@"
  else
    git -c safe.directory='*' -C "$OK_REPO_DIR" "$@"
  fi
}

# ── --check: what is new? (obj 904177) ────────────────────────────────────────
# Read-only apart from git's own fetch: no backup, no build, no restart, no lock.
if [ "$CHECK_ONLY" -eq 1 ]; then
  step "Is a newer version of Operation Kit available?"
  cur=$(g rev-parse HEAD 2>/dev/null) || die "the code folder $OK_REPO_DIR is not a git checkout, so there is nothing to compare. Re-clone it as INSTALL.md step 3 says."
  g fetch --quiet --tags "$REMOTE" "$REF" 2>/dev/null \
    || die "could not get '$REF' from $REMOTE ($(g remote get-url "$REMOTE" 2>/dev/null | sed -E 's#://[^/@]*@#://#' || echo 'no such remote')). Check the server can reach GitHub (curl -sI https://github.com), then try again."
  new=$(g rev-parse 'FETCH_HEAD^{commit}')
  n=$(g rev-list --count "$cur..$new")
  log "  running now:  $(cut -c1-12 <<<"$cur") ($(g log -1 --format=%cs "$cur"))"
  log "  newest $REF: $(cut -c1-12 <<<"$new") ($(g log -1 --format=%cs "$new"))"
  if [ "$n" -eq 0 ]; then
    log "  You are up to date. Nothing to do."
    exit 0
  fi
  log "  $n newer change(s) are waiting. The newest ones:"
  g log --no-merges --format='    %cs  %s' -n 15 "$cur..$new" | cut -c1-120
  [ "$n" -le 15 ] || log "    … and $((n - 15)) more (the full list: CHANGELOG.md in the repository)"
  log ""
  log "  To install them (backs up first, then rebuilds; about 10 minutes; do it when no cards are running):"
  log "    sudo bash $OK_LIB_DIR/update.sh$([ -n "$CONFIG" ] && [ "$CONFIG" != "$OK_REPO_DIR/client.conf" ] && echo " --config $CONFIG")$([ "$REF" = main ] || echo " --ref $REF")"
  exit 0
fi

[ -n "$CONFIG" ] || die "no config file: pass --config <file>, or keep it at $OK_REPO_DIR/client.conf (where INSTALL.md step 4 puts it)"
[ -f "$CONFIG" ] || die "config file not found: $CONFIG"
CONFIG=$(cd "$(dirname "$CONFIG")" && pwd)/$(basename "$CONFIG")
export DRY_RUN
conf_load "$CONFIG"; conf_validate; ok_paths
require_root
# One code change at a time on this server (obj 902638): a person's update, Dev's
# deploy and the delivery loop's host deploy watcher share this lock. Held for the
# whole run; the deploy runners that call this file already hold it.
[ "$DRY_RUN" -eq 1 ] || ok_deploy_lock 8

# ── 0. Room on the disk (obj 902829) ──────────────────────────────────────────
# Checked before anything is changed or read from git: an update that runs out of
# disk fails late (at verify) and its rollback then needs room too. Needed: the
# pre-update backup (about the size of the last one) plus DEPLOY_MIN_FREE_GB for the
# images built beside the old ones. Too little = stop here, exit code 28, with what
# is free and what is needed.
step "Disk space"
RESERVE_GB=$(conf DEPLOY_MIN_FREE_GB 10)
if [ "$DRY_RUN" -eq 1 ]; then
  log "  [dry-run] would check the free disk space (pre-update backup + ${RESERVE_GB} GB for new images)"
else
  need_backup=0
  [ "$SKIP_BACKUP" -eq 1 ] || need_backup=$(ok_backup_estimate_bytes "$OK_DIR/backups" pre-update "$OK_STATE" none)
  need_images=$((10#$RESERVE_GB * OK_GIB))
  docker_root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true); [ -d "${docker_root:-}" ] || docker_root=/var/lib/docker
  what="to update safely ($(ok_human_bytes "$need_backup") for the pre-update backup + ${RESERVE_GB} GB for the new images)"
  if [ -d "$docker_root" ] && [ "$(stat -c %d "$docker_root" 2>/dev/null)" != "$(stat -c %d "$OK_DIR" 2>/dev/null)" ]; then
    # Docker keeps its images on another disk: each disk needs its own share.
    ok_space_check "$OK_DIR" $((need_backup + OK_GIB)) "$what" "$OK_DIR"
    ok_space_check "$docker_root" "$need_images" "$what" "$OK_DIR"
  else
    ok_space_check "$OK_DIR" $((need_backup + need_images)) "$what" "$OK_DIR"
  fi
  log "  disk: $(ok_human_bytes "$(ok_free_bytes "$OK_DIR")") free, enough for this update"
fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
OLD_SHA=$(g rev-parse HEAD)
# Checked before the backup so a blocked update stops before it does any work.
[ -z "$(g status --porcelain --untracked-files=no)" ] \
  || die "the code folder $OK_REPO_DIR has local edits to tracked files, so the new code cannot be put in place. Nothing was changed. See which files: git -C $OK_REPO_DIR status. Keep a copy of anything you need, then undo the edits (git -C $OK_REPO_DIR checkout -- <file>) and run the update again."
BACKUP_DIR=$OK_DIR/backups/pre-update-$TS
GIT_AS=""; [ "$REPO_OWNER" = root ] || GIT_AS="sudo -u $REPO_OWNER "

rollback_help() {
  cat <<EOF

  To go back to the version that ran before this update ($(cut -c1-12 <<<"$OLD_SHA")):
    1. old code:      ${GIT_AS}git -c safe.directory='*' -C $OK_REPO_DIR checkout --detach $OLD_SHA
    2. old images:    sudo docker tag operationkit-app:pre-update-$TS operationkit-app:local
                      sudo docker tag ok-jail:pre-update-$TS ok-jail:local
                      sudo docker tag ok-jail-browser:pre-update-$TS ok-jail-browser:local   # if it existed
                      sudo docker tag ok-card-browser:pre-update-$TS ok-card-browser:local   # if it existed
    3. old database (only if the new version changed data you want undone —
       this replaces everything written since the update):
                      $([ -n "$BACKUP_DIR" ] && echo "sudo bash $OK_LIB_DIR/backup.sh restore $BACKUP_DIR --config $CONFIG --yes" || echo "(no pre-update backup: --skip-backup was used)")
    4. start it:      cd $OK_REPO_DIR && sudo docker compose --project-name operationkit \\
                        --env-file $OK_SETTINGS_ENV --env-file $OK_SECRETS_ENV -f install/docker-compose.yml up -d
EOF
}

step "Update $(site_label): $(cut -c1-12 <<<"$OLD_SHA") → $REF (from $REMOTE)"

# ── 1. Backup ─────────────────────────────────────────────────────────────────
if [ "$SKIP_BACKUP" -eq 1 ]; then
  BACKUP_DIR=
  warn "--skip-backup: no pre-update backup taken"
else
  b_args=(run --label pre-update --config "$CONFIG"); [ "$DRY_RUN" -eq 1 ] && b_args+=(--dry-run)
  bash "$OK_LIB_DIR/backup.sh" "${b_args[@]}"
  if [ "$DRY_RUN" -eq 0 ]; then
    # backup.sh names the folder with its own timestamp: pick the newest.
    BACKUP_DIR=$(find "$OK_DIR/backups" -mindepth 1 -maxdepth 1 -type d -name 'pre-update-*' | sort | tail -1)
  fi
fi

# ── 2. Images ─────────────────────────────────────────────────────────────────
step "Keep the current images for rollback"
for img in operationkit-app ok-jail ok-jail-browser ok-card-browser; do
  if docker image inspect "$img:local" >/dev/null 2>&1; then
    run docker tag "$img:local" "$img:pre-update-$TS"; log "  $img:local → $img:pre-update-$TS"
    # Keep the 3 newest rollback tags of each image.
    { docker image ls "$img" --format '{{.Tag}}' | grep '^pre-update-' || true; } | sort | head -n -3 \
      | while read -r old; do run docker rmi "$img:$old" >/dev/null 2>&1 || true; done
  else
    log "  $img:local not found — nothing to keep"
  fi
done

# ── 3. Code ───────────────────────────────────────────────────────────────────
step "Fetch $REF from $REMOTE"
if [ "$DRY_RUN" -eq 1 ]; then
  log "  [dry-run] git fetch $REMOTE $REF && git checkout --detach FETCH_HEAD"
  NEW_SHA=$OLD_SHA
else
  g fetch --quiet --tags "$REMOTE" "$REF" || die "could not get '$REF' from $REMOTE ($(g remote get-url "$REMOTE" 2>/dev/null | sed -E 's#://[^/@]*@#://#' || echo 'no such remote')). Nothing was changed except the backup. Check the server can reach GitHub (curl -sI https://github.com) and that '$REF' exists, then run the update again."
  NEW_SHA=$(g rev-parse 'FETCH_HEAD^{commit}')
  g checkout --quiet --detach "$NEW_SHA"
  log "  now at $(cut -c1-12 <<<"$NEW_SHA")$([ "$NEW_SHA" = "$OLD_SHA" ] && echo ' (no change — re-installing anyway)')"
fi

# ── 4. Install ────────────────────────────────────────────────────────────────
step "Re-run the installer (./install.sh at the repo root)"
i_args=(--config "$CONFIG")
local_mode && i_args+=(--skip-cloudflare)
[ "$DRY_RUN" -eq 1 ] && i_args+=(--dry-run)
# 8>&-: the deploy lock stays with this script, never with a process install.sh leaves running.
if ! bash "$OK_REPO_DIR/install.sh" "${i_args[@]}" "${INSTALL_ARGS[@]+"${INSTALL_ARGS[@]}"}" 8>&-; then
  warn "the installer failed on the new code — the site may be down"
  if [ "$DRY_RUN" -eq 0 ]; then
    app_internal POST /api/internal/install/record-host-update \
      "$(jq -n --arg from "$OLD_SHA" --arg to "$NEW_SHA" --arg detail "the installer failed on the new code" \
          '{from_sha:$from,to_sha:$to,status:"failed",detail:$detail}')" \
      >/dev/null 2>&1 || true
  fi
  rollback_help
  exit 1
fi

# ── Deploy record (obj 905264, loop L-57, decision #2442) ────────────────────
# This script can be run directly on the host instead of through
# services/dev-ops/deploy.ts or the merged-PR webhook's auto-deploy — the owner
# runs approved updates this way with a transient systemd-run unit. Neither of
# those paths sees a host-run update, so without this call the server moves to
# NEW_SHA with no dev_ops_deploys row anywhere (the PR 1305 incident, 2026-12-29
# 19:20 UTC). This is record-only — see
# app/server/src/services/host-update-record.ts: a single terminal-status
# INSERT, never 'started', so it cannot start a deploy, a watcher or an
# auto-deploy. Best-effort: a record that fails to write must not fail an
# update that otherwise succeeded.
step "Deploy record"
if [ "$DRY_RUN" -eq 1 ]; then
  log "  [dry-run] would record this update in the deploy list ($(cut -c1-12 <<<"$OLD_SHA") → $(cut -c1-12 <<<"$NEW_SHA"))"
else
  record_status=deployed; [ "$NEW_SHA" = "$OLD_SHA" ] && record_status=unchanged
  if app_internal POST /api/internal/install/record-host-update \
       "$(jq -n --arg from "$OLD_SHA" --arg to "$NEW_SHA" --arg status "$record_status" \
           '{from_sha:$from,to_sha:$to,status:$status}')" \
       >/dev/null 2>&1; then
    log "  recorded in the deploy list (dev_deploy_status): $record_status"
  else
    warn "  could not record this update in the deploy list — the update itself succeeded"
  fi
fi

# ── 5. Card browser ───────────────────────────────────────────────────────────
# The browser is PINNED (obj 900024): app/browser/Dockerfile (the card-browser container, obj 901742) installs exact versions and
# the app launches exactly those. So an update moves it only because the new code
# says so — which is the point, but it also means an operator has to be able to
# SEE which browser they are now running, and be told how to move it on its own
# when a Chromium advisory lands between releases.
step "Card browser (Playwright / Chromium)"
if [ "$DRY_RUN" -eq 1 ]; then
  log "  [dry-run] would report the pinned browser versions"
else
  if bstat=$(app_internal GET /api/internal/install/browser-status 2>/dev/null); then
    log "  now running Playwright $(jq -r '.pins.playwright' <<<"$bstat") / Chromium $(jq -r '.pins.chromium' <<<"$bstat") (@playwright/mcp $(jq -r '.pins.playwright_mcp' <<<"$bstat"))"
    log "  sandbox: $(jq -r 'if .sandbox then "on" else "OFF" end' <<<"$bstat"); egress guard: $(jq -r 'if .mode == "container" then "in the card-browser container" elif .egress_guard.running then "running" else "NOT RUNNING" end' <<<"$bstat")"
    while IFS= read -r w; do [ -z "$w" ] || warn "  card browser: $w"; done < <(jq -r '.warnings[]?' <<<"$bstat")
  else
    log "  (could not read the browser status from the app — run install/verify.sh)"
  fi
  if smoke=$(app_internal POST /api/internal/install/browser-smoke 2>/dev/null); then
    if line=$(ok_cb_smoke_report "$smoke"); then log "  $line"; else warn "  $line"; fi
    if line=$(ok_cb_saved_logins_report "$smoke"); then log "  $line"; else warn "  $line"; fi
  else
    warn "  could not run the card browser smoke test — run install/verify.sh"
  fi
  log "  To check whether a newer browser has shipped:"
  log "    npm view playwright version && npm view @playwright/mcp version"
  log "  To move to it: bump PLAYWRIGHT_VERSION / PLAYWRIGHT_MCP_VERSION in"
  log "    app/browser/Dockerfile, app/jail/Dockerfile and app/server/src/lib/browser-pins.ts (CI fails if they disagree),"
  log "    then re-run this script. Details: docs/wiki/Card-Browser-Lockdown.md"
fi

step "Updated: $(cut -c1-12 <<<"$OLD_SHA") → $(cut -c1-12 <<<"$NEW_SHA")"
log "  pre-update backup: ${BACKUP_DIR:-none (--skip-backup)}"
# The pre-update folder above is a rollback point, not the nightly backup. Show
# which nightly backup this server really runs (and anything hand-made beside it).
bash "$OK_LIB_DIR/backup.sh" status --config "$CONFIG" || warn "could not read the backup status: sudo bash $OK_LIB_DIR/backup.sh status --config $CONFIG"
if ! local_mode; then
  log "  Cloudflare was reconciled by the installer above. To re-run just that part:"
  log "    sudo bash $OK_LIB_DIR/cloudflare.sh api-bypass --config $CONFIG   # Access steps aside on the bot API routes"
  log "    sudo bash $OK_LIB_DIR/cloudflare.sh api-bic    --config $CONFIG   # no Browser Integrity Check on $(conf DOMAIN)/api/"
  log "    sudo bash $OK_LIB_DIR/cloudflare.sh status     --config $CONFIG   # what is in place now"
  log "  and to undo only the browser-integrity exception:"
  log "    sudo bash $OK_LIB_DIR/cloudflare.sh api-bic remove --config $CONFIG"
fi
rollback_help
