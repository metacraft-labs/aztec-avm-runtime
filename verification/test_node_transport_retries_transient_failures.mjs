#!/usr/bin/env node
// A transient transport failure (connection reset, 429, 5xx) is retried, a bounded number of times,
// with backoff; a permanent one, and every JSON-RPC answer, is not; and a failure that persists is
// still refused as NodeUnreachable, by name.
//
// MEASURED (blocktracer, mainnet re-decide on aztec-avm-runtime 7022c3d4, gpu-server-002,
// 2026-12-19): 20 of 157 rows (13%) ended as NodeUnreachable, every one "read ECONNRESET" or "other
// side closed" from the local body proxy, 84–223 s into a long row. One reset discarded the whole
// replay.
//
// REAL BOUNDARY: a real HTTP server on 127.0.0.1 whose replies are scripted per request (drop the
// connection, 503, 429, 400, a JSON-RPC error, or the answer), and the real client and transport.
//
// ARMS:
//   1. one dropped connection, then the answer: the call succeeds on the 2nd request, one retry logged;
//   2. a 503 and then a 429, then the answer: succeeds on the 3rd request;
//   3. control: a connection that drops EVERY time is refused as NodeUnreachable after exactly
//      `attempts` requests, no more;
//   4. a permanent 400 is refused as NodeUnreachable after 1 request (not retried);
//   5. a JSON-RPC error answer (in a 200) reaches the caller after 1 request (not retried);
//   6. a replay whose hydration source is the real client survives one dropped connection
//      mid-hydration and is reported;
//   7. control: the same replay against a source that always drops ends as NodeUnreachable.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const { createReplayNodeClient, NodeUnreachable } = await mod('replay/src/node_client.ts');
const { replaySettledTransaction } = await mod('replay/src/replay_execution.ts');

/** A node on loopback. `script(n, method)` decides the n-th request's reply. */
async function node(script) {
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      n += 1;
      const body = JSON.parse(raw);
      const one = Array.isArray(body) ? body[0] : body;
      const reply = script(n, one.method);
      const answer = (result) => {
        const payload = Array.isArray(body) ? body.map((b) => ({ jsonrpc: '2.0', id: b.id, result })) : { jsonrpc: '2.0', id: one.id, result };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      };
      if (reply === 'drop') return req.socket.destroy();
      if (typeof reply === 'number') return res.writeHead(reply, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `status ${reply}` } }));
      if (reply === 'rpc-error') {
        const err = (b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'node said no' } });
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? body.map(err) : err(one)));
      }
      return answer(reply.result);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests: () => n, close: () => server.close() };
}
const logs = [];
const client = (url, attempts = 4) => createReplayNodeClient({
  url, expectedProtocolVersion: {},
  transientRetry: { attempts, baseDelayMs: 1, maxDelayMs: 4, log: (l) => logs.push(l) },
});

let failed = 0;
const arm = async (name, body) => {
  logs.length = 0;
  try { await body(); console.log(`ok   ${name}`); }
  catch (err) { failed += 1; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n')[0]}`); }
};

await arm('1. one dropped connection, then the answer: succeeds on the 2nd request, one retry logged', async () => {
  const n = await node((i) => (i === 1 ? 'drop' : { result: 89256 }));
  try {
    assert.equal(await client(n.url).getBlockNumber(), 89256);
    assert.equal(n.requests(), 2);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /transient, attempt 1\/4/);
  } finally { n.close(); }
});

await arm('2. a 503 and a 429, then the answer: succeeds on the 3rd request', async () => {
  const n = await node((i) => (i === 1 ? 503 : i === 2 ? 429 : { result: 7 }));
  try {
    assert.equal(await client(n.url).getBlockNumber(), 7);
    assert.equal(n.requests(), 3);
  } finally { n.close(); }
});

await arm('3. control: a connection that always drops is refused as NodeUnreachable after exactly 4 requests', async () => {
  const n = await node(() => 'drop');
  try {
    await assert.rejects(client(n.url).getBlockNumber(), (err) => err instanceof NodeUnreachable);
    assert.equal(n.requests(), 4);
  } finally { n.close(); }
});

await arm('4. a permanent 400 is refused as NodeUnreachable after 1 request', async () => {
  const n = await node(() => 400);
  try {
    await assert.rejects(client(n.url).getBlockNumber(), (err) => err instanceof NodeUnreachable);
    assert.equal(n.requests(), 1);
  } finally { n.close(); }
});

await arm('5. a JSON-RPC error answer reaches the caller after 1 request', async () => {
  const n = await node(() => 'rpc-error');
  try {
    await assert.rejects(client(n.url).getBlockNumber(), (err) => !(err instanceof NodeUnreachable) && /node said no/.test(String(err?.message)));
    assert.equal(n.requests(), 1);
  } finally { n.close(); }
});

// ── a replay reading its hydration state through the real client ─────────────────────────────────
const root0 = { root: { toString: () => '0x01' } };
const settled = {
  txHash: '0x2560c11ef758230fd5eaff14a1ae113b3aefeb7754b0f21652a12648723200e0', l2BlockNumber: 66048,
  txIndexInBlock: 0, revertCode: 0,
  txEffect: { data: { nullifiers: [], publicDataWrites: [], transactionFee: 0n } },
  contracts: [],
  blockData: { header: { state: {
    partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 }, l1ToL2MessageTree: root0,
  } } },
};
const nullifier = (k) => `0x${(k + 1).toString(16).padStart(64, '0')}`;
/** An AVM that reads three nullifiers; the node holds none of them, so the run converges at round 2. */
const host = {
  freshInstance: async () => ({
    registerContractClass() {}, registerContractInstance() {}, insertNullifier() {}, insertPublicDataLeaf() {},
    insertL1ToL2Message() {}, treeRoots: () => ({}), executedSteps: () => null,
    simulate: () => ({ revertCode: 0, result: {
      hints: { getPreviousValueIndexHints: [0, 1, 2].map((k) => ({ treeId: 0, value: nullifier(k), alreadyPresent: false })), getLeafValueHints: [] },
      publicTxEffect: { transactionFee: 0n, publicDataWrites: [], nullifiers: [] }, stats: { total_instructions_executed: 3 },
    } }),
  }),
};

await arm('6. a replay whose hydration source is the real client survives one dropped connection', async () => {
  const n = await node((i) => (i === 2 ? 'drop' : { result: null }));
  try {
    const outcome = await replaySettledTransaction(host, client(n.url), settled, () => new Uint8Array());
    assert.ok(outcome.rounds.length >= 2, `rounds ${outcome.rounds.length}`);
    assert.ok(n.requests() >= 4, `only ${n.requests()} requests: the drop was not in the hydration path`);
    assert.equal(logs.length, 1, `retries logged: ${logs.length}`);
  } finally { n.close(); }
});

await arm('7. control: the same replay against a source that always drops ends as NodeUnreachable', async () => {
  const n = await node(() => 'drop');
  try {
    await assert.rejects(replaySettledTransaction(host, client(n.url), settled, () => new Uint8Array()),
      (err) => err instanceof NodeUnreachable || err?.name === 'NodeUnreachable');
  } finally { n.close(); }
});

console.log(failed === 0 ? 'test_node_transport_retries_transient_failures: all arms pass'
  : `test_node_transport_retries_transient_failures: ${failed} arm(s) FAILED`);
process.exit(failed === 0 ? 0 : 1);
