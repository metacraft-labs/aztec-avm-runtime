#!/usr/bin/env bash
# test_m16_workflow_admits_canonical_milestone — the M16 job's input check admits the milestone
# file where the job itself puts it, and refuses the path the file once moved away from.
#
# WHAT WENT WRONG. The Aztec-AVM-Runtime milestone file moved from `Planned-Work/` to
# `milestones/` when the specs repository was renamed (`codetracer-specs` lives on as an alias of
# `codetracer-pm`). verify_fallback_triggers_recorded_and_evaluated's locator followed the move,
# but the workflow step "Assert M16's own inputs are present" runs BEFORE that check, and it still
# named the old path. Hosted job 113631882034, at a9b8dac, stopped there:
#
#     ##[error]missing M16 input: codetracer-specs/Planned-Work/Aztec-AVM-Runtime.milestones.org
#
# and the check the step guards never ran. a377df6 replaced that one field and nothing else. The job
# then cloned that repository. It now writes the file itself, to milestones/ beside this checkout,
# from patches/fallback-triggers.org.
#
# WHAT THIS ASSERTS
#
#   1. The workflow parses with no key repeated in any mapping, read by a parser that is first
#      shown able to see a repeated key: a second `run:` would make the text read here differ from
#      the text that runs. The M16 job has one input-check step, with no working-directory and no
#      ${{ }} expression, so the text extracted here is what the runner executes, in the workspace.
#   2. The step admits exactly one milestone path, milestones/…, and no executable
#      line anywhere in the workflow names the retired Planned-Work/ path. A comment that quotes the
#      hosted failure may.
#   3. The input check agrees with what it guards: the job's one step that reads
#      patches/fallback-triggers.org writes the admitted path and runs before the input check, the
#      admitted path is one of the trigger check's own locator candidates, and the input check runs
#      before the step that runs `just verify-m16`.
#   4. The step itself, extracted and run with `bash -e` as the runner runs it, in scratch layouts:
#        the canonical path only                        passes
#        the retired path only                          refused, naming the canonical path
#        no milestone at all                            refused, naming the canonical path
#        each other input removed in turn               refused, naming that input
#      CONTROL: a9b8dac's own step, run the same way, refuses a layout holding only the path the file
#      had moved to, and names the retired path. That is the hosted failure reproduced, so the harness
#      can see the defect.
#   5. The commit that made the step follow the move (a377df6) changed nothing else in the workflow:
#      its parent lacks the field, it carries it once, both parse with unique keys, the only key path
#      whose value differs is that step's `run`, and putting the old path back gives the parent's
#      bytes exactly. So the six other inputs, the clone step, the check's argv and the job's
#      budget were all kept. That is asserted at that commit rather than at HEAD, so a later,
#      deliberate edit to the job does not trip it.
#
# A REV from before the job wrote the file itself is red in arms 2 to 4.
#
# Run: just test-m16-workflow-admission                                  the working tree
#      verification/test_m16_workflow_admits_canonical_milestone.sh REV   the workflow at REV
#
# Needs this repository's history back to a9b8dac: a shallow clone fails, and says so. YAML is read
# by python3's yaml module, else by mikefarah's yq, else by yq-go from the nixpkgs that this
# repository's flake.lock pins (the fallback verify_fallback_cost_priced uses). MILESTONE_SOURCE=<file>
# puts real milestone bytes into the layouts; the step only tests that the file exists, so by
# default a placeholder stands in.

set -uo pipefail

TEST_NAME="test_m16_workflow_admits_canonical_milestone"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SCRATCH=""
trap '_rc=$?; [ -n "$SCRATCH" ] && rm -rf "$SCRATCH"; ( exit $_rc ); _abnormal_exit_summary' EXIT

