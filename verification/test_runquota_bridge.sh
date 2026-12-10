#!/usr/bin/env bash
# test_runquota_bridge
#
# RQE-M6b: every heavy ninja call in this repo's verification scripts takes a RunQuota lease and runs
# at the granted width, instead of assuming every core is its own. A call site that lost its bridge
# still PASSES (the build just runs wider), so the only thing that can notice is a test of the bound
# itself. This is that test.
#
# WHAT IS REAL. A private `runquotad` (3 CPU slots, socket in a scratch directory,
# RUNQUOTA_SOCKET + RUNQUOTA_ENDPOINT_SCOPE=private, so no other daemon is touched); the REAL helper
# verification/runquota_bridge.sh; REAL `ninja` (>= 1.13, the first with a jobserver client; taken
# from PATH, else from `nix build nixpkgs#ninja`); and the REAL call sites of the repo's build
# functions -- m3_build (lib_merkle_lmdb.sh), m6_build (lib_avm_wasm.sh), m5_native_build
# (lib_bytecode_shift.sh) and the inner script wasm_host/_preset_build_inner.sh -- run at the same
# time, so the budget is shared between four sessions.
#
# WHAT IS STUBBED, AND WHY (a heavy build is forbidden on a shared host; the unit under test is which
# commands reach the bridge, not what a compiler does):
#   * `nix` is a shim that drops `develop --command` and runs the rest. The real one would enter the
#     fork's dev shell and download a toolchain. Everything inside the shell script -- including the
#     line that carries the bridge -- is the repo's own text, executed unmodified.
#   * `cmake` (used only by the inner preset script's configure step) is a shim that exits 0.
#   * The build graphs are tiny build.ninja files whose edges run `sleep $RQB_SLEEP`. It does not
#     fork, so one process is one job and /proc sampling by exact command line counts concurrent
#     jobs exactly. Peak concurrency is read from /proc every 5 ms, never from a log.
#     THE DURATION IS THIS RUN'S OWN: 0.2 followed by seven digits of the run's pid. Until 2026-12-10
#     it was a fixed 0.2537, and the sampler counted every process on the host with that command
#     line -- the jobs of any other run of this gate (another checkout, an agent's session, a landing
#     driver) and of other repositories' bridge tests that used the same number. Two runs at once
#     measured 6 and 15 against the budget of 3, each counting the other's jobs. Section 5 keeps it
#     so.
# Call sites that need a real barretenberg tree to execute at all (m14/verify.sh, the compiler-cache
# check, the dev-shell fork check, the vm2 prebuild) are covered by a static assertion that their
# ninja line goes through the bridge; that is weaker than running them and is said so here.
#
# WHAT IT ASSERTS
#   1. no ninja invocation in the verification tree is un-bridged (static, over the real files);
#   2. peak concurrent jobs across four simultaneous sessions is <= the budget AND > 1;
#   3. a failing edge's exit status survives the bridge;
#   4. the helper's probes: a `runquota` that lacks the verb is not used, RQ= turns the bridge off
#      (and the peak then exceeds the budget -- the control that the bound is the bridge's doing),
#      RQ="prefix" replaces the prefix, no `runquota` on PATH runs the command unchanged;
#   5. another run's jobs, running beside this one's, are not counted as this run's;
#   6. the control for 2's floor: a run that a starved host holds to one job at a time is judged the
#      host's doing, not the bridge's;
#   7. NEGATIVE CONTROL (--mutate): the bridge is deleted from a copy of the real files and the same
#      measurement must then exceed the budget. Prints "MUTATION KILLED" when it does.
#
# ONE JOB AT A TIME IS EVIDENCE, NOT A VERDICT. The floor in 2 is there because a bridge that runs
# nothing, or every job one at a time, meets any bound. But runquotad narrows its grants on a loaded
# host -- while its CPU-pressure reading (/proc/pressure/cpu) is high it holds every lease to one
# slot -- and a loaded host failed this check as a bridge defect ("only 1 job ran"). So a run that
# never had two jobs at once is judged on what was recorded while it ran: how many of its jobs the
# sampler saw and how far apart its looks were, and the daemon's own account, polled from
# `runquota status --json` -- the CPU it had out while leases waited, and its pressure gate.
#   * FAIL (a bridge defect): no job ran at all; or the daemon had two or more slots out while leases
#     waited, and still one job ran at a time although the sampler looked often enough to see two.
#   * DID NOT RUN: the daemon held the run to one slot while leases waited, or the sampler itself was
#     starved (for more than half the run, its looks were further apart than a job lasts). The
#     evidence is printed.
# EXIT STATUS, in lib_m9_idle_gate.sh's vocabulary: 0 passed; 1 an assertion failed (a failure
# anywhere wins); 3 the host starved the measurement and nothing failed -- "DID NOT RUN", never a pass.
#
# Usage: test_runquota_bridge.sh [--mutate | --neighbour DIR]
#   --neighbour DIR is section 5's other run, started by this script itself: see there.
TEST_NAME=test_runquota_bridge
. "$(dirname "$0")/lib.sh"
set -uo pipefail

