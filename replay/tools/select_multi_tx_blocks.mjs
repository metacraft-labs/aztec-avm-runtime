#!/usr/bin/env node
// select_multi_tx_blocks.mjs — L6's subject finder: blocks of the REPLAYABLE WINDOW that hold at
// least `--min-txs` transactions, newest first, one block number per line on stdout.
//
// THE WINDOW, NOT A RANGE, for `range.ts`'s reason: below `getBlockNumber('finalized')` the node has
// pruned every transaction body (`getTxByHash` answers null), so a block from there is visible and
// unreplayable by this driver. A history sample spread over a chain's generation needs the keyless
// body store (`replay_settled_transaction.mjs --body-store`), which `replay_block.mjs` does not take
// yet; `run_intra_block_live.sh` reports that sample as NOT COVERED rather than drawing from here.
//
// NODE CALLS: `getBlockNumber` twice, then per block `getBlock(n)` and — only when the header says
// the block did work — `getBlock(n, { includeTransactions: true })`. All on L0's permitted fourteen.
//
// Usage:
//   node tools/select_multi_tx_blocks.mjs --url <rpc> [--min-txs 2] [--limit 200]
//
// Exit 0 with at least one block; 1 when the window holds none (stdout empty, the reason on stderr),
// so a caller cannot mistake an empty selection for a selection.

import { createReplayNodeClient, readReplayableWindow } from '../src/index.ts';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const url = arg('url');
const minTxs = Number(arg('min-txs', '2'));
const limit = Number(arg('limit', '200'));
if (!url) { console.error('select-multi-tx-blocks: --url <rpc> is required'); process.exit(2); }
if (!Number.isInteger(minTxs) || minTxs < 1 || !Number.isInteger(limit) || limit < 1) {
  console.error('select-multi-tx-blocks: --min-txs and --limit must be positive integers');
  process.exit(2);
}

const client = createReplayNodeClient({ url });
const window = await readReplayableWindow(client);
console.error(`select-multi-tx-blocks: window ${window.from}..${window.to} (tip ${window.tip}, `
  + `finalized ${window.finalized}), wanting >= ${minTxs} transaction(s), at most ${limit} block(s)`);

let found = 0;
let scanned = 0;
for (let n = window.to; n >= window.from && found < limit; n -= 1) {
  scanned += 1;
  const head = await client.getBlock(n);
  if (head === undefined || head === null) continue;
  // `totalManaUsed` is an Fr; zero means the block did no work (range.ts's cheap-first rule).
  const mana = String(head.header?.totalManaUsed ?? '0');
  if (mana === '0' || /^0x0*$/.test(mana)) continue;
  const full = await client.getBlock(n, { includeTransactions: true });
  const count = full?.body?.txEffects?.length ?? 0;
  if (count < minTxs) continue;
  console.log(String(n));
  console.error(`select-multi-tx-blocks: block ${n}: ${count} transaction(s)`);
  found += 1;
}
console.error(`select-multi-tx-blocks: ${found} block(s) selected of ${scanned} scanned`);
if (found === 0) {
  console.error(`select-multi-tx-blocks: NO block of the window holds >= ${minTxs} transactions`);
  process.exit(1);
}
