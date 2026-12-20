#!/usr/bin/env bash
# test_cargo_shim_on_toolchain_path
#
# Every cargo in this repository runs under the PATH prefix `tc_rust_ensure` (lib_toolchain.sh)
# prints: rustup's proxies, prepended to PATH by the caller. Reprobuild's cargo shim
# (`repro-cargo-shim`, installed as libexec/repro-cargo-shim/cargo beside the `repro` that ships
# it) records which units of a target directory a build kept live, so `repro cargo gc` can free the
# rest; it has to come before rustup's `cargo` to see the build at all. A shim put on PATH by the dev
# shell would sit BEHIND the prefix, so the prefix itself carries it (`tc_cargo_path`). Losing it
# breaks nothing visible -- builds still pass, the target directory just stops being collected -- so
# only a test of the prefix can notice. This is that test.
#
# WHAT IS REAL. lib_toolchain.sh, sourced unmodified, including the whole of `tc_rust_ensure`; and,
# where one is available, the REAL shim (from REPRO_CARGO_SHIM_REAL, else beside the `repro` on
# PATH), which must hand an invocation to the cargo behind it and return that cargo's exit status.
#
# WHAT IS STUBBED, AND WHY (installing a rust toolchain downloads ~200 MB and patchelfs it, which is
# not what is under test; the unit under test is the prefix tc_rust_ensure prints):
#   * the library's own nix and ELF helpers (`tc_path`, `_tc_patchelf`, `tc_rust_toolchain_dir`,
#     `_tc_rust_healthy`, `_tc_rust_elves`, `tc_root_elf_refs`), redefined after sourcing to answer
#     for a toolchain directory in this test's scratch directory;
#   * `rustup` and `rustc` in that directory: rustup exits 0, rustc prints the version it is asked
#     for, which is what tc_rust_ensure's last check reads;
#   * `uname`, to stand for a Linux and a Darwin host on one machine;
#   * a fake Reprobuild install (bin/repro and libexec/repro-cargo-shim/cargo), so the lookup beside
#     `repro` is exercised without depending on which repro this host has.
#
# WHAT IT ASSERTS
#   1. tc_rust_ensure prints the shim directory directly in front of rustup's prefix on Linux when
#      the shim exists beside `repro`, so the next cargo after the shim is rustup's proxy;
#   2. the prefix is unchanged with a `repro` that ships no shim, with no `repro` on PATH, and on a
#      Darwin host; REPRO_CARGO_SHIM_DIR opts in on any host, and one without an executable `cargo`
#      turns the shim off; a `repro` reached through a symbolic link (a profile) is followed;
#   3. tc_cargo_path never fails;
#   4. with the real shim: `cargo` resolves to it, and an invocation reaches the cargo behind it with
#      its argv and exit status intact;
#   5. NEGATIVE CONTROL (--mutate): a copy of lib_toolchain.sh with tc_rust_ensure unwired from
#      tc_cargo_path, and one with the Linux condition dropped, must each fail this test. Prints
#      "MUTATION KILLED" for each.
#
# Usage: test_cargo_shim_on_toolchain_path.sh [--mutate]
TEST_NAME=test_cargo_shim_on_toolchain_path
. "$(dirname "$0")/lib.sh"
set -uo pipefail

LIB="${CARGO_SHIM_TEST_LIB:-$VERIFY_DIR/lib_toolchain.sh}"
[ -f "$LIB" ] || die "no $LIB"

S="$(mktemp -d)" || die "mktemp failed"
trap 'rm -rf "$S"' EXIT

if [ "${1:-}" = "--mutate" ]; then
  # Unwired: the prefix is printed without going through tc_cargo_path.
  sed 's/^  tc_cargo_path "\$tcpath"$/  printf '"'"'%s\\n'"'"' "$tcpath"/' "$LIB" >"$S/unwired.sh"
  # Not Linux-only: the uname test always succeeds.
  sed 's/"\$(uname -s 2>\/dev\/null)" = Linux/true/' "$LIB" >"$S/any-host.sh"
  # CI takes the runner's repro: the GitHub Actions guard is gone.
  sed 's/ \&\& \[ "\${GITHUB_ACTIONS:-}" != true \]//' "$LIB" >"$S/ci-path.sh"
  for m in unwired any-host ci-path; do
    if cmp -s "$LIB" "$S/$m.sh"; then
      fail "mutation '$m' changed nothing: the text it targets is gone from $LIB"
      continue
    fi
    CARGO_SHIM_TEST_LIB="$S/$m.sh" "$0" >"$S/$m.log" 2>&1
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "MUTATION KILLED: $m"
      pass "the test fails against the '$m' mutation"
    else
      fail "the test PASSES against the '$m' mutation; see below"
      cat "$S/$m.log" >&2
    fi
  done
  finish
  exit 0   # finish exits only on failure