MUTATE=0
NEIGHBOUR=""
case "${1:-}" in
  "") ;;
  --mutate) MUTATE=1 ;;
  --neighbour) NEIGHBOUR="${2:-}"; [ -d "$NEIGHBOUR" ] || die "--neighbour needs the directory its caller made" ;;
  *) die "usage: test_runquota_bridge.sh [--mutate | --neighbour DIR]" ;;
esac

BUDGET=3          # CPU slots of the private daemon
SESSIONS=4        # simultaneous build sessions
EDGES=8           # independent jobs of 0.2-0.3 s per session
STARVED_EXIT=3    # "the machine was too busy to measure on", as lib_m9_idle_gate.sh numbers it
# This run's stand-in duration, and so the one command line its sampler counts (see the header).
RQB_SLEEP="0.2$(printf '%07d' "$(($$ % 10000000))")"
DID_NOT_RUN=""

starved_exit() { # <why> : the host starved this run before anything could be measured
  printf '%s: DID NOT RUN — %s\n' "$TEST_NAME" "$*" >&2
  exit "$STARVED_EXIT"
}

command -v runquota >/dev/null && command -v runquotad >/dev/null || die "runquota and runquotad are required on PATH"
command -v python3 >/dev/null || die "python3 is required (the /proc sampler)"

# ninja >= 1.13 is required for jobserver client support.
ninja_ok() { command -v ninja >/dev/null 2>&1 && [ "$(printf '1.13\n%s\n' "$(ninja --version)" | sort -V | head -1)" = "1.13" ]; }
if ! ninja_ok; then
  NINJA_OUT="$(nix build --no-link --print-out-paths 'nixpkgs#ninja' 2>/dev/null | tail -1)"
  [ -x "$NINJA_OUT/bin/ninja" ] && export PATH="$NINJA_OUT/bin:$PATH"
fi
ninja_ok || die "no ninja >= 1.13 on PATH and 'nix build nixpkgs#ninja' did not provide one"

# A Unix socket path is limited to ~100 bytes: keep the scratch directory under a short parent.
S="$(mktemp -d "/tmp/rqb.XXXXXX")" || die "mktemp failed"
DAEMON_PID=""
DAEMON2_PID=""
stop_daemon() { # <pid> <socket> : stop a private daemon this run started, never anybody else's
  if [ -n "$1" ] && ps -o args= -p "$1" 2>/dev/null | grep -q -- "--socket $2"; then
    kill "$1" 2>/dev/null
  fi
  return 0
}
cleanup() {
  [ -n "${RQB_KEEP:-}" ] && { echo "kept $S" >&2; return; }
  stop_daemon "$DAEMON_PID" "$S/rq.sock"
  stop_daemon "$DAEMON2_PID" "$S/rq2.sock"
  rm -rf "$S"
}
trap cleanup EXIT

