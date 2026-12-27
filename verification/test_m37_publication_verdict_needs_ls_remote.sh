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
#                unverified too, and not zero;
#   diverged     a remote whose heads sit at another commit and carry no codetracer or blocktracer,
#                while the clone's refs still remember both: the positive control, the working
#                branch and the tip must FAIL, so every verdict is shown to read the remote and none
#                the local refs.
#
# INCOMPLETE LISTINGS. `git` on the check's PATH is a shim that runs the real git for everything
# except `ls-remote … origin`, which it logs (so each run is seen to ask origin exactly once, with
# prompts off) and, per arm, answers the way a damaged listing would. The origin is the leaked
# remote and every one of these listings leaves `wasm/webpage` out, so any verdict taken from one
# passes ZERO falsely:
#   exit1        the real listing, then exit 1 -- a parseable listing from a git that failed (a
#                write that fails part-way, ulimit -f, does exactly this): the exit-status rule;
#   hang         the real listing, then no exit (M37_BOUND=2): the bound;
#   midline      the real listing, then a line cut mid-name with no final newline;
#   badsmall     the real listing with spaces for TABs;
#   badlarge     the real listing, then 3000 space-separated lines (>64 KiB, past a pipe buffer);
#   nul          the real listing, then a ref name carrying a NUL byte.
# Each must be `publication unverified` with its own named reason, no verdict, and the check's
# summary must show exactly that: four assertions fewer than the clean arm and one failure more.
#
# THE CHECK'S NEGATIVE CONTROL is tested both ways: in `control-red` the scratch clone rewrites the
# unreachable loopback URL (url.<clean>.insteadOf) so it answers, and the control must go red; in
# `proxy` an HTTPS_PROXY on a dead loopback port (127.0.0.7:9) is in the environment, and the
# control must still go direct to port 1 rather than report the proxy's refusal.
#
# Every other assertion of the check fails here (the scratch commit is not the reconciled Noir
# tree); this test reads only the publication lines, the check's own negative and parser controls,
# none of which depends on the checkout's history, and the check's summary counts.
#
# NEGATIVE CONTROL (--mutate): an unmutated copy of the check must pass this test; then each copy
# with one rule removed must fail it ON THE ARM THAT RULE EXISTS FOR -- a non-zero exit alone is not
# a kill, since a child that cannot run exits non-zero too. Prints "MUTATION KILLED" for each.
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
command -v timeout >/dev/null 2>&1 || die "timeout (GNU coreutils) is required"

# Hermetic git: no repository named by the caller's environment (inside a git hook GIT_DIR names
# the caller's own repository, and the fixture below would write refs and a remote into it), no
# host url rewrites, hooks, signing, ssh command or proxy reach the scratch repositories or the check.
GIT_LOCAL_VARS="$(git rev-parse --local-env-vars)" || die "git rev-parse --local-env-vars failed"
while IFS= read -r v; do
  [ -n "$v" ] && unset "$v"
done <<<"$GIT_LOCAL_VARS"
unset GIT_SSH GIT_SSH_COMMAND HTTPS_PROXY HTTP_PROXY ALL_PROXY https_proxy http_proxy all_proxy
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=m37-test GIT_AUTHOR_EMAIL=m37-test@example.invalid
export GIT_COMMITTER_NAME=m37-test GIT_COMMITTER_EMAIL=m37-test@example.invalid

S="$(mktemp -d)" || die "mktemp failed"
trap 'rm -rf "$S"' EXIT

if [ "${1:-}" = "--mutate" ]; then
  # Run the child through bash at an absolute path: a slashless $0 (`cd verification && bash
  # test_….sh --mutate`) is looked up on PATH, fails 127, and would read as a kill.
  SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  [ -f "$SELF" ] || die "cannot resolve this test's own path ($SELF)"
  # Each mutation: a sed script that removes one rule, and the FAIL line it must produce.
  #   unmutated          no change: the child must PASS, or no kill below means anything.
  #   fallback           a failed listing is answered from the local remote-tracking refs again.
  #   verdict-anyway     the verdicts are taken over whatever came back, an empty listing included.
  #   status-discarded   ls-remote's exit status is thrown away (`|| rc=$?` -> `|| true`).
  #   unbounded          ls-remote runs without `timeout`.
  #   midline-unguarded  the ends-mid-line guard is gone.
  #   piped-line-check   the line check is the old `grep -nv … | head -n1` under pipefail.
  #   cntrl-allowed      a control byte (NUL) passes as part of a ref name.
  #   prompts-allowed    ls-remote may prompt for credentials again.
  #   control-constant   the check's negative control passes whatever happens.
  #   proxy-honoured     the negative control goes through the environment's proxy.
  cat >"$S/unmutated.sed" <<'EOF'
