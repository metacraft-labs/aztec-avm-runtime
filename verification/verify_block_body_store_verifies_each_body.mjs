#!/usr/bin/env node
// verify_block_body_store_verifies_each_body — L6 v3's history half: `replay_block.mjs --body-store`
// fetches every transaction body of a block below the finalized tip from the keyless TxFileStore,
// verifies each one, and refuses a body that fails verification BY NAME, for that transaction only;
// through the same code `replay_settled_transaction.mjs --body-store` uses (`body_store.mjs`).
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 ▸ "The heavy real-chain
// run" (`replay_block.mjs --body-store auto`), v3 plan item 3.
//
// MOCKS, JUSTIFIED (the L6 rule is no RPC to Aztec nodes and no store GET in tests):
//   * a STUB STORE (`storeFetch`): the HTTP GET `createBodyFetcher` makes, answering the published
//     network config and one `.bin` per hash from a table, and logging every URL. The location
//     derivation, the GET, the verification and the refusals are the real `body_store.mjs`.
//   * a STUB NODE: `getNodeInfo` (the store path's three facts), the block and its parent header,
//     and the witness answers of `_intra_block_fixtures.mjs`'s chain model (justified in its header).
//     `getTxByHash` goes through the REAL replay client (`createReplayNodeClient`, upstream's zod
//     schema) over the real shim, with a JSON-RPC transport that answers `null` (the pruned node);
//     `getTxEffect` throws a marker, so "reached its replay" means the verified body was accepted by
//     the client and handed on. The pass is the real `replayBlockPass`, driven by the real
//     `replayBlocks` (`block_replay.mjs`), with the fake AVM `feeHost`.
//   * THE BODIES are upstream's own `mockTx` (`@aztec-labs/stdlib/testing`), real `Tx` objects with
//     public calls and bound calldata, serialised with upstream's `toBuffer`. No committed fixture
//     body parses at @aztec-labs/stdlib 6.0.0 (they were captured from the v5 protocol), and a body
//     built by hand would test this file's idea of a `Tx` rather than upstream's.
//
// ARMS
//   1. Every body verified: each transaction reaches its replay through the real client, carrying
//      the requested hash; the GET URLs are `<base>/aztec-<l1ChainId>-<rollupVersion>-<rollup>/txs/
//      <hash>.bin`, the base read from the published config (`auto`).
//   2. CONTROL: no body store, so every row of the block is `below-finalized` and nothing is GOT.
//   3. Data whose recomputed hash is not the requested hash: refused `hash-recomputation-failed`, by
//      name, before its replay; the other transactions of the block still reach theirs.
//   4. Another transaction's body under this key: `mismatched`.
//   5. A calldata entry whose values do not hash to its declared hash: `calldata-unbound`.
//   6. A public call whose calldata no entry carries: `calldata-unbound`.
//   7. Too short: `truncated`. HTTP 500: `unavailable`. 404: the node is asked, and its null is the
//      engine's own `SettledTransactionNotFound`.
//   8. A block ABOVE the finalized tip never touches the store, body store or not.
//   9. The single-transaction driver uses the shared module and has no body-store code of its own;
//      its shim (`bodyStoreFetch` over `resolveBody`) refuses the same body as arm 3.
//  10. A store that never answers is refused `unavailable` when the GET's time runs out, not waited
//      on: `boundedGet` hands `fetchImpl` an AbortSignal (the stub honours it, as `fetch` does).
//  11. An answer that DECLARES more than the limit (Content-Length) is refused `oversize` without
//      reading its body.
//  12. An answer that declares nothing and STREAMS past the limit is refused `oversize`, and the
//      stream is cancelled near the limit rather than read to its end.
//  13. `verified` counts bodies that PASSED verification: with one body refused, it is 3 of 4 (it
//      used to count every HTTP 200, before the check).
//  16. ONE BAD FIELD IN THE BLOCK'S EFFECTS (a nullifier that is not a field) used to throw out of
//      the whole block pass. It is now boundary `body-malformed`: the first transaction, which
//      needs no overlay, still reaches its replay, and every later one is refused by name.
//  15. A BLOCK'S BUDGET: with the block's budget already spent (under a second), every transaction
//      is refused `replay-budget-exceeded` before its replay, and none reaches it; the default
//      budget is arm 1, where all four do.
//  14. One body whose decode throws something other than `BodyStoreRefused` refuses THAT
//      transaction as `malformed`, with the error's name, and the block's other bodies are still
//      served. It used to propagate and end the whole block's prefetch. The arm drives the generic
//      path directly: the fetch hands back bytes whose read throws a plain `TypeError`, standing in
//      for any field a decoder cannot read.
//
// OFFLINE. Every arm has a timeout; the summary counts every assertion.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  N, blockEffects, boundaryStates, chainModel, encode, feeHost, harness, mod, root,
} from './_intra_block_fixtures.mjs';

