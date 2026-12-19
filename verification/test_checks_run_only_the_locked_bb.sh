#!/usr/bin/env bash
# test_checks_run_only_the_locked_bb — a check runs bb.js on the locked bb wrapper or on its WASM
# backend, never on a bb it inherits, and its receipt says which.
#
# THE DEFECT. The Linux dev shell used to export the locked wrapper (nix/bb-native-runtime.nix) as
# BB_BINARY_PATH, keeping a value the caller already had. It now names it only as AZTEC_LOCKED_BB:
# the wrapper is the diffsim's v5 oracle, and a shell-wide BB_BINARY_PATH also reached the replay's
# bb.js 6.x (flake.nix). A caller's own BB_BINARY_PATH still passes through the shell untouched.
# Every check sources lib.sh, whose `_force_bbjs_wasm_backend` used to start with
# `[ -n "${BB_BINARY_PATH:-}" ] && return 0`, and nothing compared the effective bb with the
# locked wrapper or recorded which executable ran. So a check run with an inherited override ran
# on that bb — however protocol-compatible — and its result read as a result of the locked one.
#
# WHAT IS ASSERTED, all against the real dev shell and the real wrapper:
#   1. the dev shell names its wrapper under AZTEC_LOCKED_BB and exports no BB_BINARY_PATH itself;
#   2. a working copy of that wrapper exists elsewhere, with a different digest (the control bb);
#   3. a check that inherits BB_BINARY_PATH=<copy> is refused by name, and so is a real check run
#      inside a dev shell entered with that override — the reproducer, end to end;
#   4. BB_BINARY_PATH = the wrapper runs on the wrapper, and the receipt carries the sha256 of the
#      wrapper, its loader and its payload, computed here independently;
#   5. an unset BB_BINARY_PATH runs with the package default, the locked wrapper;
#   6. with no locked wrapper in the environment the check sets the WASM-forcing sentinel itself
#      and says so, a bb it inherits is refused, and a parent's sentinel is not kept;
#   7. AZTEC_LOCKED_BB is not taken on trust: a copy named there is refused too, whether by its own
#      path, by its real path or by one spelled under /nix/store; a wrapper put in the store with
#      `nix store add-path` that differs from the real one by a comment line is refused; and the
#      wrapper reader takes the exact shape the flake writes and no other line, each of its guards
#      shown alone by a fixture that only that guard refuses. If lib.sh's sentinel exists, a check
#      outside the dev shell is refused (BB_WASM_SENTINEL_EXISTS), shown on a copy of lib.sh whose
#      sentinel is a path in this test's scratch directory;
#   8. outside the checks the developer's override still wins, and the locked name does not
#      follow the caller;
#   9. sourcing lib.sh adds nothing to the sourcing script's stdout, which may be data: the
#      receipt is on stderr;
#  10. a refusal is a precondition, so it exits with the sourcing script's precondition status:
#      the differential runner, for which 1 means a divergence, exits 2 on a refused bb;
#  11. a stale dev shell is refused (STALE_DEV_SHELL): a wrapper whose payload was built from a
#      bb.js version other than the one diffsim/package-lock.json locks, put in the store here with
#      `nix store add-path` with a payload that only prints a word.
#  12. NEGATIVE CONTROL (--mutate): copies of lib.sh (and of the runner) with one guard disabled
#      each, run through this test, must each make it fail; an unmutated copy must pass. Prints
#      "MUTATION KILLED" for each.
#
# Builds nothing and takes no work directory. Needs nix and the Linux dev shell. The store paths it
# adds are a few hundred bytes, the same ones on every run, and no GC root keeps them.
#
# Run: just test-locked-bb   (the recipe also runs --mutate)
# Usage: test_checks_run_only_the_locked_bb.sh [--mutate]

TEST_NAME="test_checks_run_only_the_locked_bb"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_nix
[ "$(uname -s)" = Linux ] \
  || die "the locked bb wrapper is Linux-only (nix/bb-native-runtime.nix); this check needs it"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT INT TERM HUP
SENTINEL="/nonexistent/aztec-avm-runtime-forces-bb-js-onto-its-wasm-backend"
SELF="$VERIFY_DIR/test_checks_run_only_the_locked_bb.sh"
# The lib.sh under test: this tree's, or a copy the --mutate run below hands its children.
export LIB_SH="${LOCKED_BB_TEST_LIB:-$VERIFY_DIR/lib.sh}"
[ -f "$LIB_SH" ] || die "no $LIB_SH"

# mirror_tree <dir>: <dir>/verification holds a symbolic link to every file of this tree's
# verification/, and <dir>/diffsim is this tree's, so a copy of one file put there is sourced the way
# the original is: lib.sh finds diffsim/package-lock.json, the runner finds lib.sh beside it.
mirror_tree() {
  local d="$1" f
  mkdir -p "$d/verification" || return 1
  for f in "$VERIFY_DIR"/*; do ln -s "$f" "$d/verification/${f##*/}" || return 1; done
  ln -s "$REPO_ROOT/diffsim" "$d/diffsim"
}
# mutate_file <dir> <file> <old> <new>: replace that file's link in <dir>/verification with a copy
# in which the one occurrence of <old> is <new>; fail if <old> is not there exactly once.
mutate_file() {
  local d="$1" f="$2" old="$3" new="$4" text rest
  text="$(<"$VERIFY_DIR/$f")" || return 1
  rest="${text#*"$old"}"
  [ "$rest" != "$text" ] && [ "${rest#*"$old"}" = "$rest" ] || return 1
  rm -f "$d/verification/$f"
  printf '%s\n' "${text/"$old"/"$new"}" >"$d/verification/$f" || return 1
  chmod 0755 "$d/verification/$f"
  ! cmp -s "$VERIFY_DIR/$f" "$d/verification/$f"
}

