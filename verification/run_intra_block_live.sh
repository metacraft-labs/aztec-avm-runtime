#!/usr/bin/env bash
# run_intra_block_live.sh — L6's HEAVY real-chain run: multi-transaction blocks of live Aztec chains,
# every transaction replayed against its own intra-block overlay, the per-block boundary checks (C2)
# on every block, and the five controls (N1-N5) on every block.
#
# Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "The heavy real-chain
# run, for a capable host" (PROPOSED 2026-12-19, not approved). NOT PART OF THE OFFLINE FLOOR and
# not run by any gate: it needs avm.wasm, a node URL per chain and hours of wall time. Run it by
# hand on a host that can afford it, and report it against the runtime commit it printed.
#
# PREREQUISITES — every missing one is NAMED in one refusal (exit 2) before any node is contacted:
#   TMPDIR                 set, an existing directory, and not /tmp (workspace rule: <workspace>/.tmp)
#   AVM_WASM_PATH          the built AVM module
#   AZTEC_TESTNET_URL      node URL for aztec-testnet  } at least one; a chain whose URL is unset is
#   AZTEC_MAINNET_URL      node URL for aztec (mainnet)} reported NOT RUN, and the verdict is incomplete
#   node >= 24, runquota on PATH, replay/'s own install (`(cd replay && npm ci)`)
# Optional: INTRA_BLOCK_LIMIT (blocks per chain, default 200), INTRA_BLOCK_MIN_TXS (default 2).
#
# RESUMABLE, FOR HOSTS THAT GIVE A RUN A BOUNDED TURN:
#   INTRA_BLOCK_OUT                a persistent report directory. When it already holds a chain's
#                                  block list, that list is REUSED, not re-selected, so the sample
#                                  does not drift with the chain tip between turns; and a block/mode
#                                  whose report is already complete is not run again.
#   INTRA_BLOCK_DEADLINE_SECONDS   wall-clock budget for this invocation. No new block is STARTED
#                                  after it; the run then exits 4 (partial: run again with the same
#                                  INTRA_BLOCK_OUT to resume). The assertions run only once every
#                                  selected block has every mode.
#
# WHAT IT DOES NOT COVER, PRINTED AT THE END AS NOT COVERED rather than skipped silently:
#   * a HISTORY sample below the finalized tip — `replay_block.mjs` does not take `--body-store` yet,
#     so blocks come from the replayable window only (`select_multi_tx_blocks.mjs`);
#   * .ct containers — `replay_block.mjs` does not take `--ct-dir` yet, so "0 containers written" for
#     the refusing controls holds trivially and is not evidence;
#   * two protocol facts no tool here measures: that L1->L2 messages are inserted before a block's
#     first transaction, and that no contract-class upgrade takes effect between two transactions of
#     one block. Both are reported NOT MEASURED, and the verdict is then INCOMPLETE (exit 3).
#   The note-hash and nullifier leaf-count deltas and the note-hash index formula ARE measured: they
#   are C2 checks, run on every block.
#
# Every block runs under `runquota run`, one row per block and control in the host's observation
# store (stats key `aztec-l6/<chain>/<control|baseline>`).
#
# EXIT: 0 every assertion held over every chain that ran; 1 an assertion failed (a finding — read the
# report); 2 a prerequisite is missing; 3 every measured assertion held but something was NOT RUN,
# NOT MEASURED or NOT COVERED; 4 the deadline was reached before every block ran (resume with the
# same INTRA_BLOCK_OUT). While the NOT COVERED items above stand, 3 is the best verdict.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rt="$(cd "$here/.." && pwd)"
# EVERY missing prerequisite is collected and named in ONE refusal, so a host is set up in one pass
# rather than one failed run per missing item.
missing=()
need() { missing+=("$*"); }

