#!/usr/bin/env bash
# verify_node_script_checks_are_gated — the Node-script regression tests in verification/ are RUN by
# the gates that own them, which this shows by running those gates; and every Node-script check in
# verification/ is run by something a gate reaches.
#
# WHO RUNS THE GATES. A gate is a recipe, run by hand or by CI, and this check proves that the gates
# run the tests, not that CI runs the gates. Of the three tests below, only the fast-call one is in a
# CI job today (verify-m17, in the node-host job); verify-replay-working-tree runs only by hand
# until a job runs it.
#
# WHY THIS IS A CHECK. Three red-then-green tests landed with their fixes, and afterwards nothing
# ran them:
#
#   test_l1_to_l2_message_read_refuses_by_name   replay/src/replay_execution.ts        verify-replay-working-tree
#   test_replay_driver_names_a_signal_death      replay/tools/runtime_crash_guard.mjs  verify-replay-working-tree
#   test_wasi_fast_call_gc_is_not_a_sigsegv      node-host/src/loader.ts               verify-m17
#   test_l1_to_l2_message_seed_decides_by_node   replay/src/l1_to_l2_message_seed.ts   verify-replay-working-tree
#
# and, added with the fix it guards (the hydration bound, 12 -> 64, 2026-12-19):
#
#   test_hydration_bound_lets_a_long_run_converge  replay/src/replay_execution.ts      verify-replay-working-tree
#
# and, added with the fix it guards (the replay's wall-clock budget, default 1200 s, 2026-12-20):
#
#   test_replay_budget_refuses_a_slow_run          replay/src/replay_budget.ts         verify-replay-working-tree
#
# and, added with the fix it guards (exact leaf indexes, 2026-12-20):
#
#   test_leaf_index_is_exact                       replay/src/leaf_index.ts            verify-replay-working-tree
#   test_historical_replay_guards                  tools/historical_replay.py          verify-replay-working-tree
#
# Every gate here runs its checks from a loop as `verification/<check>.sh`, and these three are
# `.mjs`, so no loop picked them up and no recipe named them. The third had a second gap on top of
# the first: it MEASURES only on an engine whose control arm crashes, and the dev shell's `node`
# (24) does not crash, so even a deliberate run inside the shell exited 77, NOT MEASURABLE. The
# engine the defect was measured on is nixpkgs' `nodejs_22` at this repository's flake.lock
# (22.23.2); the dev shell exports it as NODE22_PATH, off PATH so that `node` stays 24, and the
# test's recipe passes it as NODE_UNDER_TEST.
#
# THE FIRST VERSION OF THIS CHECK PROVED ONLY THAT NAMES APPEAR. It read the gates as text, so a gate
# that echoed a recipe's name, called it after `exit`, inside `if false` or with `--dry-run`, or
# swallowed its status with `|| true`, passed; review measured it green on 21 of 24 realistic
# regressions, the deletion of both invocation lines among them. The assertions are now about what
# the gates DO, and the text reading survives only as a diagnostic printed when one of them fails.
#
# WHAT IT ASSERTS
#   1. BEHAVIOUR. Both owning gates run on a scratch copy of the Justfile in which each gate's
#      `verification/"$check".sh` loop only records the check's name, and `node` (first on PATH,
#      and NODE22_PATH) is a fake that logs every call and exits as it is told:
#        a. every test passing: each gate exits 0 and runs each test it owns exactly once, as
#           `node verification/<test>.mjs`; the fast-call test with NODE_UNDER_TEST = NODE22_PATH
#           and core dumps off; and verify-m17's loop still runs this check;
#        b. any ONE owned test failing: its gate exits non-zero, so neither a recipe nor a gate
#           swallows it; every test failing: every test is still run, so nothing short-circuits;
#        c. the fast-call recipe given a 77 fails with "NOT MEASURED on" on Linux x86_64, and passes
#           with "not reproduced on this platform" anywhere else (the platform is faked both ways);
#           with no engine, or one that does not exist, it exits 2 and runs nothing;
#        d. the refusal recipe without replay/'s own install exits 2 and runs nothing.
#   2. The dev shell exports NODE22_PATH: a node in the nix store, v22, and not the `node` on PATH.
#   3. The REAL fast-call recipe, given the dev shell's own node 24, which does not crash, exits 77
#      with "NOT MEASURED on" on Linux x86_64 (0, "not reproduced on this platform", elsewhere), and
#      with NODE22_PATH unset exits 2. It never runs the measurement on node 22 itself: verify-m17
#      does, once, so the deliberate SIGSEGV happens once per run of the gate.
#   4. Every Node-script check under verification/ (the `.mjs` spellings verify_named_checks_exist
#      resolves, at any depth) is run, as the command of a line, by a recipe or check script that a
#      GATE reaches. Comments, echoes, strings, heredocs and `just --dry-run` do not count. A gate is
#      a milestone gate (`verify-m<N>`), a Live-Chain-Replay floor (`verify-l<N>`), a recipe a CI
#      workflow runs, or one declared in DECLARED_GATES below. Each owned test must be among the
#      files the scan saw.
# CONTROLS, so that a green run is not a check that cannot fail:
#   5. a probe plants an unnamed test, an echo-only one, one run only by a recipe no gate reaches and
#      one run only by a script nothing runs, and 4 must report all four, while three wired to a
#      gate must not be reported: one plainly, one after a `${#…}` expansion on the same line, and
#      one in a one-line `for` loop around a `while` loop;
#   6. five copies of the Justfile, each carrying one regression the first version passed (only the
#      invocation line deleted; a recipe dropped; `|| true` on a gate's call; `-@node`; a 77 that
#      passes), must each parse and must each be REPORTED by 1.
#
# NOT COVERED, SAID SO: run BY verify-m17, this check cannot see its own removal from verify-m17's
# list (1a sees it whenever anything else runs it). That needs a pin from outside the gate.
#
# Needs nix (the dev shell is resolved with `nix develop`, as use_devshell_node does), python3 and
# `just`, which the dev shell provides. No build, no network, no avm.wasm; writes only under
# ~/.cache, and runs no real test except the fast-call one on node 24, which does not crash.
#
# Run: just verify-node-script-checks-gated

