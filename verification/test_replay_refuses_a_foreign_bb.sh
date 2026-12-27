#!/usr/bin/env bash
# test_replay_refuses_a_foreign_bb — the replay refuses, by name, a native `bb` that is not its own
# bb.js's, and a body that does not decode is reported as itself, not as an unreachable node.
#
# THE DEFECT, MEASURED 2026-12-19. The Linux dev shell exported the diffsim's locked v5 oracle
# (nix/bb-native-runtime.nix, `bb --version` 5.0.0-nightly.20260624) as BB_BINARY_PATH. The
# replay's @aztec-foundation/bb.js 6.x reads that variable before it looks for the `bb` it ships,
# and hands point decompression to it. Every transaction body then failed to decode
# ("proof_compression: BN254 point not on curve"): six testnet subject bodies, two testnet bodies
# at the tip and three mainnet bodies, all of which decode exactly with the variable unset. The
# replay reported each as `replay-node-unreachable` ("the Aztec node … did not answer"), because
# node_client.ts wrapped every failure raised below the transport, the body store's refusal
# included, while the node was answering every call.
#
# WHAT IS ASSERTED, against the real replay modules and the dev shell's real locked wrapper:
#   1. a replay client is refused at construction, by name (`replay-foreign-bb-binary`), when
#      BB_BINARY_PATH is the locked v5 wrapper;
#   2. so is the body decoder's bb.js start-up (initializeReplayCrypto);
#   3. a `bb` that cannot report a version is refused too;
#   4. CONTROLS, so the refusal is measured rather than an absence: BB_BINARY_PATH unset, set to
#      the bb that this replay's bb.js ships, and set to a path that does not exist (bb.js's WASM
#      fallback, lib.sh's sentinel) all construct the client and start the decoder;
#   5. a body the store's verifier refuses reaches the caller as `body-store-refused`;
#   6. CONTROL: a transport that rejects as a dead socket does is still `replay-node-unreachable`.
#   7. NEGATIVE CONTROL (--mutate): copies of the replay with one piece disabled each (the version
#     comparison, the client's guard call, the decoder's guard call, the transport passthrough,
#     the unwrapping) must each make this test fail.
#
# RED BEFORE THE FIX: `--against <replay-root>` runs the same arms against another tree. Against
# aztec-avm-runtime c53f4ee4's replay, arms 1-3 and 5 fail (no guard; the refusal is wrapped).
#
# Run: just test-replay-foreign-bb   (the recipe also runs --mutate). Light: no network, no build.
# Usage: test_replay_refuses_a_foreign_bb.sh [--mutate | --against <replay-root>]
set -uo pipefail
TEST_NAME="test_replay_refuses_a_foreign_bb"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

PROBE="$VERIFY_DIR/_foreign_bb_probe.mjs"
ROOT="$REPO_ROOT/replay"
if [ "${1:-}" = "--against" ]; then
  ROOT="${2:?--against needs a replay root}"
fi
command -v node >/dev/null 2>&1 || die "node is required (run inside the dev shell)"
[ -f "$PROBE" ] || die "the probe $PROBE is missing"
[ -d "$ROOT/node_modules/@aztec-foundation/bb.js" ] || die "no installed bb.js under $ROOT/node_modules (run 'npm ci' in replay/)"
LOCKED="${AZTEC_LOCKED_BB-}"
[ -n "$LOCKED" ] && [ -x "$LOCKED" ] || die "AZTEC_LOCKED_BB names no executable: [$LOCKED]. This test needs the Linux dev shell's locked wrapper, the bb that caused the defect."
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/foreign-bb.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT

