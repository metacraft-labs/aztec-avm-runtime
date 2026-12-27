#!/usr/bin/env node
// verify_note_hash_placement_and_own_index — L6: the shipped hosts' `placeNoteHash` places a leaf at
// its absolute index and refuses, by name, the three placements the module would get wrong; and the
// replay pads the note-hash tree to the transaction's own start before simulating, so its own note
// hashes land at `parent.noteHashTree.nextAvailableLeafIndex + k*MAX_NOTE_HASHES_PER_TX`.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 note-hash deliverable,
// and spec/Planned-Features/Aztec-AVM-Runtime.md §6.8.
// Code: replay/tools/note_hash_host_methods.ts (both hosts spread it), `applySeed` and
// `ownNoteHashStartOf` in replay/src/replay_execution.ts.
//
// MOCKS: the modelled module note-hash tree (`modelledNoteHashTree`) and the fake AVM `feeHost`, both
// justified in `_intra_block_fixtures.mjs`'s header. The host methods under test are the SHIPPED ones,
// fed the exact msgpack bytes they would send to avm.wasm; the loop, the seed and the padding are the
// real `replay/src` code. The real module's behaviour through the hosts is the R* arm below (with
// AVM_WASM_PATH); its cost at a live chain's index is timed by `replay/tools/measure_place_note_hash.mjs`.
//
// THE REAL-MODULE ARM (R*), RUN ONLY WHEN AVM_WASM_PATH NAMES A MODULE. Every arm above runs the
// methods over a modelled tree, so none of them can see whether a host actually CARRIES the methods:
// `placeNoteHash` is optional on `ReplayAvmInstance`, so a host that dropped the spread would still
// typecheck, and every offline arm would still pass. R* instantiates the shipped Node host
// (`createNodeAvmHost`) on the real avm.wasm and drives placement, the three refusals and the
// own-start padding through the instance it returns, reading the resident tree back from the module.
//   * THE ONE INSTRUMENT is a spy on `Reactor.prototype.createMerkleDb` that RECORDS the reactor and
//     the handle each instance opens and changes nothing, so the arm can read a leaf back through
//     `avm_merkle_db_get_leaf_value` and append one through `avm_merkle_db_append_leaves`, exports
//     the instance does not expose. Everything under test runs on the real module.
//   * THE BROWSER HOST is driven the same way when the module carries the poseidon2 exports
//     `createBrowserAvmHost` requires (it refuses any other module as `Poseidon2NotExported`, DD-11).
//     Under Node it needs two things a page gets from its bundle: `globalThis.fetch` answering the
//     module URL with the module's bytes, and `browser/src`'s `@aztec/*` imports resolved to
//     replay's `@aztec-labs/*` install, the single install a replay page carries (browser/ has no
//     install of its own). Both are set up only for that arm. Over a module without the poseidon2
//     exports the browser host is reported NOT RUN, its refusal is asserted by name, and the arm
//     checks that it wires the same `noteHashHostMethods` the Node host's run just exercised.
//   * UNSET, the arm prints NOT RUN and the check passes on its offline arms, saying so. A path that
//     is SET and names no module is a failure, not a NOT RUN.
//
// MUTATIONS THAT MUST TURN THIS RED (each measured by hand when the check was written):
//   * delete the zero-hash guard in `placeNoteHash`                 -> G1
//   * delete the `index < size` guard in `placeNoteHash`             -> G2
//   * delete the 2^32 guard in `placeNoteHash` / `padNoteHashTreeTo`  -> G3 / G4
//   * delete the `padNoteHashTreeTo` call in `applySeed`             -> O1, O2, O3, O4
//   * move that call above the placements                            -> O2 (the placement is refused)
//   * delete the `sizeBefore >= target` early return                 -> O5
//   * delete `...noteHashHostMethods(reactor, merkleDb)` from node_avm_host.ts -> R1..R4 (with a
//     module); every offline arm stays green, which is why R* exists
//   * delete the same spread from browser_avm_host.ts                 -> RB (over a module without
//     the poseidon2 exports, RB's wiring check is a SOURCE-TEXT match: it shows the import and the
//     spread are there, not that a browser instance ran them)
//
// OFFLINE BY DEFAULT. No network; a module only through AVM_WASM_PATH. Every arm has a timeout; the
// summary counts every assertion.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  N, PAD, PARENT_COUNTS, Fr,
  blockEffects, boundaryStates, chainModel, encode, feeHost, h, harness, mod, modelledNoteHashTree, refusal, root, settledAt,
} from './_intra_block_fixtures.mjs';

