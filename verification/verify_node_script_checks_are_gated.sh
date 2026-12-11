#!/usr/bin/env bash
# verify_node_script_checks_are_gated — the Node-script checks in verification/ are RUN: each by a
# recipe of its own and by the gate that owns what it tests, and the WASI fast-call one is MEASURED
# there, on the engine that has the defect, rather than reported NOT MEASURABLE.
#
# WHY THIS IS A CHECK. Three red-then-green tests landed with their fixes, and afterwards nothing
# ran them:
#
#   test_l1_to_l2_message_read_refuses_by_name   replay/src/replay_execution.ts         verify-l2
#   test_replay_driver_names_a_signal_death      replay/tools/runtime_crash_guard.mjs   verify-l2
#   test_wasi_fast_call_gc_is_not_a_sigsegv      node-host/src/loader.ts                verify-m17
#
# Every gate here runs its checks from a loop as `verification/<check>.sh`, and these three are
# `.mjs`, so no loop picked them up and no recipe named them. A fix whose test runs only when
# somebody remembers it has no regression gate. The third had a second gap on top of the first: it
# MEASURES only on an engine whose control arm crashes, and the dev shell's `node` (24) does not
# crash, so even a deliberate run inside the shell exited 77, NOT MEASURABLE. The engine the defect
# was measured on is nixpkgs' `nodejs_22` at this repository's flake.lock (22.23.2). The dev shell
# exports it as AZTEC_NODE_22, off PATH so that `node` stays 24, and the test's recipe passes it as
# NODE_UNDER_TEST.
#
# WHAT IT ASSERTS
#   1. each of the three has a recipe that runs it with node, and the gate that owns its subject
#      names that recipe (read with `just --show`, comment lines dropped);
#   2. every Node-script check in verification/ (`test_`, `verify_`, `e2e_` and `smoke_` .mjs files,
#      the spellings verify_named_checks_exist resolves) is named on a non-comment line of the
#      Justfile or of a check script, which is the rule whose absence let the three in;
#   3. the dev shell exports AZTEC_NODE_22: a node in the nix store, v22, and not the `node` on PATH;
#   4. the WASI recipe, given it, MEASURES: exit 0, the control arm died by SIGSEGV, and PASS.
# CONTROLS, so that a green run is not a check that cannot fail:
#   5. the same test on the dev shell's own node 24 exits 77, so the pin is what makes 4 a
#      measurement;
#   6. two mutated copies of the Justfile, one whose gate no longer names its recipe and one whose
#      recipe is gone, must each be REPORTED by the analysis that assertion 1 runs.
#
# Needs nix (the dev shell is resolved with `nix develop`, as use_devshell_node does) and `just`,
# which the dev shell provides. No build, no network, no avm.wasm.
#
# Run: just verify-node-script-checks-gated

TEST_NAME="verify_node_script_checks_are_gated"
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_nix
command -v python3 >/dev/null 2>&1 || die "python3 is required"
JUST="$(command -v just 2>/dev/null)" \
  || die "just is required: run this as \`just verify-node-script-checks-gated\` in this repository's dev shell"

WASI_TEST="test_wasi_fast_call_gc_is_not_a_sigsegv"
WASI_RECIPE="verify-node-wasi-fast-call-gc"

# `~/.cache`, never `$TMPDIR`, for verify_named_checks_exist's reason: a quota-limited tmpfs.
SCRATCH_ROOT="${HOME}/.cache/aztec-node-script-checks"
mkdir -p "$SCRATCH_ROOT" || die "could not create $SCRATCH_ROOT"
SCRATCH="$(mktemp -d "$SCRATCH_ROOT/run.XXXXXX")" || die "no scratch under $SCRATCH_ROOT"
trap 'rm -rf "$SCRATCH"' EXIT INT TERM HUP

