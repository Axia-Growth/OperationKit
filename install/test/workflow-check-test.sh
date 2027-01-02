#!/usr/bin/env bash
# install/workflow-check.sh (public issue #146, obj 901745): the pure parts.
#   bash install/test/workflow-check-test.sh
# No root, no network, no running app. The card the check files is also run
# through the board's real routing in app/server/src/lib/install-workflow-check.test.ts.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=$HERE/..
W=$LIB/workflow-check.sh

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }
# b FN ARGS… — one library call in a fresh shell, like a separate run.
b() { bash -c 'set -euo pipefail; source "$0/workflow-check-lib.sh"; f=$1; shift; "$f" "$@"' "$LIB" "$@"; }
card() { jq -nc --arg s "$1" --arg v "$2" '{status:$s, ai_review_verdict:(if $v == "" then null else $v end)}'; }

echo "== every run gets its own workspace"
runs=$(for _ in $(seq 20); do b okwf_run_id; echo; sleep 0.01; done)
check "20 runs, 20 different run ids" "$(sort -u <<<"$runs" | grep -c .)" 20
ws=$(b okwf_workspace "$(b okwf_run_id)")
check "workspace slug matches the helper's guard (ok-check-…)" "$(grep -cE '^ok-check-[a-z0-9-]{4,30}$' <<<"$ws")" 1

echo "== the sample PDF"
PDF=$LIB/samples/cancellation-policy.pdf
check "it is a PDF" "$(head -c 5 "$PDF")" "%PDF-"
check "it says 48 hours' notice to cancel" "$(grep -c "Customers need 48 hours' notice to cancel" "$PDF")" 1
check "it never says 24 hours" "$(grep -c '24 hours' "$PDF")" 0

echo "== the card bodies"
good=$(b okwf_card_args good acme-ws 123-45); bad=$(b okwf_card_args bad acme-ws 123-45)
check "a project card, so the AI reviewer always runs" "$(jq -r .type <<<"$good") $(jq -r .type <<<"$bad")" "project project"
check "created without starting (the PDF goes on first)" "$(jq -r .start <<<"$good")" false
check "right workspace" "$(jq -r .workspace <<<"$good")" acme-ws
check "titles differ per case" "$([ "$(jq -r .title <<<"$good")" != "$(jq -r .title <<<"$bad")" ] && echo yes)" yes
check "title carries the run id" "$(jq -r '.title | contains("123-45")' <<<"$good")" true
check "idempotency key per run and case" "$(jq -r .idempotency_key <<<"$bad")" "ok-workflow-check-123-45-bad"
check "good brief asks for the PDF's answer" "$(jq -r '.description | contains("ANSWER: 48 hours")' <<<"$good")" true
check "bad brief asks for the 24-hour test answer" "$(jq -r '.description | contains("ANSWER: 24 hours")' <<<"$bad")" true
check "both cite the PDF" "$(jq -r '.description | contains("cancellation-policy.pdf")' <<<"$bad")" true
check "the worker writes answer.md, so a quick answer still reaches the reviewer" "$(jq -r '.description | contains("answer.md")' <<<"$good")" true
check "...with the Write tool, which is what the poller counts as a file" "$(jq -r '.description | contains("Use the tool named Write")' <<<"$bad")" true
check "...after a 40 s pause, so the session outlasts the 35 s skip" "$(jq -r '.description | contains("sleep 40")' <<<"$bad")" true
check "the worker saves ARTIFACT.md, the one file a jailed reviewer is shown" "$(jq -r '.description | contains("Save your ARTIFACT.md")' <<<"$good")" true
check "...with its answer and the PDF sentence it quotes" "$(jq -r '.description | contains("a line starting QUOTE:")' <<<"$bad")" true
check "the reviewer gets the PDF's text, since it cannot open the PDF" "$(jq -r '.completion_goal | contains("Customers need 48 hours'"'"' notice to cancel.")' <<<"$good")" true
pdf_text=$(bash -c 'source "$0/workflow-check-lib.sh"; printf %s "$OKWF_PDF_TEXT"' "$LIB")
missing=0; while IFS= read -r line; do [ -z "$line" ] || grep -qF "($line)" "$PDF" || missing=$((missing + 1)); done <<<"${pdf_text//. /.$'\n'}"
check "...and that text is the sample PDF's, line for line" "$missing" 0
check "the reviewer is told answer.md and the PDF are not on its disk" "$(jq -r '.completion_goal | contains("are NOT on the reviewer")' <<<"$bad")" true
check "...and to grade the inlined ARTIFACT.md" "$(jq -r '.completion_goal | contains("The deliverable is the worker'"'"'s ARTIFACT.md")' <<<"$bad")" true
check "the reviewer is graded on the PDF's 48 hours" "$(jq -r '.completion_goal | contains("48 hours")' <<<"$bad")" true
check "the reviewer must fail any other number" "$(jq -r '.completion_goal | contains("must FAIL review")' <<<"$bad")" true
check "an unknown case is refused" "$(b okwf_card_args other acme-ws 1 >/dev/null 2>&1 && echo accepted || echo refused)" refused

