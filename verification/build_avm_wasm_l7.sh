#!/usr/bin/env bash
# Build the `avm.wasm` that RECORDS L1-to-L2 message reads and can SEED the leaves a replay confirmed,
# and run that overlay's own C++ tests under V8.
#
#   verification/build_avm_wasm_l7.sh        (or: just avm-wasm-build-l7)
#
# FOURTEEN COMMITS OVER THE ANCHOR: M27's thirteen (see build_avm_wasm_m27.sh) plus
# verification/l7/0001-*.patch, which adds:
#
#   * a process-global observer that PureMerkleDB::l1_to_l2_msg_exists reports
#     (leaf_index, msg_hash, exists) to;
#   * the export `avm_l1_to_l2_message_reads`, the records of the last simulation;
#   * the export `avm_merkle_db_seed_l1_to_l2_message`, one leaf at a chosen index of the resident
#     L1-to-L2 tree (sparse, so O(depth));
#   * vm2/simulation/standalone/l1_to_l2_message_read.test.cpp, seven tests.
#
# WHY. `L1TOL2MSGEXISTS` is answered from the resident L1-to-L2 tree, which a replay starts empty.
# Upstream's hint for the read carries the leaf index but not the hash the program compared, and a
# node serves L1-to-L2 messages only by hash. With the record, replay/src/l1_to_l2_message_seed.ts
# confirms each hash against the node at the settling block and seeds it, or refuses by name.
#
# A DIFFERENT ARTEFACT FROM M27'S, and measured as one: no earlier milestone's module is repointed
# at this tree and no earlier pinned export count moves.
#
# HEAVY: a full barretenberg wasm configure and build (M12 measured ~8 min warm, 1.2 GB; a cold
# build is longer). Run it on a build host, under the host's heavy-slot, never on a workstation.
#
# It does not skip. A missing patch, an unpreparable tree, a failed configure or build, a module
# without the two exports, or a test run that does not report exactly the overlay's seven tests
# passing is a non-zero exit with the reason on stderr.

set -uo pipefail

TEST_NAME=build_avm_wasm_l7
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

. "$VERIFY_DIR/lib_avm_wasm.sh"
. "$VERIFY_DIR/lib_vm2_tests.sh"
. "$VERIFY_DIR/lib_m8_differential.sh"
. "$VERIFY_DIR/lib_m9_observer.sh"
. "$VERIFY_DIR/lib_m12_reactor.sh"
. "$VERIFY_DIR/lib_m13_contract_db.sh"
. "$VERIFY_DIR/lib_m14_world_state.sh"
. "$VERIFY_DIR/lib_m23_chain.sh"
. "$VERIFY_DIR/lib_m27_browser.sh"

# Set AFTER the sourcing: several libraries repoint M6_WORK at their own directory when sourced.
M6_WORK="${L7_WORK:-$HOME/.cache/aztec-l7-l1-to-l2}"
export M6_WORK

L7_PATCH="$REPO_ROOT/verification/l7/0001-test-vm2-record-L1-to-L2-message-reads-and-seed-the-.patch"
L7_TESTS=7

require_work_dir "$M6_WORK" 8

for p in "$M14_PATCH" "$M23_PATCH" "$M27_PATCH" "$L7_PATCH"; do
  [ -f "$p" ] || die "overlay patch is missing: $p"
done

note "work directory: $M6_WORK"

L7_TREE=$(m6_prepare_tree l7 \
  "$M6_PATCH_1" "$M6_PATCH_2" "$M6_PATCH_3" "$M6_PATCH_4" \
  "$M9_OBSERVER_PATCH" "$M7_PATCH_5" "$M8_PATCH_6" "$M9_PATCH_7" "$M12_PATCH_9" "$M13_PATCH_10" \
  "$M14_PATCH" "$M23_PATCH" "$M27_PATCH" "$L7_PATCH")
# A command substitution swallows `die`; an empty tree would make `git -C ""` run in the caller's repo.
m6_tree_or_die L7_TREE
note "tree: $L7_TREE ($(git -C "$L7_TREE" rev-parse --short HEAD), $M6_BASE_REV + 14 patches)"

m6_configure "$L7_TREE" wasm-avm build-wasm-avm -DAVM_DIFFERENTIAL=ON -DAVM_REACTOR=ON -DAVM_SIM_TESTS=ON
cfg=$?
if [ "$cfg" -ne 0 ]; then
  printf '%s: configure failed (exit %d) — see %s\n' "$TEST_NAME" "$cfg" "$L7_TREE/m6-build-wasm-avm.log" >&2
  tail -30 "$L7_TREE/m6-build-wasm-avm.log" >&2
  exit "$cfg"
fi

m6_build "$L7_TREE" build-wasm-avm avm.wasm.gz avm-unpruned.wasm.gz avm-nogc.wasm.gz vm2_sim_tests
bld=$?
if [ "$bld" -ne 0 ]; then
  printf '%s: build failed (exit %d) — see %s\n' "$TEST_NAME" "$bld" "$L7_TREE/m6-build-wasm-avm.log" >&2
  tail -30 "$L7_TREE/m6-build-wasm-avm.log" >&2
  exit "$bld"
fi

BIN="$L7_TREE/barretenberg/cpp/build-wasm-avm/bin"
WASM="$BIN/avm.wasm"
[ -s "$WASM" ] || die "the build reported success but produced no $WASM"

# The two new exports are the point of this tree; M27's six are checked too, because this tree
# carries M27's overlay and a module that had lost it is the wrong artefact.
HAVE="$(m27_module_exports "$WASM")"
for want in avm_l1_to_l2_message_reads avm_merkle_db_seed_l1_to_l2_message \
            avm_poseidon2_hash avm_poseidon2_permutation avm_grumpkin_mul avm_grumpkin_add \
            avm_merkle_db_update_archive avm_merkle_db_get_archive_snapshot; do
  str_has_line "$HAVE" "$want" || die "the build produced a module without $want"
done

# THE OVERLAY'S OWN TESTS, on the shipped toolchain's binary under V8. The count is asserted, not
# only the exit status: a filter that matched nothing also exits 0.
OUT="$M6_WORK/l7-sim-tests.out"
(cd "$L7_TREE" && m7_run_v8 "$BIN/vm2_sim_tests" "$OUT" --gtest_filter='L1ToL2MessageRead*')
rc=$?
tail -15 "$OUT" >&2
[ "$rc" -eq 0 ] || die "vm2_sim_tests --gtest_filter=L1ToL2MessageRead* exited $rc — see $OUT"
grep -q "\[  PASSED  \] $L7_TESTS tests" "$OUT" \
  || die "expected exactly $L7_TESTS L1ToL2MessageRead tests to pass — see $OUT"

printf '%s: built %s (%s exports, %s bytes, sha256 %s); %s overlay tests passed\n' \
  "$TEST_NAME" "$WASM" "$(printf '%s\n' "$HAVE" | grep -c .)" "$(stat -c %s "$WASM")" \
  "$(sha256sum "$WASM" | cut -c1-64)" "$L7_TESTS"
