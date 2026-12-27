#!/usr/bin/env python3
"""test_historical_replay_guards: the historical runtime's cache cannot be pointed anywhere, cannot
delete anything that is not its own, and is vouched for by a record OUTSIDE itself.

Usage: test_historical_replay_guards.py

`tools/historical_replay.py` deletes and replaces its directory, and that directory used to come
from `AZTEC_HISTORICAL_REPLAY_DIR` unchecked, so `AZTEC_HISTORICAL_REPLAY_DIR=$HOME` was an
`rm -rf $HOME`. And the install digest that `verify` trusted lived inside the cache it vouched for.
These arms drive the real module (loaded from the file) with its CACHE_ROOT pointed at a scratch
root, so nothing outside the scratch root is ever at risk.

ARMS
  1. AZTEC_HISTORICAL_REPLAY_DIR outside the root, equal to it, or a symlink under it pointing out:
     refused (Fatal). A directory under it: accepted.
  2. safe_rmtree refuses, and leaves intact, a path outside the root, the root itself, a symlink,
     a file, and a directory without the stamp; it deletes a stamped directory and a `.tmp`; an
     absent path is a no-op.
  2b. A PARENT SWAPPED FOR A SYMLINK between the check and the delete does not redirect the delete:
     with the path check passed (as it was before the swap), a parent component that is now a
     symlink to a stamped directory outside the root is refused, and that directory is intact. The
     control runs the old path-based delete on the same layout and shows it deletes through the
     symlink, so the arm is measuring the race and not a refusal for some other reason.
  3. The install record is outside the cache directory and inside this checkout's git directory.
  4. verify trusts the RECORD, not the cache's own stamp: no record is `unrecorded`; a record that
     matches is `yes` even when the in-cache stamp lies; a stale record is `no` even when the
     in-cache stamp agrees with the install. (The mutation that reads the stamp instead fails the
     last two.)

No mocks: real directories under a scratch root, the real module, the real git directory (one
record file is written there for arm 4 and removed afterwards).
"""
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
spec = importlib.util.spec_from_file_location("historical_replay", os.path.join(REPO, "tools/historical_replay.py"))
hr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hr)

failures = 0
passes = 0


def report(ok, name, detail=""):
    global failures, passes
    if ok:
        passes += 1
        print(f"  ok   {name}")
    else:
        failures += 1
        print(f"  FAIL {name}" + (f"\n       {detail}" if detail else ""))


def fatal(fn):
    try:
        fn()
    except hr.Fatal as e:
        return str(e)
    return None


