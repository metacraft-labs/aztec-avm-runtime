#!/usr/bin/env python3
"""test_ci_app_credential_scan: the scanner is red on every form an App credential can take and on a
self-hosted job a fork's pull request can reach, green on this repository's own tree, and red on a
scan of nothing.

Usage: test_ci_app_credential_scan.py <repository root>

Each arm copies the repository's `.github/` into a scratch tree, injects ONE form, and runs the real
scanner (`ci_app_credential_scan.py`) as a separate process, the way the gate does. The forms are the
ones the previous line-based check let through: the key without its id, a quoted key, an inline
`with: {...}` mapping, a value reached through a YAML anchor, the step in `carry.yml`, a step that is
not `setup-dev-env`, and a new workflow file; plus a secret read in `env:`, the token action, and a
local composite action. Then every read of the secrets context but secrets.GITHUB_TOKEN
(toJSON(secrets), `secrets: inherit` or a map, secrets[format()], secrets[env.N], an innocently
named secret, a read in a bare `if:`) and a third-party token action; every pull-request event
(the review events included, and behind the old guard) and every event no guard can make safe; a
runner label that only looks GitHub-hosted; and a local action wherever it lives. An arm that
injects nothing would pass vacuously, so every arm first checks that its injection changed the file
it targets.

No mock: the inputs are copies of the real workflow files and the scanner is the real one.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCANNER = os.path.join(HERE, "ci_app_credential_scan.py")
SETUP = "uses: metacraft-labs/metacraft-github-actions/setup-dev-env@"
CHECKOUT = "uses: actions/checkout@"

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


def scan(root):
    p = subprocess.run([sys.executable, SCANNER, root], capture_output=True, text=True)
    return p.returncode, p.stdout + p.stderr


def scratch(repo):
    d = tempfile.mkdtemp(prefix="ci-cred-scan.")
    shutil.copytree(os.path.join(repo, ".github"), os.path.join(d, ".github"))
    return d


def insert_under(path, anchor, lines):
    """Insert `lines` as new entries of the `with:` mapping of the first step whose text holds
    `anchor`, at that mapping's own indentation. Returns True when the file changed."""
    with open(path, encoding="utf-8") as fh:
        text = fh.read().split("\n")
    for i, line in enumerate(text):
        if anchor in line:
            for j in range(i + 1, min(i + 8, len(text))):
                if text[j].strip() == "with:":
                    indent = text[j + 1][: len(text[j + 1]) - len(text[j + 1].lstrip())]
                    text[j + 1:j + 1] = [indent + l for l in lines]
                    with open(path, "w", encoding="utf-8") as fh:
                        fh.write("\n".join(text))
                    return True
            break
    return False


def append_step(path, job, step_lines):
    """Append a step (lines at step indentation) to `job` in the workflow at `path`."""
    with open(path, encoding="utf-8") as fh:
        text = fh.read().split("\n")
    start = next(i for i, l in enumerate(text) if l.rstrip() == f"  {job}:")
    end = next((i for i in range(start + 1, len(text)) if text[i].startswith("  ") and not text[i].startswith("   ")
                and text[i].strip() and not text[i].lstrip().startswith("#")), len(text))
    text[end:end] = ["      " + l for l in step_lines] + [""]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(text))
    return True


