#!/usr/bin/env bash
# lib_toolchain.sh — the Rust toolchain and the nix packages the build scripts run under, PINNED
# and ROOTED.
#
# Not to be executed directly: sourced by the `build_*.sh` scripts and the checks that run cargo.
# Every function here REPORTS on stderr and RETURNS non-zero rather than exiting, because several
# are called inside `$( … )`; the caller turns a refusal into its own `die`.
#
# ---------------------------------------------------------------------------
# THREE THINGS THIS FILE EXISTS TO STOP, EACH OF WHICH HAPPENED.
#
# 1. `nix shell nixpkgs#rustup` RESOLVES THROUGH THE INVOKING USER'S FLAKE REGISTRY, not through
#    this repository's `flake.lock`. Measured on the host that met it: the registry answered
#    `rustup-1.29.1` and the lock answers `rustup-1.29.0`, and `capnproto` and `zstd` differ the
#    same way. Every package here is resolved with `--inputs-from "$REPO_ROOT"`, the pattern
#    `ct-writer/build.rs` already used, so the answer is the lock's and nobody else's.
#
# 2. `rustup toolchain install stable` FLOATS. `stable` moved from 1.98.1 to 1.99.0 on its own and
#    the shipped `ct-writer` module went from 743,420 to 744,237 bytes, which broke every document
#    figure re-derived from it. The version is `pins.json`'s `toolchain.rust.version`, installed by
#    that exact name, and `rustc --version` is REQUIRED to say it. Crates that carry their own
#    `rust-toolchain.toml` (the Noir trees, avm-transpiler) are held to THAT file's channel instead —
#    forcing the pin on them would silently change which compiler built those artefacts — and are
#    held to it the same way.
#
# 3. RUSTUP FROM NIXPKGS PATCHELFS EVERY TOOLCHAIN IT DOWNLOADS to a nix-store glibc (the
#    interpreter) and zlib (the rpath). Nothing roots those paths, so a host `nix store gc` deleted
#    them and every binary in the toolchain died with `required file not found` or
#    `libz.so.1: cannot open shared object file` — including `rust-lld`, which a HOST link reaches
#    through `gcc-ld/ld.lld`, so the visible symptom was `clang: error: unable to execute command`
#    four layers away. Here every package is built with an `--out-link` under `$TC_GCROOTS`, which
#    makes it an indirect GC root (`/nix/var/nix/gcroots/auto`); every store path a toolchain's ELF
#    files name as interpreter or RUNPATH is rooted the same way; and a toolchain that names a path
#    which is ALREADY gone is removed and reinstalled rather than used.
# ---------------------------------------------------------------------------

TC_REPO_ROOT="${TC_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
TC_GCROOTS="${AZTEC_GCROOTS:-$HOME/.cache/aztec-gcroots}"
# HARDCODED, AND THAT MAKES THIS LIBRARY LINUX-ONLY. Every path below is derived from it —
# `tc_rust_toolchain_dir` spells `$RUSTUP_HOME/toolchains/<version>-$TC_HOST_TRIPLE` — so on any
# other host rustup installs a toolchain under its OWN triple and the directory this library looks
# for cannot ever exist. That is a deliberate scope (the paragraphs above are about ELF
# interpreters and RUNPATHs, which is a Linux subject), but the REFUSAL did not say so:
# `tc_ensure_rust` installed, found nothing at the expected path, and reported "toolchain 1.98.1 is
# not usable after installing it". Measured on darwin 2026-10-12, where the cache held
# `1.98.1-x86_64-unknown-linux-gnu` with no `bin/rustc` and the real toolchain was sitting beside
# it under `aarch64-apple-darwin`: the message reads as a broken rustup install, and it cost a
# round of chasing one. `tc_ensure_rust` now names the host first, so one predicate stops standing
# for two causes.
TC_HOST_TRIPLE="x86_64-unknown-linux-gnu"

_tc_err() { printf 'lib_toolchain: %s\n' "$*" >&2; }

# tc_pinned_rust — pins.json's `toolchain.rust.version`. The only place the version is declared.
tc_pinned_rust() {
  local v
  v="$(python3 - "$TC_REPO_ROOT/pins.json" <<'PY'
import json, sys
p = json.load(open(sys.argv[1], encoding="utf-8"))
print(p.get("toolchain", {}).get("rust", {}).get("version", ""))
PY
)" || { _tc_err "pins.json could not be read"; return 1; }
  case "$v" in
    [0-9]*.[0-9]*.[0-9]*) printf '%s\n' "$v" ;;
    *) _tc_err "pins.json declares no toolchain.rust.version (got '$v')"; return 1 ;;
  esac
}