# ---- prerequisites, all checked before any node is contacted ----------------------------------
if [ -z "${TMPDIR:-}" ]; then need "TMPDIR is unset; export TMPDIR=<workspace>/.tmp"
elif [ ! -d "$TMPDIR" ]; then need "TMPDIR=$TMPDIR is not a directory"
else
  case "$TMPDIR" in /tmp|/tmp/*) need "TMPDIR=$TMPDIR is under /tmp; use <workspace>/.tmp (workspace rule)";; esac
fi
if [ -z "${AVM_WASM_PATH:-}" ]; then need "AVM_WASM_PATH is unset: this run executes the real AVM module"
elif [ ! -f "$AVM_WASM_PATH" ]; then need "AVM_WASM_PATH=$AVM_WASM_PATH does not exist"
fi
if ! command -v node >/dev/null; then need "node is not on PATH"
else
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$node_major" -ge 24 ] || need "node $node_major is older than 24 (replay/package.json engines)"
fi
command -v runquota >/dev/null || need "runquota is not on PATH; every block must run under a lease (workspace rule)"
[ -d "$rt/replay/node_modules/@aztec-labs" ] || need "replay/ has no install of its own. Remedy: (cd replay && npm ci)"
for tool in select_multi_tx_blocks.mjs replay_block.mjs; do
  [ -f "$rt/replay/tools/$tool" ] || need "replay/tools/$tool is missing"
done
[ -f "$here/_intra_block_live_assert.mjs" ] || need "verification/_intra_block_live_assert.mjs is missing"
if [ -z "${AZTEC_TESTNET_URL:-}" ] && [ -z "${AZTEC_MAINNET_URL:-}" ]; then
  need "neither AZTEC_TESTNET_URL nor AZTEC_MAINNET_URL is set; at least one chain must be named"
fi
if [ "${#missing[@]}" -gt 0 ]; then
  printf 'run_intra_block_live: cannot run: %s prerequisite(s) missing\n' "${#missing[@]}" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 2
fi

limit="${INTRA_BLOCK_LIMIT:-200}"
min_txs="${INTRA_BLOCK_MIN_TXS:-2}"
out="${INTRA_BLOCK_OUT:-$TMPDIR/intrablock-run-$(date +%F-%H%M%S)}"
mkdir -p "$out"
deadline=""
if [ -n "${INTRA_BLOCK_DEADLINE_SECONDS:-}" ]; then
  case "$INTRA_BLOCK_DEADLINE_SECONDS" in
    ''|*[!0-9]*) printf 'run_intra_block_live: INTRA_BLOCK_DEADLINE_SECONDS=%s is not a whole number of seconds\n' "$INTRA_BLOCK_DEADLINE_SECONDS" >&2; exit 2;;
  esac
  deadline=$(( $(date +%s) + INTRA_BLOCK_DEADLINE_SECONDS ))
fi
partial=0
# A report is complete when the driver exited 0 and wrote a JSON document that parses. Anything else
# (absent, empty, truncated by a killed turn) is run again.
report_complete() { [ -s "$1" ] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$1" 2>/dev/null; }
commit="$(git -C "$rt" rev-parse HEAD)"
dirty="$(git -C "$rt" status --porcelain -- replay | wc -l)"
printf 'run_intra_block_live: runtime %s (%s uncommitted path(s) under replay/), output %s\n' \
  "$commit" "$dirty" "$out"
printf '%s\n%s\n' "$commit" "$dirty" > "$out/runtime-commit"

controls="overlay-off drop-predecessor perturb reorder leak-own"
chains_run=""
for chain in aztec-testnet aztec; do
  if [ "$chain" = aztec-testnet ]; then url="${AZTEC_TESTNET_URL:-}"; else url="${AZTEC_MAINNET_URL:-}"; fi
  if [ -z "$url" ]; then
    printf 'run_intra_block_live: %s NOT RUN: no URL\n' "$chain"
    continue
  fi
  chains_run="$chains_run $chain"
  mkdir -p "$out/$chain"
  # 1. Blocks with >= min_txs transactions, from the replayable window - selected ONCE per report
  # directory. A resumed run reuses the list, so its sample is the one the first turn chose.
  if [ -s "$out/$chain.blocks" ]; then
    printf 'run_intra_block_live: %s: reusing the %s block(s) selected earlier in %s\n' \
      "$chain" "$(grep -c . "$out/$chain.blocks")" "$out"
  elif ! node "$rt/replay/tools/select_multi_tx_blocks.mjs" --url "$url" --min-txs "$min_txs" \
       --limit "$limit" > "$out/$chain.blocks.tmp"; then
    rm -f -- "$out/$chain.blocks.tmp"
    printf 'run_intra_block_live: %s: no block selected (see stderr above); recorded as such\n' "$chain"
    : > "$out/$chain.blocks"
  else
    mv -- "$out/$chain.blocks.tmp" "$out/$chain.blocks"
  fi
  # 2. One pass per block, then 3. every control on every block. One runquota row per invocation.
  while IFS= read -r block; do
    [ -n "$block" ] || continue
    if [ -n "$deadline" ] && [ "$(date +%s)" -ge "$deadline" ]; then
      partial=1
      break
    fi
    for mode in baseline $controls; do
      report_complete "$out/$chain/block-$block.$mode.json" && continue
      control_args=()
      [ "$mode" = baseline ] || control_args=(--control "$mode")
      if ! runquota run --stats-key "aztec-l6/$chain/$mode" -- \
           node --experimental-wasm-exnref "$rt/replay/tools/replay_block.mjs" --url "$url" \
             --module "$AVM_WASM_PATH" --block "$block" "${control_args[@]}" --json \
           > "$out/$chain/block-$block.$mode.json" 2> "$out/$chain/block-$block.$mode.log"; then
        printf 'run_intra_block_live: %s block %s %s: driver exited non-zero (log kept)\n' "$chain" "$block" "$mode"
      fi
    done
  done < "$out/$chain.blocks"
  [ "$partial" -eq 0 ] || break
done

if [ "$partial" -ne 0 ]; then
  printf 'run_intra_block_live: deadline reached; PARTIAL. Resume with INTRA_BLOCK_OUT=%s (runtime %s), exit 4\n' "$out" "$commit"
  exit 4
fi

# 4. The assertions, over every report written. Its exit status is this script's.
set +e
node "$here/_intra_block_live_assert.mjs" "$out" $chains_run
rc=$?
set -e
printf 'run_intra_block_live: report directory %s, runtime %s, exit %s\n' "$out" "$commit" "$rc"
exit "$rc"
