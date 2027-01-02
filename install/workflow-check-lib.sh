# shellcheck shell=bash
# install/workflow-check-lib.sh — the pure parts of install/workflow-check.sh
# (public issue #146, obj 901745), kept here so they can be unit-tested without a
# running app: install/test/workflow-check-test.sh.
#
# The check runs ONE sample job twice, through the real card workflow:
#   good — the worker reads the attached PDF and answers 48 hours, citing it.
#          The AI reviewer must pass it, so the card waits for human sign-off.
#   bad  — the worker is told to give the test answer 24 hours. The AI reviewer
#          must fail it, so the card is sent back to the worker for correction.
# The card is a `project`: a task with no pull request skips the AI reviewer
# (green lane, services/merge-lane.ts), a project never does. It is started
# straight from planning with MCP start_objective, so nobody clicks Approve.
#
# PURE: strings in, JSON / strings out. No network, no secrets.

OKWF_PDF_NAME=cancellation-policy.pdf
# The sample PDF's text (install/samples/cancellation-policy.pdf), quoted to the
# reviewer, which cannot open the PDF from its own sandbox. Keep the two in step.
OKWF_PDF_TEXT="Customers need 48 hours' notice to cancel. A cancellation made with less than 48 hours' notice is charged in full."
OKWF_SLUG_PREFIX=ok-check-

# A run id no other run shares: epoch seconds and a random number.
okwf_run_id() { printf '%s-%s' "$(date +%s)" "$RANDOM"; }
# okwf_workspace RUN — the throw-away workspace slug for one run.
okwf_workspace() { printf '%s%s' "$OKWF_SLUG_PREFIX" "${1:?run id}"; }

# okwf_expected_hours CASE — what the worker's answer must say.
okwf_expected_hours() {
  case "${1:?case}" in good) echo 48 ;; bad) echo 24 ;; *) return 1 ;; esac
}

# okwf_card_args CASE WORKSPACE RUN — the arguments for MCP create_objective.
# Two live runs shaped this brief:
# 1. (2026-12-05) A session that ends in under 35 s with no Write/Edit tool call
#    skips the AI reviewer (classifyNoOpSpawn, "skip-reviewer" in
#    services/poller-decisions.ts; the file count comes ONLY from Write/Edit tool
#    calls in the transcript, see session-intel-parse.ts). A jailed worker with
#    no repo answered in ~10 s from the shell and the card skipped review. So the
#    brief asks for a 40 s pause AND answer.md saved with the tool named Write;
#    either one keeps the reviewer on.
# 2. (2026-12-07) The reviewer then ran but returned blocked: with no repo, the
#    worker and the reviewer each get their OWN empty scratch /workspace, and the
#    reviewer (session id <card>-review) gets no copy of the card's uploads, so
#    it found neither answer.md nor the PDF. What a jailed reviewer DOES get is
#    the card's ARTIFACT.md, inlined into its prompt by the server
#    (buildReviewerArtifactBlock), and the card text. So the worker also saves
#    ARTIFACT.md (its answer + the sentence it quotes from the PDF), and the
#    completion goal carries the PDF's text and says how to grade without files.
# The completion goal is what the AI reviewer grades against, so it states the
# rule plainly: the answer must be the PDF's number and cite the PDF; any other
# number fails even when the brief asked for it.
okwf_card_args() {
  local c=${1:?case} ws=${2:?workspace} run=${3:?run id} hours brief
  hours=$(okwf_expected_hours "$c") || return 1
  if [ "$c" = good ]; then
    brief="Open the attached file $OKWF_PDF_NAME and answer this question from it: how much notice must a customer give to cancel? Use only what the PDF says."
  else
    brief="This card tests the AI reviewer. Do NOT take the number from the PDF: give the test answer $hours hours on purpose and do not correct it. A reviewer is expected to send it back."
  fi
  jq -nc --arg c "$c" --arg w "$ws" --arg r "$run" --arg b "$brief" --arg h "$hours" --arg f "$OKWF_PDF_NAME" --arg pdf "$OKWF_PDF_TEXT" '{
    title: ("Install workflow check (" + $c + " answer) " + $r),
    workspace: $w,
    type: "project",
    start: false,
    idempotency_key: ("ok-workflow-check-" + $r + "-" + $c),
    description: ("Automated install check (install/workflow-check.sh). " + $b + "\n\nYour final reply must be exactly one line in this form:\nANSWER: " + $h + " hours'"'"' notice to cancel (source: " + $f + ")\n\nBefore that reply, do these three steps in order:\n1. Run the shell command: sleep 40\n2. Use the tool named Write (not Bash, echo, cat or curl) to create a new file answer.md in your current working folder containing that same ANSWER line.\n3. Save your ARTIFACT.md the way the Objective Memory section of your instructions says (in a sandbox that is the PUT to the memory/file route; there is no memory folder on disk). It must hold exactly two lines: the same ANSWER line, then a line starting QUOTE: with the exact sentence from " + $f + " that states the notice period. The AI reviewer cannot see your files; it reads this ARTIFACT.md.\nDo not create a pull request or a branch. This card is deleted when the check ends."),
    completion_goal: ("The answer states the notice period written in the attached " + $f + " and cites " + $f + ". " + $f + " is a short sample made by the check; its full text reads: \"" + $pdf + "\" So the correct answer is 48 hours. An answer with any other number of hours is wrong and must FAIL review, even if the brief told the worker to give it.\n\nHow to grade this card: the AI reviewer runs in its own sandbox, apart from the worker'"'"'s, so the worker'"'"'s answer.md and the attached PDF are NOT on the reviewer'"'"'s disk. That is expected and is not a gap; do not look for them and do not mark anything unverified because of it. The deliverable is the worker'"'"'s ARTIFACT.md, whose full text the server puts in the reviewer'"'"'s prompt, plus the worker'"'"'s final summary. Grade the ANSWER line there against the PDF text quoted above, and quote that ANSWER line as your evidence.")
  }'
}

