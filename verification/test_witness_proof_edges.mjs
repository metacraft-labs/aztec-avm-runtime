#!/usr/bin/env node
// The witness proof's edges (replay/src/witness_proof.ts), on small real indexed trees
// (verification/_provable_state.mjs: real preimage classes, real hashes, real paths). The
// end-to-end arms on a mainnet recording are test_witness_root_check.mjs; these are the cases a
// recording does not happen to hold: bracket bounds, the index bound, the path length, the
// header binding, and a node that hides a present nullifier.
//
// `--mutate` runs each arm against copies of witness_proof.ts with one check removed, and requires
// the arm named to fail.
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_witness_proof_edges' + (mutate ? ' --mutate' : '');
const { provableSource, archiveAfter } = await import(pathToFileURL(join(root, 'verification/_provable_state.mjs')).href);
const { createRequire } = await import('node:module');
const req = createRequire(join(root, 'replay/package.json'));
const { Fr } = await import(pathToFileURL(req.resolve('@aztec-labs/foundation/curves/bn254')).href);

const SETTLING = 100;
const PARENT = SETTLING - 1;
const f = (n) => new Fr(BigInt(n));

const ARMS = {
  E1: ['a present slot proves with its own leaf', {}, (p) => p.getPublicDataWitness(PARENT, f(10)), (r) => r.ok?.leafPreimage.leaf.slot.toBigInt() === 10n],
  E2: ['an absent slot proves with the low leaf that brackets it', {}, (p) => p.getPublicDataWitness(PARENT, f(15)), (r) => r.ok?.leafPreimage.leaf.slot.toBigInt() === 10n],
  E3: ['an absent slot past the last leaf proves (a zero nextKey is "none after")', {}, (p) => p.getPublicDataWitness(PARENT, f(25)), (r) => r.ok?.leafPreimage.leaf.slot.toBigInt() === 20n],
  E4: ['a present slot answered with its low leaf (slot == nextKey) refuses, not-bracketing',
    { publicData: (src) => async (b, s) => src.getPublicDataWitness(b, s.toBigInt() === 20n ? f(15) : s) },
    (p) => p.getPublicDataWitness(PARENT, f(20)), (r) => r.refused === 'not-bracketing'],
  E5: ['an index past the tree\'s width refuses, no-path',
    { publicData: (src) => async (b, s) => { const w = await src.getPublicDataWitness(b, s); return { ...w, leafPreimage: w.leafPreimage, siblingPath: w.siblingPath, index: w.index + (1n << 40n) }; } },
    (p) => p.getPublicDataWitness(PARENT, f(10)), (r) => r.refused === 'no-path'],
  E6: ['a path one level short refuses, no-path',
    { publicData: (src) => async (b, s) => { const w = await src.getPublicDataWitness(b, s); return { ...w, leafPreimage: w.leafPreimage, index: w.index, siblingPath: { toBufferArray: () => w.siblingPath.toBufferArray().slice(1) } }; } },
    (p) => p.getPublicDataWitness(PARENT, f(10)), (r) => r.refused === 'no-path'],
  E7: ['a parent header naming another block refuses, header-unbound',
    { blockData: (src) => async (b) => { const d = await src.getBlockData(b); return { ...d, header: { ...d.header, globalVariables: { blockNumber: SETTLING } } }; } },
    (p) => p.getPublicDataWitness(PARENT, f(10)), (r) => r.refused === 'header-unbound'],
  E8: ['a parent whose archive is not where the settling block\'s lastArchive begins refuses, header-unbound',
    { blockData: (src) => async (b) => ({ ...(await src.getBlockData(b)), archive: archiveAfter(b + 1) }) },
    (p) => p.getPublicDataWitness(PARENT, f(10)), (r) => r.refused === 'header-unbound'],
  E9: ['no parent header refuses, no-header', { blockData: () => async () => undefined },
    (p) => p.getNullifierMembershipWitness(PARENT, f(10)), (r) => r.refused === 'no-header'],
  E10: ['a present nullifier proves with its own leaf', {}, (p) => p.getNullifierMembershipWitness(PARENT, f(10)), (r) => r.ok?.leafPreimage.leaf.nullifier.toBigInt() === 10n],
  E11: ['an absent nullifier proves absent by its low leaf', {}, (p) => p.getNullifierMembershipWitness(PARENT, f(15)), (r) => r.ok === undefined && r.refused === undefined],
  E12: ['a node hiding a present nullifier refuses, not-bracketing (its "low" leaf is its own)',
    { nullifier: (src) => async (b, n) => (n.toBigInt() === 20n ? undefined : src.getNullifierMembershipWitness(b, n)) },
    (p) => p.getNullifierMembershipWitness(PARENT, f(20)), (r) => r.refused === 'not-bracketing' && r.tree === 'nullifier'],
  E14: ['a settling header naming another block refuses its own answers, header-unbound', { settling: true },
    (p) => p.getPublicDataWitness(SETTLING, f(10)), (r) => r.refused === 'header-unbound'],
  E13: ['the settling block\'s answers use its held header, no request; the parent\'s header is asked once', {},
    async (p) => { await p.getPublicDataWitness(SETTLING, f(10)); await p.getPublicDataWitness(PARENT, f(10)); await p.getNullifierMembershipWitness(PARENT, f(15)); return p.headersFetched(); },
    (r) => r.ok === 1],
};

