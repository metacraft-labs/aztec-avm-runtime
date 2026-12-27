#!/usr/bin/env node
// verify_body_store_payload_binding — `replay_settled_transaction.mjs --body-file` (the same join as
// `--body-store`, with the body already on disk) requires each body-store payload to decode exactly
// and verifies it against its recomputed transaction hash and its calldata hashes before the replay
// uses it, and refuses one that does not verify BY NAME (`BodyStoreRefused`, kind
// `body-store-refused`, with its outcome).
//
// WHAT IS EXERCISED IS THE DRIVER ITSELF, run as a child process exactly as a caller runs it, so the
// check holds whatever the driver's body-store code is called and wherever it lives.
//
// MOCKS, JUSTIFIED (no RPC to Aztec nodes and no store GET in tests):
//   * a STUB NODE: a JSON-RPC server on 127.0.0.1 that answers `null` to every request and logs
//     each method. That is a pruned node: `getTxByHash` is answered from the body file by the
//     driver's own shim (so it must never reach the node), and the first call that does reach it,
//     `getTxEffect`, answers `null`, which the engine reports as `SettledTransactionNotFound`
//     naming `getTxEffect`. "The node was asked for the effect" therefore means the body was
//     accepted and handed on; a refusal before that point means it was not. Nothing after it runs,
//     so no AVM module is needed (`--module` names a path that is never opened).
//   * THE BODIES are upstream's own `mockTx` (`@aztec-labs/stdlib/testing`), real `Tx` objects with
//     public calls and bound calldata, serialised with upstream's `toBuffer`. A body built by hand
//     would test this file's idea of a `Tx` rather than upstream's, and no committed fixture body
//     parses at @aztec-labs/stdlib 6.0.0 (they were captured from the v5 protocol).
//
// ARMS
//   1. CONTROL: a body whose data hashes to the requested hash is accepted, and the node is asked
//      for that transaction's effect.
//   2. The recomputed hash must be the requested hash: a body with the requested key in its leading
//      32 bytes and another transaction's data is refused `hash-recomputation-failed`.
//   3. CONTROL: a body whose leading 32 bytes are another transaction's hash is refused
//      `mismatched`.
//   4. A calldata entry whose values do not hash to its declared hash: `calldata-unbound`.
//   5. A public call whose calldata no entry carries: `calldata-unbound`.
//   6. A payload must decode exactly: an accepted body with one byte appended is refused
//      `trailing-bytes`, naming the count.
//   In every refused arm the node is never asked for the effect, and never for `getTxByHash`.
//
// OFFLINE. Every arm has a timeout; the summary counts every assertion.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { harness, root } from './_intra_block_fixtures.mjs';

const { A, arm, done } = harness('verify_body_store_payload_binding', { timeoutMs: 120000 });
const dep = (p) => import(pathToFileURL(join(root, 'replay/node_modules/@aztec-labs', p)).href);
const { mockTx } = await dep('stdlib/dest/tests/mocks.js');
const { Tx, HashedValues } = await dep('stdlib/dest/tx/index.js');
const { Fr } = await dep('foundation/dest/curves/bn254/index.js');

const txs = [];
for (let seed = 1; seed <= 3; seed += 1) txs.push(await mockTx(seed));
const hashOf = (tx) => tx.txHash.toString().toLowerCase();