write_graph() { # <dir> <failing-edge:0|1>
  mkdir -p "$1"
  { echo "rule job"; echo "  command = sleep $RQB_SLEEP"
    echo "rule bad"; echo "  command = false"
    local i; for i in $(seq "$EDGES"); do echo "build o$i: job"; done
    [ "$2" = 1 ] && echo "build bad1: bad"
    echo "build all: phony $(for i in $(seq "$EDGES"); do printf 'o%s ' "$i"; done)$([ "$2" = 1 ] && echo bad1)"
    echo "default all"; } >"$1/build.ninja"
}

# --- section 5's other run -----------------------------------------------------------------------
# This run's stand-ins, exactly as its build graphs write them, but with no bridge: EDGES jobs at once,
# rebuilt back to back until the run that started it says stop (or goes away). It starts no daemon
# and sources no build library, so it takes none of their work-directory locks. Its ninja is
# unbridged on purpose: it runs sleeps, not a build, and it stands for another run's jobs, which no
# lease of this run's daemon covers.
if [ -n "$NEIGHBOUR" ]; then
  write_graph "$S/nb" 0
  builds=0
  echo "$builds" >"$NEIGHBOUR/builds"
  while [ -d "$NEIGHBOUR" ] && [ ! -e "$NEIGHBOUR/stop" ] && kill -0 "$PPID" 2>/dev/null && [ "$SECONDS" -lt 300 ]; do
    env -u MAKEFLAGS -u CARGO_MAKEFLAGS -u RUNQUOTA_JOBSERVER_FIFO ninja -C "$S/nb" -j "$EDGES" >/dev/null 2>&1 \
      || { echo "the neighbouring run's build failed" >&2; exit 1; }
    builds=$((builds + 1))
    echo "$builds" >"$NEIGHBOUR/builds" 2>/dev/null || break
  done
  exit 0
fi

# --- the verification tree under test: the real one, or a mutated copy ---------------------------
VSRC="$VERIFY_DIR"
if [ "$MUTATE" = 1 ]; then
  mkdir -p "$S/mut" && cp -r "$VERIFY_DIR" "$S/mut/verification" && cp "$REPO_ROOT/pins.json" "$S/mut/pins.json" || die "cannot copy the verification tree"
  # Delete the bridge from every real call site (the helper's own file is left alone).
  python3 -I - "$S/mut/verification" <<'PY'
import pathlib, re, sys
pat = re.compile(r'\\?"\\?\$RQ_BRIDGE\\?" jobserver -- |"\$\{RQ_BRIDGE:-[^}]*\}" jobserver -- ')
n = 0
for f in pathlib.Path(sys.argv[1]).rglob('*.sh'):
    if f.name in ('runquota_bridge.sh', 'test_runquota_bridge.sh'):
        continue
    t = f.read_text()
    u, k = pat.subn('', t)
    if k:
        f.write_text(u); n += k
print('mutation removed %d bridge prefixes' % n)
PY
  VSRC="$S/mut/verification"
fi

# --- private daemon ----------------------------------------------------------------------------
export RUNQUOTA_SOCKET="$S/rq.sock" RUNQUOTA_ENDPOINT_SCOPE=private
runquotad --socket "$S/rq.sock" --cpu-milli $((BUDGET * 1000)) --memory-bytes 17179869184 \
  --no-write-stats --estimate-db "$S/est.db" --observation-db "$S/obs.db" --log-file "$S/rqd.log" \
  >"$S/rqd.out" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 100); do runquota status >/dev/null 2>&1 && break; sleep 0.1; done
runquota status >/dev/null 2>&1 || die "the private runquotad did not answer: $(cat "$S/rqd.log" "$S/rqd.out" 2>/dev/null | tail -3)"

# --- stubs and fixtures --------------------------------------------------------------------------
mkdir -p "$S/bin"
cat >"$S/bin/nix" <<'EOF'
#!/usr/bin/env bash
# test shim: `nix develop --command CMD...` runs CMD in the current environment.
[ "${1:-}" = develop ] && shift
[ "${1:-}" = --command ] && shift
exec "$@"
EOF
printf '#!/usr/bin/env bash\nexit 0\n' >"$S/bin/cmake"
chmod +x "$S/bin/nix" "$S/bin/cmake"
export PATH="$S/bin:$PATH"

