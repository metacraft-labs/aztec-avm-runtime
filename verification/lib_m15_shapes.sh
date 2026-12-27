#!/usr/bin/env bash
# Shared machinery for the M15 checks — the integration shape across the wasm boundary, and the
# cost of the reference world state's own checkpoints.
#
# WHAT M15 MEASURES, AND WHAT IT DOES NOT.
#
# M15 is a DESIGN DECISION MADE ON MEASUREMENT. It decides how much of the transaction and block
# loop lives inside wasm, and it constrains M23 (the facade) and M25 (step-level tracing). So both
# candidate shapes are built and run, and the REJECTED one's numbers are kept, because a decision
# whose losing side was never measured cannot be revisited without redoing the work.
#
# ONE WORK DIRECTORY, AND IT IS NOT ANOTHER MILESTONE'S.
#
#   $M15_WORK   default ~/.cache/aztec-m15-shapes. Everything M15 measures is built here: the
#               ten-patch reactor tree both shapes run in (see below), and the
#               two world-state trees the checkpoint characterisation needs — the pinned anchor,
#               four trees, and the anchor plus M14's archive patch, five. Those last two are
#               prepared by M14's own functions with $M14_WORK POINTED AT $M15_WORK, so they are
#               M15's copies built by M14's recipe rather than M14's evidence read from where M14
#               left it. A check must not depend on state it did not produce, and M15's own
#               carried fix is about exactly that.
#
# THE CHECKPOINT MEASUREMENT IS A COMPLEXITY CLAIM, NOT A NUMBER.
#
# `MemoryMerkleDB`'s own header says checkpoints "deep-copy the whole tree state onto a stack and
# restore on revert", and §6.4's design constraint asked for O(changes). Nobody upstream has ever
# timed it: at the pinned anchor there is no benchmark anywhere in the fork that names
# `world_state_reference`, `MemoryMerkleDB` or `memory_merkle_db`, and the only file that exercises
# checkpoints at all — `world_state/memory_merkle_db.test.cpp` — asserts equivalence and times
# nothing. So the number does not exist and this milestone produces it.
#
# It is produced as a RATIO between populations an order of magnitude apart, because the absolute
# microseconds are a property of this host and the growth is a property of the implementation. A
# check that pinned microseconds would fail on a slower machine while a check that pins the growth
# fails only if the implementation changes. The two hypotheses are separated by the ratio and both
# are stated: O(state) predicts the cost grows with the population, O(changes) predicts it does
# not.
#
# Nothing here has a skip path. A tree that cannot be prepared, a build that fails, a benchmark
# that produces no keys or a host that exits non-zero is `die` or a failed assertion, never a
# printed SKIP.
#
# Not to be executed directly: sourced by verification/test_*.sh and verify_*.sh, AFTER lib.sh.

# THE TREE IS M13's TEN-PATCH STACK, AND M15 ADDS NO ELEVENTH.
#
# That is the milestone's own finding rather than a shortcut, and it is worth stating plainly
# because the shape of every previous milestone was "prepare an overlay, build it, measure it".
# M15 needs both candidate shapes, and the module M12 built and M13 completed ALREADY CONTAINS
# BOTH:
#
#   resident  `avm_simulate(inputs, contractDbHandle, merkleDbHandle)` — the DBs are in the module.
#   chatty    `avm_simulate_with_hinted_dbs(inputs)` — the module holds NO world state and every
#             answer comes from outside; and the twenty-two exported interface methods, which are
#             the same two interfaces driven one operation at a time from the host.
#
# M12 built both entry points and recorded, in REACTOR-ABI.md, that "the choice between them is
# M15's". So M15's work is measurement and a decision, not construction — which is the answer the
# governing principle asks for whenever it can be had.
#
# A FULLY FUSED CHATTY ARM — the two interfaces implemented over an imported callback, so the AVM
# calls out mid-execution rather than being pre-supplied — IS PREPARED AND IS NOT MEASURED HERE.
# `verification/m15/avm_chatty_dbs.{hpp,cpp}` and `avm_reactor_chatty_exports.inc` carry it,
# written against `WsdbIpcMerkleDB`'s shape (upstream's own chatty implementation of the same
# interface, in `barretenberg/vm2_wsdb/`). It is not needed for the decision, because what the
# decision turns on — how many crossings a transaction makes, and what a crossing costs — is
# measured without it and is measured from upstream's own record. Recorded in BOUNDARY-SHAPE.md as
# prepared-not-measured rather than left as an unstated gap.
#
# M15 still gets its OWN work directory, and that part is not optional: a milestone that reads
# another milestone's build directory is depending on state it did not produce, which is the
# defect M15's own carried fix is about.
M15_WORK="${M15_WORK:-$HOME/.cache/aztec-m15-shapes}"
M13_WORK="$M15_WORK"
export M15_WORK M13_WORK