TEST_NAME="verify_node_script_checks_are_gated"
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_nix
command -v python3 >/dev/null 2>&1 || die "python3 is required"
JUST="$(command -v just 2>/dev/null)" \
  || die "just is required: run this as \`just verify-node-script-checks-gated\` in this repository's dev shell"

WASI_RECIPE="verify-node-wasi-fast-call-gc"

# `~/.cache`, never `$TMPDIR`, for verify_named_checks_exist's reason: a quota-limited tmpfs.
SCRATCH_ROOT="${HOME}/.cache/aztec-node-script-checks"
mkdir -p "$SCRATCH_ROOT" || die "could not create $SCRATCH_ROOT"
SCRATCH="$(mktemp -d "$SCRATCH_ROOT/run.XXXXXX")" || die "no scratch under $SCRATCH_ROOT"
trap 'rm -rf "$SCRATCH"' EXIT INT TERM HUP

GATES_PY="$SCRATCH/gates.py"
cat >"$GATES_PY" <<'PY'
import json, os, re, resource, shlex, shutil, subprocess, sys
from collections import defaultdict, deque

JUST, REPO, MODE, ARGS = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]

# Each Node-script regression test this check owns, the recipe that runs it, and the gate that runs
# the recipe.
OWNED = [
    ("test_l1_to_l2_message_read_refuses_by_name", "verify-l2-l1-to-l2-refusal", "verify-replay-working-tree"),
    ("test_replay_driver_names_a_signal_death", "verify-l2-signal-death", "verify-replay-working-tree"),
    ("test_wasi_fast_call_gc_is_not_a_sigsegv", "verify-node-wasi-fast-call-gc", "verify-m17"),
    ("test_hydration_bound_lets_a_long_run_converge", "verify-l2-hydration-bound", "verify-replay-working-tree"),
    ("test_replay_budget_refuses_a_slow_run", "verify-l2-replay-budget", "verify-replay-working-tree"),
    ("test_leaf_index_is_exact", "verify-l2-leaf-index", "verify-replay-working-tree"),
    ("test_historical_replay_guards", "verify-historical-guards", "verify-replay-working-tree"),
    ("test_l1_to_l2_message_seed_decides_by_node", "verify-l2-l1-to-l2-seed", "verify-replay-working-tree"),
]
REFUSAL_TEST, REFUSAL_RECIPE, REPLAY_GATE = OWNED[0]
SIGNAL_TEST, SIGNAL_RECIPE, _ = OWNED[1]
WASI_TEST, WASI_RECIPE, SELF_GATE = OWNED[2]
GATES_UNDER_TEST = [SELF_GATE, REPLAY_GATE]
SELF = "verify_node_script_checks_are_gated"
SH_LOOP = 'verification/"$check".sh || rc=1'
# Gates besides `verify-m<N>`, `verify-l<N>` and what a CI workflow runs, each with its reason.
DECLARED_GATES = {
    REPLAY_GATE: "the working tree's replay/ regression tests, which are not a floor (Justfile)",
}

SINKS = []
def emit(kind, msg):
    line = f"{kind} {msg}"
    if SINKS:
        SINKS[-1].append(line)
    else:
        print(line, flush=True)
def ok(m): emit("OK", m)
def missing(m): emit("MISSING", m)
def note(m): emit("NOTE", m)
def tail(out, n=2):
    lines = [l.strip() for l in out.strip().splitlines() if l.strip()]
    return " / ".join(lines[-n:])[:300] or "(no output)"

def just(args, **kw):
    return subprocess.run([JUST] + args, capture_output=True, text=True, **kw)

def parses(jf):
    r = just(["--justfile", jf, "--summary"])
    return r.returncode == 0, (r.stderr or r.stdout).strip()

def dump(jf):
    r = just(["--justfile", jf, "--dump", "--dump-format", "json"])
    if r.returncode != 0:
        return None, r.stderr.strip()
    return json.loads(r.stdout), ""

def block(lines, name):
    """(first, last) line of recipe <name>: its header through its last indented body line."""
    hdr = re.compile(re.escape(name) + r"(?=[\s:])")
    for i, l in enumerate(lines):
        if hdr.match(l) and not re.match(re.escape(name) + r"\s*:=", l):
            end = i
            for j in range(i + 1, len(lines)):
                if lines[j].strip() == "":
                    continue
                if not lines[j][0].isspace():
                    break
                end = j
            return i, end
    return None

# --------------------------------------------------------------------------------------------------
# 1. BEHAVIOUR
# --------------------------------------------------------------------------------------------------
FAKE_NODE = r"""#!/bin/sh
# A fake node: it logs the call and exits as it is told. It never runs JavaScript.
{
  printf 'CALL\n'
  for a in "$@"; do printf 'ARG\t%s\n' "$a"; done
  printf 'NUT\t%s\n' "${NODE_UNDER_TEST-<unset>}"
  printf 'CORE\t%s\n' "$(ulimit -c)"
  printf 'END\n'
} >>"$FAKE_NODE_LOG"
st=0
case "${FAKE_NODE_FAIL:-}" in
  '') ;;
  ALL) st="${FAKE_NODE_STATUS:-1}" ;;
  *) for a in "$@"; do
       case "$a" in */"$FAKE_NODE_FAIL".mjs|"$FAKE_NODE_FAIL".mjs) st="${FAKE_NODE_STATUS:-1}" ;; esac
     done ;;
esac
exit "$st"
"""
FAKE_UNAME = r"""#!/bin/sh
case "${1:-}" in
  -m) printf '%s\n' "$FAKE_UNAME_M" ;;
  *) printf '%s\n' "$FAKE_UNAME_S" ;;
esac
"""
NON_EXECUTING_NODE = {"-c", "--check", "-e", "--eval", "-p", "--print", "-h", "--help",
                      "-v", "--version", "-i", "--interactive"}

