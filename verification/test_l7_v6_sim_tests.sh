#!/usr/bin/env bash
# MEASUREMENT BRANCH (experiment/v6-avm-wasm-l7): the L1-to-L2 overlay's seven C++ tests, run on
# the SAME tree the node-host job builds the published module from.
#
#   M17_WORK=<dir> verification/test_l7_v6_sim_tests.sh     (after `just verify-m17` in that dir)
#
# It reuses M17's prepared tree (M12's nine patches plus verification/l7-v6/0001-*.patch on the v6
# base), configures a SEPARATE build directory with AVM_SIM_TESTS=ON, builds only `vm2_sim_tests`,
# and runs `--gtest_filter=L1ToL2MessageRead*` under V8. The module's own build directory
# (build-wasm-avm) is not touched, so this cannot change the bytes of the avm.wasm being published.
#
# The count is asserted, not only the exit status: a filter that matched nothing also exits 0.

set -uo pipefail

TEST_NAME="test_l7_v6_sim_tests"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
. "$VERIFY_DIR/lib_m17_node_host.sh"

L7_TESTS=7
L7_SIM_BUILD=build-wasm-l7-sim

note "work directory: $M17_WORK"

m12_tree >/dev/null
TREE="$M12_TREE"
assert_dir "the M12 tree with the L1-to-L2 overlay is prepared" "$TREE"
assert_eq "the tree's top commit is the L1-to-L2 overlay" \
  "test(vm2): record L1-to-L2 message reads and seed the leaves a replay confirmed" \
  "$(git -C "$TREE" log -1 --format=%s)"

m6_configure "$TREE" wasm-avm "$L7_SIM_BUILD" -DAVM_SIM_TESTS=ON
assert_eq "the sim-tests configure exits 0" 0 "$?"
m6_build "$TREE" "$L7_SIM_BUILD" vm2_sim_tests
assert_eq "vm2_sim_tests builds" 0 "$?"

BIN="$TREE/barretenberg/cpp/$L7_SIM_BUILD/bin/vm2_sim_tests"
assert_file "the vm2_sim_tests binary exists" "$BIN"
OUT="$M17_WORK/l7-v6-sim-tests.out"
(cd "$TREE" && m7_run_v8 "$BIN" "$OUT" --gtest_filter='L1ToL2MessageRead*')
rc=$?
tail -15 "$OUT" >&2
assert_eq "vm2_sim_tests --gtest_filter=L1ToL2MessageRead* exits 0" 0 "$rc"
assert_eq "exactly $L7_TESTS L1ToL2MessageRead tests passed" 1 \
  "$(grep -c "\[  PASSED  \] $L7_TESTS tests" "$OUT")"

finish
