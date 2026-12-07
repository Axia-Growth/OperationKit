#!/bin/bash
# Reviewer test tooling (obj 902428). Copied next to an AI reviewer's wrapper by
# spawnInTmux and exported as $CC_REVIEWER_TEST_TOOLING; see reviewer-test-tooling.ts.
#
#   bash "$CC_REVIEWER_TEST_TOOLING" [repo dir]      (default: the current dir)
#
# Installs the repo's test / typecheck runners at the versions its LOCKFILE pins,
# into the checkout the reviewer grades, so `npm test` / `npx --no-install vitest`
# run the locked runner. A bare `npx vitest` in a folder with no node_modules
# FETCHES whatever version the registry has (#902416 got vitest@5.1.2 while the
# lockfile pins 5.1.0) — this script never does that.
#
# Every lockfile up to two folders deep that sits beside a package.json is
# installed once: package-lock.json / npm-shrinkwrap.json (npm ci), pnpm-lock.yaml
# (pnpm --frozen-lockfile), yarn.lock (yarn --frozen-lockfile / --immutable).
# Idempotent: a folder whose node_modules was installed after the lockfile last
# changed is left alone. A node_modules that is a SYMLINK (a shared install) is
# never touched. Exit 0 = every lockfile installed or already installed.
set -u

ROOT="${1:-$PWD}"
cd "$ROOT" 2>/dev/null || { echo "[test-tooling] cannot enter $ROOT"; exit 2; }
LIMIT="${CC_REVIEWER_TEST_TOOLING_TIMEOUT:-900}"

run() {
  if command -v timeout >/dev/null 2>&1; then timeout "$LIMIT" "$@"; else "$@"; fi
}

# Which runners are in node_modules/.bin, at which version, and what the lockfile pins.
report() {
  (cd "$1" && node -e '
    const fs = require("fs")
    const dir = process.argv[1]
    const bins = { vitest: "vitest", jest: "jest", tsc: "typescript", mocha: "mocha", playwright: "@playwright/test" }
    let locked = {}
    try { locked = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages || {} } catch {}
    let any = false
    for (const [bin, pkg] of Object.entries(bins)) {
      if (!fs.existsSync("node_modules/.bin/" + bin)) continue
      any = true
      let v = "?"
      try { v = JSON.parse(fs.readFileSync("node_modules/" + pkg + "/package.json", "utf8")).version } catch {}
      const entry = locked["node_modules/" + pkg] || {}
      const pin = entry.version || (entry.link ? (locked[entry.resolved] || {}).version : undefined)
      console.log("[test-tooling] " + dir + ": " + bin + " " + v + (pin ? " (lockfile pins " + pin + (pin === v ? ")" : ", MISMATCH)") : ""))
    }
    if (!any) console.log("[test-tooling] " + dir + ": no test runner in node_modules/.bin")
  ' "$1") 2>/dev/null || echo "[test-tooling] $1: could not list runners (node missing?)"
}

# npm ci ran with --ignore-scripts: build each package that has its own install
# step one by one, so one that cannot compile here (no C++ toolchain) does not
# stop the others (better-sqlite3 downloads a prebuilt binary; node-pty may not).
rebuild_each() {
  local names
  names=$(node -e '
    const fs = require("fs"), path = require("path")
    const out = []
    const look = d => { try {
      const p = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8"))
      const s = p.scripts || {}
      if (s.preinstall || s.install || s.postinstall || fs.existsSync(path.join(d, "binding.gyp"))) out.push(p.name)
    } catch {} }
    let top = []
    try { top = fs.readdirSync("node_modules") } catch {}
    for (const n of top) {
      if (n.startsWith(".")) continue
      if (n.startsWith("@")) { try { for (const m of fs.readdirSync(path.join("node_modules", n))) look(path.join("node_modules", n, m)) } catch {} }
      else look(path.join("node_modules", n))
    }
    console.log(out.filter(Boolean).join("\n"))
  ' 2>/dev/null)
  local name
  for name in $names; do
    run npm rebuild "$name" --loglevel=error >/dev/null 2>&1 \
      || echo "[test-tooling] $PWD: $name did not build here (tests that load it may not run)"
  done
}

install_npm() {
  if run npm ci --include=dev --no-audit --no-fund --loglevel=error; then return 0; fi
  echo "[test-tooling] $PWD: npm ci failed; retrying without install scripts, then building native modules one by one"
  run npm ci --include=dev --no-audit --no-fund --loglevel=error --ignore-scripts || return 1
  rebuild_each
  return 0
}

found=0
failed=0
done_dirs=" "
while IFS= read -r lock; do
  dir=$(dirname "$lock")
  base=$(basename "$lock")
  [ -f "$dir/package.json" ] || continue
  case "$done_dirs" in *" $dir "*) continue ;; esac
  done_dirs="$done_dirs$dir "
  found=1
  if [ -L "$dir/node_modules" ]; then
    echo "[test-tooling] $dir: node_modules is a symlink (a shared install), left alone"
    report "$dir"
    continue
  fi
  case "$base" in
    pnpm-lock.yaml) marker="$dir/node_modules/.modules.yaml" ;;
    yarn.lock) marker="$dir/node_modules/.yarn-integrity"; [ -e "$dir/node_modules/.yarn-state.yml" ] && marker="$dir/node_modules/.yarn-state.yml" ;;
    *) marker="$dir/node_modules/.package-lock.json" ;;
  esac
  if [ -e "$marker" ] && [ ! "$lock" -nt "$marker" ]; then
    echo "[test-tooling] $dir: already installed from $base"
    report "$dir"
    continue
  fi
  echo "[test-tooling] $dir: installing from $base"
  case "$base" in
    package-lock.json|npm-shrinkwrap.json)
      (cd "$dir" && install_npm) || { failed=1; echo "[test-tooling] $dir: install FAILED"; } ;;
    pnpm-lock.yaml)
      if command -v pnpm >/dev/null 2>&1; then (cd "$dir" && run pnpm install --frozen-lockfile) || failed=1
      elif command -v corepack >/dev/null 2>&1; then (cd "$dir" && run corepack pnpm install --frozen-lockfile) || failed=1
      else echo "[test-tooling] $dir: pnpm is not installed here"; failed=1; fi ;;
    yarn.lock)
      if command -v yarn >/dev/null 2>&1; then
        (cd "$dir" && { run yarn install --frozen-lockfile || run yarn install --immutable; }) || failed=1
      else echo "[test-tooling] $dir: yarn is not installed here"; failed=1; fi ;;
  esac
  report "$dir"
done < <(find . -maxdepth 3 \( -name node_modules -o -name .git \) -prune -o -type f \
  \( -name package-lock.json -o -name npm-shrinkwrap.json -o -name pnpm-lock.yaml -o -name yarn.lock \) -print | sort)

if [ "$found" = 0 ]; then
  echo "[test-tooling] no JavaScript lockfile beside a package.json under $PWD (nothing to install)"
  exit 0
fi
echo "[test-tooling] done. Run tests from the package folder with the repo's own scripts (npm test, npm run typecheck) or npx --no-install <runner>; a bare npx fetches a floating version."
exit "$failed"