FORK_ROOT="$S/fork"; mkdir -p "$FORK_ROOT"
for n in 1 2 3 4; do mkdir -p "$S/t$n/barretenberg/cpp"; done
write_graph "$S/t1/barretenberg/cpp/build-native" 0       # m3_build
mkdir -p "$S/t1/barretenberg/cpp/src/barretenberg/nodejs_module/node_modules"
write_graph "$S/t2/barretenberg/cpp/build-m6" 0           # m6_build
write_graph "$S/t3/barretenberg/cpp/build" 0              # m5_native_build
write_graph "$S/t4/barretenberg/cpp/build-wasm" 0         # _preset_build_inner.sh (preset "wasm")

# The real build functions, from the tree under test.
[ "$VSRC" = "$VERIFY_DIR" ] || . "$VSRC/lib.sh"
. "$VSRC/lib_avm_wasm.sh"; . "$VSRC/lib_bytecode_shift.sh"; . "$VSRC/lib_merkle_lmdb.sh"
FORK_ROOT="$S/fork"   # lib.sh pointed it at the real sibling checkout
export RQ_BRIDGE="$VSRC/runquota_bridge.sh"

# --- the sampler: peak number of concurrent jobs (exact command-line match) ----------------------
# Counts this run's jobs only: `sleep $RQB_SLEEP`, given as its third argument. It also keeps what a
# peak of one needs to be judged by (see the header), in <out>.json: how many of this run's jobs it
# saw, how far apart its looks were -- the longest gap, and the time spent in gaps longer than a job,
# when a whole job could start and end unseen -- and the daemon's account, polled every 0.1 s.
cat >"$S/sample.py" <<'EOF'
import json, os, subprocess, sys, threading, time
stop, out, marker = sys.argv[1], sys.argv[2], sys.argv[3]
want = b'sleep\x00' + marker.encode() + b'\x00'

def num(x):
    return x if isinstance(x, (int, float)) and not isinstance(x, bool) else None

daemon = {'polls': 0, 'poll_errors': 0, 'waiting_polls': 0, 'held_polls': 0, 'wide_polls': 0,
          'max_reserved_milli': None, 'grant_limit_milli': None,
          'pressure_gate_closed': False, 'max_pressure_some_avg10_pct': None}

def poll_daemon():
    while not os.path.exists(stop):
        try:
            r = subprocess.run(['runquota', 'status', '--json'], capture_output=True, timeout=10)
            d = json.loads(r.stdout)
            reserved = num((d.get('reserved') or {}).get('cpu_milli'))
            waiting = num(d.get('queued_leases'))
            limit = num(d.get('cpu_grant_limit_milli'))
            gate = ((d.get('admission_prediction') or {}).get('cpu_pressure') or {})
        except Exception:
            daemon['poll_errors'] += 1
        else:
            daemon['polls'] += 1
            if reserved is not None:
                daemon['max_reserved_milli'] = max(reserved, daemon['max_reserved_milli'] or 0)
                if waiting:   # leases waited: what the daemon had out is what it chose to grant
                    daemon['waiting_polls'] += 1
                    daemon['held_polls'] += reserved <= 1000
                    daemon['wide_polls'] += reserved >= 2000
            if limit is not None:
                daemon['grant_limit_milli'] = limit
            if gate.get('gate_closed') is True:
                daemon['pressure_gate_closed'] = True
            avg10 = num(gate.get('some_avg10_pct'))
            if avg10 is not None:
                daemon['max_pressure_some_avg10_pct'] = max(avg10, daemon['max_pressure_some_avg10_pct'] or 0)
        time.sleep(0.1)

