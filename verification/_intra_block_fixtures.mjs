// _intra_block_fixtures.mjs — shared harness and hand-built chain for L6's offline checks.
//
// NOT A CHECK (no `verify_`/`test_` prefix): imported by
//   verify_intra_block_overlay_construction.mjs
//   verify_intra_block_overlay_inconsistency_refuses.mjs
//   verify_note_hash_read_refuses_not_absent.mjs
//   verify_note_hash_placement_and_own_index.mjs
// and, for `harness` and `mod` only (none of the chain or AVM stand-ins below),
//   verify_aztec_debug_info_binding.mjs
//
// WHY THESE CHECKS USE A HAND-BUILT CHAIN AND A FAKE AVM, AND WHAT THAT DOES AND DOES NOT PROVE.
// The workspace rule is that every mock is justified where it is used, so here it is once for all
// three files:
//
//   * THE CHAIN (`chainModel`) stands in for an Aztec node's witness answers at blocks N-1 and N.
//     The checks run on a host that may not reach a node, and the L6 rule is "no RPC calls to Aztec
//     nodes in tests". The model is not invented state: it is DERIVED from the hand-built body the
//     same way a syncing node derives block N (parent state + the body's effects in order, note
//     hashes and nullifiers padded per transaction — upstream `handleL2BlockAndMessages`), so a
//     body and its model agree by construction and every perturbation is a single, named field.
//     Live-captured multi-transaction blocks are a separate L6 deliverable that needs a network;
//     they replace this model for P1/N1/N6 in the spec's effect-reproduction check (not yet
//     written: it needs those fixtures) and in `run_intra_block_live.sh`, which this host does not run.
//   * THE AVM (`feeHost`) stands in for `avm.wasm`, which this host does not build. It is the
//     narrowest thing that exercises the REAL hydration loop, seeding path, overlay and refusals
//     in `replay/src`: it reads one public-data slot (a fee payer's balance) from whatever was
//     seeded, refuses when the slot is missing (as the real module refuses "Not enough balance for
//     fee payer"), writes balance - fee, reports its reads in upstream's two hint families, and can
//     report a NOTEHASHEXISTS read. Everything it is handed and everything it returns go through
//     the production code. What it cannot show — that the real AVM's reads, fee and writes come
//     out the same — is P1 over a live-captured block, on a capable host.
//   * THE MODULE'S NOTE-HASH TREE (`modelledNoteHashTree`) stands in for the resident tree behind
//     `avm_merkle_db_get_tree_roots` / `_pad_tree` / `_append_leaves`, so the SHIPPED host methods
//     (`replay/tools/note_hash_host_methods.ts`) run unchanged against it: it decodes the exact
//     msgpack bytes they send. It models only what those methods rely on and what their guards are
//     about, taken from the fork's `world_state_reference` (`MemoryAppendOnlyTree::pad_leaves` is
//     `size_ += n`; `append_leaves` writes at `size_++`, zero included) and from the wasm32 export's
//     `static_cast<size_t>` of the pad count (modelled as `mod 2^32`). It computes no root: the
//     AVM's existence check is a leaf-value comparison, and the root is not what these checks are
//     about. That the real module does the same at a live chain's index is what
//     `measure_place_note_hash.mjs` times over a real avm.wasm.
//
// The harness gives every arm a timeout (a hanging arm REDDENS rather than hanging the gate), counts
// every assertion, and prints a FAIL summary if the process exits before its own summary (a
// check that dies before its summary must read as red, never as a smaller check).

import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { provableSource, archiveAfter } = await import(pathToFileURL(join(root, 'verification/_provable_state.mjs')).href);
export const mod = (p) => import(pathToFileURL(join(root, p)).href);

// ---------------------------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------------------------