EOF
  cat >"$S/fallback.sed" <<'EOF'
s/^if published_heads "\$M37_BOUND" origin; then$/if published_heads "$M37_BOUND" origin || { LISTING="$(git -C "$NOIR" for-each-ref --format='%(refname)' refs\/remotes\/origin)"; [ -n "$LISTING" ]; }; then/
EOF
  cat >"$S/verdict-anyway.sed" <<'EOF'
s/^if published_heads "\$M37_BOUND" origin; then$/published_heads "$M37_BOUND" origin; if true; then/
EOF
  cat >"$S/status-discarded.sed" <<'EOF'
s/ 2>"\$d\/err" || rc=\$?$/ 2>"$d\/err" || true/
EOF
  cat >"$S/unbounded.sed" <<'EOF'
s/timeout -k 5 "\$bound" git -C/git -C/
EOF
  cat >"$S/midline-unguarded.sed" <<'EOF'
s/^  elif \[ -n "\$(tail -c1 "\$d\/out")" \]; then$/  elif false; then/
EOF
  cat >"$S/piped-line-check.sed" <<'EOF'
s/^    LC_ALL=C grep -a -n -v -m1 -E /    { grep -nvE /
s/^      "\$d\/out" >"\$d\/bad" 2>"\$d\/grep-err" || grc=\$?$/      "$d\/out" | head -n1 >"$d\/bad" \&\& [ -s "$d\/bad" ]; } || grc=1/
EOF
  cat >"$S/cntrl-allowed.sed" <<'EOF'
s/\[^\[:space:\]\[:cntrl:\]\]+/[^[:space:]]+/
EOF
  cat >"$S/prompts-allowed.sed" <<'EOF'
s/^  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="" SSH_ASKPASS="" \\$/  \\/
EOF
  cat >"$S/control-constant.sed" <<'EOF'
s/^   && str_has_sub "\$LISTING_WHY" "\$UNREACHABLE exited 128: "; then$/   || true; then/
EOF
  cat >"$S/proxy-honoured.sed" <<'EOF'
s/ "\$UNREACHABLE" -c http.proxy= / "$UNREACHABLE" /
EOF
  expect() { # <mutation> -- the FAIL line (a prefix of it) that rule's arm must print
    case "$1" in
      fallback)          echo "unreachable: a verdict was taken although the listing failed" ;;
      verdict-anyway)    echo "empty: a verdict was taken although the listing failed" ;;
      status-discarded)  echo "exit1: a verdict was taken although the listing failed" ;;
      unbounded)         echo "hang: a verdict was taken although the listing failed" ;;
      midline-unguarded) echo "midline: a verdict was taken although the listing failed" ;;
      piped-line-check)  echo "badlarge: a verdict was taken although the listing failed" ;;
      cntrl-allowed)     echo "nul: a verdict was taken although the listing failed" ;;
      prompts-allowed)   echo "clean: the ls-remote of origin does not run with prompts off" ;;
      control-constant)  echo "control-red: the check's negative control did not go red" ;;
      proxy-honoured)    echo "proxy: the check's negative control did not go direct" ;;
    esac
  }
  for m in unmutated fallback verdict-anyway status-discarded unbounded midline-unguarded \
           piped-line-check cntrl-allowed prompts-allowed control-constant proxy-honoured; do
    mkdir -p "$S/$m/verification"
    cp "$SUBJECT/verification/lib.sh" "$SUBJECT/verification/lib_m37.sh" "$S/$m/verification/"
    ln -s "$SUBJECT/diffsim" "$S/$m/diffsim" || die "ln failed"
    sed -f "$S/$m.sed" "$SUBJECT/$CHECK" >"$S/$m/$CHECK" || die "sed failed for mutation '$m'"
    chmod +x "$S/$m/$CHECK"
    if [ "$m" != unmutated ] && cmp -s "$SUBJECT/$CHECK" "$S/$m/$CHECK"; then
      fail "mutation '$m' changed nothing: the text it targets is gone from $CHECK"
      continue
    fi
    rc=0
    M37_PUBLICATION_TEST_SUBJECT="$S/$m" bash "$SELF" >"$S/$m.log" 2>&1 || rc=$?
    if [ "$m" = unmutated ]; then
      if [ "$rc" -eq 0 ] && grep -qx "$TEST_NAME: PASS" "$S/$m.log"; then
        pass "the test passes against an unmutated copy built the same way, so a failure below is the mutation's"
      else
        fail "the test FAILS against an unmutated copy of the check (exit $rc), so no kill below means anything; see below"
        cat "$S/$m.log" >&2
      fi
      continue
    fi
    want="$(expect "$m")"
    if [ "$rc" -ne 0 ] && grep -qF -- "  FAIL $want" "$S/$m.log" && ! grep -q 'cannot run:' "$S/$m.log"; then
      echo "MUTATION KILLED: $m"
      pass "the test fails against the '$m' mutation, on its own arm  [$want]"
    else
      fail "the test does not fail against the '$m' mutation as it should (exit $rc; wanted [FAIL $want]); see below"
      cat "$S/$m.log" >&2
    fi
  done
  finish
  exit 0   # finish exits only on failure