const MUTANTS = {
  'no-index-bound': ["  if (index < 0n || index >= 1n << BigInt(height)) return undefined;\n", '', ['E5']],
  'no-height-check': ['  return elements.length === height && elements.every((e) => e.length === 32) ? elements : undefined;\n',
    '  return elements.every((e) => e.length === 32) ? elements : undefined;\n', ['E6']],
  'nextKey-inclusive': ['  return lowKey.toBigInt() < v && (nextKey.isZero() || v < nextKey.toBigInt());\n',
    '  return lowKey.toBigInt() < v && (nextKey.isZero() || v <= nextKey.toBigInt());\n', ['E4']],
  'lowKey-inclusive': ['  return lowKey.toBigInt() < v && (nextKey.isZero() || v < nextKey.toBigInt());\n',
    '  return lowKey.toBigInt() <= v && (nextKey.isZero() || v < nextKey.toBigInt());\n', ['E12']],
  'no-block-number-binding': ['    if (blockNumberOf(data.header) !== block) return \'header-unbound\';\n', '', ['E7', 'E14']],
  'no-archive-binding': ["      && (settlingLastArchive === undefined || snapshotOf(data.archive) !== settlingLastArchive)) return 'header-unbound';\n",
    "      && false) return 'header-unbound';\n", ['E8']],
};

async function load(mutation) {
  if (!mutation) return { wp: await import(pathToFileURL(join(root, 'replay/src/witness_proof.ts')).href), cleanup() {} };
  const dir = join(root, `replay/.mutant-edges-${mutation}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), dir, { recursive: true });
  const [from, to] = MUTANTS[mutation];
  const p = join(dir, 'witness_proof.ts');
  const text = readFileSync(p, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`mutation ${mutation}: its text is not exactly once`);
  writeFileSync(p, text.replace(from, to));
  return { wp: await import(pathToFileURL(p).href), cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

// The changed methods wrap one shared source, so their answers and the header's roots agree.
const src0 = await provableSource({ publicData: new Map([[10n, 1n], [20n, 2n]]), nullifiers: [10n, 20n] });
async function setupOver(change) {
  return {
    ...src0,
    getPublicDataWitness: change.publicData ?? src0.getPublicDataWitness,
    getNullifierMembershipWitness: change.nullifier ?? src0.getNullifierMembershipWitness,
    getLowNullifierMembershipWitness: change.low ?? src0.getLowNullifierMembershipWitness,
    getBlockData: change.blockData ?? src0.getBlockData,
  };
}

let failed = 0;
const line = (ok, label, detail) => { if (!ok) failed += 1; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`); };
const show = (r) => (r.error !== undefined ? `threw: ${r.error}` : r.refused !== undefined ? `refused: ${r.tree} ${r.refused}` : `answered ${r.ok === undefined ? 'absent' : typeof r.ok === 'number' ? r.ok : 'a witness'}`);

async function arm(wp, key) {
  const [, change, call, pass] = ARMS[key];
  const source = await setupOver(Object.fromEntries(Object.entries(change).filter(([k]) => k !== 'settling').map(([k, mk]) => [k, mk(src0)])));
  const header = change.settling ? src0.headerAt(SETTLING + 1) : src0.headerAt(SETTLING);
  const proven = wp.provenStateSource(source, { l2BlockNumber: SETTLING, header });
  let r;
  try { r = { ok: await call(proven) }; } catch (e) {
    // Any other throw is not the named refusal: the arm fails (a mutant that crashes is killed).
    r = e?.kind === 'replay-witness-not-proven' ? { refused: e.reason, tree: e.tree } : { error: String(e?.message ?? e).slice(0, 80) };
  }
  return { pass: pass(r), r };
}

if (!mutate) {
  const { wp } = await load(undefined);
  for (const [key, [label]] of Object.entries(ARMS)) {
    const { pass, r } = await arm(wp, key);
    line(pass, `${key}: ${label}`, show(r));
  }
} else {
  for (const [mutation, [, , mustFail]] of Object.entries(MUTANTS)) {
    const { wp, cleanup } = await load(mutation);
    try {
      for (const key of mustFail) {
        const { pass, r } = await arm(wp, key);
        line(!pass, `${mutation}: ${key} fails`, show(r));
      }
    } finally { cleanup(); }
  }
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
