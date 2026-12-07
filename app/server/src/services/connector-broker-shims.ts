/**
 * Session-side halves of the GitHub connector broker (obj 901743, issue #136;
 * no raw token since obj 901943).
 *
 * Two STATIC scripts. Neither contains a credential, a session id or a token,
 * and neither ever RECEIVES a GitHub credential:
 *
 *   git-credential-cc   git's credential helper for the BROKER origin only. git
 *                       talks to `<broker>/github/git/<owner>/<repo>.git` (an
 *                       env-scoped `url.….insteadOf` rewrites github.com), and
 *                       on the broker's Basic challenge the helper answers with
 *                       the session's own CC_SESSION_TOKEN. The broker relays
 *                       the request to github.com with the credential added on
 *                       the host.
 *   gh                  a wrapper ahead of the real `gh` on PATH. It sends its
 *                       argv (plus the repo in play and the current branch) to
 *                       the broker, which runs an allowlisted gh command ON THE
 *                       HOST and returns stdout / stderr / exit code.
 *                       `--body-file F` (and `-F F` on pr/issue) is inlined here
 *                       (curl reads the file), because the host cannot see it.
 *
 * Each request is decided on the live card, the repo and the owner's connector
 * rules. Where they live: in tmux mode a shared dir under /tmp/cc-scripts (the
 * content is static, so sessions can share it); in jail mode the jail's own HOME
 * bind. `connectorBrokerSessionEnv` returns the env that wires them in.
 */
import fs from 'fs'
import path from 'path'
import { CONNECTOR_BROKER_URL_ENV, GITHUB_BROKER_ENV, connectorBrokerBaseUrl } from '../lib/connector-credential-env.js'

export const GIT_HELPER_NAME = 'git-credential-cc'
export const GH_SHIM_NAME = 'gh'
export const BROKER_BIN_DIRNAME = 'cc-broker-bin'
/** Basic-auth user name git presents to the broker (the password is the session token). */
export const GIT_BROKER_USER = 'cc-session'

/**
 * git credential helper. Answers `get` ONLY for the broker's own origin, with
 * the session's own token. It makes no network call and never sees a GitHub
 * credential; for github.com (or anything else) it prints nothing.
 */
export const GIT_HELPER_SCRIPT = `#!/bin/sh
# Command Center git credential helper (obj 901743, 901943). Contains no secret
# and never receives a GitHub credential: it hands git THIS session's own
# CC_SESSION_TOKEN for the host broker, which relays git to github.com.
[ "$1" = "get" ] || exit 0
protocol=""; host=""
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in
    protocol=*) protocol="\${line#protocol=}" ;;
    host=*) host="\${line#host=}" ;;
  esac
done
[ -n "$CC_SESSION_TOKEN" ] && [ -n "$${CONNECTOR_BROKER_URL_ENV}" ] || exit 0
broker_origin=$(printf '%s' "$${CONNECTOR_BROKER_URL_ENV}" | sed -n 's#^\\([a-z][a-z0-9+.-]*://[^/]*\\).*#\\1#p')
[ -n "$broker_origin" ] && [ "$protocol://$host" = "$broker_origin" ] || exit 0
printf 'username=${GIT_BROKER_USER}\\npassword=%s\\n' "$CC_SESSION_TOKEN"
exit 0
`

/**
 * Refusal printed by the gh shim when an agent tries to merge past branch
 * protection (obj 901971). Kept in one place so tests and docs quote it exactly.
 */
export const GH_ADMIN_MERGE_REFUSAL = 'refused by Command Center: an agent session may not bypass branch protection'

/**
 * The admin-merge guard at the top of the gh shim (obj 901971).
 *
 * Agents act with the card owner's PAT, and the owner is a repo admin whose role
 * may bypass the `main` ruleset. So `gh pr merge --admin` merged PRs that were
 * behind or red (#901140, #714688; GitHub printed "Bypassed rule violations").
 * This refuses, before anything reaches the broker or a local gh, whatever CC_GH_BROKER says:
 *
 *   gh pr merge … --admin            (also --admin=<anything but false/0>)
 *   gh api … <…/pulls/N/merge>       a REST merge by an admin bypasses silently
 *   gh api … mergePullRequest        the GraphQL merge, same reason
 *   gh alias set|import … (either)   so an alias cannot smuggle it back in
 *
 * Ordinary `gh pr merge` (no --admin) still works: gh itself refuses when the
 * PR is behind or its checks are red, which is the protection we want kept.
 * Args after a bare `--` are positional and are not flags. This is a shell
 * layer, not a GitHub permission: the real fix is a ruleset with no admin bypass
 * (see docs/wiki/Agent-Admin-Merge-Guard.md).
 */
