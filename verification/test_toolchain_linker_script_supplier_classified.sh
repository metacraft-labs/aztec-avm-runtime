#!/usr/bin/env bash
# test_toolchain_linker_script_supplier_classified
#
# A RUST TOOLCHAIN SHIPS A SHARED OBJECT THAT IS NOT AN ELF FILE. Rust 1.89.0's lib/ holds
# `libLLVM-20-rust-1.89.0-stable.so`, which is the 42-byte linker script
#
#     INPUT(libLLVM.so.20.1-rust-1.89.0-stable)
#
# written in place of a symbolic link so that linking against LLVM still reaches the real shared
# object beside it. lib_toolchain.sh roots every /nix/store path a toolchain's ELF files name, and
# its collector (`tc_elf_store_refs`, behind `tc_root_elf_refs`) handed every file it was given to
# the selected patchelf, threw every patchelf diagnostic away, and took its exit status from
# whichever file came LAST. Measured before the fix, on a real 1.89.0 lib/ and on this fixture:
#
#   * script last: exit 1, and not one word on stderr. `find` lists a directory in the
#     filesystem's order, and last is where it put the script on the host that met this;
#   * script first: exit 0, the script skipped, so the store paths of the ELF it names were rooted
#     only if that ELF happened to be in the list as well;
#   * and a file patchelf cannot read at all -- other text, or an ELF header over garbage --
#     anywhere but last: exit 0, with nothing said.
#
# `_tc_rust_elves` had learnt to resolve the script, which kept it away from the collector on one
# path; the collector itself still answered by position. Both now share one classifier.
#
# WHAT IT ASSERTS
#   1. A genuine script supplies the ELF it names. The enumerator lists that ELF and not the
#      script, and `tc_root_elf_refs` roots exactly the store paths the toolchain's ELF files name
#      (an executable's interpreter and RUNPATH; the RUNPATH of a shared object, which legitimately
#      has no interpreter), whether it is given the enumerated suppliers or the raw files in any
#      order -- the script last included -- and the collector's answer does not depend on the order.
#      As in a real nixpkgs-rustup toolchain, NO fixture RUNPATH names glibc: glibc is reached only
#      as the executable's interpreter, so a collector that drops the interpreter leaves it unrooted.
#   2. Every other supplier is REFUSED, wherever it sits in the list -- the collector is handed it
#      first, in the middle and last -- by the enumerator, by the
#      collector (which then roots nothing) and through the health check (which stops there): other
#      text, glibc's own `GROUP ( ... )` script among it; a script naming two files, or with
#      anything after it; a script whose target escapes its directory, is missing, is a directory,
#      is a symbolic link (even one resolving inside the directory) or is not an ELF; and an ELF
#      the selected patchelf cannot parse, given directly or named by a script, with patchelf's
#      own diagnostic left on stderr; and an executable whose PT_INTERP program header names an
#      interpreter patchelf cannot print (its `.interp` section header renamed, so patchelf says
#      exactly what it says of a shared object). Each refusal names the supplier.
#   3. NEGATIVE CONTROL (--mutate): the test is first run against the unmodified library and must
#      pass. Then copies of lib_toolchain.sh with the collector no longer classifying what it is
#      given, with the classifier no longer asking patchelf, with a symbolic-link target accepted,
#      with the interpreter dropped from what is rooted, with interpreter-read failures swallowed
#      again, and with only the FIRST file's refusal propagated must each fail this test on an
#      assertion (a `FAIL` line, and not `cannot run:`). Prints "MUTATION KILLED" for each.
#
# WHAT IS REAL. lib_toolchain.sh, sourced unmodified, with nothing in it stubbed; the patchelf it
# selects (nixpkgs#patchelf through this repository's flake.lock); ELF files copied from that
# patchelf's own closure, so every interpreter and RUNPATH they name is a store path that exists;
# and `nix-store --add-root`, into a scratch $TC_GCROOTS removed afterwards. The toolchain is a
# fixture laid out under a scratch $RUSTUP_HOME with the real file names: installing one downloads
# hundreds of megabytes, and what is under test is what the library does with the files it finds.
#
# Usage: test_toolchain_linker_script_supplier_classified.sh [--mutate]
TEST_NAME=test_toolchain_linker_script_supplier_classified
. "$(dirname "$0")/lib.sh"
set -uo pipefail

