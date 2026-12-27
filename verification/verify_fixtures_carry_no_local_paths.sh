#!/usr/bin/env bash
# verify_fixtures_carry_no_local_paths — no committed fixture names a local path or a local host.
#
# The fixtures under replay/fixtures are committed to a public repository. A path such as
# /home/<user>/..., C:\Users\<user>\... or ~/..., or a LAN host such as <name>.home.arpa, names the
# machine and the person a capture was taken on. One fixture did, until the replay's writer
# recorded a local body file by its sha256 instead of its path.
#
# The scan is verification/scan_local_paths.py (what it looks for is in its header). Upstream's own
# build paths (/home/aztec-dev/...) inside the decode of a PUBLISHED container are public data, and
# that one fixture is allowed them; nothing else is.
#
# ARMS
#   1. every fixture is read, parsed and scanned, and none carries a local path or host;
#   2. control: a fixture copy with one injected string of each kind (an absolute path, a Windows
#      path, ~/, ../, a .home.arpa and a .local host, file://host) is found, every one, while an
#      https URL and the '/home/' inside a base64 run are not;
#   3. control: a fixture copy that does not parse makes the scan FAIL (exit 3), never pass.
#
# MUTATION (--mutate): a copy of the scanner that ignores a parse failure; arm 3 must go RED.
#
# No mocks: the real scanner over the real fixtures, and copies of them under $TMPDIR.
#
# Run: just verify-fixtures-no-local-paths

TEST_NAME="verify_fixtures_carry_no_local_paths"
MUTATE=0
[ "${1:-}" = "--mutate" ] && { MUTATE=1; TEST_NAME="$TEST_NAME --mutate"; }
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

FIXTURES="$REPO_ROOT/replay/fixtures"
SCANNER="$VERIFY_DIR/scan_local_paths.py"
command -v python3 >/dev/null 2>&1 || die "python3 is required: without it the scan cannot run, and a scan that did not run is not a pass"
assert_file "the scanner exists" "$SCANNER"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/no-local-paths.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

if [ "$MUTATE" = 1 ]; then
  # The scanner with its parse-failure exit replaced by "carry on": a broken file then reads clean.
  python3 - "$SCANNER" "$WORK/scan_mutant.py" <<'PY'
import sys
src = open(sys.argv[1]).read()
needle = "                print(f'scan_local_paths: {f} does not parse as JSON: {e}', file=sys.stderr)\n                return 3\n"
assert src.count(needle) == 1, 'the parse-failure exit is not exactly once in the scanner'
open(sys.argv[2], 'w').write(src.replace(needle, "                pass\n"))
PY
  SCANNER="$WORK/scan_mutant.py"
fi

scan() { python3 "$SCANNER" "$@"; }

if [ "$MUTATE" = 0 ]; then
  # ---------------------------------------------------------------------------
  echo "== 1. the fixtures"
  # ---------------------------------------------------------------------------
  n=0
  for f in "$FIXTURES"/*.json; do
    allow=()
    [ "$(basename "$f")" = "published_snapshot_step_positions.json" ] && allow=(--allow /home/aztec-dev/)
    out="$(scan "${allow[@]}" "$f" 2>&1)"; rc=$?
    assert_eq "$(basename "$f") is read, parsed and scanned" "0" "$rc"
    assert_eq "…and carries no local path or host" "" "$out"
    n=$((n + 1))
  done
  assert_true "the scan covered the fixtures (at least ten)" test "$n" -ge 10

  # ---------------------------------------------------------------------------
  echo "== 2. control: every kind injected is found"
  # ---------------------------------------------------------------------------
  INJ="$WORK/injected.json"
  python3 - "$FIXTURES/testnet_settled_tx.json" "$INJ" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d['injected'] = ['/home/someone/body.bin', 'C:\\Users\\someone\\body.bin', '~/body.bin', '../outside/body.bin',
                 'nas.home.arpa', 'printer.local', 'file://nas/share/body.bin',
                 'https://example.org/not-a-path', 'QUJD/home/xyz']
json.dump(d, open(sys.argv[2], 'w'))
PY
  out="$(scan "$INJ" 2>&1)"; rc=$?
  assert_eq "the injected copy is scanned" "0" "$rc"
  for want in '/home/someone/body.bin' 'C:\\Users\\someone\\body.bin' '~/body.bin' '../outside/body.bin' \
              'nas.home.arpa' 'printer.local' 'file://nas/share/body.bin'; do
    assert_true "…and $want is found" str_has_line "$(printf '%s\n' "$out" | sed "s|^$INJ: ||")" "$want"
  done
  assert_eq "…and nothing else (the https URL and the base64 run are not paths)" "7" \
    "$(printf '%s\n' "$out" | grep -c .)"
fi

# ---------------------------------------------------------------------------
echo "== 3. control: a file that does not parse fails the scan"
# ---------------------------------------------------------------------------
BROKEN="$WORK/broken.json"
head -c 200 "$FIXTURES/testnet_settled_tx.json" >"$BROKEN"
scan "$BROKEN" >/dev/null 2>&1; rc=$?
if [ "$MUTATE" = 0 ]; then
  assert_eq "a fixture that does not parse makes the scan fail (exit 3), never pass" "3" "$rc"
else
  assert_true "mutation (a parse failure ignored) turns arm 3 red: the broken file now scans clean" test "$rc" = 0
fi

finish