# shellcheck source=lib_m13_contract_db.sh
. "$VERIFY_DIR/lib_m13_contract_db.sh"

M15_TREE_NAME=m13
M15_WASM_BUILD=build-wasm-avm
M15_NATIVE_BUILD=build-native-avm

M15_HOST="$VERIFY_DIR/wasm_host/avm_shape_host.mjs"
M15_CROSSINGS_LIB="$VERIFY_DIR/wasm_host/_hint_crossings.mjs"
M15_BENCH_SRC="$REPO_ROOT/verification/m15/world_state_checkpoint_bench.cpp"

# The prepared, unmeasured chatty overlay. Its presence is asserted by the checks so it cannot be
# quietly deleted, and its ABSENCE from the build is asserted too, so "prepared" cannot drift into
# "silently shipped".
M15_CHATTY_HPP="$REPO_ROOT/verification/m15/avm_chatty_dbs.hpp"
M15_CHATTY_CPP="$REPO_ROOT/verification/m15/avm_chatty_dbs.cpp"
M15_CHATTY_INC="$REPO_ROOT/verification/m15/avm_reactor_chatty_exports.inc"

# The write-up whose numbers the checks re-derive rather than trust.
M15_WRITEUP="$REPO_ROOT/BOUNDARY-SHAPE.md"

# The corpus. M12's seven hand-assembled programs; the count is asserted so a corpus that shrank is
# visible rather than silently averaged over.
M15_PROGRAMS="add revert loop sha256 poseidon2 storage burn"
M15_EXPECTED_PROGRAMS=7

# The representative transaction the wall-time budget is stated against. `storage` is the one of
# the seven that touches the world state hardest — the largest hinted blob at 191,807 bytes, three
# sibling paths where the others take two, and two public-data preimages where the others take one
# — so a budget stated on it is stated on the corpus's worst case for the boundary rather than on
# its easiest.
M15_REPRESENTATIVE=storage

# THE BOUNDARY-CROSSING BUDGET, per transaction, for the DB surface. Twenty-two is what the corpus
# actually costs (18 for five of the seven, 21 for `storage`, 22 for `revert` and `burn`), so the
# budget is the measured maximum plus the room one more nested call would need. It is a CEILING a
# regression crosses, not a target: a shape change that made the AVM consult the host per memory
# access rather than per tree operation would go through it by three orders of magnitude.
M15_CROSSING_BUDGET="${M15_CROSSING_BUDGET:-32}"

export M15_TREE_NAME M15_WASM_BUILD M15_NATIVE_BUILD M15_HOST M15_BENCH_SRC M15_CROSSINGS_LIB

# ---------------------------------------------------------------------------
# m15_tree -> the prepared worktree, or die. M13's ten patches, in M15's work directory.
# ---------------------------------------------------------------------------
# A command substitution runs in a SUBSHELL, so `TREE=$(m15_tree)` leaves `M15_TREE` unset in the
# caller and the caller's own `m6_tree_or_die M15_TREE` then fails on a tree that was prepared
# perfectly well. Every caller therefore writes `M15_TREE="$(m15_tree)"`, which is the shape M13's
# own checks use — and this comment is here because M15 lost a run to the other one.
m15_tree() {
  local t
  t="$(m13_tree)"
  M15_TREE="$t"
  m6_tree_or_die M15_TREE
  export M15_TREE
  printf '%s\n' "$M15_TREE"
}