LIB="${TOOLCHAIN_SUPPLIER_TEST_LIB:-$VERIFY_DIR/lib_toolchain.sh}"
[ -f "$LIB" ] || die "no $LIB"
require_nix
command -v python3 >/dev/null 2>&1 || die "python3 is required"

S="$(mktemp -d)" || die "mktemp failed"
trap 'rm -rf "$S"' EXIT
# Physical, so a path the library prints and a path this test spells are the same string.
S="$(cd "$S" && pwd -P)" || die "the scratch directory vanished"

# shellcheck disable=SC2016 # the sed scripts below match and write shell text, unexpanded
if [ "${1:-}" = "--mutate" ]; then
  # The unmodified library first: a kill below means nothing unless this passes.
  TOOLCHAIN_SUPPLIER_TEST_LIB="$LIB" "$0" >"$S/control.log" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q ': PASS$' "$S/control.log"; then
    pass "the test passes against the unmodified library"
  else
    cat "$S/control.log" >&2
    fail "the test does not pass against the unmodified library (status $rc), so no mutation can be judged"
    finish
  fi
  # Unclassified: the collector hands every file it is given to patchelf as an ELF again.
  sed 's/^  elves="\$(_tc_elf_suppliers --interp "\$@")" || return 1$/  elves="$(printf '"'"'0 %s\\n'"'"' "$@")"/' \
    "$LIB" >"$S/unclassified.sh"
  # Unchecked: the classifier takes the ELF magic as proof that patchelf can read the file.
  sed "s/^    if subprocess\\.run(\\[patchelf, '--print-rpath', path\\],\$/    if False and subprocess.run([patchelf, '--print-rpath', path],/" \
    "$LIB" >"$S/unchecked.sh"
  # Symlinked: a script's target is examined through a symbolic link rather than as itself.
  sed 's/^        identity = os\.lstat(target)$/        identity = os.stat(target)/' "$LIB" >"$S/symlinked.sh"
  # Interpreter-dropped: the collector roots RUNPATH entries only, never the interpreter.
  sed 's/^    done <<<"\$interp:\$rpath:"$/    done <<<"$rpath:"/' "$LIB" >"$S/interp-dropped.sh"
  # Interpreter-swallowed: as before the fix, every failure to print an interpreter is discarded,
  # by the classifier and by the collector alike.
  sed -e "s/^    if has and subprocess\\.run(\\[patchelf, '--print-interpreter', path\\],\$/    if False and subprocess.run([patchelf, '--print-interpreter', path],/" \
      -e 's/^      interp="\$("\$pe" --print-interpreter "\$f")" \&\& \[ -n "\$interp" \] \\$/      interp="$("$pe" --print-interpreter "$f" 2>\/dev\/null)" || interp=""; true \\/' \
    "$LIB" >"$S/interp-swallowed.sh"
  # First-only: the collector classifies each file alone and keeps only the FIRST file's refusal;
  # a later file that is refused just supplies nothing. Position decides again.
  sed 's/^  elves="\$(_tc_elf_suppliers --interp "\$@")" || return 1$/  elves="$(_tc_elf_suppliers --interp "$1" || exit 1; for a in "${@:2}"; do _tc_elf_suppliers --interp "$a" 2>\/dev\/null; done; true)" || return 1/' \
    "$LIB" >"$S/first-only.sh"
  for m in unclassified unchecked symlinked interp-dropped interp-swallowed first-only; do
    if cmp -s "$LIB" "$S/$m.sh"; then
      fail "mutation '$m' changed nothing: the text it targets is gone from $LIB"
      continue
    fi
    [ "$m" != interp-swallowed ] || [ "$(diff "$LIB" "$S/$m.sh" | grep -c '^>')" -eq 2 ] \
      || { fail "mutation '$m' did not change both of the lines it targets"; continue; }
    TOOLCHAIN_SUPPLIER_TEST_LIB="$S/$m.sh" "$0" >"$S/$m.log" 2>&1
    rc=$?
    first="$(grep -m1 '^  FAIL ' "$S/$m.log")"
    if [ "$rc" -ne 0 ] && [ -n "$first" ] && ! grep -q 'cannot run:' "$S/$m.log"; then
      echo "MUTATION KILLED: $m -- first failure:${first#  FAIL}"
      pass "the test fails against the '$m' mutation"
    else
      fail "the test is not killed by the '$m' mutation (status $rc, no FAIL line or it could not run); see below"
      cat "$S/$m.log" >&2
    fi
  done
  finish
  exit 0   # finish exits only on failure
