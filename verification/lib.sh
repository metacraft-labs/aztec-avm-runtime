#!/usr/bin/env bash
# Shared assertion helpers for the M0 verification checks.
#
# Design rules these checks follow, and which a reviewer should hold them to:
#
#   * A check that cannot run in this environment FAILS. It never prints a
#     "SKIP" line and exits 0 — a check that reports success without having
#     executed anything is worse than no check at all.
#   * Assertions are on substance: specific tool versions, specific exported
#     variables, specific emitted bytes. "the command exited 0" is not an
#     assertion about anything the milestone claims.
#   * Every assertion is counted; the script exits non-zero if any failed, and
#     prints every failure rather than stopping at the first, so one run tells
#     you everything that is broken.
#
# Not to be executed directly: sourced by verification/verify_*.sh.

set -uo pipefail

# ---------------------------------------------------------------------------
# AMBIENT EXPORTED NAMES THAT COLLIDE WITH THESE SCRIPTS' OWN VARIABLES.
#
# A bash assignment to a name that is ALREADY EXPORTED KEEPS THE EXPORT ATTRIBUTE. That is the
# whole bug, and it cost M11 sixty assertions.
#
# This environment exports `out` — direnv leaks a nix build environment, and `declare -p out` reads
# `declare -x out=...`. `verify_submission_is_a_manual_step` then does `out="$(… --dry-run 2>&1)"`,
# 738 KB of report, which therefore went INTO THE ENVIRONMENT, past Linux's MAX_ARG_STRLEN of
# 128 KB, and every subsequent `exec` in that shell failed with E2BIG. The check scored 35
# assertions instead of 95 and its only diagnostic was
# `python3: Argument list too long` — which names neither the variable nor the cause. Two sibling
# checks failed downstream of it for the same reason and were written up as network or upstream
# problems.
#
# The rule applied here: POSIX reserves ALL-LOWERCASE names for applications, and every environment
# variable these checks legitimately read is upper-case (HOME, PATH, TMPDIR, LD_LIBRARY_PATH,
# M3_WORK, …). An exported all-lowercase name is therefore a leak from a surrounding build
# environment, and it is exactly the namespace the check scripts use for their own locals. Measured
# in this environment: `out`, `outputs`, `name`, `patches`, `phases`, `shell`, `stdenv`, `builder`
# are all exported, and at least four of those are plausible names for a shell script's own
# variable.
#
# DE-EXPORTED, NOT UNSET: the value stays readable for anything that wants it, and only the leak is
# removed. `_`-prefixed names are left alone — bash owns `_`, and the campaign's own exported state
# (`_WORK_DIR_LOCKS_HELD`) must survive.
#
# `test_large_assignment_survives_an_exported_name` proves both directions: the same 738 KB
# assignment followed by an exec fails E2BIG WITHOUT this guard and succeeds with it, and the value
# is still there afterwards.
# `declare -x` rather than `compgen -e`, because the dev shells' bash reports
# `compgen: command not found` — it is built without programmable completion — and a guard that
# silently did nothing is the failure this whole comment is about. `declare -x` is a POSIX-mode-
# proof builtin, and matching on the `declare -x ` prefix is what makes a value containing newlines
# harmless: a continuation line cannot start with it.
_deexport_ambient_lowercase() {
  local n
  while IFS= read -r n; do
    [ -n "$n" ] && export -n "$n" 2>/dev/null
  done < <(
    declare -x | sed -n \
      -e 's/^declare -x \([a-z][a-z0-9_]*\)=.*$/\1/p' \
      -e 's/^declare -x \([a-z][a-z0-9_]*\)$/\1/p'
  )
  return 0
}
_deexport_ambient_lowercase