poller = threading.Thread(target=poll_daemon, daemon=True)
poller.start()
job = float(marker)
peak, scans, max_gap, blind, first, last, seen = 0, 0, 0.0, 0.0, None, None, set()
while not os.path.exists(stop):
    now = time.monotonic()
    if last is None:
        first = now
    else:
        max_gap = max(max_gap, now - last)
        if now - last >= job:
            blind += now - last
    last = now
    n = 0
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                with open('/proc/%s/cmdline' % p, 'rb') as f:
                    if f.read() == want:
                        n += 1
                        seen.add(p)
            except OSError:
                pass
    peak = max(peak, n)
    scans += 1
    if scans == 1:
        open(out + '.ready', 'w').close()   # measure_peak starts the sessions only now
    time.sleep(0.005)
poller.join(timeout=12)
with open(out + '.json', 'w') as f:
    json.dump({'peak': peak, 'jobs': len(seen), 'scans': scans, 'max_gap_ms': round(max_gap * 1000),
               'blind_ms': round(blind * 1000), 'span_ms': round((last - first) * 1000),
               'job_ms': round(job * 1000), 'daemon': dict(daemon)}, f)
with open(out, 'w') as f:
    f.write(str(peak))
EOF

# The verdict on a peak of one (see the header): prints the kind -- ran, defect or starved -- then why,
# then the evidence, one line each.
cat >"$S/verdict.py" <<'EOF'
import json, sys
e = json.load(open(sys.argv[1]))
peak, jobs, gap, job_ms, d = e['peak'], e['jobs'], e['max_gap_ms'], e['job_ms'], e['daemon']
blind, span = e['blind_ms'], e['span_ms']
waiting, held, wide = d['waiting_polls'], d['held_polls'], d['wide_polls']
gate = ''
if d['pressure_gate_closed']:
    gate = '; its CPU-pressure gate was closed'
    if d['max_pressure_some_avg10_pct'] is not None:
        gate += ' at some avg10 = %.1f%%' % d['max_pressure_some_avg10_pct']
evidence = ("%d of this run's jobs seen in %d looks at /proc over %d ms, at most %d ms between two "
            "looks and %d ms in gaps longer than a job (%d ms); the daemon, read %d times (%d failed): "
            "at most %sm out at once of a %sm limit, leases waiting in %d reads, one slot or less out "
            "in %d of those, two or more in %d%s"
            % (jobs, e['scans'], span, gap, blind, job_ms, d['polls'], d['poll_errors'],
               d['max_reserved_milli'], d['grant_limit_milli'], waiting, held, wide, gate))
if peak >= 2:
    kind, why = 'ran', 'more than one job ran at once'
elif jobs == 0:
    kind, why = 'defect', ('no job of this run ran at all: the call sites finished without running '
                           'one, and a bridge that runs nothing meets any bound')
elif waiting and 2 * held > waiting:
    kind, why = 'starved', ('the private daemon held the run to one slot: in %d of the %d reads in '
                            'which leases were waiting it had one slot or less out%s. runquotad '
                            'narrows its grants on a loaded host, so this host could not show that '
                            'the bridge, rather than the daemon, keeps the jobs within the budget'
                            % (held, waiting, gate))
elif 2 * blind > span:
    kind, why = 'starved', ('the sampler was starved: for %d of the %d ms it ran, its looks at /proc '
                            'were further apart than a job lasts (%d ms), so jobs that overlapped '
                            'could have gone unseen' % (blind, span, job_ms))
elif waiting and 2 * wide > waiting:
    kind, why = 'defect', ('the daemon had two or more slots out in %d of the %d reads in which '
                           'leases were waiting, and still one job ran at a time: the call sites did '
                           'not run at the width they were granted' % (wide, waiting))
else:
    kind, why = 'defect', 'one job ran at a time, and nothing recorded shows that the host held it there'
print(kind)
print(why)
print(evidence)
EOF