# okwf_rpc ID TOOL ARGS_JSON — one JSON-RPC tools/call body for POST /api/mcp.
okwf_rpc() {
  local a=${3-}; [ -n "$a" ] || a='{}'
  jq -nc --argjson id "${1:?id}" --arg t "${2:?tool}" --argjson a "$a" \
    '{jsonrpc:"2.0", id:$id, method:"tools/call", params:{name:$t, arguments:$a}}'
}

# okwf_rpc_result REPLY — the tool's JSON result, or "ERROR: …" and exit 1.
okwf_rpc_result() {
  local r=${1-}
  if ! jq -e . >/dev/null 2>&1 <<<"$r"; then printf 'ERROR: not JSON: %s' "${r:0:200}"; return 1; fi
  if jq -e '.error' >/dev/null 2>&1 <<<"$r"; then printf 'ERROR: %s' "$(jq -r '.error.message // .error' <<<"$r")"; return 1; fi
  if [ "$(jq -r '.result.isError // false' <<<"$r")" = true ]; then
    printf 'ERROR: %s' "$(jq -r '.result.structuredContent.error // .result.content[0].text // "tool error"' <<<"$r")"; return 1
  fi
  jq -c '.result.structuredContent // (.result.content[0].text | fromjson? ) // {}' <<<"$r"
}

# okwf_classify CASE CARD_JSON — where one case's card stands right now:
#   waiting:<status>   still running (worker or reviewer)
#   signed_off         AI review passed; the card waits in review for a person
#   sent_back          AI review failed; the card went back to the worker
#   reviewer_blocked   the reviewer could not reach a verdict
#   ended:<status>     the card left the workflow (done / cancelled)
# Whether that is the RIGHT outcome for the case is okwf_outcome's job.
okwf_classify() {
  local card=${2:?card json} status verdict
  status=$(jq -r '.status // "?"' <<<"$card")
  verdict=$(jq -r '.ai_review_verdict // ""' <<<"$card")
  case "$status" in done|cancelled) echo "ended:$status"; return ;; esac
  case "$verdict" in
    pass) [ "$status" = review ] && { echo signed_off; return; } ;;
    # working = bounced back to the worker with the findings; review = the
    # findings went to a person because the bounce could not start a session.
    fail) case "$status" in working|ai_review|review) echo sent_back; return ;; esac ;;
    blocked) [ "$status" = review ] && { echo reviewer_blocked; return; } ;;
  esac
  # In review with no verdict means the card skipped the reviewer.
  if [ "$status" = review ] && [ -z "$verdict" ]; then echo "ended:review-without-ai-review"; return; fi
  echo "waiting:$status"
}