const { A, arm, done } = harness('verify_block_body_store_verifies_each_body', { timeoutMs: 60000 });
const store = await mod('replay/tools/body_store.mjs');
const { replayBlocks } = await mod('replay/tools/block_replay.mjs');
const { createReplayNodeClient } = await mod('replay/src/index.ts');
const dep = (p) => import(pathToFileURL(join(root, 'replay/node_modules/@aztec-labs', p)).href);
const { mockTx } = await dep('stdlib/dest/tests/mocks.js');
const { Tx, HashedValues } = await dep('stdlib/dest/tx/index.js');
const { Fr } = await dep('foundation/dest/curves/bn254/index.js');

await store.initializeReplayCrypto();

// ---- four real bodies, and the block whose effects name them ----------------------------------
const txs = [];
for (let seed = 1; seed <= 4; seed += 1) txs.push(await mockTx(seed));
const hashOf = (tx) => tx.txHash.toString().toLowerCase();
const effects = blockEffects().map((e, i) => ({ ...e, txHash: hashOf(txs[i]) }));
const goodBytes = new Map(txs.map((tx) => [hashOf(tx), tx.toBuffer()]));

const NODE_INFO = { l1ChainId: 11155111, rollupVersion: 7,
  l1ContractAddresses: { rollupAddress: { toString: () => '0x00000000000000000000000000000000000000ab' } } };
const BASE = 'https://store.invalid/testnet';
const PATH = 'aztec-11155111-7-0x00000000000000000000000000000000000000ab';
const CONFIG = { testnet: { txCollectionFileStoreUrls: [BASE] } };

/** The stub store. `bodies` maps hash -> bytes | { status }. */
function storeFetch(bodies) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url === store.NETWORK_CONFIG_URL) return new Response(JSON.stringify(CONFIG), { status: 200 });
    const m = /\/txs\/(0x[0-9a-f]{64})\.bin$/.exec(url);
    const body = m && url.startsWith(`${BASE}/${PATH}/txs/`) ? bodies.get(m[1]) : undefined;
    if (body === undefined) return new Response('', { status: 404 });
    if (body.status !== undefined) return new Response('', { status: body.status });
    return new Response(body, { status: 200 });
  };
  return { fetchImpl, urls };
}

/** The pruned node's JSON-RPC transport: every request answers `null`. */
const prunedNode = () => {
  const methods = [];
  const inner = async (_host, body) => {
    const reqs = Array.isArray(body) ? body : [body];
    for (const r of reqs) methods.push(r.method);
    const res = reqs.map((r) => ({ jsonrpc: '2.0', id: r.id, result: null }));
    return { response: Array.isArray(body) ? res : res[0], headers: new Headers() };
  };
  return { inner, methods };
};