# tc_toolchain_file_channel <dir> — the `channel` of the nearest rust-toolchain(.toml) at or above
# <dir>, which is what rustup itself would select there.
tc_toolchain_file_channel() {
  local d f ch
  d="$(cd "$1" 2>/dev/null && pwd)" || { _tc_err "no directory $1"; return 1; }
  while :; do
    for f in "$d/rust-toolchain.toml" "$d/rust-toolchain"; do
      if [ -f "$f" ]; then
        ch="$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$f" | head -1)"
        [ -n "$ch" ] || ch="$(grep -v '^\[' "$f" | head -1 | tr -d '[:space:]')"
        [ -n "$ch" ] || { _tc_err "$f names no channel"; return 1; }
        printf '%s\n' "$ch"
        return 0
      fi
    done
    [ "$d" = / ] && break
    d="$(dirname "$d")"
  done
  _tc_err "no rust-toolchain file at or above $1"
  return 1
}

# tc_nixpkg <attr> — realise nixpkgs#<attr> from THIS REPOSITORY'S flake.lock, rooted under
# $TC_GCROOTS, and print its store path. `nix build` names the link `<name>-<output>` for a
# non-default output (`zstd.dev` -> `nixpkgs-zstd.dev-dev`); the printed path is authoritative.
tc_nixpkg() {
  local attr="$1" p
  mkdir -p "$TC_GCROOTS" || { _tc_err "could not create $TC_GCROOTS"; return 1; }
  p="$(nix build --inputs-from "$TC_REPO_ROOT" --out-link "$TC_GCROOTS/nixpkgs-$attr" \
        --print-out-paths "nixpkgs#$attr" 2>/dev/null | head -1)"
  [ -n "$p" ] && [ -e "$p" ] || {
    _tc_err "nixpkgs#$attr did not resolve through $TC_REPO_ROOT/flake.lock"; return 1; }
  printf '%s\n' "$p"
}

# tc_path <attr>... — a PATH prefix carrying each package's bin/, every package rooted.
tc_path() {
  local attr p out=""
  for attr in "$@"; do
    p="$(tc_nixpkg "$attr")" || return 1
    out="${out:+$out:}$p/bin"
  done
  printf '%s\n' "$out"
}

# _tc_patchelf — the rooted patchelf, resolved once per shell. Call `_tc_patchelf >/dev/null` outside
# a command substitution first and every later call is free.
_TC_PATCHELF=""
_tc_patchelf() {
  if [ -z "$_TC_PATCHELF" ] || [ ! -x "$_TC_PATCHELF" ]; then
    _TC_PATCHELF="$(tc_nixpkg patchelf)/bin/patchelf" || return 1
  fi
  printf '%s\n' "$_TC_PATCHELF"
}

# tc_elf_files <dir>... — the ELF files under the given directories.
tc_elf_files() {
  local f
  find "$@" -type f 2>/dev/null | while IFS= read -r f; do
    [ "$(head -c4 "$f" 2>/dev/null | od -An -c | tr -d ' ')" = '177ELF' ] && printf '%s\n' "$f"
  done
}

