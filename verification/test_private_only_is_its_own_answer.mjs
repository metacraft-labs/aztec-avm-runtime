#!/usr/bin/env node
// A PRIVATE-ONLY TRANSACTION IS THE CHAIN'S ANSWER, NOT A CRASH AND NOT A REFUSAL; A BODY THAT LOST ITS
// PUBLIC HALF IS NEITHER.
//
// The 455-row run of 2026-12-27 met 9 transactions (8 testnet, 1 mainnet) that died unnamed inside
// upstream's `AvmTxHint.fromTx` ("reading 'nonRevertibleAccumulatedData'"): each body's hash
// recomputes and its kernel output is `forRollup`, no `forPublic`, and each block's TxEffect agrees
// (no public logs, one public-data write: the fee). Two cases must be told apart, each by its own name:
//
//   P1. a private-only transaction (testnet 0x0af59f9f…, block 109134, captured on node 6.2.0) is
//       answered `private-only` by the CLI: exit 3, outcome private-only, no verdict, no stack;
//   P2. the library's own stop: replaySettledTransaction on it throws NothingPublicToReplay
//       (kind replay-private-only) before touching the host;
//   P3. a body whose public half was LOST (a public transaction's own body with `forPublic` taken
//       away) is refused by the body check (BodyStoreRefused hash-recomputation-failed), because the
//       transaction hash commits to the kernel output: it is never mistaken for private-only, and it
//       is to be fetched again. CONTROL: the same body unchanged is accepted;
//   P4. the same lost-half body answered by a NODE (here a recording whose getTxByHash answer is that
//       body) is refused by the CLI as SettledTransactionBodyMismatch, not answered private-only:
//       `Tx.schema` recomputes the hash from the data, and node_client compares it with the request.
//   P5. the exported fetchSettledTransaction (also with a body that still carries the requested hash
//       in its field, as Tx.fromBuffer leaves it: the hash is recomputed from the data), given a client of ANY making that answers the lost-half
//       body, refuses it the same way (a caller's own fetch does not skip the check). CONTROL: the
//       unchanged body is fetched;
//   P6. node_client's own fetchSettledTx (what the retention probes call directly), over a transport
//       answering getTxByHash with the lost-half body, refuses it by name. CONTROL: the unchanged body.
// `--mutate`: with the CLI's private-only branch removed, P1 must fail; with the library's guard
// removed, P2 must fail; with the body store's hash comparison removed, P3 must fail; with
// BOTH comparisons (node_client's and fetchSettledTransaction's) removed, P4 must answer private-only;
// with fetchSettledTransaction's alone removed, P5 must fail; with node_client's alone, P6 must.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeMutant } from './lib_replay_fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_private_only_is_its_own_answer' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath) { console.error(`${name}: cannot run: AVM_WASM_PATH is unset`); process.exit(2); }
const PRIVATE_ONLY = 'replay/fixtures/testnet_private_only_v6_tx.json';
const PUBLIC = 'replay/fixtures/testnet_l1_to_l2_claim_tx.json';

