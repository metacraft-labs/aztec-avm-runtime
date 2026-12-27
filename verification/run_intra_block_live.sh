#!/usr/bin/env bash
# run_intra_block_live.sh — L6's HEAVY real-chain run: multi-transaction blocks of live Aztec chains,
# every transaction replayed against its own intra-block overlay, the per-block boundary checks (C2)
# on every block, and the five controls (N1-N5) on every block.
#
# Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "The heavy real-chain
# run, for a capable host" (L6 operator-approved; this v3 — explicit lists, history selection, the
# body store, exit 2 on an empty selection, the deploy-and-call row — is plan items 1-4 approved by
# blocktracer-mgr on 2026-12-19). NOT PART OF THE OFFLINE FLOOR and not run by any gate: it needs
# avm.wasm, a node URL per chain and hours of wall time. Run it by hand on a host that can afford
# it, and report it against the runtime commit it printed. Its offline check:
# verify_intra_block_live_run_selects_and_exits (a fake node binary stands in for the drivers).
#
# PREREQUISITES — every missing one is NAMED in one refusal (exit 2) before any node is contacted:
#   TMPDIR                 set, an existing directory, and not /tmp (workspace rule: <workspace>/.tmp)
#   AVM_WASM_PATH          the built AVM module
#   AZTEC_TESTNET_URL      node URL for aztec-testnet  } at least one; a chain whose URL is unset is
#   AZTEC_MAINNET_URL      node URL for aztec (mainnet)} reported NOT RUN, and the verdict is incomplete
#   node >= 24, runquota on PATH, replay/'s own install (`(cd replay && npm ci)`)
# Optional: INTRA_BLOCK_LIMIT (blocks per chain, default 200), INTRA_BLOCK_MIN_TXS (default 2).
#
# WHICH BLOCKS, per chain, decided ONCE per report directory and frozen into <out>/<chain>.blocks
# (with how it was decided in <out>/<chain>.blocks.source):
#   INTRA_BLOCK_BLOCKS_AZTEC_TESTNET=<file>  } an EXPLICIT list for aztec-testnet / aztec: one block
#   INTRA_BLOCK_BLOCKS_AZTEC=<file>          } number per line, `#` comments allowed. Used as is,
#                                              before and instead of any selection. A file that is
#                                              missing, holds a non-number, or holds no block is a
#                                              prerequisite (exit 2).
#   otherwise HISTORY selection (the default): `select_multi_tx_blocks.mjs --spread S --max-scan M`,
#     S = INTRA_BLOCK_SPREAD (default INTRA_BLOCK_LIMIT) sample points spread evenly over
#     1..finalized, from each a scan back of at most M = INTRA_BLOCK_MAX_SCAN (default 100) blocks;
#   or INTRA_BLOCK_SELECT=window: the replayable window just below the tip only (the v2 behaviour,
#     which on 2026-12-19 found no block with >= 2 transactions on either chain).
# Every block is replayed with `--body-store auto`: `replay_block.mjs` joins the transaction bodies
# from Aztec's published keyless TxFileStore for a block at or below the finalized tip it reads at
# that moment (verified, or refused by name per transaction), and never consults the store above it.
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
# report); 2 a prerequisite is missing — INCLUDING no block selected for EVERY chain that ran, which
# is decided before any block is replayed (a run that measured nothing is never a 3); 3 every
# measured assertion held but something was NOT RUN, NOT MEASURED or NOT COVERED; 4 the deadline was
# reached before every block ran (resume with the same INTRA_BLOCK_OUT). While the NOT COVERED item
# above stands, 3 is the best verdict.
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
# The explicit block lists, normalised (comments and blank lines dropped), checked here so that a
# malformed one is named with every other missing prerequisite, before any node is contacted.
chain_var() { case "$1" in aztec-testnet) echo INTRA_BLOCK_BLOCKS_AZTEC_TESTNET;; aztec) echo INTRA_BLOCK_BLOCKS_AZTEC;; esac; }
# normalise_block_list <file>: one positive block number per line on stdout; non-zero, naming the
# first bad line on stderr, when a line is not one.
normalise_block_list() {
  local n=0 line text
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    text="${line%%#*}"
    text="$(printf '%s' "$text" | tr -d '[:space:]')"
    [ -n "$text" ] || continue
    case "$text" in
      *[!0-9]*|0*) printf 'line %s is not a positive block number: %s\n' "$n" "$line" >&2; return 1;;
    esac
    printf '%s\n' "$text"
  done < "$1"
}
declare -A explicit_list=()
for chain in aztec-testnet aztec; do
  var="$(chain_var "$chain")"
  file="${!var:-}"
  [ -n "$file" ] || continue
  if [ ! -f "$file" ]; then need "$var=$file does not exist"; continue; fi
  if ! err="$(normalise_block_list "$file" 2>&1 >/dev/null)"; then need "$var=$file: $err"; continue; fi
  list="$(normalise_block_list "$file")"
  [ -n "$list" ] || { need "$var=$file names no block"; continue; }
  explicit_list[$chain]="$list"