# _tc_elf_suppliers <file>... — the ELF file each argument SUPPLIES, one per line, sorted and
# unique; or a REFUSAL that names the argument, with nothing on stdout.
#
# NOT EVERY SHARED OBJECT IS AN ELF FILE. Rust 1.89.0's lib/ holds
# `libLLVM-20-rust-1.89.0-stable.so`, the 42-byte linker script
# `INPUT(libLLVM.so.20.1-rust-1.89.0-stable)`, written in place of a symbolic link so that linking
# against LLVM still reaches the real library beside it, and patchelf fails on it (`missing ELF
# header`). The collector below used to discard every patchelf diagnostic and take its status from
# the LAST file it read. Measured on a real 1.89.0 lib/: with the script last, exit 1 and not a
# word on stderr -- a healthy toolchain refused, and last is where `find` put it on the host that
# met this -- and with the script first, exit 0 and the script skipped, so the store paths of the
# library it names were rooted only if that library happened to be in the list as well.
#
# So every caller classifies the same way, and no answer depends on an order:
#   * an ELF file supplies itself, once the SELECTED patchelf has read its RUNPATH -- the query
#     every caller makes -- and, when its program headers carry an interpreter segment (PT_INTERP),
#     its interpreter as well. The magic alone proves nothing: an ELF header over garbage is
#     refused, with patchelf's own diagnostic left on stderr; so is an executable whose
#     interpreter patchelf cannot print (a damaged `.interp` section header, say, which the kernel
#     never reads), because the interpreter is a store path the collector must root. Whether a
#     file HAS an interpreter is read from its program headers, never inferred from patchelf's
#     message: patchelf says `cannot find section '.interp'` for a shared object, which has none,
#     and for an executable whose section was merely renamed alike.
#   * a GENUINE linker script supplies the file it names. Genuine is exactly `INPUT(<name>)` and
#     at most one newline: one command naming one plain file, with no `/`, so the name cannot
#     leave the script's directory. `lstat` must find a REGULAR file under that name beside the
#     script -- not a directory, which `.` and `..` are, and not a symbolic link, not even one that
#     resolves inside the directory -- and it must be an ELF file patchelf can read, as above.
#   * anything else is refused: other text (glibc's own `GROUP ( ... )` scripts among it), a
#     script reached through a symbolic link, and a target that is missing or is not an ELF file.
#
# With --interp first, each line is `1 <file>` for an ELF file with an interpreter segment and
# `0 <file>` for one without, so the collector knows which interpreter reads may not fail.
_tc_elf_suppliers() {
  local pe
  pe="$(_tc_patchelf)" || return 1
  python3 -I - "$pe" "$@" <<'PYSUPPLIERS'
import os, re, stat, struct, subprocess, sys

patchelf, given = sys.argv[1], sys.argv[2:]
marked = bool(given) and given[0] == '--interp'
if marked:
    given = given[1:]
# The whole grammar of a genuine script: one INPUT command, one plain file name, at most a newline.
GENUINE = re.compile(rb'INPUT\(([A-Za-z0-9_.+-]+)\)\n?')
# A genuine script is one short line, so no more than this is read of a file that is not an ELF.
LONGEST = 4096


def refuse(supplier, why):
    sys.stderr.write('lib_toolchain: %s: %s\n' % (supplier, why))
    sys.exit(1)


PT_INTERP = 3


def interpreted(path):
    # True when the program headers carry a PT_INTERP segment, False when they do not, None when
    # they cannot be read. The headers, not the sections, are what the kernel loads by.
    try:
        with open(path, 'rb') as stream:
            ident = stream.read(64)
            if len(ident) < 52 or ident[4] not in (1, 2) or ident[5] not in (1, 2):
                return None
            wide, order = ident[4] == 2, '<' if ident[5] == 1 else '>'
            if wide:
                phoff, = struct.unpack_from(order + 'Q', ident, 0x20)
                shoff, = struct.unpack_from(order + 'Q', ident, 0x28)
                phentsize, phnum = struct.unpack_from(order + 'HH', ident, 0x36)
            else:
                phoff, = struct.unpack_from(order + 'I', ident, 0x1C)
                shoff, = struct.unpack_from(order + 'I', ident, 0x20)
                phentsize, phnum = struct.unpack_from(order + 'HH', ident, 0x2A)
            if phnum == 0xffff:
                # PN_XNUM: the real count is section header 0's sh_info.
                stream.seek(shoff + (0x2C if wide else 0x1C))
                field = stream.read(4)
                if len(field) < 4:
                    return None
                phnum, = struct.unpack(order + 'I', field)
            if phnum and phentsize < 4:
                return None
            for index in range(phnum):
                stream.seek(phoff + index * phentsize)
                field = stream.read(4)
                if len(field) < 4:
                    return None
                if struct.unpack(order + 'I', field)[0] == PT_INTERP:
                    return True
            return False
    except (OSError, struct.error):
        return None


def readable(path):
    # The queries every caller makes, and the collector's interpreter read wherever the program
    # headers say there is an interpreter to read. patchelf's own diagnostic, if it has one,
    # reaches stderr as is. Returns None when the file is unreadable, else whether it has one.
    if subprocess.run([patchelf, '--print-rpath', path],
                      stdout=subprocess.DEVNULL).returncode != 0:
        return None
    has = interpreted(path)
    if has is None:
        sys.stderr.write('lib_toolchain: %s: its ELF program headers cannot be read\n' % path)
        return None
    if has and subprocess.run([patchelf, '--print-interpreter', path],
                              stdout=subprocess.DEVNULL).returncode != 0:
        return None
    return has


rows = []
for path in given:
    try:
        with open(path, 'rb') as stream:
            head = stream.read(LONGEST + 1)
    except OSError as error:
        refuse(path, 'cannot be read (%s)' % error.strerror)
    if head.startswith(b'\x7fELF'):
        has = readable(path)
        if has is None:
            refuse(path, 'an ELF file the selected patchelf (%s) cannot read' % patchelf)
        rows.append((path, has))
        continue
    script = GENUINE.fullmatch(head)
    if script is None:
        refuse(path, 'neither an ELF file nor a linker script of exactly INPUT(<one file beside it>)')
    if os.path.islink(path):
        refuse(path, 'a linker script reached through a symbolic link')
    target = os.path.join(os.path.dirname(path), script[1].decode('ascii'))
    try:
        identity = os.lstat(target)
    except OSError as error:
        refuse(path, 'the linker script names %s, which cannot be found (%s)' % (target, error.strerror))
    if stat.S_ISLNK(identity.st_mode):
        refuse(path, 'the linker script names %s, a symbolic link rather than a file' % target)
    if not stat.S_ISREG(identity.st_mode):
        refuse(path, 'the linker script names %s, which is not a regular file' % target)
    with open(target, 'rb') as stream:
        if stream.read(4) != b'\x7fELF':
            refuse(path, 'the linker script names %s, which is not an ELF file' % target)
    has = readable(target)
    if has is None:
        refuse(path, 'the linker script names %s, an ELF file the selected patchelf (%s) cannot read'
               % (target, patchelf))
    rows.append((target, has))

for row, has in sorted(set(rows)):
    print(('%d %s' % (has, row)) if marked else row)
PYSUPPLIERS
}

