#!/usr/bin/env bash
# verify_v6_publish_anchor — the published avm.wasm's tree has pinned inputs, and only that tree
# reads them.
#
# pins.json anchors.cpp_v6_publish pins every input of the tree the node-host job publishes avm.wasm
# from (lib_m12_reactor.sh m12_tree): the v6 base 0219f11d81, each patch by sha256 in application
# order with the codetracer-specs commit five of them come from, the fork commit whose flake is the
# build toolchain, and the prepared tree's git tree hash (through 0003, and through 0002 for the
# RED arm). m12_tree enforces them at prepare time. This check holds the PINS themselves to account,
# without a build and without a checkout:
#
#   1. SCOPE. The anchor is a second C++ base beside `cpp`, and it must not become a general one:
#      only the publish tree READS it. A READ is code that resolves the anchor: a non-comment line of
#      a code file (*.sh, *.bash, *.py, *.mjs, *.js, *.ts, *.yml, *.yaml, Justfile) that subscripts
#      it (["cpp_v6_publish"]), walks to it (.anchors.cpp_v6_publish), or calls m12_publish_pin,
#      the reader lib_m12_reactor.sh exports. A CITATION is everything else: docs, manifests,
#      comments, messages, and those are not restricted. The readers that derive bytes from it are
#      lib_m12_reactor.sh (m12_tree, the publish tree), the node-host CI job (it clones by the
#      anchor's commits, written out because a `uses:` input cannot read a file, and asserts them
#      equal to pins.json) and this check. Tests that compare against it may read it too, each
#      listed below with its reason, since a pattern cannot tell reading to compare from reading
#      to build. Every listed file must still read it, so the list cannot outlive what it excuses.
#      A key assembled at run time (test_release_manifest_matches_pins.py takes it from the
#      manifest) is not detected; that test compares, it builds nothing. No PROVENANCE.md row
#      cites the anchor. test_l7_v6_sim_tests.sh consumes it through m12_tree.
#   2. DIGESTS. Every pinned patch has its pinned sha256: this repository's from the working tree,
#      codetracer-specs' read out of its object store AT THE PINNED COMMIT (git show), so neither a
#      moving branch nor a dirty checkout can stand in for it.
#   3. TREES. Both pinned tree hashes are recomputed from the base: `git read-tree <base>` into a
#      scratch index, then `git apply --cached` of each patch in order, which is the tree `git am`
#      produces. Nothing is checked out; the fork's object store is only read.
#   5. THE PREPARE-TIME REFUSALS, on the real functions from lib_m12_reactor.sh: the published tree
#      name with a partial L1-to-L2 series is refused (PUBLISH_TREE_PARTIAL_SERIES) while the RED
#      arm's own tree name may take it; and a fork checkout is refused unless HEAD is the pinned
#      commit AND its working tree is clean (PUBLISH_FORK_NOT_PINNED, PUBLISH_FORK_NOT_CLEAN), shown
#      on a scratch repository whose commit a scratch copy of pins.json names as the fork pin.
#   4. NEGATIVE CONTROLS (--mutate): copies of pins.json with one digest changed, with one tree hash
#      changed, and a scratch file that READS the anchor added to the scan, must each make this
#      check fail; a scratch document that only CITES it must not.
#
# Light: no build, no checkout, no network. It needs the fork (FORK_ROOT) and the patch-series
# repository (SPECS_ROOT, default PATCH_SERIES_ROOT: see lib_patch_series.sh) to hold the pinned
# commits; it refuses by name when they do not.
#
# Run: just verify-v6-publish-anchor   (the recipe also runs --mutate)
# Usage: verify_v6_publish_anchor.sh [--mutate] [--pins <pins.json>] [--extra-consumer <file>]
#   --extra-consumer scans <file> (any path) as if it were tracked at verification/<its name>.
set -uo pipefail
TEST_NAME="verify_v6_publish_anchor"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

PINS="$REPO_ROOT/pins.json"
EXTRA=""
MUTATE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --mutate) MUTATE=1 ;;
    --pins) PINS="$2"; shift ;;
    --extra-consumer) EXTRA="$2"; shift ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done
