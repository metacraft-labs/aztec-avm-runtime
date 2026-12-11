#!/usr/bin/env bash
# test_m37_publication_verdict_needs_ls_remote
#
# `verify_noir_base_is_reconciled` ends with publication verdicts about the Noir fork: ZERO
# `wasm/webpage` refs are published, the positive control that the same predicate finds the
# published mainline (`codetracer`), the working branch is published, and so is its tip. Each is a
# statement about what the REMOTE publishes now, so each must come from one successful, complete
# `git ls-remote --heads origin`, all of them over the same bytes. A clone's remote-tracking refs
# say what it fetched last, which can predate a push, so they never yield a verdict; and a listing
# that fails, comes back empty or does not parse must be reported as `publication unverified` and
# fail -- never as zero forbidden refs.
#
# HOW. The check reads the Noir checkout at `$WORKSPACE_ROOT/noir`, and lib.sh derives
# WORKSPACE_ROOT from the logical path of the script that sources it. So this test builds a scratch
# workspace in which `aztec-avm-runtime` is a symbolic link to the repository under test and `noir`
# is a scratch repository whose `blocktracer` is one commit. That repository's remote-tracking refs
# were fetched from a "published" bare repository with five heads (codetracer, blocktracer and
# three others) and no `wasm/webpage`. Only `origin`'s URL changes between arms:
#
#   clean        that bare repository: every verdict is taken, and every one passes;
#   leaked       the same five heads plus `wasm/webpage`, pushed AFTER the local fetch, so the
#                local refs still say zero: the ZERO verdict must FAIL and count the published ref;
#   unreachable  https://127.0.0.1:1/x.git, where nothing listens: `publication unverified`;
#   missing      a path with no repository at it -- the same failure without any network;
#   empty        a bare repository with no heads: ls-remote exits 0 and lists nothing, which is
#                unverified too, and not zero.
#
# Every other assertion of the check fails here (the scratch commit is not the reconciled Noir
# tree); this test reads only the publication lines and the check's own negative and parser
# controls, none of which depends on the checkout's history.
#
# NEGATIVE CONTROL (--mutate): two copies of the check with the defect put back -- a failed listing
# answered from the local remote-tracking refs, and the verdicts taken over whatever listing came
# back -- must each fail this test. Prints "MUTATION KILLED" for each.
#
# Usage: test_m37_publication_verdict_needs_ls_remote.sh [--mutate]
TEST_NAME=test_m37_publication_verdict_needs_ls_remote
. "$(dirname "$0")/lib.sh"
set -uo pipefail

CHECK=verification/verify_noir_base_is_reconciled.sh
# The repository whose check is under test: this one, or a mutated copy (--mutate).
SUBJECT="${M37_PUBLICATION_TEST_SUBJECT:-$REPO_ROOT}"
[ -f "$SUBJECT/$CHECK" ] || die "no $SUBJECT/$CHECK"
command -v git >/dev/null 2>&1 || die "git is required"

S="$(mktemp -d)" || die "mktemp failed"
trap 'rm -rf "$S"' EXIT

if [ "${1:-}" = "--mutate" ]; then
  # fallback:       a failed listing is answered from the local remote-tracking refs again.
  # verdict-anyway: the verdicts are taken over whatever came back, an empty listing included.
  for m in fallback verdict-anyway; do
    mkdir -p "$S/$m/verification"
    cp "$SUBJECT/verification/lib.sh" "$SUBJECT/verification/lib_m37.sh" "$S/$m/verification/"
    # shellcheck disable=SC2016 # the sed scripts write shell text, so its $ must stay literal
    case "$m" in
      fallback)
        sed 's/^if published_heads origin; then$/if published_heads origin || { LISTING="$(git -C "$NOIR" for-each-ref --format='"'"'%(refname)'"'"' refs\/remotes\/origin)"; [ -n "$LISTING" ]; }; then/' \
          "$SUBJECT/$CHECK" >"$S/$m/$CHECK" ;;
      verdict-anyway)
        sed 's/^if published_heads origin; then$/published_heads origin; if true; then/' \
          "$SUBJECT/$CHECK" >"$S/$m/$CHECK" ;;
    esac
    chmod +x "$S/$m/$CHECK"
    if cmp -s "$SUBJECT/$CHECK" "$S/$m/$CHECK"; then
      fail "mutation '$m' changed nothing: the text it targets is gone from $CHECK"
      continue
    fi
    M37_PUBLICATION_TEST_SUBJECT="$S/$m" "$0" >"$S/$m.log" 2>&1
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "MUTATION KILLED: $m"
      pass "the test fails against the '$m' mutation"
    else
      fail "the test PASSES against the '$m' mutation; see below"
      cat "$S/$m.log" >&2
    fi
  done
  finish
  exit 0   # finish exits only on failure
fi

# Hermetic git: no host url rewrites, hooks or signing reach the scratch repositories or the check.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=m37-test GIT_AUTHOR_EMAIL=m37-test@example.invalid
export GIT_COMMITTER_NAME=m37-test GIT_COMMITTER_EMAIL=m37-test@example.invalid

# --- the scratch workspace ------------------------------------------------------------------------
WS="$S/ws"
NOIR="$WS/noir"
mkdir -p "$WS" || die "mkdir failed"
ln -s "$SUBJECT" "$WS/aztec-avm-runtime" || die "ln failed"
git -c init.defaultBranch=scratch init -q "$NOIR" || die "git init failed"
TIP="$(git -C "$NOIR" commit-tree -m 'scratch blocktracer tip' "$(git -C "$NOIR" mktree </dev/null)")" \
  || die "commit-tree failed"