# floor_verdict <label> : FLOOR_KIND, FLOOR_WHY and FLOOR_EVIDENCE for measure_peak <label>'s run.
# A verdict rather than an assertion, so that section 6 can control it.
floor_verdict() {
  local v
  v="$(python3 -I "$S/verdict.py" "$S/peak.$1.json" 2>&1)" \
    || v="defect"$'\n'"the sampler's record of the run could not be read"$'\n'"${v//$'\n'/ }"
  FLOOR_KIND="$(sed -n 1p <<<"$v")"
  FLOOR_WHY="$(sed -n 2p <<<"$v")"
  FLOOR_EVIDENCE="$(sed -n 3p <<<"$v")"
}

# measure_peak <label> : run the four real call sites at once, print the peak concurrent jobs. What
# the sampler recorded besides the peak is left in $S/peak.<label>.json. Returns STARVED_EXIT, having
# run nothing, if the sampler is still to look once after a minute, and 2 if it exited before it did.
measure_peak() {
  local label="$1" rc_total=0 pids=() sp
  rm -f "$S/stop" "$S/peak.$label" "$S/peak.$label.ready" "$S/peak.$label.json"
  python3 -I "$S/sample.py" "$S/stop" "$S/peak.$label" "$RQB_SLEEP" & sp=$!
  # The sessions start once the sampler is looking. On a loaded host the interpreter can take longer
  # to start than the sessions take to run, and a sampler that came late saw a run never overlap.
  for _ in $(seq 1200); do
    [ -e "$S/peak.$label.ready" ] && break
    kill -0 "$sp" 2>/dev/null || break
    sleep 0.05
  done
  if [ ! -e "$S/peak.$label.ready" ]; then
    kill -0 "$sp" 2>/dev/null || return 2
    kill "$sp" 2>/dev/null
    return "$STARVED_EXIT"
  fi
  m3_build "$S/t1" all & pids+=($!)
  m6_build "$S/t2" build-m6 all & pids+=($!)
  m5_native_build "$S/t3" all & pids+=($!)
  ( "$VSRC/wasm_host/_preset_build_inner.sh" "$S/t4" wasm all >"$S/t4.log" 2>&1 ) & pids+=($!)
  local p; for p in "${pids[@]}"; do wait "$p" || rc_total=$((rc_total + 1)); done
  : >"$S/stop"; wait "$sp"
  echo "$rc_total" >"$S/rc.$label"
  cat "$S/peak.$label"
}

# not_measured <status> <what> : measure_peak returned <status> for <what> instead of a peak.
not_measured() {
  [ "$1" = "$STARVED_EXIT" ] && starved_exit "$2 never started: the /proc sampler was still to look once after a minute"
  die "$2 never started: the /proc sampler exited before it looked once (status $1; its error is above)"
}

if [ "$MUTATE" = 1 ]; then
  peak="$(measure_peak mutated)" || not_measured $? "the mutated measurement"
  echo "mutated (bridge deleted from the real call sites): peak concurrent jobs = $peak, budget = $BUDGET"
  if [ "$peak" -gt "$BUDGET" ]; then echo "MUTATION KILLED"; exit 0; fi
  echo "MUTATION SURVIVED: the measurement does not depend on the bridge"; exit 1
fi

# =================================================================================================
echo "== 1. no ninja invocation in the verification tree is un-bridged (static) =="
# An executable line that runs ninja must carry the bridge, or be a read-only query (`-t`).
unbridged="$(cd "$VERIFY_DIR" && grep -rnE '(^|[^[:alnum:]_./-])ninja( |$)' --include='*.sh' . \
  | grep -vE '^[^:]*:[0-9]+:[[:space:]]*#' \
  | grep -vE 'jobserver -- ninja|ninja -t |ninja --version|assert_|note |pass |fail |echo |emit |command -v|printf|corpus_invocations|for tool in |^./runquota_bridge.sh|^./test_runquota_bridge.sh' || true)"
assert_eq "no executable ninja line lacks the bridge" "" "$unbridged"
n_sites="$(cd "$VERIFY_DIR" && grep -rE 'jobserver -- ninja' --include='*.sh' . | grep -vc 'test_runquota_bridge.sh')"
assert_eq "the bridge is present at all nine known sites (m3, m5, m6, vm2 prebuild, m14, cache x2, fork shell, preset inner)" 9 "$n_sites"