command -v python3 >/dev/null 2>&1 || die "python3 is required"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/v6-publish.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT

if [ "$MUTATE" = 1 ]; then
  echo "== 4. NEGATIVE CONTROLS: each must make this check fail"
  # The unmutated check must PASS first, or a control that "fails the check" proves nothing.
  if bash "${BASH_SOURCE[0]}" >"$SCRATCH/baseline.out" 2>&1; then
    pass "the unmutated check passes"
  else
    fail "the unmutated check FAILS, so the controls below would prove nothing: $(grep -m1 FAIL "$SCRATCH/baseline.out")"
  fi
  control_passes() { # <label> <args...>: a case the check must NOT fail on
    local label="$1"; shift
    if bash "${BASH_SOURCE[0]}" "$@" >"$SCRATCH/$label.out" 2>&1; then
      pass "control '$label' leaves the check passing"
    else
      fail "control '$label' makes the check FAIL: $(grep -m1 FAIL "$SCRATCH/$label.out")"
    fi
  }
  control() { # <label> <args...>
    local label="$1"; shift
    if bash "${BASH_SOURCE[0]}" "$@" >"$SCRATCH/$label.out" 2>&1; then
      fail "control '$label' still PASSES"
    else
      pass "control '$label' makes the check fail"
    fi
  }
  mutated_pins() { # <label> <python expression over a = anchors.cpp_v6_publish>
    python3 - "$REPO_ROOT/pins.json" "$SCRATCH/$1.json" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
a = d["anchors"]["cpp_v6_publish"]
exec(sys.argv[3])
json.dump(d, open(sys.argv[2], "w"), indent=2)
PY
  }
  mutated_pins digest 'a["patches"][4]["sha256"] = "0" * 64' || die "could not write the digest control"
  control digest --pins "$SCRATCH/digest.json"
  mutated_pins tree 'a["prepared_tree"]["through_0003"] = "0" * 40' || die "could not write the tree control"
  control tree --pins "$SCRATCH/tree.json"
  # A new file that READS the anchor outside the allowed readers, and a new one that only cites it.
  printf '%s\n' '#!/usr/bin/env bash' \
    "base=\"\$(python3 -c 'import json;print(json.load(open(\"pins.json\"))[\"anchors\"][\"cpp_v6_publish\"][\"commit\"])')\"" \
    >"$SCRATCH/new_reader.sh"
  printf '%s\n' '# Notes' 'The module is built from `pins.json` `anchors.cpp_v6_publish`.' >"$SCRATCH/notes.md"
  control consumer --extra-consumer "$SCRATCH/new_reader.sh"
  control_passes citation --extra-consumer "$SCRATCH/notes.md"
  finish
  exit
fi

read_pins() {
  python3 - "$PINS" <<'PY'
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8"))["anchors"]["cpp_v6_publish"]
print("BASE", a["commit"])
print("FORK", a["fork"]["commit"])
print("SOURCE", a["patch_source"]["commit"])
print("T3", a["prepared_tree"]["through_0003"])
print("T2", a["prepared_tree"]["through_0002"])
for p in a["patches"]:
    print("PATCH", "spec" if p["source"] == "codetracer-specs" else "local", p["path"], p["sha256"])
PY
}
INFO="$(read_pins)" || die "pins.json has no complete anchors.cpp_v6_publish"
field() { printf '%s\n' "$INFO" | sed -n "s/^$1 //p"; }
BASE="$(field BASE)"; FORK_PIN="$(field FORK)"; SOURCE="$(field SOURCE)"