# tc_elf_store_refs <file>... — every /nix/store path the files name as INTERPRETER or RUNPATH,
# reduced to the top-level store path, one per line, sorted. Each file is classified first
# (_tc_elf_suppliers): a genuine linker script stands for the ELF file it names, and a file that
# is neither is REFUSED wherever it sits in the list. The status is every file's, not the last
# one's, and a refusal prints nothing.
tc_elf_store_refs() {
  local pe elves has f rpath interp entry refs=""
  pe="$(_tc_patchelf)" || return 1
  elves="$(_tc_elf_suppliers --interp "$@")" || return 1
  while IFS=' ' read -r has f; do
    [ -n "$f" ] || continue
    rpath="$("$pe" --print-rpath "$f")" || { _tc_err "$f: $pe --print-rpath failed"; return 1; }
    # A SHARED OBJECT HAS NO INTERPRETER, and patchelf answers that by failing (`cannot find
    # section '.interp'`) -- as it does for an executable whose `.interp` section header is
    # damaged, which still runs because the kernel reads the PT_INTERP program header instead.
    # So the classifier read the program headers: where there is an interpreter its read must
    # succeed, with patchelf's diagnostic on stderr, and where there is none it is not asked for.
    interp=""
    if [ "$has" = 1 ]; then
      interp="$("$pe" --print-interpreter "$f")" && [ -n "$interp" ] \
        || { _tc_err "$f: $pe --print-interpreter failed, and its program headers name one"; return 1; }
    fi
    while IFS= read -r -d : entry; do
      [[ $entry =~ ^(/nix/store/[a-z0-9]{32}-[^/]+) ]] && refs="$refs${BASH_REMATCH[1]}"$'\n'
    done <<<"$interp:$rpath:"
  done <<EOF
$elves
EOF
  [ -z "$refs" ] || printf '%s' "$refs" | LC_ALL=C sort -u
}