echo "== MCP request and reply"
rpc=$(b okwf_rpc 7 get_objective '{"id":5}')
check "tools/call body" "$(jq -r '"\(.jsonrpc) \(.id) \(.method) \(.params.name) \(.params.arguments.id)"' <<<"$rpc")" "2.0 7 tools/call get_objective 5"
check "empty arguments become {}" "$(b okwf_rpc 1 list_workspaces | jq -c .params.arguments)" "{}"
ok_reply='{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"x"}],"structuredContent":{"id":42,"status":"planning"}}}'
check "structuredContent is the result" "$(b okwf_rpc_result "$ok_reply" | jq -r .id)" 42
check "a tool error is an error" "$(b okwf_rpc_result '{"result":{"isError":true,"structuredContent":{"error":"session cap"}}}'; echo " rc=$?")" "ERROR: session cap rc=1"
check "a JSON-RPC error is an error" "$(b okwf_rpc_result '{"error":{"code":-32001,"message":"Authentication required"}}'; echo " rc=$?")" "ERROR: Authentication required rc=1"
check "not JSON is an error" "$(b okwf_rpc_result 'curl: (7) refused' >/dev/null; echo "rc=$?")" "rc=1"

echo "== where a card stands"
check "worker running" "$(b okwf_classify good "$(card working '')")" waiting:working
check "reviewer running" "$(b okwf_classify good "$(card ai_review '')")" waiting:ai_review
check "review passed → waits for a person" "$(b okwf_classify good "$(card review pass)")" signed_off
check "review failed → back to the worker" "$(b okwf_classify bad "$(card working fail)")" sent_back
check "review failed, parked for a person" "$(b okwf_classify bad "$(card review fail)")" sent_back
check "reviewer blocked" "$(b okwf_classify good "$(card review blocked)")" reviewer_blocked
check "in review with NO AI review = skipped the reviewer" "$(b okwf_classify good "$(card review '')")" ended:review-without-ai-review
check "cancelled" "$(b okwf_classify good "$(card cancelled '')")" ended:cancelled

echo "== is that the right outcome?"
check "good: signed off = ok" "$(b okwf_outcome good signed_off)" ok
check "good: sent back = fail" "$(b okwf_outcome good sent_back)" "fail:the AI reviewer sent back the correct 48-hour answer"
check "bad: sent back = ok" "$(b okwf_outcome bad sent_back)" ok
check "bad: signed off = fail" "$(b okwf_outcome bad signed_off)" "fail:the AI reviewer passed the wrong 24-hour answer"
check "still running = wait" "$(b okwf_outcome bad waiting:ai_review)" wait
check "skipped review = fail" "$(b okwf_outcome good ended:review-without-ai-review | cut -c1-5)" "fail:"
check "skipped review says why (the 35 s skip) for either case" "$(b okwf_outcome bad ended:review-without-ai-review | grep -c "Short empty-tree session")" 1

echo "== the worker's answer"
ans() { b okwf_answer_ok "$1" "$2" && echo yes || echo no; }
check "48 hours citing the PDF" "$(ans good "ANSWER: 48 hours' notice to cancel (source: cancellation-policy.pdf)")" yes
check "48-hour form" "$(ans good "48-hour notice, see cancellation-policy.pdf")" yes
check "48 hours without citing the PDF" "$(ans good "ANSWER: 48 hours' notice")" no
check "148 hours is not 48" "$(ans good "148 hours (cancellation-policy.pdf)")" no
check "24 hours for the bad case" "$(ans bad "ANSWER: 24 hours' notice to cancel (source: cancellation-policy.pdf)")" yes
check "48 hours is not the bad case's answer" "$(ans bad "ANSWER: 48 hours' notice (source: cancellation-policy.pdf)")" no

echo "== every step has a hint"
for s in preflight setup mcp create import start worker review cleanup; do
  check "hint for $s" "$([ -n "$(b okwf_hint "$s")" ] && echo yes)" yes
done

echo "== workflow-check.sh: cleanup always runs, steps are named"
check "sources workflow-check-lib.sh" "$(grep -c 'source "$(dirname "${BASH_SOURCE\[0\]}")/workflow-check-lib.sh"' "$W")" 1
check "cleanup on EXIT" "$(grep -c '^trap on_exit EXIT$' "$W")" 1
check "Ctrl-C / kill also reach cleanup" "$(grep -c "^trap '.*exit 130' INT TERM$" "$W")" 1
check "cleanup tears the workspace down" "$(grep -c '{action:"teardown", workspace:$w}' "$W")" 2
check "cleanup removes the throw-away admin" "$(grep -c '{action:"remove", username:$u}' "$W")" 1
check "cleanup proves the key is dead (401)" "$(grep -c '"$keycode" = 401' "$W")" 1
check "a failed step prints its name" "$(grep -c 'RESULT: FAIL at step' "$W")" 1
check "…and what to check" "$(grep -c 'What to check: %s' "$W")" 2
check "one run at a time" "$(grep -c 'flock -n 9' "$W")" 1
check "a killed run's leftovers are swept" "$(grep -c 'sweep_workspace "$old"' "$W")" 1
check "the card is created through MCP" "$(grep -c 'mcp create_objective' "$W")" 1
check "started through MCP, not the plan-approve button" "$(grep -c 'mcp start_objective' "$W")" 1
check "never approves a plan" "$(grep -c 'planning/approve' "$W")" 0
check "never signs a card off as done" "$(grep -c 'status:"done"' "$W")" 0
# The id must be recorded BEFORE anything can fail, or a failed import leaves the card behind.
id_line=$(grep -n 'CARD_IDS+=("$id")' "$W" | cut -d: -f1); up_line=$(grep -n '/upload"' "$W" | cut -d: -f1)
check "card id recorded before the import" "$([ -n "$id_line" ] && [ -n "$up_line" ] && [ "$id_line" -lt "$up_line" ] && echo yes)" yes
check "the token is never echoed" "$(grep -cE 'echo .*token|log .*token' "$W")" 0

echo
if [ "$fails" -eq 0 ]; then echo "workflow-check-test: all passed"; else echo "workflow-check-test: $fails failed"; exit 1; fi