done
select_mode="${INTRA_BLOCK_SELECT:-history}"
case "$select_mode" in history|window) ;; *) need "INTRA_BLOCK_SELECT=$select_mode is neither history nor window";; esac
for v in INTRA_BLOCK_LIMIT INTRA_BLOCK_MIN_TXS INTRA_BLOCK_SPREAD INTRA_BLOCK_MAX_SCAN; do
  case "${!v:-1}" in ''|*[!0-9]*|0*) need "$v=${!v} is not a positive whole number";; esac
done
if [ "${#missing[@]}" -gt 0 ]; then
  printf 'run_intra_block_live: cannot run: %s prerequisite(s) missing\n' "${#missing[@]}" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 2
fi

limit="${INTRA_BLOCK_LIMIT:-200}"
min_txs="${INTRA_BLOCK_MIN_TXS:-2}"
spread="${INTRA_BLOCK_SPREAD:-$limit}"
max_scan="${INTRA_BLOCK_MAX_SCAN:-100}"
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
url_of() { if [ "$1" = aztec-testnet ]; then printf '%s' "${AZTEC_TESTNET_URL:-}"; else printf '%s' "${AZTEC_MAINNET_URL:-}"; fi; }

# ---- 1. the block list of every chain, decided ONCE per report directory, BEFORE any replay --------
# A resumed run reuses the frozen list, so its sample is the one the first turn chose. An explicit
# list that differs from the frozen one is refused: the report directory would mix two samples.
chains_run=""
selected_total=0
for chain in aztec-testnet aztec; do
  url="$(url_of "$chain")"
  if [ -z "$url" ]; then
    printf 'run_intra_block_live: %s NOT RUN: no URL\n' "$chain"
    continue
  fi
  chains_run="$chains_run $chain"
  mkdir -p "$out/$chain"
  frozen="$out/$chain.blocks"
  if [ -n "${explicit_list[$chain]:-}" ]; then
    var="$(chain_var "$chain")"
    if [ -s "$frozen" ] && [ "$(cat "$frozen")" != "${explicit_list[$chain]}" ]; then
      printf 'run_intra_block_live: cannot run: %s=%s differs from the list frozen in %s; use a new INTRA_BLOCK_OUT\n' \
        "$var" "${!var}" "$frozen" >&2
      exit 2
    fi
    printf '%s\n' "${explicit_list[$chain]}" > "$frozen"
    printf 'explicit %s=%s\n' "$var" "${!var}" > "$frozen.source"
    printf 'run_intra_block_live: %s: %s block(s) from the explicit list %s\n' \
      "$chain" "$(grep -c . "$frozen")" "${!var}"
  elif [ -s "$frozen" ]; then
    printf 'run_intra_block_live: %s: reusing the %s block(s) selected earlier in %s\n' \
      "$chain" "$(grep -c . "$frozen")" "$out"
  else
    select_args=(--url "$url" --min-txs "$min_txs" --limit "$limit")
    [ "$select_mode" = history ] && select_args+=(--spread "$spread" --max-scan "$max_scan")
    if node "$rt/replay/tools/select_multi_tx_blocks.mjs" "${select_args[@]}" > "$frozen.tmp"; then
      mv -- "$frozen.tmp" "$frozen"
      printf '%s %s\n' "$select_mode" "${select_args[*]:2}" > "$frozen.source"
    else
      rm -f -- "$frozen.tmp"
      printf 'run_intra_block_live: %s: no block selected (see stderr above); recorded as such\n' "$chain"
      : > "$frozen"
    fi
  fi
  selected_total=$(( selected_total + $(grep -c . "$frozen" || true) ))
done
if [ "$selected_total" -eq 0 ]; then
  printf 'run_intra_block_live: cannot run: no block selected for any chain that ran (%s); nothing would be measured.\n' \
    "${chains_run# }" >&2
  printf '  Remedy: widen the selection (INTRA_BLOCK_SPREAD, INTRA_BLOCK_MAX_SCAN, INTRA_BLOCK_MIN_TXS) or name blocks (INTRA_BLOCK_BLOCKS_<CHAIN>), with a new INTRA_BLOCK_OUT\n' >&2
  exit 2
fi

# ---- 2. one pass per block, then 3. every control on every block. One runquota row per invocation.
for chain in $chains_run; do
  url="$(url_of "$chain")"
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
             --module "$AVM_WASM_PATH" --block "$block" --body-store auto "${control_args[@]}" --json \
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