# THE CONFIGURES ARE INCREMENTAL, and that is a decision rather than an optimisation.
#
# `m6_configure` and `m6_native_configure` both `rm -rf` the build directory first, which is right
# for a milestone whose subject IS the build. M15's subject is a measurement, and six checks each
# deleting and re-creating the same two builds would cost an hour to produce six byte-identical
# modules. The alternative the campaign has used before — one check builds and the rest read what
# it left — is a check depending on state it did not produce, which is the defect M15's own carried
# fix is about.
#
# So every M15 check configures and builds for itself, INCREMENTALLY: cmake re-runs, ninja finds
# nothing to do, and the check has produced the artefact it then measures. Each check passes the
# same options, so a second configure cannot silently change what the first built; and the tree
# they run in is checked for freshness by `m6_prepare_tree` on every call, so a stale SOURCE is
# caught even though the build is reused.
m15_build_wasm() { # <tree>
  local tree="$1"
  m6_configure_incremental "$tree" wasm-avm "$M15_WASM_BUILD" -DAVM_DIFFERENTIAL=ON -DAVM_REACTOR=ON
  M15_WASM_CONFIGURE_RC=$?
  [ "$M15_WASM_CONFIGURE_RC" -eq 0 ] || return "$M15_WASM_CONFIGURE_RC"
  m6_build "$tree" "$M15_WASM_BUILD" avm.wasm.gz
  M15_WASM_BUILD_RC=$?
  return "$M15_WASM_BUILD_RC"
}

m15_build_native() { # <tree>
  local tree="$1"
  m15_native_configure_incremental "$tree" "$M15_NATIVE_BUILD" -DAVM_DIFFERENTIAL=ON -DAVM_REACTOR=ON \
    -DFETCHCONTENT_TRY_FIND_PACKAGE_MODE=NEVER
  M15_NATIVE_CONFIGURE_RC=$?
  [ "$M15_NATIVE_CONFIGURE_RC" -eq 0 ] || return "$M15_NATIVE_CONFIGURE_RC"
  m6_build "$tree" "$M15_NATIVE_BUILD" avm_differential
  M15_NATIVE_BUILD_RC=$?
  return "$M15_NATIVE_BUILD_RC"
}

# The inputs file both arms are driven from: `avm_differential reactorinputs`, upstream's own
# msgpack packers, emitted by THIS milestone's own native build into THIS milestone's work
# directory.
m15_reactor_inputs() { printf '%s\n' "$M15_WORK/reactor-inputs.txt"; }

m15_make_inputs() { # <tree>
  local tree="$1" out; out="$(m15_reactor_inputs)"
  m6_in_devshell '
    export LD_LIBRARY_PATH="/usr/lib:${LD_LIBRARY_PATH:-}"
    "$1" reactorinputs
  ' "$tree/barretenberg/cpp/$M15_NATIVE_BUILD/bin/avm_differential" >"$out" 2>"$out.err"
}

# The native counterpart of `m6_configure_incremental`. `m6_native_configure` deletes; this one
# does not, for the reason above. Everything else about it — the `yarn install` for
# `nodejs_module`, the explicit clang paths, the compile database — is copied from it deliberately
# rather than referenced, because the two must not drift into configuring differently.
m15_native_configure_incremental() { # <tree> <bdir> [args...]
  local tree="$1" bdir="$2"; shift 2
  local log="$tree/m6-$bdir.log"
  m6_in_devshell '
    tree="$1"; bdir="$2"; shift 2
    cd "$tree/barretenberg/cpp" || exit 90
    export LD_LIBRARY_PATH="/usr/lib:${LD_LIBRARY_PATH:-}"
    if [ ! -d src/barretenberg/nodejs_module/node_modules ]; then
      # YARN_ENABLE_IMMUTABLE_INSTALLS: see m6_native_configure in
      # lib_avm_wasm.sh for why this is set and what happens without it.
      ( cd src/barretenberg/nodejs_module \
          && YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn install ) \
        || { echo "### yarn bootstrap FAILED in nodejs_module — cmake was never reached"; exit 92; }
    fi
    cmake --preset default -B "$bdir" -DAVM_TRANSPILER_LIB= \
      -DCMAKE_C_COMPILER="$(command -v clang)" -DCMAKE_CXX_COMPILER="$(command -v clang++)" \
      -DCMAKE_EXPORT_COMPILE_COMMANDS=ON "$@"
    rc=$?
    echo "### configure_rc=$rc"
    exit $rc
  ' "$tree" "$bdir" "$@" >"$log" 2>&1
}

