#!/usr/bin/env node
// An L1-to-L2 message is seeded only when the node's sibling path rebuilds the SETTLING block's own
// L1->L2 tree root. Over a real mainnet transaction, offline.
//
// THE CASE: mainnet 0x211891bf… (block 85496), a claim that reads leaf 2276 of the L1->L2 tree.
// Recorded 2026-12-27 by `replay_settled_transaction.mjs --capture`: the node's two witness answers
// (the first round's hash, which is not on the chain and has none, and the real one at 2276 with a
// 36-level path) and the block's header. Its path rebuilds the header's l1ToL2MessageTree.root.
//
// ARMS:
//   A.  the recording replays, every published effect matching;
//   A0. (negative control) one element of the recorded path changed: refused, root-mismatch;
//   A1. (negative control) the settling header's L1->L2 root changed: refused, root-mismatch;
//   A2. (negative control) the path one level short (35 of 36), and
//   A3. (negative control) the path removed from the witness: the node client's upstream schema
//       (a sibling path of the tree's height) refuses either answer before it is decided, so there
//       is no replay. The decision's own 'no-path' refusal is for a witness source without that
//       schema; test_l1_to_l2_message_seed_decides_by_node.mjs arms 13 and 14 cover it.
// MUTANTS (`--mutate`), each must fail its arm:
//   no-root-check -> A0 and A1 replay;  asked-at-parent (the witness asked at the parent block, not
//   the settling one) -> A refuses, and it must be the recording's miss for exactly that question
//   (the L1->L2 witness at 85495), so the kill is the block asked and nothing else. Over a live node
//   that mutant can survive when no message landed in the block; the unit test's arm 1 pins the
//   block asked. A mutant taking the root from the PARENT's header needs that header in the replay,
//   which the public-data and nullifier root check brings; it is added there.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_l1_to_l2_message_root_check' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}

const FIXTURE = 'replay/fixtures/mainnet_l1_to_l2_message_root_tx.json';
const WITNESS = 'aztec_getL1ToL2MessageMembershipWitness';