def isolate(text):
    """The copy's gates record their .sh checks instead of running them."""
    lines, counts = text.split("\n"), {}
    for g in GATES_UNDER_TEST:
        b = block(lines, g)
        if b is None:
            continue
        n = 0
        for i in range(b[0] + 1, b[1] + 1):
            if lines[i].strip() == SH_LOOP:
                ind = lines[i][: len(lines[i]) - len(lines[i].lstrip())]
                lines[i] = ind + 'echo "$check" >>"$GATE_SH_LOG"'
                n += 1
        counts[g] = n
    return "\n".join(lines), counts

def prepare(S, text):
    if os.path.exists(S):
        shutil.rmtree(S)
    for d in ("bin", "plat", "replay/node_modules/@aztec-labs"):
        os.makedirs(os.path.join(S, d))
    iso, counts = isolate(text)
    with open(f"{S}/Justfile", "w", encoding="utf-8") as f:
        f.write(iso)
    for p, body in ((f"{S}/bin/node", FAKE_NODE), (f"{S}/plat/uname", FAKE_UNAME)):
        with open(p, "w", encoding="utf-8") as f:
            f.write(body)
        os.chmod(p, 0o755)
    return counts

def core_limit_up():
    # A recipe that leaves core dumps on must be visible here, so start at the hard limit.
    soft, hard = resource.getrlimit(resource.RLIMIT_CORE)
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (hard, hard))
    except (ValueError, OSError):
        pass

def calls(path):
    out, cur = [], None
    for line in open(path, encoding="utf-8", errors="replace").read().split("\n"):
        if line == "CALL":
            cur = {"args": [], "nut": None, "core": None}
        elif cur is not None and line.startswith("ARG\t"):
            cur["args"].append(line[4:])
        elif cur is not None and line.startswith("NUT\t"):
            cur["nut"] = line[4:]
        elif cur is not None and line.startswith("CORE\t"):
            cur["core"] = line[5:]
        elif line == "END" and cur is not None:
            out.append(cur)
            cur = None
    return out

def script_of(args):
    if any(a in NON_EXECUTING_NODE for a in args):
        return None
    skip = False
    for a in args:
        if skip:
            skip = False
            continue
        if a in ("-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file",
                 "--input-type", "-C", "--conditions"):
            skip = True
            continue
        if not a.startswith("-"):
            return a
    return None

def ran(cs, test):
    want = f"verification/{test}.mjs"
    return [c for c in cs if (script_of(c["args"]) or "") == want
            or (script_of(c["args"]) or "").endswith("/" + want)]

def run(S, target, fail=None, status=1, plat=None, engine="fake"):
    for f in ("node.log", "sh.log"):
        open(f"{S}/{f}", "w").close()
    env = {k: v for k, v in os.environ.items()
           if k not in ("NODE_UNDER_TEST", "NODE22_PATH", "FAKE_NODE_FAIL", "FAKE_NODE_STATUS")}
    env["PATH"] = f"{S}/plat:{S}/bin:" + env.get("PATH", "")
    env["FAKE_NODE_LOG"], env["GATE_SH_LOG"] = f"{S}/node.log", f"{S}/sh.log"
    u = os.uname()
    env["FAKE_UNAME_S"], env["FAKE_UNAME_M"] = plat or (u.sysname, u.machine)
    if engine == "fake":
        env["NODE22_PATH"] = f"{S}/bin/node"
    elif engine is not None:
        env["NODE22_PATH"] = engine
    if fail:
        env["FAKE_NODE_FAIL"], env["FAKE_NODE_STATUS"] = fail, str(status)
    try:
        r = subprocess.run([JUST, "--justfile", f"{S}/Justfile", target], cwd=S, env=env,
                           capture_output=True, text=True, timeout=120, preexec_fn=core_limit_up)
        rc, out = r.returncode, r.stdout + r.stderr
    except subprocess.TimeoutExpired:
        rc, out = "a timeout", ""
    sh = open(f"{S}/sh.log", encoding="utf-8").read().split()
    return rc, out, calls(f"{S}/node.log"), sh

def failed(rc):
    return rc not in (0, "a timeout")

