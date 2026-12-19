#!/usr/bin/env node
// select_multi_tx_blocks.mjs — L6's subject finder: blocks holding at least `--min-txs`
// transactions, one block number per line on stdout. The search itself is `block_selection.mjs`.
//
// TWO MODES.
//
//   WINDOW (the default when `--spread` is not given): the replayable window just below the tip,
//   newest first. Every body there is still served by the node, so `replay_block.mjs` needs no
//   store. Measured insufficient on its own on 2026-12-19: neither chain's window held a block with
//   >= 2 transactions, while multi-transaction blocks exist further back.
//
//   HISTORY (`--spread N --max-scan M`): N sample points spread evenly over 1..finalized; from each,
//   a scan BACK of at most M blocks for the first block with >= `--min-txs`. These blocks are below
//   the finalized tip, where the node's archive still answers every state read and only the
//   transaction bodies are pruned: replay them with `replay_block.mjs --body-store auto`, which
//   joins the bodies from Aztec's published store. `run_intra_block_live.sh` uses this mode by
//   default.
//
// NODE CALLS: `getBlockNumber` twice, then per scanned block `getBlock(n)` and — only when the
// header says the block did work — `getBlock(n, { includeTransactions: true })`. All on L0's
// permitted fourteen.
//
// Usage:
//   node tools/select_multi_tx_blocks.mjs --url <rpc> [--min-txs 2] [--limit 200]
//        [--spread N --max-scan M]
//
// Exit 0 with at least one block; 1 when none was found (stdout empty, the reason on stderr), so a
// caller cannot mistake an empty selection for a selection; 2 on bad arguments.

import { createReplayNodeClient, readReplayableWindow } from '../src/index.ts';
import { selectHistoryBlocks, selectWindowBlocks } from './block_selection.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const die = (msg) => { console.error(`select-multi-tx-blocks: ${msg}`); process.exit(2); };
const url = arg('url');
const positive = (name, fallback) => {
  const raw = arg(name, fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/.test(String(raw)) || !Number.isInteger(value) || value < 1) {
    die(`--${name} must be a positive integer, got '${raw}'`);
  }
  return value;
};
if (!url) die('--url <rpc> is required');
const minTxs = positive('min-txs', '2');
const limit = positive('limit', '200');
const history = argv.includes('--spread') || argv.includes('--max-scan');
if (history && !(argv.includes('--spread') && argv.includes('--max-scan'))) {
  die('history mode needs both --spread N and --max-scan M');
}

const client = createReplayNodeClient({ url });
const window = await readReplayableWindow(client);
const log = (line) => console.error(`select-multi-tx-blocks: ${line}`);

let result;
if (history) {
  const spread = positive('spread');
  const maxScan = positive('max-scan');
  log(`HISTORY mode: ${spread} sample point(s) over 1..${window.finalized} (tip ${window.tip}), `
    + `scanning back at most ${maxScan} block(s) from each, wanting >= ${minTxs} transaction(s), `
    + `at most ${limit} block(s)`);
  result = await selectHistoryBlocks(client, window.finalized, { spread, maxScan, minTxs, limit, log });
  log(`${result.blocks.length} block(s) selected from ${result.points} sample point(s); `
    + `${result.emptyPoints.length} point(s) found none; ${result.scanned} block(s) scanned `
    + `(${result.headers} header(s), ${result.bodies} bod(y/ies))`);
} else {
  log(`WINDOW mode: ${window.from}..${window.to} (tip ${window.tip}, finalized ${window.finalized}), `
    + `wanting >= ${minTxs} transaction(s), at most ${limit} block(s)`);
  result = await selectWindowBlocks(client, window, { minTxs, limit, log });
  log(`${result.blocks.length} block(s) selected of ${result.scanned} scanned`);
}
for (const b of result.blocks) console.log(String(b.n));
if (result.blocks.length === 0) {
  log(`NO block ${history ? 'at any sample point' : 'of the window'} holds >= ${minTxs} transactions`);
  process.exit(1);
}
