#!/usr/bin/env bash
# lib_l1_settled_tx.sh — shared machinery for L1's three checks.
#
# L1 is the second milestone of the LIVE-CHAIN REPLAY campaign
# (codetracer-specs/Planned-Work/Aztec-Live-Chain-Replay.milestones.org).
#
# ─────────────────────────────────────────────────────────────────────────────
# THIS FILE DELIBERATELY SOURCES L0's LIB AND REUSES ITS PROBE RUNNER.
#
# `l0_probe`, `l0_run_probe` and `l0_field` are not L0-specific: they are a bounded `node` run, an
# exit-status assertion, a transcript-completeness refusal through `lib.sh`'s ONE implementation,
# and a `key value` reader. CAMPAIGN-BRIEF.md's rule about transcript checks is that "three
# implementations are three chances for the next transcript check to be written without one", and
# `verify_transcript_truncation_detection_uniform` asserts that every comparer reaches
# `require_complete_transcript`. Writing a second copy here would be the fourth spelling.
#
# What IS L1's own is the work directory: `L0_WORK` is set BEFORE the source so the probes land in
# `~/.cache/aztec-l1-settled-tx` and not in L0's directory. Two milestones sharing one work
# directory is state you did not produce, and this campaign has paid for that more than once.
# (`require_work_dir`'s flock is per directory, so this also means an L0 check and an L1 check can
# never contend for the same lock.)

L0_WORK="${L1_WORK:-$HOME/.cache/aztec-l1-settled-tx}"
export L0_WORK
L1_WORK="$L0_WORK"
export L1_WORK

. "$VERIFY_DIR/lib_l0_node_client.sh"

# Sources and tools are the EXECUTED tree's (lib_historical_replay.sh); the fixtures and the
# capture script are the working tree's, because the corpus is what the floors guard.
L1_SRC="$REPLAY_DIR/src"
L1_TOOLS="$REPLAY_DIR/tools"
L1_FIXTURE_DIR="$REPO_ROOT/replay/fixtures"
L1_CAPTURE_SCRIPT="$REPO_ROOT/replay/tools/capture_settled_fixture.mjs"
export L1_SRC L1_TOOLS L1_FIXTURE_DIR L1_CAPTURE_SCRIPT

# The fixtures this milestone committed. Named here so a check can assert the SET rather than
# whichever files happen to be on disk — a fixture that vanished must be a failure, and a fixture
# that appeared without being declared must be one too.
L1_FIXTURES=(testnet_settled_tx.json testnet_private_only_tx.json)
export L1_FIXTURES

# L2'S FIXTURES, DECLARED HERE AND NOT MIXED INTO L1'S, AND THE SEPARATION IS THE POINT.
#
# THIS GUARD CAUGHT L2, WHICH IS WHY IT IS BEING EXTENDED RATHER THAN LOOSENED. L2 captured two new
# recordings into the same directory, and all three L1 checks went from 0 failures to 1 — the same
# failure, naming both new files. That is the assertion doing exactly what its comment says: "a
# fixture that appeared without being declared must be one too." Deleting the assertion, or
# replacing the exact-set comparison with a subset one, would have made the finding go away instead
# of the gap.
#
# They are a SEPARATE array because L1's checks must keep asserting L1's set. Every L1 assertion is
# over recordings whose transactions can never be re-captured, and folding L2's files into
# `L1_FIXTURES` would mean an L1 check silently passing over an L2 artefact. `L1_ALL_FIXTURES` is
# the union, used for the directory-contents comparison alone.
L2_FIXTURES=(testnet_settled_tx_refblock.json testnet_replay_tx.json testnet_replay_tx_proof.json)
export L2_FIXTURES

# L5's is a DIFFERENT KIND OF FIXTURE and it is declared separately for that reason.
#
# L1's and L2's are RECORDED JSON-RPC SESSIONS — a `calls` array, played back by `fixtureFetch`,
# each carrying a `provenance.capturedBy` naming the script that could take another one.
# `chain_contract_classes.json` is not a session: it is four numbers per contract, read once from
# each live chain through `getContract` and `getContractClass`, and it exists so L5's resolver arms
# can prove an artifact against numbers that did not come from the artifact. Folding it into
# `L1_ALL_FIXTURES` would put it through the `capturedBy` loop above, which would assert a
# playback property of a file that is not a playback.
#
# It is still in the SET below, because the set assertion's whole purpose is that an undeclared
# fixture is a finding.
L5_FIXTURES=(chain_contract_classes.json)
export L5_FIXTURES

