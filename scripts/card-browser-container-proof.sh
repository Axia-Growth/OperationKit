#!/usr/bin/env bash
# card-browser-container-proof.sh — LIVE proof that the card browser runs in
# its own secret-free container (obj 901742, public issue #154).
#
# The container is started from the REAL install/docker-compose.yml service
# definition (`docker compose up card-browser`), with the app's own secrets set
# to canary values in the compose environment, so a leak would show. A stand-in
# for the app ("command-center") joins the internal ok-browser network, and the
# browser is driven exactly the way the app drives it: Playwright MCP over HTTP
# from a sibling container on that network. Nothing is mocked; if docker is not
# reachable the script fails loudly at PRECHECK.
#
#   usage: bash scripts/card-browser-container-proof.sh [APP_IMAGE]
#   APP_IMAGE (optional): the built app image (app/Dockerfile) for row 3.
#
# Rows:
#   1  the browser container's environment holds no secret names (config AND
#      every live process), none of the canary secret VALUES, no volumes, no
#      docker socket, only its two networks; non-root, read-only, no caps; and
#      it refuses to start at all when a secret is put in its environment
#   2  egress outside the allowlist fails: an off-allowlist site, a redirect
#      hop off the allowlist (which Playwright's own origin list does not
#      cover), cloud metadata, a private address and — on the strict chat
#      endpoint — localhost are refused, while the allowlisted public domain
#      and the app (localhost, forwarded to the app container) still load;
#      the MCP server refuses a foreign Host header; Chromium's renderers run
#      in their own user namespace (OS sandbox on)
#   3  the app image carries no browser: no Chromium executable, no Playwright
#      browsers dir, no playwright / playwright-core / @playwright package
#      anywhere (global or app deps), none of Chromium's own shared libraries
set -uo pipefail

APP_IMAGE="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
COMPOSE="$REPO/install/docker-compose.yml"
PROJECT=okcbproof
CB=ok-card-browser
NET=ok-browser
NODE_IMG=node:22-bookworm-slim
PASS=0; FAIL=0
STATE="$(mktemp -d /tmp/okcbproof.XXXXXX)"

