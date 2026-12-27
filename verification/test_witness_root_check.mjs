#!/usr/bin/env node
// Every public-data and nullifier answer a replay takes from the node is proven against the header
// root of the block it was asked at, or refused (replay/src/witness_proof.ts). Over a real mainnet
// transaction, offline.
//
// THE CASE: mainnet 0x211891bf… (block 85496), recorded 2026-12-27. At the parent, 85495, it reads
// public-data slots that are present (their own leaf) and absent (answered with the low leaf),
// two present nullifiers, and one absent nullifier, whose low leaf the root check asks for. The
// parent's header and that low leaf were added to the recording from the same endpoint
// (provenance.supplementedCalls). Every answer is proven against 85495's header.
//
// ARMS (each control changes ONE recorded answer; every other answer still proves):
//   W.  the recording replays, every published effect matching;
//   W0. a present slot's value changed: refused, public-data root-mismatch;
//   W1. an absent slot answered with another slot's TRUE leaf (its path proves, it does not
//       bracket): refused, not-bracketing;
//   W2. a present nullifier answered with the other present nullifier's TRUE witness: wrong-leaf;
//   W3. the absent nullifier's low leaf replaced by a present nullifier's TRUE witness (proves,
//       does not bracket): refused, not-bracketing;
//   W4. the parent header's public-data root changed: refused, root-mismatch;
//   W5. the parent header missing: refused, no-header;
//   W6. the absent nullifier's low leaf missing: refused, no-witness;
//   W7. a present nullifier's path damaged: refused, nullifier root-mismatch;
//   W8. the absent nullifier's low-leaf path damaged: refused, nullifier root-mismatch;
//   W9. the declared contract's deployment nullifier answered with another nullifier's TRUE
//       witness: refused, wrong-leaf (the opening seed asks it at the parent, proven).
// MUTANTS (`--mutate`), each must fail its arm:
//   no-public-root -> W0 and W4 replay; no-public-bracket -> W1; no-nullifier-leaf -> W2;
//   no-low-bracket -> W3; settling-roots-for-parent (the settling header's roots used for the
//   parent's answers) -> W refuses, root-mismatch; no-nullifier-root -> W7; no-low-root -> W8;
//   deployment-trusted (the opening seed takes a resolved contract as deployed, unasked) -> W9.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_witness_root_check' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}

const FIXTURE = 'replay/fixtures/mainnet_l1_to_l2_message_root_tx.json';
const PARENT = 85495;
const PD = 'aztec_getPublicDataWitness';
const NF = 'aztec_getNullifierMembershipWitness';
const LOW = 'aztec_getLowNullifierMembershipWitness';

const MUTANTS = {
  'no-public-root': {
    from: "      if (!got.equals(r.publicDataTree)) throw new WitnessNotProven('public-data', b, value, 'root-mismatch');\n",
    to: '',
    mustFail: ['W0', 'W4'],
  },
  'no-public-bracket': {
    from: '      if (!leafSlot.equals(slot) && !brackets(leafSlot, w.leafPreimage.nextKey, slot)) {\n',
    to: '      if (false) {\n',
    mustFail: ['W1'],
  },
  'no-nullifier-leaf': {
    from: '        if (!w.leafPreimage?.leaf?.nullifier?.equals?.(nullifier)) {\n',
    to: '        if (false) {\n',
    mustFail: ['W2'],
  },
  'no-low-bracket': {
    from: '      if (!brackets(low.leafPreimage.leaf.nullifier, low.leafPreimage.nextKey, nullifier)) {\n',
    to: '      if (false) {\n',
    mustFail: ['W3'],
  },
  'settling-roots-for-parent': {
    // The settling header's roots, without its binding (which would refuse first, header-unbound).
    from: '      r = block === settling.l2BlockNumber\n        ? Promise.resolve(check(block, { header: settling.header }))\n',
    to: "      r = true\n        ? Promise.resolve(rootsOfHeader(settling.header) ?? 'no-header')\n",
    mustFail: ['W'],
  },
  'no-nullifier-root': {
    from: "        if (!got.equals(r.nullifierTree)) throw new WitnessNotProven('nullifier', b, value, 'root-mismatch');\n        return w;\n",
    to: '        return w;\n',
    mustFail: ['W7'],
  },
  'no-low-root': {
    from: "      if (!got.equals(r.nullifierTree)) throw new WitnessNotProven('nullifier', b, value, 'root-mismatch');\n      if (!brackets(",
    to: '      if (!brackets(',
    mustFail: ['W8'],
  },
  'deployment-trusted': {
    file: 'replay_execution.ts',
    from: '    const atParent = await source.getNullifierMembershipWitness(parent, nullifier);\n',
    to: '    const atParent = true;\n',
    mustFail: ['W9'],
  },
};

