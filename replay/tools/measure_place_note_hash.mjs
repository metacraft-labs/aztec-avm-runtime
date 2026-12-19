#!/usr/bin/env node
// measure_place_note_hash.mjs — L6: what the hosts' `placeNoteHash` costs over a REAL avm.wasm, at
// the indexes a live chain needs. A LIGHT measurement, run by hand: no build, no network, no gate.
//
// Spec: codetracer-pm milestones/Aztec-Live-Chain-Replay.milestones.org, L6 note-hash deliverable,
// "Correction (Manager decision 2026-12-19)", "Verified by: a light timing of the pre-built module
// at index 0, 64, ~1.1*10^6, ~1.25*10^6 (expected flat) with the 2^32 case refused".
//
// WHAT IT DOES. Loads the given module through the Node host's own loader, and for each index takes a
// FRESH instance (an empty resident note-hash tree) and times ONE `placeNoteHash(index, h)` from
// `note_hash_host_methods.ts` — the exact code both hosts run: read the size, pad, append. After each
// placement it asks the module back: the leaf at the index is `h`, the leaf below it is zero, and
// the tree's size is index + 1. Instantiation is outside the timed region.
//
//   index 0, 64                      small
//   1,106,368 and 1,246,336          the committed testnet fixtures' parent leaf counts
//   2^32 - 1                         the largest index the wasm32 pad can reach: ADMITTED
//   2^32                             REFUSED by the host guard, before any crossing
//
// The spec's bound is "an index >= 2^32": the export casts the uint64 PAD COUNT to the wasm32
// `size_t`, and a count of 2^32 - 1 still fits, while the tree's own size is a uint64. So 2^32 - 1
// is the boundary's positive row, and 2^32 is the refused one.
//
// POSITIVE CONTROL: 1,000 zero leaves appended one call at a time through `avm_merkle_db_append_leaves`
// (each a full leaf-path update, no padding). It should cost roughly 1,000 placements, which shows
// the timer sees the hashing a placement does; a "flat" result next to a control that is also flat
// would mean the timer measured nothing.
//
// Usage (the module must carry the two exports; a reactor module from M12 on does):
//   node replay/tools/measure_place_note_hash.mjs <path/to/avm.wasm> [--reps N] [--smoke]
// `--smoke` runs only index 64, once, and skips the control: a few milliseconds, to check the wiring.
// e.g. ~/.cache/aztec-m27-browser/m27/barretenberg/cpp/build-wasm-avm/bin/avm.wasm
// Run it under RunQuota if you want the row recorded:
//   runquota run --stats-key aztec/placenotehash-light -- node replay/tools/measure_place_note_hash.mjs <wasm>
//
// Exit 0 when every row behaved as stated (placed and read back, or refused by name), 1 otherwise,
// 2 on a usage error or a module without the exports.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { serializeWithMessagePack } from '@aztec-labs/stdlib/avm';

import { compileAvm, instantiateAvm } from '../../node-host/src/loader.ts';
import {
  APPEND_LEAVES_EXPORT, NOTE_HASH_TREE_ID, PAD_TREE_EXPORT, TREE_ROOTS_EXPORT, noteHashHostMethods,
} from './note_hash_host_methods.ts';

const LEAF_VALUE_EXPORT = 'avm_merkle_db_get_leaf_value';

const args = process.argv.slice(2);
const repsAt = args.indexOf('--reps');
const reps = repsAt === -1 ? 5 : Number(args[repsAt + 1]);
const smoke = args.includes('--smoke');
const wasmPath = args.find((a, i) => !a.startsWith('--') && (repsAt === -1 || i !== repsAt + 1));
if (wasmPath === undefined || !Number.isInteger(reps) || reps < 1) {
  console.error('usage: measure_place_note_hash.mjs <path/to/avm.wasm> [--reps N] [--smoke]');
  process.exit(2);
}
const path = resolve(wasmPath);
const bytes = await readFile(path);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const compiled = await compileAvm(path);
const exportNames = WebAssembly.Module.exports(compiled.module).map((e) => e.name);
const missing = [TREE_ROOTS_EXPORT, PAD_TREE_EXPORT, APPEND_LEAVES_EXPORT, LEAF_VALUE_EXPORT].filter((n) => !exportNames.includes(n));
if (missing.length > 0) {
  console.error(`${path} lacks ${missing.join(', ')}: not a reactor module`);
  process.exit(2);
}