def behave(text, S):
    counts = prepare(S, text)
    good, err = parses(f"{S}/Justfile")
    if not good:
        missing(f"the Justfile does not parse, so no gate could be run: {err}")
        return
    d, err = dump(f"{S}/Justfile")
    recipes = d["recipes"]
    for g in GATES_UNDER_TEST:
        if g not in recipes:
            missing(f"gate {g} does not exist")
            continue
        deps = [x["recipe"] for x in recipes[g]["dependencies"]]
        if deps:
            missing(f"gate {g} depends on {', '.join(deps)}: the owning gates run no fixture or build first")
        else:
            ok(f"gate {g} depends on no other recipe, so the copy runs exactly its body")
    if counts.get(SELF_GATE) == 1:
        ok(f"the copy's {SELF_GATE} records its .sh checks instead of running them")
    else:
        missing(f"the copy's {SELF_GATE} has no single `{SH_LOOP}` line to isolate ({counts.get(SELF_GATE)})")
    for g in GATES_UNDER_TEST:
        if g not in recipes:
            continue
        mine = [t for t, _, gate in OWNED if gate == g]
        rc, out, cs, sh = run(S, g)
        if rc == 0:
            ok(f"{g} exits 0 when every test it owns passes")
        else:
            missing(f"{g} exits {rc} when every test it owns passes: {tail(out)}")
        for t in mine:
            n = len(ran(cs, t))
            if n == 1:
                ok(f"{g} runs {t} exactly once, as node verification/{t}.mjs")
            elif n == 0:
                missing(f"{g} does not run {t}: no `node verification/{t}.mjs` reached the fake node")
            else:
                missing(f"{g} runs {t} {n} times in one run")
        if g == SELF_GATE:
            if SELF in sh:
                ok(f"{g}'s loop still runs {SELF}")
            else:
                missing(f"{g}'s loop no longer runs {SELF}")
            w = ran(cs, WASI_TEST)
            if w:
                nut, core = w[0]["nut"], w[0]["core"]
                if nut == f"{S}/bin/node":
                    ok(f"…{WASI_TEST} gets NODE_UNDER_TEST = NODE22_PATH")
                else:
                    missing(f"…{WASI_TEST} gets NODE_UNDER_TEST = {nut}, not NODE22_PATH")
                if core == "0":
                    ok("…with core dumps off")
                else:
                    missing(f"…with core dumps ON (ulimit -c {core}): its deliberate SIGSEGV can leave a core file in the checkout")
        for t in mine:
            rc, out, cs, sh = run(S, g, fail=t)
            if failed(rc):
                ok(f"a failure of {t} alone fails {g} (exit {rc})")
            else:
                missing(f"{g} exits {rc} although {t} alone failed: a recipe or the gate swallows the failure")
        rc, out, cs, sh = run(S, g, fail="ALL")
        skipped = [t for t in mine if not ran(cs, t)]
        if failed(rc) and not skipped:
            ok(f"with every test failing {g} still runs each of them, and fails")
        else:
            missing(f"with every test failing {g} exits {rc} and skips {', '.join(skipped) or 'none'}")
    if WASI_RECIPE in recipes and SELF_GATE in recipes:
        rc, out, cs, _ = run(S, SELF_GATE, fail=WASI_TEST, status=77, plat=("Linux", "x86_64"))
        if failed(rc) and "NOT MEASURED on" in out:
            ok(f"on Linux x86_64 a 77 from {WASI_TEST} fails {SELF_GATE}, saying NOT MEASURED")
        else:
            missing(f"on Linux x86_64 a 77 from {WASI_TEST} does not fail {SELF_GATE} as NOT MEASURED (exit {rc}): {tail(out)}")
        rc, out, cs, _ = run(S, WASI_RECIPE, fail=WASI_TEST, status=77, plat=("Darwin", "arm64"))
        if rc == 0 and "not reproduced on this platform" in out:
            ok(f"elsewhere (Darwin arm64) a 77 passes, saying not reproduced on this platform")
        else:
            missing(f"on Darwin arm64 a 77 is not reported as not reproduced on this platform (exit {rc}): {tail(out)}")
        for label, engine in (("unset", None), ("pointing at nothing", f"{S}/no-such-node")):
            rc, out, cs, _ = run(S, WASI_RECIPE, engine=engine)
            if rc == 2 and not ran(cs, WASI_TEST):
                ok(f"with NODE22_PATH {label} {WASI_RECIPE} exits 2 and runs nothing")
            else:
                missing(f"with NODE22_PATH {label} {WASI_RECIPE} exits {rc} and runs the test {len(ran(cs, WASI_TEST))} time(s)")
    if REFUSAL_RECIPE in recipes:
        shutil.move(f"{S}/replay/node_modules", f"{S}/replay/node_modules.off")
        rc, out, cs, _ = run(S, REFUSAL_RECIPE)
        shutil.move(f"{S}/replay/node_modules.off", f"{S}/replay/node_modules")
        if rc == 2 and not ran(cs, REFUSAL_TEST) and "npm ci" in out:
            ok(f"without replay/'s own install {REFUSAL_RECIPE} exits 2, names the remedy and runs nothing")
        else:
            missing(f"without replay/'s own install {REFUSAL_RECIPE} exits {rc} and runs the test {len(ran(cs, REFUSAL_TEST))} time(s)")

def show(jf, recipe):
    r = just(["--justfile", jf, "--show", recipe])
    if r.returncode == 0:
        return [l for l in r.stdout.splitlines() if not l.lstrip().startswith("#")], None
    err = r.stderr.strip()
    return None, ("missing" if "does not contain recipe" in err else err)

def diagnose(jf):
    """The gates read as text: a diagnostic beside 1, never an assertion."""
    good, err = parses(jf)
    if not good:
        note(f"the Justfile does not parse: {err}")
        return
    for t, r, g in OWNED:
        body, err = show(jf, r)
        if err == "missing":
            note(f"recipe {r} (for {t}) does not exist")
        elif any(f"verification/{t}.mjs" in l for l in body or []):
            note(f"recipe {r} names verification/{t}.mjs")
        else:
            note(f"recipe {r} does not name verification/{t}.mjs")
        body, err = show(jf, g)
        word = re.compile(r"(?<![\w-])" + re.escape(r) + r"(?![\w-])")
        lines = [l.strip() for l in body or [] if word.search(l)]
        note(f"gate {g} names {r} on {len(lines)} line(s): {' | '.join(lines)[:200]}")

# --------------------------------------------------------------------------------------------------
# 4. THE SCAN: is every Node-script check run by something a gate reaches?
# --------------------------------------------------------------------------------------------------
CHECK_MJS = re.compile(r"(?:verify|test|e2e|smoke)_[A-Za-z0-9_]+\.mjs$")
KEYWORDS = {"then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "exec", "command",
            "builtin", "time", "nohup", "setsid", "nice"}
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
FOR = re.compile(r"^\s*for\s+([A-Za-z_]\w*)\s+in\s+([^;]*?)\s*(?:;\s*do\b(.*))?$")
HEREDOC = re.compile(r"(?<!<)<<-?(?!<)\s*(['\"]?)([A-Za-z_]\w*)\1")
JUST_NONRUN = {"--dry-run", "-n", "--show", "-s", "--list", "-l", "--summary", "--dump",
               "--evaluate", "--help", "-h", "--choose", "--fmt", "--check", "--variables",
               "--edit", "-e", "--init", "--groups", "--usage", "--version", "-V", "--man",
               "--completions"}