if [ "${1:-}" = "--mutate" ]; then
  # Each mutation disables one guard: `name#|#file#|#old#|#new`, where <old> must occur in <file>
  # exactly once.
  MUTATIONS=(
    'refusal-exits-1#|#lib.sh#|#  exit "${WORK_DIR_PRECONDITION_EXIT:-1}"#|#  exit 1'
    'runner-sets-status-after-lib#|#run_avm_differential.sh#|#WORK_DIR_PRECONDITION_EXIT=2
. "$VERIFY_DIR/lib.sh"#|#. "$VERIFY_DIR/lib.sh"
WORK_DIR_PRECONDITION_EXIT=2'
    'no-store-location#|#lib.sh#|#      /nix/store/*/bin/bb) _bb_canonical#|#      *) _bb_canonical'
    'reader-verdict-ignored#|#lib.sh#|#_bb_canonical "$locked" && _bb_wrapper_parts "$locked" && verified=1#|#_bb_canonical "$locked" && { _bb_wrapper_parts "$locked"; verified=1; }'
    'no-stale-check#|#lib.sh#|#    _bb_refuse_stale "$_BB_PAYLOAD"#|#    :'
    'content-not-path#|#lib.sh#|#if [ -z "$got" ] || [ "$got" != "$want" ]; then#|#if [ -z "$got" ] || ! cmp -s "$got" "$want"; then'
    'no-sentinel-exists#|#lib.sh#|#[ ! -e "$sentinel" ] || _bb_refuse#|#true || _bb_refuse'
    'wrapper-need-not-be-executable#|#lib.sh#|#[ -f "$w" ] && [ -r "$w" ] && [ -x "$w" ] || return 1#|#[ -f "$w" ] || return 1'
    'no-size-cap#|#lib.sh#|#[ "$size" -le 4096 ]#|#[ "$size" -le 1000000000 ]'
    'any-shebang#|#lib.sh#|#'"'"'#!/nix/store/'"'"'*) continue ;; *) return 1 ;;#|#*) continue ;;'
    'second-exec-allowed#|#lib.sh#|#[ "$found" = 0 ] && [ "${words[0]}" = exec ] || return 1#|#[ "${words[0]}" = exec ] || return 1'
    'any-library-path#|#lib.sh#|#[ "${words[1]%/*}" = "${words[3]}" ] || return 1#|#true || return 1'
    'parts-need-not-exist#|#lib.sh#|#[ -f "${words[1]}" ] && [ -x "${words[1]}" ] && [ -f "${words[4]}" ] && [ -x "${words[4]}" ] \
      || return 1#|#true'
    'parts-need-not-be-canonical#|#lib.sh#|#_bb_canonical "${words[1]}" && _bb_canonical "${words[4]}" || return 1#|#true'
  )
  # run_child <dir> <log>: this test against <dir>'s lib.sh; prints its exit status. A child counts
  # as failing only when it ran to its summary line and that line counts a failure: a child that
  # could not run at all proves nothing about the mutation.
  run_child() {
    LOCKED_BB_TEST_LIB="$1/verification/lib.sh" bash "$SELF" >"$2" 2>&1
    printf '%s\n' "$?"
  }
  SUMMARY_RE="^$TEST_NAME: [0-9]+ assertion\(s\), "
  mirror_tree "$SCRATCH/control" || die "could not build the unmutated copy"
  rc="$(run_child "$SCRATCH/control" "$SCRATCH/control.log")"
  if [ "$rc" = 0 ] && grep -Eq "${SUMMARY_RE}0 failure\(s\)$" "$SCRATCH/control.log"; then
    pass "the test passes against an unmutated copy of the tree"
  else
    fail "the test does not pass against an unmutated copy (exit $rc); every kill below is void"
    sed 's/^/    | /' "$SCRATCH/control.log" >&2
    finish
  fi
  for m in "${MUTATIONS[@]}"; do
    sep='#|#'
    name="${m%%"$sep"*}"; m="${m#*"$sep"}"; file="${m%%"$sep"*}"; m="${m#*"$sep"}"
    old="${m%%"$sep"*}"; new="${m#*"$sep"}"
    d="$SCRATCH/mut-$name"
    mirror_tree "$d" || die "could not build the tree for mutation '$name'"
    if ! mutate_file "$d" "$file" "$old" "$new"; then
      fail "mutation '$name' changed nothing: the text it targets is not in $file exactly once"
      continue
    fi
    rc="$(run_child "$d" "$SCRATCH/$name.log")"
    if [ "$rc" != 0 ] && grep -Eq "${SUMMARY_RE}[1-9][0-9]* failure\(s\)$" "$SCRATCH/$name.log"; then
      echo "MUTATION KILLED: $name ($(grep -c '^  FAIL ' "$SCRATCH/$name.log") failing assertion(s), first: $(grep -m1 '^  FAIL ' "$SCRATCH/$name.log" | cut -c8-))"
      pass "the test fails against the '$name' mutation"
    else
      fail "the test does not fail against the '$name' mutation (exit $rc); see below"
      sed 's/^/    | /' "$SCRATCH/$name.log" >&2
    fi
  done
  finish
  exit 0   # finish exits only on failure
fi

sha() { # <file> -> its sha256
  local d
  d="$(sha256sum <"$1")" || return 1
  printf '%s\n' "${d%% *}"
}

# devshell <env-args...> -- <script>: <script> inside THIS repository's dev shell, entered under
# `env <env-args>`, so the caller's own bb variables are whatever the arguments make them.
devshell() {
  local -a envargs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envargs+=("$1"); shift; done
  shift
  ( cd "$REPO_ROOT" && env "${envargs[@]}" nix develop --command bash -c "$1" )
}