# A THIRD KIND AGAIN, declared separately for the same reason L5's is.
#
# `published_snapshot_step_positions.json` is neither a recorded JSON-RPC session nor a set of chain
# numbers: it is the DECODE OF A PUBLISHED CONTAINER — the 12 interned paths and the 108
# `(pathId, line)` step records read out of `trace.ct` for testnet 0x20ed5b91…, the snapshot whose
# frame tree `test_noir_frames_open_at_function_boundaries` asserts. Its provenance names the
# container and its sha1, not a script under `replay/tools/`, because nothing under `replay/tools/`
# could take it again: that transaction fell out of the node's tx pool long ago and
# `replay/src/settled_transaction.ts:52-70` records why it can never be re-fetched.
#
# So it is deliberately NOT in `L1_ALL_FIXTURES`: the `provenance.capturedBy` loop above would
# assert a regeneration path that does not and cannot exist. It IS in the set comparison below,
# because the whole purpose of that assertion is that an undeclared fixture is a finding.
NOIR_FRAMES_FIXTURES=(published_snapshot_step_positions.json)
export NOIR_FRAMES_FIXTURES

# L7'S FIXTURES: two live-captured testnet bridge claims, each a recorded JSON-RPC session of the
# whole replay (`replay_settled_transaction.mjs --capture`), including the node's
# `getL1ToL2MessageMembershipWitness` answer. Recorded sessions like L2's, so they go through the
# same capturedBy loop; declared apart so an L1 or L2 assertion never ranges over them.
L7_FIXTURES=(testnet_l1_to_l2_claim_tx.json testnet_l1_to_l2_claim_tx_2.json)
export L7_FIXTURES

# A HYDRATION REGRESSION FIXTURE: a mainnet transaction (0x1f8947f8…, block 89250) whose single
# public call reaches a chain of 20 undeclared callees, each address read from storage the previous
# round seeded, so the loop needs 22 rounds. Published refused as HydrationDidNotConverge while the
# bound was 12. A recorded JSON-RPC session like L2's, so it goes through the same capturedBy loop.
HYDRATION_FIXTURES=(mainnet_discovery_chain_tx.json)
export HYDRATION_FIXTURES

L1_ALL_FIXTURES=("${L1_FIXTURES[@]}" "${L2_FIXTURES[@]}" "${L7_FIXTURES[@]}" "${HYDRATION_FIXTURES[@]}")
export L1_ALL_FIXTURES

