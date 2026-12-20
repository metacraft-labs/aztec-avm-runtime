#!/usr/bin/env python3
"""ci_app_credential_scan: no workflow or local action in this repository hands a job a GitHub
App's credentials.

Usage: ci_app_credential_scan.py <repository root>

WHY IT PARSES. The check it replaces read `setup-dev-env` steps in one workflow, line by line, and
needed BOTH `app-id` and `app-private-key` on the same step before it said anything. So the key on
its own passed, and so did a quoted key, an inline `with: {...}` mapping, a value reached through a
YAML anchor, the same step in `carry.yml`, any step that is not `setup-dev-env`, and a new workflow
file. Every one of those is the same exposure. This scanner loads each file with a YAML parser,
which resolves quoting, flow mappings and aliases exactly as the Actions runner does, and walks
EVERY node of every document. Comments are not part of the document, so prose that names these
inputs is not a finding.

WHAT IT SCANS: every `*.yml` / `*.yaml` under `.github/workflows/`, and every `action.yml` /
`action.yaml` under `.github/` outside it (local composite actions, which a workflow reaches with
`uses: ./...`).

WHAT IT FLAGS, anywhere in a document:
  * a mapping key that names an App credential input: app-id, app-private-key, private-key,
    client-id (compared case-insensitively, with `_` and `-` treated alike);
  * a `uses:` of actions/create-github-app-token, or any string that names it;
  * an expression that reads a secret or variable whose name holds PRIVATE_KEY, APP_ID or
    CI_TOKEN_PROVIDER (`secrets.X`, `secrets['X']`, `vars.X`, ...), in any value or key.

AND ONE RULE ABOUT WHERE A PULL REQUEST'S CODE RUNS. A workflow triggered by `pull_request` runs the
pull request's code; from a FORK, that is code nobody here wrote, and on a self-hosted runner it runs
on our hardware. So every job of such a workflow that runs on a self-hosted runner must carry the
FORK GUARD as its job-level `if:`:

    github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository

either as the whole condition, or as one top-level `&&` conjunct written `(<guard>)`. Any other
shape is a finding, including one with a top-level `||` (which could route around the guard). A
`runs-on` that is not plainly a GitHub-hosted label (`ubuntu-*`, `windows-*`, `macos-*`), including a
runner group or an expression, counts as self-hosted. `pull_request_target` runs with the base
repository's secrets, so a self-hosted job reachable from it is a finding whatever its `if:` says.

EXIT STATUS: 0 when files were scanned and nothing was found; 1 with one line per finding; 2 when
the scan found nothing to scan (no workflow, or no step in any of them), because a scan of nothing
says nothing; 3 when a file does not parse, because an unparsed file has not been checked.
"""
import os
import re
import sys

try:
    import yaml
except ImportError:  # pragma: no cover - the dev shell's python carries PyYAML
    print("ci_app_credential_scan: PyYAML is not importable; run inside the dev shell", file=sys.stderr)
    sys.exit(3)

CREDENTIAL_KEYS = {"app-id", "app-private-key", "private-key", "client-id"}
TOKEN_ACTION = re.compile(r"create-github-app-token", re.I)
CREDENTIAL_EXPR = re.compile(
    r"\b(?:secrets|vars)\s*(?:\.\s*|\[\s*['\"])[A-Za-z0-9_]*(?:PRIVATE_KEY|APP_ID|CI_TOKEN_PROVIDER)",
    re.I,
)


def files_to_scan(root):
    """The workflow files and local action manifests, sorted, as paths relative to `root`."""
    gh = os.path.join(root, ".github")
    found = []
    wf = os.path.join(gh, "workflows")
    if os.path.isdir(wf):
        for name in sorted(os.listdir(wf)):
            if name.endswith((".yml", ".yaml")) and os.path.isfile(os.path.join(wf, name)):
                found.append(os.path.join(wf, name))
    for dirpath, dirnames, filenames in os.walk(gh):
        dirnames.sort()
        if os.path.abspath(dirpath).startswith(os.path.abspath(wf)):
            continue
        for name in sorted(filenames):
            if name in ("action.yml", "action.yaml"):
                found.append(os.path.join(dirpath, name))
    return [os.path.relpath(p, root) for p in found]


FORK_GUARD = ("github.event_name != 'pull_request' || "
              "github.event.pull_request.head.repo.full_name == github.repository")
GITHUB_HOSTED = re.compile(r"^(ubuntu|windows|macos)-[A-Za-z0-9.\-]+$")


def triggers_of(doc):
    # PyYAML reads the bare key `on` as the boolean True (YAML 1.1); accept both spellings.
    on = doc.get("on", doc.get(True)) if isinstance(doc, dict) else None
    if isinstance(on, str):
        return {on}
    if isinstance(on, list):
        return {str(t) for t in on}
    if isinstance(on, dict):
        return {str(t) for t in on}
    return set()


def is_self_hosted(runs_on):
    labels = runs_on if isinstance(runs_on, list) else [runs_on]
    if isinstance(runs_on, dict) or runs_on is None:
        return True
    return not all(isinstance(l, str) and GITHUB_HOSTED.match(l.strip()) for l in labels)


