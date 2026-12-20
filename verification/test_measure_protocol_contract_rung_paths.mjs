#!/usr/bin/env node
// tools/measure_protocol_contract_rung.mjs finds its inputs from where it is, an argument or the
// environment, never from a path on one machine.
//
// It used to import ct-host/src/source_map.ts and read the protocol-contract artifacts from
// absolute paths into one developer's checkout, so it ran nowhere else.
//
// ARMS (the real tool, run as a child):
//   1. from an unrelated working directory with no environment set, it measures FeeJuice at rung 1
//      from this checkout's replay install;
//   2. PROTOCOL_CONTRACT_ARTIFACTS naming a copy of the artifacts is honoured (the copy is
//      measured, and its absence would be fatal);
//   3. --artifacts naming a directory without them exits 2 and says how to supply them;
//   4. the tool's source names no absolute local path.
//
// MUTATION (--mutate): a copy of the tool (beside it) whose source-map import is a hard-coded
// path on another machine; arm 1 must go red.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_measure_protocol_contract_rung_paths' + (mutate ? ' --mutate' : '');
const real = join(root, 'tools/measure_protocol_contract_rung.mjs');
const installed = join(root, 'replay/node_modules/@aztec-labs/protocol-contracts/artifacts');
if (!existsSync(join(installed, 'FeeJuice.json'))) {
  console.error(`${name}: cannot run: no protocol-contract artifacts in replay's install (cd replay && npm ci).`);
  process.exit(2);
}

const copy = join(root, 'tools/.mutant-measure_protocol_contract_rung.mjs');
const FROM = "join(REPO, 'ct-host/src/source_map.ts')";
let tool = real;
if (mutate) {
  const text = readFileSync(real, 'utf8');
  if (text.split(FROM).length !== 2) throw new Error('the source-map import is not exactly once in the tool');
  writeFileSync(copy, text.replace(FROM, "'/Users/someone/elsewhere/ct-host/src/source_map.ts'"));
  tool = copy;
}

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'measure-rung-'));
let failed = 0;
let passed = 0;
const check = (ok, what, detail = '') => {
  if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
};
const run = (args, env) => spawnSync(process.execPath, [tool, ...args],
  { cwd: tmp, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

try {
  const one = run([], {});
  const measured = one.status === 0 && /^FeeJuice:\n\s+verdict\s+rung 1 \(source\)/m.test(one.stdout);
  if (mutate) {
    check(!measured, 'mutation (a hard-coded import path) turns arm 1 red', `status ${one.status}`);
  } else {
    check(measured, '1. from an unrelated directory, with no environment, FeeJuice measures at rung 1',
      `status ${one.status}: ${(one.stderr || one.stdout).slice(0, 200)}`);

    const copied = join(tmp, 'artifacts');
    cpSync(installed, copied, { recursive: true });
    const two = run([], { PROTOCOL_CONTRACT_ARTIFACTS: copied });
    rmSync(join(copied, 'FeeJuice.json'));
    const twoGone = run([], { PROTOCOL_CONTRACT_ARTIFACTS: copied });
    check(two.status === 0 && /^FeeJuice:/m.test(two.stdout) && twoGone.status === 2,
      '2. PROTOCOL_CONTRACT_ARTIFACTS is honoured (and a copy without FeeJuice.json is refused)',
      `status ${two.status} then ${twoGone.status}`);

    const three = run(['--artifacts', join(tmp, 'nothing-here')], {});
    check(three.status === 2 && /pass --artifacts/.test(three.stderr), '3. --artifacts naming no artifacts exits 2 with the remedy',
      `status ${three.status}`);

    const src = readFileSync(real, 'utf8');
    check(!/(?<![A-Za-z0-9+])(\/home\/|\/Users\/|\/tmp\/|\/private\/var\/|\/root\/)/.test(src),
      '4. the tool\'s source names no absolute local path');
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  if (mutate) rmSync(copy, { force: true });
}

console.log(`${name}: ${passed + failed} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 ? 0 : 1);
