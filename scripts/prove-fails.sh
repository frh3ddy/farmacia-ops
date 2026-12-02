#!/usr/bin/env bash
# Prove a test catches its fix: put the old version of the changed source file(s)
# back, run the spec, expect it to FAIL, then restore the working copy exactly.
#
#   npm run prove -- <spec> <source> [<source>...]
#   REF=main npm run prove -- apps/api/src/x.pg.spec.ts apps/api/src/x.service.ts
#
# Paths are relative to the repo root. REF (default HEAD) is the "before" version.
# Exit 0 = proved (the spec failed without the change); 1 = NOT proved (it passed);
# 2 = BASELINE FAILS (the spec doesn't pass on the current code, e.g. db down, bad path).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

[ $# -ge 2 ] || { echo "usage: npm run prove -- <spec> <source>..."; exit 2; }
spec=$1; shift
ref=${REF:-HEAD}
ws=$(echo "$spec" | cut -d/ -f1-2)            # e.g. apps/api
[ -f "$ws/package.json" ] || { echo "spec must live under apps/<workspace>/"; exit 2; }

runner="npx vitest run"
grep -q '"jest"' "$ws/package.json" && ! grep -q '"vitest"' "$ws/package.json" && runner="npx jest"
run_spec() { set +e; out=$(cd "$ws" && $runner "${spec#"$ws"/}" 2>&1); code=$?; set -e; }

# A failure only proves something if the spec passes on the current code first.
run_spec
if [ $code -ne 0 ]; then
  echo "$out" | tail -25
  echo "BASELINE FAILS: $spec doesn't pass on the current code; nothing reverted"; exit 2
fi

backup=$(mktemp -d)
before=$(git diff -- "$@" | shasum)
restore() {
  for f in "$@"; do cp "$backup/$(echo "$f" | tr / _)" "$f"; done
  [ "$(git diff -- "$@" | shasum)" = "$before" ] || { echo "RESTORE MISMATCH — check git diff"; exit 3; }
}
for f in "$@"; do cp "$f" "$backup/$(echo "$f" | tr / _)"; done
trap 'restore "$@"' EXIT

for f in "$@"; do git show "$ref:$f" > "$f"; done

run_spec
echo "$out" | grep -E "Tests |^Tests:|×|✕" | head -15

if [ $code -ne 0 ]; then echo "PROVED: fails with $ref's $*"; exit 0; fi
echo "NOT PROVED: passes with $ref's $*"; exit 1