fi

# The library finds pins.json and flake.lock from its own location, and a mutated copy lives here.
export TC_REPO_ROOT="$REPO_ROOT"
# shellcheck source=verification/lib_toolchain.sh
. "$LIB"

# --- the selected patchelf and the store paths its own files name -------------------------------
# Resolved once in this shell and rooted where every build roots it; the rooting under test goes
# to a scratch directory from here on.
_tc_patchelf >/dev/null || die "patchelf did not resolve through $REPO_ROOT/flake.lock"
PE="$(_tc_patchelf)"
export TC_GCROOTS="$S/gcroots"

store_of() { # <path> -- its top-level /nix/store path
  [[ $1 =~ ^(/nix/store/[a-z0-9]{32}-[^/]+) ]] || return 1
  printf '%s\n' "${BASH_REMATCH[1]}"
}
PE_STORE="$(store_of "$PE")" || die "the selected patchelf is not in the store: $PE"
INTERP="$("$PE" --print-interpreter "$PE")" || die "the selected patchelf has no interpreter"
RUNPATH="$("$PE" --print-rpath "$PE")" || die "the selected patchelf has no readable RUNPATH"
GLIBC_LIB="$(dirname "$INTERP")"
GLIBC_STORE="$(store_of "$INTERP")" || die "the selected patchelf's interpreter is not in the store: $INTERP"
# patchelf's RUNPATH entry that is NOT glibc's (gcc's lib, for libstdc++): what the fixture's
# executable and driver name, so that glibc is reachable only through the interpreter -- as in a
# real nixpkgs-rustup toolchain, whose bin/ ELF files have RUNPATH `$ORIGIN/../lib` alone.
GCC_LIB=""
while IFS= read -r e; do
  [ -n "$e" ] || continue
  case "$e" in "$GLIBC_STORE"/* | "$GLIBC_STORE") continue ;; esac
  [ -z "$GCC_LIB" ] || die "the selected patchelf's RUNPATH names more than one non-glibc entry: $RUNPATH"
  GCC_LIB="$e"
done < <(tr ':' '\n' <<<"$RUNPATH")
[ -n "$GCC_LIB" ] || die "the selected patchelf's RUNPATH names nothing but glibc: $RUNPATH"
GCC_STORE="$(store_of "$GCC_LIB")" || die "patchelf's RUNPATH entry $GCC_LIB is not in the store"

# Two small shared objects that, like every shared object, have NO interpreter and a RUNPATH
# patchelf can read: the shape of librustc_driver and of the LLVM library.
SHARED=()
while IFS=' ' read -r _ f; do
  [ "$(head -c4 "$f" | od -An -c | tr -d ' ')" = '177ELF' ] || continue
  "$PE" --print-interpreter "$f" >/dev/null 2>&1 && continue
  "$PE" --print-rpath "$f" >/dev/null 2>&1 || continue
  SHARED+=("$f")
  [ "${#SHARED[@]}" -lt 2 ] || break
done < <(find "$GLIBC_LIB" -maxdepth 1 -type f -name 'lib*.so*' -printf '%s %p\n' | sort -n)
[ "${#SHARED[@]}" -eq 2 ] || die "found no two shared objects without an interpreter in $GLIBC_LIB"
# A real GNU ld script, `GROUP ( ... )`: not the shape of the toolchain's, and an example of the
# text a supplier list must refuse. glibc's own libc.so where this pin keeps it beside the
# libraries; otherwise the same text, written out.
GROUP_SCRIPT="$S/libc-group.so"
if [ -f "$GLIBC_LIB/libc.so" ]; then
  cp "$GLIBC_LIB/libc.so" "$GROUP_SCRIPT" || die "could not copy $GLIBC_LIB/libc.so"
else
  printf '/* GNU ld script */\nGROUP ( libc.so.6 libc_nonshared.a  AS_NEEDED ( %s ) )\n' \
    "$(basename "$INTERP")" >"$GROUP_SCRIPT" || die "could not write $GROUP_SCRIPT"
