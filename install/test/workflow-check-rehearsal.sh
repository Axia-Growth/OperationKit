#!/usr/bin/env bash
# install/test/workflow-check-rehearsal.sh — run install/workflow-check.sh for
# real against a throw-away copy of the app (obj 901745, public issue #146).
#
# The command itself is unmodified. It talks to http://127.0.0.1:3002 and runs
# `docker exec command-center …`, so this wrapper gives it:
#   * a PRIVATE network namespace, where 127.0.0.1:3002 is the rehearsal app and
#     can never be a live install (and a live install can never be reached);
#   * uid 0 inside that namespace (the command requires root);
#   * a `docker` stand-in (install/test/rehearsal-bin/docker) that runs the
#     helper scripts against the rehearsal's own temp database.
# The app is the real server (src/index.ts) with the real poller routing; only
# the AI worker and reviewer turns are scripted (no Claude seat here). See
# app/server/src/scripts/install-workflow-check.rehearsal.ts.
#
# Needs: unprivileged user namespaces (`unshare -rn`), or sudo; python3; jq;
# app/node_modules installed. Logs of each run land in $OKWF_REHEARSAL_OUT
# (default: a temp folder, printed at the end).
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
OUT=${OKWF_REHEARSAL_OUT:-$(mktemp -d)}
export OKWF_REHEARSAL_OUT=$OUT

inner=$(cat <<'INNER'
set -euo pipefail
# Bring loopback up in the fresh namespace (no `ip` needed).
python3 - <<'PY'
import socket, fcntl, struct
s = socket.socket()
ifr = fcntl.ioctl(s, 0x8913, struct.pack('16sH14s', b'lo', 0, b'\0' * 14))
flags = struct.unpack('16sH14s', ifr)[1]
fcntl.ioctl(s, 0x8914, struct.pack('16sH14s', b'lo', flags | 1, b'\0' * 14))
PY
cd "$ROOT/app/server"
OKWF_REHEARSAL=1 "$ROOT/app/node_modules/.bin/vitest" run --config vitest.rehearsal.config.ts
INNER
)

if unshare -rn true 2>/dev/null; then
  ROOT=$ROOT unshare -rn bash -c "$inner"
else
  sudo -E env "PATH=$PATH" ROOT="$ROOT" OKWF_REHEARSAL_OUT="$OUT" unshare -n bash -c "$inner"
fi
echo "workflow-check rehearsal: logs in $OUT"