const MUTANTS = {
  'no-root-check': {
    file: 'l1_to_l2_message_seed.ts',
    from: '    if (!(await l1ToL2PathProves(read.msgHash, read.leafIndex, path, settling.l1ToL2MessageTreeRoot))) {\n',
    to: '    if (false && !(await l1ToL2PathProves(read.msgHash, read.leafIndex, path, settling.l1ToL2MessageTreeRoot))) {\n',
    mustFail: ['A0', 'A1'],
  },
  'asked-at-parent': {
    file: 'replay_execution.ts',
    from: '    block: BlockNumber(settled.l2BlockNumber),\n    l1ToL2MessageTreeRoot:',
    to: '    block: BlockNumber(settled.l2BlockNumber - 1),\n    l1ToL2MessageTreeRoot:',
    mustFail: ['A'],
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
  const { file, from, to } = MUTANTS[mutation];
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

/** The recording with `change` applied to its parsed calls, written into `dir`. */
function rewritten(dir, label, change) {
  const fixture = JSON.parse(readFileSync(join(root, FIXTURE), 'utf8'));
  change(fixture.calls);
  const path = join(dir, `${label}.json`);
  writeFileSync(path, JSON.stringify(fixture));
  return path;
}
const confirmedWitness = (calls) => {
  const found = calls.filter((c) => c.method === WITNESS && c.result !== null);
  if (found.length !== 1 || found[0].result[0] !== '2276') throw new Error(`the recording's confirmed witness is not the one at 2276`);
  return found[0];
};
const damagePath = (calls) => {
  const w = confirmedWitness(calls);
  const bytes = Buffer.from(w.result[1], 'base64');
  bytes[4 + 17 * 32 + 31] ^= 1; // element 17 of 36, after the 4-byte length
  w.result[1] = bytes.toString('base64');
};
const damageRoot = (calls) => {
  const header = calls.find((c) => c.method === 'aztec_getBlockData' && Number(c.params[0]) === 85496).result.header;
  const r = header.state.l1ToL2MessageTree.root;
  header.state.l1ToL2MessageTree.root = r.slice(0, -1) + (parseInt(r.slice(-1), 16) ^ 1).toString(16);
};
const shortPath = (calls) => {
  const w = confirmedWitness(calls);
  const bytes = Buffer.from(w.result[1], 'base64');
  if (bytes.readUInt32BE(0) !== 36 || bytes.length !== 4 + 36 * 32) throw new Error('the recorded path is not 36 elements');
  const short = Buffer.concat([Buffer.from([0, 0, 0, 35]), bytes.subarray(4, 4 + 35 * 32)]);
  w.result[1] = short.toString('base64');
};
const dropPath = (calls) => { const w = confirmedWitness(calls); w.result = [w.result[0]]; };

function replay(tool, fixturePath) {
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', fixturePath, '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* reported below */ }
  const ok = r.status === 0 && report?.verdict?.reproduced === true && report?.verdict?.mismatched === 0
    && report?.verdict?.matched > 0;
  const text = r.stderr + r.stdout;
  const reason = /does not rebuild that block's L1->L2 message tree root/.test(text) ? 'root-mismatch'
    : /no usable sibling path/.test(text) ? 'no-path' : undefined;
  const schema = /ZodError/.test(text);
  const missedParentWitness = /replay-fixture-miss/.test(text) && /aztec_getL1ToL2MessageMembershipWitness/.test(text)
    && /\[85495,/.test(text);
  return { ok, reason, schema, missedParentWitness, detail: `exit ${r.status}, rounds ${report?.rounds}, matched ${report?.verdict?.matched}`
    + `${reason ? `, refused: ${reason}` : ''}`
    + `${schema ? ', refused by the client\'s schema (ZodError)' : ''}`
    + `${r.status !== 0 && !reason && !schema ? `, said: ${r.stderr.slice(-300).replace(/\s+/g, ' ')}` : ''}` };
}

let failed = 0;
const line = (ok, label, detail) => {
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}  [${detail}]`);
};

const ARMS = {
  A: (tool) => { const r = replay(tool, join(root, FIXTURE)); return { pass: r.ok, r }; },
  A0: (tool, dir) => { const r = replay(tool, rewritten(dir, 'damaged-path', damagePath)); return { pass: !r.ok && r.reason === 'root-mismatch', r }; },
  A1: (tool, dir) => { const r = replay(tool, rewritten(dir, 'damaged-root', damageRoot)); return { pass: !r.ok && r.reason === 'root-mismatch', r }; },
  A2: (tool, dir) => { const r = replay(tool, rewritten(dir, 'short-path', shortPath)); return { pass: !r.ok && r.schema, r }; },
  A3: (tool, dir) => { const r = replay(tool, rewritten(dir, 'no-path', dropPath)); return { pass: !r.ok && r.schema, r }; },
};
const LABELS = {
  A: 'A: mainnet 0x211891bf replays from its recording, its message proven against the settling root',
  A0: 'A0 (control): one element of the path changed refuses, root-mismatch',
  A1: 'A1 (control): the settling header\'s L1->L2 root changed refuses, root-mismatch',
  A2: 'A2 (control): a path one level short is refused by the client\'s schema',
  A3: 'A3 (control): a witness without any path is refused by the client\'s schema',
};

const dir = mkdtempSync(join(tmpdir(), 'l1l2-root-'));
try {
  if (!mutate) {
    const copy = makeCopy(null);
    for (const [arm, run] of Object.entries(ARMS)) {
      const { pass, r } = run(copy.tool, dir);
      line(pass, LABELS[arm], r.detail);
    }
  } else {
    for (const [mutation, { mustFail }] of Object.entries(MUTANTS)) {
      const copy = makeCopy(mutation);
      try {
        for (const arm of mustFail) {
          const { pass, r } = ARMS[arm](copy.tool, dir);
          const why = mutation === 'asked-at-parent' ? r.missedParentWitness : true;
          line(!pass && why, `${mutation}: ${arm} fails${mutation === 'asked-at-parent' ? ', on the L1->L2 witness asked at 85495' : ''}`, r.detail);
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