BASE_REV="a9b8dac07353c41e7eba1dca8e9faa9ea7d1cc9b"   # the last workflow that admitted the old path
WF_PATH=".github/workflows/avm-wasm.yml"
CHECKER_PATH="verification/verify_fallback_triggers_recorded_and_evaluated.sh"
JOB="fallback-triggers"
STEP_NAME="Assert M16's own inputs are present"
RETIRED="codetracer-specs/Planned-Work/Aztec-AVM-Runtime.milestones.org"
MOVED_TO="codetracer-specs/milestones/Aztec-AVM-Runtime.milestones.org"   # what a377df6 put in its place
CANONICAL="milestones/Aztec-AVM-Runtime.milestones.org"
VALUES="aztec-avm-runtime/patches/fallback-triggers.org"

command -v python3 >/dev/null 2>&1 || die "python3 is not available"
git -C "$REPO_ROOT" rev-parse --verify --quiet "$BASE_REV^{commit}" >/dev/null \
  || die "a9b8dac is not in this clone's history; a shallow clone needs: git fetch --unshallow"

REV="${1:-}"
REV_SHA=""
if [ -n "$REV" ]; then
  REV_SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "$REV^{commit}")" || die "cannot resolve $REV"
  HISTORY_TIP="$REV_SHA"
  note "the workflow at $REV_SHA"
else
  HISTORY_TIP="$(git -C "$REPO_ROOT" rev-parse HEAD)" || die "cannot resolve HEAD"
  note "the working tree, with history from HEAD $HISTORY_TIP"
fi

# at_rev <path>: the file at REV, or in the working tree when no REV was given.
at_rev() {
  if [ -n "$REV_SHA" ]; then git -C "$REPO_ROOT" show "$REV_SHA:$1"; else cat "$REPO_ROOT/$1"; fi
}

SCRATCH="$(mktemp -d)"

# ---- reading YAML ------------------------------------------------------------
# Whatever reads the workflow must SEE a repeated key, so not just any `yq`: the jq wrapper that is
# also called `yq` loads YAML through a loader that silently keeps the last of two. mikefarah's yq
# keeps both in its JSON output, where python's json module can be made to notice them.
YQ=()
if python3 -c 'import yaml' >/dev/null 2>&1; then
  PARSER="python3's yaml module"
else
  yq_version="$(yq --version 2>/dev/null || true)"
  case "$yq_version" in
    *mikefarah*) YQ=(yq); PARSER="$yq_version" ;;
    *)
      command -v nix >/dev/null 2>&1 \
        || die "no YAML parser: python3 has no yaml module, no mikefarah yq is on PATH, and there is no nix"
      YQ=(nix shell --inputs-from "$REPO_ROOT" nixpkgs#yq-go --command yq)
      PARSER="yq-go from this repository's nixpkgs pin"
      ;;
  esac
fi
note "YAML is read by $PARSER"

PY="$SCRATCH/wf.py"
cat >"$PY" <<'PY'
import difflib, json, re, sys

def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()

def write(path, text):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)

def steps(path, job):
    return json.loads(read(path))["jobs"][job]["steps"]

def one(found, what):
    if len(found) != 1:
        sys.exit(f"expected exactly one {what}, found {len(found)}")
    return found[0]

def named(path, job, name):
    return [s for s in steps(path, job) if s.get("name") == name]

def flatten(obj, path, out):
    if isinstance(obj, dict):
        for k, v in obj.items():
            flatten(v, f"{path}/{k}", out)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            flatten(v, f"{path}[{i}]", out)
    else:
        out[path] = obj
    return out

cmd, args = sys.argv[1], sys.argv[2:]
if cmd == "from-yaml":              # SRC JSON DUPS — python's yaml module reads SRC
    import yaml
    text, dups = read(args[0]), []
    def walk(node, path):
        if isinstance(node, yaml.MappingNode):
            seen = {}
            for k, v in node.value:
                key = k.value if isinstance(k, yaml.ScalarNode) else repr(k)
                if key in seen:
                    dups.append(f"{path or '/'}: {key!r} at lines {seen[key] + 1} and {k.start_mark.line + 1}")
                else:
                    seen[key] = k.start_mark.line
                walk(v, f"{path}/{key}")
        elif isinstance(node, yaml.SequenceNode):
            for i, v in enumerate(node.value):
                walk(v, f"{path}[{i}]")
    walk(yaml.compose(text, Loader=yaml.SafeLoader), "")
    write(args[1], json.dumps(yaml.safe_load(text), default=str))
    write(args[2], "".join(d + "\n" for d in dups))