export const GH_ADMIN_MERGE_GUARD = `cc_admin_refuse() {
  echo "gh: ${GH_ADMIN_MERGE_REFUSAL} ($1)." >&2
  echo "gh: merge with plain 'gh pr merge' once the PR is up to date and its checks are green, or ask the owner to merge it." >&2
  exit 1
}
cc_dd=0; cc_admin=0; cc_apimerge=0
for cc_a in "$@"; do
  if [ "$cc_dd" = 0 ]; then
    case "$cc_a" in
      --) cc_dd=1; continue ;;
      --admin|--admin=*)
        case "$cc_a" in --admin=false|--admin=False|--admin=FALSE|--admin=0) ;; *) cc_admin=1 ;; esac ;;
    esac
  fi
  case "$cc_a" in
    *[Mm]erge[Pp]ull[Rr]equest*|pulls/*/merge|pulls/*/merge[/?]*|*/pulls/*/merge|*/pulls/*/merge[/?]*) cc_apimerge=1 ;;
  esac
done
if [ "$1" = "pr" ] && [ "$2" = "merge" ] && [ "$cc_admin" = 1 ]; then cc_admin_refuse "gh pr merge --admin"; fi
if [ "$1" = "api" ] && [ "$cc_apimerge" = 1 ]; then cc_admin_refuse "merging a pull request through gh api"; fi
if [ "$1" = "alias" ] && { [ "$2" = "set" ] || [ "$2" = "import" ]; } && { [ "$cc_admin" = 1 ] || [ "$cc_apimerge" = 1 ] || printf '%s\\n' "$*" | grep -q -- '--admin'; }; then
  cc_admin_refuse "an alias that merges past branch protection"
fi
`

/**
 * gh wrapper. Sends argv to the broker, which runs gh on the host. Exit code
 * and stderr/stdout come back framed (headers X-CC-Gh-Exit and
 * X-CC-Gh-Stderr-Bytes; body = stderr bytes then stdout). A refusal prints the
 * broker's reason and exits 1. `CC_GH_BROKER=0 gh …` runs the local gh with no
 * credential (an install's own bot login, if it has one).
 */
export const GH_SHIM_SCRIPT = `#!/bin/sh
# Command Center gh wrapper (obj 901743, 901943). Contains no secret and never
# receives a GitHub credential: gh runs on the host broker for this card.
${GH_ADMIN_MERGE_GUARD}self_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
run_local() {
  real=""
  old_ifs=$IFS; IFS=:
  for d in $PATH; do
    [ -n "$d" ] || continue
    [ "$d" = "$self_dir" ] && continue
    [ "$(CDPATH= cd -- "$d" 2>/dev/null && pwd)" = "$self_dir" ] && continue
    if [ -x "$d/gh" ] && [ ! -d "$d/gh" ]; then real="$d/gh"; break; fi
  done
  IFS=$old_ifs
  [ -n "$real" ] || { echo "gh: not installed" >&2; exit 127; }
  exec "$real" "$@"
}
if [ "$CC_GH_BROKER" = "0" ] || [ -z "$CC_SESSION_TOKEN" ] || [ -z "$${CONNECTOR_BROKER_URL_ENV}" ]; then
  run_local "$@"
fi
repo=$(git config --get remote.origin.url 2>/dev/null)
[ -n "$GH_REPO" ] && repo="$GH_REPO"
branch=$(git symbolic-ref --short -q HEAD 2>/dev/null)
cmd="$1"
first=1; inline=""
for a in "$@"; do
  if [ $first = 1 ]; then set --; first=0; fi
  if [ -n "$inline" ]; then
    set -- "$@" --data-urlencode "a@$a"; inline=""; continue
  fi
  case "$a" in
    --body-file) set -- "$@" --data-urlencode "a=--body"; inline=1 ;;
    --body-file=*) set -- "$@" --data-urlencode "a=--body" --data-urlencode "a@\${a#--body-file=}" ;;
    -F)
      if [ "$cmd" = "pr" ] || [ "$cmd" = "issue" ]; then
        set -- "$@" --data-urlencode "a=--body"; inline=1
      else
        set -- "$@" --data-urlencode "a=$a"
      fi ;;
    *) set -- "$@" --data-urlencode "a=$a" ;;
  esac
done
tmp=$(mktemp -d 2>/dev/null || mktemp -d -t ccgh) || { echo "gh: no temp dir" >&2; exit 1; }
trap 'rm -rf "$tmp"' EXIT
status=$(curl -sS --noproxy '*' --max-time 900 -X POST \\
  -H "X-CC-Session-Token: $CC_SESSION_TOKEN" \\
  --data-urlencode "repo=$repo" \\
  --data-urlencode "branch=$branch" \\
  "$@" \\
  -D "$tmp/h" -o "$tmp/b" -w '%{http_code}' \\
  "$${CONNECTOR_BROKER_URL_ENV}/github/gh") || { echo "gh: the GitHub broker did not answer" >&2; exit 1; }
if [ "$status" != "200" ]; then
  echo "gh (via the session broker): $(cat "$tmp/b")" >&2
  exit 1
fi
code=$(tr -d '\\r' < "$tmp/h" | sed -n 's/^[Xx]-[Cc][Cc]-[Gg][Hh]-[Ee][Xx][Ii][Tt]: *//p' | tail -n 1)
errn=$(tr -d '\\r' < "$tmp/h" | sed -n 's/^[Xx]-[Cc][Cc]-[Gg][Hh]-[Ss][Tt][Dd][Ee][Rr][Rr]-[Bb][Yy][Tt][Ee][Ss]: *//p' | tail -n 1)
case "$errn" in ''|*[!0-9]*) errn=0 ;; esac
case "$code" in ''|*[!0-9]*) code=1 ;; esac
[ "$errn" -gt 0 ] && head -c "$errn" "$tmp/b" >&2
tail -c +$((errn + 1)) "$tmp/b"
exit "$code"
`