fi

# shellcheck source=verification/lib_toolchain.sh
. "$LIB"

# --- a scratch host: uname, a toolchain directory, two Reprobuild installs, a profile ----------
mkdir -p "$S/linux" "$S/darwin" "$S/tc" "$S/base" "$S/rustup-home" "$S/cargo-home" \
  "$S/new/bin" "$S/new/libexec/repro-cargo-shim" "$S/old/bin" "$S/profile/bin" "$S/optin"
printf '#!/bin/sh\necho Linux\n' >"$S/linux/uname"
printf '#!/bin/sh\necho Darwin\n' >"$S/darwin/uname"
printf '#!/bin/sh\nexit 0\n' >"$S/tc/rustup"
printf '#!/bin/sh\necho "rustc ${RUSTUP_TOOLCHAIN:-none} (stub)"\n' >"$S/tc/rustc"
printf '#!/bin/sh\necho repro\n' >"$S/new/bin/repro"
printf '#!/bin/sh\necho shim\n' >"$S/new/libexec/repro-cargo-shim/cargo"
printf '#!/bin/sh\necho repro\n' >"$S/old/bin/repro"
printf '#!/bin/sh\necho opt-in\n' >"$S/optin/cargo"
chmod +x "$S"/linux/uname "$S"/darwin/uname "$S"/tc/* "$S"/new/bin/repro \
  "$S"/new/libexec/repro-cargo-shim/cargo "$S"/old/bin/repro "$S"/optin/cargo
ln -s "$S/new/bin/repro" "$S/profile/bin/repro"
# Only the tools the code under test runs, so no host `repro` or `uname` leaks in.
for t in dirname readlink sha256sum cut; do
  p="$(command -v "$t")" || die "$t is required"
  ln -s "$p" "$S/base/$t"
done
SHIM="$S/new/libexec/repro-cargo-shim"

tc_path() { printf '%s\n' "$S/tc"; }
_tc_patchelf() { printf '%s\n' /bin/true; }
tc_rust_toolchain_dir() { printf '%s\n' "$S/rustup-home/toolchains/$1"; }
_tc_rust_healthy() { return 0; }
_tc_rust_elves() { :; }
tc_root_elf_refs() { return 0; }

# ensure_on <host> <repro-bin-dir or ""> [VAR=value...] -- what tc_rust_ensure prints there.
ensure_on() {
  local host="$1" rbin="$2"; shift 2
  ( PATH="$S/$host${rbin:+:$rbin}:$S/base"
    export RUSTUP_HOME="$S/rustup-home" CARGO_HOME="$S/cargo-home"
    unset REPRO_CARGO_SHIM_DIR GITHUB_ACTIONS
    for kv in "$@"; do export "${kv?}"; done
    tc_rust_ensure 1.2.3 )
}

assert_eq "Linux, shim beside repro: the shim comes directly before rustup's prefix" \
  "$SHIM:$S/tc" "$(ensure_on linux "$S/new/bin")"
assert_eq "Linux, repro through a profile symlink: followed to the install beside it" \
  "$SHIM:$S/tc" "$(ensure_on linux "$S/profile/bin")"
assert_eq "Linux, a repro that ships no shim: prefix unchanged" \
  "$S/tc" "$(ensure_on linux "$S/old/bin")"
assert_eq "Linux, no repro on PATH: prefix unchanged" \
  "$S/tc" "$(ensure_on linux "")"
assert_eq "Darwin, shim beside repro: prefix unchanged (shim unverified on macOS)" \
  "$S/tc" "$(ensure_on darwin "$S/new/bin")"
assert_eq "Darwin, REPRO_CARGO_SHIM_DIR names a shim: opted in" \
  "$S/optin:$S/tc" "$(ensure_on darwin "$S/new/bin" REPRO_CARGO_SHIM_DIR="$S/optin")"
assert_eq "Linux, REPRO_CARGO_SHIM_DIR wins over the shim beside repro" \
  "$S/optin:$S/tc" "$(ensure_on linux "$S/new/bin" REPRO_CARGO_SHIM_DIR="$S/optin")"
assert_eq "REPRO_CARGO_SHIM_DIR without an executable cargo: shim off, prefix unchanged" \
  "$S/tc" "$(ensure_on linux "$S/new/bin" REPRO_CARGO_SHIM_DIR="$S/nowhere")"
assert_eq "REPRO_CARGO_SHIM_DIR empty: the same as unset" \
  "$SHIM:$S/tc" "$(ensure_on linux "$S/new/bin" REPRO_CARGO_SHIM_DIR=)"

# In CI the shim never comes from the runner's PATH: only an explicit REPRO_CARGO_SHIM_DIR turns it on.
assert_eq "CI (GITHUB_ACTIONS=true), shim beside the repro on PATH: NOT taken, prefix unchanged" \
  "$S/tc" "$(ensure_on linux "$S/new/bin" GITHUB_ACTIONS=true)"
assert_eq "CI, repro on PATH through a profile symlink: NOT taken either" \
  "$S/tc" "$(ensure_on linux "$S/profile/bin" GITHUB_ACTIONS=true)"
assert_eq "CI, REPRO_CARGO_SHIM_DIR names a (pinned) shim: taken" \
  "$S/optin:$S/tc" "$(ensure_on linux "$S/new/bin" GITHUB_ACTIONS=true REPRO_CARGO_SHIM_DIR="$S/optin")"
assert_eq "GITHUB_ACTIONS set to something other than true: the workstation lookup applies" \
  "$SHIM:$S/tc" "$(ensure_on linux "$S/new/bin" GITHUB_ACTIONS=false)"
# No workflow may hand the shim a directory derived from the runner's PATH.
wf_hits="$(grep -nE 'REPRO_CARGO_SHIM_DIR.*(command -v|which |type -p|\$PATH|\$\{PATH)' \
  "$VERIFY_DIR"/../.github/workflows/*.yml 2>/dev/null | tr '\n' ' ' | sed 's/ *$//')"
assert_eq "no workflow derives REPRO_CARGO_SHIM_DIR from PATH" "" "$wf_hits"

( PATH="$S/darwin:$S/base"; REPRO_CARGO_SHIM_DIR="$S/nowhere" tc_cargo_path "" >/dev/null )
assert_eq "tc_cargo_path never fails, even with nothing to add" 0 "$?"
assert_eq "tc_cargo_path with an empty prefix prints the shim alone" \
  "$SHIM" "$( PATH="$S/linux:$S/new/bin:$S/base"; unset REPRO_CARGO_SHIM_DIR GITHUB_ACTIONS; tc_cargo_path "" )"

# --- the real shim, end to end ----------------------------------------------------------------
real="${REPRO_CARGO_SHIM_REAL:-}"
if [ -z "$real" ] && r="$(command -v repro 2>/dev/null)" && r="$(readlink -f "$r")"; then
  real="$(dirname "$(dirname "$r")")/libexec/repro-cargo-shim"
fi
if [ -x "$real/cargo" ]; then
  mkdir -p "$S/real-tc"
  # The cargo behind the shim: says it was reached, with which argv, and exits with a chosen code.
  printf '#!/bin/sh\necho "behind: $*"\nexit "${FAKE_CARGO_RC:-0}"\n' >"$S/real-tc/cargo"
  chmod +x "$S/real-tc/cargo"
  prefix="$( PATH="$S/linux:$S/base"; REPRO_CARGO_SHIM_DIR="$real" tc_cargo_path "$S/real-tc" )"
  assert_eq "cargo resolves to the real shim" "$real/cargo" \
    "$(PATH="$prefix:/usr/bin:/bin" command -v cargo)"
  # `fetch` is one the shim passes straight through, so nothing but the hand-off is exercised.
  out="$(PATH="$prefix:$PATH" cargo fetch --locked 2>&1)"
  assert_eq "an invocation reaches the cargo behind the shim, argv intact" "behind: fetch --locked" "$out"
  PATH="$prefix:$PATH" FAKE_CARGO_RC=7 cargo fetch >/dev/null 2>&1
  assert_eq "and its exit status comes back through the shim" 7 "$?"
else
  note "no real shim (REPRO_CARGO_SHIM_REAL unset, none beside the repro on PATH): end-to-end part NOT run"
fi

finish