# ---------------------------------------------------------------------------
# $TMPDIR ON THIS HOST IS RAM, AND EVERY CHECK THAT USES IT IS EXPOSED.
#
# `/tmp` here is a 32 GB tmpfs — RAM-backed, shared with every build, every sweep log and every
# agent's scratch directory. `/home` is a 953 GB disk. There is no per-user quota; what happens is
# simply that the tmpfs FILLS, and then a write returns EDQUOT/ENOSPC in the middle of something.
#
# That is not a hypothetical and it is not one incident. It has now been paid for FIVE times, and
# each time the symptom pointed away from the cause:
#
#   * `verify_vendor_drift_clean` died mid-`cp` staging 1,427 files, printed NO SUMMARY LINE AT ALL,
#     and took M1 from 151 to 141 WITH NOTHING REPORTED AS FAILING. A check that dies reads as a
#     SMALLER milestone, not as a red one, which is the most dangerous shape this campaign has.
#   * `check_drift.sh`'s `render_drift` wrote 153 files and every one failed with
#     `OSError: [Errno 122] Disk quota exceeded`, reported as "derived tree does not reproduce" —
#     loud, but pointing at the subject rather than at the disk.
#   * A sweep LOG in /tmp lost two regions, so M2 read 475 (its own plus all of M17's) and M17 read
#     0. THE CAMPAIGN TOTAL WAS PRESERVED WHILE THE PER-MILESTONE ATTRIBUTION WAS DESTROYED.
#   * `verify_merkle_lmdb_split_native_neutral` reported 19 failures signed `signal-BUS` and
#     `signal-ABRT-after-heap-corruption`: LMDB writes through an mmap, and a store that cannot grow
#     faults on the mapping. IT REPORTS THE CONDITION AS A SIGNAL AND NOT AS A MESSAGE, so grepping
#     the log for `Disk quota exceeded` found zero and would have licensed the wrong conclusion.
#   * An agent's own shell became unusable, because every command writes a cwd file to /tmp.
#
# The per-milestone work directories were moved to `$HOME/.cache/aztec-m<N>-*` long ago and two
# checks were moved one at a time (`~/.cache/aztec-m1-vendor-drift`, `~/.cache/aztec-check-drift`).
# What was left was a census: TWENTY-SEVEN bare `mktemp -d` call sites across TWENTY-SIX files, each
# landing wherever $TMPDIR points, each with the same silent failure mode, each fixable in one line
# — and a census is not a fix. This is the one line, applied once, for all of them and for every
# site added later.
#
# IT RESPECTS AN EXPLICIT CHOICE. If the caller has pointed $TMPDIR somewhere that is not a known
# RAM-backed filesystem, that is a decision and it is left alone; only the default and the
# RAM-backed spellings are redirected. And it never fails the check: if the directory cannot be
# made, the old behaviour stands rather than a hundred and fifty checks refusing to start.
_repoint_tmpdir_off_ram() {
  case "${TMPDIR:-/tmp}" in
    /tmp | /tmp/* | /var/tmp | /var/tmp/* | /dev/shm | /dev/shm/*) ;;
    *) return 0 ;;
  esac
  [ -n "${HOME:-}" ] || return 0
  local d="$HOME/.cache/aztec-verification-scratch"
  mkdir -p "$d" 2>/dev/null || return 0
  export TMPDIR="$d"
}
_repoint_tmpdir_off_ram

# ---------------------------------------------------------------------------
# @aztec/bb.js RUNS ON THE LOCKED WRAPPER OR ON ITS WASM BACKEND, NEVER ON ANOTHER NATIVE bb.
#
# Outside the Linux dev shell that means WASM, because the native bb the package ships cannot fail
# safely:
#
# bb.js ships a prebuilt `bb` binary for all four platforms inside the npm package, at
# `build/<platform>/bb`, so `findBbBinary()` ALWAYS finds one — there is no "not installed" state
# to fall back from. On these runners that binary does not run: it is an FHS-linked ELF
# (`interpreter /lib64/ld-linux-x86-64.so.2`) and the dynamic loader exits 127.
#
# That alone would be survivable, because `Barretenberg.new()` documents a fallback — "1.
# NativeUnixSocket (if bb binary available) 2. Wasm" — but THE FALLBACK DOES NOT COVER THIS CASE.
# `createAsyncBackend(NativeUnixSocket)` only CONSTRUCTS `BarretenbergNativeSocketAsyncBackend`,
# and that constructor spawns `bb` without awaiting it, so the call returns successfully and the
# try/catch around it sees nothing. The spawn's failure surfaces later, on the connection promise,
# as an UNHANDLED REJECTION that kills the whole node process:
#
#     Error: Native backend process exited with code 127
#         at ChildProcess.<anonymous> (.../bb_backends/node/native_socket.js:96:34)
#
# The SYNC path is not affected and that asymmetry is the whole reason this went unnoticed:
# `BarretenbergSync.new()` reaches `await BarretenbergNativeShmSyncBackend.new(...)`, which IS
# awaited, so the identical failure is caught and it really does fall back to WASM. Checks whose
# hashing is synchronous pass on the same runner, in the same job, against the same broken `bb` —
# `verify-m13` does exactly that. Only `await poseidon2Hash(...)` and its async siblings die, which
# is what took out five of M20's seven checks while M13 reported "all checks passed".
#
# Setting the variable to a path that does not exist is the supported lever, not a trick:
# `findBbBinary()` reads $BB_BINARY_PATH first and returns null when it is absent, and null makes
# `createAsyncBackend` throw SYNCHRONOUSLY ("Native backend requires bb binary."), which is the one
# shape the documented fallback does catch. The WASM backend then produces identical digests —
# verified by hashing the same input both ways.
#
# WASM is also what this repository's architecture already requires: DD-9 forbids the shipped tree
# from reaching the native AVM, and `verify_differential_containment` asserts our sources never
# import bb.js at all. Its reach here is upstream's, through @aztec/foundation's crypto.
#
# THE ONE NATIVE `bb` A CHECK HANDS bb.js IS THE LOCKED WRAPPER, AND ITS RECEIPT SAYS WHICH RAN.
#
# On Linux the dev shell does have a `bb` that runs: nix/bb-native-runtime.nix wraps the locked
# bb.js archive's own executable in the pinned loader, and the shell exports it as BB_BINARY_PATH's
# default — keeping a value the caller already had, because that precedence is for developers. A
# check must not inherit it. This guard used to keep any non-empty value, so a check run with an
# override ran on that `bb`, however protocol-compatible, its result read as a result of the locked
# one, and nothing recorded which executable ran. So, before anything else:
#
#   * The dev shell also exports the wrapper as AZTEC_LOCKED_BB, set from the flake whatever the
#     caller brought. It is read-only only in the shell that ran the hook: a caller can still set it
#     with `env AZTEC_LOCKED_BB=… <check>`, and under direnv it is an ordinary exported variable. So
#     it is a name, not a credential. An inherited BB_BINARY_PATH must resolve to it; anything else
#     stops the check with BB_NOT_LOCKED_WRAPPER, and so does any inherited `bb` where there is no
#     locked wrapper at all. The sentinel is the one other value accepted, because it names no `bb`:
#     a parent check exports it to the checks it runs.
#   * AZTEC_LOCKED_BB is checked for its SHAPE, not for where it came from: a canonical
#     `/nix/store/…/bin/bb` (no symlink and no `..` on the way, so not a spelling that only starts
#     with the store) holding the wrapper's exact shape — its shebang and the one exec line, nothing
#     else — whose loader and payload are canonical store files too, or the check stops with
#     LOCKED_BB_UNVERIFIED. Anything in the store with that shape passes, a wrapper someone put there
#     with `nix store add-path` included; the receipt's digests say which one ran, and nothing here
#     compares them with a pinned value.
#   * One identity check is cheap and catches the realistic accident, a shell entered before a
#     bb.js bump (direnv does not watch nix/bb-native-runtime.nix or diffsim/package-lock.json): the
#     payload's store name carries the bb.js version it was built from
#     (`…-aztec-bb-original-payload-<version>/libexec/bb-original`), and it must be the version
#     diffsim/package-lock.json locks, the same field nix/bb-native-runtime.nix reads. A mismatch
#     stops the check with STALE_DEV_SHELL; re-entering the dev shell fixes it. It does not notice a
#     changed loader (a flake.lock bump), and a forgery can carry any name.
#   * The entry point then sets BB_BINARY_PATH itself and keeps no inherited value: the locked
#     wrapper wherever the environment has one (an unset variable included: that is the package
#     default), else the sentinel. If the sentinel somehow exists it forces nothing, and an unset
#     variable would let bb.js spawn the `bb` its package ships, so that stops the check too
#     (BB_WASM_SENTINEL_EXISTS).
#   * The check's transcript carries the receipt, as `  --   bb receipt: …` lines: the value set and
#     what was inherited, and for the wrapper the sha256 of the executable, of the loader it execs
#     and of the payload it runs. They go to STDERR, with `fail` and `die`, never to stdout: lib.sh
#     is also sourced for its helpers by scripts whose stdout is data, and sourcing it must add
#     nothing there (`test_prepared_tree_rejects_stale_inputs` counts the lines of one such
#     subshell). A transcript kept as `2>&1 | tee`, the way CI keeps one, carries both streams.
#
# A refusal prints a failing summary line as well, so a sweep counts the check as red rather than
# missing. It is a precondition, not a result, so it exits with the sourcing script's precondition
# status, WORK_DIR_PRECONDITION_EXIT, when the script set one before sourcing lib.sh (1 otherwise):
# run_avm_differential.sh, for one, reserves 1 for a divergence and exits 2 for a precondition.
# `test_checks_run_only_the_locked_bb` holds all of this to the real dev shell and wrapper.
_BB_WASM_SENTINEL="/nonexistent/aztec-avm-runtime-forces-bb-js-onto-its-wasm-backend"
_BB_PACKAGE_LOCK="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/diffsim/package-lock.json"
_BB_LOCKED=""
_BB_INHERITED=""

_bb_refuse() { # <error-name> <message>
  printf '%s: 0 assertion(s), 1 failure(s)\n' "${TEST_NAME:-lib.sh}"
  printf '%s: cannot run: %s: %s\n' "${TEST_NAME:-lib.sh}" "$1" "$2" >&2
  exit "${WORK_DIR_PRECONDITION_EXIT:-1}"
}

# _bb_locked_bbjs_version <package-lock.json>: the version of node_modules/@aztec/bb.js it locks,
# or return 1. Read with bash alone (no jq or python is guaranteed where lib.sh is sourced): the
# entry's first `"version"` line, before the entry's closing brace.
_bb_locked_bbjs_version() {
  local line in=0 re_entry='^[[:space:]]*"node_modules/@aztec/bb\.js":[[:space:]]*\{[[:space:]]*$'
  local re_version='^[[:space:]]*"version":[[:space:]]*"([^"]+)"'
  [ -f "$1" ] && [ -r "$1" ] || return 1
  while IFS= read -r line; do
    if [ "$in" = 0 ]; then
      [[ $line =~ $re_entry ]] && in=1
      continue
    fi
    if [[ $line =~ $re_version ]]; then
      printf '%s\n' "${BASH_REMATCH[1]}"
      return 0
    fi
    [[ $line =~ ^[[:space:]]*\} ]] && return 1
  done <"$1"
  return 1
}

# _bb_refuse_stale <payload>: stop the check unless the payload's store name carries the bb.js
# version diffsim/package-lock.json locks.
_bb_refuse_stale() {
  local payload="$1" name built locked
  name="${payload#/nix/store/}"
  name="${name%%/*}"
  case "$name" in
    *-aztec-bb-original-payload-?*) built="${name#*-aztec-bb-original-payload-}" ;;
    *) _bb_refuse LOCKED_BB_UNVERIFIED "the locked wrapper's payload $payload does not name the bb.js version it was
     built from (…-aztec-bb-original-payload-<version>/libexec/bb-original), so it cannot be
     checked against the version this checkout locks." ;;
  esac
  locked="$(_bb_locked_bbjs_version "$_BB_PACKAGE_LOCK")" \
    || _bb_refuse LOCKED_BB_UNVERIFIED "could not read the @aztec/bb.js version this checkout locks from $_BB_PACKAGE_LOCK"
  [ "$built" = "$locked" ] || _bb_refuse STALE_DEV_SHELL "the locked wrapper AZTEC_LOCKED_BB=$AZTEC_LOCKED_BB runs bb.js $built,
     but this checkout locks bb.js $locked ($_BB_PACKAGE_LOCK). The dev shell was entered before
     that changed, or belongs to another checkout: re-enter this checkout's dev shell."
  return 0
}

_bb_sha256() { # <file> -> its sha256
  local d
  d="$(sha256sum <"$1" 2>/dev/null)" || return 1
  d="${d%% *}"
  [ "${#d}" -eq 64 ] || return 1
  printf '%s\n' "$d"
}

# _bb_canonical <path>: true if <path> is already its own `readlink -f`: no symlink, no `.` or `..`
# and no doubled slash anywhere in it.
_bb_canonical() {
  [ "$(readlink -f -- "$1" 2>/dev/null)" = "$1" ]
}

# _bb_wrapper_parts <wrapper>: set _BB_LOADER and _BB_PAYLOAD from a locked wrapper, or return 1 if
# <wrapper> is anything else. The shape is what nix/bb-native-runtime.nix writes, and nothing more:
# a `#!/nix/store/…` shebang, then one line,
#   exec <loader> --library-path <the loader's directory> <…/libexec/bb-original> "$@"
# continued over backslash-newlines. Any other line, a comment included, refuses it: a line that
# ran before the exec would run something the receipt does not name.
_bb_wrapper_parts() {
  local w="$1" text size line bsnl=$'\\\n' first=1 found=0 loader="" payload=""
  local -a words
  _BB_LOADER="" _BB_PAYLOAD=""
  [ -f "$w" ] && [ -r "$w" ] && [ -x "$w" ] || return 1
  # A few hundred bytes of shell; anything larger is not the wrapper, and is not read into memory.
  size="$(wc -c <"$w" 2>/dev/null)" || return 1
  size="${size//[!0-9]/}"
  [ -n "$size" ] && [ "$size" -le 4096 ] || return 1
  text="$(<"$w")" || return 1
  text="${text//"$bsnl"/ }"
  while IFS= read -r line; do
    if [ "$first" = 1 ]; then
      first=0
      case "$line" in '#!/nix/store/'*) continue ;; *) return 1 ;; esac
    fi
    IFS=$' \t' read -r -a words <<<"$line"
    [ "${#words[@]}" -gt 0 ] || continue
    [ "$found" = 0 ] && [ "${words[0]}" = exec ] || return 1
    [ "${#words[@]}" -eq 6 ] && [ "${words[2]}" = --library-path ] && [ "${words[5]}" = '"$@"' ] \
      || return 1
    case "${words[1]}" in /nix/store/*/lib/ld-linux*) ;; *) return 1 ;; esac
    case "${words[4]}" in /nix/store/*/libexec/bb-original) ;; *) return 1 ;; esac
    [ "${words[1]%/*}" = "${words[3]}" ] || return 1
    [ -f "${words[1]}" ] && [ -x "${words[1]}" ] && [ -f "${words[4]}" ] && [ -x "${words[4]}" ] \
      || return 1
    _bb_canonical "${words[1]}" && _bb_canonical "${words[4]}" || return 1
    loader="${words[1]}" payload="${words[4]}" found=1
  done <<<"$text"
  [ "$found" = 1 ] || return 1
  _BB_LOADER="$loader" _BB_PAYLOAD="$payload"
  return 0
}

_use_only_the_locked_bb() {
  local inherited="${BB_BINARY_PATH-}" locked="${AZTEC_LOCKED_BB-}" verified=0 got want
  local w_sha l_sha p_sha
  if [ "${BB_BINARY_PATH+set}" = set ]; then
    _BB_INHERITED="BB_BINARY_PATH=$inherited"
  else
    _BB_INHERITED="BB_BINARY_PATH unset"
  fi
  if [ -n "$locked" ]; then
    case "$locked" in
      /nix/store/*/bin/bb) _bb_canonical "$locked" && _bb_wrapper_parts "$locked" && verified=1 ;;
    esac
    [ "$verified" = 1 ] || _bb_refuse LOCKED_BB_UNVERIFIED "AZTEC_LOCKED_BB=$locked is not a locked bb wrapper this check can verify and record.
     The dev shell sets it to the wrapper nix/bb-native-runtime.nix builds: a canonical
     /nix/store/…/bin/bb holding a shebang and one line, \`exec <loader> --library-path <the loader's
     directory> <…/libexec/bb-original> \"\$@\"\`, with that loader and payload present in the store.
     It is not set by hand: enter the dev shell."
    _bb_refuse_stale "$_BB_PAYLOAD"
  fi
  if [ -n "$inherited" ] && [ "$inherited" != "$_BB_WASM_SENTINEL" ]; then
    [ -n "$locked" ] || _bb_refuse BB_NOT_LOCKED_WRAPPER "the inherited BB_BINARY_PATH=$inherited is not a locked bb wrapper.
     This environment names none: AZTEC_LOCKED_BB is unset, so it is not the Linux dev shell, or it
     is one entered before the dev shell named its wrapper (re-enter it). No inherited bb can be
     vouched for, and a run on it would be recorded as a run on the locked one. Outside the dev
     shell, unset BB_BINARY_PATH for the check; it then forces bb.js onto its WASM backend."
    got="$(readlink -f -- "$inherited" 2>/dev/null)" || got=""
    want="$(readlink -f -- "$locked" 2>/dev/null)" || want=""
    if [ -z "$got" ] || [ "$got" != "$want" ]; then
      _bb_refuse BB_NOT_LOCKED_WRAPPER "the inherited BB_BINARY_PATH=$inherited is not the locked bb wrapper.
     It resolves to ${got:-nothing}; the locked wrapper is AZTEC_LOCKED_BB=$locked.
     A check runs bb.js on the locked wrapper or on its WASM backend, never on a bb it inherits: a
     run on any other bb, however compatible, would be recorded as a run on the locked one. The dev
     shell keeps your override outside the checks; for a check, unset BB_BINARY_PATH (the locked
     wrapper is then used) or set it to \$AZTEC_LOCKED_BB."
    fi
  fi
  [ -n "$locked" ] || return 0
  w_sha="$(_bb_sha256 "$locked")" && l_sha="$(_bb_sha256 "$_BB_LOADER")" \
    && p_sha="$(_bb_sha256 "$_BB_PAYLOAD")" \
    || _bb_refuse LOCKED_BB_UNVERIFIED "could not compute the sha256 of the locked wrapper $locked, its loader or its payload"
  _BB_LOCKED="$locked"
  export BB_BINARY_PATH="$locked"
  {
    printf '  --   bb receipt: BB_BINARY_PATH=%s set by this entry point: the locked wrapper (AZTEC_LOCKED_BB); inherited: %s\n' \
      "$locked" "$_BB_INHERITED"
    printf '  --   bb receipt: executable sha256=%s %s\n' "$w_sha" "$locked"
    printf '  --   bb receipt: loader sha256=%s %s\n' "$l_sha" "$_BB_LOADER"
    printf '  --   bb receipt: payload sha256=%s %s\n' "$p_sha" "$_BB_PAYLOAD"
  } >&2
  return 0
}

_force_bbjs_wasm_backend() {
  local sentinel="$_BB_WASM_SENTINEL"
  # The locked wrapper is in effect, put there by this entry point, not inherited.
  [ -z "$_BB_LOCKED" ] || return 0
  [ ! -e "$sentinel" ] || _bb_refuse BB_WASM_SENTINEL_EXISTS "$sentinel exists, so it cannot force bb.js onto its WASM
     backend, and leaving BB_BINARY_PATH unset would let bb.js spawn the bb its package ships. Remove it."
  export BB_BINARY_PATH="$sentinel"
  printf '  --   bb receipt: BB_BINARY_PATH=%s set by this entry point: the WASM-forcing sentinel, as this environment names no locked wrapper (AZTEC_LOCKED_BB unset), so bb.js runs on its WASM backend; inherited: %s\n' \
    "$sentinel" "$_BB_INHERITED" >&2
  return 0
}
_use_only_the_locked_bb
_force_bbjs_wasm_backend

if [ -z "${TEST_NAME:-}" ]; then
  echo "lib.sh: sourcing script must set TEST_NAME before sourcing" >&2
  exit 1
fi

_ASSERTIONS=0
_FAILURES=0

# Absolute path of the repository this check lives in.
VERIFY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$VERIFY_DIR/.." && pwd)"
# The RunQuota bridge every heavy ninja call goes through (see runquota_bridge.sh). Exported so it
# is still visible inside `nix develop --command bash -c '...'` scripts, which are separate shells.
export RQ_BRIDGE="$VERIFY_DIR/runquota_bridge.sh"
# The upstream fork is a WORKSPACE-ROOT SIBLING of this repo (the M0 layout
# decision). It is deliberately not searched for anywhere else: if the fork is
# not here, the layout is wrong and the checks must say so.
WORKSPACE_ROOT="$(cd "$REPO_ROOT/.." && pwd)"
FORK_ROOT="$WORKSPACE_ROOT/aztec-packages"
# The patch-series repository, which holds upstream-bugs/ (pins.json's patch_source). It is a
# workspace-root sibling too, but it was renamed from codetracer-specs to codetracer-pm, and a
# check that looks under only one name reads an absent checkout as an empty one. So: the
# PATCH_SERIES_ROOT override, else whichever name holds upstream-bugs/ (the new name first), else
# the new name, so a missing checkout is reported under the path it should be at.
if [ -z "${PATCH_SERIES_ROOT:-}" ]; then
  for _ps in codetracer-pm codetracer-specs; do
    if [ -d "$WORKSPACE_ROOT/$_ps/upstream-bugs" ]; then PATCH_SERIES_ROOT="$WORKSPACE_ROOT/$_ps"; break; fi
  done
  unset _ps
  : "${PATCH_SERIES_ROOT:=$WORKSPACE_ROOT/codetracer-pm}"
fi

# ---- the declared pins -----------------------------------------------------
#
# pins.json is the SINGLE SOURCE OF TRUTH: its own header says "Nothing else in
# the tree may DECLARE a pin value." Four milestone libraries declared the `cpp`
# anchor as a shell literal anyway — M3, M4, M5 and M6 each carried
# `M<n>_BASE_REV=233d8e0993` — and `tools/repin.py --check` does not reach shell
# files, so nothing held them to the declaration. A re-pin that moved pins.json
# alone would have left every prepared tree on the old base, and the discrepancy
# would have surfaced as a build result rather than as a refusal. See DRIFT.md
# D35, which sizes that bump and names this as its prerequisite.
#
# `build_ct_writer_wasm.sh` already read its anchor this way; this is that
# reading, shared, so there is one spelling of it.
pins_anchor_commit() {
  local name="$1" rev
  rev="$(python3 - "$REPO_ROOT/pins.json" "$name" <<'PY'
import json, sys
p = json.load(open(sys.argv[1], encoding="utf-8"))
a = p.get("anchors", {}).get(sys.argv[2])
print(a.get("commit", "") if a else "")
PY
  )" || die "pins.json could not be read for anchor '$name'"
  case "$rev" in
    [0-9a-f][0-9a-f]*) ;;
    *) die "pins.json declares no '$name' anchor commit" ;;
  esac
  printf '%s\n' "$rev"
}

export VERIFY_DIR REPO_ROOT WORKSPACE_ROOT FORK_ROOT

pass() {
  _ASSERTIONS=$((_ASSERTIONS + 1))
  printf '  ok   %s\n' "$*"
}

fail() {
  _ASSERTIONS=$((_ASSERTIONS + 1))
  _FAILURES=$((_FAILURES + 1))
  printf '  FAIL %s\n' "$*" >&2
}

note() {
  printf '  --   %s\n' "$*"
}

# die: an unrecoverable precondition. Distinct from a failed assertion only in
# that nothing after it can be meaningfully evaluated.
die() {
  printf '%s: cannot run: %s\n' "$TEST_NAME" "$*" >&2
  exit 1
}

assert_true() { # <description> <command...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then
    pass "$desc"
  else
    fail "$desc (command failed: $*)"
  fi
}

assert_false() { # <description> <command...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then
    fail "$desc (command unexpectedly succeeded: $*)"
  else
    pass "$desc"
  fi
}

assert_eq() { # <description> <expected> <actual>
  local desc="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    pass "$desc  [$actual]"
  else
    fail "$desc  expected [$expected], got [$actual]"
  fi
}

assert_prefix() { # <description> <expected-prefix> <actual>
  local desc="$1" prefix="$2" actual="$3"
  case "$actual" in
    "$prefix"*) pass "$desc  [$actual]" ;;
    *)          fail "$desc  expected prefix [$prefix], got [$actual]" ;;
  esac
}

assert_contains() { # <description> <needle> <haystack>
  local desc="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*) pass "$desc" ;;
    *)           fail "$desc  [$needle] not found in: $(printf '%s' "$haystack" | head -c 400)" ;;
  esac
}

# ---- naming a commit the way a document spells it ---------------------------
#
# Documents abbreviate the anchor (`233d8e0993`, as every PR.md under codetracer-specs/upstream-bugs/
# and every workflow guard writes it) while the libraries now carry the full 40-digit SHA read from
# pins.json (`pins_anchor_commit`). Comparing the two as strings fails on a correct document, and
# comparing them by prefix would accept any string that happens to start the same way. So the
# comparison is made the way the rest of this tree makes it: resolve both in the fork's object
# store and compare the commits. An abbreviation that is ambiguous, absent or not a commit fails.
#
# assert_same_commit <description> <named> <base>
#   <named> is the spelling a document uses and must be at least 10 hex digits (the width of the
#   pins.json `short` field), so a stray short hex word cannot pass; <base> is any revision.
assert_same_commit() {
  local desc="$1" named="$2" base="$3" want got
  case "$named" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
    *) fail "$desc  [$named] is not a commit spelled with at least 10 hex digits"; return ;;
  esac
  case "$named" in *[!0-9a-f]*) fail "$desc  [$named] is not a hex commit name"; return ;; esac
  want="$(git -C "$FORK_ROOT" rev-parse --verify --quiet "$base^{commit}" 2>/dev/null)"
  got="$(git -C "$FORK_ROOT" rev-parse --verify --quiet "$named^{commit}" 2>/dev/null)"
  if [ -n "$want" ] && [ "$got" = "$want" ]; then
    pass "$desc  [$named = $want]"
  else
    fail "$desc  [$named] resolves to [${got:-nothing}] in $FORK_ROOT, expected [${want:-unresolvable $base}]"
  fi
}

# pr_md_base_commit <PR.md text>  ->  the commit on its `**Base commit:** \`<sha>\`` line, or nothing.
# Only that header line is read: a base mentioned in passing elsewhere in the body does not count.
pr_md_base_commit() {
  printf '%s\n' "$1" | sed -n 's/^\*\*Base commit:\*\* *`\([0-9a-f][0-9a-f]*\)`.*/\1/p' | head -1
}