function makeCopy(mutation) {
  if (!mutation) return { tool: join(root, 'replay/tools/replay_settled_transaction.mjs'), cleanup() {} };
  const tag = `.mutant-${mutation}`;
  const src = join(root, `replay/${tag}-src`);
  const tools = join(root, `replay/${tag}-tools`);
  rmSync(src, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), src, { recursive: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const { from, to, file = 'witness_proof.ts' } = MUTANTS[mutation];
  const path = join(src, file);
  const text = readFileSync(path, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`mutation ${mutation}: its text is not exactly once in ${path}`);
  writeFileSync(path, text.replace(from, to));
  for (const f of readdirSync(tools)) {
    if (!/\.(mjs|ts)$/.test(f)) continue;
    const p = join(tools, f);
    writeFileSync(p, readFileSync(p, 'utf8').replaceAll("'../src/", `'../${tag}-src/`));
  }
  return {
    tool: join(tools, 'replay_settled_transaction.mjs'),
    cleanup() { rmSync(src, { recursive: true, force: true }); rmSync(tools, { recursive: true, force: true }); },
  };
}

// ---- the recorded answers, by what they are ------------------------------------------------------
const atParent = (calls, method) => calls.filter((c) => c.method === method && Number(c.params[0]) === PARENT);
const isOwn = (c) => c.result !== null && BigInt(c.result.leafPreimage.leaf.slot) === BigInt(c.params[1]);
const presentSlots = (calls) => atParent(calls, PD).filter(isOwn);
const absentSlots = (calls) => atParent(calls, PD).filter((c) => c.result !== null && !isOwn(c));
const presentNullifiers = (calls) => atParent(calls, NF).filter((c) => c.result !== null);
const lowOf = (calls) => {
  const low = atParent(calls, LOW);
  if (low.length !== 1) throw new Error(`expected one recorded low-nullifier witness at ${PARENT}, found ${low.length}`);
  return low[0];
};
// The declared contract's deployment nullifier, the one answer the opening seed asks.
const DEPLOYMENT = '0x235d1b1758b29fa07932a8e00e45223598bfdfdb9015b3a6a95e342cd5cabc13';
const deployment = (calls) => atParent(calls, NF).find((c) => BigInt(c.params[1]) === BigInt(DEPLOYMENT));
const damagePath = (result) => {
  const bytes = Buffer.from(result.siblingPath, 'base64');
  bytes[4 + 5 * 32 + 31] ^= 1;
  result.siblingPath = bytes.toString('base64');
};
const parentHeader = (calls) => calls.find((c) => c.method === 'aztec_getBlockData' && Number(c.params[0]) === PARENT);
const flipLast = (hex) => hex.slice(0, -1) + (parseInt(hex.slice(-1), 16) ^ 1).toString(16);

const CONTROLS = {
  W0: (calls) => { const c = presentSlots(calls)[0]; c.result.leafPreimage.leaf.value = flipLast(c.result.leafPreimage.leaf.value); },
  W1: (calls) => { absentSlots(calls)[0].result = structuredClone(presentSlots(calls)[0].result); },
  W2: (calls) => { const [a, b] = presentNullifiers(calls); a.result = structuredClone(b.result); },
  W3: (calls) => { lowOf(calls).result = structuredClone(presentNullifiers(calls)[0].result); },
  W4: (calls) => { const p = parentHeader(calls).result.header.state.partial.publicDataTree; p.root = flipLast(p.root); },
  W5: (calls) => { parentHeader(calls).result = null; },
  W6: (calls) => { lowOf(calls).result = null; },
  W7: (calls) => { damagePath(presentNullifiers(calls).find((c) => c !== deployment(calls)).result); },
  W8: (calls) => { damagePath(lowOf(calls).result); },
  W9: (calls) => { deployment(calls).result = structuredClone(presentNullifiers(calls).find((c) => c !== deployment(calls)).result); },
};
const EXPECT = {
  W0: ['public-data', 'root-mismatch'], W1: ['public-data', 'not-bracketing'], W2: ['nullifier', 'wrong-leaf'],
  W3: ['nullifier', 'not-bracketing'], W4: ['public-data', 'root-mismatch'], W5: [undefined, 'no-header'],
  W6: ['nullifier', 'no-witness'], W7: ['nullifier', 'root-mismatch'], W8: ['nullifier', 'root-mismatch'],
  W9: ['nullifier', 'wrong-leaf'],
};
const LABELS = {
  W: 'W: mainnet 0x211891bf replays, every answer at 85495 proven against its header',
  W0: 'W0 (control): a present slot\'s value changed refuses, public-data root-mismatch',
  W1: 'W1 (control): an absent slot answered with another slot\'s true leaf refuses, not-bracketing',
  W2: 'W2 (control): a nullifier answered with another nullifier\'s true witness refuses, wrong-leaf',
  W3: 'W3 (control): the low leaf replaced by a present nullifier\'s true witness refuses, not-bracketing',
  W4: 'W4 (control): the parent header\'s public-data root changed refuses, root-mismatch',
  W5: 'W5 (control): the parent header missing refuses, no-header',
  W6: 'W6 (control): the absent nullifier\'s low leaf missing refuses, no-witness',
  W7: 'W7 (control): a present nullifier\'s path damaged refuses, nullifier root-mismatch',
  W8: 'W8 (control): the low leaf\'s path damaged refuses, nullifier root-mismatch',
  W9: 'W9 (control): the deployment nullifier answered with another nullifier\'s true witness refuses, wrong-leaf',
};

function rewritten(dir, label, change) {
  const fixture = JSON.parse(readFileSync(join(root, FIXTURE), 'utf8'));
  change(fixture.calls);
  const path = join(dir, `${label}.json`);
  writeFileSync(path, JSON.stringify(fixture));
  return path;
}

function replay(tool, fixturePath) {
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', fixturePath, '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* reported below */ }
  const ok = r.status === 0 && report?.verdict?.reproduced === true && report?.verdict?.mismatched === 0
    && report?.verdict?.matched > 0;
  const text = r.stderr + r.stdout;
  const refusal = /kind: 'replay-witness-not-proven'/.test(text)
    ? { tree: text.match(/tree: '([a-z-]+)'/)?.[1], reason: text.match(/reason: '([a-z-]+)'/)?.[1] }
    : undefined;
  return { ok, refusal, detail: `exit ${r.status}, rounds ${report?.rounds}, matched ${report?.verdict?.matched}`
    + `${refusal ? `, refused: ${refusal.tree} ${refusal.reason}` : ''}`
    + `${r.status !== 0 && !refusal ? `, said: ${r.stderr.slice(-300).replace(/\s+/g, ' ')}` : ''}` };
}