elif cmd == "from-json":            # SRC JSON DUPS — SRC is yq's JSON, which repeats a repeated key
    dups = []
    def hook(pairs):
        seen = set()
        for k, _ in pairs:
            if k in seen:
                dups.append(f"{k!r} repeated in one mapping")
            seen.add(k)
        return dict(pairs)
    write(args[1], json.dumps(json.loads(read(args[0]), object_pairs_hook=hook)))
    write(args[2], "".join(d + "\n" for d in dups))
elif cmd == "count":                # JOB NAME JSON
    print(len(named(args[2], args[0], args[1])))
elif cmd == "index":                # JOB NAME JSON
    print(one([i for i, s in enumerate(steps(args[2], args[0])) if s.get("name") == args[1]],
              f"step named {args[1]!r}"))
elif cmd == "run-index":            # JOB NEEDLE JSON — the one step whose run contains NEEDLE
    print(one([i for i, s in enumerate(steps(args[2], args[0])) if args[1] in str(s.get("run", ""))],
              f"step running {args[1]!r}"))
elif cmd == "field":                # JOB NAME KEY JSON — the raw string
    sys.stdout.write(str(one(named(args[3], args[0], args[1]), f"step named {args[1]!r}").get(args[2], "")))
elif cmd == "keys":                 # JOB NAME JSON
    print(" ".join(sorted(one(named(args[2], args[0], args[1]), f"step named {args[1]!r}"))))
elif cmd == "copies-to":            # JOB SOURCE JSON — where the one step reading SOURCE copies it
    found = [s for s in steps(args[2], args[0]) if args[1] in str(s.get("run", ""))]
    run = one(found, f"step reading {args[1]}")["run"].replace("\\\n", " ")
    print(one(re.findall(r"^\s*cp\s+" + re.escape(args[1]) + r"\s+(\S+)\s*$", run, re.M), f"cp of {args[1]}"))
elif cmd == "items":                # STEPFILE — the input check's list, one per line
    m = re.search(r"\bfor p in(.*?);\s*do\b", read(args[0]), re.S)
    if not m:
        sys.exit("no `for p in ...; do` loop in the step")
    for w in m.group(1).replace("\\\n", " ").split():
        if w != "\\":
            print(w)
elif cmd == "occurrences":          # FILE TOKEN
    print(read(args[0]).count(args[1]))
elif cmd == "inverse":              # NEW OLD A B — is NEW with A put back to B exactly OLD?
    got, want = read(args[0]).replace(args[2], args[3]), read(args[1])
    if got == want:
        print("identical")
    else:
        sys.stdout.writelines(difflib.unified_diff(want.splitlines(True), got.splitlines(True),
                                                   "parent", "inverse(commit)", n=0))
elif cmd == "path-diff":            # OLD NEW — every key path that differs between two documents
    a = flatten(json.loads(read(args[0])), "", {})
    b = flatten(json.loads(read(args[1])), "", {})
    for p in sorted(set(a) - set(b)):
        print(f"ONLY_OLD {p}")
    for p in sorted(set(b) - set(a)):
        print(f"ONLY_NEW {p}")
    for p in sorted(set(a) & set(b)):
        if a[p] != b[p]:
            print(f"DIFF {p}")
else:
    sys.exit(f"unknown command {cmd}")
PY
wf() { python3 "$PY" "$@"; }

# to_json <yaml>: writes <yaml>.json, and <yaml>.dups with one line per repeated key.
to_json() {
  if [ "${#YQ[@]}" -eq 0 ]; then
    wf from-yaml "$1" "$1.json" "$1.dups"
  else
    "${YQ[@]}" -o=json '.' "$1" >"$1.yq" && wf from-json "$1.yq" "$1.json" "$1.dups"
  fi
}

