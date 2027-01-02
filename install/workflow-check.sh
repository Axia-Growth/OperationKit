#!/usr/bin/env bash
# install/workflow-check.sh — run one sample job through the real card workflow.
#
#   sudo bash install/workflow-check.sh --config client.conf [--case-timeout 1500]
#
# Run it after install/verify.sh passes and a Claude account is connected. It
# takes about 10-25 minutes and uses a little of the Claude account's usage.
# (Public issue #146.) In order:
#   1. preflight  the app answers and a Claude seat can run a sandboxed session
#   2. setup      a throw-away test workspace (ok-check-<run>) and ONE access
#                 key limited to it, owned by a throw-away admin (ok-verify-wf)
#   3. mcp        the key reaches the app's MCP server (POST /api/mcp)
#   then for each case, good and bad:
#   4. create     MCP create_objective files the card (a project card, so the
#                 AI reviewer always runs — see install/workflow-check-lib.sh)
#   5. import     the sample PDF (install/samples/cancellation-policy.pdf, "48
#                 hours' notice to cancel") is attached to the card
#   6. start      MCP start_objective starts it straight from planning: nobody
#                 clicks Approve
#   7. worker     the AI worker answers: 48 hours citing the PDF (good), or the
#                 test answer 24 hours (bad)
#   8. review     the AI reviewer passes the good answer, so the card waits for
#                 human sign-off; it fails the bad answer, so the card is sent
#                 back to the worker for correction
# Finally, pass or fail (also on Ctrl-C): the test cards are stopped and
# deleted, the test workspace, its access key and the throw-away admin are
# removed, and the check proves they are gone.
#
# Exit 0 = both cases behaved. Exit 1 = a step failed: the last lines name the
# step and what to check. Safe to run again: every run uses its own workspace,
# key and card titles, only one run at a time is allowed, and a run that was
# killed before it could clean up is swept away by the next one.
set -euo pipefail
# shellcheck source=install/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=install/workflow-check-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/workflow-check-lib.sh"

CONFIG=
CASE_TIMEOUT=1500
while [ $# -gt 0 ]; do
  case "$1" in
    --config) shift; CONFIG=${1:-} ;;
    --case-timeout) shift; CASE_TIMEOUT=${1:-1500} ;;
    -h|--help) sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done
[ -n "$CONFIG" ] || die "--config <file> is required"
[[ "$CASE_TIMEOUT" =~ ^[0-9]+$ ]] || die "--case-timeout must be a number of seconds"
conf_load "$CONFIG"; conf_validate; ok_paths
require_root

LOCAL=http://127.0.0.1:3002
PDF=$OK_LIB_DIR/samples/$OKWF_PDF_NAME
CHECK_USER=ok-verify-wf
[ -s "$PDF" ] || die "sample PDF missing: $PDF"

# One run at a time: two runs would sweep each other's workspace.
LOCK=${OKWF_LOCK_FILE:-/run/lock/ok-workflow-check.lock}
mkdir -p "$(dirname "$LOCK")"
exec 9>"$LOCK"
flock -n 9 || die "another workflow check is already running (lock $LOCK)"

TMPD=$(mktemp -d); chmod 700 "$TMPD"
RUN=$(okwf_run_id)
WS=$(okwf_workspace "$RUN")
KEY_HDR=$TMPD/key.hdr
CARD_IDS=()
STEP=; FAILED_STEP=; FAILED_WHY=

# ── step bookkeeping ─────────────────────────────────────────────────────────
begin() { STEP=$1; step "$2"; }
# stop WHY — fail the current step and go straight to cleanup.
stop() {
  FAILED_STEP=$STEP; FAILED_WHY=$1
  fail "$STEP: $1"
  exit 1
}

# ── calls ────────────────────────────────────────────────────────────────────
# wf_user JSON — the throw-away admin (install/verify.sh uses the same script).
wf_user() { docker exec -i command-center tsx server/src/scripts/install-verify-user.ts <<<"$1"; }
# wf_ws JSON — the test workspace + key helper; prints its JSON result.
wf_ws() { docker exec -i command-center tsx server/src/scripts/install-workflow-check.ts <<<"$1"; }
reload_caches() { app_internal POST /api/internal/install/reload-caches >/dev/null 2>&1 || true; }

