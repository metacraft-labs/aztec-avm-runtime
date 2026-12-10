#!/usr/bin/env bash
# test_checks_run_only_the_locked_bb — a check runs bb.js on the locked bb wrapper or on its WASM
# backend, never on a bb it inherits, and its receipt says which.
#
# THE DEFECT. The Linux dev shell exports the locked wrapper (nix/bb-native-runtime.nix) as
# BB_BINARY_PATH, but keeps a value the caller already had: that precedence is for developers.
# Every check sources lib.sh, whose `_force_bbjs_wasm_backend` used to start with
# `[ -n "${BB_BINARY_PATH:-}" ] && return 0`, and nothing compared the effective bb with the
# locked wrapper or recorded which executable ran. So a check run with an inherited override ran
# on that bb — however protocol-compatible — and its result read as a result of the locked one.
#
# WHAT IS ASSERTED, all against the real dev shell and the real wrapper:
#   1. the dev shell names its wrapper under AZTEC_LOCKED_BB as well as BB_BINARY_PATH's default;
#   2. a working copy of that wrapper exists elsewhere, with a different digest (the control bb);
#   3. a check that inherits BB_BINARY_PATH=<copy> is refused by name, and so is a real check run
#      inside a dev shell entered with that override — the reproducer, end to end;
#   4. BB_BINARY_PATH = the wrapper runs on the wrapper, and the receipt carries the sha256 of the
#      wrapper, its loader and its payload, computed here independently;
#   5. an unset BB_BINARY_PATH runs with the package default, the locked wrapper;
#   6. with no locked wrapper in the environment the check sets the WASM-forcing sentinel itself
#      and says so, a bb it inherits is refused, and a parent's sentinel is not kept;
#   7. AZTEC_LOCKED_BB is not taken on trust: a copy named there is refused too, whether by its own
#      path or by one spelled under /nix/store, and the wrapper reader takes the exact shape the
#      flake writes and no other line;
#   8. outside the checks the developer's override still wins, and the locked name does not
#      follow the caller;
#   9. sourcing lib.sh adds nothing to the sourcing script's stdout, which may be data: the
#      receipt is on stderr.
#
# Builds nothing and takes no work directory. Needs nix and the Linux dev shell.
#
# Run: just test-locked-bb

TEST_NAME="test_checks_run_only_the_locked_bb"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_nix
[ "$(uname -s)" = Linux ] \
  || die "the locked bb wrapper is Linux-only (nix/bb-native-runtime.nix); this check needs it"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT INT TERM HUP
SENTINEL="/nonexistent/aztec-avm-runtime-forces-bb-js-onto-its-wasm-backend"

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
export LIB_SH="$VERIFY_DIR/lib.sh"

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
  'printf "default-bb=%s\nlocked-bb=%s\n" "${BB_BINARY_PATH-}" "${AZTEC_LOCKED_BB-}"' 2>"$SCRATCH/names.err")" \
  || die "nix develop failed in $REPO_ROOT: $(tail -5 "$SCRATCH/names.err")"
WRAPPER="$(printf '%s\n' "$NAMES" | sed -n 's/^default-bb=//p' | tail -1)"
LOCKED="$(printf '%s\n' "$NAMES" | sed -n 's/^locked-bb=//p' | tail -1)"
assert_nix_store "the dev shell's default BB_BINARY_PATH is a store path" "$WRAPPER"
[ -x "$WRAPPER" ] || die "the dev shell's default bb is not an executable: [$WRAPPER]"
assert_eq "…and the dev shell names the same wrapper under AZTEC_LOCKED_BB" "$WRAPPER" "$LOCKED"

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
assert_true "…from a different path" test "$COPY" != "$WRAPPER"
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
assert_contains "…and a check run there does not start" "probe-rc=1" "$REPRO"
assert_contains "…refused by name" "cannot run: BB_NOT_LOCKED_WRAPPER" "$(arm_err repro)"
assert_not_contains "…without handing bb.js the copy" "effective=$COPY" "$(arm_out repro)"
assert_contains "a real check from this tree is refused the same way" "real-rc=1" "$REPRO"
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

# The reader itself, on files no store path can be made to hold here: the real wrapper is read,
# and the same lines with a comment after them, or a command before the exec, are not.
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
RO="$(cd "$REPO_ROOT" && env -u AZTEC_LOCKED_BB bash -c '
  eval "$(nix print-dev-env 2>/dev/null)" >/dev/null 2>&1
  printf "ro-locked=%s\n" "${AZTEC_LOCKED_BB-}"
  if ( AZTEC_LOCKED_BB=/elsewhere ) 2>/dev/null; then echo "ro-assign=accepted"; else echo "ro-assign=refused"; fi
  case "${NIX_BUILD_TOP:-}" in */nix-shell.*) rm -rf "$NIX_BUILD_TOP" ;; esac
' 2>/dev/null)"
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

finish