/** The stub node: the block, its parent, the chain model's witnesses; `getTxEffect` is a marker. */
function stubNode(blockEffects = effects) {
  const reached = [];
  const { source } = chainModel(effects);
  const node = {
    ...source,
    url: 'fake://node',
    async getNodeInfo() { return NODE_INFO; },
    // N's header and N-1's are the chain model's: they carry the roots C2's proven answers are
    // checked against, and the leaf counts the body produces.
    async getBlock(n, opts) {
      if (Number(n) !== N || opts?.includeTransactions !== true) throw new Error(`stubNode: getBlock(${n})`);
      const data = await source.getBlockData(N);
      return { header: data.header, archive: data.archive, body: { txEffects: blockEffects } };
    },
    async getBlockData(b) {
      if (Number(b) !== N - 1) throw new Error(`stubNode: getBlockData(${b})`);
      return source.getBlockData(b);
    },
    async fetchSettledTx() { throw new Error('stubNode: fetchSettledTx must come from the store-joined client'); },
    async fetchSettledTxEffect(txHash) {
      reached.push(txHash.toString().toLowerCase());
      throw Object.assign(new Error('fake: replay reached'), { kind: 'fake-replay-reached' });
    },
  };
  return { node, reached };
}

/** One `replayBlocks` run over block N; `bodies` undefined means no body store. */
async function run({ bodies, finalized = N + 50, budgets = {}, blockEffects } = {}) {
  const { node, reached } = stubNode(blockEffects);
  const { fetchImpl, urls } = storeFetch(bodies ?? new Map());
  const { inner, methods } = prunedNode();
  const calls = { gets: 0, verified: 0, outcomes: [] };
  const served = [];
  const bodyStore = bodies === undefined ? undefined : store.createBlockBodyCache({
    inner,
    makeClient: (shim) => {
      const real = createReplayNodeClient({ url: 'http://node.invalid', fetchImpl: shim });
      return { ...node, async fetchSettledTx(h) {
        const tx = await real.fetchSettledTx(h);
        served.push([h.toString().toLowerCase(), tx.txHash.toString().toLowerCase()]);
        return tx;
      } };
    },
    fetchBody: store.createBodyFetcher({ getNodeInfo: () => node.getNodeInfo(), bodyStore: 'auto', calls,
      fetchImpl, log: () => {} }),
    log: () => {},
  });
  const { passes } = await replayBlocks({
    client: node, host: feeHost().host, blocks: [N], encode, log: () => {},
    window: { tip: finalized + 10, finalized, from: finalized + 1, to: finalized + 10, blocks: 10 },
    ...(bodyStore === undefined ? {} : { bodyStore }),
    ...budgets,
  });
  return { pass: passes[0], reached, urls, calls, served, methods };
}
const rowOf = (pass, i) => pass.outcomes.find((o) => o.txIndexInBlock === i);
const withBody = (i, value) => new Map([...goodBytes, [hashOf(txs[i]), value]]);

await arm('1. every body verified: each reaches its replay through the real client, by its own hash', async () => {
  const r = await run({ bodies: goodBytes });
  A.equal(r.pass.bodies.source, 'body-store');
  A.equal(r.pass.bodies.verified, 4);
  A.deepEqual(r.pass.bodies.refused, []);
  A.deepEqual(r.served.map(([want, got]) => want === got), [true, true, true, true], JSON.stringify(r.served));
  A.deepEqual(r.reached, effects.map((e) => e.txHash), 'every transaction, in index order, reached its replay');
  A.deepEqual(r.pass.outcomes.map((o) => o.refusalKind), effects.map(() => 'fake-replay-reached'));
  A.equal(r.urls[0], store.NETWORK_CONFIG_URL, '`auto` reads the base from the published config first');
  A.deepEqual(r.urls.slice(1), effects.map((e) => `${BASE}/${PATH}/txs/${e.txHash}.bin`));
  A.equal(r.calls.gets, 4);
  A.ok(!r.methods.some((m) => /getTxByHash$/.test(m)), 'no getTxByHash reached the node: every body came from the store');
});

await arm('2. CONTROL: without a body store every row is below-finalized and nothing is fetched', async () => {
  const r = await run();
  A.equal(r.pass.bodies, undefined);
  A.deepEqual(r.pass.outcomes.map((o) => o.kind), effects.map(() => 'below-finalized'));
  A.deepEqual(r.reached, []);
  A.deepEqual(r.urls, []);
});