# kapi METHOD PATH [JSON] — REST with the test key; body to stdout, HTTP code to $TMPD/code.
kapi() {
  local m=$1 p=$2 b=${3-}
  printf '%s' "$b" > "$TMPD/req"
  curl -sS --max-time 60 -o "$TMPD/body" -w '%{http_code}' -X "$m" -H @"$KEY_HDR" -H 'Content-Type: application/json' \
    ${b:+--data @"$TMPD/req"} "$LOCAL$p" > "$TMPD/code" 2>/dev/null || echo 000 > "$TMPD/code"
  cat "$TMPD/body"
}
code() { cat "$TMPD/code"; }
RPC_ID=0
# mcp TOOL ARGS_JSON — one MCP tools/call with the test key. Prints the result
# JSON; on an error prints "ERROR: …" and returns 1.
mcp() {
  RPC_ID=$((RPC_ID + 1))
  okwf_rpc "$RPC_ID" "$1" "${2-}" > "$TMPD/rpc"
  local r
  r=$(curl -sS --max-time 90 -X POST -H @"$KEY_HDR" -H 'Content-Type: application/json' -H 'Accept: application/json' \
    --data @"$TMPD/rpc" "$LOCAL/api/mcp" 2>&1 || true)
  okwf_rpc_result "$r"
}

# remove_card ID — stop it (cancel stops the worker and the reviewer), then delete it.
remove_card() {
  local id=$1
  [ -s "$KEY_HDR" ] && mcp update_status "$(jq -nc --argjson id "$id" '{id:$id, status:"cancelled"}')" >/dev/null 2>&1 || true
  app_internal PATCH "/api/internal/objectives/$id/status" '{"status":"cancelled"}' >/dev/null 2>&1 || true
  if [ -s "$KEY_HDR" ]; then kapi DELETE "/api/objectives/$id" >/dev/null; fi
}

# sweep_workspace WS — what a killed run left: cancel its cards, then remove it.
sweep_workspace() {
  local ws=$1 ids id
  ids=$( (app_internal GET "/api/internal/objectives?workspace=$ws&fields=minimal" 2>/dev/null || echo '[]') | jq -r '.[]?.id' 2>/dev/null || true)
  for id in $ids; do app_internal PATCH "/api/internal/objectives/$id/status" '{"status":"cancelled"}' >/dev/null 2>&1 || true; done
  wf_ws "$(jq -nc --arg w "$ws" '{action:"teardown", workspace:$w}')" >/dev/null 2>&1 || true
}

# ── cleanup: ALWAYS, pass or fail ────────────────────────────────────────────
finish() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  STEP=cleanup; step "cleanup — removing the test cards, workspace and access key"
  local id
  for id in "${CARD_IDS[@]}"; do remove_card "$id"; log "  test card #$id stopped and deleted"; done
  # Anything else filed in the test workspace (a retry, a child card).
  if [ -s "$KEY_HDR" ]; then
    for id in $(kapi GET "/api/objectives?workspace=$WS" | jq -r '(.objectives? // .)[]?.id' 2>/dev/null); do
      remove_card "$id"; log "  extra card #$id stopped and deleted"
    done
  fi
  wf_ws "$(jq -nc --arg w "$WS" '{action:"teardown", workspace:$w}')" > "$TMPD/teardown" 2>&1
  wf_user "$(jq -nc --arg u "$CHECK_USER" '{action:"remove", username:$u}')" >/dev/null 2>&1
  reload_caches
  # Prove it: the workspace is gone and the key no longer opens anything.
  local left keycode=401
  left=$(wf_ws '{"action":"list"}' 2>/dev/null | jq -r --arg w "$WS" '.workspaces | index($w) // empty' 2>/dev/null)
  if [ -s "$KEY_HDR" ]; then kapi GET /api/auth/me >/dev/null; keycode=$(code); fi
  if [ -z "$left" ] && [ "$keycode" = 401 ]; then
    pass "test workspace $WS and its access key removed (the key now gets 401)"
  else
    fail "cleanup: workspace still listed='${left:+yes}' key answer=$keycode ($(head -c 300 "$TMPD/teardown"))"
    [ -n "$FAILED_STEP" ] || { FAILED_STEP=cleanup; FAILED_WHY="the test workspace or its key is still there"; }
  fi
  rm -rf "$TMPD"

  printf '\n%d pass, %d fail\n' "$PASS_COUNT" "$FAIL_COUNT"
  if [ -n "$FAILED_STEP" ]; then
    printf 'RESULT: FAIL at step "%s": %s\n' "$FAILED_STEP" "$FAILED_WHY"
    printf 'What to check: %s\n' "$(okwf_hint "$FAILED_STEP")"
    exit 1
  fi
  if [ "$rc" -ne 0 ] || [ "$FAIL_COUNT" -ne 0 ]; then
    printf 'RESULT: FAIL (stopped during step "%s")\nWhat to check: %s\n' "${STEP_AT_EXIT:-?}" "$(okwf_hint "${STEP_AT_EXIT:-x}")"
    exit 1
  fi
  echo "RESULT: PASS — the card workflow works end to end"
  exit 0
}
on_exit() { STEP_AT_EXIT=$STEP; finish; }
trap on_exit EXIT
trap 'FAILED_STEP=${FAILED_STEP:-$STEP}; FAILED_WHY=${FAILED_WHY:-interrupted}; exit 130' INT TERM