echo "== 2. four sessions, one budget =="
peak="$(measure_peak bridged)" || not_measured $? "the bridged measurement"
assert_eq "all four real call sites exited 0" 0 "$(cat "$S/rc.bridged")"
floor_verdict bridged
case "$FLOOR_KIND" in
  ran)     pass "the bridge let more than one job run (not met by running nothing)  [$peak >= 2]" ;;
  starved) note "DID NOT RUN: one job at a time, and the host held it there, not the bridge: $FLOOR_WHY"
           DID_NOT_RUN="section 2 ran one job at a time on a starved host: $FLOOR_WHY" ;;
  *)       fail "the bridge let more than one job run (not met by running nothing)  expected >= 2, got [$peak]: $FLOOR_WHY" ;;
esac
if [ "$peak" -le "$BUDGET" ]; then pass "peak concurrent jobs $peak <= budget $BUDGET"; else fail "peak concurrent jobs $peak exceeds budget $BUDGET"; fi
note "measured peak $peak of budget $BUDGET across $SESSIONS sessions x $EDGES edges"
note "recorded: $FLOOR_EVIDENCE"

echo "== 3. the escape hatch and its control =="
peak_off="$(RQ= measure_peak off)" || not_measured $? "the unbridged measurement"
assert_ge "RQ= turns the bridge off: the same sessions then exceed the budget" $((BUDGET + 1)) "$peak_off"

echo "== 4. exit status and probes =="
write_graph "$S/t2/barretenberg/cpp/build-bad" 1
m6_build "$S/t2" build-bad all; rc=$?
assert_true "a failing edge's status survives the bridge (m6_build returns non-zero)" test "$rc" -ne 0
assert_contains "and ninja's own status is recorded in the log" "### ninja_rc=1" "$(cat "$S/t2/m6-build-bad-build.log")"

# A runquota that predates the verb prints usage and exits 0 -- it must not be used.
mkdir -p "$S/old"; printf '#!/usr/bin/env bash\necho "usage: runquota ..."; exit 0\n' >"$S/old/runquota"; chmod +x "$S/old/runquota"
out="$(PATH="$S/old:$PATH" "$RQ_BRIDGE" jobserver -- echo ran)"
assert_eq "a runquota without the jobserver verb is not used; the command still runs" "ran" "$out"
assert_false "and the helper reports it inactive" env PATH="$S/old:$PATH" "$RQ_BRIDGE" active jobserver
assert_true "the real runquota is reported active" "$RQ_BRIDGE" active jobserver
out="$(RQ='env BRIDGED=yes' "$RQ_BRIDGE" jobserver -- sh -c 'echo ${BRIDGED:-no}')"
assert_eq "RQ=<prefix> replaces the prefix" yes "$out"
noprefix="$(PATH="$(dirname "$(command -v bash)"):$(dirname "$(command -v env)")" "$RQ_BRIDGE" jobserver -- echo plain 2>&1)"
assert_eq "with no runquota on PATH the command runs unchanged" plain "$noprefix"
"$RQ_BRIDGE" jobserver -- false; assert_eq "the command's exit status passes through the helper" 1 "$?"

echo "== 5. another run beside this one: only this run's jobs are counted =="
# Two runs of this gate at once are ordinary on a shared host: two checkouts, an agent session and a
# landing driver, or another repository's bridge test. The sampler counts jobs by command line, so it
# must count this run's and no other's. The other run here is this script again (--neighbour), which
# keeps EDGES of its own stand-ins running, unbridged, throughout the measurement: counted as this
# run's, they alone would put the peak over the budget.
NB="$S/neighbour"; mkdir -p "$NB"
nb_builds() { local b; b="$(cat "$NB/builds" 2>/dev/null)"; case "$b" in ''|*[!0-9]*) echo 0 ;; *) echo "$b" ;; esac; }
"$VERIFY_DIR/test_runquota_bridge.sh" --neighbour "$NB" >"$NB/log" 2>&1 & nb_pid=$!
for _ in $(seq 600); do
  [ "$(nb_builds)" -ge 1 ] && break   # it has run its jobs once, and is running them again
  kill -0 "$nb_pid" 2>/dev/null || break
  sleep 0.05