# THE PROBE IS A CHECK: it sources lib.sh, says which bb it would hand bb.js and what that bb
# reports, makes one assertion and finishes. A refusal therefore shows up exactly as it would for
# any check in this tree. Both are read in a child process, which is what bb.js is: a value lib.sh
# set but did not export reads there as <unset>, not as the value the probe's own shell holds.
PROBE="$SCRATCH/probe.sh"
cat >"$PROBE" <<'SH'
#!/usr/bin/env bash
TEST_NAME=bb_probe
. "$LIB_SH"
printf 'effective=%s\n' "$(bash -c 'printf "%s" "${BB_BINARY_PATH-<unset>}"')"
printf 'ran=%s\n' "$(bash -c '"$BB_BINARY_PATH" --version' 2>/dev/null || printf 'no-native-bb')"
pass "the probe ran"
finish
SH
chmod +x "$PROBE"
# A script that only sources lib.sh, as a library's subshell does when its stdout is the data.
QUIET="$SCRATCH/quiet.sh"
cat >"$QUIET" <<'SH'
#!/usr/bin/env bash
TEST_NAME=bb_quiet
. "$LIB_SH"
SH
chmod +x "$QUIET"
assert_eq "the test's sentinel is lib.sh's" \
  "$SENTINEL" "$(sed -n 's/^_BB_WASM_SENTINEL="\(.*\)"$/\1/p' "$LIB_SH")"
assert_false "…and it does not exist" test -e "$SENTINEL"

# A PROBE'S OUTPUT IS INDENTED BEFORE IT IS READ. It contains a summary line, and a failing
# assertion below prints its haystack: at column 0 that line would be counted by a sweep as the
# summary of a check called `bb_probe`.
indent_files() { local f; for f in "$@"; do [ -f "$f" ] && sed -i 's/^/    | /' "$f"; done; return 0; }

# run_script <script> <arm> <env-args...>: <script> under `env <env-args>`; leaves
# <arm>.out/.err/.rc. `env` takes its `-u NAME` options before any NAME=VALUE, so callers put
# them first.
run_script() {
  local script="$1" arm="$2"; shift 2
  env "$@" bash "$script" >"$SCRATCH/$arm.out" 2>"$SCRATCH/$arm.err"
  printf '%s\n' "$?" >"$SCRATCH/$arm.rc"
  indent_files "$SCRATCH/$arm.out" "$SCRATCH/$arm.err"
}
run_probe() { run_script "$PROBE" "$@"; }
arm_out() { cat "$SCRATCH/$1.out"; }
arm_err() { cat "$SCRATCH/$1.err"; }
arm_rc() { cat "$SCRATCH/$1.rc"; }

# ---------------------------------------------------------------------------
echo "== 1. the locked wrapper, as the dev shell names it to a caller that brings no bb"
# ---------------------------------------------------------------------------
NAMES="$(devshell -u BB_BINARY_PATH -u AZTEC_LOCKED_BB -- \
  'printf "default-bb=%s\nlocked-bb=%s\n" "${BB_BINARY_PATH-<unset>}" "${AZTEC_LOCKED_BB-}"' 2>"$SCRATCH/names.err")" \
  || die "nix develop failed in $REPO_ROOT: $(tail -5 "$SCRATCH/names.err")"
DEFAULT="$(printf '%s\n' "$NAMES" | sed -n 's/^default-bb=//p' | tail -1)"
LOCKED="$(printf '%s\n' "$NAMES" | sed -n 's/^locked-bb=//p' | tail -1)"
# The shell exports no BB_BINARY_PATH of its own: the wrapper is the diffsim's v5 oracle, and as a
# shell-wide default it reached the replay's bb.js 6.x as well (flake.nix, replay/src/bb_binary.ts).
assert_eq "the dev shell exports no BB_BINARY_PATH of its own" "<unset>" "$DEFAULT"
WRAPPER="$LOCKED"
assert_nix_store "the dev shell names its locked wrapper under AZTEC_LOCKED_BB, a store path" "$WRAPPER"
[ -x "$WRAPPER" ] || die "the dev shell's locked bb is not an executable: [$WRAPPER]"

# The wrapper's shape, read here with sed rather than with lib.sh's reader, so the digests below
# are an independent computation and not lib.sh agreeing with itself.
LOADER="$(sed -n 's|^exec \(/nix/store/[^ ]*\) .*$|\1|p' "$WRAPPER")"
LIBDIR="$(sed -n 's|^ *--library-path \(/nix/store/[^ ]*\) .*$|\1|p' "$WRAPPER")"
PAYLOAD="$(sed -n 's|^ *\(/nix/store/[^ ]*/libexec/bb-original\) "\$@"$|\1|p' "$WRAPPER")"
assert_nix_store "the wrapper execs a loader from the store" "$LOADER"
assert_eq "…the loader of the libc it puts on the library path" "$LIBDIR" "${LOADER%/*}"
assert_nix_store "…and runs the original payload from the store" "$PAYLOAD"
[ -f "$LOADER" ] && [ -f "$PAYLOAD" ] || die "the wrapper names a loader or payload that is not there"
VERSION="$("$WRAPPER" --version 2>/dev/null)"
assert_true "the locked wrapper runs and reports a version" test -n "$VERSION"
W_SHA="$(sha "$WRAPPER")"; L_SHA="$(sha "$LOADER")"; P_SHA="$(sha "$PAYLOAD")"
note "wrapper $W_SHA  loader $L_SHA  payload $P_SHA  ($VERSION)"