def first_job(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read().split("\n")
    i = text.index("jobs:")
    return next(l.strip().rstrip(":") for l in text[i + 1:] if l.startswith("  ") and not l.startswith("   ")
                and l.strip() and not l.lstrip().startswith("#"))


def arm_red(repo, name, inject, expect=None):
    """Inject one form into a copy and require the scanner to go RED; with `expect` (a regex),
    require a finding that says so, so the arm cannot pass on some other rule's finding."""
    d = scratch(repo)
    try:
        changed = inject(d)
        if not changed:
            report(False, name, "the injection changed nothing: its target text is gone")
            return
        rc, out = scan(d)
        hit = "FOUND" in out and (expect is None or re.search(expect, out) is not None)
        report(rc == 1 and hit, f"{name} -> RED", f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)


def main(repo):
    avm = lambda d: os.path.join(d, ".github/workflows/avm-wasm.yml")
    carry = lambda d: os.path.join(d, ".github/workflows/carry.yml")
    secret = "${{ secrets.SOME_SECRET }}"

    rc, out = scan(repo)
    report(rc == 0, "the repository's own tree is GREEN", f"scanner exit {rc}:\n{out}")
    report("0 finding(s)" in out and " 0 step(s)" not in out, "...and it scanned steps, with no finding", out)

    arm_red(repo, "1. the private key alone on setup-dev-env (no app-id)",
            lambda d: insert_under(avm(d), SETUP, [f"app-private-key: {secret}"]))
    arm_red(repo, "2. a quoted key",
            lambda d: insert_under(avm(d), SETUP, [f'"app-private-key": {secret}']))
    arm_red(repo, "3. an inline with: {...} mapping on a new step",
            lambda d: append_step(avm(d), first_job(avm(d)),
                                  ["- uses: some-org/some-action@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1",
                                   f'  with: {{ app-id: "1", private-key: "{secret}" }}']))
    arm_red(repo, "4. a value reached through a YAML anchor and alias",
            lambda d: append_step(avm(d), first_job(avm(d)),
                                  ["- uses: some-org/first@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1",
                                   "  with: &creds",
                                   f"    client-id: {secret}",
                                   "- uses: some-org/second@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1",
                                   "  with: *creds"]))
    arm_red(repo, "5. the key in carry.yml",
            lambda d: insert_under(carry(d), SETUP, [f"app-private-key: {secret}"]))
    arm_red(repo, "6. the key on a step that is not setup-dev-env (checkout)",
            lambda d: insert_under(carry(d), CHECKOUT, ["app-id: 3115338"]))
    arm_red(repo, "7. a new workflow file minting the App token",
            lambda d: bool(open(os.path.join(d, ".github/workflows/zz-new.yml"), "w").write(
                "on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n"
                "      - uses: actions/create-github-app-token@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n"
                f"        with: {{ owner: x }}\n")))
    arm_red(repo, "8. a private-key secret read into env: of a run step",
            lambda d: append_step(carry(d), first_job(carry(d)),
                                  ["- run: echo hi",
                                   "  env:",
                                   "    TOKEN: ${{ secrets['MY_APP_PRIVATE_KEY'] }}"]))
    arm_red(repo, "9. a local composite action carrying the key",
            lambda d: (os.makedirs(os.path.join(d, ".github/actions/mint"), exist_ok=True),
                       bool(open(os.path.join(d, ".github/actions/mint/action.yml"), "w").write(
                           "name: mint\nruns:\n  using: composite\n  steps:\n"
                           "    - uses: some-org/x@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n"
                           f"      with:\n        private-key: {secret}\n")))[1])

    # THE FORK GUARD. Every self-hosted job reachable from `pull_request` carries it; each arm
    # removes or weakens it in one way.
    guard = ("github.event.pull_request == null || "
             "github.event.pull_request.head.repo.full_name == github.repository")

    def edit(path, old, new):
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        if old not in text:
            return False
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text.replace(old, new, 1))
        return True

    arm_red(repo, "10. the fork guard removed from carry.yml's self-hosted job",
            lambda d: edit(carry(d), f"    if: {guard}\n", ""))
    arm_red(repo, "11. the fork guard OR-ed with another condition (top-level ||)",
            lambda d: edit(carry(d), f"    if: {guard}\n",
                           f"    if: (github.event_name == 'pull_request') || ({guard})\n"))
    arm_red(repo, "12. the fork guard AND-ed without its parentheses",
            lambda d: edit(carry(d), f"    if: {guard}\n",
                           f"    if: github.ref != '' && {guard}\n"))
    arm_red(repo, "13. a new pull_request workflow on a self-hosted runner, unguarded",
            lambda d: bool(open(os.path.join(d, ".github/workflows/zz-pr.yml"), "w").write(
                "on: [pull_request]\njobs:\n  j:\n    runs-on: [self-hosted, linux]\n"
                "    steps:\n      - run: make\n")))
    arm_red(repo, "14. a runner group (not a GitHub-hosted label) counts as self-hosted",
            lambda d: bool(open(os.path.join(d, ".github/workflows/zz-group.yml"), "w").write(
                "on:\n  pull_request:\njobs:\n  j:\n    runs-on: {group: fleet}\n"
                "    steps:\n      - run: make\n")))
    arm_red(repo, "15. pull_request_target on a self-hosted runner, even guarded",
            lambda d: bool(open(os.path.join(d, ".github/workflows/zz-prt.yml"), "w").write(
                "on: [pull_request_target]\njobs:\n  j:\n    runs-on: [self-hosted]\n"
                f"    if: {guard}\n    steps:\n      - run: make\n")))
    d = scratch(repo)
    try:
        with open(os.path.join(d, ".github/workflows/zz-hosted.yml"), "w") as fh:
            fh.write("on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-latest\n"
                     "    steps:\n      - run: make\n")
        rc, out = scan(d)
        report(rc == 0, "control: an unguarded pull_request job on a GitHub-hosted runner stays GREEN",
               f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # D1: THE SECRETS CONTEXT. This tree reads no secret but the job token, so every other read
    # is a finding, however it is spelled and whatever the secret is called.
    def wf(d, name, text):
        with open(os.path.join(d, ".github/workflows", name), "w", encoding="utf-8") as fh:
            fh.write(text)
        return True

    hosted = "on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n"
    arm_red(repo, "16. toJSON(secrets) dumped into env",
            lambda d: append_step(carry(d), first_job(carry(d)),
                                  ["- run: echo hi", "  env:", "    ALL: ${{ toJSON(secrets) }}"]))
    arm_red(repo, "17. 'secrets: inherit' to a LOCAL reusable workflow",
            lambda d: wf(d, "zz-reuse.yml", "on: workflow_call\njobs:\n  r:\n    runs-on: ubuntu-latest\n"
                         "    steps:\n      - run: echo reused\n")
            and wf(d, "zz-caller.yml", "on: push\njobs:\n  call:\n"
                   "    uses: ./.github/workflows/zz-reuse.yml\n    secrets: inherit\n"))
    arm_red(repo, "18. 'secrets: inherit' to a REMOTE reusable workflow",
            lambda d: wf(d, "zz-remote.yml", "on: push\njobs:\n  call:\n"
                         "    uses: other-org/repo/.github/workflows/w.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n    secrets: inherit\n"))
    arm_red(repo, "19. a job-level 'secrets:' map",
            lambda d: wf(d, "zz-map.yml", "on: push\njobs:\n  call:\n"
                         "    uses: other-org/repo/.github/workflows/w.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n"
                         "    secrets:\n      token: ${{ github.token }}\n"))
    arm_red(repo, "20. secrets[format(...)]",
            lambda d: wf(d, "zz-fmt.yml", hosted + "      - run: echo x\n        env:\n"
                         "          T: ${{ secrets[format('{0}_{1}', 'A', 'B')] }}\n"))
    arm_red(repo, "21. secrets[env.N]",
            lambda d: wf(d, "zz-env.yml", hosted + "      - run: echo x\n        env:\n"
                         "          T: ${{ secrets[env.N] }}\n"))
    arm_red(repo, "22. an innocently named secret (secrets.BUILD_CACHE_URL)",
            lambda d: insert_under(carry(d), SETUP, ["cache-url: ${{ secrets.BUILD_CACHE_URL }}"]))
    arm_red(repo, "23. a secret read in a job-level if: with no ${{ }}",
            lambda d: wf(d, "zz-if.yml", "on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n"
                         "    if: secrets.FLAG != ''\n    steps:\n      - run: echo x\n"))
    arm_red(repo, "24. a third-party token action with no secret passed",
            lambda d: wf(d, "zz-3p.yml", hosted + "      - uses: tibdex/github-app-token@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v2\n"))
    d = scratch(repo)
    try:
        wf(d, "zz-ok.yml", hosted + "      - run: echo x\n        env:\n"
           "          T: ${{ secrets.GITHUB_TOKEN }}\n          U: ${{ secrets.github_token }}\n")
        rc, out = scan(d)
        report(rc == 0, "control: secrets.GITHUB_TOKEN (either case) stays GREEN", f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # D2: EVERY EVENT THAT CARRIES A PULL REQUEST, AND EVERY ONE NO GUARD CAN MAKE SAFE.
    unguarded_sh = "jobs:\n  j:\n    runs-on: [self-hosted, linux]\n    steps:\n      - run: make\n"
    guarded_sh = ("jobs:\n  j:\n    runs-on: [self-hosted, linux]\n"
                  f"    if: {guard}\n    steps:\n      - run: make\n")
    for i, ev in enumerate(["pull_request_review", "pull_request_review_comment"], 25):
        arm_red(repo, f"{i}. {ev} on a self-hosted runner, unguarded",
                lambda d, ev=ev: wf(d, f"zz-{ev}.yml", f"on: [{ev}]\n" + unguarded_sh))
    old_guard = ("github.event_name != 'pull_request' || "
                 "github.event.pull_request.head.repo.full_name == github.repository")
    arm_red(repo, "27. pull_request_review behind the OLD guard, which its event name walks past",
            lambda d: wf(d, "zz-oldguard.yml", "on: [pull_request_review]\njobs:\n  j:\n"
                         f"    runs-on: [self-hosted]\n    if: {old_guard}\n    steps:\n      - run: make\n"))
    for i, ev in enumerate(["issue_comment", "workflow_run", "discussion_comment", "commit_comment"], 28):
        arm_red(repo, f"{i}. {ev} on a self-hosted runner, even guarded",
                lambda d, ev=ev: wf(d, f"zz-{ev}.yml", f"on: [{ev}]\n" + guarded_sh))
    d = scratch(repo)
    try:
        wf(d, "zz-review-ok.yml", "on: [pull_request_review]\n" + guarded_sh)
        wf(d, "zz-comment-hosted.yml", "on: [issue_comment]\njobs:\n  j:\n    runs-on: ubuntu-latest\n"
           "    steps:\n      - run: make\n")
        rc, out = scan(d)
        report(rc == 0, "control: a guarded review job, and a comment job on a GitHub-hosted runner, stay GREEN",
               f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # D3: ONLY AN EXACT GITHUB-HOSTED LABEL IS GITHUB-HOSTED, and a local action is found wherever
    # it lives, not only where a path prefix says.
    arm_red(repo, "32. a runner label that merely starts with ubuntu- counts as self-hosted",
            lambda d: wf(d, "zz-prefix.yml", "on: [pull_request]\njobs:\n  j:\n    runs-on: ubuntu-gpu-box\n"
                         "    steps:\n      - run: make\n"))
    arm_red(repo, "33. a GitHub-hosted label beside a self-hosted one counts as self-hosted",
            lambda d: wf(d, "zz-mixed.yml", "on: [pull_request]\njobs:\n  j:\n"
                         "    runs-on: [ubuntu-latest, self-hosted]\n    steps:\n      - run: make\n"))
    arm_red(repo, "34. an action under .github/workflows-extra/ (a prefix sibling) is scanned",
            lambda d: (os.makedirs(os.path.join(d, ".github/workflows-extra/mint"), exist_ok=True),
                       bool(open(os.path.join(d, ".github/workflows-extra/mint/action.yml"), "w").write(
                           "name: m\nruns:\n  using: composite\n  steps:\n    - uses: x/y@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n"
                           "      with:\n        private-key: k\n")))[1])
    arm_red(repo, "35. a local action OUTSIDE .github, reached by uses: ./tools/mint",
            lambda d: (os.makedirs(os.path.join(d, "tools/mint"), exist_ok=True),
                       bool(open(os.path.join(d, "tools/mint/action.yml"), "w").write(
                           "name: m\nruns:\n  using: composite\n  steps:\n    - uses: x/y@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # v1\n"
                           "      with:\n        app-id: '1'\n")),
                       wf(d, "zz-local.yml", hosted + "      - uses: ./tools/mint\n"))[2])
    arm_red(repo, "36. a local uses: that names nothing cannot be checked",
            lambda d: wf(d, "zz-missing.yml", hosted + "      - uses: ./tools/not-here\n"))
    arm_red(repo, "37. a local uses: that leaves the repository",
            lambda d: wf(d, "zz-escape.yml", hosted + "      - uses: ./../outside\n"))
    d = scratch(repo)
    try:
        os.makedirs(os.path.join(d, "tools/clean"), exist_ok=True)
        with open(os.path.join(d, "tools/clean/action.yml"), "w") as fh:
            fh.write("name: c\nruns:\n  using: composite\n  steps:\n    - run: echo ok\n      shell: bash\n")
        wf(d, "zz-clean-local.yml", hosted + "      - uses: ./tools/clean\n")
        rc, out = scan(d)
        report(rc == 0 and "tools/clean/action.yml" not in out,
               "control: a clean local action outside .github is followed and stays GREEN",
               f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # EVERY REMOTE `uses:` IS A FULL COMMIT WITH A `# <ref>` COMMENT, AND NO CACHE IS
    # RESTORED BY PREFIX. Each arm requires the finding of its own rule.
    sha = "b" * 40
    unpinned = "not a full commit"
    for i, (label, ref) in enumerate([
            ("a tag", "actions/checkout@v4 # v4"),
            ("a branch", f"metacraft-labs/metacraft-github-actions/setup-dev-env@dev # dev"),
            ("a short hash", "actions/cache@0057852 # v4"),
            ("a reusable workflow at a tag", "other-org/repo/.github/workflows/w.yml@v1 # v1")], 38):
        arm_red(repo, f"{i}. a step pinned by {label}",
                lambda d, ref=ref: wf(d, f"zz-pin-{i}.yml", hosted + f"      - uses: {ref}\n"), unpinned)
    arm_red(repo, "42. a full commit with no '# <ref>' comment",
            lambda d: wf(d, "zz-nocomment.yml", hosted + f"      - uses: actions/checkout@{sha}\n"),
            r"carries no '# <ref>' comment")
    arm_red(repo, "43. a container by tag, not digest",
            lambda d: wf(d, "zz-docker.yml", hosted + "      - uses: docker://alpine:3 # 3\n"),
            "not pinned by sha256 digest")
    arm_red(repo, "44. restore-keys on actions/cache",
            lambda d: wf(d, "zz-cache.yml", hosted + f"      - uses: actions/cache@{sha} # v4\n"
                         "        with:\n          path: x\n          key: k-${{ github.sha }}\n"
                         "          restore-keys: |\n            k-\n"), "restore-keys")
    arm_red(repo, "45. restore-keys on actions/cache/restore, in an inline mapping",
            lambda d: wf(d, "zz-cache2.yml", hosted + f"      - uses: actions/cache/restore@{sha} # v4\n"
                         "        with: { path: x, key: k, restore-keys: k- }\n"), "restore-keys")
    for i, key in enumerate(["Restore-Keys", "restore_keys", "RESTORE_KEYS"], 46):
        arm_red(repo, f"{i}. restore-keys spelled {key}",
                lambda d, key=key: wf(d, f"zz-cache-{i}.yml", hosted + f"      - uses: actions/cache@{sha} # v4\n"
                                     f"        with:\n          path: x\n          key: k\n          {key}: k-\n"),
                "restore-keys")
    d = scratch(repo)
    try:
        wf(d, "zz-pinned.yml", hosted + f"      - uses: actions/checkout@{sha} # v4\n"
           f"      - uses: docker://alpine@sha256:{'c' * 64} # 3.20\n"
           f"      - uses: actions/cache@{sha} # v4\n        with: {{ path: x, key: exact-key }}\n")
        rc, out = scan(d)
        report(rc == 0, "control: full commits with comments, a digest-pinned container and an exact "
               "cache key stay GREEN", f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # NEGATIVE CONTROL: an injection that adds an ordinary input must stay GREEN, or the arms above
    # would be measuring "the scanner is red on any change" rather than "red on a credential".
    d = scratch(repo)
    try:
        changed = insert_under(carry(d), SETUP, ["extra-input: ${{ github.token }}"])
        rc, out = scan(d)
        report(changed and rc == 0, "control: an ordinary new input (github.token) stays GREEN",
               f"changed={changed}, scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # A scan of nothing says nothing: no workflows at all, and workflows with no step in them.
    d = tempfile.mkdtemp(prefix="ci-cred-scan.")
    try:
        os.makedirs(os.path.join(d, ".github/workflows"))
        rc, out = scan(d)
        report(rc == 2, "an empty .github/workflows is RED (nothing scanned)", f"scanner exit {rc}:\n{out}")
        with open(os.path.join(d, ".github/workflows/empty.yml"), "w") as fh:
            fh.write("on: push\njobs: {}\n")
        rc, out = scan(d)
        report(rc == 2, "a workflow with no steps is RED (nothing scanned)", f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    # A file that does not parse has not been checked.
    d = scratch(repo)
    try:
        with open(os.path.join(d, ".github/workflows/carry.yml"), "a") as fh:
            fh.write("\n  bad: [unclosed\n")
        rc, out = scan(d)
        report(rc == 3, "a workflow that does not parse is RED (unparsed)", f"scanner exit {rc}:\n{out}")
    finally:
        shutil.rmtree(d, ignore_errors=True)

    print(f"test_ci_app_credential_scan: {passes + failures} assertion(s), {failures} failure(s)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: test_ci_app_credential_scan.py <repository root>", file=sys.stderr)
        sys.exit(64)
    sys.exit(main(sys.argv[1]))
