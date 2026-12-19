#!/usr/bin/env node
// verify_history_selector_reaches_below_the_window — L6 v3's subject finder: the HISTORY mode of
// `select_multi_tx_blocks.mjs` (`--spread N --max-scan M`, `replay/tools/block_selection.mjs`)
// finds a multi-transaction block BELOW the replayable window, where the window mode finds none,
// and scans back no further than `--max-scan` from any sample point.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "The heavy real-chain
// run" (a history sample spread over the generation), v3 plan item 2. Why v3 needs it: the 5-block
// run on 2026-12-19 exited 3 having measured nothing, because the window held no block with >= 2
// transactions on either chain while thousands exist further back.
//
// MOCK, JUSTIFIED: a stub node (`stubChain`) answering `getBlock(n)` (a header whose
// `totalManaUsed` is zero exactly when the block holds no transaction) and
// `getBlock(n, { includeTransactions: true })` (a body of that many effects), and recording every
// call. The L6 rule is no RPC to Aztec nodes in tests; the selection logic is the real module's, and
// the call log is what "respects --max-scan" and "cheap first" are measured on.
//
// ARMS
//   1. CONTROL: the window mode finds nothing in a window with no multi-transaction block (v2's case).
//   2. History mode finds the multi-transaction blocks below the window, newest sample first, and
//      names the sample points that found none.
//   3. --max-scan: a block one past the scan bound is NOT found; with the bound one larger it is.
//      No `getBlock` ever reads below a sample point's floor.
//   4. Cheap first: a body is fetched only for a block whose header says it did work.
//   5. More points than blocks: the segments stay disjoint and no block is selected twice;
//      `--limit` caps the selection.
//   6. The CLI refuses half a history mode (`--spread` without `--max-scan`) with exit 2, before
//      any node is contacted.
//
// OFFLINE. Every arm has a timeout; the summary counts every assertion.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { harness, mod, root } from './_intra_block_fixtures.mjs';

const sel = await mod('replay/tools/block_selection.mjs');
const { A, arm, done } = harness('verify_history_selector_reaches_below_the_window');

/** A stub node over `finalized` blocks; `txs` maps a block number to its transaction count. */
function stubChain(txs) {
  const calls = [];
  const client = {
    async getBlock(n, opts) {
      const full = opts?.includeTransactions === true;
      calls.push([full ? 'body' : 'header', n]);
      const count = txs.get(n) ?? 0;
      const header = { totalManaUsed: count > 0 ? '0x01' : '0x0000' };
      return full ? { header, body: { txEffects: Array.from({ length: count }, (_, i) => ({ i })) } } : { header };
    },
  };
  return { client, calls };
}

const FINALIZED = 400;
const WINDOW = { tip: 430, finalized: FINALIZED, from: FINALIZED + 1, to: 430, blocks: 30 };
// Single-transaction blocks everywhere in the window; multi-transaction blocks only below it.
const chainTxs = () => {
  const m = new Map();
  for (let n = WINDOW.from; n <= WINDOW.to; n += 1) m.set(n, 1);
  m.set(195, 3); m.set(92, 2); m.set(290, 4); m.set(399, 1);
  return m;
};

await arm('1. CONTROL: the window mode finds no block with >= 2 transactions in this window', async () => {
  const { client } = stubChain(chainTxs());
  const r = await sel.selectWindowBlocks(client, WINDOW, { minTxs: 2, limit: 200 });
  A.deepEqual(r.blocks, [], 'the window holds only single-transaction blocks');
  A.equal(r.scanned, WINDOW.blocks);
});

await arm('2. history mode finds the multi-transaction blocks below the window, newest sample first', async () => {
  const { client } = stubChain(chainTxs());
  const r = await sel.selectHistoryBlocks(client, FINALIZED, { spread: 4, maxScan: 10, minTxs: 2, limit: 200 });
  A.deepEqual(r.blocks.map((b) => [b.n, b.txs, b.point]), [[195, 3, 200], [92, 2, 100]]);
  A.deepEqual(r.emptyPoints, [400, 300], 'the points that found none are named, not dropped');
  A.ok(r.blocks.every((b) => b.n <= FINALIZED), 'every block is below the finalized tip');
});