# ---------------------------------------------------------------------------
echo "== 2. the control bb: working, protocol-compatible, and not the locked wrapper"
# ---------------------------------------------------------------------------
mkdir -p "$SCRATCH/elsewhere"
COPY="$SCRATCH/elsewhere/bb"
# The store keeps its files 0555 and `cp` keeps that mode: make the copy writable before appending
# to it, or the append fails for anyone but root and the "copy" is the wrapper byte for byte.
cp "$WRAPPER" "$COPY"
chmod 0755 "$COPY"
printf '# a copy of the locked wrapper, not the wrapper\n' >>"$COPY"
assert_eq "the copy runs the same bb" "$VERSION" "$("$COPY" --version 2>/dev/null)"
assert_true "…with a different digest" test "$(sha "$COPY")" != "$W_SHA"

# ---------------------------------------------------------------------------
echo "== 3. THE DEFECT: a check that inherits BB_BINARY_PATH=<copy> is refused by name"
# ---------------------------------------------------------------------------
run_probe override BB_BINARY_PATH="$COPY" AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "the check does not start" "1" "$(arm_rc override)"
assert_not_contains "…and never hands bb.js the copy" "effective=$COPY" "$(arm_out override)"
assert_not_contains "…or runs it" "ran=$VERSION" "$(arm_out override)"
assert_contains "the refusal is named" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err override)"
assert_contains "…names the inherited bb" "BB_BINARY_PATH=$COPY" "$(arm_err override)"
assert_contains "…and the locked wrapper it is not" "AZTEC_LOCKED_BB=$WRAPPER" "$(arm_err override)"
assert_contains "a sweep counts the refusal as a failure, not as an absence" \
  "bb_probe: 0 assertion(s), 1 failure(s)" "$(arm_out override)"

# The reproducer as reported: enter the dev shell with the override, then run checks inside it —
# the probe, and a real check from this tree. The paths go in through the environment, because the
# script is a `bash -c` string.
REPRO="$(devshell BB_BINARY_PATH="$COPY" P_PROBE="$PROBE" P_DIR="$SCRATCH" \
  P_REAL="$VERIFY_DIR/test_large_assignment_survives_an_exported_name.sh" -- '
    printf "shell-bb=%s\n" "$BB_BINARY_PATH"
    bash "$P_PROBE" >"$P_DIR/repro.out" 2>"$P_DIR/repro.err"; printf "probe-rc=%s\n" "$?"
    bash "$P_REAL" >"$P_DIR/real.out" 2>"$P_DIR/real.err"; printf "real-rc=%s\n" "$?"
  ' 2>"$SCRATCH/repro.shell.err")"
indent_files "$SCRATCH/repro.out" "$SCRATCH/repro.err" "$SCRATCH/real.out" "$SCRATCH/real.err"
assert_contains "inside a dev shell entered with the override, the shell keeps it" \
  "shell-bb=$COPY" "$REPRO"
assert_eq "…and a check run there does not start" "probe-rc=1" "$(printf '%s\n' "$REPRO" | grep '^probe-rc=')"
assert_contains "…refused by name" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err repro)"
assert_not_contains "…without handing bb.js the copy" "effective=$COPY" "$(arm_out repro)"
assert_eq "a real check from this tree is refused the same way" "real-rc=1" \
  "$(printf '%s\n' "$REPRO" | grep '^real-rc=')"
assert_contains "…by the same name" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err real)"

# ---------------------------------------------------------------------------
echo "== 4. control: BB_BINARY_PATH = the locked wrapper runs on it, with a receipt"
# ---------------------------------------------------------------------------
run_probe wrapper BB_BINARY_PATH="$WRAPPER" AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "the check runs" "0" "$(arm_rc wrapper)"
assert_contains "…handing bb.js the locked wrapper" "effective=$WRAPPER" "$(arm_out wrapper)"
assert_contains "…which runs" "ran=$VERSION" "$(arm_out wrapper)"
# The receipt is on stderr (section 9 says why), which a transcript carries with stdout.
assert_contains "the receipt says the entry point set it, to the locked wrapper, and what it inherited" \
  "bb receipt: BB_BINARY_PATH=$WRAPPER set by this entry point: the locked wrapper (AZTEC_LOCKED_BB); inherited: BB_BINARY_PATH=$WRAPPER" \
  "$(arm_err wrapper)"
assert_contains "…the executable's digest" "bb receipt: executable sha256=$W_SHA $WRAPPER" "$(arm_err wrapper)"
assert_contains "…the loader's" "bb receipt: loader sha256=$L_SHA $LOADER" "$(arm_err wrapper)"
assert_contains "…and the payload's" "bb receipt: payload sha256=$P_SHA $PAYLOAD" "$(arm_err wrapper)"

# "Resolves to" the wrapper: a symlink to it is the wrapper, and what bb.js gets is the locked name.
mkdir -p "$SCRATCH/link"
ln -s "$WRAPPER" "$SCRATCH/link/bb"
run_probe symlink BB_BINARY_PATH="$SCRATCH/link/bb" AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "a symlink that resolves to the wrapper runs" "0" "$(arm_rc symlink)"
assert_contains "…on the locked name, not the inherited spelling" "effective=$WRAPPER" "$(arm_out symlink)"

# ---------------------------------------------------------------------------
echo "== 5. control: an unset BB_BINARY_PATH runs with the package default"
# ---------------------------------------------------------------------------
run_probe unset -u BB_BINARY_PATH AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "the check runs" "0" "$(arm_rc unset)"
assert_contains "…on the locked wrapper" "effective=$WRAPPER" "$(arm_out unset)"
assert_contains "…and the receipt says the entry point set it, inheriting nothing" \
  "bb receipt: BB_BINARY_PATH=$WRAPPER set by this entry point: the locked wrapper (AZTEC_LOCKED_BB); inherited: BB_BINARY_PATH unset" \
  "$(arm_err unset)"