/** Atomic (write a temp file, then rename): a gh call never runs a half-written script. */
function writeIfChanged(file: string, content: string, mode: number): void {
  let current: string | null = null
  try { current = fs.readFileSync(file, 'utf8') } catch { /* absent */ }
  if (current !== content) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, content, { mode })
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  }
  fs.chmodSync(file, mode)
}

/** Write (idempotently) both scripts into `dir`; returns the dir. */
export function ensureConnectorBrokerShims(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  writeIfChanged(path.join(dir, GIT_HELPER_NAME), GIT_HELPER_SCRIPT, 0o755)
  writeIfChanged(path.join(dir, GH_SHIM_NAME), GH_SHIM_SCRIPT, 0o755)
  return dir
}

/** git config key for the github.com https credential helper (obj 900208). */
export const GITHUB_HELPER_CONFIG_KEY = 'credential.https://github.com.helper'

/** The broker's git relay base as seen from inside the session. */
export function gitRelayBase(brokerUrl: string): string {
  return `${brokerUrl.replace(/\/+$/, '')}/github/git/`
}

/** `scheme://host[:port]` of the broker URL. */
export function brokerOrigin(brokerUrl: string): string {
  const u = new URL(brokerUrl)
  return `${u.protocol}//${u.host}`
}

/**
 * Env that wires the scripts into a session whose GitHub is brokered, given the
 * scripts' dir AS SEEN FROM INSIDE THE SESSION. {} when the broker is off for it.
 *
 * Env-scoped git config (GIT_CONFIG_COUNT/KEY_n/VALUE_n, git ≥ 2.31, the env
 * form of `git -c`), so nothing is written to HOME or the checkout:
 *   credential.https://github.com.helper = ''      reset any lower helper (e.g. a
 *                                                   repo-local `gh auth git-credential`)
 *   url.<broker>/github/git/.insteadOf = https://github.com/, git@github.com:,
 *                                        ssh://git@github.com/
 *                                                   every GitHub remote goes through
 *                                                   the broker's relay
 *   credential.<broker origin>.helper = '' then !sh <dir>/git-credential-cc
 *                                                   the session's OWN token, for the broker
 * The values contain no `$` (the tmux wrapper exports inside double quotes).
 */
export function connectorBrokerSessionEnv(
  env: Record<string, string>,
  binDirGuest: string,
  brokerUrl = connectorBrokerBaseUrl(),
): Record<string, string> {
  if (env[GITHUB_BROKER_ENV] !== '1') return {}
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT || '0', 10)
  const n = Number.isFinite(existing) && existing > 0 ? existing : 0
  const relayKey = `url.${gitRelayBase(brokerUrl)}.insteadOf`
  const brokerHelperKey = `credential.${brokerOrigin(brokerUrl)}.helper`
  const entries: [string, string][] = [
    [GITHUB_HELPER_CONFIG_KEY, ''],
    [relayKey, 'https://github.com/'],
    [relayKey, 'git@github.com:'],
    [relayKey, 'ssh://git@github.com/'],
    [brokerHelperKey, ''],
    // `!sh <file>`: works even where the dir is mounted noexec (no `$` in it).
    [brokerHelperKey, `!sh ${path.posix.join(binDirGuest, GIT_HELPER_NAME)}`],
  ]
  const out: Record<string, string> = {
    [CONNECTOR_BROKER_URL_ENV]: brokerUrl,
    PATH: `${binDirGuest}:${env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
    GIT_CONFIG_COUNT: String(n + entries.length),
  }
  entries.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k
    out[`GIT_CONFIG_VALUE_${n + i}`] = v
  })
  return out
}

/**
 * Env that puts the gh shim on PATH for a session whose GitHub is NOT brokered
 * (obj 901971), so its admin-merge guard also covers an install's own bot login
 * (`/etc/gh/hosts.yml`). Adds no broker URL and no git config: with no broker
 * the shim just runs the real gh. {} when the session IS brokered (then
 * `connectorBrokerSessionEnv` already wires PATH) or PATH already has the dir.
 */
export function ghGuardSessionEnv(env: Record<string, string>, binDirGuest: string): Record<string, string> {
  if (env[GITHUB_BROKER_ENV] === '1') return {}
  const current = env.PATH || '/usr/local/bin:/usr/bin:/bin'
  if (current.split(':').includes(binDirGuest)) return {}
  return { PATH: `${binDirGuest}:${current}` }
}