JUST_TAKES_ARG = {"--justfile", "-f", "--working-directory", "-d", "--shell", "--shell-arg",
                  "--color", "--dump-format", "--chooser", "--dotenv-filename", "--dotenv-path",
                  "-E", "--command", "-c", "--tempdir"}

def render(frags):
    out = []
    for f in frags:
        if isinstance(f, str):
            out.append(f)
            continue
        e = f[0] if f else None
        if e and e[0] == "call" and e[1] == "just_executable":
            out.append("JUST_EXECUTABLE")
        elif e and e[0] == "call" and e[1] == "justfile":
            out.append("JUSTFILE")
        else:
            out.append("INTERPOLATION")
    return "".join(out)

def quoted_at(line, pos):
    q = None
    for i, c in enumerate(line[:pos]):
        if q == "'":
            if c == "'":
                q = None
        elif q == '"':
            if c == '"' and line[i - 1] != "\\":
                q = None
        elif c in "'\"":
            q = c
    return q is not None

def logical_lines(lines):
    """Continuations joined, heredoc bodies and comment-only lines dropped."""
    out, buf, heredoc = [], "", None
    for raw in lines:
        if heredoc is not None:
            if raw.strip() == heredoc:
                heredoc = None
            continue
        line = (buf + " " + raw.lstrip()) if buf else raw
        if line.rstrip().endswith("\\") and not line.rstrip().endswith("\\\\"):
            buf = line.rstrip()[:-1]
            continue
        buf = ""
        if line.lstrip().startswith("#"):
            continue
        m = HEREDOC.search(line)
        if m and not quoted_at(line, m.start()):
            heredoc = m.group(2)
        out.append(line)
    return out

def segments(line):
    """The simple commands of one logical line: split at ; & | ( ) { }, with $( ... ) as commands
    of their own, quotes respected, and an unquoted # ending the line."""
    segs, ctx, bufs, i = [], ["C"], [[]], 0
    def flush():
        s = "".join(bufs[-1]).strip()
        if s:
            segs.append(s)
        bufs[-1] = []
    while i < len(line):
        c, top = line[i], ctx[-1]
        if top == "S":
            bufs[-1].append(c)
            if c == "'":
                ctx.pop()
            i += 1
            continue
        if top == "D":
            if c == "\\" and i + 1 < len(line):
                bufs[-1].append(line[i:i + 2]); i += 2; continue
            if line.startswith("$(", i):
                ctx.append("C"); bufs.append([]); i += 2; continue
            bufs[-1].append(c)
            if c == '"':
                ctx.pop()
            i += 1
            continue
        if c == "\\" and i + 1 < len(line):
            bufs[-1].append(line[i:i + 2]); i += 2; continue
        if c == "'":
            ctx.append("S"); bufs[-1].append(c); i += 1; continue
        if c == '"':
            ctx.append("D"); bufs[-1].append(c); i += 1; continue
        if line.startswith("${", i):
            # A parameter expansion is one word: its braces split nothing and its # starts no comment.
            depth, k = 0, i + 1
            while k < len(line):
                depth += {"{": 1, "}": -1}.get(line[k], 0)
                if depth == 0:
                    break
                k += 1
            bufs[-1].append(line[i:k + 1]); i = k + 1; continue
        if line.startswith("$(", i):
            ctx.append("C"); bufs.append([]); i += 2; continue
        if c == ")" and len(bufs) > 1:
            flush(); bufs.pop(); ctx.pop(); i += 1; continue
        if c == "#" and (not bufs[-1] or bufs[-1][-1].isspace()):
            break
        if c in ";&|(){}":
            flush(); i += 1; continue
        bufs[-1].append(c)
        i += 1
    while bufs:
        s = "".join(bufs.pop()).strip()
        if s:
            segs.append(s)
    return segs

def strip_prefix(words):
    while words:
        w = words[0]
        if w in KEYWORDS or ASSIGN.match(w):
            words = words[1:]
            continue
        if w == "env":
            words = words[1:]
            while words and (words[0].startswith("-") or ASSIGN.match(words[0])):
                opt = words.pop(0)
                if opt in ("-u", "--unset", "-C", "--chdir", "-S") and words:
                    words.pop(0)
            continue
        if w == "timeout":
            words = words[1:]
            while words and words[0].startswith("-"):
                opt = words.pop(0)
                if opt in ("-k", "--kill-after", "-s", "--signal") and words:
                    words.pop(0)
            words = words[1:]
            continue
        if w == "stdbuf":
            words = words[1:]
            while words and words[0].startswith("-"):
                words.pop(0)
            continue
        break
    return words

def just_target(args):
    i = 0
    while i < len(args):
        a = args[i]
        if a in JUST_NONRUN:
            return None
        if a in JUST_TAKES_ARG:
            i += 2
            continue
        if a == "--set":
            i += 3
            continue
        if a.startswith("-"):
            i += 1
            continue
        return a
    return None

def classify(seg):
    try:
        words = shlex.split(seg, posix=True)
    except ValueError:
        return []
    words = strip_prefix(words)
    if not words:
        return []
    w = words[0]
    if w == "node" or w.endswith("/node") or re.match(r"^\$\{?NODE", w):
        s = script_of(words[1:])
        return [("node", s)] if s else []
    if w in ("JUST_EXECUTABLE", "just") or w.endswith("/just"):
        r = just_target(words[1:])
        return [("just", r)] if r else []
    if w in (".", "source") and len(words) > 1:
        return [("sh", words[1])]
    if w in ("bash", "sh") and len(words) > 1 and words[1].endswith(".sh"):
        return [("sh", words[1])]
    if w.endswith(".sh"):
        return [("sh", w)]
    return []