assert_contains "…with the payload's digest" "bb receipt: payload sha256=$P_SHA $PAYLOAD" "$(arm_err unset)"
UNSET_SHELL="$(devshell -u BB_BINARY_PATH -u AZTEC_LOCKED_BB P_PROBE="$PROBE" P_DIR="$SCRATCH" -- '
    bash "$P_PROBE" >"$P_DIR/unset_shell.out" 2>"$P_DIR/unset_shell.err"; printf "probe-rc=%s\n" "$?"
  ' 2>/dev/null)"
indent_files "$SCRATCH/unset_shell.out" "$SCRATCH/unset_shell.err"
assert_contains "a dev shell entered with no override runs a check" "probe-rc=0" "$UNSET_SHELL"
assert_contains "…on the locked wrapper" "effective=$WRAPPER" "$(arm_out unset_shell)"

# ---------------------------------------------------------------------------
echo "== 6. no locked wrapper in the environment (not the Linux dev shell)"
# ---------------------------------------------------------------------------
run_probe nowrapper -u BB_BINARY_PATH -u AZTEC_LOCKED_BB
assert_eq "the check runs" "0" "$(arm_rc nowrapper)"
assert_contains "…with the WASM-forcing sentinel" "effective=$SENTINEL" "$(arm_out nowrapper)"
assert_contains "…so no native bb runs" "ran=no-native-bb" "$(arm_out nowrapper)"
assert_contains "…and the receipt says the entry point set the sentinel itself" \
  "bb receipt: BB_BINARY_PATH=$SENTINEL set by this entry point: the WASM-forcing sentinel" \
  "$(arm_err nowrapper)"
assert_contains "…having inherited nothing" "inherited: BB_BINARY_PATH unset" "$(arm_err nowrapper)"

run_probe nowrapper_override -u AZTEC_LOCKED_BB BB_BINARY_PATH="$COPY"
assert_eq "an inherited bb with no locked wrapper to vouch for it does not start" \
  "1" "$(arm_rc nowrapper_override)"
assert_contains "…refused by name" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err nowrapper_override)"
assert_contains "…saying that no locked wrapper is named" "AZTEC_LOCKED_BB is unset" "$(arm_err nowrapper_override)"
assert_not_contains "…without running the copy" "ran=$VERSION" "$(arm_out nowrapper_override)"

# A parent check exports the sentinel to the checks it runs; the sentinel names no bb, so a child
# accepts it — and still decides for itself rather than keeping it.
run_probe child_sentinel -u AZTEC_LOCKED_BB BB_BINARY_PATH="$SENTINEL"
assert_eq "a child that inherits the sentinel runs" "0" "$(arm_rc child_sentinel)"
assert_contains "…and records it as its own choice" \
  "bb receipt: BB_BINARY_PATH=$SENTINEL set by this entry point: the WASM-forcing sentinel" \
  "$(arm_err child_sentinel)"
assert_contains "…naming what it inherited" "inherited: BB_BINARY_PATH=$SENTINEL" "$(arm_err child_sentinel)"
run_probe sentinel_in_shell BB_BINARY_PATH="$SENTINEL" AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "an inherited sentinel where the locked wrapper exists runs" "0" "$(arm_rc sentinel_in_shell)"
assert_contains "…on the locked wrapper: an inherited value is not kept" \
  "effective=$WRAPPER" "$(arm_out sentinel_in_shell)"

# ---------------------------------------------------------------------------
echo "== 7. AZTEC_LOCKED_BB is verified, not trusted"
# ---------------------------------------------------------------------------
run_probe forged BB_BINARY_PATH="$COPY" AZTEC_LOCKED_BB="$COPY"
assert_eq "naming the copy as the locked wrapper too does not start the check" "1" "$(arm_rc forged)"
assert_contains "…refused by name" "cannot run: LOCKED_BB_UNVERIFIED" "$(arm_err forged)"
assert_contains "…as a file that is not a wrapper it can verify" \
  "is not a locked bb wrapper this check can verify" "$(arm_err forged)"
assert_not_contains "…without running the copy" "ran=$VERSION" "$(arm_out forged)"
run_probe forged_payload -u BB_BINARY_PATH AZTEC_LOCKED_BB="$PAYLOAD"
assert_eq "naming the bare payload as the locked wrapper does not start the check" \
  "1" "$(arm_rc forged_payload)"
assert_contains "…refused by name" "cannot run: LOCKED_BB_UNVERIFIED" "$(arm_err forged_payload)"
# A path that only starts with the store is not in it: /nix/store/../.. climbs back out, here to a
# byte-for-byte copy at a …/bin/bb path, which has the wrapper's shape and so must be refused for
# where it is.
mkdir -p "$SCRATCH/exact/bin"
EXACT="$SCRATCH/exact/bin/bb"
cp "$WRAPPER" "$EXACT"
chmod 0755 "$EXACT"
SPELLED="/nix/store/../..$EXACT"
run_probe forged_spelling BB_BINARY_PATH="$SPELLED" AZTEC_LOCKED_BB="$SPELLED"
assert_eq "naming a copy by a path spelled under /nix/store does not start the check" \
  "1" "$(arm_rc forged_spelling)"
