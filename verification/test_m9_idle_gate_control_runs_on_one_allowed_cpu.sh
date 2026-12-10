#!/usr/bin/env bash
# test_m9_idle_gate_control_runs_on_one_allowed_cpu
#
# test_m9_idle_gate_measures_own_contention used to demand TWO allowed CPUs for its real-contention
# control. On a CI runner that allowed the job a single CPU it passed its synthetic assertions and
# then died with
#
#   cannot run: need two allowed CPUs for the real-contention control (allowed: 2)
#
# where `2` was the CPU LIST `taskset -pc` prints (CPU number 2 alone), not a count, and verify-m12
# failed on a runner that could have run every assertion. A runner shape that CI hands out is not a
# missing prerequisite, and the negative control never needed a second core: it pins the busy loops
# and the gate to the same one.
#
# Whether a runner is one-CPU is the fleet's choice, so waiting for one to turn up is not a test.
# This runs the REAL check with its affinity narrowed to ONE of this process's allowed CPUs, which is
# the shape such a runner gives the whole job, and holds it to:
#
#   1. it passes (exit 0 and its own PASS line), and never refuses for want of a second CPU;
#   2. it prints the CPU COUNT beside the list, so a one-CPU message cannot read as a two-CPU one;
#   3. the NEGATIVE CONTROL ran on that one core and the gate REFUSED (exit 3), on the default signal
#      and on the forced spin: one core is enough for real, measurable contention;
#   4. the positive control ran on that core with no busy loop beside the gate and the gate passed,
#      or it reported an explicit SKIP with its readings. Those are the two outcomes the check has
#      with more cores too.
#
# Nothing is mocked. The check, its gate and the kernel's accounting are the real ones; only the
# affinity is chosen. Needs taskset and timeout, and takes about as long as the check (~1.5 min).

set -uo pipefail
TEST_NAME=test_m9_idle_gate_control_runs_on_one_allowed_cpu
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
INNER=test_m9_idle_gate_measures_own_contention
CHECK="$VERIFY_DIR/$INNER.sh"

[ -f "$CHECK" ] || die "missing $CHECK"
command -v taskset >/dev/null || die "taskset is required to narrow the check to one CPU"
command -v timeout >/dev/null || die "timeout is required to bound the check"

ALLOWED="$(taskset -pc $$ | sed 's/.*: //')"
ONE="$(printf '%s\n' "$ALLOWED" | tr ',' '\n' | awk -F- '$1 != "" {print $1; exit}')"
[ -n "$ONE" ] || die "found no allowed CPU to narrow the check to (taskset -pc printed '$ALLOWED')"
note "this process may run on CPU list $ALLOWED; running $INNER with CPU $ONE alone allowed"

LOG="$(mktemp "${TMPDIR:-/tmp}/m9-idle-gate-one-cpu.XXXXXX")"
trap 'rm -f "$LOG"' EXIT
timeout 900 taskset -c "$ONE" bash "$CHECK" >"$LOG" 2>&1
rc=$?
# Indented, so a log summariser never counts the inner check's summary line as one of ours.
sed 's/^/  |  /' "$LOG"
# The whole output is printed just above, so a failed needle names the needle and nothing more.
log_has() { grep -qF -- "$1" "$LOG"; }

assert_eq "$INNER, allowed CPU $ONE alone, exits 0" "0" "$rc"
assert_true "and reports PASS" log_has "$INNER: PASS"
assert_false "it does not refuse for want of a second CPU" log_has "need two allowed CPUs"
assert_true "it prints the CPU count beside the list (1 CPU, list $ONE)" \
  log_has "real-contention control on 1 allowed CPU (list: $ONE)"
assert_true "NEGATIVE CONTROL on that one core, default signal: the gate refused" \
  log_has "  ok   NEGATIVE CONTROL: 4 busy loops on one core, default signal: the gate REFUSES (exit 3)  [3]"
assert_true "NEGATIVE CONTROL on that one core, forced spin fallback: the gate refused" \
  log_has "  ok   NEGATIVE CONTROL: same, forced spin fallback: REFUSES (exit 3)  [3]"
assert_true "the positive control ran on that core with no busy loop and the gate passed, or it reported SKIP with its readings" \
  grep -qE '^  ok   same, forced spin fallback: the gate passes|^  --   SKIP: no candidate core had a baseline' "$LOG"
if grep -q '^  --   SKIP: no candidate core had a baseline' "$LOG"; then
  note "the positive control was a SKIP on this host: $(grep -m1 '^  --   SKIP: no candidate core' "$LOG" | cut -c8-260)"
fi

finish