assert_not_contains() { # <description> <needle> <haystack>
  local desc="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*) fail "$desc  [$needle] unexpectedly present" ;;
    *)           pass "$desc" ;;
  esac
}

# ---------------------------------------------------------------------------
# STRING PREDICATES THAT ARE NOT PIPELINES.
#
# `printf '%s\n' "$x" | grep -q NEEDLE` is a DEFECT in this shell, and it has now bitten this
# campaign in three distinct ways. Every one of them is silent.
#
#   1. THE PIPE BINDS TO THE HELPER, NOT TO `printf`.
#      `assert_true "…" printf '%s\n' "$x" | grep -qx 'y'` parses as
#      `{ assert_true "…" printf '%s\n' "$x" ; } | grep -qx 'y'`. `assert_true` runs `printf`,
#      which always succeeds, so the assertion can only pass — and its `ok` line goes INTO grep, so
#      it is not even printed, and the `_ASSERTIONS` increment happens in the subshell and is lost.
#      Reproduced here before it was fixed: three such assertions, one of them on a needle that
#      cannot match and one on an EMPTY haystack, produced `TOTAL 0 assertion(s), 0 failure(s)`.
#      Two live instances were in `verify_wasi_shim_reuse_decision_recorded.sh` (M17), invisible in
#      its own transcript between two neighbouring `ok` lines.
#
#   2. UNDER `pipefail`, THE PIPELINE'S STATUS IS THE WRITER'S SIGNAL RATHER THAN THE READER'S
#      VERDICT. `grep -q` exits at its FIRST match; if `printf` is still writing it takes SIGPIPE
#      and the pipeline's status becomes 141, so the `if` takes the ELSE branch whatever the string
#      says. It is SIZE-DEPENDENT: below the 64 KiB pipe buffer `printf` finishes first and there is
#      no signal at all. `verify_upstream_world_state_reference_gate_green` was latent for eight
#      milestones and detonated the moment M20 grew `avm-wasm.yml` past 64 KiB.
#
#   3. Even where neither bites, the predicate forks two processes to answer a question bash can
#      answer with a `case`.
#
# `<<<` is NOT a fix for (2) — the shell becomes the writer and takes the signal instead.
# These five helpers are pure builtins: no pipeline, no subshell, no temporary file, no size
# dependence. `verify_no_pipeline_predicates.sh` asserts that no check-shell line in this tree uses
# the old shape, and exercises every helper here against a haystack larger than the pipe buffer.
#
# Each mirrors one `grep -q` spelling exactly:
#   str_has_line   <hay> <line>  = grep -qxF   (whole line, fixed string)
#   str_has_sub    <hay> <sub>   = grep -qF    (substring anywhere, fixed string)
#   str_has_word   <hay> <word>  = grep -qw    (fixed string on word boundaries)
#   str_has_re     <hay> <ere>   = an ERE over the WHOLE string (`^`/`$` are string ends)
#   str_has_line_re <hay> <ere>  = grep -qE    (an ERE tried against each LINE separately)
# The last distinction is load-bearing: bash's `=~` has no REG_NEWLINE, so `^` and `$` in
# `[[ $s =~ ^x$ ]]` anchor to the ends of the whole string and NOT to each line, and translating a
# `grep -qE '^foo$'` into `str_has_re` would silently stop matching.
# ---------------------------------------------------------------------------