l1_prepare() {
  l0_prepare

  assert_file "L1's fetch of a settled transaction" "$L1_SRC/settled_transaction.ts"
  assert_file "…its private-half declaration" "$L1_SRC/private_half.ts"
  # In `tools/` and not in `src/`, because L0's schema check refuses a hand-built wire type inside
  # `replay/src` and a fixture player is one. The module's header records that measurement.
  assert_file "…and the fixture format, recorder and player" "$L1_TOOLS/settled_fixture.ts"
  assert_eq "…which is NOT in replay/src, so L0's 'no wire types here' invariant is intact" "0" \
    "$(ls -1 "$L1_SRC" | grep -c '^settled_fixture.ts$' || true)"
  # "with the capture script committed beside them" — the deliverable's own words.
  assert_file "the capture script that produced the fixtures is committed" "$L1_CAPTURE_SCRIPT"
  assert_true "…and it is TRACKED, not merely present" \
    git -C "$REPO_ROOT" ls-files --error-unmatch "replay/tools/capture_settled_fixture.mjs"

  assert_dir "the fixtures directory" "$L1_FIXTURE_DIR"
  local f
  for f in "${L1_FIXTURES[@]}"; do
    assert_file "…the declared fixture $f" "$L1_FIXTURE_DIR/$f"
    assert_true "…and $f is TRACKED, so the suite runs from a clean checkout" \
      git -C "$REPO_ROOT" ls-files --error-unmatch "replay/fixtures/$f"
  done
  # L2's are asserted present and tracked too — a declared fixture that is not committed is the
  # failure this pair exists for, and it does not become less of one for belonging to a later
  # milestone.
  for f in "${L2_FIXTURES[@]}" "${L7_FIXTURES[@]}" "${HYDRATION_FIXTURES[@]}"; do
    assert_file "…the declared L2, L7 or hydration fixture $f" "$L1_FIXTURE_DIR/$f"
    assert_true "…and $f is TRACKED, so the suite runs from a clean checkout" \
      git -C "$REPO_ROOT" ls-files --error-unmatch "replay/fixtures/$f"
  done
  # EVERY FIXTURE SAYS HOW IT WAS TAKEN, AND THE THING IT NAMES EXISTS.
  #
  # "A fixture that can be regenerated is worth more than one that cannot, but only if regenerating
  # it is actually wired up." `provenance.capturedBy` is that wiring, and until this assertion
  # existed it was a string nobody read: L2's `testnet_settled_tx_refblock.json` names a script that
  # needs `--pin-reference-block`, and no recipe passed it, so the fixture was frozen by an accident
  # of the CLI rather than by the retention horizon. That is now `just capture-replay-fixture
  # pin=1`, and this assertion is what stops the next one drifting the same way.
  #
  # L1's two fixtures are frozen CORRECTLY and this assertion does not pretend otherwise: their
  # transactions fell out of `getTxByHash` an hour after they settled, so the script they name can
  # still run and would produce a DIFFERENT transaction. What is asserted is that the path exists
  # and is committed — not that re-running it reproduces the file, which for a live chain it never
  # could.
  for f in "${L1_ALL_FIXTURES[@]}"; do
    local capturer
    capturer="$(l1_json "$L1_FIXTURE_DIR/$f" "d['provenance']['capturedBy']")"
    assert_prefix "…$f names the script that took it" "replay/tools/" "$capturer"
    assert_file "…and that script is on disk" "$REPO_ROOT/${capturer%% *}"
    assert_true "…and is TRACKED, so regeneration is wired up rather than described" \
      git -C "$REPO_ROOT" ls-files --error-unmatch "${capturer%% *}"
  done

  # …and the published-container decode is asserted present and tracked on the same terms.
  for f in "${NOIR_FRAMES_FIXTURES[@]}"; do
    assert_file "…the declared container-decode fixture $f" "$L1_FIXTURE_DIR/$f"
    assert_true "…and $f is TRACKED, so the suite runs from a clean checkout" \
      git -C "$REPO_ROOT" ls-files --error-unmatch "replay/fixtures/$f"
  done

  # The set, not just the members: an undeclared fixture is as much a finding as a missing one.
  assert_eq "the fixtures on disk are exactly the ones declared here, L1's, L2's, L7's, the hydration one, L5's and the frame gate's" \
    "$(printf '%s\n' "${L1_ALL_FIXTURES[@]}" "${L5_FIXTURES[@]}" "${NOIR_FRAMES_FIXTURES[@]}" | sort | tr '\n' ' ')" \
    "$(cd "$L1_FIXTURE_DIR" && ls -1 ./*.json 2>/dev/null | sed 's|^\./||' | sort | tr '\n' ' ')"

  # NO FIXTURE CARRIES A LOCAL PATH. The fixtures are committed to a public repository, and a path
  # such as /home/<user>/... or /Users/<user>/... names the machine and the person a capture was
  # taken on. One did: the replay report recorded a --body-file by its path, until the writer
  # (replay/tools/body_store.mjs) recorded it by sha256 instead. The one allowance is upstream's
  # own build paths (/home/aztec-dev/...) inside the decode of a PUBLISHED container, which are
  # public data and are what that fixture exists to hold.
  for f in "${L1_ALL_FIXTURES[@]}" "${L5_FIXTURES[@]}" "${NOIR_FRAMES_FIXTURES[@]}"; do
    local allow=""
    case " ${NOIR_FRAMES_FIXTURES[*]} " in *" $f "*) allow="/home/aztec-dev/" ;; esac
    assert_eq "…$f carries no local path" "" "$(l1_local_paths "$L1_FIXTURE_DIR/$f" "$allow")"
  done
  # CONTROL: the same scan finds a path injected into a copy of a fixture, so its silence above is a
  # measurement. The copy is written under $TMPDIR and removed.
  local probe
  probe="$(mktemp "${TMPDIR:-/tmp}/l1-local-path.XXXXXX.json")"
  sed 's|"provenance"|"injected": "/home/someone/capture/body.bin", "provenance"|' \
    "$L1_FIXTURE_DIR/testnet_settled_tx.json" >"$probe"
  assert_eq "control: the scan finds a local path injected into a fixture copy" \
    "/home/someone/capture/body.bin" "$(l1_local_paths "$probe" "")"
  rm -f "$probe"
}

# l1_local_paths <file> <allowed-prefix-or-empty> — every local path or local host name in a fixture,
# one per line, sorted and unique; empty when there is none. The scan is verification/
# scan_local_paths.py, which also parses the file: when it cannot read or parse it, or python3 is
# missing, this prints SCAN-FAILED(<status>), so a caller asserting an empty answer goes RED
# instead of reading a failure as "no paths".
l1_local_paths() {
  local out rc
  out="$(python3 "$VERIFY_DIR/scan_local_paths.py" ${2:+--allow "$2"} "$1" 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'SCAN-FAILED(%s): %s\n' "$rc" "$out"
    return 0
  fi
  printf '%s' "$out" | sed "s|^$1: ||"
}

# l1_json <file> <python-expression over `d`> — read one datum out of a fixture.
#
# Used for the assertions that compare a fixture's DECLARED provenance against what the probe
# re-derives from the recorded RESPONSES. The two must never be read from the same place, which is
# why this reads the file and the probe reads the client.
l1_json() { # <file> <expr>
  python3 - "$1" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
value = eval(sys.argv[2], {'d': d, 'len': len, 'sorted': sorted})
print(value)
PY
}

