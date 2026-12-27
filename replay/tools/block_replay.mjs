// block_replay.mjs — the body of `replay_block.mjs`, as a function over a client and a host, so the
// offline checks drive the same per-block logic the CLI runs (a stub node, a stub store, a fake AVM)
// rather than a copy of it.
//
// Per block: one `getBlock(n, { includeTransactions: true })` for the body, then `range.ts`'s
// `replayBlockPass`. For a block AT OR BELOW THE FINALIZED TIP the node has pruned every
// transaction body, so:
//   * with a body store (`bodyStore`, from `body_store.mjs`'s `createBlockBodyCache`): every
//     transaction body of the block is fetched from the store and verified BEFORE the pass; a body
//     the store refuses is that transaction's named `failed` row (`body-store-refused`, its outcome
//     in the detail), and the pass runs over the store-joined client with no `below-finalized`
//     cut-off, because the archive still answers every state read;
//   * without one: the pass is told the finalized tip and every row is `below-finalized`, as before.
// A block above the finalized tip is never sent to the store: the node still serves its bodies.

import { encodeReplayInputs, replayBlockPass } from '../src/index.ts';

/**
 * @param {object} o
 * @param {object} o.client      the node client (`getBlock`, and everything `replayBlockPass` asks)
 * @param {object} o.host        the AVM host
 * @param {number[]} o.blocks    block numbers, processed in this order
 * @param {{finalized: number}} o.window  the replayable window (`readReplayableWindow`)
 * @param {string} [o.control]   one of `INTRA_BLOCK_CONTROLS`
 * @param {{client: object, prefetch: Function}} [o.bodyStore]  the store join, or none
 * @param {Function} [o.encode]  the AVM input encoder
 * @param {Function} [o.log]
 * @returns {Promise<{passes: object[], unreadable: number}>}
 */
export async function replayBlocks({
  client, host, blocks, window, control, bodyStore, encode = encodeReplayInputs, log = console.error,
  budgetMs, blockBudgetMs,
}) {
  const passes = [];
  let unreadable = 0;
  for (const n of blocks) {
    const full = await client.getBlock(n, { includeTransactions: true });
    if (full === undefined || full === null || full.body?.txEffects === undefined) {
      log(`replay-block: block ${n}: getBlock(${n}, { includeTransactions: true }) returned no body`);
      passes.push({ blockNumber: n, unreadable: true });
      unreadable += 1;
      continue;
    }
    const belowFinalized = n <= window.finalized;
    let passClient = client;
    let bodies;
    let bodyRefusals;
    if (belowFinalized && bodyStore !== undefined) {
      const hashes = full.body.txEffects.map((e) => e.txHash.toString().toLowerCase());
      const pre = await bodyStore.prefetch(hashes);
      passClient = bodyStore.client;
      bodyRefusals = pre.refused;
      bodies = {
        source: 'body-store',
        transactions: hashes.length,
        verified: pre.served.size,
        absent: pre.absent,
        refused: [...pre.refused].map(([txHash, err]) => ({ txHash, outcome: err.outcome, detail: err.message })),
      };
      log(`replay-block: block ${n} is below the finalized tip ${window.finalized}: `
        + `${pre.served.size}/${hashes.length} bod(y/ies) from the store verified, `
        + `${pre.absent.length} absent (404), ${pre.refused.size} refused`);
    }
    const pass = await replayBlockPass(passClient, host, passClient, encode, {
      blockNumber: n,
      effects: full.body.txEffects,
      blockState: full.header.state,
      // C2's answers at n are proven against this header (no second request for it).
      blockHeader: { header: full.header, archive: full.archive },
      // With the store joined, the archive answers every state read below the finalized tip, so
      // the cut-off is not applied; without it, every row of such a block is `below-finalized`.
      ...(bodies === undefined ? { finalized: window.finalized } : {}),
      ...(bodyRefusals === undefined ? {} : { bodyRefusals }),
      ...(control === undefined ? {} : { control }),
      // Each transaction's budget, and the block's (`replay/src/replay_budget.ts`); omitted means
      // the defaults, 1200 s and 3600 s.
      ...(budgetMs === undefined ? {} : { budgetMs }),
      ...(blockBudgetMs === undefined ? {} : { blockBudgetMs }),
      onOutcome: (o) => log(`replay-block: ${n}[${o.txIndexInBlock}] ${o.txHash.slice(0, 18)}… `
        + `${o.kind.toUpperCase()}${o.refusalKind ? ` ${o.refusalKind}` : ''}`
        + `${o.reproduced === undefined ? '' : ` reproduced=${o.reproduced}`}`
        + `${o.deployAndCall?.contracts.length ? ` deploy-and-call=${o.deployAndCall.contracts.length}` : ''}`),
    });
    log(`replay-block: block ${n}: boundary ${pass.block.boundary.status}, `
      + `${pass.block.checkedByC1}/${pass.block.transactions} link(s) checked by C1`);
    passes.push({ blockNumber: n, block: pass.block, outcomes: pass.outcomes, ...(bodies === undefined ? {} : { bodies }) });
  }
  return { passes, unreadable };
}