str_has_line() { # <haystack> <line> -- whole-line fixed-string match; grep -qxF
  [ -n "$1" ] || return 1
  case $'\n'"$1"$'\n' in (*$'\n'"$2"$'\n'*) return 0 ;; esac
  return 1
}

str_has_sub() { # <haystack> <needle> -- fixed-string substring; grep -qF
  case "$1" in (*"$2"*) return 0 ;; esac
  return 1
}

_str_escape_ere() { # <literal> -> the same text as an ERE that matches only itself
  local s="$1" out="" i c
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    case "$c" in
      # Spelled as an alternation of single-character patterns rather than as one bracket
      # expression: inside a `case` glob a `]` closes the bracket and a `)` closes the pattern, so
      # `[\\.^$*+?()[\]{}|]` PARSES but escapes only `]` — measured, and it is exactly the
      # "the scanner around the needle counts too" failure this campaign keeps meeting.
      ( '\' | '.' | '^' | '$' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|' )
        out="$out\\$c" ;;
      ( * ) out="$out$c" ;;
    esac
  done
  printf '%s' "$out"
}

str_has_word() { # <haystack> <word> -- fixed string on word boundaries; grep -qw
  # The word is ESCAPED into an ERE rather than interpolated, so a needle containing `.`, `+` or
  # `[` cannot silently widen the match — the campaign has been bitten fourteen times by a needle
  # that matched more than it named.
  # The boundary class `[^[:alnum:]_]` contains the newline, so a word at the start or end of a
  # LINE is bounded by it exactly as `grep -w` would have it, and `^`/`$` cover the two string ends.
  local w
  [ -n "$2" ] || return 1
  w="$(_str_escape_ere "$2")"
  [[ $1 =~ (^|[^[:alnum:]_])$w($|[^[:alnum:]_]) ]]
}