m15_wasm_module() { printf '%s\n' "$1/barretenberg/cpp/$M15_WASM_BUILD/bin/avm.wasm"; }

# ---------------------------------------------------------------------------
# m15_host <wasm> <inputs> <mode> <out> [args...]
#
# stdout and stderr are kept SEPARATE, because the host prints `key value` lines on stdout and
# anything on stderr is a diagnostic that must not become a parsed key. Returns the host's status.
# ---------------------------------------------------------------------------
m15_host() { # <wasm> <inputs> <mode> <out> [args...]
  local wasm="$1" inputs="$2" mode="$3" out="$4"; shift 4
  m6_in_devshell '
    export LD_LIBRARY_PATH="/usr/lib:${LD_LIBRARY_PATH:-}"
    host="$1"; shift
    node "$host" "$@"
  ' "$M15_HOST" "$wasm" "$inputs" "$mode" "$@" >"$out" 2>"$out.err"
}

# m15_key <file> <key> -> the value, or the empty string. Anchored on BOTH sides: a key is matched
# as a WHOLE key, so `cost.resident.us.0` cannot be answered by `cost.resident.us.01` and
# `snapshot.match.noteHashTree` cannot be answered by a longer key ending in it. M14's own reader
# had this shape and it is copied rather than re-invented.
m15_key() { # <file> <key>
  awk -v k="$2" 'index($0, k " ") == 1 { print substr($0, length(k) + 2); found = 1; exit }
                 END { if (!found) exit 0 }' "$1" 2>/dev/null
}