# tc_elf_store_refs_present <file> — 0 when every /nix/store path the file names as interpreter or
# RUNPATH still exists. That is exactly what a garbage collection takes away, and it is asked of
# EVERY file, including ones (like `rust-objcopy` without `llvm-tools`) that cannot load anyway.
tc_elf_store_refs_present() {
  local f="$1" pe interp r
  pe="$(_tc_patchelf)" || return 1
  interp="$("$pe" --print-interpreter "$f" 2>/dev/null)" || interp=""
  case "$interp" in
    /nix/store/*) [ -e "$interp" ] || { _tc_err "$f: interpreter $interp is gone"; return 1; } ;;
  esac
  for r in $("$pe" --print-rpath "$f" 2>/dev/null | tr ':' ' '); do
    case "$r" in
      /nix/store/*) [ -d "$r" ] || { _tc_err "$f: RUNPATH entry $r is gone"; return 1; } ;;
    esac
  done
  return 0
}

# tc_elf_loadable <file> — 0 when the file's store references are present AND its own loader
# resolves every library it needs. A missing interpreter is the `required file not found` shape; a
# missing library is the `libz.so.1` shape. Asked of the file's OWN interpreter, not the host `ldd`.
tc_elf_loadable() {
  local f="$1" pe interp listing
  tc_elf_store_refs_present "$f" || return 1
  pe="$(_tc_patchelf)" || return 1
  interp="$("$pe" --print-interpreter "$f" 2>/dev/null)" || interp=""
  if [ -n "$interp" ]; then
    listing="$("$interp" --list "$f" 2>&1)" || {
      _tc_err "$f: $(printf '%s\n' "$listing" | tail -1)"; return 1; }
  else
    listing="$(ldd "$f" 2>&1)" || true
  fi
  # A `case`, not `printf | grep -q`: under pipefail that pipeline's status is printf's SIGPIPE
  # rather than grep's verdict once the listing outgrows the pipe buffer (lib.sh, "STRING
  # PREDICATES THAT ARE NOT PIPELINES"; verify_no_pipeline_predicates refuses the spelling).
  case "$listing" in
    *'not found'*)
      _tc_err "$f: $(printf '%s\n' "$listing" | grep 'not found' | head -1 | sed 's/^[[:space:]]*//')"
      return 1 ;;
  esac
  return 0
}

# tc_root_store_paths <prefix> <store-path>... — root each path as $TC_GCROOTS/<prefix>--<base>,
# and drop any older `<prefix>--*` link the current set no longer names.
tc_root_store_paths() {
  local prefix="$1" p keep="" l
  shift
  mkdir -p "$TC_GCROOTS" || return 1
  for p in "$@"; do
    [ -e "$p" ] || { _tc_err "cannot root $p: it is not in the store"; return 1; }
    nix-store --add-root "$TC_GCROOTS/$prefix--$(basename "$p")" --realise "$p" >/dev/null 2>&1 \
      || { _tc_err "nix-store --add-root failed for $p"; return 1; }
    keep="$keep $prefix--$(basename "$p")"
  done
  for l in "$TC_GCROOTS/$prefix--"*; do
    [ -L "$l" ] || continue
    case " $keep " in *" $(basename "$l") "*) : ;; *) rm -f "$l" ;; esac
  done
}

# tc_root_elf_refs <prefix> <file>... — root everything the files load from.
tc_root_elf_refs() {
  local prefix="$1" refs
  shift
  refs="$(tc_elf_store_refs "$@")" || return 1
  # shellcheck disable=SC2086
  tc_root_store_paths "$prefix" $refs
}

# tc_rust_toolchain_dir <ver> — where rustup keeps <ver> under $RUSTUP_HOME.
tc_rust_toolchain_dir() { printf '%s\n' "$RUSTUP_HOME/toolchains/$1-$TC_HOST_TRIPLE"; }

# _tc_rust_elves <toolchain-dir> — the ELF files the toolchain supplies, as _tc_elf_suppliers
# classifies them: the ELF files under bin/, libexec/ and the host target's lib/rustlib/<host>/bin
# (rust-lld and gcc-ld/*, which a host link reaches through `-fuse-ld=lld`), where a wrapper script
# such as rust-gdb is no supplier; and EVERY regular lib/*.so*, each of which must be an ELF file
# or a genuine linker script naming one. One supplier that is neither refuses the whole toolchain,
# and both callers stop on that refusal before reading any of the list.
_tc_rust_elves() {
  local dir="$1" f
  local -a found=()
  while IFS= read -r f; do
    found+=("$f")
  done < <(tc_elf_files "$dir/bin" "$dir/libexec" "$dir/lib/rustlib/$TC_HOST_TRIPLE/bin"
           find "$dir/lib" -maxdepth 1 -type f -name '*.so*' 2>/dev/null)
  _tc_elf_suppliers ${found[@]+"${found[@]}"}
}