fi

LLVM_SCRIPT=libLLVM-20-rust-1.89.0-stable.so
LLVM=libLLVM.so.20.1-rust-1.89.0-stable
DRIVER=librustc_driver-d160d0a70631e302.so

# make_toolchain <dir> -- a toolchain laid out the way rustup lays out 1.89.0: an executable with an
# interpreter and a RUNPATH, a shell wrapper beside it, two shared objects, and the 42-byte script.
# The LLVM library's RUNPATH is the ONE place the patchelf package's own store path is named, so
# whether that path is rooted says whether the script was followed to it; and the executable's
# interpreter is the ONE place glibc is named, so whether glibc is rooted says whether the
# interpreter was collected.
make_toolchain() {
  local t="$1"
  mkdir -p "$t/bin" "$t/lib" || return 1
  cp "$PE" "$t/bin/rustc" && chmod u+w "$t/bin/rustc" || return 1
  # shellcheck disable=SC2016 # $ORIGIN is for the loader, not the shell
  "$PE" --set-rpath '$ORIGIN/../lib'":$GCC_LIB" "$t/bin/rustc" || return 1
  printf '#!/bin/sh\nexec gdb "$@"\n' >"$t/bin/rust-gdb" && chmod +x "$t/bin/rust-gdb" || return 1
  cp "${SHARED[0]}" "$t/lib/$LLVM" && chmod u+w "$t/lib/$LLVM" || return 1
  "$PE" --set-rpath "$PE_STORE/bin" "$t/lib/$LLVM" || return 1
  cp "${SHARED[1]}" "$t/lib/$DRIVER" && chmod u+w "$t/lib/$DRIVER" || return 1
  "$PE" --set-rpath "$GCC_LIB" "$t/lib/$DRIVER" || return 1
  printf 'INPUT(%s)\n' "$LLVM" >"$t/lib/$LLVM_SCRIPT"
}

# roots_of <prefix> -- the store paths rooted under that prefix, sorted.
roots_of() {
  local l
  for l in "$TC_GCROOTS/$1--"*; do
    [ -L "$l" ] && readlink "$l"
  done | LC_ALL=C sort
}

# names <haystack> <path> -- the path appears as a whole name: followed by ':', ' ', a newline or
# the end, so `lib/libmissing.so` is not found inside `lib/libmissing.so.1`.
names() {
  local h="$1"$'\n' p="$2"
  case "$h" in *"$p:"* | *"$p "* | *"$p"$'\n'*) return 0 ;; esac
  return 1
}

# assert_refused <description> <status> -- a refusal is any status but 0.
assert_refused() {
  if [ "$2" -ne 0 ]; then pass "$1  [status $2]"; else fail "$1  -- it exited 0"; fi
}