# m15_stderr_unexpected <file> -> the number of stderr lines that are neither node's own WASI
# warning nor the AVM's own logging.
#
# stdout and stderr are kept apart everywhere in this campaign, and M15 asserts on stderr's CONTENT
# rather than on its emptiness, because a correct run writes to it for two reasons that have
# nothing to do with a failure:
#
#   * node 24 prints "ExperimentalWarning: WASI is an experimental feature" and a
#     `--trace-warnings` hint on every run that uses `node:wasi`;
#   * the AVM itself logs. That is DRIFT D11 — the wasm AVM logs at VERBOSE and the native one at
#     INFO, unconditionally — so `Simulating...`, `[NON_REVERTIBLE] Inserting ...` and their
#     siblings are the module working, not the module complaining.
#
# Asserting emptiness would fail on a correct run; `--no-warnings` or a redirect would suppress a
# real diagnostic along with those. So what is asserted is that stderr carries NOTHING FROM THE
# FAILURE VOCABULARY — the words a C++ exception, a trap, an abort or a node stack trace put there
# — and the named shapes are what it looks for.
#
# IT IS A BLACKLIST AND IT IS CALLED ONE. An earlier version of this comment said the tolerated
# lines were "named, so node or the AVM changing what it prints becomes a finding", which describes
# a WHITELIST and is not what the code does: anything outside the vocabulary passes silently. A
# whitelist is not available here — the AVM's log lines carry addresses, gas figures and cache
# sizes and change with the corpus — so the honest statement is that this catches the named failure
# shapes and nothing else, and the call sites carry the rest: every one of them pairs this with an
# `exit 0` and a `<mode>.done == 1` assertion, which catch every FATAL miss whatever was printed.
#
# THE VOCABULARY WAS WIDENED AFTER REVIEW MEASURED WHAT IT LET THROUGH. `[Ee]rror` behind a
# `(^|[^A-Za-z])` guard does not match `TypeError:`, `ReferenceError:`, `RangeError:` or
# `SyntaxError:` — the four commonest ways a node host fails — nor V8's all-caps
# `FATAL ERROR: Reached heap limit`. The `*Error` family is matched as a FAMILY now, the all-caps
# shapes are named separately, and so are wasmtime's bare `wasm trap:`, glibc's allocator
# diagnostics (`double free or corruption`, `free(): invalid pointer`, `stack smashing detected`)
# and the way a killed process reports itself.
m15_stderr_unexpected() { # <file>
  # A MISSING FILE IS NOT A CLEAN ONE. This used to print 0, which made the assertion vacuous at
  # any call site that passed the wrong `$OUT` — the "comparisons must not succeed because both
  # sides are empty" rule, one level down. It prints something no caller can compare equal to 0,
  # so a wrong path becomes a named failure rather than a silent pass.
  [ -f "$1" ] || { printf 'no-stderr-file:%s\n' "$1"; return; }
  # `grep -c` prints its count even when that count is zero and exits 1 for it, so the trailing
  # `|| true` swallows the STATUS and not the output — a `|| printf 0` there would print a second
  # zero and every caller would be comparing "0" against "0\n0".
  #
  # ONE exclusion, and it is ANCHORED TO THE EXACT LINE rather than to its class. The AVM logs a
  # revert's own message, and the corpus's `revert` program reverts with an EMPTY one, which the
  # log renders as `Assertion failed: ` and then the `(mem: …)` suffix. A REVERT IS A TRANSACTION
  # OUTCOME, NOT A FAILURE — conflating the two is the confusion M17's trap-versus-revert
  # requirement exists to prevent — but `grep -v 'halted via REVERT with message:'` is an
  # unanchored substring that exempts a revert carrying ANY message, and the revert channel is
  # precisely how an internal C++ exception's `what()` reaches the caller. So the exemption is the
  # empty-message line and only that: a revert whose message SAYS something is read like any other
  # line, and if what it says is a failure word this counts it.
  #
  # A SECOND exclusion, anchored the same way and for the same reason: `nix develop` writes its
  # own eval-cache chatter to the same stream, and `error (ignored): SQLite database '…' is busy`
  # turns up on a busy host. It is nix's line, not the module's, and it says "ignored" itself. It
  # is exempted by its exact shape rather than by dropping lowercase `error` from the vocabulary,
  # which is what dropping it would have cost.
  grep -vE 'halted via REVERT with message: Assertion failed: *(\(mem: [^)]*\))? *$' "$1" \
    | grep -vE "^error \(ignored\): SQLite database '[^']*' is busy\$" \
    | grep -cE '(^|[^A-Za-z])([Ee]rror|Traceback|Assertion|abort|Aborted|terminate called|panicked|Segmentation|Killed|core dumped|double free|invalid pointer|stack smashing detected|bad_alloc|SIGSEGV|SIGABRT|SIGBUS|SIGILL|wasm trap)([^A-Za-z]|$)|[A-Za-z]+Error([^A-Za-z]|$)|(FATAL ERROR|UNRECOVERABLE ERROR|INTERNAL ERROR)' \
    || true
}

# m15_stderr_lines <file> — how much the run wrote to stderr at all, for the record. Reported, not
# asserted: it is a function of the AVM's log level (D11) and of how many transactions ran.
m15_stderr_lines() { grep -c . "$1" 2>/dev/null || true; }

# The number of `key value` lines a host run produced. Non-emptiness is a precondition everywhere
# in this milestone: a comparison between two empty outputs succeeds, and this campaign has already
# had two of those.
m15_lines() { grep -c . "$1" 2>/dev/null || true; }