assert_contains "…refused by name" "cannot run: LOCKED_BB_UNVERIFIED" "$(arm_err forged_spelling)"
assert_not_contains "…without handing bb.js the copy" "effective=$SPELLED" "$(arm_out forged_spelling)"
# The same byte-for-byte copy by its own path, with nothing inherited: only the location check
# (a /nix/store/…/bin/bb) refuses it, since its shape is the wrapper's.
run_probe exact_locked -u BB_BINARY_PATH AZTEC_LOCKED_BB="$(readlink -f "$EXACT")"
assert_eq "naming an exact copy outside the store as the locked wrapper does not start the check" \
  "1" "$(arm_rc exact_locked)"
assert_contains "…refused by name" "cannot run: LOCKED_BB_UNVERIFIED" "$(arm_err exact_locked)"
assert_not_contains "…without handing bb.js anything" "effective=" "$(arm_out exact_locked)"
# And the same copy inherited where the real wrapper is locked: equal bytes are not the wrapper.
run_probe exact_inherited BB_BINARY_PATH="$EXACT" AZTEC_LOCKED_BB="$WRAPPER"
assert_eq "inheriting an exact copy of the locked wrapper does not start the check" \
  "1" "$(arm_rc exact_inherited)"
assert_contains "…refused by name" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err exact_inherited)"

# A store path CAN be made to hold a forgery, without a build: `nix store add-path`. The real
# wrapper plus one comment line, at a canonical /nix/store/…/bin/bb, must be refused by the reader.
mkdir -p "$SCRATCH/forged-store/bin"
{ cat "$WRAPPER"; printf '# not the locked wrapper\n'; } >"$SCRATCH/forged-store/bin/bb"
chmod 0755 "$SCRATCH/forged-store/bin/bb"
FORGED_STORE="$(nix store add-path --name aztec-locked-bb-test-forged "$SCRATCH/forged-store" 2>"$SCRATCH/add-path.err")" \
  || die "nix store add-path failed: $(tail -5 "$SCRATCH/add-path.err")"
FORGED_STORE="$FORGED_STORE/bin/bb"
assert_eq "the forged wrapper is a canonical store file" "$FORGED_STORE" "$(readlink -f "$FORGED_STORE")"
run_probe forged_store BB_BINARY_PATH="$FORGED_STORE" AZTEC_LOCKED_BB="$FORGED_STORE"
assert_eq "naming a store wrapper that is the real one plus a comment does not start the check" \
  "1" "$(arm_rc forged_store)"
assert_contains "…refused by name" "cannot run: LOCKED_BB_UNVERIFIED" "$(arm_err forged_store)"
assert_contains "…as a file that is not a wrapper it can verify" \
  "is not a locked bb wrapper this check can verify" "$(arm_err forged_store)"
assert_not_contains "…without running it" "ran=$VERSION" "$(arm_out forged_store)"

# The reader itself: the real wrapper is read, and the same lines with a comment after them, or a
# command before the exec, are not.
mkdir -p "$SCRATCH/extra"
EXTRA="$SCRATCH/extra/bb"
{ sed -n 1p "$WRAPPER"; printf 'echo "this runs before the exec" >&2\n'; sed -n '2,$p' "$WRAPPER"; } >"$EXTRA"
chmod 0755 "$EXTRA"
READS="$(bash -c '
  TEST_NAME=bb_reader
  . "$LIB_SH" 2>/dev/null
  for f in "$@"; do
    if _bb_wrapper_parts "$f"; then printf "read %s loader=%s payload=%s\n" "$f" "$_BB_LOADER" "$_BB_PAYLOAD"
    else printf "refused %s\n" "$f"; fi
  done' bb_reader "$WRAPPER" "$COPY" "$EXTRA" 2>&1)"
assert_contains "the wrapper reader reads the locked wrapper, loader and payload as computed here" \
  "read $WRAPPER loader=$LOADER payload=$PAYLOAD" "$READS"
assert_contains "…refuses the same lines with a comment after them" "refused $COPY" "$READS"
assert_contains "…and the same lines with a command before the exec" "refused $EXTRA" "$READS"

# Each guard of the reader alone. Every fixture is the one-line wrapper below with one thing
# changed, so only the guard named beside it can refuse it (the --mutate run shows which survive).
SHEBANG="$(sed -n '1s/^#!//p' "$WRAPPER")"
case "$SHEBANG" in /nix/store/*/bin/*) ;; *) die "the wrapper's shebang is not a store executable: [$SHEBANG]" ;; esac
BASHDIR="${SHEBANG%/*}"
SPELL() { printf '/nix/store/../store/%s\n' "${1#/nix/store/}"; }
fixture() { # <name> <shebang> <loader> <library-path> <payload> [<blank-lines> [<exec-lines>]]
  local f="$SCRATCH/reader/$1/bb" i
  mkdir -p "${f%/*}"
  {
    printf '#!%s\n' "$2"
    for ((i = 0; i < ${6:-0}; i++)); do printf '\n'; done
    for ((i = 0; i < ${7:-1}; i++)); do printf 'exec %s --library-path %s %s "$@"\n' "$3" "$4" "$5"; done
  } >"$f"
  chmod 0755 "$f"
}
fixture one-line        "$SHEBANG" "$LOADER" "$LIBDIR" "$PAYLOAD"
fixture sh-shebang      /bin/sh    "$LOADER" "$LIBDIR" "$PAYLOAD"                   # shebang
fixture bash-libpath    "$SHEBANG" "$LOADER" "$BASHDIR" "$PAYLOAD"                  # library path
fixture spelled-loader  "$SHEBANG" "$(SPELL "$LOADER")" "$(SPELL "$LIBDIR")" "$PAYLOAD" # canonical
fixture spelled-payload "$SHEBANG" "$LOADER" "$LIBDIR" "$(SPELL "$PAYLOAD")"        # canonical
fixture bash-loader     "$SHEBANG" "$SHEBANG" "$BASHDIR" "$PAYLOAD"                 # loader name
fixture bash-payload    "$SHEBANG" "$LOADER" "$LIBDIR" "$SHEBANG"                   # payload name
fixture padded          "$SHEBANG" "$LOADER" "$LIBDIR" "$PAYLOAD" 5000              # size cap
fixture double-exec     "$SHEBANG" "$LOADER" "$LIBDIR" "$PAYLOAD" 0 2               # one exec
fixture absent-loader   "$SHEBANG" "$LOADER.absent" "$LIBDIR" "$PAYLOAD"            # parts exist
fixture mode-0644       "$SHEBANG" "$LOADER" "$LIBDIR" "$PAYLOAD"                   # executable
chmod 0644 "$SCRATCH/reader/mode-0644/bb"
assert_true "the padded fixture is over the reader's 4096 bytes" \
  test "$(wc -c <"$SCRATCH/reader/padded/bb")" -gt 4096
GUARDS="$(bash -c '
  TEST_NAME=bb_reader
  . "$LIB_SH" 2>/dev/null
  for f in "$@"; do
    n="${f%/bb}"; n="${n##*/}"
    if _bb_wrapper_parts "$f"; then printf "read %s loader=%s payload=%s\n" "$n" "$_BB_LOADER" "$_BB_PAYLOAD"
    else printf "refused %s\n" "$n"; fi
  done' bb_reader "$SCRATCH"/reader/*/bb 2>&1)"