str_has_re() { # <haystack> <ere> -- ERE over the WHOLE string; `^`/`$` are the string's ends
  [[ $1 =~ $2 ]]
}

str_has_line_re() { # <haystack> <ere> -- ERE tried against each LINE; grep -qE
  local re="$2" line
  local -a _lines=()
  local _had_f=0
  [ -n "$1" ] || return 1
  # A pattern that matches the empty string matches EVERY line, which is what `grep -E ''` does,
  # so answer that case before splitting — it is also the one case in which dropping empty lines
  # below could change the answer.
  if [[ "" =~ $re ]]; then return 0; fi
  # Split on newlines with the shell's own field splitting: no pipeline, no subshell, no here-string
  # (which would make the SHELL the writer), and linear rather than the quadratic cost of peeling
  # one line at a time off the front of a large string — measured 8.1 s versus 0.01 s on 199 KB.
  case $- in (*f*) _had_f=1 ;; esac
  set -f
  local IFS=$'\n'
  _lines=($1)
  [ "$_had_f" = 1 ] || set +f
  for line in "${_lines[@]}"; do
    [[ $line =~ $re ]] && return 0
  done
  return 1
}

# ---------------------------------------------------------------------------
# TRANSCRIPT COMPLETENESS — ONE IMPLEMENTATION, BECAUSE THERE WERE THREE.
#
# The V8/WASI stdout truncation has TWO recorded sightings and no established trigger: M9's
# observation-hook transcript stopped inside `burn` at record 16,719 of 38,915, and M8's
# `revert-rerun.transcript` held 259 lines of 1,318 — in both cases the prefix was byte-identical
# to the reference and then simply stopped, stderr was complete, and the next run passed. It is a
# fact about the RUN. A check that compares transcripts without asking that question first turns it
# into dozens of red assertions with names like "oob recorded no steps", every one of which reads
# like a discovery about the interpreter and none of which is.
#
# Until the trigger is known, the DETECTION is what has to be uniform, and it was not: M9 had
# `m9_completeness`, M17 had `m17_completeness` — the same seven lines, independently written — and
# M8's `test_revert_program_does_not_trap_module` had a third spelling inlined as a pair of
# `tail -1` comparisons. Three implementations are three chances for the next transcript check to
# be written without one. Both milestone helpers now delegate here, and
# `verify_transcript_truncation_detection_uniform.sh` asserts that every check that compares a
# transcript reaches this function.
#
# `absent` and `truncated-…` are DIFFERENT ANSWERS on purpose: a missing file is a broken run, a
# truncated one is this flake, and collapsing them would hide which happened.
# ---------------------------------------------------------------------------
transcript_completeness() { # <file> <sentinel> -> complete | absent | empty | truncated-after-N-lines-last-key-K
  local file="$1" sentinel="$2" lines last
  [ -f "$file" ] || { printf 'absent\n'; return 0; }
  # EMPTY IS ITS OWN ANSWER, and it is not a nicety. A run that never started — a module that would
  # not resolve, a binary that is not there — leaves a zero-byte transcript, and reporting that as
  # `truncated-after-0-lines` makes the refusal below tell the reader about a V8/WASI stdout flake
  # that had nothing to do with it. Found by this happening: M21's first surface probe failed with
  # `ERR_MODULE_NOT_FOUND` and the refusal printed the truncation story over it. Misattributing a
  # failure is exactly what this whole mechanism exists to stop, so it must not do it itself.
  [ -s "$file" ] || { printf 'empty\n'; return 0; }
  if awk -v k="$sentinel" '$1 == k { found = 1; exit } END { exit found ? 0 : 1 }' "$file"; then
    printf 'complete\n'; return 0
  fi
  lines="$(wc -l <"$file" | tr -d '[:space:]')"
  last="$(awk 'NF { k = $1 } END { print k }' "$file")"
  printf 'truncated-after-%s-lines-last-key-%s\n' "${lines:-0}" "${last:-none}"
}