git -C "$NOIR" update-ref refs/heads/blocktracer "$TIP" || die "update-ref failed"

# What is published, and what the clone remembers of it.
git -c init.defaultBranch=scratch init -q --bare "$S/clean.git" || die "git init failed"
git -C "$NOIR" push -q "$S/clean.git" "$TIP:refs/heads/codetracer" "$TIP:refs/heads/blocktracer" \
  "$TIP:refs/heads/master" "$TIP:refs/heads/wasm/extract-from-fork" "$TIP:refs/heads/wasm/upstream-clean" \
  || die "push to the clean remote failed"
git -C "$NOIR" remote add origin "$S/clean.git" || die "remote add failed"
git -C "$NOIR" fetch -q origin || die "fetch failed"
git clone -q --bare "$S/clean.git" "$S/leaked.git" || die "clone failed"
git -C "$S/leaked.git" update-ref refs/heads/wasm/webpage "$TIP" || die "update-ref failed"
git -c init.defaultBranch=scratch init -q --bare "$S/empty.git" || die "git init failed"

# The fixture's own controls: the local refs are stale (five heads, no wasm/webpage), and the
# leaked remote really does publish wasm/webpage, so a zero there can only come from the wrong source.
LOCAL="$(git -C "$NOIR" for-each-ref --format='%(refname)' refs/remotes/origin)"
assert_eq "fixture: the clone remembers five published heads" "5" "$(printf '%s\n' "$LOCAL" | grep -c .)"
assert_eq "fixture: …and no wasm/webpage among them" "0" "$(printf '%s\n' "$LOCAL" | grep -c 'wasm/webpage')"
assert_eq "fixture: the leaked remote does publish wasm/webpage" "1" \
  "$(git ls-remote --heads "$S/leaked.git" | grep -c 'refs/heads/wasm/webpage$')"

# --- the arms -------------------------------------------------------------------------------------
VERDICTS=(
  "the remote ref listing is not empty"
  "wasm/webpage appears in ZERO published refs"
  "…and the same predicate finds the branches that ARE published"
  "…and finds the working branch itself"
  "the working branch's tip is reachable from a published ref"
)

# run_arm <name> <origin url> -- the check's output in $S/<name>.log, its exit status in RC.
run_arm() {
  local name="$1" url="$2"
  git -C "$NOIR" remote set-url origin "$url" || die "set-url failed"
  RC=0
  M37_BOUND=60 timeout -k 5 300 "$WS/aztec-avm-runtime/$CHECK" >"$S/$name.log" 2>&1 || RC=$?
  note "arm $name: origin $url; the check exited $RC. Its publication lines:"
  grep -E 'ref listing|wasm/webpage|ARE published|working branch itself|tip is reachable|publication|negative control|parser control' \
    "$S/$name.log" | sed 's/^/        /'
}
has() { grep -qF -- "$2" "$S/$1.log"; }

control_lines() { # <arm> -- the check's own negative and parser controls ran and passed
  local arm="$1"
  if grep -qE '^  ok   negative control' "$S/$arm.log"; then
    pass "$arm: the check's negative control (an unreachable origin is unverified) ran and passed"
  else
    fail "$arm: no passing negative-control line from the check"
  fi
  if grep -qE '^  ok   parser control' "$S/$arm.log"; then
    pass "$arm: the check's remote-tracking-schema parser control ran and passed"
  else
    fail "$arm: no passing parser-control line from the check"
  fi
}

unverified_arm() { # <arm> <origin url>
  local arm="$1" v
  run_arm "$arm" "$2"
  if has "$arm" "  FAIL publication unverified"; then
    pass "$arm: the check reports publication unverified"
  else
    fail "$arm: the check does NOT report publication unverified"
  fi
  for v in "${VERDICTS[@]}"; do
    if has "$arm" "  ok   $v" || has "$arm" "  FAIL $v"; then
      fail "$arm: a verdict was taken although the listing failed: [$v]"
    else
      pass "$arm: no verdict taken: [$v]"
    fi
  done
  if [ "$RC" -ne 0 ]; then
    pass "$arm: the check exits non-zero  [$RC]"
  else
    fail "$arm: the check exits 0 with publication unverified"
  fi
  control_lines "$arm"
}

run_arm clean "$S/clean.git"
for v in "${VERDICTS[@]}"; do
  if has clean "  ok   $v"; then
    pass "clean: verdict taken from the listing, and passing: [$v]"
  else
    fail "clean: no passing verdict line: [$v]"
  fi
done
if has clean "  FAIL publication unverified"; then
  fail "clean: publication unverified although origin answered"
else
  pass "clean: origin answered, so the publication is verified"
fi
control_lines clean

run_arm leaked "$S/leaked.git"
if has leaked "  FAIL wasm/webpage appears in ZERO published refs  expected [0], got [1]"; then
  pass "leaked: the ZERO verdict fails and counts the published wasm/webpage, not the stale local refs"
else
  fail "leaked: the ZERO verdict does not count the published wasm/webpage"
fi
if has leaked "  FAIL publication unverified"; then
  fail "leaked: publication unverified although origin answered"
else
  pass "leaked: origin answered, so the publication is verified"
fi

unverified_arm unreachable "https://127.0.0.1:1/x.git"
unverified_arm missing "$S/no-such-remote.git"
unverified_arm empty "$S/empty.git"

finish