# analyse owned <justfile>  -> "OK …" / "MISSING …" per test, for assertion 1
# analyse named <justfile>  -> "OK …" / "MISSING …" per Node-script check, then "SEEN <n>"
analyse() {
  python3 - "$1" "$2" "$JUST" "$REPO_ROOT" "$TEST_NAME" <<'PY'
import os, re, subprocess, sys

mode, justfile, just, repo, me = sys.argv[1:6]

# Each Node-script regression test, the recipe that runs it, and the gate that owns its subject.
OWNED = [
    ("test_l1_to_l2_message_read_refuses_by_name", "verify-l2-l1-to-l2-refusal", "verify-l2"),
    ("test_replay_driver_names_a_signal_death", "verify-l2-signal-death", "verify-l2"),
    ("test_wasi_fast_call_gc_is_not_a_sigsegv", "verify-node-wasi-fast-call-gc", "verify-m17"),
]

def code(lines):
    return [l for l in lines if not l.lstrip().startswith("#")]

def show(recipe):
    r = subprocess.run([just, "--justfile", justfile, "--show", recipe],
                       capture_output=True, text=True)
    return code(r.stdout.splitlines()) if r.returncode == 0 else None

def names(lines, word):
    pat = re.compile(r"(?<![\w-])" + re.escape(word) + r"(?![\w-])")
    return any(pat.search(l) for l in lines)

if mode == "owned":
    for test, recipe, gate in OWNED:
        body = show(recipe)
        if body is None:
            print(f"MISSING recipe {recipe} (for {test}) does not exist")
        elif any(f"verification/{test}.mjs" in l and re.search(r"\bnode\b", l) for l in body):
            print(f"OK recipe {recipe} runs verification/{test}.mjs with node")
        else:
            print(f"MISSING recipe {recipe} does not run verification/{test}.mjs with node")
        body = show(gate)
        if body is None:
            print(f"MISSING gate {gate} does not exist")
        elif names(body, recipe):
            print(f"OK gate {gate} runs {recipe} ({test})")
        else:
            print(f"MISSING gate {gate} does not run {recipe} ({test})")
elif mode == "named":
    vdir = os.path.join(repo, "verification")
    texts = ["\n".join(code(open(justfile, encoding="utf-8").read().splitlines()))]
    for entry in sorted(os.listdir(vdir)):
        if entry.endswith(".sh") and entry != me + ".sh":
            with open(os.path.join(vdir, entry), encoding="utf-8", errors="replace") as f:
                texts.append("\n".join(code(f.read().splitlines())))
    seen = 0
    for entry in sorted(os.listdir(vdir)):
        if not (entry.endswith(".mjs") and re.match(r"(?:verify|test|e2e|smoke)_", entry)):
            continue
        seen += 1
        if any(entry in t for t in texts):
            print(f"OK {entry} is run by a recipe or a check script")
        else:
            print(f"MISSING {entry} is named by no recipe and no check script, so nothing runs it")
    print(f"SEEN {seen}")
else:
    sys.exit(f"unknown mode {mode}")
PY
}

report() { # <analysis output> -> one pass/fail line per OK/MISSING line
  local line
  while IFS= read -r line; do
    case "$line" in
      "OK "*) pass "${line#OK }" ;;
      "MISSING "*) fail "${line#MISSING }" ;;
    esac
  done <<<"$1"
}

# ---------------------------------------------------------------------------------------------------
echo "== 1. each regression test has a recipe, and its gate runs that recipe"
# ---------------------------------------------------------------------------------------------------
OWNED_REPORT="$(analyse owned "$REPO_ROOT/Justfile")" || die "the Justfile analysis did not run"
report "$OWNED_REPORT"

# ---------------------------------------------------------------------------------------------------
echo "== 2. every Node-script check in verification/ is run by something"
# ---------------------------------------------------------------------------------------------------
NAMED_REPORT="$(analyse named "$REPO_ROOT/Justfile")" || die "the verification/ scan did not run"
report "$NAMED_REPORT"
assert_ge "the scan saw the Node-script checks that exist (it is not passing over nothing)" \
  4 "$(printf '%s\n' "$NAMED_REPORT" | sed -n 's/^SEEN //p')"

# ---------------------------------------------------------------------------------------------------
echo "== 3. the dev shell provides the engine the WASI fast-call defect was measured on"
# ---------------------------------------------------------------------------------------------------
use_devshell_node
# Single-quoted on purpose: these are the DEV SHELL's variables, expanded inside `nix develop`.
# shellcheck disable=SC2016
SHELL_OUT="$(in_shell "$REPO_ROOT" \
  'printf "node22=%s\nnode=%s\n" "${AZTEC_NODE_22:-}" "$(command -v node)"')" \
  || die "nix develop failed for $REPO_ROOT"
NODE22="$(printf '%s\n' "$SHELL_OUT" | sed -n 's/^node22=//p' | tail -1)"
SHELL_NODE="$(printf '%s\n' "$SHELL_OUT" | sed -n 's/^node=//p' | tail -1)"
NODE22_VERSION=""
[ -n "$NODE22" ] && [ -x "$NODE22" ] && NODE22_VERSION="$("$NODE22" --version 2>/dev/null)"
assert_nix_store "the dev shell exports AZTEC_NODE_22, a node in the nix store" "$NODE22"
assert_prefix "…and it is node 22, the engine the defect was measured on" "v22." "$NODE22_VERSION"
assert_false "…and it is not the dev shell's \`node\` [$SHELL_NODE], which stays 24" \
  test "$NODE22" = "$SHELL_NODE"

