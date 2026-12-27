#!/usr/bin/env node
// replay_block.mjs — L6's block driver: every transaction of a block, in index order, each against
// its own intra-block overlay, with one body fetch and one boundary report (C2) per block.
//
// It is `range.ts`'s `replayBlockPass` over blocks a caller names (`select_multi_tx_blocks.mjs`
// finds them), so the outcome table, the refusals and the per-block report are the library's own.
//
// Usage:
//   node --experimental-wasm-exnref tools/replay_block.mjs --url <rpc> --module <avm.wasm>
//        (--block N | --blocks <file, one number per line, `#` comments allowed>)
//        [--body-store auto|<base>] [--control overlay-off|drop-predecessor|perturb|reorder|leak-own] [--json]
//
// --control applies ONE of L6's controls to every transaction at k > 0 (k = 0 is replayed as is).
// The body controls must be refused as `IntraBlockOverlayInconsistent` before any replay; `leak-own`
// as the same class, check `own-effects-excluded`; `overlay-off` must MISMATCH wherever the replay
// read a predecessor's write (`intraBlock.readsPredecessorEffects` on the row). A control that has
// nothing to perturb is a `replay-intra-block-control-not-applicable` row, never a pass.
//
// --body-store auto|<base>: for every block AT OR BELOW THE FINALIZED TIP, each transaction body
// of the block is fetched from Aztec's published keyless TxFileStore and verified (its label, its
// recomputed hash, its calldata binding) before the block is replayed, through the SAME code as
// `replay_settled_transaction.mjs --body-store` (`body_store.mjs`). A body that fails is that
// transaction's named refusal (`body-store-refused`); one the store has no object for is asked of
// the node, whose null is `SettledTransactionNotFound`. Without it, such a block's rows are
// `below-finalized`. Blocks above the finalized tip never touch the store.
//
// NOT YET TAKEN, AND REFUSED BY NAME RATHER THAN IGNORED: `--body-file` and `--ct-dir`. The .ct
// writer lives in `replay_settled_transaction.mjs` and is not factored out for a second driver, so
// no container is written; `run_intra_block_live.sh` states that as NOT COVERED.
//
// Exit 0 when every named block was processed (whatever its rows say — the assertions are the
// caller's), 2 on bad arguments, 1 when a block could not be read at all.

import './runtime_crash_guard.mjs';

import { readFile } from 'node:fs/promises';

import { boundedJsonRpcFetch } from '../src/bounded_rpc_fetch.ts';

import { parseBudgetSeconds, parseBlockBudgetSeconds,
  INTRA_BLOCK_CONTROLS,
  createReplayNodeClient,
  probeProtocolVersion,
  protocolVersionLine,
  readReplayableWindow,
} from '../src/index.ts';
import { createNodeAvmHost } from './node_avm_host.ts';
import { createBlockBodyCache, createBodyFetcher, initializeReplayCrypto } from './body_store.mjs';
import { replayBlocks } from './block_replay.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const die = (msg) => { console.error(`replay-block: ${msg}`); process.exit(2); };

for (const unsupported of ['body-file', 'ct-dir']) {
  if (argv.includes(`--${unsupported}`)) {
    die(`--${unsupported} is not taken by this driver yet (it lives in replay_settled_transaction.mjs `
      + 'and is not factored out). Refusing rather than running without it.');
  }
}
const bodyStoreArg = arg('body-store');
if (argv.includes('--body-store') && (bodyStoreArg === undefined || bodyStoreArg.startsWith('--'))) {
  die('--body-store takes `auto` or a store base URL');
}
const url = arg('url');
const modulePath = arg('module', process.env.AVM_WASM_PATH);
const control = arg('control');
const json = argv.includes('--json');
// THE BUDGETS: `--budget-s` per transaction (default 1200) and `--block-budget-s` per block
// (default 3600); see `replay/src/replay_budget.ts`. A bad value is refused, never defaulted.
let budgetMs, blockBudgetMs;
try {
  budgetMs = parseBudgetSeconds(arg('budget-s'));
  blockBudgetMs = parseBlockBudgetSeconds(arg('block-budget-s'));
} catch (err) {
  die(err.message);
}
if (!url) die('--url <rpc> is required');
if (!modulePath) die('--module <avm.wasm> (or AVM_WASM_PATH) is required');
if (control !== undefined && !INTRA_BLOCK_CONTROLS.includes(control)) {
  die(`--control must be one of ${INTRA_BLOCK_CONTROLS.join(', ')}; got '${control}'`);
}

const blocks = [];
if (arg('block') !== undefined) blocks.push(Number(arg('block')));
if (arg('blocks') !== undefined) {
  for (const line of (await readFile(arg('blocks'), 'utf8')).split('\n')) {
    const text = line.replace(/#.*$/, '').trim();
    if (text !== '') blocks.push(Number(text));
  }
}
if (blocks.length === 0 || blocks.some((b) => !Number.isInteger(b) || b < 1)) {
  die('--block N or --blocks <file> naming positive block numbers is required');
}

const client = createReplayNodeClient({ url });
// The node's protocol against the pin, stated once and never a refusal (node_client.ts
// `probeProtocolVersion`): an alert reads the line; each transaction still decides by its own checks.
console.error(protocolVersionLine(await probeProtocolVersion(url)));
// Bodies decode their proof and recompute their hash through bb.js (Tx.schema, and
// fetchSettledTransaction's own hash check), so it is initialised before the first one.
await initializeReplayCrypto();
const host = await createNodeAvmHost(modulePath);
const window = await readReplayableWindow(client);

/** Every body-store GET this run made, and what each one was (body_store.mjs). */
const bodyStoreCalls = { gets: 0, verified: 0, outcomes: [] };
const bodyStore = bodyStoreArg === undefined ? undefined : createBlockBodyCache({
  inner: boundedJsonRpcFetch(),
  makeClient: (fetchImpl) => createReplayNodeClient({ url, fetchImpl }),
  fetchBody: createBodyFetcher({
    getNodeInfo: () => client.getNodeInfo(), bodyStore: bodyStoreArg, calls: bodyStoreCalls,
    prefix: 'replay-block',
  }),
  prefix: 'replay-block',
});

const { passes, unreadable } = await replayBlocks({
  client, host, blocks, window, budgetMs, blockBudgetMs, ...(control === undefined ? {} : { control }),
  ...(bodyStore === undefined ? {} : { bodyStore }),
});

const report = { url, control: control ?? null, window, bodyStore: bodyStoreArg === undefined ? null : bodyStoreCalls,
  blocks: passes };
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