const ib = await mod('replay/src/intra_block_prestate.ts');
const exec = await mod('replay/src/replay_execution.ts');
const index = await mod('replay/src/index.ts');
const consts = await mod('replay/node_modules/@aztec-labs/constants/dest/constants.gen.js');
const { A, arm, done } = harness('verify_note_hash_placement_and_own_index');

const PARENT = Number(PARENT_COUNTS.noteHashes);
const LIMIT = 2 ** 32;
const fr = (n) => new Fr(BigInt(n));
const mutating = (crossings) => crossings.filter((c) => c !== 'avm_merkle_db_get_tree_roots');

const effects = blockEffects();
const body = ib.intraBlockBodyFrom({ blockNumber: N, txEffects: effects, ...boundaryStates(effects) });
const model = chainModel(effects);
const verified = await ib.verifyIntraBlockBody(model.source, body);
const K = 2;
const OWN_START = PARENT + K * consts.MAX_NOTE_HASHES_PER_TX;
const PLACED = PARENT + 1 * PAD; // tx 1's note hash
const OWN = [h(0xc2a), h(0xc2b)];

// ---- the guards, each by name, and each leaving the tree untouched ---------------------------------

await arm('P. placeNoteHash pads to the index and appends: the leaf is there, nothing below it', async () => {
  const t = modelledNoteHashTree();
  t.hostMethods().placeNoteHash(PLACED, fr(0xc1a));
  A.deepEqual(t.crossings, ['avm_merkle_db_get_tree_roots', 'avm_merkle_db_pad_tree', 'avm_merkle_db_append_leaves']);
  A.equal(t.leaves.get(PLACED), h(0xc1a));
  A.equal(t.size(), PLACED + 1);
  A.equal(t.leaves.size, 1, 'padding wrote no leaf');
  // At the size exactly: no pad crossing at all.
  t.hostMethods().placeNoteHash(PLACED + 1, fr(0xc1b));
  A.deepEqual(mutating(t.crossings), ['avm_merkle_db_pad_tree', 'avm_merkle_db_append_leaves', 'avm_merkle_db_append_leaves']);
  A.equal(t.leaves.get(PLACED + 1), h(0xc1b));
});

await arm('G1. a zero note hash is refused as NoteHashPlacementRefused(zero-note-hash), tree untouched', async () => {
  const t = modelledNoteHashTree();
  const err = await refusal(A, () => t.hostMethods().placeNoteHash(PLACED, fr(0)), 'NoteHashPlacementRefused');
  A.equal(err.kind, 'replay-note-hash-placement-refused');
  A.equal(err.reason, 'zero-note-hash');
  A.equal(err.index, PLACED);
  A.deepEqual(mutating(t.crossings), [], 'no pad or append was sent');
  A.equal(t.size(), 0);
});

await arm('G2. an index below the tree size is refused as index-below-tree-size, tree untouched', async () => {
  const t = modelledNoteHashTree({ initialSize: 100 });
  const err = await refusal(A, () => t.hostMethods().placeNoteHash(50, fr(0xabc)), 'NoteHashPlacementRefused');
  A.equal(err.reason, 'index-below-tree-size');
  A.equal(err.index, 50);
  A.equal(err.treeSize, 100);
  A.match(err.message, /would land at 100/);
  A.deepEqual(mutating(t.crossings), []);
  A.equal(t.size(), 100);
  A.equal(t.leaves.size, 0, 'nothing was appended at the size instead');
});