# ---------------------------------------------------------------------------
# THE CHECKPOINT BENCHMARK: TWO TREES, ONE PROCESS.
#
# The benchmark measures what the fifth tree adds to a checkpoint, a difference of a few
# microseconds between two builds of the same class. Run as two processes it was smaller than the
# process-to-process noise of a shared runner (a whole process 15-30 us faster or slower than its
# partner: core, frequency, heap placement), and neither batching nor ABBA process order can remove
# a shift that every batch of one process shares. So both trees are linked into ONE executable:
#
#   m15_build_bench_arm <tree> <arm>     compiles the benchmark source as that tree's ARM, links it with
#                                        that tree's static libraries into one relocatable object and
#                                        makes every symbol but the arm's C entry points local, so the
#                                        two trees' `bb::world_state::MemoryMerkleDB` cannot collide
#   m15_link_bench <base-tree> <ext-tree> compiles the DRIVER (no barretenberg header at all) and
#                                        links it with both arms into $M15_WORK/<bench-name>
#
# The compile flags are CMake's own for THAT TREE's `world_state_reference/memory_merkle_db.cpp`,
# read out of the build's compile database, so the arm is built the way the library it links was
# built. This is M14's `m14_build_probe` generalised; the extraction is the same because a second
# copy of a flag list is a second description of a build.
#
# WHY `ld -r --force-group-allocation` AND `objcopy --keep-global-symbol`. Making the arm's symbols
# local is what lets two definitions of one class live in one program. Inline and template members
# are COMDAT groups, and the linker merges groups of the same signature name EVEN WHEN the symbols
# are local, so without dissolving them first the five-tree arm could run the four-tree arm's inline
# `State` copy constructor, and the benchmark would measure one tree against itself. The check
# `m15_arm_leaked_globals` below counts the global symbols an arm exports beyond its own entry points.
# ---------------------------------------------------------------------------
M15_BENCH_BIN_NAME=world_state_checkpoint_bench
M15_BENCH_ARM_SYMBOLS="archive_present checkpoint_id_at_rest constants db_new db_free run_cycle run_nested final_sizes"

# The compile flags of the tree's reference library, one per line of shell-quoted words. A python
# program in a heredoc, kept in one variable so both build functions read the same extraction.
M15_FLAGS_PY='
import json, shlex, sys
db = json.load(open(sys.argv[1]))
want = [e for e in db if e["file"].endswith("world_state_reference/memory_merkle_db.cpp")]
if len(want) != 1:
    sys.stderr.write("expected exactly one compile-database entry for the reference, got %d\n" % len(want))
    sys.exit(3)
argv = shlex.split(want[0]["command"])
keep, skip = [], False
for a in argv[1:]:
    if skip:
        skip = False
        continue
    if a in ("-o", "-c", "-MT", "-MF"):
        skip = a in ("-o", "-MT", "-MF")
        continue
    if a == "-MD" or a.endswith("memory_merkle_db.cpp"):
        continue
    keep.append(a)
print(" ".join(shlex.quote(a) for a in keep))
'

m15_arm_object() { printf '%s\n' "$1/barretenberg/cpp/${3:-$M14_NATIVE_BUILD}/m15-arm-$2.o"; }