scratch = tempfile.mkdtemp(prefix="hr-guards.", dir=os.environ.get("TMPDIR"))
root = os.path.join(scratch, "cache-root")
outside = os.path.join(scratch, "outside")
os.makedirs(root)
os.makedirs(outside)
hr.CACHE_ROOT = root
decl = {"_name": "replay_v5", "commit": "0" * 40}
record_written = None
try:
    # 1. the override
    for bad, why in ((outside, "outside the root"), (root, "the root itself"),
                     (os.path.expanduser("~"), "the home directory")):
        os.environ["AZTEC_HISTORICAL_REPLAY_DIR"] = bad
        msg = fatal(lambda: hr.target_dir(decl))
        report(msg is not None and "strictly under" in msg, f"1. the override is refused: {why}", msg or "accepted")
    link = os.path.join(root, "link-out")
    os.symlink(outside, link)
    os.environ["AZTEC_HISTORICAL_REPLAY_DIR"] = link
    report(fatal(lambda: hr.target_dir(decl)) is not None, "1. the override is refused: a symlink under the root")
    good = os.path.join(root, "mine")
    os.environ["AZTEC_HISTORICAL_REPLAY_DIR"] = good
    report(hr.target_dir(decl) == good, "1. control: a directory under the root is accepted")
    del os.environ["AZTEC_HISTORICAL_REPLAY_DIR"]

    # 2. safe_rmtree
    keep = os.path.join(outside, "keep.txt")
    open(keep, "w").write("x")
    report(fatal(lambda: hr.safe_rmtree(outside)) is not None and os.path.exists(keep),
           "2. a path outside the root is refused and left intact")
    report(fatal(lambda: hr.safe_rmtree(root)) is not None and os.path.isdir(root),
           "2. the root itself is refused")
    report(fatal(lambda: hr.safe_rmtree(link)) is not None and os.path.exists(keep),
           "2. a symlink is refused, and what it points at is intact")
    a_file = os.path.join(root, "a-file")
    open(a_file, "w").write("x")
    report(fatal(lambda: hr.safe_rmtree(a_file)) is not None and os.path.exists(a_file),
           "2. a file is refused")
    foreign = os.path.join(root, "foreign")
    os.makedirs(foreign)
    open(os.path.join(foreign, "data"), "w").write("x")
    msg = fatal(lambda: hr.safe_rmtree(foreign))
    report(msg is not None and "carries no" in msg and os.path.exists(os.path.join(foreign, "data")),
           "2. a directory without the stamp is refused and left intact", msg or "deleted")
    ours = os.path.join(root, "ours")
    os.makedirs(ours)
    open(os.path.join(ours, hr.STAMP), "w").write("{}")
    hr.safe_rmtree(ours)
    report(not os.path.exists(ours), "2. control: a stamped directory is deleted")
    tmpd = os.path.join(root, "x.tmp")
    os.makedirs(tmpd)
    hr.safe_rmtree(tmpd)
    report(not os.path.exists(tmpd), "2. control: this tool's own .tmp is deleted")
    hr.safe_rmtree(os.path.join(root, "absent"))
    report(True, "2. control: an absent path is a no-op")

    # 2b. the parent-swap race
    def swapped_layout(tag):
        victim_parent = os.path.join(outside, f"victim-{tag}")
        victim = os.path.join(victim_parent, "rt")
        os.makedirs(victim)
        open(os.path.join(victim, hr.STAMP), "w").write("{}")
        open(os.path.join(victim, "precious"), "w").write("x")
        swapped = os.path.join(root, f"swapped-{tag}")
        os.symlink(victim_parent, swapped)  # the parent component, swapped for a symlink
        return os.path.join(swapped, "rt"), victim

    def path_based_rmtree(path):  # the previous implementation, for the control
        if os.path.islink(path) or not os.path.exists(path) or not os.path.isdir(path):
            return
        if path.endswith(".tmp") or os.path.isfile(os.path.join(path, hr.STAMP)):
            shutil.rmtree(path)

    real_check = hr.is_strictly_under
    hr.is_strictly_under = lambda p, r: True  # the check ran before the swap and passed
    try:
        target, victim = swapped_layout("fd")
        msg = fatal(lambda: hr.safe_rmtree(target))
        report(msg is not None and os.path.exists(os.path.join(victim, "precious")),
               "2b. a parent swapped for a symlink is refused, and what it points at is intact",
               msg or "deleted")
        target2, victim2 = swapped_layout("path")
        path_based_rmtree(target2)
        report(not os.path.exists(victim2),
               "2b. control: the old path-based delete follows the swapped parent and deletes outside")
    finally:
        hr.is_strictly_under = real_check

    # 3. the record's location
    d = os.path.join(root, "replay_v5-test-guards-%d" % os.getpid())
    rec = hr.install_record_path(d)
    git_dir = subprocess.run(["git", "-C", REPO, "rev-parse", "--absolute-git-dir"],
                             capture_output=True, text=True, check=True).stdout.strip()
    report(not rec.startswith(d + os.sep) and rec.startswith(git_dir + os.sep),
           "3. the install record lives in the checkout's git directory, outside the cache", rec)

    # 4. verify trusts the record, not the stamp
    head = subprocess.run(["git", "-C", REPO, "rev-parse", "HEAD"], capture_output=True, text=True,
                          check=True).stdout.strip()
    os.makedirs(os.path.join(d, "replay", "node_modules", "pkg"))
    open(os.path.join(d, "replay", "node_modules", "pkg", "index.js"), "w").write("module.exports = 1;\n")
    digest, _ = hr.install_digest(d)
    os.environ["AZTEC_HISTORICAL_REPLAY_DIR"] = d
    vdecl = dict(hr.load_decl("replay_v5"))

    def field():
        buf = io.StringIO()
        with redirect_stdout(buf):
            hr.verify(vdecl, head)
        for line in buf.getvalue().splitlines():
            if line.startswith("install_digest_matches "):
                return line.split(" ", 1)[1]
        return None

    def stamp(sha):
        with open(os.path.join(d, hr.STAMP), "w") as fh:
            json.dump({"commit": head, "install_sha256": sha}, fh)

    def record(sha):
        global record_written
        os.makedirs(os.path.dirname(rec), exist_ok=True)
        with open(rec, "w") as fh:
            json.dump({"dir": d, "commit": head, "install_sha256": sha}, fh)
        record_written = rec

    stamp(digest)
    report(field() == "unrecorded", "4. no record outside the cache: unrecorded, whatever the stamp says")
    record(digest)
    stamp("f" * 64)
    report(field() == "yes", "4. a matching record is trusted even when the in-cache stamp lies")
    record("e" * 64)
    stamp(digest)
    report(field() == "no", "4. a stale record refuses even when the in-cache stamp agrees with the install")
finally:
    os.environ.pop("AZTEC_HISTORICAL_REPLAY_DIR", None)
    if record_written and os.path.exists(record_written):
        os.remove(record_written)
    shutil.rmtree(scratch, ignore_errors=True)

print(f"test_historical_replay_guards: {passes + failures} assertion(s), {failures} failure(s)")
sys.exit(0 if failures == 0 else 1)