def expand(val, loops):
    vals = [val]
    for var, items in reversed(loops):
        if var is None:
            continue
        ref = re.compile(r"\$\{" + var + r"\}|\$" + var + r"(?![A-Za-z0-9_])")
        new = []
        for v in vals:
            if ref.search(v):
                new.extend(ref.sub(lambda _m, it=it: it, v) for it in items)
            else:
                new.append(v)
        vals = new
    return vals

def events(lines):
    """(kind, value) for each command that runs something. A `for` loop's variable is expanded over
    its literal items; a `while`/`until` loop is pushed too, so that its `done` closes it and not
    an enclosing `for`."""
    loops = []
    for line in logical_lines(lines):
        m = FOR.match(line)
        if m:
            try:
                items = shlex.split(m.group(2))
            except ValueError:
                items = []
            loops.append((m.group(1), items))
            if not (m.group(3) or "").strip():
                continue
            line = m.group(3)  # a one-line loop: its body follows `do` on the same line
        for seg in segments(line):
            words = seg.split(None, 1)
            first = words[0] if words else ""
            if first in ("while", "until"):
                loops.append((None, []))
            if first == "done":
                if loops:
                    loops.pop()
                continue
            for kind, val in classify(seg):
                for v in expand(val, loops):
                    yield kind, v

def scan(jf, extra):
    """-> (lines, scanned names). Every check .mjs: who runs it, and whether a gate reaches that."""
    lines = []
    SINKS.append(lines)
    try:
        d, err = dump(jf)
        if d is None:
            missing(f"the Justfile does not parse, so nothing can be shown to be run: {err}")
            return lines, set()
        recipes = d["recipes"]
        roots = [os.path.join(REPO, "verification")] + ([extra] if extra else [])
        sh_files, mjs = {}, {}
        for root in roots:
            for dirpath, dirs, files in os.walk(root):
                dirs[:] = sorted(x for x in dirs if x not in ("node_modules", "dist"))
                for f in sorted(files):
                    p = os.path.join(dirpath, f)
                    if f.endswith(".sh"):
                        sh_files.setdefault(f, p)
                    elif CHECK_MJS.match(f):
                        mjs.setdefault(f, p)
        edges, runs, texts = defaultdict(set), defaultdict(set), []
        def add(node, kind, val):
            b = os.path.basename(val)
            if kind == "node":
                runs[node].add(b)
            elif kind == "just" and val in recipes:
                edges[node].add("R:" + val)
            elif kind == "sh" and b in sh_files:
                edges[node].add("S:" + b)
        for name, r in recipes.items():
            node = "R:" + name
            for dep in r["dependencies"]:
                edges[node].add("R:" + dep["recipe"])
            body = [render(fr) for fr in r["body"]]
            if r["shebang"]:
                body = body[1:]
            else:
                body = [re.sub(r"^(\s*)[@-]+", r"\1", l) for l in body]
            texts.append("\n".join(body))
            for kind, val in events(body):
                add(node, kind, val)
        for b, p in sh_files.items():
            body = open(p, encoding="utf-8", errors="replace").read().split("\n")
            texts.append("\n".join(body))
            for kind, val in events(body[1:] if body and body[0].startswith("#!") else body):
                add("S:" + b, kind, val)
        ci = set()
        wf = os.path.join(REPO, ".github", "workflows")
        for f in sorted(os.listdir(wf)) if os.path.isdir(wf) else []:
            for line in open(os.path.join(wf, f), encoding="utf-8", errors="replace"):
                if line.lstrip().startswith("#"):
                    continue
                for m in re.finditer(r"\bjust\s+([A-Za-z][\w-]*)", line):
                    if m.group(1) in recipes:
                        ci.add(m.group(1))
        gates = {n for n in recipes if re.fullmatch(r"verify-(?:m|l)\d+", n)} | ci
        for g, why in DECLARED_GATES.items():
            if g in recipes:
                gates.add(g)
            else:
                missing(f"declared gate {g} ({why}) does not exist")
        reach, q = {}, deque()
        for g in sorted(gates):
            reach["R:" + g] = g
            q.append("R:" + g)
        while q:
            n = q.popleft()
            for m in sorted(edges.get(n, ())):
                if m not in reach:
                    reach[m] = reach[n]
                    q.append(m)
        pretty = lambda n: ("recipe " if n.startswith("R:") else "script ") + n[2:]
        for b in sorted(mjs):
            runners = sorted(n for n in runs if b in runs[n])
            reached = [n for n in runners if n in reach]
            if reached:
                ok(f"{b} is run by {pretty(reached[0])}, which gate {reach[reached[0]]} reaches")
            elif runners:
                missing(f"{b} is run only by {', '.join(pretty(n) for n in runners)}, which no gate reaches")
            else:
                named = any(b in t for t in texts)
                missing(f"{b} is run by nothing: no recipe or check script has `node …/{b}` as a command"
                        + (" (it is only named: echoed, quoted or commented)" if named else ""))
        return lines, set(mjs)
    finally:
        SINKS.pop()

def owned_scanned(scanned):
    for t, _, _ in OWNED:
        if f"{t}.mjs" in scanned:
            ok(f"the scan saw {t}.mjs, so it is not passing over nothing")
        else:
            missing(f"the scan did not see {t}.mjs")

