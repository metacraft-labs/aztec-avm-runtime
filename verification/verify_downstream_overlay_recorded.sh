#!/usr/bin/env bash
# verify_downstream_overlay_recorded — the module's downstream patches are recorded in the carry ledger.
#
# The published module carries seven patches of ours under verification/ (m7, m8, m9, m12 and the
# L1-to-L2 overlay l7-v6/0001-0003), applied by the publish anchor (pins.json
# anchors.cpp_v6_publish), which pins each one's sha256. They are
# downstream by design and never filed upstream, so they are not in the carry set; they are listed
# in carry/series.json `downstream_overlay` and rendered into CARRY-LEDGER.md. This holds those three
# places to each other.
#
# ARMS
#   1. every anchor patch under verification/ is listed, with the anchor's sha256, and every
#      listed patch is an anchor patch whose file on disk has that sha256 (both directions, so the
#      list can neither miss a patch nor outlive one);
#   2. CARRY-LEDGER.md carries a row for each listed patch;
#   3. control: a copy of the list with one entry dropped, and a copy with one sha256 changed, are
#      each reported, so arm 1 can go red.
#
# MUTATION (--mutate): arm 1 compares against the doctored copy with an entry dropped; it must go RED.
#
# No mocks: the real manifest, anchor and patch files; doctored copies go under $TMPDIR.
#
# Run: just verify-carry-ledger

TEST_NAME="verify_downstream_overlay_recorded"
MUTATE=0
[ "${1:-}" = "--mutate" ] && { MUTATE=1; TEST_NAME="$TEST_NAME --mutate"; }
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SERIES="$REPO_ROOT/carry/series.json"
PINS="$REPO_ROOT/pins.json"
LEDGER="$REPO_ROOT/CARRY-LEDGER.md"
command -v python3 >/dev/null 2>&1 || die "python3 is required: a comparison that did not run is not a pass"
assert_file "the carry set manifest exists" "$SERIES"
assert_file "the pins exist" "$PINS"
assert_file "the ledger exists" "$LEDGER"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/overlay-recorded.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Prints one line per disagreement between a series file and the anchor; nothing when they agree.
# Exit 3 when either file cannot be read, so a broken input never reads as agreement.
compare() {
  python3 - "$1" "$PINS" "$REPO_ROOT" <<'PY'
import hashlib, json, os, sys
try:
    series = json.load(open(sys.argv[1]))
    anchor = json.load(open(sys.argv[2]))["anchors"]["cpp_v6_publish"]["patches"]
except (OSError, ValueError, KeyError) as e:
    print("cannot read the inputs: %s" % e, file=sys.stderr); sys.exit(3)
root = sys.argv[3]
want = {p["path"]: p["sha256"] for p in anchor if p["path"].startswith("verification/")}
have = {o["path"]: o["sha256"] for o in series.get("downstream_overlay", {}).get("patches", [])}
for path in sorted(want):
    if path not in have:
        print("not listed: %s" % path)
    elif have[path] != want[path]:
        print("sha256 differs from the anchor: %s" % path)
for path in sorted(have):
    if path not in want:
        print("listed but not an anchor patch: %s" % path)
        continue
    f = os.path.join(root, path)
    if not os.path.isfile(f):
        print("listed but absent on disk: %s" % path)
    elif hashlib.sha256(open(f, "rb").read()).hexdigest() != have[path]:
        print("file on disk differs from its listed sha256: %s" % path)
if not want:
    print("the anchor has no patch under verification/")
PY
}

DROPPED="$WORK/series-dropped.json"
CHANGED="$WORK/series-changed.json"
python3 - "$SERIES" "$DROPPED" "$CHANGED" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["downstream_overlay"]["patches"] = d["downstream_overlay"]["patches"][1:]
json.dump(d, open(sys.argv[2], "w"))
d = json.load(open(sys.argv[1]))
d["downstream_overlay"]["patches"][0]["sha256"] = "0" * 64
json.dump(d, open(sys.argv[3], "w"))
PY

# ---------------------------------------------------------------------------
echo "== 1. the list agrees with the anchor and the files"
# ---------------------------------------------------------------------------
subject="$SERIES"
[ "$MUTATE" = 1 ] && subject="$DROPPED"
out="$(compare "$subject" 2>&1)"; rc=$?
if [ "$MUTATE" = 0 ]; then
  assert_eq "the comparison ran" "0" "$rc"
  assert_eq "every downstream anchor patch is listed with the anchor's sha256, and nothing else is" "" "$out"
  n="$(python3 -c 'import json,sys;print(len(json.load(open(sys.argv[1]))["downstream_overlay"]["patches"]))' "$SERIES")"
  assert_eq "…and there are seven, so the arm compared something" "7" "$n"
else
  assert_true "mutation (an entry dropped) turns arm 1 red: the comparison reports a patch not listed" \
    str_has_sub "$out" "not listed: verification/"
fi

if [ "$MUTATE" = 0 ]; then
  # -------------------------------------------------------------------------
  echo "== 2. the ledger carries a row for each"
  # -------------------------------------------------------------------------
  while IFS= read -r path; do
    assert_true "CARRY-LEDGER.md has a row for $(basename "$path")" grep -qF "| \`$path\` |" "$LEDGER"
  done < <(python3 -c 'import json,sys;[print(o["path"]) for o in json.load(open(sys.argv[1]))["downstream_overlay"]["patches"]]' "$SERIES")

  # -------------------------------------------------------------------------
  echo "== 3. control: a dropped entry and a changed sha256 are each reported"
  # -------------------------------------------------------------------------
  out="$(compare "$DROPPED" 2>&1)"
  assert_true "a list with an entry dropped is reported" str_has_sub "$out" "not listed: verification/"
  out="$(compare "$CHANGED" 2>&1)"
  assert_true "a list with a sha256 changed is reported" str_has_sub "$out" "sha256 differs from the anchor"
fi

finish