# ── 1. preflight ─────────────────────────────────────────────────────────────
begin preflight "1. preflight — the app is up and a Claude seat can run"
curl -fsS --max-time 20 "$LOCAL/api/health" >/dev/null 2>&1 || stop "the app does not answer on $LOCAL/api/health"
pass "app healthy on the server"
seats=$(app_internal GET /api/internal/install/seat-status 2>/dev/null) || stop "could not ask the app for its Claude seats"
[ "$(jq -r '.claude.usable' <<<"$seats")" = true ] \
  || stop "no Claude seat can run a sandboxed session ($(jq -r '.claude.seats' <<<"$seats") configured)"
pass "a Claude seat can run sandboxed sessions"

# ── 2. setup ─────────────────────────────────────────────────────────────────
begin setup "2. setup — throw-away workspace $WS and its access key"
leftovers=$(wf_ws '{"action":"list"}' 2>/dev/null | jq -r '.workspaces[]?' 2>/dev/null || true)
for old in $leftovers; do sweep_workspace "$old"; log "  swept $old (left by an earlier run that was killed)"; done
openssl rand -hex 24 > "$TMPD/upw"
wf_user "$(jq -nc --arg u "$CHECK_USER" --rawfile p "$TMPD/upw" --arg w "$WS" '{action:"create", username:$u, password:($p|rtrimstr("\n")), workspace:$w}')" >/dev/null 2>"$TMPD/err" \
  || stop "could not create the throw-away admin: $(head -c 300 "$TMPD/err")"
rm -f "$TMPD/upw"
wf_ws "$(jq -nc --arg w "$WS" --arg u "$CHECK_USER" '{action:"setup", workspace:$w, username:$u}')" > "$TMPD/setup.json" 2>"$TMPD/err" \
  || stop "could not create the test workspace: $(head -c 300 "$TMPD/err")"
chmod 600 "$TMPD/setup.json"
# The token goes straight from the helper's JSON into a header file; never printed.
jq -r '"Authorization: Bearer " + .token' "$TMPD/setup.json" > "$KEY_HDR"; chmod 600 "$KEY_HDR"
rm -f "$TMPD/setup.json"
reload_caches
pass "test workspace $WS created, with one access key limited to it"

# ── 3. MCP ───────────────────────────────────────────────────────────────────
begin mcp "3. MCP — the access key reaches the app's MCP server"
who=$(mcp list_workspaces '{}') || stop "MCP list_workspaces failed: $who"
grep -qF "\"$WS\"" <<<"$who" || stop "MCP does not show the test workspace to the key: $(head -c 300 <<<"$who")"
pass "MCP answers and the key sees only what it should ($WS)"

# worker_answered ID CASE — did the worker's own reply (assistant / result events
# of the card's output, never the prompt) give this case's answer and cite the PDF?
worker_answered() {
  kapi GET "/api/objectives/$1/output" >/dev/null
  jq -r '[.. | objects | select(.type? == "assistant" or .type? == "result") | tostring] | join("\n")' "$TMPD/body" > "$TMPD/answer" 2>/dev/null \
    && okwf_answer_ok "$2" "$(cat "$TMPD/answer")"
}

