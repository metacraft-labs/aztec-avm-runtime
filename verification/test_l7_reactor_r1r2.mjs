#!/usr/bin/env node
// L7's R1 and R2 on avm.wasm, through the node host a replay uses.
//
// The inputs are the ones verification/build_l7_reactor_r1r2.sh generated NATIVELY from the
// published tree (verification/l7-r/reactor_r1r2_inputs.txt): a hand-assembled program that runs
// L1TOL2MSGEXISTS(h, i), deployed and hinted by upstream's PublicTxSimulationTester, as the
// reactor's own msgpack blobs. That build ran the same three cases on the native reactor; this runs
// them on the wasm module and requires the same answers:
//   R1       seed (i, h), ask (h, i)   -> no revert; exactly one record (i, h, true)
//   R2       seed (i, h), ask (h', i)  -> no revert; exactly one record (i, h', false)
//   control  no seed,     ask (h, i)   -> no revert; exactly one record (i, h, false)
// The control is what makes R1's `true` the seed's doing rather than the program's.
//
// No mocks: the module, node-host's reactor, the replay's own host methods and record decoder.
//
// Usage: test_l7_reactor_r1r2.mjs [inputs.txt]   ($AVM_WASM_PATH: a module with the overlay)
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const name = 'test_l7_reactor_r1r2';
const modulePath = process.env.AVM_WASM_PATH;
const inputsPath = process.argv[2] ?? join(root, 'verification/l7-r/reactor_r1r2_inputs.txt');
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}
if (!existsSync(inputsPath)) {
  console.error(`${name}: cannot run: no inputs at ${inputsPath} (verification/build_l7_reactor_r1r2.sh writes them).`);
  process.exit(2);
}
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const { compileAvm, instantiateAvm } = await mod('node-host/src/loader.ts');
const { l1ToL2HostMethods, L1_TO_L2_SEED_EXPORT } = await mod('replay/tools/l1_to_l2_host_methods.ts');
const { decodeL1ToL2MessageReads } = await mod('replay/src/l1_to_l2_message_seed.ts');

// `key value` lines; blobs are hex.
const kv = new Map(readFileSync(inputsPath, 'utf8').split('\n').filter(Boolean).map((l) => {
  const i = l.indexOf(' ');
  return [l.slice(0, i), l.slice(i + 1)];
}));
const blob = (k) => {
  const v = kv.get(k);
  if (v === undefined) throw new Error(`the inputs have no ${k}`);
  return Uint8Array.from(Buffer.from(v, 'hex'));
};
const LEAF = BigInt(kv.get('leaf'));

const compiled = await compileAvm(modulePath);
let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
};

for (const c of ['R1', 'R2', 'control']) {
  const reactor = await instantiateAvm(compiled);
  if (typeof reactor.exports[L1_TO_L2_SEED_EXPORT] !== 'function') {
    console.error(`${name}: cannot run: the module has no L1-to-L2 overlay`);
    process.exit(2);
  }
  const cdb = reactor.createContractDb();
  const mdb = reactor.createMerkleDb();
  reactor.callWithBlob('avm_contract_db_register_class', cdb, blob(`${c}.class`));
  reactor.callWithBlob('avm_contract_db_register_instance', cdb, blob(`${c}.instance`));
  reactor.callWithBlob('avm_merkle_db_insert_indexed_leaves_nullifier_tree', mdb, blob(`${c}.nullifier`));
  reactor.callWithBlob('avm_merkle_db_insert_indexed_leaves_public_data_tree', mdb, blob(`${c}.publicdata`));
  if (kv.get(`${c}.seeded`) === '1') reactor.callWithBlob(L1_TO_L2_SEED_EXPORT, mdb, blob(`${c}.seed`));
  const outcome = reactor.simulate(blob(`${c}.fast`), cdb, mdb);
  const reads = decodeL1ToL2MessageReads(l1ToL2HostMethods(reactor, mdb).l1ToL2MessageReads() ?? []);
  const asked = BigInt(kv.get(`${c}.asked`));
  const wantExists = kv.get(`${c}.exists`) === '1';
  const r = reads[0];
  check(outcome.revertCode === 0 && reads.length === 1 && r.leafIndex === LEAF && BigInt(r.msgHash) === asked
      && r.exists === wantExists,
    `${c}: one record (${LEAF}, 0x${asked.toString(16)}, ${wantExists}) and no revert`,
    `revert ${outcome.revertCode}, records ${JSON.stringify(reads, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
}

console.log(`${name}: ${passed + failed} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 ? 0 : 1);