# ---------------------------------------------------------------------------------------------------
echo "== 4. the WASI fast-call test, through its recipe, is MEASURED on that engine"
# ---------------------------------------------------------------------------------------------------
WASI_OUT="$(cd "$REPO_ROOT" && AZTEC_NODE_22="$NODE22" timeout 600 \
  "$JUST" --justfile "$REPO_ROOT/Justfile" "$WASI_RECIPE" 2>&1)"
WASI_STATUS=$?
printf '%s\n' "$WASI_OUT" | sed 's/^/     | /'
assert_eq "just $WASI_RECIPE exits 0" "0" "$WASI_STATUS"
assert_contains "…with AZTEC_NODE_22 as the engine under test" \
  "engine under test: $NODE22 (v22." "$WASI_OUT"
assert_contains "…whose control arm, without node-host's loader, died by SIGSEGV" \
  "control (no loader): status null, signal SIGSEGV" "$WASI_OUT"
assert_contains "…while the same probe under the loader survived" \
  "PASS: control dies by SIGSEGV" "$WASI_OUT"
assert_not_contains "…so the run was a measurement, not NOT MEASURABLE" "NOT MEASURABLE" "$WASI_OUT"

# ---------------------------------------------------------------------------------------------------
echo "== 5. CONTROL: on the dev shell's own node 24 the same test cannot measure"
# ---------------------------------------------------------------------------------------------------
CTRL_OUT="$(cd "$REPO_ROOT" && env -u NODE_UNDER_TEST timeout 600 \
  node "verification/$WASI_TEST.mjs" 2>&1)"
CTRL_STATUS=$?
printf '%s\n' "$CTRL_OUT" | sed 's/^/     | /'
assert_eq "on $(node --version 2>/dev/null) the test exits 77, so the pinned engine is what makes 4 a measurement" \
  "77" "$CTRL_STATUS"
assert_contains "…and it says NOT MEASURABLE rather than passing" "NOT MEASURABLE" "$CTRL_OUT"

# ---------------------------------------------------------------------------------------------------
echo "== 6. CONTROL: the analysis in 1 reports an unwired gate and a missing recipe"
# ---------------------------------------------------------------------------------------------------
mutate() { # <out> <kind> <recipe> [<gate>] -> prints the number of lines it changed
  python3 - "$REPO_ROOT/Justfile" "$@" <<'PY'
import re, sys
src, out, kind, recipe = sys.argv[1:5]
lines = open(src, encoding="utf-8").read().split("\n")
changed = 0

def header(line, name):
    # `name:`, `name: deps` or `name params…:` at column 0, and not the assignment `name := …`.
    return (re.match(re.escape(name) + r"(?=[\s:])", line) is not None
            and re.match(re.escape(name) + r"\s*:=", line) is None)

if kind == "unwire":
    # Drop every line of <gate>'s block that names <recipe>: the gate no longer runs it.
    gate = sys.argv[5]
    word = re.compile(r"(?<![\w-])" + re.escape(recipe) + r"(?![\w-])")
    keep, inside = [], False
    for l in lines:
        if l and not l[0].isspace():
            inside = header(l, gate)
        if inside and word.search(l):
            changed += 1
            continue
        keep.append(l)
    lines = keep
elif kind == "drop":
    # Rename <recipe>'s definition: the recipe no longer exists under its name.
    for i, l in enumerate(lines):
        if header(l, recipe):
            lines[i] = recipe + "-gone" + l[len(recipe):]
            changed += 1
open(out, "w", encoding="utf-8").write("\n".join(lines))
print(changed)
PY
}

UNWIRED="$SCRATCH/unwired.just"
assert_ge "the unwiring mutation applied (verify-m17 no longer names $WASI_RECIPE)" \
  1 "$(mutate "$UNWIRED" unwire "$WASI_RECIPE" verify-m17)"
assert_contains "…and the analysis REPORTS it" \
  "MISSING gate verify-m17 does not run $WASI_RECIPE" "$(analyse owned "$UNWIRED")"

DROPPED="$SCRATCH/dropped.just"
assert_ge "the dropping mutation applied (verify-l2-signal-death no longer exists)" \
  1 "$(mutate "$DROPPED" drop verify-l2-signal-death)"
assert_contains "…and the analysis REPORTS it" \
  "MISSING recipe verify-l2-signal-death (for test_replay_driver_names_a_signal_death) does not exist" \
  "$(analyse owned "$DROPPED")"

finish
