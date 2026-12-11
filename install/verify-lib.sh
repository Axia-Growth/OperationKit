# shellcheck shell=bash
# install/verify-lib.sh — the throw-away test card install/verify.sh (check 8)
# creates, kept here so it can be unit-tested (install/test/verify-card-test.sh).
#
# The card must be creatable on EVERY run, not just the first. The board's
# duplicate-title guard (app/server/src/lib/objective-dedupe.ts) answers 409 to a
# second open card with the same normalized title in the same workspace inside its
# window, and verify used to post the fixed title "Install check: say hello", so
# every verify after the first one failed with "could not create the test card
# (409)" (cards #900022 / #900069, fixed in PR #628). Two guards, either of which
# is enough on its own:
#   * the title carries this run's unique marker, so it never equals an older one
#   * `force: true` tells the guard to create the card anyway
# verify.sh also deletes the card again on the way out, pass or fail.
#
# PURE: strings in, JSON / strings out. No network, no secrets.

# A marker no other run shares: epoch seconds, a random number, and the PID.
# The worker must echo it back, so the same value proves the AI answered.
ok_verify_marker() { printf 'OK-INSTALL-CHECK-%s-%s-%s' "$(date +%s)" "$RANDOM" "$$"; }

# ok_verify_card_json WORKSPACE MARKER — the POST /api/objectives body.
ok_verify_card_json() {
  local ws=${1:?workspace} m=${2:?marker}
  jq -nc --arg w "$ws" --arg m "$m" '{
    title: ("Install check: say hello " + $m),
    workspace: $w, start: true, skip_ai_review: true, force: true,
    description: ("This is an automated install check. Reply with exactly this text and nothing else, then stop: " + $m + ". Do not create or edit any files.")
  }'
}

# ok_verify_card_diagnosis OUTPUT_FILE CARD_JSON DISK_PCT — why the test card
# gave no answer (obj 902838: deploy #17 rolled back on "FAIL test card #902828:
# no answer within 600s" and nobody could tell why). Prints one line:
#   usage limit: yes|no; disk full: yes|no (NN% used)
# Usage limit = the card's output or row names a seat/usage/rate limit. Disk full
# = the card was parked waiting for disk, its output says the disk is full, or
# the filesystem is at 95% or more. PURE apart from reading the two inputs.
ok_verify_card_diagnosis() {
  local out=${1:-/dev/null} card=${2:-} pct=${3:-} limit=no disk=no
  local text; text="$(cat "$out" 2>/dev/null || true) $card"
  if grep -qiE 'usage limit|rate[ _-]?limit|limit reached|hit your( usage)? limit|out of (extra )?usage|(5-hour|five-hour|weekly) limit|"limit_state" *: *"(5h|weekly)"' <<<"$text"; then limit=yes; fi
  if grep -qiE 'no space left on device|ENOSPC|disk[ _-]?full|waiting_for_disk|low_disk' <<<"$text"; then disk=yes; fi
  if [[ "$pct" =~ ^[0-9]{1,3}$ ]] && [ "$pct" -ge 95 ]; then disk=yes; fi
  printf 'usage limit: %s; disk full: %s' "$limit" "$disk"
  [[ "$pct" =~ ^[0-9]{1,3}$ ]] && printf ' (%s%% used)' "$pct"
  return 0
}
