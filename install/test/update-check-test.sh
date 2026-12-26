#!/usr/bin/env bash
# Easier updates and plain failures for self-hosters (obj 904177):
#   * install/update.sh --check lists the newer changes and the one command to install
#     them, and changes nothing (no backup, no build, no lock)
#   * update.sh finds client.conf in the code folder by itself, and says plainly what
#     to do when it cannot
#   * every stop of install.sh / update.sh ends with the "where it stopped, what next" box
#   * ok_update_source reads the GitHub repository the code came from (never a token)
#   * UPDATE_CHECK / UPDATE_BRANCH in client.conf are validated
# No root, no Docker, no network (the "GitHub" is a local bare repository).
#   bash install/test/update-check-test.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INST=$HERE/..
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

fails=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; else echo "  FAIL  $1 (got '$2', want '$3')"; fails=$((fails+1)); fi; }
has() { if grep -qF -- "$3" <<<"$2"; then echo "  PASS  $1"; else echo "  FAIL  $1 (no '$3' in: $2)"; fails=$((fails+1)); fi; }
hasnt() { if grep -qF -- "$3" <<<"$2"; then echo "  FAIL  $1 (found '$3' in: $2)"; fails=$((fails+1)); else echo "  PASS  $1"; fi; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

# A fake "public repository" (bare) and a code folder cloned from it that carries
# this checkout's install scripts, the way /opt/operationkit-src does.
UP=$WORK/upstream.git
SEED=$WORK/seed
git init -q --bare -b main "$UP"
git init -q -b main "$SEED"
mkdir -p "$SEED/install"
cp "$INST"/lib.sh "$INST"/update.sh "$INST"/card-browser-lib.sh "$SEED/install/"
git -C "$SEED" add -A && git -C "$SEED" commit -qm "first version"
git -C "$SEED" push -q "$UP" main
SRC=$WORK/src
git clone -q "$UP" "$SRC"
set +e   # the checks below look at exit codes themselves

echo "== --check when up to date"
out=$(bash "$SRC/install/update.sh" --check 2>&1); rc=$?
check "exit 0" "$rc" 0
has "says up to date" "$out" "You are up to date"

echo "== --check with newer changes waiting"
for m in "Add the update notice" "Plain install errors"; do
  echo "$m" >> "$SEED/CHANGES"; git -C "$SEED" add -A; git -C "$SEED" commit -qm "$m"
done
git -C "$SEED" push -q "$UP" main
before=$(git -C "$SRC" rev-parse HEAD)
out=$(bash "$SRC/install/update.sh" --check 2>&1); rc=$?
check "exit 0" "$rc" 0
has "counts the changes" "$out" "2 newer change(s) are waiting"
has "lists each change" "$out" "Add the update notice"
has "lists each change (2)" "$out" "Plain install errors"
has "gives the one command" "$out" "sudo bash $SRC/install/update.sh"
check "the code folder did not move" "$(git -C "$SRC" rev-parse HEAD)" "$before"
check "no backups folder was made" "$(find "$WORK" -name 'pre-update-*' | wc -l | tr -d ' ')" 0
hasnt "no failure box on success" "$out" "stopped"

echo "== --remote may be a path (the delivery loop passes its bare repository)"
out=$(bash "$SRC/install/update.sh" --check --remote "$UP" 2>&1); rc=$?
check "exit 0" "$rc" 0
has "reads the path remote" "$out" "2 newer change(s) are waiting"

echo "== --check with a bad ref / unreachable remote says what to do"
out=$(bash "$SRC/install/update.sh" --check --ref no-such-branch 2>&1); rc=$?
check "exit 1" "$rc" 1
has "plain reason" "$out" "could not get 'no-such-branch'"
has "what to try" "$out" "Check the server can reach GitHub"
has "failure box" "$out" "The update stopped"

echo "== update.sh with no client.conf: a plain STOP and the box"
out=$(bash "$SRC/install/update.sh" 2>&1); rc=$?
check "exit 1" "$rc" 1
has "names where client.conf belongs" "$out" "keep it at $SRC/client.conf"
has "box: where" "$out" "Where:"
has "box: what next" "$out" "When something goes wrong"
has "box: update is safe" "$out" "The old version is kept"

echo "== --help still works and prints no box"
out=$(bash "$SRC/install/update.sh" --help 2>&1); rc=$?
check "exit 0" "$rc" 0
has "documents --check" "$out" "--check"
hasnt "no box" "$out" "stopped"

echo "== update.sh finds client.conf in the code folder by itself"
printf 'CLIENT_NAME="T"\nCLIENT_SLUG="bad slug!"\n' > "$SRC/client.conf"
out=$(bash "$SRC/install/update.sh" --dry-run 2>&1); rc=$?
has "uses the code folder's config" "$out" "Using the config file $SRC/client.conf"
has "then validates it" "$out" "CLIENT_SLUG must be"
check "exit 1" "$rc" 1
rm -f "$SRC/client.conf"

echo "== the failure box after a command that failed with no message of its own"
# shellcheck disable=SC2016
out=$(bash -c 'source "$1"; trap '"'"'rc=$?; [ "$rc" -eq 0 ] || ok_fail_help install "$rc"'"'"' EXIT; step "4. Building the images"; false' _ "$INST/lib.sh" 2>&1); rc=$?
check "exit 1" "$rc" 1
has "names the step" "$out" "Where:   4. Building the images"
has "re-running is safe" "$out" "running the same command again is safe"
out=$(bash -c 'source "$1"; trap '"'"'rc=$?; [ "$rc" -eq 0 ] || ok_fail_help update "$rc"'"'"' EXIT; exit 28' _ "$INST/lib.sh" 2>&1)
has "low disk names the cause" "$out" "short of free disk space"

echo "== ok_update_source"
# shellcheck source=install/lib.sh
source "$INST/lib.sh"
set +e
src_of() { git -C "$SRC" remote set-url origin "$1"; OK_REPO_DIR=$SRC ok_update_source; }
check "https" "$(src_of https://github.com/Acme/OperationKit.git)" "Acme/OperationKit"
check "https, no .git" "$(src_of https://github.com/Acme/OperationKit)" "Acme/OperationKit"
check "ssh" "$(src_of git@github.com:Acme/OperationKit.git)" "Acme/OperationKit"
check "a token in the URL is never passed on" "$(src_of https://x-access-token:SECRET@github.com/Acme/OperationKit.git)" ""
check "not GitHub = nothing" "$(src_of https://gitlab.com/Acme/OperationKit.git)" ""
check "a local path = nothing" "$(src_of "$UP")" ""

echo "== client.conf UPDATE_CHECK / UPDATE_BRANCH"
validate() { # KEY=VALUE lines
  printf 'CLIENT_NAME="T"\nCLIENT_SLUG="tst"\nACCESS_ALLOWED_EMAILS="a@b.co"\nDOMAIN="ops.b.co"\nZONE="b.co"\n%s\n' "$1" > "$WORK/c.conf"
  ( CONF=(); conf_load "$WORK/c.conf"; conf_validate ) 2>&1
}
has "UPDATE_CHECK must be on or off" "$(validate 'UPDATE_CHECK="maybe"')" "UPDATE_CHECK must be on or off"
has "UPDATE_BRANCH must be a branch" "$(validate 'UPDATE_BRANCH="bad branch"')" "UPDATE_BRANCH must be a branch name"
hasnt "good values pass" "$(validate $'UPDATE_CHECK="off"\nUPDATE_BRANCH="release/1.x"')" "UPDATE_"

if [ "$fails" -eq 0 ]; then echo "update-check-test: all passed"; else echo "update-check-test: $fails failed"; exit 1; fi