# assert_names <description> <stderr> <path>
assert_names() {
  if names "$2" "$3"; then pass "$1"; else fail "$1  -- [$3] not named in: $(printf '%s' "$2" | head -c 600)"; fi
}

export RUSTUP_HOME="$S/rustup-home"
T="$(tc_rust_toolchain_dir 1.89.0)"
make_toolchain "$T" || die "could not lay out the fixture toolchain at $T"
[ "$(wc -c <"$T/lib/$LLVM_SCRIPT")" -eq 42 ] || die "the fixture script is not the genuine 42 bytes"

# What the toolchain's ELF files name, read straight from them: rustc's interpreter (glibc) and
# RUNPATH (gcc's lib), the driver's RUNPATH (gcc's lib again), and the LLVM library's RUNPATH (the
# patchelf package).
EXPECT="$(printf '%s\n' "$GLIBC_STORE" "$GCC_STORE" "$PE_STORE" | LC_ALL=C sort -u)"
[ "$(printf '%s\n' "$EXPECT" | grep -c .)" -eq 3 ] || die "glibc, gcc's lib and patchelf are not three store paths"
case $'\n'"$(store_of "$INTERP"; "$PE" --print-rpath "$T/bin/rustc" | tr ':' '\n')"$'\n' in
  *$'\n'"$PE_STORE"*) die "rustc itself names $PE_STORE, so the script's target could not be told apart" ;;
esac
# Only the interpreter names glibc: no RUNPATH in the fixture does.
for f in "$T/bin/rustc" "$T/lib/$LLVM" "$T/lib/$DRIVER"; do
  case "$("$PE" --print-rpath "$f")" in
    *"$GLIBC_STORE"*) die "$f's RUNPATH names $GLIBC_STORE, so collecting the interpreter is untested" ;;
  esac
done

# --- 1. a genuine script supplies the ELF it names --------------------------------------------
echo "== a genuine linker script among the suppliers"
out="$(_tc_rust_elves "$T" 2>"$S/err")"
assert_eq "the enumerator accepts a toolchain whose lib/ carries the genuine script" 0 "$?"
assert_eq "it lists the ELF the script names and the ELF files, never the script or a wrapper" \
  "$(printf '%s\n' "$T/bin/rustc" "$T/lib/$LLVM" "$T/lib/$DRIVER" | LC_ALL=C sort)" "$out"

# Unquoted, exactly as tc_rust_ensure passes the enumerator's answer on.
# shellcheck disable=SC2086
tc_root_elf_refs enumerated $out 2>"$S/err"
assert_eq "tc_root_elf_refs over the enumerated suppliers succeeds" 0 "$?"
assert_eq "and roots exactly the store paths the toolchain's ELF files name" "$EXPECT" "$(roots_of enumerated)"

tc_root_elf_refs script-last "$T/bin/rustc" "$T/lib/$DRIVER" "$T/lib/$LLVM" "$T/lib/$LLVM_SCRIPT" 2>"$S/err"
rc=$?
assert_eq "tc_root_elf_refs over the raw suppliers with the script LAST succeeds" 0 "$rc"
[ "$rc" -eq 0 ] || note "its stderr: [$(head -c 400 "$S/err")]"
assert_eq "and roots the same store paths" "$EXPECT" "$(roots_of script-last)"

tc_root_elf_refs script-first "$T/lib/$LLVM_SCRIPT" "$T/bin/rustc" 2>"$S/err"
assert_eq "with the script FIRST and the ELF it names not given, it succeeds" 0 "$?"
assert_eq "and the store path only that ELF names is rooted through the script" \
  "$EXPECT" "$(roots_of script-first)"