// INTRA_BLOCK_ARM_TIMEOUT_MS shortens the per-arm bound for a mutation run's hang arm; unset, 20 s.
export function harness(name, { timeoutMs = Number(process.env.INTRA_BLOCK_ARM_TIMEOUT_MS ?? 20000) } = {}) {
  let assertions = 0;
  let failures = 0;
  let summarized = false;
  // Count every assertion made through `A`, so the summary's number is a measurement.
  const A = new Proxy(assert, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return (...args) => { assertions += 1; return v.apply(target, args); };
    },
  });
  process.on('exit', () => {
    if (summarized) return;
    console.log(`${name}: ${assertions} assertion(s), ${failures + 1} failure(s)`);
    console.log(`${name}: FAIL — exited before its summary; that is counted as a failure`);
    process.exitCode = 1;
  });
  const arm = async (label, body) => {
    let timer;
    const before = assertions;
    try {
      await Promise.race([
        body(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`HUNG: no result within ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      if (assertions === before) throw new Error('the arm made no assertion');
      console.log(`ok   ${label}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL ${label}\n     ${String(err?.message ?? err).split('\n')[0]}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const done = () => {
    summarized = true;
    console.log(`${name}: ${assertions} assertion(s), ${failures} failure(s)`);
    console.log(failures === 0 ? `${name}: PASS` : `${name}: FAIL`);
    process.exit(failures === 0 ? 0 : 1);
  };
  return { A, arm, done };
}

/** Assert `fn` throws an error of class `name`, and return it. */
export async function refusal(A, fn, name) {
  let thrown;
  let value;
  try { value = await fn(); } catch (err) { thrown = err; }
  A.equal(value, undefined, `expected ${name}, and a value was returned instead`);
  A.equal(thrown?.name, name, `threw ${thrown?.name}: ${String(thrown?.message).slice(0, 300)}`);
  return thrown;
}

// ---------------------------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------------------------

/** A canonical field: lowercase, 0x, 64 hex digits. */
export const h = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
/** An object whose toString is a field, the shape upstream's `Fr` presents to the replay. */
export const fr = (n) => ({ toString: () => h(n) });

// ---------------------------------------------------------------------------------------------
// The hand-built block
// ---------------------------------------------------------------------------------------------

export const N = 100;
export const PAD = 64; // MAX_NOTE_HASHES_PER_TX = MAX_NULLIFIERS_PER_TX at @aztec-labs/constants 6.0.0
export const FEE = 100n;
export const BALANCE = 0xba1n; // the fee payer's balance slot, which every transaction writes
export const X = 0x5e7n;       // a slot only tx 1 writes, new in this block
export const PARENT_BALANCE = 1000n;
export const PARENT_COUNTS = { noteHashes: 6400n, nullifiers: 640_000n, publicData: 500n };

/**
 * Four transactions. tx0 is PRIVATE-ONLY (a fee debit, two note hashes, its first nullifier); tx1
 * pays a fee and writes a new slot; tx2 is the usual subject (k = 2); tx3 is a successor that also
 * emits a contract-deployment-shaped nullifier.
 */
export function blockEffects() {
  return [
    { txHash: h(0xa0), noteHashes: [h(0xc0a), h(0xc0b)], nullifiers: [h(0x10)],
      publicDataWrites: [{ leafSlot: h(BALANCE), value: h(900) }] },
    { txHash: h(0xa1), noteHashes: [h(0xc1a)], nullifiers: [h(0x11)],
      publicDataWrites: [{ leafSlot: h(BALANCE), value: h(800) }, { leafSlot: h(X), value: h(7) }] },
    { txHash: h(0xa2), noteHashes: [], nullifiers: [h(0x12)],
      publicDataWrites: [{ leafSlot: h(BALANCE), value: h(700) }] },
    { txHash: h(0xa3), noteHashes: [], nullifiers: [h(0x13), h(0xde9)],
      publicDataWrites: [{ leafSlot: h(BALANCE), value: h(600) }] },
  ];
}

const stateOf = (c) => ({ partial: {
  noteHashTree: { nextAvailableLeafIndex: c.noteHashes },
  nullifierTree: { nextAvailableLeafIndex: c.nullifiers },
  publicDataTree: { nextAvailableLeafIndex: c.publicData },
} });

/** The headers' states at N-1 and N that a body of these effects produces (new slots counted). */
export function boundaryStates(effects, parentPublicData = new Map([[h(BALANCE), h(PARENT_BALANCE)]])) {
  const n = BigInt(effects.length);
  const fresh = new Set();
  for (const e of effects) for (const w of e.publicDataWrites) if (!parentPublicData.has(w.leafSlot)) fresh.add(w.leafSlot);
  return {
    parentState: stateOf(PARENT_COUNTS),
    blockState: stateOf({
      noteHashes: PARENT_COUNTS.noteHashes + n * BigInt(PAD),
      nullifiers: PARENT_COUNTS.nullifiers + n * BigInt(PAD),
      publicData: PARENT_COUNTS.publicData + BigInt(fresh.size),
    }),
  };
}

/**
 * A node's witness answers at N-1 and N, DERIVED from `effects` the way a syncing node applies a
 * block. `perturb` is applied to the derived state before it answers, so one field can be wrong.
 */
export function chainModel(effects, perturb = (s) => s) {
  const parent = { publicData: new Map([[h(BALANCE), h(PARENT_BALANCE)]]), nullifiers: new Set([h(0x999)]), noteHashes: new Map() };
  const block = { publicData: new Map(parent.publicData), nullifiers: new Set(parent.nullifiers), noteHashes: new Map() };
  effects.forEach((e, j) => {
    for (const w of e.publicDataWrites) block.publicData.set(w.leafSlot, w.value);
    for (const n of e.nullifiers) block.nullifiers.add(n);
    e.noteHashes.forEach((c, i) => block.noteHashes.set(c, BigInt(Number(PARENT_COUNTS.noteHashes) + j * PAD + i)));
  });
  const states = perturb({ parent, block });
  const calls = [];
  const at = (b) => (Number(b) === N ? states.block : Number(b) === N - 1 ? states.parent : undefined);
  // THE ANSWERS CARRY REAL PROOFS: each block's state is an indexed tree of its own
  // (verification/_provable_state.mjs), so the replay's root check proves them against that
  // block's header, served by `getBlockData`. A perturbed state is a consistent lie, proven
  // against its own root: what C2 must catch, the proof cannot.
  const trees = new Map();
  const proofsAt = (b) => {
    const s = at(b);
    if (s === undefined) throw new Error(`chainModel: no state at block ${b}`);
    if (!trees.has(Number(b))) {
      trees.set(Number(b), provableSource({ publicData: s.publicData, nullifiers: [...s.nullifiers] }));
    }
    return trees.get(Number(b));
  };
  const source = {
    async getPublicDataWitness(b, slot) {
      calls.push(['getPublicDataWitness', Number(b), slot.toString()]);
      // An absent slot answers with its LOW leaf, as the indexed tree does: a different slot.
      return (await proofsAt(b)).getPublicDataWitness(b, slot);
    },
    async getNullifierMembershipWitness(b, n) {
      calls.push(['getNullifierMembershipWitness', Number(b), n.toString()]);
      return (await proofsAt(b)).getNullifierMembershipWitness(b, n);
    },
    async getLowNullifierMembershipWitness(b, n) {
      return (await proofsAt(b)).getLowNullifierMembershipWitness(b, n);
    },
    // The header carries the trees' roots, the leaf counts the body produces (as `boundaryStates`
    // gives them), its own block number, and the archive snapshots binding N-1 to N.
    async getBlockData(b) {
      const data = await (await proofsAt(b)).getBlockData(b);
      const counts = boundaryStates(effects)[Number(b) === N ? 'blockState' : 'parentState'].partial;
      const partial = Object.fromEntries(Object.entries(data.header.state.partial).map(([tree, snap]) =>
        [tree, { ...snap, ...(counts[tree] ?? {}) }]));
      return { ...data, header: { ...data.header, state: { ...data.header.state, partial } } };
    },
    async getNoteHashMembershipWitness(b, c) {
      calls.push(['getNoteHashMembershipWitness', Number(b), c.toString()]);
      const index = at(b).noteHashes.get(c.toString().toLowerCase());
      return index === undefined ? undefined : { leafIndex: index };
    },
  };
  return { source, calls, states };
}

// ---------------------------------------------------------------------------------------------
// The subject, and a fake AVM that runs the real loop
// ---------------------------------------------------------------------------------------------

const root0 = { root: { toString: () => '0x01' } };

/** A `SettledTransaction` for transaction `k` of the hand-built block, published effects included. */
export function settledAt(k, effects = blockEffects()) {
  const e = effects[k];
  return {
    txHash: e.txHash, l2BlockNumber: N, txIndexInBlock: k, revertCode: 0,
    txEffect: { data: {
      transactionFee: FEE,
      nullifiers: e.nullifiers.map((n) => ({ toString: () => n })),
      noteHashes: e.noteHashes.map((c) => ({ toString: () => c })),
      publicDataWrites: e.publicDataWrites.map((w) => ({
        leafSlot: { toString: () => w.leafSlot }, value: { toString: () => w.value } })),
    } },
    contracts: [],
    publicHalf: { present: true, enqueuedCalls: 1, hasTeardown: false, reason: 'a synthetic public call.' },
    blockData: { header: {
      globalVariables: { blockNumber: N },
      lastArchive: archiveAfter(N - 1),
      state: {
        partial: { noteHashTree: root0, nullifierTree: root0, publicDataTree: root0 },
        l1ToL2MessageTree: root0,
      },
    } },
  };
}

/**
 * The fake AVM described in the header. `subject` is the transaction it plays: it emits that
 * transaction's own nullifiers. `noteHashRead`, when given, is a NOTEHASHEXISTS read at that index;
 * `canPlace` gives the instance a `placeNoteHash`.
 */
export function feeHost({ subjectNullifiers, noteHashRead, canPlace = false, noteHashTree, ownNoteHashes = [] } = {}) {
  const calls = { fresh: 0, simulate: 0, placed: [], seededBalance: [], trees: [], ownIndexes: [] };
  const host = {
    async freshInstance() {
      calls.fresh += 1;
      const publicData = new Map();
      // With `noteHashTree` (a factory of `modelledNoteHashTree`), the instance carries the SHIPPED
      // host methods over a fresh modelled tree, reads come from that tree, and `ownNoteHashes` are
      // appended to it at simulation the way the AVM appends the transaction's own note hashes.
      const tree = noteHashTree?.();
      if (tree !== undefined) calls.trees.push(tree);
      const noteHashes = tree?.leaves ?? new Map();
      const instance = {
        registerContractClass() {}, registerContractInstance() {}, insertNullifier() {},
        insertPublicDataLeaf(slot, value) { publicData.set(slot.toString().toLowerCase(), BigInt(value.toString())); },
        treeRoots: () => ({}),
        executedSteps: () => null,
        simulate() {
          calls.simulate += 1;
          const balance = publicData.get(h(BALANCE));
          if (balance === undefined) throw new Error('Not enough balance for fee payer to pay for transaction');
          calls.seededBalance.push(balance);
          if (tree !== undefined && ownNoteHashes.length > 0) {
            calls.ownIndexes.push(tree.size());
            tree.appendRaw(ownNoteHashes);
          }
          const leafHints = noteHashRead === undefined ? []
            : [{ hintKey: {}, treeId: 1, index: noteHashRead, value: noteHashes.get(noteHashRead) ?? h(0) }];
          return {
            revertCode: 0,
            result: {
              hints: { getPreviousValueIndexHints: [{ treeId: 2, value: h(BALANCE), alreadyPresent: true }],
                getLeafValueHints: leafHints },
              publicTxEffect: { transactionFee: FEE,
                publicDataWrites: [{ leafSlot: h(BALANCE), value: h(balance - FEE) }],
                nullifiers: subjectNullifiers ?? [] },
              stats: { total_instructions_executed: 42 },
            },
          };
        },
      };
      if (tree !== undefined) {
        Object.assign(instance, tree.hostMethods());
      } else if (canPlace) {
        instance.placeNoteHash = (index, noteHash) => {
          noteHashes.set(index, noteHash.toString().toLowerCase());
          calls.placed.push([index, noteHash.toString().toLowerCase()]);
        };
      }
      return instance;
    },
  };
  return { host, calls };
}

export const encode = () => new Uint8Array();

// ---------------------------------------------------------------------------------------------
// The module's note-hash tree, modelled (see the header for what it models and why)
// ---------------------------------------------------------------------------------------------

const { deserializeFromMessagePack } = await mod('replay/node_modules/@aztec-labs/stdlib/dest/avm/message_pack.js');
const hostMethodsModule = await mod('replay/tools/note_hash_host_methods.ts');
/** Upstream's `Fr`, the same module instance `replay/src` imports. */
export const { Fr } = await mod('replay/node_modules/@aztec-labs/foundation/dest/curves/bn254/index.js');

const leafHex = (v) => (v instanceof Uint8Array ? `0x${Buffer.from(v).toString('hex')}` : h(BigInt(v.toString())));

/**
 * A resident note-hash tree behind a reactor-shaped object. `crossings` logs every export called,
 * in order, so a check can tell which crossings a refusal happened before. `truncatePad` (default
 * true) applies the wasm32 `size_t` cast to the pad count, which is what the 2^32 guard exists for.
 */
export function modelledNoteHashTree({ initialSize = 0, truncatePad = true } = {}) {
  let size = initialSize;
  const leaves = new Map();
  const crossings = [];
  const HANDLE = 7;
  const reactor = {
    callWithHandle(name, handle) {
      crossings.push(name);
      if (name !== hostMethodsModule.TREE_ROOTS_EXPORT || handle !== HANDLE) throw new Error(`modelled tree: unexpected ${name}(${handle})`);
      return { noteHashTree: { root: new Uint8Array(32), nextAvailableLeafIndex: size } };
    },
    callWithBlob(name, handle, blob) {
      crossings.push(name);
      if (handle !== HANDLE) throw new Error(`modelled tree: handle ${handle}`);
      const [treeId, arg] = deserializeFromMessagePack(blob);
      if (treeId !== hostMethodsModule.NOTE_HASH_TREE_ID) throw new Error(`modelled tree: tree ${treeId}`);
      if (name === hostMethodsModule.PAD_TREE_EXPORT) {
        size += truncatePad ? Number(BigInt(arg) % 2n ** 32n) : Number(arg);
      } else if (name === hostMethodsModule.APPEND_LEAVES_EXPORT) {
        for (const leaf of arg) leaves.set(size++, leafHex(leaf));
      } else {
        throw new Error(`modelled tree: unexpected export ${name}`);
      }
      return null;
    },
  };
  return {
    reactor, leaves, crossings,
    size: () => size,
    /** The AVM's own appends, which do not cross the host. */
    appendRaw(hexes) { for (const x of hexes) leaves.set(size++, x); },
    hostMethods: () => hostMethodsModule.noteHashHostMethods(reactor, HANDLE),
  };
}