def probe(jf, P):
    pfx = "te" + "st"
    names = {k: f"{pfx}_{k}_probe"
             for k in ("unnamed", "echo_only", "gateless", "orphan", "wired", "param", "loop")}
    os.makedirs(P)
    for n in names.values():
        with open(f"{P}/{n}.mjs", "w", encoding="utf-8") as f:
            f.write("// a probe planted by verify_node_script_checks_are_gated; never run\n")
    with open(f"{P}/orphan_probe_runner.sh", "w", encoding="utf-8") as f:
        f.write(f'#!/usr/bin/env bash\nnode "$VERIFY_DIR/{names["orphan"]}.mjs"\n')
    e, w, g, pp = names["echo_only"], names["wired"], names["gateless"], names["param"]
    extra = f"""
probe-echo-only:
    echo node verification/{e}.mjs
    true # node verification/{e}.mjs
    msg="node verification/{e}.mjs"; printf '%s\\n' "$msg"

probe-wired:
    @node verification/{w}.mjs

probe-gateless:
    @node verification/{g}.mjs

probe-shell-forms:
    #!/usr/bin/env bash
    arr=(a b); n=${{#arr[@]}}; [ "$n" -eq 2 ] && node verification/{pp}.mjs
    for t in loop; do while false; do :; done; node "verification/{pfx}_${{t}}_probe.mjs"; done

verify-m9999:
    @"{{{{just_executable()}}}}" --justfile "{{{{justfile()}}}}" probe-echo-only
    @"{{{{just_executable()}}}}" --justfile "{{{{justfile()}}}}" --dry-run probe-gateless
    @"{{{{just_executable()}}}}" --justfile "{{{{justfile()}}}}" probe-wired
    @"{{{{just_executable()}}}}" --justfile "{{{{justfile()}}}}" probe-shell-forms
"""
    pj = f"{P}/Justfile"
    with open(pj, "w", encoding="utf-8") as f:
        f.write(open(jf, encoding="utf-8").read() + extra)
    lines, scanned = scan(pj, P)
    def expect(key, kind, frag, what):
        hit = [l for l in lines if l.startswith(kind + " " + names[key] + ".mjs") and frag in l]
        if hit:
            ok(f"the probe's {what} is {'reported' if kind == 'MISSING' else 'NOT reported'}: {hit[0].split(' ', 1)[1]}")
        else:
            mine = [l for l in lines if names[key] in l]
            missing(f"the probe's {what} is not {'reported' if kind == 'MISSING' else 'passed'} ({' | '.join(mine) or 'not scanned'})")
    expect("unnamed", "MISSING", "run by nothing", "test that nothing names")
    expect("echo_only", "MISSING", "only named", "test that a gate's recipe only echoes, comments and quotes")
    expect("gateless", "MISSING", "recipe probe-gateless, which no gate reaches", "test run only by a recipe no gate reaches (or reaches with --dry-run)")
    expect("orphan", "MISSING", "script orphan_probe_runner.sh, which no gate reaches", "test run only by a script nothing runs")
    expect("wired", "OK", "which gate verify-m9999 reaches", "test wired to a gate")
    expect("param", "OK", "which gate verify-m9999 reaches",
           "test run after a ${#…} expansion on the same line, which is not a comment,")
    expect("loop", "OK", "which gate verify-m9999 reaches",
           "test run by a one-line for loop around a while loop, whose done closes only the while,")

# --------------------------------------------------------------------------------------------------
# 6. CONTROLS: regressions the first version passed must each be reported by 1.
# --------------------------------------------------------------------------------------------------
CONTROLS = [
    ("only the fast-call recipe's invocation line deleted from verify-m17", "unwire",
     f"{SELF_GATE} does not run {WASI_TEST}"),
    (f"{SIGNAL_RECIPE}'s definition renamed away", "drop",
     f"{REPLAY_GATE} does not run {SIGNAL_TEST}"),
    (f"`|| true` on {REPLAY_GATE}'s call", "or-true",
     f"{REPLAY_GATE} exits 0 although {REFUSAL_TEST} alone failed"),
    (f"`-@node` in {SIGNAL_RECIPE}", "ignore-error",
     f"{REPLAY_GATE} exits 0 although {SIGNAL_TEST} alone failed"),
    (f"a 77 that passes in {WASI_RECIPE}", "77-passes",
     f"on Linux x86_64 a 77 from {WASI_TEST} does not fail {SELF_GATE}"),
]

def control_mutate(text, kind):
    lines, hits = text.split("\n"), []
    def within(name, pred):
        b = block(lines, name)
        return [i for i in range(b[0], b[1] + 1) if pred(lines[i])] if b else []
    if kind == "unwire":
        hits = within(SELF_GATE, lambda l: "--justfile" in l and WASI_RECIPE in l
                      and not l.lstrip().startswith("#"))
        for i in reversed(hits):
            del lines[i]
    elif kind == "drop":
        b = block(lines, SIGNAL_RECIPE)
        hits = [b[0]] if b else []
        for i in hits:
            lines[i] = lines[i].replace(SIGNAL_RECIPE, SIGNAL_RECIPE + "-gone", 1)
    elif kind == "or-true":
        hits = within(REPLAY_GATE, lambda l: "--justfile" in l and "|| rc=1" in l)
        for i in hits:
            lines[i] = lines[i].replace("|| rc=1", "|| true")
    elif kind == "ignore-error":
        hits = within(SIGNAL_RECIPE, lambda l: l.strip().startswith("@node "))
        for i in hits:
            lines[i] = lines[i].replace("@node ", "-@node ", 1)
    elif kind == "77-passes":
        hits = within(WASI_RECIPE, lambda l: l.strip() == 'exit "$st"')[-1:]
        for i in hits:
            lines[i] = lines[i].replace('exit "$st"', '[ "$st" -eq 77 ] && exit 0; exit "$st"')
    return "\n".join(lines), len(hits)

def controls(jf, D):
    os.makedirs(D)
    base = open(jf, encoding="utf-8").read()
    for label, kind, expect in CONTROLS:
        text, n = control_mutate(base, kind)
        if n < 1 or text == base:
            missing(f"control ({label}): the mutation did not apply")
            continue
        mj = f"{D}/{kind}.just"
        with open(mj, "w", encoding="utf-8") as f:
            f.write(text)
        good, err = parses(mj)
        if not good:
            missing(f"control ({label}): the mutated copy does not parse, so it proves nothing: {err}")
            continue
        out = []
        SINKS.append(out)
        try:
            behave(text, f"{D}/{kind}")
        finally:
            SINKS.pop()
        hit = [l for l in out if l.startswith("MISSING ") and expect in l]
        if hit:
            ok(f"control ({label}): the copy parses, and 1 REPORTS it: {hit[0][8:]}")
        else:
            missing(f"control ({label}): the copy parses, and 1 does not report it (no report containing {expect!r})")

