// block_selection.mjs — how `select_multi_tx_blocks.mjs` finds blocks with >= `minTxs`
// transactions, as functions over a client so the offline checks drive the real search with a stub
// node. Two modes:
//
//   WINDOW (`selectWindowBlocks`): the replayable window just below the tip, newest first. Every
//     body there is still served by the node. Measured insufficient on its own: on 2026-12-19 a
//     5-block run found no block with >= 2 transactions in either chain's window, and measured
//     nothing.
//
//   HISTORY (`selectHistoryBlocks`): `spread` sample points spread evenly over 1..finalized, and
//     from each a scan BACK of at most `maxScan` blocks for the first block with >= `minTxs`. Below
//     the finalized tip the node's archive still answers every state read; only the transaction
//     bodies are pruned, and `replay_block.mjs --body-store` joins them from the published store.
//     The segments are disjoint — sample i scans no lower than sample i-1's point + 1 — so no block
//     is selected twice and `maxScan` bounds the work at `spread * maxScan` header reads.
//
// CHEAP FIRST, both modes: one `getBlock(n)` (header only) per block, and the body
// (`getBlock(n, { includeTransactions: true })`) only when the header's `totalManaUsed` says the
// block did work (`range.ts`'s rule). Both calls are on L0's permitted fourteen.

/** `totalManaUsed` is an Fr; zero means the block did no work. */
const didWork = (head) => {
  const mana = String(head?.header?.totalManaUsed ?? '0');
  return !(mana === '0' || /^0x0*$/.test(mana));
};

/** The block's transaction count, cheap first: `undefined` when it is absent or did no work. */
async function countTransactions(client, n, counters) {
  counters.headers += 1;
  const head = await client.getBlock(n);
  if (head === undefined || head === null || !didWork(head)) return undefined;
  counters.bodies += 1;
  const full = await client.getBlock(n, { includeTransactions: true });
  return full?.body?.txEffects?.length ?? 0;
}

/**
 * The window mode: newest first from the tip down to `window.from`, at most `limit` blocks.
 * @returns {Promise<{blocks: {n: number, txs: number}[], scanned: number, headers: number, bodies: number}>}
 */
export async function selectWindowBlocks(client, window, { minTxs, limit, log = () => {} }) {
  const counters = { headers: 0, bodies: 0 };
  const blocks = [];
  let scanned = 0;
  for (let n = window.to; n >= window.from && blocks.length < limit; n -= 1) {
    scanned += 1;
    const txs = await countTransactions(client, n, counters);
    if (txs === undefined || txs < minTxs) continue;
    blocks.push({ n, txs });
    log(`block ${n}: ${txs} transaction(s)`);
  }
  return { blocks, scanned, ...counters };
}

/**
 * The sample points: `spread` points spread evenly over 1..finalized, as segment upper ends.
 * Segment i is (lo_i, hi_i] with hi_i = floor((i + 1) * finalized / spread), lo_i = hi_{i-1}.
 * Empty segments (more points than blocks) are dropped.
 */
export function samplePoints(finalized, spread) {
  const points = [];
  let lo = 0;
  for (let i = 0; i < spread; i += 1) {
    const hi = Math.floor(((i + 1) * finalized) / spread);
    if (hi > lo) points.push({ lo, hi });
    lo = Math.max(lo, hi);
  }
  return points;
}

/**
 * The history mode. Newest sample first; from each point scan back at most `maxScan` blocks, never
 * below its segment, and take the FIRST block with >= `minTxs`. At most `limit` blocks overall.
 * @returns {Promise<{blocks: {n: number, txs: number, point: number}[], points: number,
 *   emptyPoints: number[], scanned: number, headers: number, bodies: number}>}
 */
export async function selectHistoryBlocks(client, finalized, { spread, maxScan, minTxs, limit, log = () => {} }) {
  const counters = { headers: 0, bodies: 0 };
  const blocks = [];
  const emptyPoints = [];
  let scanned = 0;
  const points = samplePoints(finalized, spread).reverse();
  for (const { lo, hi } of points) {
    if (blocks.length >= limit) break;
    const floor = Math.max(lo + 1, hi - maxScan + 1);
    let found;
    for (let n = hi; n >= floor; n -= 1) {
      scanned += 1;
      const txs = await countTransactions(client, n, counters);
      if (txs === undefined || txs < minTxs) continue;
      found = { n, txs, point: hi };
      break;
    }
    if (found === undefined) {
      emptyPoints.push(hi);
      log(`sample point ${hi}: no block with >= ${minTxs} transaction(s) in ${floor}..${hi}`);
      continue;
    }
    blocks.push(found);
    log(`sample point ${hi}: block ${found.n}, ${found.txs} transaction(s)`);
  }
  return { blocks, points: points.length, emptyPoints, scanned, ...counters };
}