fi

# --- the scratch workspace ------------------------------------------------------------------------
WS="$S/ws"
NOIR="$WS/noir"
mkdir -p "$WS" || die "mkdir failed"
ln -s "$SUBJECT" "$WS/aztec-avm-runtime" || die "ln failed"
git -c init.defaultBranch=scratch init -q "$NOIR" || die "git init failed"
TIP="$(git -C "$NOIR" commit-tree -m 'scratch blocktracer tip' "$(git -C "$NOIR" mktree </dev/null)")" \
  || die "commit-tree failed"
git -C "$NOIR" update-ref refs/heads/blocktracer "$TIP" || die "update-ref failed"
OTHER="$(git -C "$NOIR" commit-tree -m 'a commit the clone never had as a head' "$(git -C "$NOIR" mktree </dev/null)" -p "$TIP")" \
  || die "commit-tree failed"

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
# Diverged: five heads at another commit, none of them codetracer or blocktracer.
git -c init.defaultBranch=scratch init -q --bare "$S/diverged.git" || die "git init failed"
git -C "$NOIR" push -q "$S/diverged.git" "$OTHER:refs/heads/master" "$OTHER:refs/heads/wasm/extract-from-fork" \
  "$OTHER:refs/heads/wasm/upstream-clean" "$OTHER:refs/heads/feature/one" "$OTHER:refs/heads/feature/two" \
  || die "push to the diverged remote failed"

# The fixture's own controls: the local refs are stale (five heads, no wasm/webpage), and the
# leaked remote really does publish wasm/webpage, so a zero there can only come from the wrong source.
LOCAL="$(git -C "$NOIR" for-each-ref --format='%(refname)' refs/remotes/origin)"
assert_eq "fixture: the clone remembers five published heads" "5" "$(printf '%s\n' "$LOCAL" | grep -c .)"
assert_eq "fixture: …and no wasm/webpage among them" "0" "$(printf '%s\n' "$LOCAL" | grep -c 'wasm/webpage')"
assert_eq "fixture: the leaked remote does publish wasm/webpage" "1" \
  "$(git ls-remote --heads "$S/leaked.git" | grep -c 'refs/heads/wasm/webpage$')"
assert_eq "fixture: the diverged remote publishes five heads, none at the tip, none codetracer or blocktracer" "5 0" \
  "$(git ls-remote --heads "$S/diverged.git" | grep -c .) $(git ls-remote --heads "$S/diverged.git" | grep -cE "$TIP|codetracer|blocktracer")"

# --- the git shim ---------------------------------------------------------------------------------
REAL_GIT="$(command -v git)"
mkdir -p "$S/bin" || die "mkdir failed"
{
  printf '#!/usr/bin/env bash\nreal=%q\n' "$REAL_GIT"
  cat <<'EOF'
# The test's git: the real one, except `ls-remote … origin`, which is logged with the prompt
# settings it ran under and answered per M37_SHIM_MODE (every damaged mode leaves wasm/webpage out).
is_ls=0
for a in "$@"; do [ "$a" = ls-remote ] && is_ls=1; done
if [ "$is_ls" = 1 ] && [ "${*: -1}" = origin ]; then
  printf 'prompt=%s askpass=%s ssh_askpass=%s ssh_command=%s\n' "${GIT_TERMINAL_PROMPT-<unset>}" \
    "${GIT_ASKPASS-<unset>}" "${SSH_ASKPASS-<unset>}" "${GIT_SSH_COMMAND-<unset>}" >>"$M37_SHIM_LOG"
  z=0000000000000000000000000000000000000000
  real_listing() { "$real" "$@" | grep -v 'refs/heads/wasm/webpage$'; }
  case "${M37_SHIM_MODE:-real}" in
    real)     exec "$real" "$@" ;;
    exit1)    real_listing "$@"; exit 1 ;;
    hang)     real_listing "$@"; exec sleep 8 ;;
    midline)  real_listing "$@"; printf '%s\trefs/heads/wasm/web' "$z"; exit 0 ;;
    badsmall) real_listing "$@" | tr '\t' ' '; exit 0 ;;
    badlarge) real_listing "$@"; for i in $(seq 1 3000); do printf '%s refs/heads/pad/%05d\n' "$z" "$i"; done; exit 0 ;;
    nul)      real_listing "$@"; printf '%s\trefs/heads/wasm/web\0page\n' "$z"; exit 0 ;;
    *)        echo "git shim: unknown M37_SHIM_MODE $M37_SHIM_MODE" >&2; exit 2 ;;
  esac