def norm_expr(expr):
    e = str(expr).strip()
    if e.startswith("${{") and e.endswith("}}"):
        e = e[3:-2]
    return re.sub(r"\s+", " ", e).strip()


def top_level_operators(expr):
    """(positions of top-level '&&', whether a top-level '||' exists), outside quotes and parens."""
    depth, quote, ands, has_or, i = 0, None, [], False, 0
    while i < len(expr):
        c = expr[i]
        if quote:
            if c == quote:
                quote = None
        elif c in "'\"":
            quote = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        elif depth == 0 and expr.startswith("&&", i):
            ands.append(i)
            i += 1
        elif depth == 0 and expr.startswith("||", i):
            has_or = True
            i += 1
        i += 1
    return ands, has_or


def guard_holds(job_if):
    """Is the fork guard the job's whole condition, or one top-level `&&` conjunct?"""
    if job_if is None:
        return False
    e = norm_expr(job_if)
    if e == FORK_GUARD or e == f"({FORK_GUARD})":
        return True
    ands, has_or = top_level_operators(e)
    if has_or or not ands:
        return False
    cuts = [0] + [a + 2 for a in ands]
    ends = ands + [len(e)]
    conjuncts = [e[a:b].strip() for a, b in zip(cuts, ends)]
    return f"({FORK_GUARD})" in conjuncts


def fork_guard_findings(doc, where):
    """Self-hosted jobs a pull request from a fork can reach without the guard."""
    if not isinstance(doc, dict) or not isinstance(doc.get("jobs"), dict):
        return []
    trig = triggers_of(doc)
    out = []
    for name, job in doc["jobs"].items():
        if not isinstance(job, dict) or not is_self_hosted(job.get("runs-on")):
            continue
        if "pull_request_target" in trig:
            out.append((f"{where}.jobs.{name}", "self-hosted job reachable from pull_request_target"))
        if "pull_request" in trig and not guard_holds(job.get("if")):
            out.append((f"{where}.jobs.{name}",
                        "self-hosted job reachable from a fork's pull_request without the fork guard "
                        f"(if: {job.get('if')!r})"))
    return out


def norm_key(key):
    return str(key).strip().lower().replace("_", "-")


def findings_in(doc, where):
    """Every credential mention in a parsed document, as (path, reason) pairs."""
    out = []

    def walk(node, path):
        if isinstance(node, dict):
            for k, v in node.items():
                sub = f"{path}.{k}"
                if norm_key(k) in CREDENTIAL_KEYS:
                    out.append((sub, f"App credential input '{k}'"))
                if isinstance(k, str) and CREDENTIAL_EXPR.search(k):
                    out.append((sub, "key reads an App credential secret or variable"))
                walk(v, sub)
        elif isinstance(node, list):
            for i, v in enumerate(node):
                walk(v, f"{path}[{i}]")
        elif isinstance(node, str):
            if TOKEN_ACTION.search(node):
                out.append((path, "names actions/create-github-app-token"))
            m = CREDENTIAL_EXPR.search(node)
            if m:
                out.append((path, f"reads an App credential: '{m.group(0)}'"))

    walk(doc, where)
    return out


def count_steps(doc):
    """How many steps the document declares (job steps, or a composite action's runs.steps)."""
    n = 0
    if not isinstance(doc, dict):
        return 0
    jobs = doc.get("jobs")
    if isinstance(jobs, dict):
        for job in jobs.values():
            if isinstance(job, dict) and isinstance(job.get("steps"), list):
                n += len(job["steps"])
            elif isinstance(job, dict) and "uses" in job:
                n += 1  # a reusable-workflow call is one step's worth of reach
    runs = doc.get("runs")
    if isinstance(runs, dict) and isinstance(runs.get("steps"), list):
        n += len(runs["steps"])
    return n


def scan(root):
    """(files, steps, findings, errors) for the tree at `root`."""
    files = files_to_scan(root)
    steps, findings, errors = 0, [], []
    for rel in files:
        try:
            with open(os.path.join(root, rel), encoding="utf-8") as fh:
                docs = list(yaml.safe_load_all(fh))
        except (yaml.YAMLError, OSError) as err:
            errors.append(f"{rel}: does not parse: {str(err).splitlines()[0]}")
            continue
        for i, doc in enumerate(docs):
            steps += count_steps(doc)
            where = rel if len(docs) == 1 else f"{rel}#{i}"
            for path, reason in findings_in(doc, where) + fork_guard_findings(doc, where):
                findings.append(f"{path}: {reason}")
    return files, steps, findings, errors


def main(argv):
    if len(argv) != 2:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 64
    files, steps, findings, errors = scan(argv[1])
    for e in errors:
        print(f"UNPARSED {e}")
    for f in findings:
        print(f"FOUND {f}")
    print(f"ci_app_credential_scan: {len(files)} file(s), {steps} step(s), "
          f"{len(findings)} finding(s), {len(errors)} unparsed")
    if errors:
        return 3
    if findings:
        return 1
    if not files or steps == 0:
        print("ci_app_credential_scan: NOTHING SCANNED - a scan of nothing says nothing")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
