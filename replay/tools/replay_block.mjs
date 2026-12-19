#!/usr/bin/env node
// replay_block.mjs — L6's block driver: every transaction of a block, in index order, each against
// its own intra-block overlay, with one body fetch and one boundary report (C2) per block.
//
// It is `range.ts`'s `replayBlockPass` over blocks a caller names (`select_multi_tx_blocks.mjs`
// finds them), so the outcome table, the refusals and the per-block report are the library's own.
//
// Usage:
//   node --experimental-wasm-exnref tools/replay_block.mjs --url <rpc> --module <avm.wasm>
//        (--block N | --blocks <file, one number per line>)
//        [--control overlay-off|drop-predecessor|perturb|reorder|leak-own] [--json]
//
// --control applies ONE of L6's controls to every transaction at k > 0 (k = 0 is replayed as is).
// The body controls must be refused as `IntraBlockOverlayInconsistent` before any replay; `leak-own`
// as the same class, check `own-effects-excluded`; `overlay-off` must MISMATCH wherever the replay
// read a predecessor's write (`intraBlock.readsPredecessorEffects` on the row). A control that has
// nothing to perturb is a `replay-intra-block-control-not-applicable` row, never a pass.
//
// NOT YET TAKEN, AND REFUSED BY NAME RATHER THAN IGNORED: `--body-store` and `--ct-dir`. The keyless
// body store and the .ct writer live in `replay_settled_transaction.mjs` and are not factored out
// for a second driver; a run below the finalized tip therefore reports `below-finalized` rows, and
// no container is written. `run_intra_block_live.sh` states both as NOT COVERED.
//
// Exit 0 when every named block was processed (whatever its rows say — the assertions are the
// caller's), 2 on bad arguments, 1 when a block could not be read at all.

import './runtime_crash_guard.mjs';

import { readFile } from 'node:fs/promises';

import {
  INTRA_BLOCK_CONTROLS,
  createReplayNodeClient,
  encodeReplayInputs,
  readReplayableWindow,
  replayBlockPass,
} from '../src/index.ts';
import { createNodeAvmHost } from './node_avm_host.ts';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const die = (msg) => { console.error(`replay-block: ${msg}`); process.exit(2); };

for (const unsupported of ['body-store', 'body-file', 'ct-dir']) {
  if (argv.includes(`--${unsupported}`)) {
    die(`--${unsupported} is not taken by this driver yet (it lives in replay_settled_transaction.mjs `
      + 'and is not factored out). Refusing rather than running without it.');
  }
}
const url = arg('url');
const modulePath = arg('module', process.env.AVM_WASM_PATH);
const control = arg('control');
const json = argv.includes('--json');
if (!url) die('--url <rpc> is required');
if (!modulePath) die('--module <avm.wasm> (or AVM_WASM_PATH) is required');
if (control !== undefined && !INTRA_BLOCK_CONTROLS.includes(control)) {
  die(`--control must be one of ${INTRA_BLOCK_CONTROLS.join(', ')}; got '${control}'`);
}

const blocks = [];
if (arg('block') !== undefined) blocks.push(Number(arg('block')));
if (arg('blocks') !== undefined) {
  for (const line of (await readFile(arg('blocks'), 'utf8')).split('\n')) {
    if (line.trim() !== '') blocks.push(Number(line.trim()));
  }
}
if (blocks.length === 0 || blocks.some((b) => !Number.isInteger(b) || b < 1)) {
  die('--block N or --blocks <file> naming positive block numbers is required');
}

const client = createReplayNodeClient({ url });
const host = await createNodeAvmHost(modulePath);
const window = await readReplayableWindow(client);

const passes = [];
let unreadable = 0;
for (const n of blocks) {
  const full = await client.getBlock(n, { includeTransactions: true });
  if (full === undefined || full === null || full.body?.txEffects === undefined) {
    console.error(`replay-block: block ${n}: getBlock(${n}, { includeTransactions: true }) returned no body`);
    passes.push({ blockNumber: n, unreadable: true });
    unreadable += 1;
    continue;
  }
  const pass = await replayBlockPass(client, host, client, encodeReplayInputs, {
    blockNumber: n,
    effects: full.body.txEffects,
    blockState: full.header.state,
    finalized: window.finalized,
    ...(control === undefined ? {} : { control }),
    onOutcome: (o) => console.error(`replay-block: ${n}[${o.txIndexInBlock}] ${o.txHash.slice(0, 18)}… `
      + `${o.kind.toUpperCase()}${o.refusalKind ? ` ${o.refusalKind}` : ''}`
      + `${o.reproduced === undefined ? '' : ` reproduced=${o.reproduced}`}`),
  });
  console.error(`replay-block: block ${n}: boundary ${pass.block.boundary.status}, `
    + `${pass.block.checkedByC1}/${pass.block.transactions} link(s) checked by C1`);
  passes.push({ blockNumber: n, block: pass.block, outcomes: pass.outcomes });
}

const report = { url, control: control ?? null, window, blocks: passes };
const replacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
if (json) {
  console.log(JSON.stringify(report, replacer, 2));
} else {
  for (const p of passes) {
    if (p.unreadable) { console.log(`block ${p.blockNumber}: UNREADABLE`); continue; }
    console.log(`block ${p.blockNumber}: boundary ${p.block.boundary.status}`);
    for (const o of p.outcomes) {
      console.log(`  [${o.txIndexInBlock}] ${o.kind.padEnd(16)} ${String(o.reproduced ?? '-').padEnd(5)} `
        + `${o.refusalKind ?? ''} ${o.txHash.slice(0, 20)}…`);
    }
  }
}
process.exit(unreadable > 0 ? 1 : 0);