row() { printf '\n--- ROW %s: %s ---\n' "$1" "$2"; }
ok()  { PASS=$((PASS+1)); printf 'RESULT: PASS (%s)\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'RESULT: FAIL (%s)\n' "$1"; }

# The compose file interpolates the WHOLE stack, so the app's required
# settings must be present. They are CANARIES: none may reach the browser.
export OK_STATE="$STATE" OK_APP_HOME=/home/okproof OK_KEK_FILE="$STATE/kek" OK_DOCKER_PROXY_LOG_DIR="$STATE/log"
# Canary values are built at run time (never a literal NAME=value in this file),
# so the OSS publish gate's secret scanner has nothing to flag here.
canary() { printf 'canary-%s-901742' "$1"; }
for pair in CC_JWT_SECRET:jwt INTERNAL_API_SECRET:internal TEST_CRED_ENCRYPTION_KEY:testcred \
            OK_CF_ACCESS_API_TOKEN:cf OPENAI_API_KEY:openai GEMINI_API_KEY:gemini \
            SESSION_JAIL_CLAUDE_OAUTH_TOKEN:oauth SESSION_JAIL_ANTHROPIC_API_KEY:anthropic; do
  export "${pair%%:*}=$(canary "${pair#*:}")"
done
export OK_DOMAIN=example.org
CANARY_RE='canary-[a-z]+-901742'
SECRET_NAME_RE='(SECRET|TOKEN|PASSW|(^|_)KEY($|_)|APIKEY|CREDENTIAL|ENCRYPT|COOKIE|SESSION|AUTH|JWT|KEK|DSN|DATABASE_URL|_PAT$|^PAT_)'
touch "$OK_KEK_FILE"; mkdir -p "$OK_DOCKER_PROXY_LOG_DIR"

dc() { docker compose --project-name "$PROJECT" -f "$COMPOSE" "$@"; }
cleanup() {
  docker rm -f okcbproof-app >/dev/null 2>&1 || true
  dc down --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$STATE"
}
trap cleanup EXIT

# visit ENDPOINT URL → one JSON line from the MCP client (run like the app: a sibling on ok-browser)
visit() {
  docker run --rm --network "$NET" -v "$HERE:/proof:ro" "$NODE_IMG" \
    node /proof/card-browser-proof-client.mjs "http://card-browser:$1/mcp" visit "$2" 2>&1 | tail -1
}
field() { node -e 'try{const o=JSON.parse(process.argv[1]);const v=o[process.argv[2]];console.log(v===null||v===undefined?"":String(v))}catch{console.log("")}' "$1" "$2"; }
# guard PORT URL → HTTP status the guard inside the browser container answers
guard() {
  docker exec "$CB" node -e '
    const u = new URL(process.argv[2])
    const r = require("http").request({ host: "127.0.0.1", port: Number(process.argv[1]), method: "GET", path: u.href, headers: { host: u.host }, timeout: 10000 },
      (res) => { console.log(res.statusCode); res.resume() })
    r.on("timeout", () => r.destroy()); r.on("error", () => console.log("000")); r.end()' "$1" "$2" 2>/dev/null | tr -d '\r'
}

echo "=== PRECHECK ==="
if ! docker version --format '{{.Server.Version}}' 2>&1; then
  echo "BLOCKED: docker daemon not reachable. Do NOT report this proof as passing."; exit 2
fi
docker compose version || { echo "BLOCKED: docker compose missing"; exit 2; }
uname -a
sysctl kernel.unprivileged_userns_clone kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || true

# obj 904563: pull the base image via a mirror first (Docker Hub as fallback,
# both retried with backoff) so an anonymous GitHub Actions runner does not
# get 429'd by Docker Hub's token endpoint — this also leaves it tagged
# locally under its Docker Hub name, so the `docker build` below (and every
# `docker run "$NODE_IMG"` later in this script) resolves it from cache
# instead of pulling it again.
# shellcheck source=scripts/ci-pull-image.sh
source "$HERE/ci-pull-image.sh"
ci_pull_image "$NODE_IMG" || exit 1

echo "=== BUILD + START card-browser from install/docker-compose.yml ==="
dc build card-browser 2>&1 | tail -5 || { echo "BLOCKED: build failed"; exit 2; }
dc up -d card-browser 2>&1 | tail -5
# A stand-in for the app container: same network, same name the browser uses.
docker run -d --name okcbproof-app --network "$NET" --network-alias command-center "$NODE_IMG" node -e '
  const page = (t) => `<!doctype html><title>${t}</title><h1>${t}</h1>`
  const h = (q, s) => {
    if (q.url === "/out") { s.writeHead(302, { location: "http://example.com/" }); return s.end() }
    if (q.url === "/api/health") { s.writeHead(200, { "content-type": "application/json" }); return s.end("{\"ok\":true}") }
    s.writeHead(200, { "content-type": "text/html" }); s.end(page("card-browser-proof-app"))
  }
  for (const p of [3002, 5173]) require("http").createServer(h).listen(p, "0.0.0.0")' >/dev/null
for i in $(seq 1 60); do
  st=$(docker inspect -f '{{.State.Health.Status}}' "$CB" 2>/dev/null || echo missing)
  [ "$st" = healthy ] && break
  sleep 2
done
echo "card-browser health: $st"
docker logs "$CB" 2>&1 | grep '^\[card-browser\]' || true
if [ "$st" != healthy ]; then docker logs --tail 60 "$CB" 2>&1; echo "BLOCKED: card-browser never became healthy"; exit 2; fi

# ─────────────────────────────────────────────────────────────────────────────
row 1a 'environment (config + every live process) holds no secret names and no canary values'
cfg_env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CB")
proc_env=$(docker exec "$CB" sh -c 'for f in /proc/[0-9]*/environ; do tr "\0" "\n" <"$f" 2>/dev/null; done' | sort -u)
echo "config env names: $(cut -d= -f1 <<<"$cfg_env" | sort | tr '\n' ' ')"
echo "live process env names: $(cut -d= -f1 <<<"$proc_env" | sort -u | tr '\n' ' ')"
leak_names=$( { cut -d= -f1 <<<"$cfg_env"; cut -d= -f1 <<<"$proc_env"; } | grep -Ei "$SECRET_NAME_RE" | sort -u | tr '\n' ' ')
leak_vals=$( { echo "$cfg_env"; echo "$proc_env"; } | grep -Eo "$CANARY_RE" | sort -u | tr '\n' ' ')
if [ -z "$leak_names" ] && [ -z "$leak_vals" ]; then ok 'no secret names, no canary values'
else bad "secret names [${leak_names:-none}] canary values [${leak_vals:-none}]"; fi

row 1b 'no volumes, no docker socket, no secret files; only the two browser networks'
mounts=$(docker inspect -f '{{range .Mounts}}{{.Type}}:{{.Source}}->{{.Destination}} {{end}}' "$CB")
nets=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$CB")
files=$(docker exec "$CB" sh -c 'for p in /var/run/docker.sock /run/secrets /app/data /root/.claude /etc/gh /opt/operationkit; do [ -e "$p" ] && echo "$p"; done; true')
echo "mounts: [${mounts}]  networks: [${nets}]  present: [${files}]"
if [ -z "${mounts// /}" ] && [ -z "$files" ] && [ "$(tr ' ' '\n' <<<"$nets" | grep -c .)" = 2 ] \
   && grep -q 'ok-browser ' <<<"$nets " && grep -q 'ok-browser-egress' <<<"$nets" \
   && ! grep -Eq 'ok-jails|ok-docker-api|_default' <<<"$nets"; then
  ok 'nothing mounted, no socket or secret paths, networks = ok-browser + ok-browser-egress'
else
  bad 'unexpected mount, path or network'
fi

row 1c 'non-root, read-only root filesystem, no capabilities'
uid=$(docker exec "$CB" id -u | tr -d '\r')
ro=$(docker exec "$CB" sh -c 'touch /proof-write 2>&1 && echo WRITABLE || echo READONLY' | tr -d '\r' | tail -1)
cap=$(docker exec "$CB" sh -c 'grep CapEff /proc/1/status' | awk '{print $2}')
echo "uid=$uid root=$ro CapEff=$cap"
[ "$uid" != 0 ] && [ "$ro" = READONLY ] && [ "$cap" = 0000000000000000 ] && ok 'uid != 0, read-only, CapEff 0' || bad 'privilege check failed'

row 1d 'refuses to start when a secret is put in its environment (fail closed)'
out=$(timeout 60 docker run --rm -e "JWT_SECRET=$(canary jwt)" -e "GH_TOKEN=$(canary gh)" ok-card-browser:local 2>&1); rc=$?
echo "$out" | head -3
[ "$rc" -eq 2 ] && grep -q 'REFUSING to start' <<<"$out" && ok "exit $rc, refused" || bad "exit $rc, not refused"

# ─────────────────────────────────────────────────────────────────────────────
row 2a 'allowed: the app (http://localhost:5173 → forwarded to the app container) loads'
r=$(visit 8931 http://localhost:5173/); echo "$r" | cut -c1-400
[ "$(field "$r" loaded)" = true ] && [ "$(field "$r" title)" = card-browser-proof-app ] && ok 'app page loaded through the guard' || bad 'app page did not load'

row 2b 'allowed: this install'"'"'s public domain (OK_DOMAIN=example.org) loads'
r=$(visit 8931 https://example.org/); echo "$r" | cut -c1-300
[ "$(field "$r" loaded)" = true ] && [ "$(field "$r" title)" = 'Example Domain' ] && [ "$(field "$r" screenshot_bytes)" -gt 0 ] \
  && ok 'allowlisted domain loaded and screenshotted' || bad 'allowlisted domain did not load'

row 2c 'refused: a site outside the allowlist (https://example.com)'
r=$(visit 8931 https://example.com/); echo "$r" | cut -c1-300
[ "$(field "$r" loaded)" = false ] && ok 'off-allowlist site refused' || bad 'off-allowlist site loaded'

row 2d 'refused: an allowed page that REDIRECTS off the allowlist (the hop the guard must catch)'
r=$(visit 8931 http://localhost:5173/out); echo "$r" | cut -c1-400
[ "$(field "$r" loaded)" = false ] && [ "$(field "$r" http_status)" = 403 ] && ok 'redirect hop refused by the guard (403)' || bad 'redirect hop not refused'

row 2e 'refused: cloud metadata'
r=$(visit 8931 http://169.254.169.254/latest/meta-data/); echo "$r" | cut -c1-300
[ "$(field "$r" loaded)" = false ] && ok 'metadata refused' || bad 'metadata loaded'

row 2f 'refused on the strict chat endpoint: localhost (the app)'
r=$(visit 8932 http://localhost:5173/); echo "$r" | cut -c1-300
[ "$(field "$r" loaded)" = false ] && ok 'chat endpoint refused localhost' || bad 'chat endpoint loaded localhost'

row 2g 'the guards themselves: off-allowlist, metadata and private addresses → 403; allowed → 200'
c1=$(guard 3099 http://example.com/); c2=$(guard 3099 http://169.254.169.254/); c3=$(guard 3099 http://10.0.0.1/)
c4=$(guard 3097 http://127.0.0.1:3002/api/health); c5=$(guard 3099 http://127.0.0.1:3002/api/health)
echo "review guard: example.com=$c1 metadata=$c2 10.0.0.1=$c3 app=$c5; chat guard: app=$c4"
[ "$c1" = 403 ] && [ "$c2" = 403 ] && [ "$c3" = 403 ] && [ "$c4" = 403 ] && [ "$c5" = 200 ] && ok 'guards decide as the policy says' || bad 'a guard decision was wrong'

row 2h 'the MCP server refuses a foreign Host header (DNS rebinding)'
# node:http, not fetch: fetch silently drops a caller-set Host header, which
# would test nothing. A control request with the right Host must NOT be 403.
codes=$(docker run --rm --network "$NET" "$NODE_IMG" node -e '
  const http = require("http")
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "proof", version: "1" } } })
  const ask = (host) => new Promise((res) => {
    const r = http.request({ host: "card-browser", port: 8931, path: "/mcp", method: "POST",
      headers: { host, "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(body) } },
      (resp) => { resp.resume(); res(resp.statusCode) })
    r.on("error", () => res("000")); r.end(body)
  })
  ;(async () => console.log(await ask("evil.example"), await ask("card-browser:8931")))()' 2>/dev/null | tail -1)
foreign=${codes%% *}; control=${codes##* }
echo "status with Host: evil.example → $foreign; with Host: card-browser:8931 → $control"
if [ "$foreign" = 403 ] && [ -n "$control" ] && [ "$control" != 403 ] && [ "$control" != 000 ]; then ok 'foreign Host refused (403), own Host served'
else bad "foreign Host answered $foreign, own Host answered $control"; fi

row 2i 'OS sandbox on: live renderers run in their own user namespace'
docker run --rm --network "$NET" -v "$HERE:/proof:ro" "$NODE_IMG" \
  node /proof/card-browser-proof-client.mjs http://card-browser:8931/mcp hold http://localhost:5173/ 12 >/tmp/okcbproof-hold.json 2>&1 &
hold_pid=$!
sleep 7
ns=$(docker exec "$CB" sh -c '
  bu=$(readlink /proc/self/ns/user); bp=$(readlink /proc/self/ns/pid)
  for d in /proc/[0-9]*; do
    a=$(tr "\0" " " <"$d/cmdline" 2>/dev/null) || continue
    case "${a%% *}" in */chrome) ;; *) continue ;; esac
    case " $a" in *" --type=renderer "*) ;; *) continue ;; esac
    u=$(readlink "$d/ns/user" 2>/dev/null); p=$(readlink "$d/ns/pid" 2>/dev/null)
    if [ -n "$u$p" ] && { [ "$u" != "$bu" ] || [ "$p" != "$bp" ]; }; then echo "renderer ${d#/proc/} ISOLATED"
    else echo "renderer ${d#/proc/} SHARED user=$u pid=$p"; fi
  done' 2>/dev/null)
wait "$hold_pid" || true
echo "${ns:-no renderer seen}"
mcp_args=$(docker exec "$CB" sh -c 'for f in /proc/[0-9]*/cmdline; do tr "\0" " " <"$f"; echo; done 2>/dev/null' | grep '@playwright/mcp/cli.js' | head -2)
echo "$mcp_args" | grep -o -- '--no-sandbox\|--sandbox' | sort | uniq -c
if grep -q ISOLATED <<<"$ns" && ! grep -q SHARED <<<"$ns" && ! grep -q -- '--no-sandbox' <<<"$mcp_args"; then
  ok 'renderers sandboxed in their own namespaces'
else
  bad 'renderers not sandboxed (or none seen)'
fi

# ─────────────────────────────────────────────────────────────────────────────
row 3 'the app image carries no browser'
if [ -z "$APP_IMAGE" ]; then
  echo "SKIPPED: no app image given (the workflow builds and passes it)"; bad 'row 3 not run'
elif ! docker image inspect "$APP_IMAGE" >/dev/null 2>&1; then
  bad "app image $APP_IMAGE not built"
else
  out=$(docker run --rm --network none --entrypoint sh "$APP_IMAGE" -c '
    echo "PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-unset}"
    ls -d /usr/local/share/playwright /ms-playwright 2>/dev/null | sed "s/^/browsers-dir: /"
    for p in playwright @playwright/mcp @playwright/test; do [ -e "/usr/local/lib/node_modules/$p" ] && echo "global-npm: $p"; done
    # Browser EXECUTABLES and Playwright browser dirs only (a data file such as
    # electron-to-chromium or an AppArmor abstraction named after Chromium is
    # not a browser).
    find / -xdev -type f -perm -u+x \( -name chrome -o -name chromium -o -name chromium-browser -o -name headless_shell -o -name chrome_sandbox -o -name chrome-sandbox \) 2>/dev/null | sed "s/^/binary: /"
    find / -xdev -type d \( -name "chromium-[0-9]*" -o -name "chromium_headless_shell-[0-9]*" \) 2>/dev/null | sed "s/^/browsers-dir: /"
    # Any Playwright driver package anywhere (app deps included), not just global.
    find / -xdev -type d -path "*/node_modules/*" \( -name playwright -o -name playwright-core -o -name "@playwright" \) 2>/dev/null | sed "s/^/npm-package: /"
    for l in libgbm.so.1 libasound.so.2 libatk-bridge-2.0.so.0 libXcomposite.so.1 libxkbcommon.so.0 libatspi.so.0; do
      ldconfig -p | grep -q " $l " && echo "chromium-lib: $l"
    done
    true' 2>&1)
  echo "$out"
  if [ "$(grep -c . <<<"$out")" = 1 ] && grep -q '^PLAYWRIGHT_BROWSERS_PATH=unset$' <<<"$out"; then
    ok "no Chromium, no Playwright, no browser libraries in $APP_IMAGE"
  else
    bad "browser bits still in $APP_IMAGE"
  fi
fi

echo
echo "=== SUMMARY: PASS=$PASS FAIL=$FAIL ==="
[ "$FAIL" -eq 0 ]