await arm('G3. an index at or past 2^32 is refused as index-beyond-wasm32-pad-range; 2^32 - 1 is placed', async () => {
  for (const i of [LIMIT, LIMIT + 5, 2 ** 42, 2 ** 60]) {
    const t = modelledNoteHashTree();
    const err = await refusal(A, () => t.hostMethods().placeNoteHash(i, fr(0xabc)), 'NoteHashPlacementRefused');
    A.equal(err.reason, 'index-beyond-wasm32-pad-range');
    A.equal(err.index, i);
    A.deepEqual(mutating(t.crossings), [], `index ${i}: nothing sent`);
    A.equal(t.leaves.size, 0, `index ${i}: no leaf landed at a truncated index`);
  }
  // The boundary's positive control: the last index the wasm32 pad can reach is placed exactly.
  const t = modelledNoteHashTree();
  t.hostMethods().placeNoteHash(LIMIT - 1, fr(0xabc));
  A.equal(t.leaves.get(LIMIT - 1), h(0xabc));
  A.equal(index.NOTE_HASH_PAD_LIMIT, LIMIT);
  A.equal(typeof index.NoteHashPlacementRefused, 'function');
});

await arm('G4. padNoteHashTreeTo(2^32) is refused by the same name; a non-integer index is a TypeError', async () => {
  const t = modelledNoteHashTree();
  const err = await refusal(A, () => t.hostMethods().padNoteHashTreeTo(LIMIT), 'NoteHashPlacementRefused');
  A.equal(err.reason, 'index-beyond-wasm32-pad-range');
  A.deepEqual(mutating(t.crossings), []);
  A.equal(t.size(), 0);
  A.throws(() => t.hostMethods().placeNoteHash(1.5, fr(1)), TypeError);
  A.throws(() => t.hostMethods().placeNoteHash(-1, fr(1)), TypeError);
  A.throws(() => t.hostMethods().padNoteHashTreeTo(-1), TypeError);
});

// ---- the transaction's own note hashes, through the real loop --------------------------------------

await arm('O1. k = 2: its first own note hash lands at parent + k*MAX_NOTE_HASHES_PER_TX', async () => {
  A.equal(OWN_START, ib.noteHashLeafIndex(PARENT, K, 0), 'the formula is the overlay\'s own');
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  A.equal(outcome.seed.ownNoteHashStart, OWN_START);
  A.ok(calls.ownIndexes.length > 0, 'the AVM never appended');
  A.ok(calls.ownIndexes.every((i) => i === OWN_START), `own appends started at ${calls.ownIndexes.join(', ')}`);
  const last = calls.trees.at(-1);
  A.equal(last.leaves.get(OWN_START), OWN[0]);
  A.equal(last.leaves.get(OWN_START + 1), OWN[1]);
  A.equal(outcome.verdict.reproduced, true);
});

await arm('O2. with a predecessor placed first, the own start is still the formula index', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashRead: PLACED,
    noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  const last = calls.trees.at(-1);
  A.equal(last.leaves.get(PLACED), h(0xc1a), 'the predecessor\'s note hash is placed');
  A.equal(outcome.result.hints.getLeafValueHints[0].value, h(0xc1a), 'and read present');
  A.equal(last.leaves.get(OWN_START), OWN[0], 'and the own note hash still lands at the formula index');
  A.equal(calls.ownIndexes.at(-1), OWN_START);
});

await arm('O3. the recording pass pads exactly as the hydration pass did', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const hydrated = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  const before = calls.ownIndexes.length;
  await exec.recordingPass(host, settledAt(K), hydrated, encode);
  A.equal(calls.ownIndexes.length, before + 1);
  A.equal(calls.ownIndexes.at(-1), OWN_START);
});