const refusedRow = (r, i, outcome) => {
  const row = rowOf(r.pass, i);
  A.equal(row.kind, 'failed');
  A.equal(row.refusalKind, 'body-store-refused', `row ${i}: ${row.refusalKind} ${row.detail}`);
  A.match(row.detail, new RegExp(`^body store: ${outcome} `));
  A.deepEqual(r.pass.bodies.refused.map((x) => [x.txHash, x.outcome]), [[hashOf(txs[i]), outcome]]);
  A.ok(!r.reached.includes(hashOf(txs[i])), `transaction ${i} reached its replay with a refused body`);
  A.deepEqual(r.reached, effects.map((e) => e.txHash).filter((h) => h !== hashOf(txs[i])),
    'every other transaction of the block still reached its replay');
};

await arm('3. data whose recomputed hash is not the requested hash: hash-recomputation-failed, by name, that transaction only', async () => {
  const t = txs[1];
  const body = Tx.from({ txHash: t.txHash, data: txs[2].data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata });
  refusedRow(await run({ bodies: withBody(1, body.toBuffer()) }), 1, 'hash-recomputation-failed');
});

await arm('4. another transaction\'s body under this key: mismatched', async () => {
  refusedRow(await run({ bodies: withBody(2, txs[3].toBuffer()) }), 2, 'mismatched');
});

await arm('5. a calldata entry whose values do not hash to its declared hash: calldata-unbound', async () => {
  const t = txs[3];
  const [first, ...rest] = t.publicFunctionCalldata;
  const entry = new HashedValues([...first.values.slice(0, -1), new Fr(0xbadn)], first.hash);
  const body = Tx.from({ txHash: t.txHash, data: t.data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: [entry, ...rest] });
  A.equal((await Tx.computeTxHash(body)).toString().toLowerCase(), hashOf(t), 'the transaction hash is unchanged');
  refusedRow(await run({ bodies: withBody(3, body.toBuffer()) }), 3, 'calldata-unbound');
});

await arm('6. a public call whose calldata entry is missing: calldata-unbound', async () => {
  const t = txs[0];
  const body = Tx.from({ txHash: t.txHash, data: t.data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata.slice(1) });
  refusedRow(await run({ bodies: withBody(0, body.toBuffer()) }), 0, 'calldata-unbound');
});

await arm('7. truncated and HTTP 500 refuse by name; a 404 asks the node, which answers not-found', async () => {
  refusedRow(await run({ bodies: withBody(1, Buffer.alloc(16)) }), 1, 'truncated');
  refusedRow(await run({ bodies: withBody(2, { status: 500 }) }), 2, 'unavailable');
  const r = await run({ bodies: withBody(3, { status: 404 }) });
  A.deepEqual(r.pass.bodies.absent, [hashOf(txs[3])]);
  A.equal(rowOf(r.pass, 3).refusalKind, 'replay-transaction-not-found', rowOf(r.pass, 3).detail);
  A.ok(r.methods.some((m) => /getTxByHash$/.test(m)), 'the 404 was asked of the node');
  A.equal(r.urls.filter((u) => u.endsWith(`${hashOf(txs[3])}.bin`)).length, 1, 'a 404 is not GOT twice');
});

await arm('8. a block above the finalized tip never touches the store', async () => {
  const r = await run({ bodies: goodBytes, finalized: N - 1 });
  A.equal(r.pass.bodies, undefined);
  A.deepEqual(r.urls, []);
  A.equal(r.calls.gets, 0);
  A.equal(r.reached.length, 0, 'the stub node serves no body, so nothing reached a replay');
  A.ok(r.pass.outcomes.every((o) => o.kind === 'failed'), 'and every row says why, by name');
});