done
nb_before="$(nb_builds)"
peak_beside="$(measure_peak beside)" || not_measured $? "the measurement beside another run"
nb_after="$(nb_builds)"
: >"$NB/stop"; wait "$nb_pid"; nb_rc=$?
assert_eq "the other run ran and stopped cleanly" 0 "$nb_rc"
assert_ge "the other run kept its $EDGES jobs running throughout this measurement (builds started and finished during it)" 2 $((nb_after - nb_before))
if [ "$peak_beside" -le "$BUDGET" ]; then
  pass "with the other run's jobs beside it, this run's peak $peak_beside <= budget $BUDGET"
else
  fail "with the other run's jobs beside it, this run's peak $peak_beside exceeds budget $BUDGET: the other run's jobs were counted as this run's"
fi

echo "== 6. a starved host is told apart from a broken bridge =="
# The control for section 2's verdict. runquotad holds every lease to one slot while its CPU-pressure
# reading is high; on a host that reading is /proc/pressure/cpu, so a loaded host runs section 2 one
# job at a time. Here a second private daemon reads 95% from a file of this run's
# (--cpu-pressure-file), the same four call sites run against it on two-job graphs, and the verdict
# must be the host's doing -- the outcome a loaded host used to report as a bridge defect.
if runquotad --help 2>&1 | grep -q -- '--cpu-pressure-file'; then
  printf 'some avg10=95.00 avg60=95.00 avg300=95.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n' >"$S/pressure.high"
  runquotad --socket "$S/rq2.sock" --cpu-milli $((BUDGET * 1000)) --memory-bytes 17179869184 \
    --no-write-stats --estimate-db "$S/est2.db" --observation-db "$S/obs2.db" --log-file "$S/rqd2.log" \
    --cpu-pressure-file "$S/pressure.high" >"$S/rqd2.out" 2>&1 &
  DAEMON2_PID=$!
  for _ in $(seq 100); do RUNQUOTA_SOCKET="$S/rq2.sock" runquota status >/dev/null 2>&1 && break; sleep 0.1; done
  RUNQUOTA_SOCKET="$S/rq2.sock" runquota status >/dev/null 2>&1 \
    || die "the second private runquotad did not answer: $(cat "$S/rqd2.log" "$S/rqd2.out" 2>/dev/null | tail -3)"
  EDGES=2
  write_graph "$S/t1/barretenberg/cpp/build-native" 0
  write_graph "$S/t2/barretenberg/cpp/build-m6" 0
  write_graph "$S/t3/barretenberg/cpp/build" 0
  write_graph "$S/t4/barretenberg/cpp/build-wasm" 0
  peak_starved="$(RUNQUOTA_SOCKET="$S/rq2.sock" measure_peak starved)" \
    || not_measured $? "the measurement against the pressured daemon"
  floor_verdict starved
  assert_eq "a daemon reading 95% CPU pressure runs the four sessions one job at a time" 1 "$peak_starved"
  assert_eq "and the verdict on that run is the host's doing, not the bridge's" starved "$FLOOR_KIND"
  note "the verdict: $FLOOR_WHY"
  note "recorded: $FLOOR_EVIDENCE"
  stop_daemon "$DAEMON2_PID" "$S/rq2.sock"
else
  note "this runquotad has no --cpu-pressure-file, so a starved host cannot be staged and section 2's verdict is not controlled here"
fi

# A failure anywhere wins; otherwise a starved measurement is reported as such, never as a pass.
if [ -n "$DID_NOT_RUN" ] && [ "${_FAILURES:-0}" -eq 0 ]; then
  printf '%s: %d assertion(s), %d failure(s)\n' "$TEST_NAME" "$_ASSERTIONS" "$_FAILURES"
  starved_exit "$DID_NOT_RUN"
fi
finish