fwd="$(tc_elf_store_refs "$T/lib/$LLVM_SCRIPT" "$T/lib/$LLVM" "$T/lib/$DRIVER" "$T/bin/rustc" 2>/dev/null)"
fwd="status $? $fwd"
rev="$(tc_elf_store_refs "$T/bin/rustc" "$T/lib/$DRIVER" "$T/lib/$LLVM" "$T/lib/$LLVM_SCRIPT" 2>/dev/null)"
rev="status $? $rev"
assert_eq "the collector's status and answer do not depend on the order of its arguments" "$fwd" "$rev"

out="$(tc_elf_store_refs "$T/lib/$LLVM" 2>"$S/err")"
assert_eq "a shared object with no interpreter is collected by its RUNPATH" "status 0 $PE_STORE" "status $? $out"
assert_eq "and its absent interpreter is not reported" "" "$(cat "$S/err")"

( _tc_rust_healthy 1.89.0 ) >/dev/null 2>"$S/err"
# The fixture's rustc is a copy of patchelf, so the health check can only fail at its last step,
# the version; reaching it means every supplier was classified and every store path was present.
assert_contains "the health check classifies the genuine toolchain and reaches its version step" \
  "$T/bin/rustc says [" "$(cat "$S/err")"

# --- 2. everything else is refused, wherever it sits ------------------------------------------
# refusal <name> <offending supplier, relative to the toolchain> <setup, run in the toolchain dir>
refusal() {
  local name="$1" bad="$2" setup="$3" home t err
  home="$S/case-$name"
  t="$(RUSTUP_HOME="$home" tc_rust_toolchain_dir 1.89.0)"
  make_toolchain "$t" || die "could not lay out the toolchain for '$name'"
  ( cd "$t" && eval "$setup" ) || die "could not set up '$name'"
  echo "== refused: $name"

  _tc_rust_elves "$t" >/dev/null 2>"$S/err"
  assert_refused "$name: the enumerator refuses the toolchain" "$?"
  assert_names "$name: naming $bad" "$(cat "$S/err")" "$t/$bad"

  local pos out
  for pos in first middle last; do
    case "$pos" in
      first) set -- "$t/$bad" "$t/bin/rustc" "$t/lib/$DRIVER" ;;
      middle) set -- "$t/bin/rustc" "$t/$bad" "$t/lib/$DRIVER" ;;
      last) set -- "$t/bin/rustc" "$t/lib/$DRIVER" "$t/$bad" ;;
    esac
    out="$(tc_root_elf_refs "case-$name-$pos" "$@" 2>"$S/err")"
    assert_refused "$name: tc_root_elf_refs refuses it as the $pos file" "$?"
    err="$(cat "$S/err")"
    assert_eq "$name: and, $pos, prints nothing and roots nothing" "" "$out$(roots_of "case-$name-$pos")"
    assert_names "$name: $pos, naming $bad" "$err" "$t/$bad"
  done

  ( RUSTUP_HOME="$home" _tc_rust_healthy 1.89.0 ) >/dev/null 2>"$S/err"
  assert_refused "$name: the health check refuses the toolchain" "$?"
  err="$(cat "$S/err")"
  assert_names "$name: at classification, naming $bad" "$err" "$t/$bad"
  assert_not_contains "$name: and stops there, before the version step" "$t/bin/rustc says [" "$err"
  assert_not_contains "$name: on the classifier's refusal, not the too-few-files guard" "too few ELF files" "$err"
}

# unreadable <name> <elf> <supplier> [<query>] -- handed <supplier> between two good files, the
# collector refuses and reports what the selected patchelf itself says about <elf> when asked
# <query> (default --print-rpath), instead of discarding it.
unreadable() {
  local name="$1" elf="$2" supplier="$3" query="${4:---print-rpath}" t expected
  t="$(RUSTUP_HOME="$S/case-$name" tc_rust_toolchain_dir 1.89.0)"
  expected="$("$PE" "$query" "$t/$elf" 2>&1 >/dev/null)"
  [ -n "$expected" ] || die "patchelf answers $query for $t/$elf after all"
  tc_root_elf_refs "case-$name-diagnostic" "$t/lib/$DRIVER" "$t/$supplier" "$t/bin/rustc" 2>"$S/err"
  assert_refused "$name: tc_root_elf_refs refuses it between two good files" "$?"
  assert_contains "$name: the selected patchelf's own diagnostic is reported, not discarded" \
    "$expected" "$(cat "$S/err")"
}

