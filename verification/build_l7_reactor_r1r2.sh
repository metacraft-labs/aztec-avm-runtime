#!/usr/bin/env bash
# build_l7_reactor_r1r2 — L7's R1/R2 at the reactor level, its mutation, and M12's re-measurement.
# HEAVY: it builds the published tree natively and for wasm (about an hour on 16 cores).
#
# Run from this repository's root, inside its dev shell, with the aztec-packages fork and the
# patch series checked out as siblings (verification/lib.sh's layout):
#   build_l7_reactor_r1r2.sh <out-dir>
#
# 1. `just verify-m12`: prepares the published tree (pins.json anchors.cpp_v6_publish) and builds
#    the native reactor, avm.wasm and both controls (avm-unpruned.wasm, avm-nogc.wasm); its import
#    surface and size checks re-measure every figure REACTOR-ABI.md records, the controls' WASI
#    import counts included. Its transcript is kept whatever its outcome.
# 2. verification/l7-r/l7_reactor_r1r2.cpp is built into that tree's native build, beside the
#    reactor it #includes (CMake snippet verification/l7-r/CMakeLists.snippet, appended to the
#    tree's vm2/CMakeLists.txt here, never part of a pinned patch), and run: R1, R2 and the
#    no-seed control on the NATIVE reactor; it writes the inputs for the same cases on wasm.
# 3. verification/test_l7_reactor_r1r2.mjs runs those cases on the avm.wasm step 1 built.
# 4. MUTATION, L7's "record msg_hash as 0": the reactor's record of a read is made to store 0 for
#    the hash; rebuilt and rerun, R1 must FAIL. The tree is restored afterwards.
# Every result goes to <out-dir>; the script exits non-zero if any step did not give its answer.
set -uo pipefail
OUT="${1:?usage: build_l7_reactor_r1r2.sh <out-dir>}"
mkdir -p "$OUT"
S="$OUT/summary.txt"
say() { echo "$*" | tee -a "$S"; }
fail=0

# ---- 1. verify-m12 ------------------------------------------------------------------------------
say "== verify-m12 at $(git rev-parse HEAD)"
just verify-m12 >"$OUT/verify-m12.out" 2>&1
say "verify-m12 rc=$?"
grep -E "^verify_[a-z_]+: [0-9]+ assertion|^test_[a-z_]+: [0-9]+ assertion|FAIL " "$OUT/verify-m12.out" | tee -a "$S" >/dev/null

# ---- 2. the tool, native -----------------------------------------------------------------------
TEST_NAME=build_l7_reactor_r1r2
. verification/lib.sh
. verification/lib_m12_reactor.sh
m12_tree >/dev/null || { say "m12_tree FAILED"; exit 1; }
say "tree $M12_TREE HEAD^{tree} $(git -C "$M12_TREE" rev-parse HEAD^{tree})"
WASM="$(m12_wasm_bin avm.wasm)"
[ -f "$WASM" ] && say "avm.wasm sha256 $(sha256sum "$WASM" | cut -d' ' -f1) bytes $(stat -c%s "$WASM")"
for f in avm-unpruned.wasm avm-nogc.wasm; do
  p="$(m12_wasm_bin "$f")"
  [ -f "$p" ] && say "$f bytes $(stat -c%s "$p") gz $(gzip -9 -n -c "$p" | wc -c) wasi-imports $(node -e '
    const m = new WebAssembly.Module(require("fs").readFileSync(process.argv[1]));
    console.log(WebAssembly.Module.imports(m).filter((i) => i.module === "wasi_snapshot_preview1").length)' "$p")"
done
V="$M12_TREE/barretenberg/cpp/src/barretenberg/vm2"
cp verification/l7-r/l7_reactor_r1r2.cpp "$V/reactor/"
grep -q 'l7_reactor_r1r2' "$V/CMakeLists.txt" || cat verification/l7-r/CMakeLists.snippet >>"$V/CMakeLists.txt"
build_tool() {
  m6_build "$M12_TREE" "$M12_NATIVE_BUILD" l7_reactor_r1r2
  local rc=$?
  [ "$rc" -eq 0 ] || tail -20 "$M12_TREE/m6-$M12_NATIVE_BUILD-build.log" | tee -a "$S"
  return "$rc"
}
TOOL="$(m12_native_bin l7_reactor_r1r2)"
if build_tool && [ -x "$TOOL" ]; then
  "$TOOL" "$OUT/reactor_r1r2_inputs.txt" >"$OUT/native.out" 2>&1; rc=$?
  cat "$OUT/native.out" | tee -a "$S" >/dev/null
  say "native R1/R2 rc=$rc"; [ "$rc" -eq 0 ] || fail=1
else
  say "the R1/R2 tool did not build"; fail=1
fi

# ---- 3. the same cases on avm.wasm -------------------------------------------------------------
# The test drives the module through the replay's own host methods, so replay/ needs its install.
if [ ! -d replay/node_modules/@aztec-labs ]; then
  (cd replay && npm ci --ignore-scripts) >"$OUT/replay-npm-ci.log" 2>&1 || say "replay/ install FAILED (see replay-npm-ci.log)"
fi
if [ -f "$OUT/reactor_r1r2_inputs.txt" ] && [ -f "$WASM" ]; then
  AVM_WASM_PATH="$WASM" node verification/test_l7_reactor_r1r2.mjs "$OUT/reactor_r1r2_inputs.txt" >"$OUT/wasm.out" 2>&1; rc=$?
  grep -E "ok|FAIL|assertion" "$OUT/wasm.out" | tee -a "$S" >/dev/null
  say "wasm R1/R2 rc=$rc"; [ "$rc" -eq 0 ] || fail=1
fi

# ---- 4. the mutation: the record stores 0 for the hash -----------------------------------------
R="$V/reactor/avm_reactor.cpp"
FROM='.msg_hash = msg_hash, .exists = exists'
if [ "$(grep -cF "$FROM" "$R")" = 1 ]; then
  cp "$R" "$OUT/avm_reactor.cpp.orig"
  # `FF(0) * msg_hash` records 0 and still USES the parameter: a plain `FF(0)` leaves it unused,
  # and the tree builds with -Werror=unused-parameter, so that mutant would not compile at all.
  sed -i "s|$FROM|.msg_hash = FF(0) * msg_hash, .exists = exists|" "$R"
  if build_tool; then
    "$TOOL" "$OUT/mutant_inputs.txt" >"$OUT/mutant.out" 2>&1; rc=$?
    grep -E "R1|R2|failure" "$OUT/mutant.out" | tee -a "$S" >/dev/null
    if [ "$rc" -ne 0 ] && grep -q "FAIL R1" "$OUT/mutant.out"; then say "mutation (record msg_hash as 0): R1 FAILS, as it must"
    else say "mutation (record msg_hash as 0): R1 did NOT fail"; fail=1; fi
  else
    say "the mutant did not build"; fail=1
  fi
  cp "$OUT/avm_reactor.cpp.orig" "$R"
else
  say "the record line is not exactly once in $R; the mutation cannot be applied"; fail=1
fi

say "RESULT: $([ "$fail" = 0 ] && echo OK || echo FAILED)"
exit "$fail"
