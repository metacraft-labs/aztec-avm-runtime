#!/usr/bin/env bash
# verify_no_hardcoded_patch_series_path — the patch-series repository is found in one place only.
#
# The repository holding upstream-bugs/ was renamed from codetracer-specs to codetracer-pm, and
# every script that joined a path onto the old name read an absent checkout as an empty one.
# verification/lib_patch_series.sh and tools/patch_series.py now decide where it is. This fails
# when a code line anywhere else joins a path onto the old name again.
#
# WHAT IS FLAGGED: a non-comment line in a tracked *.sh, *.bash, *.py, *.mjs, *.js, *.ts, *.nix
# or Justfile in which a path component is joined onto the old name (`$X/<old>`, `ROOT / "<old>"`).
# Comments that mention the old name for history are not flagged, nor is prose that names it
# without joining a path. .github/ is not scanned: its workflows clone the repository under the
# old name, and a change there goes through the repository's workflow-change review.
#
# ALLOWED, each an exact line that must still exist (so the list cannot outlive what it excuses):
# the M16 test, which mirrors the workflow's clone step and tests the old name as a symlink, and
# the fallback-trigger locator, which deliberately searches under both names.
#
# ARMS
#   1. the tree has no flagged line outside the allowed ones, and every allowed line is present;
#   2. control: a scratch tree with one shell and one Python hard-coded path, and one comment, is
#      scanned: exactly the two code lines are flagged;
#   3. the resolvers themselves name the old name only as a candidate, never as a joined path.
#
# MUTATION (--mutate): a scanner that treats every line as a comment; arm 2 must go RED.
#
# No mocks: the real tracked files; the control tree is a scratch directory under $TMPDIR.
#
# Run: just verify-no-hardcoded-patch-series-path

TEST_NAME="verify_no_hardcoded_patch_series_path"
MUTATE=0
[ "${1:-}" = "--mutate" ] && { MUTATE=1; TEST_NAME="$TEST_NAME --mutate"; }
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
command -v python3 >/dev/null 2>&1 || die "python3 is required: a scan that did not run is not a pass"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/patch-series-path.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# The scanner: prints `<file>:<line>: <text>` per flagged line under the root it is given, then a
# line `ALLOWED-MISSING <entry>` per allowed line not found. Exit 3 when a file cannot be read.
cat >"$WORK/scan.py" <<'PY'
import os, re, subprocess, sys
root, mutate = sys.argv[1], sys.argv[2] == "1"
OLD = "codetracer" + "-specs"          # spelled in two halves so this scanner does not flag itself
JOINED = re.compile(r"[A-Za-z0-9_}\)\]]\s*/\s*[\"']?" + re.escape(OLD) + r"\b")
COMMENT = re.compile(r"^\s*(#|//|\*|/\*)")
EXTS = (".sh", ".bash", ".py", ".mjs", ".js", ".ts", ".nix")
ALLOWED = {
    "verification/test_m16_workflow_admits_canonical_milestone.sh": [
        'CLONE_REPO="metacraft-labs/' + OLD + '"',
        'ln -s codetracer-pm "$L/' + OLD + '"',
    ],
    "verification/verify_fallback_triggers_recorded_and_evaluated.sh": [
        '"$WORKSPACE_ROOT/' + OLD + '/milestones/Aztec-AVM-Runtime.milestones.org"',
    ],
}
if os.path.isdir(os.path.join(root, ".git")) or os.path.isfile(os.path.join(root, ".git")):
    files = subprocess.run(["git", "-C", root, "ls-files"], capture_output=True, text=True, check=True).stdout.split("\n")
else:
    files = [os.path.relpath(os.path.join(d, f), root) for d, _, fs in os.walk(root) for f in fs]
seen = {k: set() for k in ALLOWED}
for rel in sorted(f for f in files if f):
    if rel.startswith(".github/") or "/node_modules/" in rel or rel.startswith("node_modules/"):
        continue
    if not (rel.endswith(EXTS) or os.path.basename(rel) == "Justfile"):
        continue
    try:
        lines = open(os.path.join(root, rel), encoding="utf-8").read().split("\n")
    except (OSError, UnicodeDecodeError) as e:
        print(f"cannot read {rel}: {e}", file=sys.stderr); sys.exit(3)
    for n, line in enumerate(lines, 1):
        if mutate or COMMENT.match(line) or not JOINED.search(line):
            continue
        hit = [a for a in ALLOWED.get(rel, []) if line.strip() == a]
        if hit:
            seen[rel].add(hit[0]); continue
        print(f"{rel}:{n}: {line.strip()}")
if os.path.isdir(os.path.join(root, ".git")) or os.path.isfile(os.path.join(root, ".git")):
    for rel, entries in ALLOWED.items():
        for a in entries:
            if a not in seen[rel] and not mutate:
                print(f"ALLOWED-MISSING {rel}: {a}")
PY

scan() { python3 "$WORK/scan.py" "$1" "$MUTATE"; }

if [ "$MUTATE" = 0 ]; then
  # ---------------------------------------------------------------------------
  echo "== 1. the tree"
  # ---------------------------------------------------------------------------
  out="$(scan "$REPO_ROOT" 2>&1)"; rc=$?
  assert_eq "the scan read every tracked file" "0" "$rc"
  assert_eq "no line outside the resolvers joins a path onto the old name, and every allowed line still exists" "" "$out"
fi

# ---------------------------------------------------------------------------
echo "== 2. control: a scratch tree with two hard-coded paths and a comment"
# ---------------------------------------------------------------------------
OLD="codetracer""-specs"
mkdir -p "$WORK/ctl/verification" "$WORK/ctl/tools"
printf 'X="$WORKSPACE_ROOT/%s/upstream-bugs"\n' "$OLD" >"$WORK/ctl/verification/a.sh"
printf 'S = ROOT / "%s"\n' "$OLD" >"$WORK/ctl/tools/b.py"
printf '# history: this was $WORKSPACE_ROOT/%s before the rename\n' "$OLD" >"$WORK/ctl/verification/c.sh"
out="$(scan "$WORK/ctl" 2>&1)"
n="$(printf '%s\n' "$out" | grep -c . || true)"
if [ "$MUTATE" = 0 ]; then
  assert_eq "exactly the two code lines are flagged, and the comment is not" "2" "$n"
  assert_true "…the shell one" str_has_sub "$out" "verification/a.sh:1:"
  assert_true "…and the Python one" str_has_sub "$out" "tools/b.py:1:"
else
  assert_true "mutation (every line taken for a comment) turns arm 2 red: nothing is flagged" test "$n" = 0
fi

if [ "$MUTATE" = 0 ]; then
  # -------------------------------------------------------------------------
  echo "== 3. the resolvers name the old name only as a candidate"
  # -------------------------------------------------------------------------
  assert_true "lib_patch_series.sh lists it as a candidate name" grep -qE "for name in codetracer-pm $OLD; do" "$VERIFY_DIR/lib_patch_series.sh"
  assert_true "tools/patch_series.py lists it as a candidate name" grep -qF "NAMES = (\"codetracer-pm\", \"$OLD\")" "$REPO_ROOT/tools/patch_series.py"
fi

finish