// ---- the stub node ----------------------------------------------------------------------------
let methods = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    const reqs = Array.isArray(body) ? body : [body];
    for (const r of reqs) methods.push(String(r.method));
    const answers = reqs.map((r) => ({ jsonrpc: '2.0', id: r.id, result: null }));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
  });
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}`;

const dir = mkdtempSync(join(tmpdir(), 'body-store-binding-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

/** Run the driver for `tx` with `bytes` as its body; resolves with its exit status and stderr. */
async function drive(tx, bytes, name) {
  const file = join(dir, `${name}.bin`);
  writeFileSync(file, bytes);
  methods = [];
  const child = spawn(process.execPath, [
    'tools/replay_settled_transaction.mjs',
    '--url', url, '--tx', tx.txHash.toString(), '--body-file', file,
    '--module', join(dir, 'no-module-is-opened.wasm'),
  ], { cwd: join(root, 'replay'), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.resume();
  const status = await new Promise((ok) => child.on('close', (code) => ok(code)));
  return { status, stderr, methods: [...methods] };
}

const accepted = (r, tx) => {
  A.notEqual(r.status, 0, 'the stub node serves no effect, so the run cannot succeed');
  A.doesNotMatch(r.stderr, /BodyStoreRefused|body-store-refused/, r.stderr.slice(-800));
  A.ok(r.methods.some((m) => /getTxEffect$/.test(m)),
    `the node was never asked for the effect of ${hashOf(tx)}: ${r.methods.join(', ')}\n${r.stderr.slice(-800)}`);
  A.ok(!r.methods.some((m) => /getTxByHash$/.test(m)), 'getTxByHash reached the node');
};

const refused = (r, outcome) => {
  A.notEqual(r.status, 0);
  A.match(r.stderr, new RegExp(`BodyStoreRefused: body store: ${outcome} `), r.stderr.slice(-800));
  A.match(r.stderr, /kind: 'body-store-refused'/);
  A.match(r.stderr, new RegExp(`outcome: '${outcome}'`));
  A.ok(!r.methods.some((m) => /getTxEffect$/.test(m)),
    `the replay asked the node for the effect after the body was refused: ${r.methods.join(', ')}`);
  A.ok(!r.methods.some((m) => /getTxByHash$/.test(m)), 'getTxByHash reached the node');
};

await arm('1. CONTROL: a body whose data hashes to the requested hash is accepted', async () => {
  accepted(await drive(txs[0], txs[0].toBuffer(), 'accepted'), txs[0]);
});

await arm('2. the recomputed hash must be the requested hash: hash-recomputation-failed', async () => {
  const t = txs[1];
  const otherData = Tx.from({ txHash: t.txHash, data: txs[2].data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata });
  A.equal(`0x${otherData.toBuffer().subarray(0, 32).toString('hex')}`, hashOf(t),
    'the body carries the requested key in its leading 32 bytes');
  A.notEqual((await Tx.computeTxHash(otherData)).toString().toLowerCase(), hashOf(t));
  refused(await drive(t, otherData.toBuffer(), 'other-data'), 'hash-recomputation-failed');
});

await arm('3. CONTROL: a body under another transaction\'s hash is refused mismatched', async () => {
  refused(await drive(txs[1], txs[2].toBuffer(), 'mismatched'), 'mismatched');
});

await arm('4. a calldata entry whose values do not hash to its declared hash: calldata-unbound', async () => {
  const t = txs[2];
  const [first, ...rest] = t.publicFunctionCalldata;
  A.ok(first !== undefined, 'mockTx carries public calldata');
  const entry = new HashedValues([...first.values.slice(0, -1), new Fr(0xbadn)], first.hash);
  const body = Tx.from({ txHash: t.txHash, data: t.data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: [entry, ...rest] });
  A.equal((await Tx.computeTxHash(body)).toString().toLowerCase(), hashOf(t),
    'the transaction hash is unchanged, so this arm exercises the calldata check alone');
  refused(await drive(t, body.toBuffer(), 'calldata-values'), 'calldata-unbound');
});

await arm('5. a public call whose calldata no entry carries: calldata-unbound', async () => {
  const t = txs[0];
  const body = Tx.from({ txHash: t.txHash, data: t.data, chonkProof: t.chonkProof,
    contractClassLogFields: t.contractClassLogFields, publicFunctionCalldata: t.publicFunctionCalldata.slice(1) });
  refused(await drive(t, body.toBuffer(), 'calldata-missing'), 'calldata-unbound');
});

await arm('6. a payload must decode exactly: one byte after the transaction is trailing-bytes', async () => {
  const t = txs[0];
  const r = await drive(t, Buffer.concat([t.toBuffer(), Buffer.from([0])]), 'one-more-byte');
  refused(r, 'trailing-bytes');
  A.match(r.stderr, /with 1 byte\(s\) left over/);
});

server.close();
done();
