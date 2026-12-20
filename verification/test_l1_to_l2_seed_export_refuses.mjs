#!/usr/bin/env node
// L7 R3, at the module's export: `avm_merkle_db_seed_l1_to_l2_message` refuses, with status 1, a
// seed that would be a lie about the L1-to-L2 tree, and a refusal leaves the instance usable.
//
// The overlay's C++ test SeedRefusesZeroBelowSizeAndPastCapacity holds the same rule inside vm2;
// this holds it at the boundary a host actually calls, on the module's own bytes, through the same
// host methods the replay uses (replay/tools/l1_to_l2_host_methods.ts over node-host's reactor).
//
// ARMS (each on a fresh instance):
//   control  seeding (5, h) answers status 0; seeding the LAST index the tree holds, 2^36 - 1, also
//            answers 0 (the tree's height is 36: L1_TO_L2_MSG_TREE_HEIGHT at the v6 base);
//   R3a      an index BELOW the tree's size: after (5, h), seeding (3, h') answers status 1;
//   R3b      a ZERO hash answers status 1 (an empty leaf is zero, so it would claim nothing);
//   R3c      an index PAST capacity, 2^36, answers status 1, and for that reason: the module's
//            message names the depth (an index sent as a float would be refused by the unpack
//            instead, with std::bad_cast, which is not this check);
//   encoding an index at 2^32, past 32 bits, seeds: the host sends the index as a msgpack integer;
//   after    each refusal is a status, not a trap: the same instance then seeds a valid leaf.
// "Into another tree" has no spelling at this export (it takes no tree id); the pad path into the
// L1-to-L2 tree is refused by the overlay's PadTreeStillRefusesL1ToL2 test.
//
// MUTATION (--mutate): the host methods from a copy that sends the index as a JS number, as they
// did before; the 2^32 and 2^36 - 1 controls and R3c's reason must then go red.
//
// No mocks: the real module, the real reactor, the real host methods.
//
// Usage: test_l1_to_l2_seed_export_refuses.mjs [--mutate]   ($AVM_WASM_PATH: a module with the overlay)
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { counter, makeMutant } from './lib_replay_fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_l1_to_l2_seed_export_refuses' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}
const mod = (p) => import(pathToFileURL(join(root, p)).href);
const { compileAvm, instantiateAvm } = await mod('node-host/src/loader.ts');
const mutant = mutate ? makeMutant(root, [{
  file: 'tools/l1_to_l2_host_methods.ts',
  from: 'serializeWithMessagePack([leafIndex, msgHash])',
  to: 'serializeWithMessagePack([Number(leafIndex), msgHash])',
}], 'seed-mutant') : null;
const { l1ToL2HostMethods, L1_TO_L2_SEED_EXPORT } = await mod(mutant ? 'replay/.seed-mutant-tools/l1_to_l2_host_methods.ts' : 'replay/tools/l1_to_l2_host_methods.ts');
// The replay install's own Fr, so the serialiser the host methods use recognises it.
const { Fr } = await mod('replay/node_modules/@aztec-labs/foundation/dest/curves/bn254/index.js');

const HEIGHT = 36n;
const LAST = (1n << HEIGHT) - 1n;
const H = new Fr(0x1234n);
const H2 = new Fr(0x5678n);

const compiled = await compileAvm(modulePath);
const fresh = async () => {
  const reactor = await instantiateAvm(compiled);
  if (typeof reactor.exports[L1_TO_L2_SEED_EXPORT] !== 'function') {
    console.error(`${name}: cannot run: the module has no ${L1_TO_L2_SEED_EXPORT} export (no L1-to-L2 overlay).`);
    process.exit(2);
  }
  const db = reactor.createMerkleDb();
  return { reactor, host: l1ToL2HostMethods(reactor, db) };
};
/** The status a seed answers: 0, or the AvmHostError's status. Any other throw is rethrown. */
let lastMessage = '';
const statusOf = (host, i, h) => {
  try { host.seedL1ToL2Message(i, h); return 0; } catch (e) {
    if (e?.kind === 'host-error') { lastMessage = String(e.message); return e.status; }
    throw e;
  }
};

const t = counter();
try {
if (mutate) {
  // Against the number-encoding copy, the arms that need a 64-bit index must fail.
  const a = await fresh();
  t.check(statusOf(a.host, 1n << 32n, H) !== 0, 'mutation (index as a JS number) turns the 2^32 control red');
  const b = await fresh();
  t.check(statusOf(b.host, LAST, H) !== 0, 'mutation (index as a JS number) turns the 2^36 - 1 control red');
  const c = await fresh();
  statusOf(c.host, LAST + 1n, H);
  t.check(!lastMessage.includes('does not fit a tree of depth 36'), 'mutation (index as a JS number) turns R3c\'s reason red', lastMessage);
} else {
{
  const { host } = await fresh();
  t.check(statusOf(host, 5n, H) === 0, 'control: seeding (5, h) answers status 0');
}
{
  const { host } = await fresh();
  t.check(statusOf(host, 1n << 32n, H) === 0, 'encoding: an index of 2^32 seeds (the index travels as a msgpack integer)', lastMessage);
}
{
  const { host } = await fresh();
  t.check(statusOf(host, LAST, H) === 0, 'control: seeding the last index the tree holds, 2^36 - 1, answers status 0', lastMessage);
}
{
  const { reactor, host } = await fresh();
  statusOf(host, 5n, H);
  t.check(statusOf(host, 3n, H2) === 1, 'R3a: an index below the tree\'s size answers status 1');
  t.check(!reactor.poisoned && statusOf(host, 6n, H2) === 0, 'R3a: …and the instance still seeds a valid leaf after it');
}
{
  const { reactor, host } = await fresh();
  t.check(statusOf(host, 10n, Fr.ZERO) === 1, 'R3b: a zero hash answers status 1');
  t.check(!reactor.poisoned && statusOf(host, 10n, H) === 0, 'R3b: …and the instance still seeds a valid leaf after it');
}
{
  const { reactor, host } = await fresh();
  t.check(statusOf(host, LAST + 1n, H) === 1 && lastMessage.includes('does not fit a tree of depth 36'),
    'R3c: an index past capacity, 2^36, answers status 1, refused by the capacity check', lastMessage);
  t.check(!reactor.poisoned && statusOf(host, 7n, H) === 0, 'R3c: …and the instance still seeds a valid leaf after it');
}
}
} finally {
  mutant?.cleanup();
}

console.log(`${name}: ${t.passed + t.failed} assertion(s), ${t.failed} failure(s)`);
process.exit(t.failed === 0 ? 0 : 1);