await arm('9. the single-transaction driver shares this code, and its shim refuses the same body', async () => {
  const src = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  A.match(src, /from '\.\/body_store\.mjs'/);
  for (const own of [/function txResultFromBody/, /function bodyStoreFetch/, /class BodyStoreRefused/,
    /function storeBaseFor/, /txCollectionFileStoreUrls/]) {
    A.doesNotMatch(src, own, `replay_settled_transaction.mjs carries its own ${own}`);
  }
  A.match(src, /bodyStoreFetch\(counted, \(key\) => resolveBody\(key, fetchBody\)\)/);
  // That shim, over the real client, with arm 3's body.
  const t = txs[1];
  const body = Tx.from({ txHash: t.txHash, data: txs[2].data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata });
  const { fetchImpl } = storeFetch(withBody(1, body.toBuffer()));
  const fetchBody = store.createBodyFetcher({ getNodeInfo: async () => NODE_INFO, bodyStore: BASE,
    calls: { gets: 0, verified: 0, outcomes: [] }, fetchImpl, log: () => {} });
  const { inner } = prunedNode();
  const client = createReplayNodeClient({ url: 'http://node.invalid',
    fetchImpl: store.bodyStoreFetch(inner, (key) => store.resolveBody(key, fetchBody, { log: () => {} })) });
  let thrown;
  try { await client.fetchSettledTx(t.txHash); } catch (err) { thrown = err; }
  let cause = thrown;
  while (cause !== undefined && cause?.name !== 'BodyStoreRefused') cause = cause?.cause;
  A.equal(cause?.outcome, 'hash-recomputation-failed', `threw ${thrown?.name}: ${thrown?.message?.slice(0, 200)}`);
  // And the good body through the same shim is the transaction.
  const ok = createReplayNodeClient({ url: 'http://node.invalid', fetchImpl: store.bodyStoreFetch(inner,
    (key) => store.resolveBody(key, store.createBodyFetcher({ getNodeInfo: async () => NODE_INFO, bodyStore: BASE,
      calls: { gets: 0, verified: 0, outcomes: [] }, fetchImpl: storeFetch(goodBytes).fetchImpl, log: () => {} }),
    { log: () => {} })) });
  A.equal((await ok.fetchSettledTx(t.txHash)).txHash.toString().toLowerCase(), hashOf(t));
});

await arm('10. a store that never answers is refused unavailable when the GET times out', async () => {
  const hang = (_url, { signal } = {}) => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
  });
  const t0 = Date.now();
  let thrown;
  try { await store.boundedGet(`${BASE}/x.bin`, { fetchImpl: hang, timeoutMs: 200 }); } catch (e) { thrown = e; }
  A.equal(thrown?.name, 'BodyStoreRefused', `threw ${thrown?.name}: ${thrown?.message}`);
  A.equal(thrown.outcome, 'unavailable');
  A.match(thrown.message, /did not answer within 200 ms/);
  A.ok(Date.now() - t0 < 5000, `it waited ${Date.now() - t0} ms`);
  A.equal(store.BODY_FETCH_TIMEOUT_MS, 60000, 'the default is the runtime\'s artifact-fetch bound');
});

await arm('11. an answer declaring more than the limit is refused oversize, its body unread', async () => {
  let pulled = 0;
  const body = new ReadableStream({ pull(c) { pulled += 1; c.enqueue(new Uint8Array(1024)); } });
  const big = async () => new Response(body, { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } });
  let thrown;
  try { await store.boundedGet(`${BASE}/x.bin`, { fetchImpl: big }); } catch (e) { thrown = e; }
  A.equal(thrown?.outcome, 'oversize', `threw ${thrown?.name}: ${thrown?.message}`);
  A.match(thrown.message, /declares 67108864 bytes/);
  A.ok(pulled <= 1, `the body was read (${pulled} chunk(s)) after its length already refused it`);
});