await arm('3. --max-scan bounds the scan: 290 is 11 back from 300, found only with --max-scan 11', async () => {
  const at10 = stubChain(chainTxs());
  const r10 = await sel.selectHistoryBlocks(at10.client, FINALIZED, { spread: 4, maxScan: 10, minTxs: 2, limit: 200 });
  A.ok(!r10.blocks.some((b) => b.n === 290), 'a block one past the bound must not be found');
  const at11 = stubChain(chainTxs());
  const r11 = await sel.selectHistoryBlocks(at11.client, FINALIZED, { spread: 4, maxScan: 11, minTxs: 2, limit: 200 });
  A.ok(r11.blocks.some((b) => b.n === 290 && b.point === 300), 'with the bound one larger it is');
  // No read below any point's floor: for point p, nothing below p - maxScan + 1.
  const points = [100, 200, 300, 400];
  for (const [, n] of at10.calls) {
    const p = points.find((q) => n <= q && n > q - 100);
    A.ok(n >= p - 10 + 1, `getBlock(${n}) read below point ${p}'s floor ${p - 9}`);
  }
  A.ok(r10.headers <= 4 * 10, `${r10.headers} header reads exceed spread * maxScan`);
});

await arm('4. cheap first: a body is fetched only for a block whose header says it did work', async () => {
  const txs = chainTxs();
  const { client, calls } = stubChain(txs);
  await sel.selectHistoryBlocks(client, FINALIZED, { spread: 4, maxScan: 10, minTxs: 2, limit: 200 });
  const bodies = calls.filter(([k]) => k === 'body').map(([, n]) => n);
  A.ok(bodies.length > 0, 'some body was read');
  A.ok(bodies.every((n) => (txs.get(n) ?? 0) > 0), `a body was read for an idle block: ${bodies}`);
});

await arm('5. more points than blocks: disjoint segments, no block twice; --limit caps', async () => {
  const all = new Map([[1, 2], [2, 2], [3, 2], [4, 2]]);
  const { client } = stubChain(all);
  const r = await sel.selectHistoryBlocks(client, 4, { spread: 10, maxScan: 50, minTxs: 2, limit: 200 });
  const ns = r.blocks.map((b) => b.n);
  A.deepEqual(ns, [4, 3, 2, 1], 'each block once, one per non-empty segment');
  A.deepEqual(sel.samplePoints(4, 10).map((p) => [p.lo, p.hi]), [[0, 1], [1, 2], [2, 3], [3, 4]]);
  const capped = await sel.selectHistoryBlocks(stubChain(all).client, 4, { spread: 10, maxScan: 50, minTxs: 2, limit: 2 });
  A.deepEqual(capped.blocks.map((b) => b.n), [4, 3]);
  // Only block 1 qualifies: the four points must not each find it again by scanning past their segment.
  const lone = await sel.selectHistoryBlocks(stubChain(new Map([[1, 2]])).client, 4, { spread: 4, maxScan: 50, minTxs: 2, limit: 200 });
  A.deepEqual(lone.blocks.map((b) => b.n), [1], 'a block is selected once, by the segment it lies in');
  A.deepEqual(lone.emptyPoints, [4, 3, 2]);
});

await arm('6. the CLI refuses --spread without --max-scan with exit 2, before any node is contacted', async () => {
  const r = spawnSync(process.execPath, [join(root, 'replay/tools/select_multi_tx_blocks.mjs'),
    '--url', 'http://127.0.0.1:9', '--spread', '3'], { encoding: 'utf8', timeout: 15000 });
  A.equal(r.status, 2, r.stderr);
  A.match(r.stderr, /history mode needs both --spread N and --max-scan M/);
});

done();