await arm('O4. k = 0 with its body pads to the parent count; k = 0 without one is not padded (control)', async () => {
  const withBody = feeHost({ subjectNullifiers: effects[0].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const a = await exec.replaySettledTransaction(withBody.host, model.source, settledAt(0), encode, { intraBlock: { verified } });
  A.equal(a.seed.ownNoteHashStart, PARENT);
  A.equal(withBody.calls.ownIndexes.at(-1), PARENT);
  const without = feeHost({ subjectNullifiers: effects[0].nullifiers, noteHashTree: () => modelledNoteHashTree(), ownNoteHashes: OWN });
  const b = await exec.replaySettledTransaction(without.host, model.source, settledAt(0), encode);
  A.equal(b.seed.ownNoteHashStart, undefined, 'no body, no parent count, no start');
  A.equal(without.calls.ownIndexes.at(-1), 0, 'unpadded: the own note hashes land from the resident size (0 here), as before L6');
});

await arm('O5. never backwards: a tree already past the target is left as it is, and says so', async () => {
  const t = modelledNoteHashTree({ initialSize: OWN_START + 10 });
  const r = t.hostMethods().padNoteHashTreeTo(OWN_START);
  A.deepEqual(r, { sizeBefore: OWN_START + 10, padded: 0 });
  A.equal(t.size(), OWN_START + 10);
  A.deepEqual(mutating(t.crossings), [], 'no pad was sent');
  const at = modelledNoteHashTree({ initialSize: OWN_START });
  A.deepEqual(at.hostMethods().padNoteHashTreeTo(OWN_START), { sizeBefore: OWN_START, padded: 0 });
  const fwd = modelledNoteHashTree({ initialSize: 3 });
  A.deepEqual(fwd.hostMethods().padNoteHashTreeTo(OWN_START), { sizeBefore: 3, padded: OWN_START - 3 });
  A.equal(fwd.size(), OWN_START);
});

await arm('C. control: a host with neither method replays as before, unpadded', async () => {
  const { host, calls } = feeHost({ subjectNullifiers: effects[K].nullifiers, canPlace: true });
  const outcome = await exec.replaySettledTransaction(host, model.source, settledAt(K), encode, { intraBlock: { verified } });
  A.equal(outcome.verdict.reproduced, true);
  A.equal(outcome.seed.ownNoteHashStart, OWN_START, 'the start is in the seed whatever the host');
  A.equal(calls.trees.length, 0);
});


// ---- the real module: the hosts' own wiring over avm.wasm (AVM_WASM_PATH) -------------------------

const WASM = process.env.AVM_WASM_PATH;
const LIVE_INDEX = 1_246_336; // a committed testnet fixture's parent note-hash leaf count
const LEAF_VALUE_EXPORT = 'avm_merkle_db_get_leaf_value';
const POSEIDON2_EXPORTS = ['avm_poseidon2_hash', 'avm_poseidon2_permutation'];
let realModule = 'NOT RUN';

if (WASM === undefined || WASM === '') {
  console.log('NOT RUN R. real-module arm: AVM_WASM_PATH is unset, so no host was instantiated on a real avm.wasm');
} else {
  realModule = 'RUN';
  const wasmPath = resolvePath(WASM);
  const { Reactor } = await mod('node-host/src/reactor.ts');
  const { serializeWithMessagePack } = await mod('replay/node_modules/@aztec-labs/stdlib/dest/avm/index.js');
  const hostMethods = await mod('replay/tools/note_hash_host_methods.ts');
  const TREE = hostMethods.NOTE_HASH_TREE_ID;

  // The spy: record each merkle DB an instance opens, on the real reactor, and change nothing.
  const opened = [];
  const createMerkleDb = Reactor.prototype.createMerkleDb;
  Reactor.prototype.createMerkleDb = function spiedCreateMerkleDb() {
    const db = createMerkleDb.call(this);
    opened.push({ reactor: this, db });
    return db;
  };
  /** A fresh instance from `host`, with the reactor and the DB handle it opened. */
  const freshOn = async (host) => {
    const before = opened.length;
    const instance = await host.freshInstance();
    A.equal(opened.length, before + 1, 'the instance opened exactly one merkle DB');
    return { instance, ...opened.at(-1) };
  };
  const hex = (v) => (v instanceof Uint8Array ? `0x${Buffer.from(v).toString('hex')}` : `not bytes: ${String(v)}`);
  const leafAt = ({ reactor, db }, i) => hex(reactor.callWithBlob(LEAF_VALUE_EXPORT, db, serializeWithMessagePack([TREE, i])));
  const sizeOf = ({ instance }) => Number(instance.treeRoots().noteHashTree.nextAvailableLeafIndex);
  const rootOf = ({ instance }) => String(instance.treeRoots().noteHashTree.root);
  const appendRaw = ({ reactor, db }, value) => reactor.callWithBlob(hostMethods.APPEND_LEAVES_EXPORT, db,
    serializeWithMessagePack([TREE, [value]]));
  const ZERO = h(0);
  const HASH = fr(0x5eedc0ffee);

  /** R1..R4 over one host. `label` names the host in every arm. */
  const realArms = async (label, makeHost) => {
    let host;
    await arm(`R0. ${label}: created over ${wasmPath}`, async () => {
      A.ok(existsSync(wasmPath) && statSync(wasmPath).size > 0, `AVM_WASM_PATH names no module: ${wasmPath}`);
      host = await makeHost();
      A.equal(typeof host.freshInstance, 'function');
    });
    if (host === undefined) return;

    await arm(`R1. ${label}: placeNoteHash(${LIVE_INDEX}) lands the leaf there, zero below, size = index + 1`, async () => {
      const t = await freshOn(host);
      A.equal(typeof t.instance.placeNoteHash, 'function', 'the host instance carries no placeNoteHash');
      A.equal(typeof t.instance.padNoteHashTreeTo, 'function', 'the host instance carries no padNoteHashTreeTo');
      A.equal(sizeOf(t), 0, 'a fresh instance starts with an empty note-hash tree');
      t.instance.placeNoteHash(LIVE_INDEX, HASH);
      A.equal(leafAt(t, LIVE_INDEX), h(0x5eedc0ffee));
      A.equal(leafAt(t, LIVE_INDEX - 1), ZERO, 'the leaf below the placement is a pad leaf');
      A.equal(leafAt(t, 0), ZERO);
      A.equal(sizeOf(t), LIVE_INDEX + 1);
    });

    await arm(`R2. ${label}: a zero hash, an index below the size and 2^32 are refused by name, tree untouched`, async () => {
      const t = await freshOn(host);
      t.instance.padNoteHashTreeTo(100);
      const size = sizeOf(t);
      const root = rootOf(t);
      A.equal(size, 100);
      const zero = await refusal(A, () => t.instance.placeNoteHash(LIVE_INDEX, fr(0)), 'NoteHashPlacementRefused');
      A.equal(zero.reason, 'zero-note-hash');
      const below = await refusal(A, () => t.instance.placeNoteHash(50, HASH), 'NoteHashPlacementRefused');
      A.equal(below.reason, 'index-below-tree-size');
      A.equal(below.treeSize, 100);
      for (const i of [LIMIT, LIMIT + 1]) {
        const far = await refusal(A, () => t.instance.placeNoteHash(i, HASH), 'NoteHashPlacementRefused');
        A.equal(far.reason, 'index-beyond-wasm32-pad-range');
      }
      const farPad = await refusal(A, () => t.instance.padNoteHashTreeTo(LIMIT), 'NoteHashPlacementRefused');
      A.equal(farPad.reason, 'index-beyond-wasm32-pad-range');
      A.equal(sizeOf(t), size, 'no refusal moved the size');
      A.equal(rootOf(t), root, 'no refusal changed the tree');
      A.equal(leafAt(t, 50), ZERO, 'nothing landed at the refused index');
      A.equal(leafAt(t, 100), ZERO, 'nothing was appended at the size instead');
    });

    await arm(`R3. ${label}: the replay's own seeding pads to the own start; the next append lands there`, async () => {
      const t = await freshOn(host);
      const start = LIVE_INDEX + K * consts.MAX_NOTE_HASHES_PER_TX;
      const predecessor = LIVE_INDEX + 1 * PAD;
      const seed = { ...index.emptySeed(), noteHashes: new Map([[predecessor, fr(0xc1a)]]), ownNoteHashStart: start };
      await exec.applySeed(t.instance, { contracts: [] }, seed);
      A.equal(sizeOf(t), start, 'the tree was padded to the own start, after the placement');
      A.equal(leafAt(t, predecessor), h(0xc1a), 'the predecessor sits at its index');
      appendRaw(t, fr(0xc2a)); // the append the AVM makes for the transaction's first own note hash
      A.equal(leafAt(t, start), h(0xc2a), 'the own note hash landed at the own start');
      A.equal(leafAt(t, start - 1), ZERO);
      A.equal(sizeOf(t), start + 1);
    });

    await arm(`R4. ${label}: padNoteHashTreeTo never pads backwards`, async () => {
      const t = await freshOn(host);
      A.deepEqual(t.instance.padNoteHashTreeTo(1000), { sizeBefore: 0, padded: 1000 });
      const root = rootOf(t);
      A.deepEqual(t.instance.padNoteHashTreeTo(10), { sizeBefore: 1000, padded: 0 });
      A.deepEqual(t.instance.padNoteHashTreeTo(1000), { sizeBefore: 1000, padded: 0 });
      A.equal(sizeOf(t), 1000);
      A.equal(rootOf(t), root);
      appendRaw(t, fr(0xc2b));
      A.equal(leafAt(t, 1000), h(0xc2b), 'the next append still lands at the size, not at the lower target');
    });
  };

  const { createNodeAvmHost } = await mod('replay/tools/node_avm_host.ts');
  await realArms('Node host', () => createNodeAvmHost(wasmPath));

  // The browser host: `browser/src`'s `@aztec/*` resolved to replay's `@aztec-labs/*` install, and a
  // fetch that answers the module URL. See the header.
  const browserSrc = pathToFileURL(`${root}/browser/src/`).href;
  const replayBase = pathToFileURL(`${root}/replay/package.json`).href;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('@aztec/') && context.parentURL?.startsWith(browserSrc)) {
        return next(`@aztec-labs/${specifier.slice('@aztec/'.length)}`, { ...context, parentURL: replayBase });
      }
      return next(specifier, context);
    },
  });
  const MODULE_URL = 'avm.wasm';
  const createBrowserHost = async () => {
    const { createBrowserAvmHost } = await mod('replay/tools/browser_avm_host.ts');
    const bytes = readFileSync(wasmPath);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (url !== MODULE_URL) throw new Error(`the browser host fetched ${url}, not the module`);
      return new Response(bytes, { headers: { 'content-type': 'application/wasm' } });
    };
    try { return await createBrowserAvmHost({ moduleUrl: MODULE_URL }); } finally { globalThis.fetch = realFetch; }
  };
  const exported = existsSync(wasmPath)
    ? WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(wasmPath))).map((e) => e.name) : [];
  const lacking = POSEIDON2_EXPORTS.filter((n) => !exported.includes(n));
  if (lacking.length === 0) {
    await realArms('browser host', createBrowserHost);
  } else {
    console.log(`NOT RUN R. browser host on the real module: ${wasmPath} lacks ${lacking.join(', ')}, which `
      + 'createBrowserAvmHost requires (DD-11); its wiring is checked below instead');
    await arm('RB. browser host: refuses this module by name, and wires the methods the Node host ran', async () => {
      const err = await refusal(A, createBrowserHost, 'Poseidon2NotExported');
      A.match(err.message, /avm_poseidon2/);
      // The same function, from the same module, spread into each instance's method set.
      const spread = /async freshInstance\(\)[\s\S]*\.\.\.noteHashHostMethods\(reactor, merkleDb\),\s*\};\s*\},\s*\};\s*\}\s*$/;
      for (const file of ['replay/tools/browser_avm_host.ts', 'replay/tools/node_avm_host.ts']) {
        const src = readFileSync(`${root}/${file}`, 'utf8');
        A.match(src, /^import \{ noteHashHostMethods \} from '\.\/note_hash_host_methods\.ts';$/m, `${file} does not import it`);
        A.match(src, spread, `${file} does not spread it into the instance`);
      }
    });
  }
  Reactor.prototype.createMerkleDb = createMerkleDb;
}

console.log(`verify_note_hash_placement_and_own_index: real-module arm ${realModule}`
  + (realModule === 'RUN' ? ` on ${resolvePath(WASM)}` : ' (set AVM_WASM_PATH to a reactor avm.wasm); the result covers the offline arms only'));
done();