await arm('12. a body streaming past the limit is refused oversize and cancelled near the limit', async () => {
  let produced = 0;
  const chunk = 64 * 1024;
  const body = new ReadableStream({ pull(c) { produced += chunk; c.enqueue(new Uint8Array(chunk)); } });
  const endless = async () => new Response(body, { status: 200 });
  let thrown;
  try { await store.boundedGet(`${BASE}/x.bin`, { fetchImpl: endless, maxBytes: 1024 * 1024 }); } catch (e) { thrown = e; }
  A.equal(thrown?.outcome, 'oversize', `threw ${thrown?.name}: ${thrown?.message}`);
  A.ok(produced <= 1024 * 1024 + 4 * chunk, `${produced} bytes were produced for a 1 MiB limit`);
  A.equal(store.MAX_BODY_BYTES, 32 * 1024 * 1024);
  // CONTROL: a body under the limit, with no Content-Length, arrives whole.
  const small = async () => new Response(new Uint8Array(5000), { status: 200 });
  const got = await store.boundedGet(`${BASE}/x.bin`, { fetchImpl: small, maxBytes: 1024 * 1024 });
  A.equal(got.status, 200);
  A.equal(got.bytes.length, 5000);
});

await arm('13. verified counts bodies that passed verification, not HTTP 200s', async () => {
  const t = txs[1];
  const bad = Tx.from({ txHash: t.txHash, data: txs[2].data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata });
  const r = await run({ bodies: withBody(1, bad.toBuffer()) });
  A.equal(r.calls.gets, 4, 'four bodies were GOT');
  A.equal(r.calls.outcomes.filter((o) => o.status === 200).length, 4, 'all four answered 200');
  A.equal(r.calls.verified, 3, 'and three of them verified');
});

await arm('14. one body whose decode throws a plain error refuses only that transaction (malformed)', async () => {
  const hashes = txs.map(hashOf);
  const unreadable = { length: 64, subarray() { throw new TypeError("Cannot read properties of undefined (reading 'fields')"); } };
  const fetchBody = async (key) => (key === hashes[2]
    ? { status: 200, bytes: unreadable }
    : { status: 200, bytes: goodBytes.get(key) });
  const out = await store.prefetchBlockBodies(hashes, fetchBody, { log: () => {} });
  A.equal(out.refused.size, 1, 'exactly one body is refused');
  A.equal(out.refused.get(hashes[2])?.outcome, 'malformed');
  A.match(out.refused.get(hashes[2]).message, /TypeError: Cannot read properties/);
  A.deepEqual([...out.served.keys()].sort(), hashes.filter((h) => h !== hashes[2]).sort(),
    'every other body of the block is served');
});

await arm('15. a spent block budget refuses every transaction before its replay', async () => {
  const r = await run({ bodies: goodBytes, budgets: { blockBudgetMs: 500 } });
  A.equal(r.pass.outcomes.length, 4);
  A.deepEqual(r.pass.outcomes.map((o) => o.refusalKind), effects.map(() => 'replay-budget-exceeded'),
    JSON.stringify(r.pass.outcomes.map((o) => o.refusalKind)));
  A.match(r.pass.outcomes[0].detail, /block .*'s budget was spent/);
  A.deepEqual(r.reached, [], 'no transaction reached its replay');
});

await arm('16. one bad field in the block\'s effects is a block-level refusal, not a lost block', async () => {
  const bad = effects.map((e, i) => (i === 2 ? { ...e, nullifiers: [...e.nullifiers, 'not a field'] } : e));
  const r = await run({ bodies: goodBytes, blockEffects: bad });
  A.equal(r.pass.block.boundary.status, 'body-malformed', JSON.stringify(r.pass.block.boundary));
  A.match(r.pass.block.boundary.detail, /fieldKey/);
  A.equal(r.pass.outcomes.length, 4, 'every transaction of the block has a row');
  A.deepEqual(r.reached, [effects[0].txHash], 'the first transaction still reached its replay');
  A.ok(r.pass.outcomes.slice(1).every((o) => o.kind === 'failed' && /fieldKey/.test(o.detail)),
    JSON.stringify(r.pass.outcomes.map((o) => [o.kind, o.refusalKind])));
});

done();