let failed = 0;
const line = (ok, label, detail) => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`); };

function p1(tool) {
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', join(root, PRIVATE_ONLY), '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 600_000 });
  let report = null; try { report = JSON.parse(r.stdout); } catch { /* below */ }
  const stack = /TypeError|nonRevertibleAccumulatedData|^\s+at /m.test(r.stderr);
  return { ok: r.status === 3 && report?.outcome === 'private-only' && report.verdict === null
      && report.publicHalf?.present === false && !stack,
    detail: `exit ${r.status}, outcome ${report?.outcome}${stack ? ', DIED WITH A STACK' : ''}` };
}

const R = join(root, 'replay');
const { Tx } = await import(pathToFileURL(join(R, 'node_modules/@aztec-labs/stdlib/dest/tx/index.js')).href);
const { PartialPrivateTailPublicInputsForRollup } = await import(pathToFileURL(join(R, 'node_modules/@aztec-labs/stdlib/dest/kernel/index.js')).href);
const { jsonStringify } = await import(pathToFileURL(join(R, 'node_modules/@aztec-labs/foundation/dest/json-rpc/index.js')).href);
// Parsing a body decodes its proof through bb.js, which must be initialised first.
await (await import(pathToFileURL(join(R, 'tools/body_store.mjs')).href)).initializeReplayCrypto();
const bodyOf = async (fixture) => {
  const f = JSON.parse(readFileSync(join(root, fixture), 'utf8'));
  return { f, hash: f.provenance.txHash, tx: await Tx.schema.parseAsync(f.calls.find((c) => c.method.endsWith('getTxByHash')).result) };
};
const lostHalfOf = (tx) => {
  const lost = Tx.fromBuffer(tx.toBuffer());
  lost.data.forPublic = undefined;
  lost.data.forRollup = PartialPrivateTailPublicInputsForRollup.empty();
  return lost;
};
async function p3(bs) {
  const pub = await bodyOf(PUBLIC);
  let verdict;
  try { await bs.txResultFromBody(pub.hash, lostHalfOf(pub.tx).toBuffer()); verdict = 'accepted'; } catch (e) { verdict = e; }
  return { ok: verdict instanceof bs.BodyStoreRefused && verdict.outcome === 'hash-recomputation-failed',
    detail: verdict === 'accepted' ? 'ACCEPTED' : `${verdict.name}: ${String(verdict.message).slice(0, 90)}` };
}
// P4: the public recording with its getTxByHash answer replaced by the lost-half body, through the CLI.
async function p4(tool, { unchanged = false } = {}) {
  const pub = await bodyOf(PUBLIC);
  const f = structuredClone(pub.f);
  if (!unchanged) f.calls.find((c) => c.method.endsWith('getTxByHash')).result = JSON.parse(jsonStringify(lostHalfOf(pub.tx)));
  const dir = mkdtempSync(join(tmpdir(), 'lost-half-'));
  const path = join(dir, 'lost_half.json');
  writeFileSync(path, JSON.stringify(f));
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', path, '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 600_000 });
  rmSync(dir, { recursive: true, force: true });
  const named = /SettledTransactionBodyMismatch/.test(r.stderr) && /replay-transaction-body-mismatch/.test(r.stderr);
  let report = null; try { report = JSON.parse(r.stdout); } catch { /* below */ }
  return { ok: r.status === 1 && named, status: r.status, report,
    privateOnly: r.status === 3 && report?.outcome === 'private-only',
    detail: `exit ${r.status}${named ? ', SettledTransactionBodyMismatch' : ''}${report?.outcome === 'private-only' ? ', ANSWERED PRIVATE-ONLY' : ''}` };
}
// P5: the library function over a hand-made client; a marker after the body shows it was taken.
async function p5(srcIndex, { unchanged = false, unparsed = false } = {}) {
  const { fetchSettledTransaction, SettledTransactionBodyMismatch } = await import(pathToFileURL(srcIndex).href);
  const pub = await bodyOf(PUBLIC);
  // `unparsed`: the lost-half body as Tx.fromBuffer left it, still CARRYING the requested hash in its
  // txHash field; only a recomputation from the data can tell.
  const body = unchanged ? pub.tx : unparsed ? lostHalfOf(pub.tx) : await Tx.schema.parseAsync(JSON.parse(jsonStringify(lostHalfOf(pub.tx))));
  const client = { url: 'fake://own-fetch', async fetchSettledTx() { return body; },
    async fetchSettledTxEffect() { throw Object.assign(new Error('marker'), { kind: 'fake-body-taken' }); } };
  try { await fetchSettledTransaction(client, pub.tx.txHash); return { kind: 'no throw' }; } catch (e) {
    return { kind: e.kind, mismatch: e instanceof SettledTransactionBodyMismatch };
  }
}
// P6: node_client's fetchSettledTx over upstream's transport, answering from the public recording.
async function p6(srcIndex, { unchanged = false } = {}) {
  const { createReplayNodeClient, SettledTransactionBodyMismatch } = await import(pathToFileURL(srcIndex).href);
  const pub = await bodyOf(PUBLIC);
  const answer = unchanged ? pub.f.calls.find((c) => c.method.endsWith('getTxByHash')).result
    : JSON.parse(jsonStringify(lostHalfOf(pub.tx)));
  const fetchImpl = async (_host, body) => {
    const one = (q) => ({ jsonrpc: '2.0', id: q.id, result: answer });
    return { response: Array.isArray(body) ? body.map(one) : one(body), headers: new Headers() };
  };
  const client = createReplayNodeClient({ url: 'http://fake.invalid', fetchImpl });
  try { const tx = await client.fetchSettledTx(pub.tx.txHash); return { kind: 'taken', same: tx.txHash.equals(pub.tx.txHash) }; } catch (e) {
    return { kind: e.kind ?? e.name, mismatch: e instanceof SettledTransactionBodyMismatch };
  }
}

if (mutate) {
  const m = makeMutant(root, [{ file: 'tools/replay_settled_transaction.mjs',
    from: 'if (!settled.publicHalf.present) {\n  const report = {', to: 'if (false) {\n  const report = {' }], 'mutant-private-only');
  try {
    const r = p1(m.tool);
    line(!r.ok, 'no-private-only-branch: P1 fails', r.detail);
  } finally { m.cleanup(); }
  const g = makeMutant(root, [{ file: 'src/replay_execution.ts',
    from: 'if (!settled.publicHalf.present) throw new NothingPublicToReplay', to: 'if (false) throw new NothingPublicToReplay' }], 'mutant-private-only-guard');
  try {
    const { NothingPublicToReplay, replaySettledTransaction } = await import(pathToFileURL(join(root, 'replay/.mutant-private-only-guard-src/index.ts')).href);
    let thrown;
    try { await replaySettledTransaction(null, null, { txHash: '0x00', publicHalf: { present: false, reason: '' } }, () => new Uint8Array()); } catch (e) { thrown = e; }
    line(!(thrown instanceof NothingPublicToReplay), 'no-library-guard: P2 fails', thrown ? thrown.name : 'no throw');
  } finally { g.cleanup(); }
  const h = makeMutant(root, [{ file: 'tools/body_store.mjs', from: '  if (recomputed !== want) {', to: '  if (false) {' }], 'mutant-private-only-store');
  try {
    const r = await p3(await import(pathToFileURL(join(root, 'replay/.mutant-private-only-store-tools/body_store.mjs')).href));
    line(!r.ok, 'no-store-hash-check: P3 fails', r.detail);
  } finally { h.cleanup(); }
  const n = makeMutant(root, [
    { file: 'src/node_client.ts', from: '      if (!tx.txHash.equals(txHash)) {', to: '      if (false) {' },
    { file: 'src/settled_transaction.ts', from: '  if (!recomputed.equals(txHash)) {\n    throw new SettledTransactionBodyMismatch', to: '  if (false) {\n    throw new SettledTransactionBodyMismatch' },
  ], 'mutant-private-only-node');
  try {
    const r = await p4(n.tool);
    // Killed only by the very wrong answer the check exists to prevent, not by any crash.
    line(r.privateOnly, 'no-hash-check-at-all: P4 fails by answering the lost-half body private-only', r.detail);
  } finally { n.cleanup(); }
  const q = makeMutant(root, [{ file: 'src/settled_transaction.ts', from: '  if (!recomputed.equals(txHash)) {\n    throw new SettledTransactionBodyMismatch', to: '  if (false) {\n    throw new SettledTransactionBodyMismatch' }], 'mutant-private-only-fetch');
  try {
    const r = await p5(join(root, 'replay/.mutant-private-only-fetch-src/index.ts'));
    line(r.kind === 'fake-body-taken', 'no-fetch-hash-check: P5 fails, the lost-half body is taken', r.kind);
  } finally { q.cleanup(); }
  const q2 = makeMutant(root, [{ file: 'src/settled_transaction.ts', from: '  const recomputed = await Tx.computeTxHash(tx);', to: '  const recomputed = tx.txHash;' }], 'mutant-private-only-field');
  try {
    const r = await p5(join(root, 'replay/.mutant-private-only-field-src/index.ts'), { unparsed: true });
    line(r.kind === 'fake-body-taken', 'hash-read-from-the-field: the unparsed lost-half body is taken', r.kind);
  } finally { q2.cleanup(); }
  const o = makeMutant(root, [{ file: 'src/node_client.ts', from: '      if (!tx.txHash.equals(txHash)) {', to: '      if (false) {' }], 'mutant-private-only-client');
  try {
    const r = await p6(join(root, 'replay/.mutant-private-only-client-src/index.ts'));
    line(r.kind === 'taken', 'no-client-hash-check: P6 fails, the lost-half body is taken', r.kind);
  } finally { o.cleanup(); }
} else {
  const r = p1(join(root, 'replay/tools/replay_settled_transaction.mjs'));
  line(r.ok, 'P1: a private-only transaction is answered private-only (exit 3), not a crash', r.detail);

  const { NothingPublicToReplay, replaySettledTransaction } = await import(pathToFileURL(join(R, 'src/index.ts')).href);
  const bs = await import(pathToFileURL(join(R, 'tools/body_store.mjs')).href);
  await bs.initializeReplayCrypto();
  // P2
  const po = await bodyOf(PRIVATE_ONLY);
  let thrown;
  try {
    await replaySettledTransaction(null, null, { txHash: po.hash, publicHalf: { present: false, reason: 'no public calls.' } }, () => new Uint8Array());
  } catch (e) { thrown = e; }
  line(thrown instanceof NothingPublicToReplay && thrown.kind === 'replay-private-only',
    'P2: the library stops a private-only transaction by name, before the host', thrown ? `${thrown.name}` : 'no throw');

  // P3
  const pub = await bodyOf(PUBLIC);
  line(pub.tx.data.forPublic !== undefined, 'P3 (premise): the public recording\'s body has a public half', String(pub.tx.data.forPublic !== undefined));
  let control;
  try { await bs.txResultFromBody(pub.hash, pub.tx.toBuffer()); control = 'accepted'; } catch (e) { control = `${e.name} ${e.outcome ?? ''}`; }
  line(control === 'accepted', 'P3 (control): that body unchanged passes the body check', control);
  const r3 = await p3(bs);
  line(r3.ok, 'P3: the same body with its public half lost is refused by the body check, not taken as private-only', r3.detail);
  const r4 = await p4(join(root, 'replay/tools/replay_settled_transaction.mjs'));
  line(r4.ok, 'P4: that body answered by a node is refused as SettledTransactionBodyMismatch, not private-only', r4.detail);
  const c4 = await p4(join(root, 'replay/tools/replay_settled_transaction.mjs'), { unchanged: true });
  line(c4.status === 0 && c4.report?.verdict?.reproduced === true && c4.report.verdict.mismatched === 0,
    'P4 (control): the unchanged body answered by a node passes the check and replays', `exit ${c4.status}, matched ${c4.report?.verdict?.matched}`);
  const r5 = await p5(join(R, 'src/index.ts'));
  line(r5.mismatch && r5.kind === 'replay-transaction-body-mismatch', 'P5: fetchSettledTransaction with a caller\'s own fetch refuses the lost-half body by name', r5.kind);
  const u5 = await p5(join(R, 'src/index.ts'), { unparsed: true });
  line(u5.mismatch && u5.kind === 'replay-transaction-body-mismatch', 'P5: …also when the body still carries the requested hash in its field (Tx.fromBuffer, not re-parsed)', u5.kind);
  const c5 = await p5(join(R, 'src/index.ts'), { unchanged: true });
  line(c5.kind === 'fake-body-taken', 'P5 (control): the unchanged body is taken', c5.kind);
  const r6 = await p6(join(R, 'src/index.ts'));
  line(r6.mismatch && r6.kind === 'replay-transaction-body-mismatch', 'P6: node_client\'s fetchSettledTx refuses the lost-half body by name', r6.kind);
  const c6 = await p6(join(R, 'src/index.ts'), { unchanged: true });
  line(c6.kind === 'taken' && c6.same, 'P6 (control): the unchanged body is taken', c6.kind);
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