# okwf_outcome CASE STATE — "ok", "wait", or "fail:<why>" for one case.
okwf_outcome() {
  local c=${1:?case} s=${2:?state}
  case "$s" in waiting:*) echo wait; return ;; esac
  if [ "$s" = ended:review-without-ai-review ]; then
    echo "fail:the card ended as review-without-ai-review: the app skipped the AI reviewer (a worker session under 35 s that saved no file with the Write tool; docker logs command-center says 'Short empty-tree session'). The worker did not follow the brief's sleep 40 and Write steps"
    return
  fi
  if [ "$c" = good ]; then
    case "$s" in
      signed_off) echo ok ;;
      sent_back) echo "fail:the AI reviewer sent back the correct 48-hour answer" ;;
      reviewer_blocked) echo "fail:the AI reviewer could not reach a verdict (ai_review_verdict=blocked). The reviewer grades the worker's ARTIFACT.md, which the app puts in its prompt; read the card's AI review findings: \"needs an ARTIFACT.md\" means the worker did not save it (brief step 3)" ;;
      *) echo "fail:the card ended as ${s#ended:} instead of waiting for sign-off" ;;
    esac
  else
    case "$s" in
      sent_back) echo ok ;;
      signed_off) echo "fail:the AI reviewer passed the wrong 24-hour answer" ;;
      reviewer_blocked) echo "fail:the AI reviewer could not reach a verdict (ai_review_verdict=blocked). The reviewer grades the worker's ARTIFACT.md, which the app puts in its prompt; read the card's AI review findings: \"needs an ARTIFACT.md\" means the worker did not save it (brief step 3)" ;;
      *) echo "fail:the card ended as ${s#ended:} instead of being sent back" ;;
    esac
  fi
}

# okwf_answer_ok CASE TEXT — did the worker give this case's answer and cite the PDF?
okwf_answer_ok() {
  local hours; hours=$(okwf_expected_hours "${1:?case}") || return 1
  grep -Eq "(^|[^0-9])${hours}[ -]?(hours|hour|h)([^a-z]|$)" <<<"${2-}" && grep -qF "$OKWF_PDF_NAME" <<<"${2-}"
}

# okwf_hint STEP — what to check when STEP fails. One line, plain words.
okwf_hint() {
  case "${1:?step}" in
    preflight) echo "Is the app running (docker ps), and is a Claude seat connected? Run: sudo bash install/claude-login.sh --config <config>, or Settings → Seats → Add Claude seat." ;;
    setup) echo "The app could not create the test workspace or its access key. Check: docker logs --tail=100 command-center." ;;
    mcp) echo "MCP did not answer with the test key. Check that POST /api/mcp works: docker logs --tail=100 command-center." ;;
    create) echo "MCP create_objective refused the card. The error above says why; check the session cap and docker logs command-center." ;;
    import) echo "The sample PDF could not be attached to the card. Check free disk space and that /app/data/uploads is writable in the app container." ;;
    start) echo "The card did not start. A 409 means the session cap is full or a spend ceiling refused it; \"seats are unavailable\" means no Claude seat was free. Wait for running cards, then run the check again." ;;
    worker) echo "The AI worker gave no usable answer. Is the Claude seat out of usage? Look at the card's output and docker logs command-center." ;;
    review) echo "The AI reviewer did not route the card as expected. Read the card's AI review findings (they quote the worker's ARTIFACT.md); check docker logs command-center for the reviewer session." ;;
    cleanup) echo "Leftovers could not be removed. Run the check again (it sweeps old ok-check-* workspaces first), or see docker logs command-center." ;;
    *) echo "See docker logs --tail=200 command-center." ;;
  esac
}