# ---------------------------------------------------------------------------
echo "== 1. the workflow parses with unique keys, read by a parser that can see a repeated one"
# ---------------------------------------------------------------------------
printf 'a: 1\nb:\n  c: 2\n  c: 3\n' >"$SCRATCH/repeated.yml"
to_json "$SCRATCH/repeated.yml" >/dev/null 2>&1 || die "$PARSER cannot read a four-line YAML file"
assert_eq "the parser reports a fabricated repeated key" "1" "$(grep -c . "$SCRATCH/repeated.yml.dups")"

WF="$SCRATCH/workflow.yml"
at_rev "$WF_PATH" >"$WF" 2>/dev/null || die "there is no $WF_PATH${REV_SHA:+ at $REV_SHA}"
to_json "$WF" || die "$WF_PATH does not parse"
assert_eq "no mapping anywhere in the workflow repeats a key" "" "$(cat "$WF.dups")"
STEPS_NAMED="$(wf count "$JOB" "$STEP_NAME" "$WF.json")"
assert_eq "the $JOB job has exactly one '$STEP_NAME' step" "1" "$STEPS_NAMED"
[ "$STEPS_NAMED" = "1" ] || die "without exactly one input-check step there is nothing to run"

STEP="$SCRATCH/step.sh"
wf field "$JOB" "$STEP_NAME" run "$WF.json" >"$STEP" || die "the input-check step has no run text"
RUN="$(cat "$STEP")"
assert_eq "the step is a name and a run: no working-directory, so it runs in the workspace" \
  "name run" "$(wf keys "$JOB" "$STEP_NAME" "$WF.json")"
assert_not_contains "the step has no \${{ }} expression, so the text extracted is the text that runs" \
  "\${{" "$RUN"

# ---------------------------------------------------------------------------
echo "== 2. the step admits the canonical milestone path, and nothing executable names the old one"
# ---------------------------------------------------------------------------
ITEMS=() MILESTONE_FIELDS=() OTHERS=()
while IFS= read -r p; do
  [ -n "$p" ] && ITEMS+=("$p")
done < <(wf items "$STEP")
for p in "${ITEMS[@]+"${ITEMS[@]}"}"; do
  case "$p" in
    */Aztec-AVM-Runtime.milestones.org) MILESTONE_FIELDS+=("$p") ;;
    *) OTHERS+=("$p") ;;
  esac
done
note "the step admits ${#ITEMS[@]} inputs"
assert_eq "exactly one admitted input is the milestone file" "1" "${#MILESTONE_FIELDS[@]}"
assert_eq "…at the canonical milestones/ path" "$CANONICAL" "${MILESTONE_FIELDS[*]-}"
assert_not_contains "the step's text does not name the retired Planned-Work/ path" "Planned-Work/" "$RUN"
EXECUTABLE_RETIRED="$(grep -n -F 'Planned-Work/Aztec-AVM-Runtime.milestones.org' "$WF" \
  | grep -v -E '^[0-9]+:[[:space:]]*#' || true)"
assert_eq "no line of the workflow but a comment names the retired path" "" "$EXECUTABLE_RETIRED"

# ---------------------------------------------------------------------------
echo "== 3. the input check agrees with the step that writes its file and with the check it guards"
# ---------------------------------------------------------------------------
assert_eq "the admitted path is the one the step reading $VALUES writes" \
  "$CANONICAL" "$(wf copies-to "$JOB" "$VALUES" "$WF.json")"
assert_contains "the admitted path is one of the trigger check's own locator candidates" \
  "\$WORKSPACE_ROOT/$CANONICAL" "$(at_rev "$CHECKER_PATH" 2>/dev/null)"
