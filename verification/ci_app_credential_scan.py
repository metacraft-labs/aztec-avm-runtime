#!/usr/bin/env python3
"""ci_app_credential_scan: no workflow or local action in this repository hands a job a GitHub
App's credentials, lets a fork's code onto a self-hosted runner, runs an action by a movable ref,
or restores a cache by prefix.

Usage: ci_app_credential_scan.py <repository root>

WHY IT PARSES. The check it replaces read `setup-dev-env` steps in one workflow, line by line, and
needed BOTH `app-id` and `app-private-key` on the same step before it said anything. So the key on
its own passed, and so did a quoted key, an inline `with: {...}` mapping, a value reached through a
YAML anchor, the same step in `carry.yml`, any step that is not `setup-dev-env`, and a new workflow
file. Every one of those is the same exposure. This scanner loads each file with a YAML parser,
which resolves quoting, flow mappings and aliases exactly as the Actions runner does, and walks
EVERY node of every document. Comments are not part of the document, so prose that names these
inputs is not a finding.

WHAT IT SCANS: every `*.yml` / `*.yaml` directly under `.github/workflows/`; every `action.yml` /
`action.yaml` anywhere under `.github/` except that directory (compared by path COMPONENT, so a
sibling such as `.github/workflows-extra/` is scanned, not mistaken for it); and every local action
or reusable workflow any scanned file reaches with `uses: ./...`, wherever in the repository it
lives, followed to a fixed point. A `uses: ./...` that leaves the repository or names nothing is a
finding: an action that cannot be read has not been checked.

WHAT IT FLAGS, anywhere in a document:
  * a mapping key that names an App credential input: app-id, app-private-key, private-key,
    client-id (compared case-insensitively, with `_` and `-` treated alike);
  * a `uses:` of a token-minting action: actions/create-github-app-token, or any action whose name
    reads as an App or application token (`*app-token*`, `*application-token*`, `*github-app*`);
  * ANY read of the `secrets` context other than exactly `secrets.GITHUB_TOKEN`, inside an
    expression (`${{ ... }}`, or a whole `if:` value): `secrets.ANY_NAME`, `secrets[...]` in any
    form (`format()`, `env.N`, a literal), `toJSON(secrets)` and a bare `secrets`. This tree reads
    no secret but the job token, so an innocently named one is as much a finding as a key;
  * any mapping key `secrets` (a job's `secrets: inherit` or `secrets:` map to a local or remote
    reusable workflow, or a `workflow_call` declaring them): it hands secrets on;
  * an expression reading a variable whose name holds PRIVATE_KEY, APP_ID or CI_TOKEN_PROVIDER.

AND RULES ABOUT WHAT A JOB RUNS AND READS.
  * EVERY `uses:` THAT IS NOT LOCAL (`./...`) NAMES A FULL COMMIT: `owner/repo[/path]@<40 hex>`, or
    for a container `docker://image@sha256:<64 hex>`. A tag or a branch is a pointer its owner can
    move, so the code a job runs would change without a change here. And the line carries a
    `# <ref>` comment naming what that commit was (`# v4`, `# dev, 2026-12-18`), checked on the raw
    line because a YAML parser drops comments: a bare hash says nothing a reviewer can check a bump
    against.
  * NO CACHE IS RESTORED BY PREFIX: an `actions/cache` or `actions/cache/restore` step with
    `restore-keys` would hand the job a cache written for other inputs, which makes the cache an
    untrusted input to the build or test it feeds. Keys must be exact.

AND RULES ABOUT WHERE UNTRUSTED CODE RUNS. A job is SELF-HOSTED unless its `runs-on` is exactly one
label from GITHUB_HOSTED_LABELS below, an explicit allow-list of GitHub-hosted runner labels: a
prefix such as `ubuntu-` proves nothing, since a self-hosted runner may carry any label. A runner
group, an expression, a list of several labels, or anything else counts as self-hosted.

  * PULL_REQUEST_EVENTS (`pull_request`, `pull_request_review`, `pull_request_review_comment`) run
    a pull request's code, from a FORK as readily as from this repository. Every self-hosted job of
    a workflow they trigger must carry the FORK GUARD as its job-level `if:`:

        github.event.pull_request == null || github.event.pull_request.head.repo.full_name == github.repository

    either as the whole condition, or as one top-level `&&` conjunct written `(<guard>)`. It keys on
    the PAYLOAD, not on the event name, which is why it covers the review events; the former guard
    (`github.event_name != 'pull_request' || ...`) let them through. Any other shape is a finding,
    including one with a top-level `||`.
  * UNGUARDABLE_EVENTS (`pull_request_target`, `issue_comment`, `discussion_comment`,
    `commit_comment`, `workflow_run`) are triggered by people or runs outside this repository and
    carry no uniform payload a guard can test, so a self-hosted job reachable from one is a finding
    whatever its `if:` says.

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
TOKEN_ACTION = re.compile(r"create-github-app-token|app[-_]?token|application[-_]?token|github[-_]?app\b", re.I)
VAR_CREDENTIAL = re.compile(
    r"\bvars\s*(?:\.\s*|\[\s*['\"])[A-Za-z0-9_]*(?:PRIVATE_KEY|APP_ID|CI_TOKEN_PROVIDER)", re.I)
EXPRESSION = re.compile(r"\$\{\{(.*?)\}\}", re.S)
# A reference to the `secrets` context: the word as an identifier, not a substring of another.
SECRETS_WORD = re.compile(r"(?<![A-Za-z0-9_.\-])secrets(?![A-Za-z0-9_\-])", re.I)
# The one read this tree may make. Case-insensitive, as the Actions contexts are.
ALLOWED_SECRET = re.compile(r"secrets\s*\.\s*github_token(?![A-Za-z0-9_\-])", re.I)

# GitHub-hosted runner labels, exactly (https://docs.github.com/en/actions/using-github-hosted-runners/
# using-github-hosted-runners/about-github-hosted-runners#standard-github-hosted-runners-for-public-repositories
# and the larger-runner labels). A label not here is treated as self-hosted.
GITHUB_HOSTED_LABELS = frozenset({
    "ubuntu-latest", "ubuntu-24.04", "ubuntu-22.04", "ubuntu-24.04-arm", "ubuntu-22.04-arm",
    "windows-latest", "windows-2025", "windows-2022", "windows-11-arm",
    "macos-latest", "macos-15", "macos-14", "macos-13", "macos-15-intel",
    "macos-latest-large", "macos-15-large", "macos-14-large", "macos-13-large",
    "macos-latest-xlarge", "macos-15-xlarge", "macos-14-xlarge", "macos-13-xlarge",
})
PULL_REQUEST_EVENTS = frozenset({"pull_request", "pull_request_review", "pull_request_review_comment"})
UNGUARDABLE_EVENTS = frozenset({"pull_request_target", "issue_comment", "discussion_comment",
                                "commit_comment", "workflow_run"})
FORK_GUARD = ("github.event.pull_request == null || "
              "github.event.pull_request.head.repo.full_name == github.repository")


def is_under(path, top):
    """Is `path` inside `top`, compared by path component (never by string prefix)?"""
    return os.path.commonpath([os.path.realpath(path), os.path.realpath(top)]) == os.path.realpath(top)


def files_to_scan(root):
    """The workflow files and the action manifests under .github, as sorted repo-relative paths."""
    gh = os.path.join(root, ".github")
    wf = os.path.join(gh, "workflows")
    found = []
    if os.path.isdir(wf):
        for name in sorted(os.listdir(wf)):
            if name.endswith((".yml", ".yaml")) and os.path.isfile(os.path.join(wf, name)):
                found.append(os.path.join(wf, name))
    for dirpath, dirnames, filenames in os.walk(gh):
        dirnames.sort()
        rel = os.path.relpath(dirpath, gh).split(os.sep)
        if rel[0] == "workflows":
            continue
        for name in sorted(filenames):
            if name in ("action.yml", "action.yaml"):
                found.append(os.path.join(dirpath, name))
    return [os.path.relpath(p, root) for p in found]


def local_uses(doc):
    """Every `uses: ./...` value in a parsed document."""
    out = []

    def walk(node):
        if isinstance(node, dict):
            for k, v in node.items():
                if k == "uses" and isinstance(v, str) and v.strip().startswith("./"):
                    out.append(v.strip())
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(doc)
    return out


def resolve_local(root, ref):
    """(repo-relative file, None) for a `uses: ./...` reference, or (None, reason) when it cannot
    be read: it leaves the repository, or it names no workflow or action manifest."""
    target = os.path.join(root, ref.split("@", 1)[0])
    if not is_under(target, root):
        return None, f"local 'uses: {ref}' leaves the repository"
    if target.endswith((".yml", ".yaml")) and os.path.isfile(target):
        return os.path.relpath(target, root), None
    for name in ("action.yml", "action.yaml"):
        if os.path.isfile(os.path.join(target, name)):
            return os.path.relpath(os.path.join(target, name), root), None
    return None, f"local 'uses: {ref}' names no workflow or action manifest"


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
    """Self-hosted unless `runs-on` is exactly one label from GITHUB_HOSTED_LABELS."""
    if isinstance(runs_on, list) and len(runs_on) == 1:
        runs_on = runs_on[0]
    return not (isinstance(runs_on, str) and runs_on.strip() in GITHUB_HOSTED_LABELS)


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
        # A job that calls a reusable workflow has no runs-on of its own; the called workflow's
        # jobs are scanned in their own file, under their own triggers.
        if not isinstance(job, dict) or ("uses" in job and "runs-on" not in job):
            continue
        if not is_self_hosted(job.get("runs-on")):
            continue
        for ev in sorted(trig & UNGUARDABLE_EVENTS):
            out.append((f"{where}.jobs.{name}",
                        f"self-hosted job reachable from {ev}, which no guard can make safe"))
        pr = sorted(trig & PULL_REQUEST_EVENTS)
        if pr and not guard_holds(job.get("if")):
            out.append((f"{where}.jobs.{name}",
                        f"self-hosted job reachable from a fork's {'/'.join(pr)} without the fork guard "
                        f"(if: {job.get('if')!r})"))
    return out


FULL_SHA_REF = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(/[^@\s]+)?@[0-9a-f]{40}$")
DOCKER_DIGEST = re.compile(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$")
CACHE_ACTION = re.compile(r"^actions/cache(/restore)?@", re.I)
USES_LINE = re.compile(r"^\s*(?:-\s*)?uses:\s*['\"]?([^'\"\s#]+)['\"]?\s*(#.*)?$")


def uses_ref_problem(ref):
    """Why a `uses:` value is not pinned, or None."""
    ref = ref.strip()
    if ref.startswith("./"):
        return None
    if ref.startswith("docker://"):
        return None if DOCKER_DIGEST.match(ref) else "a container not pinned by sha256 digest"
    if "@" not in ref:
        return "no ref at all"
    return None if FULL_SHA_REF.match(ref) else "pinned by a tag, a branch or a short hash, not a full commit"


def raw_pin_comment_findings(text, where):
    """`uses:` lines that pin a remote ref with no `# <ref>` comment (the parser cannot see these)."""
    out = []
    for n, line in enumerate(text.split("\n"), 1):
        m = USES_LINE.match(line)
        if not m or m.group(1).startswith("./"):
            continue
        if m.group(2) is None or not m.group(2).lstrip("#").strip():
            out.append((f"{where}:{n}", f"'uses: {m.group(1)}' carries no '# <ref>' comment naming what it pins"))
    return out


def pin_and_cache_findings(doc, where):
    """Unpinned `uses:` values and prefix cache restores, anywhere in a parsed document."""
    out = []

    def walk(node, path):
        if isinstance(node, dict):
            uses = node.get("uses")
            if isinstance(uses, str):
                why = uses_ref_problem(uses)
                if why:
                    out.append((f"{path}.uses", f"'{uses}' is {why}"))
                if CACHE_ACTION.match(uses.strip()):
                    w = node.get("with")
                    # Any spelling of the key: compared through `norm_key`, case-insensitively and
                    # with `_` and `-` alike, so `Restore-Keys` or `restore_keys` cannot slip past.
                    if isinstance(w, dict) and any(norm_key(k) == "restore-keys" for k in w):
                        out.append((f"{path}.with.restore-keys",
                                    "a cache restored by prefix (restore-keys): keys must be exact"))
            for k, v in node.items():
                walk(v, f"{path}.{k}")
        elif isinstance(node, list):
            for i, v in enumerate(node):
                walk(v, f"{path}[{i}]")

    walk(doc, where)
    return out


def norm_key(key):
    return str(key).strip().lower().replace("_", "-")


def secret_reads(expr):
    """Every read of the `secrets` context in one expression that is not exactly
    `secrets.GITHUB_TOKEN`, as the text from the word on (trimmed for the report)."""
    bad = []
    for m in SECRETS_WORD.finditer(expr):
        if not ALLOWED_SECRET.match(expr, m.start()):
            bad.append(expr[m.start():m.start() + 40].strip())
    return bad


def findings_in(doc, where):
    """Every credential mention in a parsed document, as (path, reason) pairs."""
    out = []

    def check_string(text, path, whole_is_expression):
        exprs = [text] if whole_is_expression else EXPRESSION.findall(text)
        for e in exprs:
            for read in secret_reads(e):
                out.append((path, f"reads the secrets context other than secrets.GITHUB_TOKEN: '{read}'"))
        m = VAR_CREDENTIAL.search(text)
        if m:
            out.append((path, f"reads an App credential variable: '{m.group(0)}'"))

    def walk(node, path):
        if isinstance(node, dict):
            for k, v in node.items():
                sub = f"{path}.{k}"
                if norm_key(k) in CREDENTIAL_KEYS:
                    out.append((sub, f"App credential input '{k}'"))
                if norm_key(k) == "secrets":
                    out.append((sub, "a 'secrets:' block hands secrets on (inherit or a map)"))
                if isinstance(k, str):
                    check_string(k, sub, False)
                if k == "uses" and isinstance(v, str) and TOKEN_ACTION.search(v):
                    out.append((sub, f"uses a token-minting action: '{v}'"))
                if isinstance(v, str):
                    # A job's or step's `if:` is an expression even without `${{ }}`.
                    check_string(v, sub, k == "if")
                    if k != "uses" and re.search(r"create-github-app-token", v, re.I):
                        out.append((sub, "names actions/create-github-app-token"))
                else:
                    walk(v, sub)
        elif isinstance(node, list):
            for i, v in enumerate(node):
                sub = f"{path}[{i}]"
                if isinstance(v, str):
                    check_string(v, sub, False)
                else:
                    walk(v, sub)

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
    queue = files_to_scan(root)
    files, seen = [], set(queue)
    steps, findings, errors = 0, [], []
    while queue:
        rel = queue.pop(0)
        files.append(rel)
        try:
            with open(os.path.join(root, rel), encoding="utf-8") as fh:
                text = fh.read()
            docs = list(yaml.safe_load_all(text))
        except (yaml.YAMLError, OSError) as err:
            errors.append(f"{rel}: does not parse: {str(err).splitlines()[0]}")
            continue
        for path, reason in raw_pin_comment_findings(text, rel):
            findings.append(f"{path}: {reason}")
        for i, doc in enumerate(docs):
            steps += count_steps(doc)
            where = rel if len(docs) == 1 else f"{rel}#{i}"
            for path, reason in (findings_in(doc, where) + fork_guard_findings(doc, where)
                                 + pin_and_cache_findings(doc, where)):
                findings.append(f"{path}: {reason}")
            # FOLLOW EVERY LOCAL ACTION AND REUSABLE WORKFLOW, wherever it lives.
            for ref in local_uses(doc):
                target, why = resolve_local(root, ref)
                if target is None:
                    findings.append(f"{where}: {why}")
                elif target not in seen:
                    seen.add(target)
                    queue.append(target)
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