fi
exec "$real" "$@"
EOF
} >"$S/bin/git" || die "writing the git shim failed"
chmod +x "$S/bin/git" || die "chmod failed"

# --- the arms -------------------------------------------------------------------------------------
VERDICTS=(
  "the remote ref listing is not empty"
  "wasm/webpage appears in ZERO published refs"
  "…and the same predicate finds the branches that ARE published"
  "…and finds the working branch itself"
  "the working branch's tip is reachable from a published ref"
)

# run_arm <name> <origin url> [shim mode] [bound] [env assignment...] -- the check's output in
# $S/<name>.log, its exit status in RC, its summary counts in N_ASSERT / N_FAIL.
run_arm() {
  local name="$1" url="$2" mode="${3:-real}" bound="${4:-60}"
  shift 2; shift $(( $# < 2 ? $# : 2 ))
  git -C "$NOIR" remote set-url origin "$url" || die "set-url failed"
  : >"$S/$name.calls"
  RC=0
  env PATH="$S/bin:$PATH" M37_SHIM_MODE="$mode" M37_SHIM_LOG="$S/$name.calls" M37_BOUND="$bound" "$@" \
    timeout -k 5 300 "$WS/aztec-avm-runtime/$CHECK" >"$S/$name.log" 2>&1 || RC=$?
  local summary
  summary="$(sed -n 's/^verify_noir_base_is_reconciled: \([0-9][0-9]*\) assertion(s), \([0-9][0-9]*\) failure(s)$/\1 \2/p' "$S/$name.log")"
  N_ASSERT="${summary% *}" N_FAIL="${summary#* }"
  note "arm $name: origin $url, shim $mode, bound ${bound}s; the check exited $RC [$summary]. Its publication lines:"
  grep -E 'ref listing|wasm/webpage|ARE published|working branch itself|tip is reachable|publication|negative control|parser control' \
    "$S/$name.log" | sed 's/^/        /'
}
has() { grep -qF -- "$2" "$S/$1.log"; }

one_call() { # <arm> -- the check asked origin exactly once, with every prompt off
  local arm="$1"
  assert_eq "$arm: the check runs ls-remote against origin exactly once" "1" "$(grep -c . "$S/$arm.calls")"
  if [ "$(head -n1 "$S/$arm.calls")" = "prompt=0 askpass= ssh_askpass= ssh_command=ssh -o BatchMode=yes" ]; then
    pass "$arm: the ls-remote of origin runs with prompts off (no terminal prompt, no askpass, ssh in batch mode)"
  else
    fail "$arm: the ls-remote of origin does not run with prompts off  [$(head -n1 "$S/$arm.calls")]"
  fi
}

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

verdicts_pass() { # <arm> -- origin answered: every verdict taken from it, and passing
  local arm="$1" v
  for v in "${VERDICTS[@]}"; do
    if has "$arm" "  ok   $v"; then
      pass "$arm: verdict taken from the listing, and passing: [$v]"
    else
      fail "$arm: no passing verdict line: [$v]"
    fi
  done
  if has "$arm" "  FAIL publication unverified"; then
    fail "$arm: publication unverified although origin answered"
  else
    pass "$arm: origin answered, so the publication is verified"
  fi
}

unverified_arm() { # <arm> <origin url> <reason the check must give> [shim mode] [bound]
  local arm="$1" url="$2" why="$3" v
  run_arm "$arm" "$url" "${4:-real}" "${5:-60}"
  if has "$arm" "  FAIL publication unverified: "; then
    pass "$arm: the check reports publication unverified"
  else
    fail "$arm: the check does NOT report publication unverified"
  fi
  if has "$arm" "$why"; then
    pass "$arm: …for the reason this arm creates  [$why]"
  else
    fail "$arm: …but not for the reason this arm creates  [$why]"
  fi
  for v in "${VERDICTS[@]}"; do
    if has "$arm" "  ok   $v" || has "$arm" "  FAIL $v"; then
      fail "$arm: a verdict was taken although the listing failed: [$v]"
    else
      pass "$arm: no verdict taken: [$v]"
    fi
  done
  # The check exits 1 in every arm here (its other assertions are about the real Noir tree), so
  # the exit status says nothing; its summary does. Unverified = the five verdicts replaced by one
  # failure: four assertions fewer than the clean arm, one failure more.
  assert_eq "$arm: the check's summary counts the unverified publication as one failure in place of five verdicts" \
    "$((CLEAN_ASSERT - 4)) $((CLEAN_FAIL + 1))" "$N_ASSERT $N_FAIL"
  one_call "$arm"
  control_lines "$arm"
}

run_arm clean "$S/clean.git"
CLEAN_ASSERT="$N_ASSERT" CLEAN_FAIL="$N_FAIL"
assert_ge "clean: the check printed its summary line" 1 "${CLEAN_ASSERT:-0}"
verdicts_pass clean
one_call clean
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
one_call leaked

run_arm diverged "$S/diverged.git"
for v in "the remote ref listing is not empty" "wasm/webpage appears in ZERO published refs"; do
  if has diverged "  ok   $v"; then pass "diverged: [$v] passes over the remote's heads"; else fail "diverged: [$v] does not pass"; fi
done
for v in "…and the same predicate finds the branches that ARE published" "…and finds the working branch itself" \
         "the working branch's tip is reachable from a published ref"; do
  if has diverged "  FAIL $v"; then
    pass "diverged: [$v] FAILS: the remote publishes no such head, whatever the clone remembers"
  else
    fail "diverged: [$v] does not fail, so it was read from somewhere other than the remote"
  fi
done
one_call diverged

unverified_arm unreachable "https://127.0.0.1:1/x.git" "git ls-remote --heads origin exited 128: "
unverified_arm missing "$S/no-such-remote.git" "git ls-remote --heads origin exited 128: "
unverified_arm empty "$S/empty.git" "git ls-remote --heads origin exited 0 and listed no heads"
unverified_arm exit1 "$S/leaked.git" "git ls-remote --heads origin exited 1: " exit1
unverified_arm hang "$S/leaked.git" "git ls-remote --heads origin did not finish within 2s" hang 2
unverified_arm midline "$S/leaked.git" "the listing of origin ends mid-line" midline
unverified_arm badsmall "$S/leaked.git" "line 1 of the listing of origin is not <object id> TAB refs/heads/<name>: " badsmall
unverified_arm badlarge "$S/leaked.git" "line 6 of the listing of origin is not <object id> TAB refs/heads/<name>: " badlarge
unverified_arm nul "$S/leaked.git" "line 6 of the listing of origin is not <object id> TAB refs/heads/<name>: " nul

# The check's negative control must be able to go red: here the unreachable URL answers.
git -C "$NOIR" config "url.$S/clean.git.insteadOf" "https://127.0.0.1:1/x.git" || die "git config failed"
run_arm control-red "$S/clean.git"
git -C "$NOIR" config --unset "url.$S/clean.git.insteadOf" || die "git config --unset failed"
if has control-red "  FAIL negative control" && ! has control-red "  ok   negative control"; then
  pass "control-red: the check's negative control goes red when the unreachable URL answers"
else
  fail "control-red: the check's negative control did not go red although the unreachable URL answered"
fi
verdicts_pass control-red

# …and must test port 1 itself, not whatever a proxy in the environment answers. The proxy has
# its own loopback address, 127.0.0.7, which curl names in its refusal whenever it went through it
# ("… via 127.0.0.7 …", or "Failed to connect to 127.0.0.7 port 9" on older curl).
run_arm proxy "$S/clean.git" real 60 HTTPS_PROXY=http://127.0.0.7:9 NO_PROXY=
CTL="$(grep -E '^  ok   negative control' "$S/proxy.log" | grep -v '127\.0\.0\.7')"
if [ -n "$CTL" ]; then
  pass "proxy: the check's negative control goes direct to the loopback, past the environment's proxy"
else
  fail "proxy: the check's negative control did not go direct: [$(grep 'negative control' "$S/proxy.log")]"
fi

finish