assert_contains "the reader reads a hand-written one-line wrapper (the positive control)" \
  "read one-line loader=$LOADER payload=$PAYLOAD" "$GUARDS"
for n in sh-shebang bash-libpath spelled-loader spelled-payload bash-loader bash-payload padded \
  double-exec absent-loader mode-0644; do
  assert_contains "…and refuses the fixture $n" "refused $n" "$GUARDS"
done

# If the sentinel path exists it forces nothing. lib.sh's own is under /nonexistent, so a copy whose
# sentinel is in this test's scratch directory stands for it; the copy differs in that line alone.
SENT_TREE="$SCRATCH/sentinel-tree"
mirror_tree "$SENT_TREE" || die "could not build the sentinel tree"
rm -f "$SENT_TREE/verification/lib.sh"
sed "s|^_BB_WASM_SENTINEL=\".*\"\$|_BB_WASM_SENTINEL=\"$SCRATCH/sentinel-exists\"|" "$LIB_SH" \
  >"$SENT_TREE/verification/lib.sh"
assert_eq "the sentinel copy of lib.sh differs from it in one line" "1" \
  "$(diff "$LIB_SH" "$SENT_TREE/verification/lib.sh" | grep -c '^>')"
: >"$SCRATCH/sentinel-exists"
run_probe sentinel_exists -u BB_BINARY_PATH -u AZTEC_LOCKED_BB LIB_SH="$SENT_TREE/verification/lib.sh"
assert_eq "with the sentinel present and no locked wrapper the check does not start" \
  "1" "$(arm_rc sentinel_exists)"
assert_contains "…refused by name" "cannot run: BB_WASM_SENTINEL_EXISTS" "$(arm_err sentinel_exists)"
assert_not_contains "…without handing bb.js anything" "effective=" "$(arm_out sentinel_exists)"

# ---------------------------------------------------------------------------
echo "== 8. outside the checks: the developer's override wins, the locked name does not move"
# ---------------------------------------------------------------------------
DEV="$(devshell BB_BINARY_PATH="$COPY" AZTEC_LOCKED_BB="$COPY" -- '
    printf "shell-bb=%s\n" "$BB_BINARY_PATH"
    printf "shell-locked=%s\n" "${AZTEC_LOCKED_BB-}"
    printf "shell-ran=%s\n" "$("$BB_BINARY_PATH" --version 2>/dev/null)"
  ' 2>/dev/null)"
assert_contains "nix develop keeps the developer's BB_BINARY_PATH" "shell-bb=$COPY" "$DEV"
assert_contains "…and the developer's bb is what runs there" "shell-ran=$VERSION" "$DEV"
assert_contains "…but AZTEC_LOCKED_BB is the flake's wrapper, whatever the caller brought" \
  "shell-locked=$WRAPPER" "$DEV"
# Read-only inside a shell that sourced the environment, so a later assignment cannot repoint it.
# The environment is evaluated with this test's own TMPDIR and no inherited NIX_BUILD_TOP, so the
# directory it makes is in $SCRATCH (the trap removes it) and the caller's is never touched.
mkdir -p "$SCRATCH/ro-tmp"
(cd "$REPO_ROOT" && nix print-dev-env >"$SCRATCH/ro.env" 2>"$SCRATCH/ro.env.err") \
  || die "nix print-dev-env failed in $REPO_ROOT: $(tail -5 "$SCRATCH/ro.env.err")"
RO="$(cd "$REPO_ROOT" && env -u AZTEC_LOCKED_BB -u NIX_BUILD_TOP TMPDIR="$SCRATCH/ro-tmp" bash -c '
  eval "$(cat "$1")" >/dev/null 2>&1
  printf "ro-locked=%s\n" "${AZTEC_LOCKED_BB-}"
  if ( AZTEC_LOCKED_BB=/elsewhere ) 2>/dev/null; then echo "ro-assign=accepted"; else echo "ro-assign=refused"; fi
' ro "$SCRATCH/ro.env" 2>/dev/null)"
assert_contains "the dev environment sets AZTEC_LOCKED_BB" "ro-locked=$WRAPPER" "$RO"
assert_contains "…read-only" "ro-assign=refused" "$RO"