# _tc_rust_healthy <ver> — every ELF in the toolchain loads, and rustc says <ver>.
_tc_rust_healthy() {
  local ver="$1" dir f got elves
  dir="$(tc_rust_toolchain_dir "$ver")"
  [ -x "$dir/bin/rustc" ] || { _tc_err "$dir has no bin/rustc"; return 1; }
  elves="$(_tc_rust_elves "$dir")" || return 1
  [ "$(printf '%s\n' "$elves" | grep -c .)" -ge 3 ] || { _tc_err "$dir: too few ELF files ($elves)"; return 1; }
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    tc_elf_store_refs_present "$f" || return 1
  done <<EOF
$elves
EOF
  # And the ones a build actually executes must LOAD: the compiler, cargo, and the linker a host
  # link reaches through `-fuse-ld=lld` (`gcc-ld/ld.lld` is a wrapper that execs `rust-lld`).
  for f in "$dir/bin/rustc" "$dir/bin/cargo" "$dir/lib/rustlib/$TC_HOST_TRIPLE/bin/rust-lld" \
           "$dir/lib/rustlib/$TC_HOST_TRIPLE/bin/gcc-ld/ld.lld"; do
    [ -e "$f" ] || continue
    tc_elf_loadable "$f" || return 1
  done
  got="$("$dir/bin/rustc" --version 2>/dev/null)" || { _tc_err "$dir/bin/rustc does not run"; return 1; }
  case "$got" in
    "rustc $ver "*) return 0 ;;
    *) _tc_err "$dir/bin/rustc says [$got], not $ver"; return 1 ;;
  esac
}

# tc_cargo_path <prefix> — <prefix> with Reprobuild's cargo shim in front of it where that applies,
# otherwise <prefix> unchanged. It never fails: without the shim, cargo runs exactly as before.
#
# The shim (`repro-cargo-shim`, installed as libexec/repro-cargo-shim/cargo beside the `repro` that
# ships it) runs the next `cargo` on PATH after its own directory, with the caller's argv, stdin and
# environment, and returns its exit status unchanged. On the way it records which units of the
# target directory the build kept live, so `repro cargo gc` can free the rest later; a target
# directory with no recorded live set is never collected. See reprobuild's docs/cargo-gc.md.
#
# IT IS HERE, NOT IN THE DEV SHELL. Neither dev shell carries cargo: every cargo in this repository
# runs under the prefix tc_rust_ensure prints, and the callers PREPEND that prefix to PATH. A shim
# the dev shell put on PATH would sit behind rustup's proxies and never be reached.
#
# The shim goes DIRECTLY in front of <prefix>, so the next `cargo` after it is rustup's proxy and
# the chain ends there. (A cargo wrapper that takes the first `cargo` on PATH other than itself must
# never sit between them: it would pick the shim, and the shim would pick it again.)
#
# Only where the shim exists (an older `repro` leaves the prefix as it is), and only on Linux until
# the shim is verified byte-identical on macOS. REPRO_CARGO_SHIM_DIR names the directory explicitly
# and opts in on any host; one without an executable `cargo` turns the shim off. REPRO_CARGO_RECORD=0
# switches recording off at run time, inside the shim.
#
# NEVER FROM A CI RUNNER'S PATH. Under GitHub Actions (GITHUB_ACTIONS=true) the `repro` on PATH is
# whatever the runner image carries, not a build any pin names, and its shim would run every cargo
# in the job. This repository's flake pins no Reprobuild, so CI has no pinned shim to name: there
# the PATH lookup is skipped and the shim is off unless REPRO_CARGO_SHIM_DIR names a pinned store
# path explicitly. test_cargo_shim_on_toolchain_path asserts it, with a mutation that removes it.
tc_cargo_path() {
  local prefix="$1" dir="${REPRO_CARGO_SHIM_DIR:-}" repro
  if [ -z "$dir" ] && [ "${GITHUB_ACTIONS:-}" != true ] && [ "$(uname -s 2>/dev/null)" = Linux ]; then
    if repro="$(command -v repro 2>/dev/null)" && repro="$(readlink -f "$repro" 2>/dev/null)"; then
      dir="$(dirname "$(dirname "$repro")")/libexec/repro-cargo-shim"
    fi
  fi
  if [ -n "$dir" ] && [ -x "$dir/cargo" ]; then
    printf '%s\n' "$dir${prefix:+:$prefix}"
  else
    printf '%s\n' "$prefix"
  fi
  return 0
}