# The import prologue every L1 probe shares. L0's exports plus L1's, from the one index.
l1_imports() {
  cat <<EOF
import { readFileSync } from 'node:fs';

import {
  CONTRACT_RESOLUTION_METHODS,
  CONTRACT_RESOLUTION_REFERENCE_BLOCK,
  MISSING_ARTIFACT_STAGES,
  MissingContractArtifact,
  NodeUnreachable,
  PINNED_PROTOCOL_VERSION,
  PRIVATE_HALF_AVAILABLE,
  PRIVATE_HALF_AVAILABLE_REASON,
  PRIVATE_HALF_UNAVAILABLE,
  PRIVATE_HALF_UNAVAILABLE_REASON,
  ProtocolVersionMismatch,
  ReplayNodeSurfaceExceeded,
  SettledTransactionNotFound,
  SettlingBlockUnavailable,
  createReplayNodeClient,
  declarePrivateHalf,
  declarePublicHalf,
  fetchSettledTransaction,
  measureLocalPrivateExecution,
  publicCallTargets,
  resolvePublicContracts,
  resolvePublicContractsUnguardedForControls,
} from '$L1_SRC/index.ts';

// THE FIXTURE FORMAT IS IMPORTED FROM \`replay/tools/\`, NOT FROM THE PACKAGE'S INDEX, and that is
// L0's own check's doing: \`verify_client_uses_upstream_schema\` asserts that nothing in
// \`replay/src\` declares a wire type, and a fixture player assembles a JSON-RPC envelope by hand.
// The module's header records the measurement that moved it.
//
// (THE BACKTICKS ABOVE ARE ESCAPED AND THAT IS NOT COSMETIC. This heredoc is \`<<EOF\` and not
// \`<<'EOF'\` because it must expand \$L1_SRC and \$L1_TOOLS — so an unescaped backtick in PROSE is
// command substitution. Found by L1's review in the N9 arm's log: three names in this very
// paragraph were being EXECUTED on every run of every L1 check, printing
// \`replay/src: Is a directory\` and \`verify_client_uses_upstream_schema: command not found\` to
// stderr and substituting their empty output back in, so the emitted probe carried the sentence
// with its three subjects deleted. Harmless only because the wreckage landed inside a \`//\`
// comment and none of the three names is a real command. Escape backticks in prose here.)
import {
  FixtureMiss,
  MalformedFixture,
  REQUIRED_PROVENANCE_FIELDS,
  SETTLED_FIXTURE_FORMAT,
  fixtureCallKey,
  fixtureFetch,
  loadSettledFixture,
} from '$L1_TOOLS/settled_fixture.ts';

const line = (k, v) => console.log(\`\${k} \${v}\`);

const FIXTURE_DIR = '$L1_FIXTURE_DIR';

/** Read a committed fixture and validate it through the module's own loader. */
const readFixture = (name) =>
  loadSettledFixture(JSON.parse(readFileSync(\`\${FIXTURE_DIR}/\${name}\`, 'utf8')), name);

/** A client that talks to nothing but the fixture. The url is recorded so refusals can name it. */
const fixtureClient = (fixture, options = {}) =>
  createReplayNodeClient({
    url: fixture.provenance.endpoint,
    fetchImpl: fixtureFetch(fixture, options),
  });

/**
 * A copy of a fixture with ONE recorded answer replaced.
 *
 * The mutation arms below are "the same fixture, one entry changed" on purpose: an arm built from a
 * hand-written fixture would be measuring a file somebody typed, while this one is measuring the
 * real recording with a single, named hole in it. \`edit\` returns the number of entries it
 * changed so a probe can assert the needle was FOUND — a substitution that does not find its needle
 * must not be printed as a result.
 */
const edit = (fixture, method, params, result) => {
  const key = fixtureCallKey(method, params);
  let hits = 0;
  const calls = fixture.calls.map((c) => {
    if (fixtureCallKey(c.method, c.params) !== key) {
      return c;
    }
    hits += 1;
    return { ...c, result };
  });
  return { hits, fixture: { ...fixture, calls } };
};

/** Reduce a thrown value to one word: its own \`kind\`, or \`foreign:<ctor>\`, or \`returned\`. */
const classify = async (label, thunk) => {
  try {
    const value = await thunk();
    line(\`\${label}.outcome\`, 'returned');
    return { outcome: 'returned', value };
  } catch (e) {
    const kind = e?.kind ?? \`foreign:\${e?.constructor?.name ?? 'unknown'}\`;
    line(\`\${label}.outcome\`, kind);
    line(\`\${label}.class\`, e?.constructor?.name ?? 'none');
    return { outcome: kind, error: e };
  }
};
EOF
}