# ---------------------------------------------------------------------------
echo "== 9. sourcing lib.sh adds nothing to the stdout of the script that sources it"
# ---------------------------------------------------------------------------
# A script's stdout may be data: `test_prepared_tree_rejects_stale_inputs` reads its patch stacks
# out of a subshell that sources lib.sh, and counts the lines. So the receipt is on stderr.
run_script "$QUIET" quiet_wrapper BB_BINARY_PATH="$WRAPPER" AZTEC_LOCKED_BB="$WRAPPER"
run_script "$QUIET" quiet_unset -u BB_BINARY_PATH AZTEC_LOCKED_BB="$WRAPPER"
run_script "$QUIET" quiet_nowrapper -u BB_BINARY_PATH -u AZTEC_LOCKED_BB
for arm in quiet_wrapper quiet_unset quiet_nowrapper; do
  assert_eq "$arm: a script that only sources lib.sh runs" "0" "$(arm_rc "$arm")"
  assert_eq "…and its stdout is empty" "" "$(arm_out "$arm")"
  assert_contains "…while its receipt is on stderr" "bb receipt: BB_BINARY_PATH=" "$(arm_err "$arm")"
done

# ---------------------------------------------------------------------------
echo "== 10. a refusal is a precondition: the differential runner exits 2, not its divergence 1"
# ---------------------------------------------------------------------------
# run_avm_differential.sh says 1 is a divergence and 2 an unmet precondition. Its work directory is
# put under a regular file, so that if the refusal ever stopped happening the runner would stop at
# its own work-directory precondition, still exit 2 but without the refusal's name, and build
# nothing.
RUNNER="$(dirname "$LIB_SH")/run_avm_differential.sh"
: >"$SCRATCH/not-a-directory"
run_script "$RUNNER" runner BB_BINARY_PATH="$COPY" AZTEC_LOCKED_BB="$WRAPPER" \
  M8_WORK="$SCRATCH/not-a-directory/m8"
assert_eq "the differential runner with an inherited copy of the wrapper exits 2" "2" "$(arm_rc runner)"
assert_contains "…refused by name" "run_avm_differential: cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err runner)"
assert_not_contains "…before anything of its own ran" "work directory" "$(arm_err runner)"
# A check with no precondition status of its own still exits 1 (section 3), as before.

# ---------------------------------------------------------------------------
echo "== 11. a stale dev shell: the locked wrapper runs a bb.js other than the one this tree locks"
# ---------------------------------------------------------------------------
LOCK_VERSION="$(bash -c 'TEST_NAME=bb_lock; . "$LIB_SH" 2>/dev/null; _bb_locked_bbjs_version "$1"' \
  bb_lock "$REPO_ROOT/diffsim/package-lock.json")"
PAYLOAD_NAME="${PAYLOAD#/nix/store/}"; PAYLOAD_NAME="${PAYLOAD_NAME%%/*}"
assert_eq "lib.sh reads the bb.js version the locked wrapper's payload was built from out of the lock file" \
  "${PAYLOAD_NAME#*-aztec-bb-original-payload-}" "$LOCK_VERSION"
# A wrapper of the real shape, the real loader, and a payload named for another version. The payload
# is a two-line script the loader cannot even start, so nothing it does is mistaken for bb.
mkdir -p "$SCRATCH/stale-payload/libexec" "$SCRATCH/stale-wrapper/bin"
printf '#!/bin/sh\nexit 0\n' >"$SCRATCH/stale-payload/libexec/bb-original"
chmod 0755 "$SCRATCH/stale-payload/libexec/bb-original"
STALE_PAYLOAD="$(nix store add-path --name aztec-bb-original-payload-0.0.0-locked-bb-test \
  "$SCRATCH/stale-payload" 2>"$SCRATCH/add-path.err")" \
  || die "nix store add-path failed: $(tail -5 "$SCRATCH/add-path.err")"
{
  printf '#!%s\n' "$SHEBANG"
  printf 'exec %s \\\n  --library-path %s \\\n  %s "$@"\n' "$LOADER" "$LIBDIR" "$STALE_PAYLOAD/libexec/bb-original"
} >"$SCRATCH/stale-wrapper/bin/bb"
chmod 0755 "$SCRATCH/stale-wrapper/bin/bb"
STALE="$(nix store add-path --name aztec-locked-bb-test-stale "$SCRATCH/stale-wrapper" 2>"$SCRATCH/add-path.err")" \
  || die "nix store add-path failed: $(tail -5 "$SCRATCH/add-path.err")"
STALE="$STALE/bin/bb"
STALE_READ="$(bash -c 'TEST_NAME=bb_reader; . "$LIB_SH" 2>/dev/null
  _bb_wrapper_parts "$1" && printf "read payload=%s\n" "$_BB_PAYLOAD"' bb_reader "$STALE" 2>&1)"
assert_eq "the stale wrapper has the locked wrapper's shape (the reader takes it)" \
  "read payload=$STALE_PAYLOAD/libexec/bb-original" "$STALE_READ"
run_probe stale BB_BINARY_PATH="$STALE" AZTEC_LOCKED_BB="$STALE"
assert_eq "a dev shell whose wrapper runs another bb.js version does not start the check" "1" "$(arm_rc stale)"
assert_contains "…refused by name" "cannot run: STALE_DEV_SHELL" "$(arm_err stale)"
assert_contains "…naming the version it runs" "runs bb.js 0.0.0-locked-bb-test" "$(arm_err stale)"
assert_contains "…and the version this tree locks" "locks bb.js $LOCK_VERSION" "$(arm_err stale)"
assert_not_contains "…without handing bb.js the stale wrapper" "effective=" "$(arm_out stale)"

finish