PUT_AT="$(wf run-index "$JOB" "$VALUES" "$WF.json")"
ADMIT_AT="$(wf index "$JOB" "$STEP_NAME" "$WF.json")"
CHECKS_AT="$(wf run-index "$JOB" "just verify-m16" "$WF.json")"
assert_true "the step that writes the file (step ${PUT_AT:-?}) runs before the input check (step ${ADMIT_AT:-?})" \
  test "${PUT_AT:-x}" -lt "${ADMIT_AT:-x}"
assert_true "the input check (step ${ADMIT_AT:-?}) runs before the step running just verify-m16 (step ${CHECKS_AT:-?})" \
  test "${ADMIT_AT:-x}" -lt "${CHECKS_AT:-x}"

# ---------------------------------------------------------------------------
echo "== 4. the step itself, run in scratch layouts"
# ---------------------------------------------------------------------------
if [ -n "${MILESTONE_SOURCE:-}" ]; then
  [ -f "$MILESTONE_SOURCE" ] || die "MILESTONE_SOURCE=$MILESTONE_SOURCE is not a file"
  note "milestone bytes from $MILESTONE_SOURCE"
else
  note "milestone bytes: a placeholder (the step tests existence, not content)"
fi
place_milestone() { # <layout> <path in it>
  mkdir -p "$1/$(dirname "$2")"
  if [ -n "${MILESTONE_SOURCE:-}" ]; then
    cp "$MILESTONE_SOURCE" "$1/$2"
  else
    printf '#+TITLE: placeholder\n' >"$1/$2"
  fi
}
# make_layout <layout> <commit, or "" for the working tree> <input...>: real bytes of this
# repository's inputs, at the paths the job's checkout gives them.
make_layout() {
  local d="$1" rev="$2" p rel
  shift 2
  mkdir -p "$d"
  for p in "$@"; do
    case "$p" in
      aztec-avm-runtime/*) rel="${p#aztec-avm-runtime/}" ;;
      *) die "input $p is not in this repository, so no layout here can hold it" ;;
    esac
    mkdir -p "$d/$(dirname "$p")"
    if [ -n "$rev" ]; then
      git -C "$REPO_ROOT" show "$rev:$rel" >"$d/$p" 2>/dev/null || die "input $p does not exist at $rev"
    else
      cp "$REPO_ROOT/$rel" "$d/$p" 2>/dev/null || die "input $p does not exist in the working tree"
    fi
  done
}
STEP_OUT="" STEP_RC=0
run_step() { # <step file> <layout>: as the runner runs a `run:` with no `shell:`, from the workspace
  STEP_OUT="$(cd "$2" && env -u BASH_ENV bash --noprofile --norc -e "$1" 2>&1)"
  STEP_RC=$?
}

# CONTROL: the step as a9b8dac had it, the one hosted job 113631882034 ran.
BASE_WF="$SCRATCH/base.yml"
git -C "$REPO_ROOT" show "$BASE_REV:$WF_PATH" >"$BASE_WF" 2>/dev/null || die "there is no $WF_PATH at a9b8dac"
to_json "$BASE_WF" || die "the a9b8dac workflow does not parse"
BASE_STEP="$SCRATCH/base-step.sh"
wf field "$JOB" "$STEP_NAME" run "$BASE_WF.json" >"$BASE_STEP" || die "there is no input-check step at a9b8dac"
BASE_OTHERS=()
while IFS= read -r p; do
  case "$p" in "" | */Aztec-AVM-Runtime.milestones.org) ;; *) BASE_OTHERS+=("$p") ;; esac
done < <(wf items "$BASE_STEP")
L="$SCRATCH/layout-control"
make_layout "$L" "$BASE_REV" "${BASE_OTHERS[@]+"${BASE_OTHERS[@]}"}"
place_milestone "$L" "$MOVED_TO"
run_step "$BASE_STEP" "$L"
assert_eq "control: a9b8dac's step refuses a layout holding only the path the file had moved to" "1" "$STEP_RC"
assert_contains "control: …and names the retired path, as hosted job 113631882034 did" \
  "::error::missing M16 input: $RETIRED" "$STEP_OUT"