# tc_rust_ensure <ver> [<crate-dir>] — install exactly <ver> into $RUSTUP_HOME with the ROOTED
# rustup, with the wasm32 target; repair a toolchain whose store references are gone by removing
# and reinstalling it; root what it loads from; and REFUSE unless `rustc --version` says <ver>.
# With <crate-dir>, the crate's rust-toolchain file must name <ver> as well, and its components
# are installed too (rustup installs the file's toolchain when asked with no argument).
#
# Prints the PATH prefix to run cargo under: rustup's proxies and capnp, with Reprobuild's cargo
# shim in front of them where it applies (tc_cargo_path).
tc_rust_ensure() {
  local ver="$1" crate="${2:-}" tcpath dir ch
  [ -n "${RUSTUP_HOME:-}" ] || { _tc_err "RUSTUP_HOME is not set"; return 1; }
  [ -n "${CARGO_HOME:-}" ] || { _tc_err "CARGO_HOME is not set"; return 1; }
  if [ -n "$crate" ]; then
    ch="$(tc_toolchain_file_channel "$crate")" || return 1
    [ "$ch" = "$ver" ] || { _tc_err "$crate's rust-toolchain names $ch, the caller asked for $ver"; return 1; }
  fi
  tcpath="$(tc_path rustup capnproto)" || return 1
  _tc_patchelf >/dev/null || return 1
  dir="$(tc_rust_toolchain_dir "$ver")"
  if [ -d "$dir" ] && ! _tc_rust_healthy "$ver"; then
    _tc_err "toolchain $ver at $dir references store paths that are gone; removing and reinstalling it"
    rm -rf "$dir" "$RUSTUP_HOME/update-hashes/$ver-$TC_HOST_TRIPLE" \
      || { _tc_err "could not remove $dir"; return 1; }
  fi
  (
    export PATH="$tcpath:$PATH"
    rustup -q toolchain install "$ver" --profile minimal >/dev/null 2>&1 || exit 1
    if [ -n "$crate" ]; then
      cd "$crate" && env -u RUSTUP_TOOLCHAIN rustup -q toolchain install >/dev/null 2>&1 || exit 1
    fi
    rustup -q target add --toolchain "$ver" wasm32-unknown-unknown >/dev/null 2>&1 || exit 1
  ) || { _tc_err "rustup could not install toolchain $ver"; return 1; }
  if ! _tc_rust_healthy "$ver"; then
    # NAME THE HOST BEFORE NAMING THE TOOLCHAIN. Every path here is built from
    # `$TC_HOST_TRIPLE`, which is hardcoded to Linux (see its declaration), so on another host
    # this branch is reached for a reason that has nothing to do with the install.
    local host
    host="$(uname -s 2>/dev/null || echo unknown)"
    if [ "$host" != "Linux" ]; then
      _tc_err "this library resolves rust toolchains under \$RUSTUP_HOME/toolchains/$ver-$TC_HOST_TRIPLE,"
      _tc_err "which is a LINUX path, and this host is $host. rustup installs under its own triple, so"
      _tc_err "that directory cannot exist here and the install is not what failed. The toolchain-pinned"
      _tc_err "builds are Linux-only by design; run them on a Linux host or in CI."
      return 1
    fi
    _tc_err "toolchain $ver is not usable after installing it"
    return 1
  fi
  # shellcheck disable=SC2046
  local rootelves
  rootelves="$(_tc_rust_elves "$dir")" || {
    _tc_err "toolchain $ver has an invalid ELF/linker-script supplier"; return 1; }
  tc_root_elf_refs "rust-$ver-$(printf '%s' "$RUSTUP_HOME" | sha256sum | cut -c1-8)" $rootelves \
    || { _tc_err "could not root the store paths toolchain $ver loads from"; return 1; }
  # And through the proxy, which is the path cargo itself takes.
  local got
  got="$(PATH="$tcpath:$PATH" RUSTUP_TOOLCHAIN="$ver" rustc --version 2>/dev/null)"
  case "$got" in
    "rustc $ver "*) : ;;
    *) _tc_err "RUSTUP_TOOLCHAIN=$ver rustc --version says [$got]"; return 1 ;;
  esac
  tc_cargo_path "$tcpath"
}