if MODE == "behave":
    behave(open(ARGS[0], encoding="utf-8").read(), ARGS[1])
elif MODE == "diagnose":
    diagnose(ARGS[0])
elif MODE == "scan":
    lines, scanned = scan(ARGS[0], None)
    print("\n".join(lines))
    owned_scanned(scanned)
elif MODE == "probe":
    probe(ARGS[0], ARGS[1])
elif MODE == "controls":
    controls(ARGS[0], ARGS[1])
else:
    sys.exit(f"unknown mode {MODE}")
PY

gates() { python3 -I "$GATES_PY" "$JUST" "$REPO_ROOT" "$@"; }

report() { # OK / MISSING / NOTE lines -> pass / fail / note
  local line
  while IFS= read -r line; do
    case "$line" in
      "OK "*) pass "${line#OK }" ;;
      "MISSING "*) fail "${line#MISSING }" ;;
      "NOTE "*) note "${line#NOTE }" ;;
    esac
  done <<<"$1"
}

# ---------------------------------------------------------------------------------------------------
echo "== 1. BEHAVIOUR: the owning gates run their tests, and a failure of any one fails its gate"
# ---------------------------------------------------------------------------------------------------
BEHAVE="$(gates behave "$REPO_ROOT/Justfile" "$SCRATCH/behave" 2>&1)" \
  || die "the behavioural run did not complete: $BEHAVE"
report "$BEHAVE"
if str_has_line_re "$BEHAVE" '^MISSING '; then
  echo "   diagnostic, the gates read as text (not an assertion):"
  report "$(gates diagnose "$REPO_ROOT/Justfile" 2>&1)"
fi

# ---------------------------------------------------------------------------------------------------
echo "== 2. the dev shell provides the engine the WASI fast-call defect was measured on"
# ---------------------------------------------------------------------------------------------------
use_devshell_node
# Single-quoted on purpose: these are the DEV SHELL's variables, expanded inside `nix develop`.
# shellcheck disable=SC2016
SHELL_OUT="$(in_shell "$REPO_ROOT" \
  'printf "node22=%s\nnode=%s\n" "${NODE22_PATH:-}" "$(command -v node)"')" \
  || die "nix develop failed for $REPO_ROOT"
NODE22="$(printf '%s\n' "$SHELL_OUT" | sed -n 's/^node22=//p' | tail -1)"
SHELL_NODE="$(printf '%s\n' "$SHELL_OUT" | sed -n 's/^node=//p' | tail -1)"
NODE22_VERSION=""
[ -n "$NODE22" ] && [ -x "$NODE22" ] && NODE22_VERSION="$("$NODE22" --version 2>/dev/null)"
assert_nix_store "the dev shell exports NODE22_PATH, a node in the nix store" "$NODE22"
assert_prefix "…and it is node 22, the engine the defect was measured on" "v22." "$NODE22_VERSION"
assert_false "…and it is not the dev shell's \`node\` [$SHELL_NODE], which stays 24" \
  test "$NODE22" = "$SHELL_NODE"

# ---------------------------------------------------------------------------------------------------
echo "== 3. the real fast-call recipe does not pass unmeasured, nor run without an engine"
# ---------------------------------------------------------------------------------------------------
PLATFORM="$(uname -s)-$(uname -m)"
REAL_OUT="$(cd "$REPO_ROOT" && NODE22_PATH="$SHELL_NODE" timeout 600 \
  "$JUST" --justfile "$REPO_ROOT/Justfile" "$WASI_RECIPE" 2>&1)"
REAL_STATUS=$?
printf '%s\n' "$REAL_OUT" | sed 's/^/     | /'
if [ "$PLATFORM" = "Linux-x86_64" ]; then
  assert_eq "given the shell's node 24, which does not crash, it exits 77 on $PLATFORM" \
    "77" "$REAL_STATUS"
  assert_contains "…saying NOT MEASURED on that engine" "NOT MEASURED on $SHELL_NODE" "$REAL_OUT"
else
  assert_eq "given the shell's node 24 it exits 0 on $PLATFORM, where the crash was never measured" \
    "0" "$REAL_STATUS"
  assert_contains "…saying so" "not reproduced on this platform" "$REAL_OUT"
fi
NONE_OUT="$(cd "$REPO_ROOT" && env -u NODE22_PATH timeout 60 \
  "$JUST" --justfile "$REPO_ROOT/Justfile" "$WASI_RECIPE" 2>&1)"
NONE_STATUS=$?
assert_eq "with NODE22_PATH unset it exits 2" "2" "$NONE_STATUS"
assert_contains "…naming the remedy" "Remedy:" "$NONE_OUT"

# ---------------------------------------------------------------------------------------------------
echo "== 4. every Node-script check in verification/ is run by something a gate reaches"
# ---------------------------------------------------------------------------------------------------
SCAN="$(gates scan "$REPO_ROOT/Justfile" 2>&1)" || die "the scan did not run: $SCAN"
report "$SCAN"

# ---------------------------------------------------------------------------------------------------
echo "== 5. CONTROL: the scan reports unnamed, echo-only, gateless and orphaned tests, not wired ones"
# ---------------------------------------------------------------------------------------------------
PROBE="$(gates probe "$REPO_ROOT/Justfile" "$SCRATCH/probe" 2>&1)" || die "the probe did not run: $PROBE"
report "$PROBE"

# ---------------------------------------------------------------------------------------------------
echo "== 6. CONTROL: five regressions the first version passed are each REPORTED by 1"
# ---------------------------------------------------------------------------------------------------
CONTROLS="$(gates controls "$REPO_ROOT/Justfile" "$SCRATCH/controls" 2>&1)" \
  || die "the controls did not run: $CONTROLS"
report "$CONTROLS"

finish