L="$SCRATCH/layout-canonical"
make_layout "$L" "$REV_SHA" "${OTHERS[@]+"${OTHERS[@]}"}"
place_milestone "$L" "$CANONICAL"
run_step "$STEP" "$L"
assert_eq "the canonical milestones/ path only: the step passes" "0" "$STEP_RC"
assert_not_contains "…and reports no missing input" "::error::" "$STEP_OUT"

L="$SCRATCH/layout-retired"
make_layout "$L" "$REV_SHA" "${OTHERS[@]+"${OTHERS[@]}"}"
place_milestone "$L" "$RETIRED"
run_step "$STEP" "$L"
assert_eq "the retired Planned-Work/ path only: the step refuses" "1" "$STEP_RC"
assert_contains "…naming the canonical path as the missing input" \
  "::error::missing M16 input: $CANONICAL" "$STEP_OUT"

L="$SCRATCH/layout-missing"
make_layout "$L" "$REV_SHA" "${OTHERS[@]+"${OTHERS[@]}"}"
run_step "$STEP" "$L"
assert_eq "no milestone at all: the step refuses" "1" "$STEP_RC"
assert_contains "…naming the canonical path as the missing input" \
  "::error::missing M16 input: $CANONICAL" "$STEP_OUT"

for p in "${OTHERS[@]+"${OTHERS[@]}"}"; do
  L="$SCRATCH/layout-without-$(basename "$p")"
  make_layout "$L" "$REV_SHA" "${OTHERS[@]+"${OTHERS[@]}"}"
  place_milestone "$L" "$CANONICAL"
  rm -f "$L/$p"
  run_step "$STEP" "$L"
  assert_contains "without $p the step refuses, naming it" "::error::missing M16 input: $p" "$STEP_OUT"
done

# ---------------------------------------------------------------------------
echo "== 5. the commit that made the step follow the move changed nothing else"
# ---------------------------------------------------------------------------
if ! git -C "$REPO_ROOT" merge-base --is-ancestor "$BASE_REV" "$HISTORY_TIP"; then
  fail "a9b8dac is not an ancestor of $HISTORY_TIP, so the change from it cannot be traced"
else
  FIX="$(git -C "$REPO_ROOT" log --format=%H -S"$MOVED_TO" "$BASE_REV..$HISTORY_TIP" -- "$WF_PATH" | tail -n1)"
  if [ -z "$FIX" ]; then
    fail "no commit after a9b8dac, up to $HISTORY_TIP, introduces that path"
  else
    note "introduced by $(git -C "$REPO_ROOT" log -1 --format='%h %s' "$FIX")"
    NEW="$SCRATCH/introduced.yml"
    OLD="$SCRATCH/introduced-parent.yml"
    git -C "$REPO_ROOT" show "$FIX:$WF_PATH" >"$NEW"
    git -C "$REPO_ROOT" show "$FIX^:$WF_PATH" >"$OLD"
    assert_eq "…its parent's workflow does not carry that path" \
      "0" "$(wf occurrences "$OLD" "$MOVED_TO")"
    assert_eq "…its workflow carries it exactly once, so putting the old path back is well defined" \
      "1" "$(wf occurrences "$NEW" "$MOVED_TO")"
    { to_json "$OLD" && to_json "$NEW"; } || die "the workflows at ${FIX:0:10} and its parent do not parse"
    assert_eq "…both workflows parse with unique keys" "" "$(cat "$OLD.dups" "$NEW.dups")"
    assert_eq "…the only key path whose value differs is the input-check step's run" \
      "DIFF /jobs/$JOB/steps[$(wf index "$JOB" "$STEP_NAME" "$NEW.json")]/run" \
      "$(wf path-diff "$OLD.json" "$NEW.json")"
    assert_eq "…and putting the old path back gives the parent's workflow byte for byte" \
      "identical" "$(wf inverse "$NEW" "$OLD" "$MOVED_TO" "$RETIRED")"
  fi
fi

finish
