#!/usr/bin/env node
// An L1-to-L2 message read the node does not confirm is REFUSED only on a round that changed
// nothing else. On a round that also seeded state, it is decided again next round.
//
// WHY. The message hash an L1TOL2MSGEXISTS checks is computed by the contract, and a bridge computes
// it partly from its own storage (its portal address is the message's sender). A hydration round
// that has just fetched storage the module did not have ran with zeros there, so the hash it
// recorded is not the transaction's, and the node rightly holds no such message. Measured on two
// testnet bridge claims: round 4 first reached the portal-address slot and hashed with sender 0;
// the replay asked the node about that hash in the same round and refused
// L1ToL2MessageNotConfirmed before round 5 could seed the slot. With the read deferred, round 5
// recomputes the hash with the slot seeded, the node confirms it, and both claims reproduce.
//
// SUBJECTS: the two live-captured fixtures, replayed OFFLINE through the real driver
// (replay/tools/replay_settled_transaction.mjs --fixture) on a real module with the L1-to-L2
// overlay. No stand-in: the recordings are the node's own answers, the module is the module.
//   replay/fixtures/testnet_l1_to_l2_claim_tx.json    tx 0x24e7877e… block 80425
//   replay/fixtures/testnet_l1_to_l2_claim_tx_2.json  tx 0x013dd725… block 81685
//
// ARMS, per subject:
//   1. it reproduces every compared effect (verdict reproduced, zero mismatches);
//   2. a round DEFERRED an L1-to-L2 read: the case this test exists for was exercised, not avoided;
//   3. no refusal.
//
// MUTATION (--mutate): the same arms against a copy of the replay whose loop confirms on every
// round, refusing at once (the code before the fix). Each subject must then refuse
// L1ToL2MessageNotConfirmed, so the arms above are red against it. The copy lives under replay/ so
// that imports and node_modules resolve exactly as for the real files, and is removed afterwards.
//
// The refusals that stay refusals (N1-N3 on the converged round) are
// test_l1_to_l2_message_seed_decides_by_node.mjs's arms 2-4 and 11.
//
// Usage: test_l1_to_l2_read_decided_on_converged_round.mjs [--mutate]
//   The module: $AVM_WASM_PATH, a module that has the L1-to-L2 overlay's exports (exit 2 otherwise).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_l1_to_l2_read_decided_on_converged_round' + (mutate ? ' --mutate' : '');

const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  console.error('  It needs a module with the L1-to-L2 overlay (avm_l1_to_l2_message_reads).');
  process.exit(2);
}

const SUBJECTS = [
  { fixture: 'replay/fixtures/testnet_l1_to_l2_claim_tx.json', tx: '0x24e7877eab4f059aa4afde68a09f954fb0da62e4190b493382f4c9f624ae4555' },
  { fixture: 'replay/fixtures/testnet_l1_to_l2_claim_tx_2.json', tx: '0x013dd7255380a6da4b765b4795ff23ff014a608879db7fcace3b90eab2234b50' },
];

// THE DEFERRAL, as one exact line of the loop. The mutation removes it; if the line moves, the
// mutation refuses to run rather than mutating nothing.
const DEFERRAL = 'otherProgress > 0 ? deferredL1ToL2 : undefined);';

/** A copy of replay/src and replay/tools beside them, the loop's deferral removed. */
function makeMutant() {
  const src = join(root, 'replay/.mutant-src');
  const tools = join(root, 'replay/.mutant-tools');
  rmSync(src, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), src, { recursive: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const loop = join(src, 'replay_execution.ts');
  const text = readFileSync(loop, 'utf8');
  if (text.split(DEFERRAL).length !== 2) throw new Error(`the deferral line is not exactly once in ${loop}`);
  writeFileSync(loop, text.replace(DEFERRAL, 'undefined);'));
  for (const f of readdirSync(tools)) {
    if (!/\.(mjs|ts)$/.test(f)) continue;
    const p = join(tools, f);
    writeFileSync(p, readFileSync(p, 'utf8').replaceAll("'../src/", "'../.mutant-src/"));
  }
  return { tool: join(tools, 'replay_settled_transaction.mjs'), cleanup: () => {
    rmSync(src, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  } };
}

function replay(tool, fixture) {
  const r = spawnSync(process.execPath, [tool, '--fixture', join(root, fixture), '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, BB_BINARY_PATH: '' } });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* a refusal prints no report */ }
  return { status: r.status, report, stderr: r.stderr ?? '' };
}

let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
};

const mutant = mutate ? makeMutant() : null;
try {
  const tool = mutant ? mutant.tool : join(root, 'replay/tools/replay_settled_transaction.mjs');
  for (const s of SUBJECTS) {
    const r = replay(tool, s.fixture);
    const refusal = (r.stderr.match(/^(L1ToL2Message\w+|\w+Error|\w+Refused|\w+Exceeded):/m) ?? [])[1];
    if (mutate) {
      // The arms below must be RED against the mutant, and red for the measured reason.
      check(r.report === null && refusal === 'L1ToL2MessageNotConfirmed',
        `${s.tx.slice(0, 10)}: confirming on every round refuses it as L1ToL2MessageNotConfirmed`,
        `status ${r.status}, refusal ${refusal ?? 'none'}`);
      continue;
    }
    const v = r.report?.verdict;
    check(r.status === 0 && r.report?.txHash === s.tx, `${s.tx.slice(0, 10)}: the replay completes`,
      `status ${r.status}, refusal ${refusal ?? 'none'}`);
    check(v?.reproduced === true && v?.mismatched === 0 && v?.matched > 0,
      `${s.tx.slice(0, 10)}: every compared effect reproduces`, JSON.stringify(v ?? null));
    check(/DEFERRED \d+ L1->L2 read\(s\) to the next round/.test(r.stderr),
      `${s.tx.slice(0, 10)}: a round deferred an L1->L2 read (the case under test was exercised)`);
  }
} finally {
  mutant?.cleanup();
}

console.log(`${name}: ${passed + failed} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 ? 0 : 1);