# require_complete_transcript <file> <sentinel-key> <role> [<reference-file>]
#
# The refusal. Dies naming the truncation, the line counts and where stderr will be, instead of
# letting the caller emit a diff. The role is the caller's word for which transcript this is
# ("the re-run", "the reference"), because "a transcript is incomplete" does not say which.
require_complete_transcript() {
  local file="$1" sentinel="$2" role="$3" ref="${4:-}" verdict refnote=""
  verdict="$(transcript_completeness "$file" "$sentinel")"
  [ "$verdict" = complete ] && return 0
  # THREE DIFFERENT FAILURES, THREE DIFFERENT MESSAGES. Collapsing them is how a check comes to
  # tell the reader about a flake that is not what happened.
  case "$verdict" in
    (absent)
      die "$role transcript $file DOES NOT EXIST (expected sentinel '$sentinel').
     The run that should have written it did not get that far. Look at the run's own stderr and at
     whatever was supposed to produce this file; this is not the truncation flake." ;;
    (empty)
      die "$role transcript $file is EMPTY (expected sentinel '$sentinel').
     The process produced no stdout at all, which means it did not start rather than that it
     stopped part way — a module that would not resolve, a binary that is not there, a shell that
     died before exec. Read the run's stderr. This is NOT the V8/WASI truncation, and saying so is
     the point: a zero-line transcript reported as a truncation sends the next reader after the
     wrong thing." ;;
  esac
  [ -z "$ref" ] || [ ! -f "$ref" ] || refnote="
     the reference $ref has $(wc -l <"$ref" | tr -d '[:space:]') line(s)."
  die "$role transcript $file is INCOMPLETE: $verdict (expected sentinel '$sentinel').$refnote
     This is the V8/WASI stdout truncation, DRIFT.md D19 — and as of 2026-08-31 its trigger is
     KNOWN: the guest's fd 1 was a PIPE, libuv makes such an fd non-blocking, and the WASI guest's
     fd_write is dropped rather than retried when the reader stalls. Reproduced deterministically
     by starving the reader, and fixed in m6_in_devshell, which now moves the payload through a
     file. The guest's stderr is normally COMPLETE, which is the signature; a short stdout with a
     complete stderr is a fact about the RUN and not about the module. The comparison is refused
     rather than reported as a divergence.
     IF YOU ARE SEEING THIS AFTER THE FIX it is a NINTH sighting through a path the reproduction
     did not cover — record the sink, what else the machine was doing, and open a new entry rather
     than re-opening D19."
}

assert_file() { # <description> <path>
  local desc="$1" path="$2"
  if [ -f "$path" ]; then
    pass "$desc  [$path]"
  else
    fail "$desc  missing file [$path]"
  fi
}

assert_dir() { # <description> <path>
  local desc="$1" path="$2"
  if [ -d "$path" ]; then
    pass "$desc  [$path]"
  else
    fail "$desc  missing directory [$path]"
  fi
}

assert_ge() { # <description> <minimum> <actual>
  local desc="$1" min="$2" actual="$3"
  if [ -n "$actual" ] && [ "$actual" -ge "$min" ] 2>/dev/null; then
    pass "$desc  [$actual >= $min]"
  else
    fail "$desc  expected >= $min, got [$actual]"
  fi
}