# ── 4-8. the two cases ───────────────────────────────────────────────────────
# run_case CASE — create, import, start, then wait for the worker and reviewer.
run_case() {
  local c=$1 id out state=waiting:start verdict waited=0 last=
  begin create "4. [$c] MCP create_objective — the sample job card"
  out=$(mcp create_objective "$(okwf_card_args "$c" "$WS" "$RUN")") || stop "create_objective failed: $out"
  id=$(jq -r '.id // empty' <<<"$out")
  [ -n "$id" ] || stop "create_objective returned no card id: $(head -c 300 <<<"$out")"
  CARD_IDS+=("$id")
  pass "card #$id created through MCP ($(jq -r '.status' <<<"$out"))"

  begin import "5. [$c] import the sample PDF ($OKWF_PDF_NAME)"
  local up
  up=$(curl -sS --max-time 120 -o "$TMPD/up" -w '%{http_code}' -H @"$KEY_HDR" -F "files=@$PDF;type=application/pdf;filename=$OKWF_PDF_NAME" \
    "$LOCAL/api/objectives/$id/upload" 2>/dev/null || echo 000)
  [ "$up" = 200 ] || [ "$up" = 201 ] || stop "upload returned $up: $(head -c 300 "$TMPD/up")"
  pass "sample PDF attached to card #$id"

  begin start "6. [$c] MCP start_objective — straight from planning, no Approve click"
  out=$(mcp start_objective "$(jq -nc --argjson id "$id" '{id:$id}')") || stop "start_objective failed: $out"
  pass "card #$id started ($(jq -r '.status' <<<"$out"))"

  begin worker "7. [$c] the AI worker answers (up to ${CASE_TIMEOUT}s for worker + reviewer)"
  local answered=0
  while [ "$waited" -lt "$CASE_TIMEOUT" ]; do
    out=$(mcp get_objective "$(jq -nc --argjson id "$id" '{id:$id}')") || out='{}'
    state=$(okwf_classify "$c" "$out")
    if [ "$answered" -eq 0 ]; then
      # The worker's reply: the assistant events of the card's output.
      if worker_answered "$id" "$c"; then
        answered=1
        pass "worker answered $(okwf_expected_hours "$c") hours and cited $OKWF_PDF_NAME (${waited}s)"
        begin review "8. [$c] the AI reviewer routes the card"
      fi
    fi
    case "$(okwf_outcome "$c" "$state")" in
      ok) break ;;
      fail:*)
        if [ "$answered" -eq 0 ]; then
          STEP=worker
          stop "the card reached '$state' but the worker never gave the expected answer (want $(okwf_expected_hours "$c") hours citing $OKWF_PDF_NAME)"
        fi
        verdict=$(jq -r '.ai_review_findings // empty' <<<"$out" | head -c 400)
        stop "$(okwf_outcome "$c" "$state" | cut -d: -f2-)${verdict:+ — findings: $verdict}"
        ;;
    esac
    [ "$state" != "$last" ] && log "  card #$id: ${state#waiting:} (${waited}s)"; last=$state
    sleep 10; waited=$((waited + 10))
  done
  if [ "$(okwf_outcome "$c" "$state")" = ok ] && [ "$answered" -eq 0 ]; then
    # The review settled without the expected answer being seen: read it once more.
    if worker_answered "$id" "$c"; then
      pass "worker answered $(okwf_expected_hours "$c") hours and cited $OKWF_PDF_NAME"
      STEP=review
    else
      STEP=worker
      stop "the reviewer settled the card, but the worker's reply never said $(okwf_expected_hours "$c") hours citing $OKWF_PDF_NAME"
    fi
  fi
  if [ "$(okwf_outcome "$c" "$state")" != ok ]; then
    [ "$answered" -eq 1 ] || STEP=worker
    stop "no result within ${CASE_TIMEOUT}s (card #$id is '${state#waiting:}'). Re-run with a longer --case-timeout if the account is slow"
  fi
  if [ "$c" = good ]; then
    pass "card #$id: AI review PASSED the 48-hour answer — it waits for human sign-off (${waited}s)"
  else
    pass "card #$id: AI review FAILED the 24-hour answer — sent back for correction (${waited}s)"
    # Do not let the worker spend usage correcting a test answer.
    remove_card "$id"; log "  card #$id stopped (the correction is not needed)"
  fi
}

run_case good
run_case bad
