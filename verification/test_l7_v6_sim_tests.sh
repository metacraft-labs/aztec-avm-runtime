#!/usr/bin/env bash
# The L1-to-L2 overlay's C++ tests, run on the SAME tree the node-host job builds the published
# module from (M12's nine patches plus verification/l7-v6/0001..0003 on the v6 base).
#
#   M17_WORK=<dir> verification/test_l7_v6_sim_tests.sh          (after `just verify-m17` in that dir)
#   M17_WORK=<dir> verification/test_l7_v6_sim_tests.sh --red    (the tree WITHOUT 0003)
#
# It configures a SEPARATE build directory with AVM_SIM_TESTS=ON, builds only `vm2_sim_tests`, and
# runs `--gtest_filter=L1ToL2MessageRead*` under V8. The module's own build directory
# (build-wasm-avm) is not touched, so this cannot change the bytes of the avm.wasm being published.
#
# TEN TESTS: 0001's seven (the fast path's PureMerkleDB, the record and the seed) and 0002's three,
# which run the whole public-transaction simulation: the fast path (a control 0001 already passes)
# and the HINT-COLLECTION path, which is the path a replay takes and the one 0001 did not cover.
#
# --red builds the tree with 0001 and 0002 but NOT 0003, under its own tree name, and requires
# EXACTLY the two hint-path tests to fail while the other eight pass. That is the proof that the
# tests see the defect 0003 fixes; the default run requires all ten to pass.
#
# Counts are asserted, not only exit statuses: a filter that matched nothing also exits 0.

set -uo pipefail

TEST_NAME="test_l7_v6_sim_tests"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
. "$VERIFY_DIR/lib_m17_node_host.sh"

L7_TESTS=10
L7_HINT_PATH_TESTS="L1ToL2MessageReadHintPathTest.HintPathReportsAnExistingMessage
L1ToL2MessageReadHintPathTest.HintPathReportsTheLeafTheHintsName"
RED=0
[ "${1:-}" = "--red" ] && RED=1

if [ "$RED" = 1 ]; then
  # lib_m12_reactor.sh reads both at call time. A separate tree name, because a tree whose patch set
  # changes is rebuilt in place, and the published module's tree must not be the one torn down.
  L7_V6_THROUGH=2
  M12_TREE_NAME="${M12_TREE_NAME}-l7-red"
  L7_SIM_BUILD=build-wasm-l7-sim-red
  WANT_TOP="test(vm2): L1-to-L2 message reads on the hint-collection path"
  OUT="$M17_WORK/l7-v6-sim-tests-red.out"
else
  L7_SIM_BUILD=build-wasm-l7-sim
  WANT_TOP="fix(vm2): report L1-to-L2 message reads on the hint-collection path"
  OUT="$M17_WORK/l7-v6-sim-tests.out"
fi

note "work directory: $M17_WORK ($([ "$RED" = 1 ] && echo 'RED: 0001+0002, without the fix' || echo 'the published tree: 0001..0003'))"

m12_tree >/dev/null
TREE="$M12_TREE"
assert_dir "the M12 tree with the L1-to-L2 overlay is prepared" "$TREE"
assert_eq "the tree's top commit is the expected overlay patch" "$WANT_TOP" "$(git -C "$TREE" log -1 --format=%s)"

m6_configure "$TREE" wasm-avm "$L7_SIM_BUILD" -DAVM_SIM_TESTS=ON
assert_eq "the sim-tests configure exits 0" 0 "$?"
m6_build "$TREE" "$L7_SIM_BUILD" vm2_sim_tests
assert_eq "vm2_sim_tests builds" 0 "$?"

BIN="$TREE/barretenberg/cpp/$L7_SIM_BUILD/bin/vm2_sim_tests"
assert_file "the vm2_sim_tests binary exists" "$BIN"
(cd "$TREE" && m7_run_v8 "$BIN" "$OUT" --gtest_filter='L1ToL2MessageRead*')
rc=$?
tail -20 "$OUT" >&2

if [ "$RED" = 1 ]; then
  assert_true "without the fix, the run exits non-zero" test "$rc" -ne 0
  assert_eq "exactly $((L7_TESTS - 2)) tests passed" 1 \
    "$(grep -c "\[  PASSED  \] $((L7_TESTS - 2)) tests" "$OUT")"
  FAILED="$(sed -n 's/^\[  FAILED  \] \(L1ToL2MessageRead[A-Za-z]*\.[A-Za-z]*\)$/\1/p' "$OUT" | LC_ALL=C sort -u)"
  assert_eq "and the two that failed are exactly the hint-path tests" "$L7_HINT_PATH_TESTS" "$FAILED"
else
  assert_eq "vm2_sim_tests --gtest_filter=L1ToL2MessageRead* exits 0" 0 "$rc"
  assert_eq "exactly $L7_TESTS L1ToL2MessageRead tests passed" 1 \
    "$(grep -c "\[  PASSED  \] $L7_TESTS tests" "$OUT")"
fi

finish