# assert_nix_store: the point of the dev shells is that the toolchain comes from
# nix and not from the host. Every tool the checks name must resolve into the
# nix store.
assert_nix_store() { # <description> <path>
  local desc="$1" path="$2"
  case "$path" in
    /nix/store/*) pass "$desc  [$path]" ;;
    *)            fail "$desc  not a /nix/store path: [$path]" ;;
  esac
}

require_nix() {
  command -v nix >/dev/null 2>&1 || die "the 'nix' command is not available"
}

# ---------------------------------------------------------------------------
# require_work_dir <dir> <minimum-gb>
#
# Every milestone from M3 on builds aztec-packages into a work directory, and a work directory that
# cannot hold the build is a PRECONDITION failure — one line naming the directory and the shortfall
# — and not the twenty-five wrong answers it otherwise produces.
#
# M9's review found that the hard way: `/tmp` on that host is a quota-limited tmpfs, the quota went
# during M5's build, and M5 through M8 then emitted more than a hundred failed assertions
# interleaved with `write error: Disk quota exceeded` from `printf` itself. Every one of those
# failures was a true statement about a file that could not be written and a false statement about
# the thing the check was named for.
#
# Free space is checked AND a real write is attempted, because they are different questions: a
# quota is not free space, so `df` can report gigabytes available on a filesystem that will refuse
# the next byte this user writes. The probe is 4 MB, written and removed.
#
# The exit status is `die`'s 1 by default, which is what a check wants. Scripts with their own exit
# vocabulary set WORK_DIR_PRECONDITION_EXIT before sourcing their lib: run_avm_differential.sh sets
# it to 2, because in its vocabulary 1 means DIVERGENCE, and a work directory it cannot write is a
# broken run rather than a differing one. Collapsing those two is exactly what that script's
# exit-status contract exists to prevent.
#
# AND THE WORK DIRECTORY IS TAKEN EXCLUSIVELY, WHICH IS M15's REVIEW'S FINDING.
#
# Two `just verify-m9` runs were launched four minutes apart, both defaulting to the same
# `~/.cache/aztec-m9-observer`, and they clobbered each other: one rebuilt the tree while the other
# was benchmarking out of it ("required artefact missing: .../build-native-avm/bin/avm_differential"
# is in the loser's own log), and both appended to the SAME `bench/native.tsv`, so the samples file
# a timing interval was computed over held two runs' sessions under one set of session ids. The
# reading that came out of that — +2.28% CI [-1.42%, +6.07%] with the same-bytes control failing
# too — was then written up as a finding about foreign load on the machine. There was no foreign
# load. The contention was self-inflicted, and nothing anywhere refused it, because this function
# checked free space and nothing else.
#
# So a work directory is now HELD, for the lifetime of the process that took it, and a second
# holder is a precondition failure that names the first. The lock is an `flock` on a file inside
# the directory, so it is released by the kernel when the holder dies however it dies — no stale
# lock file survives a kill, which a PID file would.
#
# TWO THINGS MUST NOT TRIP OVER IT, and both are handled by the same exported ledger rather than by
# two mechanisms:
#
#   * the libraries ALIAS work directories on purpose — `lib_m14_world_state.sh` sets
#     `M6_WORK="$M14_WORK"`, `lib_m9_observer.sh` sets `M8_WORK="$M9_WORK"`, and M15 points four of
#     them at one directory — so one process calls this several times for the same path. flock
#     conflicts between two open file descriptions even inside one process, so a naive lock would
#     deadlock the campaign's own layering.
#   * a check may run another check, or the differential runner, as a CHILD against the same work
#     directory. That child is part of the same run and must not be refused by its own parent.
#
# `_WORK_DIR_LOCKS_HELD` is exported, so both cases are the same case: a path already in it is
# already held by this run, and the second request is a no-op.
# ---------------------------------------------------------------------------
WORK_DIR_PRECONDITION_EXIT="${WORK_DIR_PRECONDITION_EXIT:-1}"
_WORK_DIR_LOCKS_HELD="${_WORK_DIR_LOCKS_HELD:-}"
export _WORK_DIR_LOCKS_HELD

# There is deliberately NO opt-out. An unlocked run is exactly the run this exists to stop, and a
# switch that turned a refusal back into a silent share would be the first thing reached for the
# next time two runs collide. The refusal names the holder and says what to do about it; that is
# the whole interface.

_work_dir_hold() { # <canonical-dir> ; returns 0 if held (or already held), 1 if someone else has it
  local dir="$1" fd
  case ":$_WORK_DIR_LOCKS_HELD:" in
    *":$dir:"*) return 0 ;;
  esac
  command -v flock >/dev/null 2>&1 || {
    printf '  --   work-directory locking unavailable (no flock); concurrent runs are not refused\n'
    return 0
  }
  exec {fd}>"$dir/.work-dir.lock" || return 1
  if ! flock -n "$fd"; then
    # A REFUSAL AND A LINGERING CHILD ARE DIFFERENT THINGS, AND CONFLATING THEM COST M17 A WHOLE
    # RUN. The lock fd is inherited by every child this check spawns, so a grandchild that outlives
    # the check — `nix develop`'s wrapper, a ninja job server, a ccache process — KEEPS THE LOCK
    # after the process that took it has exited. Reproduced: a shell that takes the lock, forks a
    # child and exits leaves the lock held until the child dies. In M17's first full run that made
    # the check after the failing one report "another run already holds this work directory", naming
    # a pid that was already gone, and the same thing cascaded through five more checks.
    #
    # So the two cases are separated by asking whether the recorded holder is still ALIVE. If it is,
    # this is the concurrent run M15's review found and it is refused at once, which is the property
    # that matters. If it is not, the lock is a leftover and is waited for, briefly and out loud,
    # rather than turned into six false failures.
    local owner_pid
    owner_pid="$(awk 'NR==1 { print $2 }' "$dir/.work-dir.owner" 2>/dev/null)"
    if [ -n "$owner_pid" ] && kill -0 "$owner_pid" 2>/dev/null; then
      exec {fd}>&-
      return 1
    fi
    printf '  --   the work directory'"'"'s recorded holder (pid %s) has exited but a child of it still holds the lock; waiting up to %ss\n' \
      "${owner_pid:-unknown}" "${WORK_DIR_LOCK_WAIT:-90}"
    if ! flock -w "${WORK_DIR_LOCK_WAIT:-90}" "$fd"; then
      exec {fd}>&-
      return 1
    fi
  fi
  # Who holds it, for the diagnostic the NEXT run prints. Written after the lock is taken, so it
  # can never describe a holder that does not exist.
  printf 'pid %s  check %s  since %s\n' "$$" "${TEST_NAME:-?}" "$(date -Is 2>/dev/null || date)" \
    >"$dir/.work-dir.owner" 2>/dev/null || true
  _WORK_DIR_LOCKS_HELD="$_WORK_DIR_LOCKS_HELD:$dir"
  export _WORK_DIR_LOCKS_HELD
  return 0
}

require_work_dir() { # <dir> <minimum-gb>
  local dir="$1" min_gb="${2:-1}" avail_kb probe canon holder
  _wd_die() {
    printf '%s: cannot run: %s\n' "$TEST_NAME" "$*" >&2
    exit "$WORK_DIR_PRECONDITION_EXIT"
  }
  mkdir -p "$dir" 2>/dev/null \
    || _wd_die "the work directory cannot be created: $dir (set the milestone's <M>_WORK)"
  [ -w "$dir" ] || _wd_die "the work directory is not writable: $dir"
  avail_kb="$(df -Pk "$dir" 2>/dev/null | awk 'NR==2 { print $4 }')"
  case "$avail_kb" in
    ''|*[!0-9]*) _wd_die "could not read the free space of the work directory: $dir" ;;
  esac
  if [ "$avail_kb" -lt $((min_gb * 1024 * 1024)) ]; then
    _wd_die "the work directory has $((avail_kb / 1024 / 1024)) GB free and this milestone needs about ${min_gb} GB: $dir
             /tmp is usually a small tmpfs; point the milestone's <M>_WORK somewhere with room."
  fi
  probe="$dir/.write-probe.$$"
  if ! dd if=/dev/zero of="$probe" bs=1M count=4 >/dev/null 2>&1; then
    rm -f "$probe" 2>/dev/null
    _wd_die "the work directory reports free space but refuses a 4 MB write: $dir
             a disk quota, not a full filesystem — the checks would otherwise report this as
             dozens of unrelated assertion failures."
  fi
  rm -f "$probe"
  # LAST, so that a directory which cannot be written is reported as that rather than as a lock
  # failure. `-P` resolves symlinks, so two spellings of one directory are one lock.
  canon="$(cd "$dir" && pwd -P)" || _wd_die "the work directory vanished while it was being checked: $dir"
  if ! _work_dir_hold "$canon"; then
    holder="$(cat "$canon/.work-dir.owner" 2>/dev/null || true)"
    _wd_die "another run already holds this work directory: $canon
             held by: ${holder:-(unknown — the lock is taken but the owner file is unreadable)}
             Two runs sharing one work directory rebuild the tree under each other and append to
             one samples file; M15's review found a timing interval computed over two runs' sessions
             under one set of session ids, and it was written up as foreign load on the machine.
             Wait for that run, kill it, or give this one its own directory by setting the
             milestone's <M>_WORK."
  fi
}

# in_shell <repo> <script>: run <script> under `nix develop` for <repo>.
# stdout is the script's stdout; the dev shell's own shellHook banner goes to
# the caller's stderr, so parsing stdout stays reliable.
in_shell() { # <repo-root> <script-text>
  local root="$1" script="$2"
  ( cd "$root" && nix develop --command bash -c "$script" ) 2>/dev/null
}

in_shell_status() { # <repo-root> <script-text> -> exit status, output on stdout
  local root="$1" script="$2"
  ( cd "$root" && nix develop --command bash -c "$script" ) 2>&1
}

# ---------------------------------------------------------------------------
# use_devshell_node — node, npm and npx from THIS REPOSITORY's dev shell, asserted.
#
# A check that runs bare `node` runs whatever the caller's PATH resolves, and on a workstation that
# is as likely to be a version manager's node as the flake's: the same check is then a different
# measurement depending on whether direnv happened to load. The dev shell's node is resolved with
# `nix develop` itself, its directory is put FIRST on PATH so every later `node`/`npm` in the check
# and in anything it spawns is that one, and two assertions say so: it is a /nix/store path, and it
# is the v24 aztec-packages' .nvmrc pins. The resolution is cached per flake input hash, so a
# milestone pays for one evaluation rather than one per check; a cached path that no longer exists
# is re-resolved rather than trusted.
# ---------------------------------------------------------------------------
use_devshell_node() {
  local key cache node=""
  key="$(cat "$REPO_ROOT/flake.nix" "$REPO_ROOT/flake.lock" "$REPO_ROOT"/nix/*.nix 2>/dev/null \
    | sha256sum | cut -c1-16)"
  cache="$HOME/.cache/aztec-devshell-node/$key"
  [ -f "$cache" ] && node="$(cat "$cache")"
  if [ -z "$node" ] || [ ! -x "$node" ]; then
    node="$(in_shell "$REPO_ROOT" 'printf "devshell-node=%s\n" "$(command -v node)"' \
      | sed -n 's/^devshell-node=//p' | tail -1)"
    [ -n "$node" ] && [ -x "$node" ] \
      || die "could not resolve node from this repository's dev shell (nix develop in $REPO_ROOT)"
    mkdir -p "$(dirname "$cache")" && printf '%s\n' "$node" >"$cache"
  fi
  PATH="$(dirname "$node"):$PATH"
  export PATH
  hash -r
  assert_nix_store "node resolves into the dev shell's nix store, not the inherited PATH" \
    "$(command -v node)"
  assert_prefix "…and it is the pinned Node 24" "v24." "$(node --version 2>/dev/null)"
}

# ---------------------------------------------------------------------------
# A SUMMARY LINE EVEN ON AN ABNORMAL EXIT — M22's machinery, MOVED HERE AT LAST.
#
# M22 wrote this trap and said a third milestone wanting it is when it moves into `lib.sh`. M24
# declined for M22's own reason ("changing the abnormal-exit behaviour of a hundred and fifty
# checks does not belong in a commit about a trace writer"), which was right for M24 and recorded
# as owed. **There are now FOURTEEN independent copies of these eight lines** — `lib_m22` through
# `lib_m37` — and the milestone that needed it fifteenth is M9, which is not a new milestone at all
# but the campaign's oldest open item.
#
# WHAT IT IS FOR. `die` exits without printing a summary line, and the sweep counts summary lines.
# So a check that correctly REFUSES to compare contributes 0 where it contributes 140, and the
# milestone reads *smaller* rather than *red* — "a missing check reads as a smaller milestone, not
# as a red one", which cost this campaign 283 assertions at every M9 truncation sighting since M24.
# With the trap installed the same refusal prints `<check>: N assertion(s), M+1 failure(s)` at
# column 0, so the sweep sees a failure instead of an absence.
#
# INSTALLING IT IS STILL OPT-IN. It is defined here so there is ONE implementation; it is not
# armed by default, because arming it for every check in the repository is a behavioural change to
# a hundred and fifty checks and belongs in a commit that measures that, not in this one. The
# fourteen milestone wrappers now delegate here rather than each carrying the body.
# ---------------------------------------------------------------------------
_FINISH_CALLED=0
_abnormal_exit_summary() {
  local rc=$?
  [ "$_FINISH_CALLED" = "1" ] && return 0
  printf '%s: %d assertion(s), %d failure(s)\n' "$TEST_NAME" "$_ASSERTIONS" "$((_FAILURES + 1))"
  printf '%s: FAIL — exited (status %d) before finish; the summary above counts that as a failure\n' \
    "$TEST_NAME" "$rc" >&2
}
summary_on_abnormal_exit() {
  trap _abnormal_exit_summary EXIT
}

finish() {
  _FINISH_CALLED=1
  printf '%s: %d assertion(s), %d failure(s)\n' \
    "$TEST_NAME" "$_ASSERTIONS" "$_FAILURES"
  if [ "$_ASSERTIONS" -eq 0 ]; then
    printf '%s: FAIL — no assertions ran\n' "$TEST_NAME" >&2
    exit 1
  fi
  if [ "$_FAILURES" -ne 0 ]; then
    printf '%s: FAIL\n' "$TEST_NAME" >&2
    exit 1
  fi
  printf '%s: PASS\n' "$TEST_NAME"
}