const run = (arm, tool, dir) => {
  if (arm === 'W') { const r = replay(tool, join(root, FIXTURE)); return { pass: r.ok, r }; }
  const r = replay(tool, rewritten(dir, arm, CONTROLS[arm]));
  const [tree, reason] = EXPECT[arm];
  return { pass: !r.ok && r.refusal?.reason === reason && (tree === undefined || r.refusal?.tree === tree), r };
};

let failed = 0;
const line = (ok, label, detail) => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`);
};

const dir = mkdtempSync(join(tmpdir(), 'witness-root-'));
try {
  if (!mutate) {
    const copy = makeCopy(null);
    for (const arm of ['W', ...Object.keys(CONTROLS)]) {
      const { pass, r } = run(arm, copy.tool, dir);
      line(pass, LABELS[arm], r.detail);
    }
  } else {
    for (const [mutation, { mustFail }] of Object.entries(MUTANTS)) {
      const copy = makeCopy(mutation);
      try {
        for (const arm of mustFail) {
          const { pass, r } = run(arm, copy.tool, dir);
          // The parent-roots mutant must fail on the proof itself, not on anything else.
          const why = mutation === 'settling-roots-for-parent' ? r.refusal?.reason === 'root-mismatch' : true;
          line(!pass && why, `${mutation}: ${arm} fails`, r.detail);
        }
      } finally {
        copy.cleanup();
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
