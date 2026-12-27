#!/usr/bin/env bash
# test_replay_bundle_paths_are_installed — every package path replay/tools/build_browser_bundle.mjs
# spells out names a package replay actually installs.
#
# THE DEFECT. replay/ moved onto @aztec-labs/* 6.0.0, and three literal paths in the browser bundle
# script kept the old scope: the precondition `node_modules/@aztec/stdlib` and the two alias targets
# `node_modules/@aztec/foundation/dest/curves/bn254/index.js` and `.../serialize/index.js`. Nothing
# under replay/ installs @aztec/*, so the script refused to start, reporting "replay's @aztec
# packages are not installed" after a successful `npm ci`. It failed closed, which is why nothing
# noticed. artifact_sources.mjs had the same split between a package's name and its path, and fixed
# it by deriving the path from one constant; this test keeps the bundle script's paths honest the
# same way, against the one list that decides what replay installs.
#
# WHAT IS ASSERTED: each `path.join(REPLAY, 'node_modules/<package>/...')` literal in the script
# names a package that replay/package-lock.json installs (`node_modules/<package>` is a key of its
# `packages`), and, when replay/node_modules is present, the file itself exists. Read from the
# script's text, so a path added later is held to the same rule without editing this test.
#
# NEGATIVE CONTROL (--mutate): a copy of the script with one path put back on the old scope must
# make the test fail. Light: no install, no build, no network.
#
# Run: just test-replay-bundle-paths   (the recipe also runs --mutate)
# Usage: test_replay_bundle_paths_are_installed.sh [--mutate | --script <path>]
set -uo pipefail
TEST_NAME="test_replay_bundle_paths_are_installed"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SCRIPT="$REPO_ROOT/replay/tools/build_browser_bundle.mjs"
LOCK="$REPO_ROOT/replay/package-lock.json"
[ "${1:-}" = "--script" ] && SCRIPT="${2:?--script needs a path}"
command -v python3 >/dev/null 2>&1 || die "python3 is required"
[ -f "$SCRIPT" ] || die "no bundle script at $SCRIPT"
[ -f "$LOCK" ] || die "no replay/package-lock.json at $LOCK"

if [ "${1:-}" = "--mutate" ]; then
  SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/bundle-paths.XXXXXX")"; trap 'rm -rf "$SCRATCH"' EXIT
  echo "== NEGATIVE CONTROL: the old @aztec/ scope put back must fail"
  if bash "${BASH_SOURCE[0]}" >"$SCRATCH/base.out" 2>&1; then pass "the unmutated test passes"; else fail "the unmutated test FAILS, so the control proves nothing"; fi
  sed 's#node_modules/@aztec-labs/foundation/dest/serialize#node_modules/@aztec/foundation/dest/serialize#' "$SCRIPT" >"$SCRATCH/old.mjs"
  cmp -s "$SCRIPT" "$SCRATCH/old.mjs" && die "the mutation changed nothing: the serialize alias path is not in the script"
  if bash "${BASH_SOURCE[0]}" --script "$SCRATCH/old.mjs" >"$SCRATCH/old.out" 2>&1; then
    fail "the script with an @aztec/ path still PASSES"
  else
    pass "the script with an @aztec/ path fails"
  fi
  finish
  exit
fi

REPORT="$(python3 - "$SCRIPT" "$LOCK" "$REPO_ROOT/replay/node_modules" <<'PY'
import json, os, re, sys
script, lock, nm = sys.argv[1:]
text = open(script, encoding="utf-8").read()
paths = re.findall(r"path\.join\(\s*REPLAY\s*,\s*'node_modules/([^']+)'\s*\)", text)
installed = set(json.load(open(lock, encoding="utf-8"))["packages"])
print("COUNT", len(paths))
for p in paths:
    parts = p.split("/")
    pkg = "/".join(parts[:2]) if parts[0].startswith("@") else parts[0]
    in_lock = ("node_modules/" + pkg) in installed
    on_disk = os.path.exists(os.path.join(nm, p)) if os.path.isdir(nm) else None
    print("PATH", p, "lock=%s" % in_lock, "disk=%s" % on_disk)
PY
)" || die "could not read $SCRIPT and $LOCK"

N="$(printf '%s\n' "$REPORT" | sed -n 's/^COUNT //p')"
assert_ge "the script spells out replay package paths to check" 3 "${N:-0}"
while read -r _ p lock disk; do
  assert_eq "node_modules/$p names a package replay/package-lock.json installs" "lock=True" "$lock"
  [ "$disk" = "disk=None" ] || assert_eq "…and it exists in replay/node_modules" "disk=True" "$disk"
done < <(printf '%s\n' "$REPORT" | grep '^PATH ')

finish
