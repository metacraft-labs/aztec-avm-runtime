#!/usr/bin/env node
// A transaction whose public call reaches a long chain of undeclared callees converges under the
// hydration bound, and reproduces.
//
// THE SUBJECT: mainnet transaction 0x1f8947f8… (block 89250), replay/fixtures/
// mainnet_discovery_chain_tx.json. Its one public call (contract 0x24889ff6…, selector 0xaf039a89)
// reaches 20 contracts it does not declare, each address read from storage the previous round
// seeded, so the loop discovers ONE callee per round and needs 22 rounds: round 1 refused on the
// empty tree, rounds 2-21 each discover a callee and seed a leaf, round 22 seeds nothing. It was
// published refused as HydrationDidNotConverge by a runtime whose bound was 12 rounds; this is the
// regression check for that, and for any change to the loop that makes such a chain cost more
// rounds than the bound allows.
//
// OFFLINE, AND NO STAND-IN: the recording is the node's own answers, replayed through the real
// driver (replay/tools/replay_settled_transaction.mjs --fixture) on a real module. The call does
// not execute L1TOL2MSGEXISTS, so the published module without the L1-to-L2 overlay replays it.
//
// ARMS:
//   1. it completes and reproduces every compared effect;
//   2. it converged in 18 to 30 rounds (measured: 22), so the chain was walked, not skipped;
//   3. rounds discovered undeclared callees: at least 15 of them (measured: 20).
//
// MUTATION (--mutate): the same replay against a copy of the replay whose bound is 12 rounds (the
// bound it was published refused under). It must refuse HydrationDidNotConverge. The copy lives
// under replay/ so that imports and node_modules resolve as for the real files, and is removed.
//
// Usage: test_hydration_converges_a_discovery_chain.mjs [--mutate]
//   The module: $AVM_WASM_PATH (exit 2 when it names no file).
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_hydration_converges_a_discovery_chain' + (mutate ? ' --mutate' : '');

const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}

const FIXTURE = 'replay/fixtures/mainnet_discovery_chain_tx.json';
const TX = '0x1f8947f8165d6a49cef1fae1e58f57cb17fe4715aa3d6a9e66f6b6c26ff7b3b4';
// The bound, as one exact line. If it moves, the mutation refuses to run rather than mutate nothing.
const BOUND = 'export const DEFAULT_MAX_ROUNDS = 64;';

function makeMutant() {
  const src = join(root, 'replay/.mutant-src');
  const tools = join(root, 'replay/.mutant-tools');
  rmSync(src, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), src, { recursive: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const loop = join(src, 'replay_execution.ts');
  const text = readFileSync(loop, 'utf8');
  if (text.split(BOUND).length !== 2) throw new Error(`the bound line is not exactly once in ${loop}`);
  writeFileSync(loop, text.replace(BOUND, 'export const DEFAULT_MAX_ROUNDS = 12;'));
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

let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
};

const mutant = mutate ? makeMutant() : null;
try {
  const tool = mutant ? mutant.tool : join(root, 'replay/tools/replay_settled_transaction.mjs');
  const r = spawnSync(process.execPath, [tool, '--fixture', join(root, FIXTURE), '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, BB_BINARY_PATH: '' } });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* a refusal prints no report */ }
  const stderr = r.stderr ?? '';
  const refusal = (stderr.match(/^([A-Z]\w+(?:Error|Converge|Unanswerable|NotConfirmed|Exceeded|Refused|Crashed)):/m) ?? [])[1];
  if (mutate) {
    check(report === null && refusal === 'HydrationDidNotConverge',
      'with the bound at 12 rounds it refuses HydrationDidNotConverge', `status ${r.status}, refusal ${refusal ?? 'none'}`);
  } else {
    const v = report?.verdict;
    const discovered = (stderr.match(/^replay: round \d+ .*DISCOVERED \d+ undeclared callee/gm) ?? []).length;
    check(r.status === 0 && report?.txHash === TX, 'the replay completes', `status ${r.status}, refusal ${refusal ?? 'none'}`);
    check(v?.reproduced === true && v?.mismatched === 0 && v?.matched > 0, 'every compared effect reproduces', JSON.stringify(v ?? null));
    check(report?.rounds >= 18 && report?.rounds <= 30, `it converged in 18-30 rounds (measured 22)`, `rounds ${report?.rounds}`);
    check(discovered >= 15, `rounds discovered undeclared callees: ${discovered} (measured 20)`);
  }
} finally {
  mutant?.cleanup();
}

console.log(`${name}: ${passed + failed} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 ? 0 : 1);