const HASH = new Fr(0x5eed_c0ffeen);
const hex = (v) => (v === null || v === undefined ? 'null'
  : v instanceof Uint8Array ? `0x${Buffer.from(v).toString('hex')}` : String(v));
const fresh = async () => {
  const reactor = await instantiateAvm(compiled);
  const db = reactor.createMerkleDb();
  return { reactor, db, methods: noteHashHostMethods(reactor, db) };
};
const leafAt = (reactor, db, i) => hex(reactor.callWithBlob(LEAF_VALUE_EXPORT, db, serializeWithMessagePack([NOTE_HASH_TREE_ID, i])));
const sizeOf = (reactor, db) => Number(reactor.callWithHandle(TREE_ROOTS_EXPORT, db).noteHashTree.nextAvailableLeafIndex);
const ms = (xs) => [...xs].sort((a, b) => a - b);

const rows = [];
let bad = 0;
const ALL_ROWS = [
  ['0', 0], ['64', 64], ['1,106,368', 1_106_368], ['1,246,336', 1_246_336], ['2^32 - 1', 2 ** 32 - 1],
  ['2^32 (refuse)', 2 ** 32],
];
const ROWS = smoke ? ALL_ROWS.filter(([, i]) => i === 64) : ALL_ROWS;
const REPS = smoke ? 1 : reps;
const ZERO = hex(new Fr(0n).toBuffer());
const WANT = hex(HASH.toBuffer());
for (const [label, index] of ROWS) {
  const times = [];
  let verdict = '';
  for (let r = 0; r < REPS; r += 1) {
    const { reactor, db, methods } = await fresh();
    const t0 = performance.now();
    let refused;
    try { methods.placeNoteHash(index, HASH); } catch (err) { refused = err; }
    const t1 = performance.now();
    times.push(t1 - t0);
    if (index >= 2 ** 32) {
      const ok = refused?.name === 'NoteHashPlacementRefused' && refused.reason === 'index-beyond-wasm32-pad-range'
        && sizeOf(reactor, db) === 0;
      verdict = ok ? 'REFUSED by name, tree untouched' : `NOT REFUSED AS EXPECTED: ${refused?.name ?? 'placed'}`;
      if (!ok) bad += 1;
      continue;
    }
    if (refused !== undefined) { verdict = `THREW ${refused.name}: ${refused.message}`; bad += 1; continue; }
    const got = leafAt(reactor, db, index);
    const below = index === 0 ? ZERO : leafAt(reactor, db, index - 1);
    const size = sizeOf(reactor, db);
    const ok = got === WANT && below === ZERO && size === index + 1;
    verdict = ok ? 'placed, read back' : `WRONG: leaf ${got}, below ${below}, size ${size}`;
    if (!ok) bad += 1;
  }
  const s = ms(times);
  rows.push({ label, index, min: s[0], median: s[Math.floor(s.length / 2)], verdict });
}

// The positive control: 1,000 single-leaf appends of zero, one crossing each, on one fresh tree.
const control = smoke ? undefined : await (async () => {
  const { reactor, db } = await fresh();
  const blob = serializeWithMessagePack([NOTE_HASH_TREE_ID, [new Fr(0n)]]);
  const t0 = performance.now();
  for (let i = 0; i < 1000; i += 1) reactor.callWithBlob(APPEND_LEAVES_EXPORT, db, blob);
  const t1 = performance.now();
  return { total: t1 - t0, size: sizeOf(reactor, db) };
})();
if (control !== undefined && control.size !== 1000) bad += 1;

console.log(`module   ${path}`);
console.log(`sha256   ${sha256}`);
console.log(`node     ${process.version}   reps per row: ${REPS} (fresh instance each, instantiation untimed)${smoke ? '   SMOKE: one row, no control' : ''}`);
console.log('');
console.log('index            min ms    median ms   result');
for (const r of rows) {
  console.log(`${r.label.padEnd(16)} ${r.min.toFixed(3).padStart(8)}  ${r.median.toFixed(3).padStart(10)}   ${r.verdict}`);
}
console.log('');
if (control !== undefined) console.log(`control  1,000 zero leaves appended one by one: ${control.total.toFixed(1)} ms total, `
  + `${(control.total / 1000).toFixed(3)} ms each; tree size ${control.size}${control.size === 1000 ? '' : ' (WRONG)'}`);
console.log(bad === 0 ? 'measure_place_note_hash: every row behaved as stated' : `measure_place_note_hash: ${bad} row(s) did NOT behave as stated`);
process.exit(bad === 0 ? 0 : 1);