m15_build_bench_arm() { # <tree> <arm> [build-dir-name]
  local tree="$1" arm="$2" bdir="${3:-$M14_NATIVE_BUILD}"
  local log="$tree/m15-bench.log"
  m6_in_devshell '
    tree="$1"; src="$2"; bdir="$3"; arm="$4"; pysrc="$5"; syms="$6"
    # 94, NOT 90. Three separate things spelled 90 and the assertion could not tell them apart:
    # this cd, the cd to FORK_ROOT inside m6_in_devshell, and the binary-not-executable return
    # in m15_run_bench. Run 34160613484 reported 90 here and it was read as the third, which
    # does not even run in this path.
    cd "$tree/barretenberg/cpp" || { echo "### cannot cd to $tree/barretenberg/cpp"; exit 94; }
    flags="$(python3 -c "$pysrc" "$bdir/compile_commands.json")" || exit 91
    libs=""
    for a in "$bdir"/lib/*.a; do libs="$libs $a"; done
    [ -n "$libs" ] || { echo "### no static libraries in $bdir/lib"; exit 92; }
    # Same missing -L as the M14 probe: the barretenberg ExternalProject leaves
    # liblmdb.a inside the LMDB checkout under the build directory, and it is in
    # neither $bdir/lib nor the dev shell. See lib_m14_world_state.sh.
    lmdbdir="$bdir/_deps/lmdb/src/lmdb_repo/libraries/liblmdb"
    [ -f "$lmdbdir/liblmdb.a" ] || { echo "### no liblmdb.a under $lmdbdir"; exit 93; }
    obj="$bdir/m15-arm-$arm"
    rm -f "$obj.o" "$obj.full.o" "$obj.local.o"
    # shellcheck disable=SC2086
    clang++ $flags -DM15_ARM="$arm" -c "$src" -o "$obj.o" 2>&1 || { echo "### bench_cc_rc=$?"; exit 95; }
    # -r: a relocatable link. The group keeps the library archives resolvable in any order.
    ld -r --force-group-allocation -o "$obj.full.o" "$obj.o" \
      --start-group $libs --end-group -L"$lmdbdir" -llmdb 2>&1 || { echo "### arm_link_rc=$?"; exit 96; }
    keep=""
    for s in $syms; do keep="$keep --keep-global-symbol=m15_${arm}_$s"; done
    # shellcheck disable=SC2086
    objcopy $keep "$obj.full.o" "$obj.local.o" 2>&1 || { echo "### arm_localise_rc=$?"; exit 97; }
    mv -f "$obj.local.o" "$obj.o"
    rm -f "$obj.full.o"
    echo "### bench_cc_rc=0"
  ' "$tree" "$M15_BENCH_SRC" "$bdir" "$arm" "$M15_FLAGS_PY" "$M15_BENCH_ARM_SYMBOLS" >"$log" 2>&1
}

# m15_link_bench <base-tree> <ext-tree> — the driver, linked with both arms. Flags from the EXTENDED
# tree: the driver includes no tree header, so only the language and warning flags matter and both
# trees carry the same ones.
m15_link_bench() { # <base-tree> <ext-tree> [build-dir-name]
  local base="$1" ext="$2" bdir="${3:-$M14_NATIVE_BUILD}"
  local log="$ext/m15-bench-link.log"
  m6_in_devshell '
    ext="$1"; src="$2"; bdir="$3"; out="$4"; pysrc="$5"; baseobj="$6"; extobj="$7"
    cd "$ext/barretenberg/cpp" || { echo "### cannot cd to $ext/barretenberg/cpp"; exit 94; }
    flags="$(python3 -c "$pysrc" "$bdir/compile_commands.json")" || exit 91
    drv="$(dirname "$out")/m15-driver.o"
    # shellcheck disable=SC2086
    clang++ $flags -DM15_DRIVER -c "$src" -o "$drv" 2>&1 || { echo "### driver_cc_rc=$?"; exit 95; }
    clang++ "$drv" "$baseobj" "$extobj" -o "$out" -lpthread 2>&1 || { echo "### link_rc=$?"; exit 98; }
    echo "### bench_cc_rc=0"
  ' "$ext" "$M15_BENCH_SRC" "$bdir" "$(m15_bench_bin)" "$M15_FLAGS_PY" \
    "$(m15_arm_object "$base" base "$bdir")" "$(m15_arm_object "$ext" ext "$bdir")" >"$log" 2>&1
}

m15_bench_bin() { printf '%s\n' "$M15_WORK/$M15_BENCH_BIN_NAME"; }

# m15_assert_arms_disjoint <base-obj> <ext-obj> — the two arm objects export exactly their own entry
# points and nothing else, which is what makes it safe to link them into one program. Prints the
# number of global DEFINED symbols outside the arm's own `m15_<arm>_*` set (expected 0 for each).
m15_arm_leaked_globals() { # <obj> <arm>
  nm --defined-only "$1" 2>/dev/null | awk -v p="m15_$2_" '
    $2 ~ /^[A-Z]$/ && $2 != "N" { if (index($3, p) != 1) n++ }
    END { print n + 0 }'
}

m15_run_bench() { # <out-file> [rounds]
  local out="$1" rounds="${2:-96}"
  local bin; bin="$(m15_bench_bin)"
  [ -x "$bin" ] || return 90
  m6_in_devshell '
    export LD_LIBRARY_PATH="/usr/lib:${LD_LIBRARY_PATH:-}"
    "$1" "$2"
  ' "$bin" "$rounds" >"$out" 2>"$out.err"
}

# m15_median_runs <out-file> <run-file>...: one key=value file whose every value is the MEDIAN over
# the runs (M15 amendment of 2026-12-25: the limits and the ABBA design are unchanged; what changed
# is how many measurements the assertions read). Every run must report the same keys. An integer
# key takes the median of its values; the runs are an odd number, so the median is one of them
# rather than an average of two. The design keys listed in M15_DESIGN_KEYS must be IDENTICAL in every
# run, as must every key whose value is not an integer: a run whose design differs is not a
# repetition of the same measurement. The number of keys that broke either rule is written to
# <out-file>.mismatch (0 when none) and the keys themselves to <out-file>.mismatch-keys.
M15_DESIGN_KEYS="bench_complete bench.rounds bench.batch_ns_min bench.design \
base.bench.archive_present ext.bench.archive_present base.bench.nullifier_prefill ext.bench.nullifier_prefill \
base.final.note_hash_tree.size ext.final.note_hash_tree.size base.final.nullifier_tree.size ext.final.nullifier_tree.size \
pair.cp.0.fresh_dbs_per_round pair.cp.100.fresh_dbs_per_round"
m15_median_runs() { # <out-file> <run-file>...
  local out="$1"; shift
  rm -f -- "$out" "$out.mismatch" "$out.mismatch-keys" "$out.mismatch-keys.count"
  awk -v nruns="$#" -v design="$M15_DESIGN_KEYS" -v mm="$out.mismatch-keys" '
    BEGIN { n = split(design, d, /[ \t\n]+/); for (i = 1; i <= n; i++) if (d[i] != "") isdesign[d[i]] = 1 }
    FNR == 1 { run++ }
    { p = index($0, "="); if (p == 0) next; k = substr($0, 1, p - 1); v = substr($0, p + 1)
      if (!(k in seen)) { seen[k] = 1; order[++nk] = k }
      cnt[k]++; val[k, cnt[k]] = v }
    END {
      bad = 0; printf "" > mm
      for (i = 1; i <= nk; i++) { k = order[i]; c = cnt[k]
        if (c != nruns) { print k > mm; bad++; continue }
        same = 1; num = 1
        for (j = 1; j <= c; j++) { if (val[k, j] != val[k, 1]) same = 0; if (val[k, j] !~ /^-?[0-9]+$/) num = 0 }
        if (same) { print k "=" val[k, 1]; continue }
        if (isdesign[k] || !num) { print k > mm; bad++; print k "=" val[k, 1]; continue }
        for (j = 1; j <= c; j++) a[j] = val[k, j] + 0
        for (x = 2; x <= c; x++) { t = a[x]; y = x - 1; while (y >= 1 && a[y] > t) { a[y + 1] = a[y]; y-- } a[y + 1] = t }
        print k "=" a[(c + 1) / 2] }
      print bad > (mm ".count") }' "$@" > "$out"
  local rc=$?
  mv -f -- "$out.mismatch-keys.count" "$out.mismatch"
  return "$rc"
}
# m15_bkey <file> <key> — the benchmark prints `key=value`, not `key value`, because it is a C++
# program whose sibling (M14's probe) established that shape. Anchored the same way.
m15_bkey() { # <file> <key>
  awk -v k="$2" -F= 'index($0, k "=") == 1 { print substr($0, length(k) + 2); found = 1; exit }
                     END { if (!found) exit 0 }' "$1" 2>/dev/null
}

# ratio_x100 <a> <b> -> round(100 * a / b), or the empty string if b is 0. Integer arithmetic in
# awk rather than bash, because these are microsecond counts that can exceed what `$(( ))` handles
# comfortably once multiplied by 100, and because a division by zero must produce nothing rather
# than a shell error that the caller then compares against a number.
m15_ratio_x100() { # <a> <b>
  awk -v a="$1" -v b="$2" 'BEGIN { if (b + 0 == 0) exit 0; printf "%d\n", (a * 100.0 / b) + 0.5 }'
}