echo "== 1. scope: only the publish tree reads the anchor"
# Each allowed reader with the reason it may read. Readers that derive bytes first, then tests that
# compare against the anchor.
ALLOWED_READERS="verification/lib_m12_reactor.sh	m12_tree: prepares the published tree from it (derives bytes)
.github/workflows/avm-wasm.yml	the node-host job: clones by its commits and asserts them equal to pins.json
verification/verify_v6_publish_anchor.sh	this check
verification/verify_downstream_overlay_recorded.sh	test: compares the carry ledger's downstream list to its patch digests
verification/verify_wasi_shim_reuse_decision_recorded.sh	test: reads the fork at its base commit, where the shipped module is built from"
READS="$(python3 - "$REPO_ROOT" "$EXTRA" <<'PY'
import os, re, subprocess, sys
root, extra = sys.argv[1], sys.argv[2]
ACCESS = re.compile(r"""\[\s*["']cpp_v6_publish["']\s*\]|\.anchors\.cpp_v6_publish\b|\bm12_publish_pin\b""")
COMMENT = re.compile(r"^\s*(#|//|\*|/\*)")
CODE = (".sh", ".bash", ".py", ".mjs", ".js", ".ts", ".yml", ".yaml")
files = [(f, os.path.join(root, f)) for f in subprocess.run(
    ["git", "-C", root, "ls-files"], capture_output=True, text=True, check=True).stdout.split("\n") if f]
if extra:
    files.append(("verification/" + os.path.basename(extra), extra))
out = set()
for rel, path in files:
    if "node_modules/" in rel or not (rel.endswith(CODE) or os.path.basename(rel) == "Justfile"):
        continue
    try:
        text = open(path, encoding="utf-8").read()
    except (OSError, UnicodeDecodeError) as e:
        sys.exit("cannot read %s: %s" % (rel, e))
    if any(ACCESS.search(l) and not COMMENT.match(l) for l in text.split("\n")):
        out.add(rel)
print("\n".join(sorted(out)))
PY
)" || die "the scan for reads of the anchor did not run"
ALLOWED="$(printf '%s\n' "$ALLOWED_READERS" | cut -f1 | LC_ALL=C sort)"
UNEXPECTED="$(comm -23 <(printf '%s\n' "$READS") <(printf '%s\n' "$ALLOWED"))"
assert_eq "no code outside the allowed readers reads anchors.cpp_v6_publish (citations are free)" "" "$UNEXPECTED"
STALE="$(comm -13 <(printf '%s\n' "$READS") <(printf '%s\n' "$ALLOWED"))"
assert_eq "every allowed reader still reads it, so the list cannot outlive what it excuses" "" "$STALE"
assert_contains "lib_m12_reactor.sh does read it" "verification/lib_m12_reactor.sh" "$READS"
assert_eq "no PROVENANCE.md row cites the publish anchor" 0 "$(grep -c 'cpp_v6_publish' "$REPO_ROOT/PROVENANCE.md" 2>/dev/null || true)"

echo "== 2. every pinned patch has its pinned digest"
SPECS=""
for d in "${SPECS_ROOT:-$PATCH_SERIES_ROOT}"; do
  git -C "$d" cat-file -e "$SOURCE^{commit}" 2>/dev/null && { SPECS="$d"; break; }
done
[ -n "$SPECS" ] || die "the patch-series checkout (SPECS_ROOT, default PATCH_SERIES_ROOT: see lib_patch_series.sh) does not hold the pinned patch-source commit $SOURCE (fetch it)"
git -C "$FORK_ROOT" cat-file -e "$BASE^{commit}" 2>/dev/null || die "the fork at $FORK_ROOT does not hold the publish base $BASE"
git -C "$FORK_ROOT" cat-file -e "$FORK_PIN^{commit}" 2>/dev/null || die "the fork at $FORK_ROOT does not hold the pinned fork commit $FORK_PIN (fetch it)"
note "patch source $SPECS at $SOURCE; fork $FORK_ROOT (pinned $FORK_PIN, base $BASE)"
i=0
while read -r kind path want; do
  i=$((i + 1)); f="$SCRATCH/$(printf '%02d' "$i").patch"
  if [ "$kind" = spec ]; then
    git -C "$SPECS" show "$SOURCE:$path" >"$f" 2>/dev/null || { fail "patch $i ($path) is not in the patch-series repository at $SOURCE"; continue; }
  else
    cp "$REPO_ROOT/$path" "$f" 2>/dev/null || { fail "patch $i ($path) is not in this repository"; continue; }
  fi
  assert_eq "patch $i ($(basename "$(dirname "$path")")/$(basename "$path" | cut -c1-40)…) has its pinned sha256" "$want" "$(sha256sum "$f" | cut -d' ' -f1)"