# damage_interp_section <elf> -- rename the `.interp` SECTION header to `.INTERP`, leaving the
# PT_INTERP program header the kernel loads by untouched: the file still runs, and patchelf says
# `cannot find section '.interp'`, word for word what it says of a shared object.
damage_interp_section() {
  python3 -I - "$1" <<'PYDAMAGE'
import struct, sys
path = sys.argv[1]
data = bytearray(open(path, 'rb').read())
assert data[:4] == b'\x7fELF' and data[4] == 2 and data[5] == 1, 'a 64-bit little-endian ELF'
shoff, = struct.unpack_from('<Q', data, 0x28)
shentsize, shnum, shstrndx = struct.unpack_from('<HHH', data, 0x3A)
strtab, = struct.unpack_from('<Q', data, shoff + shstrndx * shentsize + 0x18)
for i in range(shnum):
    name, = struct.unpack_from('<I', data, shoff + i * shentsize)
    at = strtab + name
    if data[at:at + 8] == b'.interp\0':
        data[at:at + 8] = b'.INTERP\0'
        break
else:
    sys.exit('no .interp section in %s' % path)
open(path, 'wb').write(bytes(data))
PYDAMAGE
}

refusal text lib/libnotes.so "printf 'hello, linker\n' >lib/libnotes.so"
refusal gnu-group lib/libc-group.so "cp '$GROUP_SCRIPT' lib/libc-group.so"
refusal two-names lib/libtwo.so "printf 'INPUT(%s %s)\n' '$LLVM' '$DRIVER' >lib/libtwo.so"
refusal trailing lib/libtrail.so "printf 'INPUT(%s)\nINPUT(%s)\n' '$LLVM' '$DRIVER' >lib/libtrail.so"
refusal escaping lib/libescape.so \
  "cp lib/$LLVM outside-$LLVM && printf 'INPUT(../outside-%s)\n' '$LLVM' >lib/libescape.so"
refusal parent lib/libparent.so "printf 'INPUT(..)\n' >lib/libparent.so"
refusal missing lib/libmissing.so "printf 'INPUT(libmissing.so.1)\n' >lib/libmissing.so"
refusal directory lib/libdirectory.so \
  "mkdir lib/libdirectory.so.1 && printf 'INPUT(libdirectory.so.1)\n' >lib/libdirectory.so"
refusal symlink lib/libsymlink.so \
  "ln -s '$LLVM' lib/libLLVM-link && printf 'INPUT(libLLVM-link)\n' >lib/libsymlink.so"
refusal not-elf lib/libnotelf.so \
  "printf 'not an ELF\n' >lib/notes.txt && printf 'INPUT(notes.txt)\n' >lib/libnotelf.so"
# An ELF header over nothing: the magic is there, and patchelf still cannot parse the file.
refusal malformed-elf lib/libbroken.so "{ printf '\\177ELF'; head -c 200 /dev/zero; } >lib/libbroken.so"
unreadable malformed-elf lib/libbroken.so lib/libbroken.so
refusal malformed-target lib/libscript-broken.so \
  "{ printf '\\177ELF'; head -c 200 /dev/zero; } >lib/broken-target && printf 'INPUT(broken-target)\n' >lib/libscript-broken.so"
unreadable malformed-target lib/broken-target lib/libscript-broken.so
# An executable whose interpreter patchelf cannot print, though the kernel still finds it.
refusal damaged-interp bin/cargo "cp bin/rustc bin/cargo && damage_interp_section bin/cargo"
unreadable damaged-interp bin/cargo bin/cargo --print-interpreter

finish