if [ "${1:-}" = "--mutate" ]; then
  echo "== 7. NEGATIVE CONTROL: each piece disabled in a copy of the replay must fail this test"
  mutate() { # <label> <file under replay/> <python: old> <python: new>
    local label="$1" rel="$2" copy="$SCRATCH/m-$1"
    mkdir -p "$copy" && cp -r "$ROOT/src" "$ROOT/tools" "$ROOT/package.json" "$copy/" \
      && ln -s "$(readlink -f "$ROOT/node_modules")" "$copy/node_modules" || die "cannot copy the replay for $label"
    python3 - "$copy/$rel" "$3" "$4" <<'PY' || die "mutation $label did not apply"
import sys
p, old, new = sys.argv[1:]
s = open(p).read()
if s.count(old) != 1:
    sys.exit(f"{p}: expected exactly one occurrence of the mutated text, found {s.count(old)}")
open(p, 'w').write(s.replace(old, new))
PY
    if bash "${BASH_SOURCE[0]}" --against "$copy" >"$SCRATCH/m-$label.out" 2>&1; then
      fail "mutation '$label' still PASSES: the test cannot see that piece"
    else
      pass "mutation '$label' makes the test fail"
    fi
  }
  mutate version-not-compared src/bb_binary.ts 'if (reported !== want) throw' 'if (false) throw'
  mutate client-unguarded src/node_client.ts '  assertNoForeignBbBinary();
  const expected' '  const expected'
  mutate decoder-unguarded tools/body_store.mjs '  assertNoForeignBbBinary();
  // Tx parsing' '  // Tx parsing'
  mutate refusal-wrapped src/node_client.ts 'if (isOwnRefusal(err)) throw err;' ''
  mutate refusal-not-unwrapped src/node_client.ts 'if (own) {
      throw own;' 'if (false) {
      throw own;'
  finish
  exit
fi

probe() { # <label> <mode> <env args...>
  local label="$1" mode="$2"; shift 2
  env "$@" node "$PROBE" "$mode" "$ROOT" >"$SCRATCH/$label.out" 2>"$SCRATCH/$label.err"
  sed -n 's/^outcome=//p' "$SCRATCH/$label.out" | tail -1
}
REFUSED="threw name=ForeignBbBinary kind=replay-foreign-bb-binary"

OWN_BB="$(find "$ROOT/node_modules/@aztec-foundation/bb.js/build" -path '*-linux/bb' -type f 2>/dev/null | head -1)"
note "replay root $ROOT"
note "locked wrapper $LOCKED reports $("$LOCKED" --version 2>/dev/null)"
note "this bb.js ships ${OWN_BB:-no bb} reporting $([ -n "$OWN_BB" ] && "$OWN_BB" --version 2>/dev/null)"

echo "== 1-2. the locked v5 wrapper is refused, by name, before bb.js starts"
assert_eq "a replay client is refused at construction" "$REFUSED" "$(probe c-locked client BB_BINARY_PATH="$LOCKED")"
assert_eq "the body decoder's bb.js start-up is refused" "$REFUSED" "$(probe d-locked crypto BB_BINARY_PATH="$LOCKED")"

echo "== 3. a bb that cannot report a version is refused"
printf '#!/bin/sh\nexit 3\n' >"$SCRATCH/mute-bb" && chmod +x "$SCRATCH/mute-bb"
assert_eq "a bb whose --version fails is refused" "$REFUSED" "$(probe c-mute client BB_BINARY_PATH="$SCRATCH/mute-bb")"

echo "== 4. CONTROLS: what is not foreign runs"
assert_eq "BB_BINARY_PATH unset: the client is constructed" "constructed" "$(probe c-unset client -u BB_BINARY_PATH)"
assert_eq "…and the decoder starts" "initialized" "$(probe d-unset crypto -u BB_BINARY_PATH)"
[ -n "$OWN_BB" ] || die "this replay's bb.js ships no linux bb, so the 'its own bb' control cannot run"
assert_eq "BB_BINARY_PATH = this bb.js's own bb: the client is constructed" "constructed" "$(probe c-own client BB_BINARY_PATH="$OWN_BB")"
assert_eq "…and the decoder starts" "initialized" "$(probe d-own crypto BB_BINARY_PATH="$OWN_BB")"
assert_eq "BB_BINARY_PATH = a path that does not exist (WASM fallback): the client is constructed" "constructed" \
  "$(probe c-none client BB_BINARY_PATH=/nonexistent/aztec-avm-runtime-forces-bb-js-onto-its-wasm-backend)"

echo "== 5-6. a refusal raised below the transport keeps its own name"
assert_eq "a body labelled for another transaction is reported as the store's refusal" \
  "threw name=BodyStoreRefused kind=body-store-refused" "$(probe mislabel mislabel -u BB_BINARY_PATH)"
assert_eq "CONTROL: a transport that rejects is still an unreachable node" \
  "threw name=NodeUnreachable kind=replay-node-unreachable" "$(probe transport transport -u BB_BINARY_PATH)"

finish