done < <(field PATCH)
N=$i
assert_eq "twelve patches are pinned (nine M12 + three L1-to-L2)" 12 "$N"

echo "== 3. the pinned trees are what the pinned patches give on the pinned base"
export GIT_INDEX_FILE="$SCRATCH/index"
git -C "$FORK_ROOT" read-tree "$BASE" || die "git read-tree $BASE failed"
TREE2=""
for j in $(seq 1 "$N"); do
  git -C "$FORK_ROOT" apply --cached "$SCRATCH/$(printf '%02d' "$j").patch" 2>"$SCRATCH/apply.err" \
    || { fail "patch $j does not apply to what precedes it: $(head -1 "$SCRATCH/apply.err")"; break; }
  [ "$j" = $((N - 1)) ] && TREE2="$(git -C "$FORK_ROOT" write-tree)"
done
TREE3="$(git -C "$FORK_ROOT" write-tree)"
unset GIT_INDEX_FILE
assert_eq "through 0002 (the RED arm's tree)" "$(field T2)" "$TREE2"
assert_eq "through 0003 (the published tree)" "$(field T3)" "$TREE3"

echo "== 5. the prepare-time refusals (lib_m12_reactor.sh)"
# The two functions, read out of the library itself, each run in a subshell so that `die` exits it.
FUNCS="$SCRATCH/funcs.sh"
sed -n '/^m12_publish_pin()/,/^}/p;/^m12_require_pinned_inputs()/,/^}/p;/^m12_publish_series_guard()/,/^}/p' \
  "$VERIFY_DIR/lib_m12_reactor.sh" >"$FUNCS"
[ "$(grep -c '^}' "$FUNCS")" = 3 ] || die "could not read the three prepare-time functions out of lib_m12_reactor.sh"
series() { ( . "$FUNCS"; M12_TREE_NAME="$1" L7_V6_THROUGH="$2"; m12_publish_series_guard && echo accepted ) 2>&1 | tail -1; }
assert_contains "the published tree with a partial series (0001..0002) is refused" "PUBLISH_TREE_PARTIAL_SERIES" "$(series m12 2)"
assert_eq "the published tree with the full series is accepted" "accepted" "$(series m12 3)"
assert_eq "the RED arm's own tree may take the partial series" "accepted" "$(series m12-l7-red 2)"
# A scratch "fork": one commit, named as the fork pin by a scratch pins.json. No patch files are passed,
# so only the fork checks run.
FK="$SCRATCH/fork"; PR="$SCRATCH/pinsroot"; mkdir -p "$FK" "$PR"
git -C "$FK" init -q && echo flake >"$FK/flake.nix" && git -C "$FK" add flake.nix \
  && git -C "$FK" -c user.email=t@example.invalid -c user.name=t -c commit.gpgsign=false commit -qm pin \
  || die "could not make the scratch fork"
python3 - "$PINS" "$PR/pins.json" "$(git -C "$FK" rev-parse HEAD)" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
d["anchors"]["cpp_v6_publish"]["fork"]["commit"] = sys.argv[3]
json.dump(d, open(sys.argv[2], "w"), indent=2)
PY
fork() { ( . "$FUNCS"; REPO_ROOT="$PR" FORK_ROOT="$FK"; m12_require_pinned_inputs && echo accepted ) 2>&1 | tail -1; }
assert_eq "a clean fork at the pinned commit is accepted" "accepted" "$(fork)"
echo edited >>"$FK/flake.nix"
assert_contains "an edited tracked file in the fork is refused" "PUBLISH_FORK_NOT_CLEAN" "$(fork)"
git -C "$FK" checkout -q -- flake.nix; echo x >"$FK/untracked.nix"
assert_contains "an untracked file in the fork is refused" "PUBLISH_FORK_NOT_CLEAN" "$(fork)"
rm -f "$FK/untracked.nix"
git -C "$FK" -c user.email=t@example.invalid -c user.name=t -c commit.gpgsign=false commit -q --allow-empty -m moved
assert_contains "a fork at another commit is refused" "PUBLISH_FORK_NOT_PINNED" "$(fork)"

finish
