// THE RECOMPUTATION TOOL A SERVICE UNIT RUNS (replay/tools/recompute_executed_classes.mjs).
//
// Runs the tool the way the unit does: the release runtime's launcher, fixed arguments, the script
// inside the release output, requests on stdin. The release output is the dev shell's
// AZTEC_RECOMPUTER_RELEASE_RUNTIME (packages.replay-recomputer-runtime, built from this tree).
//
//   T1 the batch is validated before anything is recomputed: unknown keys (an `installRoot`
//      included), a malformed id or hash, non-JSON, a non-object, an over-long line and too many
//      requests each refuse it;
//   T2 through the launcher, the executed FeeJuice class (the testnet capture) is recomputed and
//      answered with its class, its source and the read-only install it ran on; the right expected
//      artifact hash binds, a wrong one is refused by name, an unknown class is refused; answers
//      come back one per request, in order;
//   T3 a refused batch exits 2 and answers nothing;
//   T4 the script of a SOURCE CHECKOUT answers nothing (exit 3): it embeds no pin;
//   T5 the release's script run directly with AZTEC_RECOMPUTER_PIN set answers nothing (exit 3):
//      only a test build honours it;
//   T6 the release fetches come from the release output itself: an AZTEC_PINNED_RELEASE_FETCHES
//      naming another tree changes nothing;
//   T7 a recomputation that names no read-only install is refused, not answered;
//   T8 the input is BOUNDED: one byte past MAX_INPUT_BYTES (of spaces) stops the read and refuses
//      the batch; a blank line counts and is refused; an empty batch is refused; ids are answered
//      in lower case;
//   T9 reached through a SYMLINK to the release's script (as a unit may), the tool answers.
//
// --mutate: the unknown-key check removed (T1: a request naming `installRoot` is accepted); the
// install check removed (T7: a recomputation with no install is answered); the byte bound removed
// (T8: an over-long input is read whole); the blank-line check removed (T8: a blank line is
// accepted). Each must go RED.
//
// Mocks: T7 and its mutation inject a stand-in `contractClassFor` that returns a recomputation with
// no install, because the real release cannot produce one (it always runs on its pinned install);
// that is the defect the check guards against. Everything else runs the real release runtime.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MUTATE = process.argv.includes('--mutate');
const RELEASE = process.env.AZTEC_RECOMPUTER_RELEASE_RUNTIME;
const INSTALL = process.env.AZTEC_RECOMPUTER_INSTALL;
if (!RELEASE || !INSTALL) {
  console.log('verify_recompute_executed_classes: FAIL: run in the dev shell (AZTEC_RECOMPUTER_RELEASE_RUNTIME, AZTEC_RECOMPUTER_INSTALL unset)');
  process.exit(1);
}
const TOOL_REL = 'replay/tools/recompute_executed_classes.mjs';
const CLASS = JSON.parse(readFileSync(join(root, 'replay/fixtures/chain_contract_classes.json'), 'utf8'))
  .chains['aztec-testnet'].contracts.feeJuice.class;
const field = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'recompute-tool-'));

let assertions = 0;
let failures = 0;
const A = new Proxy(assert, { get: (t, k) => (...a) => { assertions++; return t[k](...a); } });
async function arm(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (err) {
    failures++; console.log(`FAIL ${name}\n     ${String(err?.message ?? err).split('\n').join('\n     ')}`);
  }
}
const cleanEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !k.startsWith('AZTEC_RECOMPUTER_') && k !== 'NODE_OPTIONS' && k !== 'NODE_PATH'));
const lines = (reqs) => reqs.map((r) => JSON.stringify(r)).join('\n') + '\n';
// The unit's command: the launcher, fixed arguments, the script inside the release output.
const viaUnitCommand = (input, env = {}) => spawnSync(join(RELEASE, 'bin', 'recompute-node'),
  ['--experimental-strip-types', join(RELEASE, TOOL_REL)],
  { input, encoding: 'utf8', env: { ...cleanEnv(), ...env }, timeout: 600000 });
const direct = (script, input, env = {}) => spawnSync(process.execPath, ['--experimental-strip-types', script],
  { input, encoding: 'utf8', env: { ...cleanEnv(), ...env }, timeout: 600000 });
const answers = (r) => r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

// A mutant copy of the tool, `needle` replaced (it must occur exactly once).
async function mutant(needle, replacement) {
  const src = readFileSync(join(root, TOOL_REL), 'utf8');
  if (src.split(needle).length !== 2) throw new Error(`the mutation site is not exactly once: ${needle}`);
  const p = join(mkdtempSync(join(scratch, 'mutant-')), 'tool.mjs');
  writeFileSync(p, src.replace(needle, replacement));
  return import(pathToFileURL(p).href);
}
const tool = await import(pathToFileURL(join(root, TOOL_REL)).href);
const OK = { executedClassId: CLASS.id };
const REFUSED_BATCHES = {
  'an installRoot key': [{ ...OK, installRoot: '/tmp/x' }],
  'a pinPath key': [{ ...OK, pinPath: '/tmp/pin.json' }],
  'a short id': [{ executedClassId: '0x1234' }],
  'an id without 0x': [{ executedClassId: CLASS.id.slice(2) }],
  'a malformed hash': [{ ...OK, expectedArtifactHash: 'latest' }],
  'an array': [[CLASS.id]],
  'null': [null],
};
// A stand-in for class_recomputation.ts: one recomputation that names no install.
const noInstall = { contractClassFor: async (id) => ({ contractClass: { id }, source: { kind: 'recomputed', classId: id, install: null } }) };

if (!MUTATE) {
  await arm('T1 a batch with an unknown key, a malformed field, non-JSON, a non-object, an over-long line or too many requests is refused', async () => {
    A.deepEqual(tool.parseRequests(lines([OK, { ...OK, expectedArtifactHash: CLASS.artifactHash }])).requests?.length, 2);
    for (const [what, reqs] of Object.entries(REFUSED_BATCHES)) {
      A.equal(typeof tool.parseRequests(lines(reqs)).problem, 'string', `${what} was accepted`);
    }
    A.match(tool.parseRequests('{not json}\n').problem, /not JSON/);
    A.match(tool.parseRequests(JSON.stringify({ executedClassId: CLASS.id, pad: 'x'.repeat(600) })).problem, /longer than/);
    A.match(tool.parseRequests(lines(Array(tool.MAX_REQUESTS + 1).fill(OK))).problem, /more than/);
  });

  await arm('T2 through the unit command, the executed FeeJuice class is recomputed and answered with its source and install; refusals are answers, in order', async () => {
    const reqs = [OK, { ...OK, expectedArtifactHash: CLASS.artifactHash },
      { ...OK, expectedArtifactHash: field(1) }, { executedClassId: field(2) }];
    const r = viaUnitCommand(lines(reqs));
    A.equal(r.status, 0, r.stderr.slice(0, 400));
    const got = answers(r);
    A.equal(got.length, 4, r.stdout);
    A.deepEqual(got.map((a) => a.executedClassId), reqs.map((q) => q.executedClassId));
    for (const a of got.slice(0, 2)) {
      A.equal(a.format, tool.RECOMPUTED_CLASS_FORMAT);
      A.equal(a.ok, true, JSON.stringify(a).slice(0, 400));
      A.equal(a.contractClass.id.toLowerCase(), CLASS.id.toLowerCase());
      A.equal(a.contractClass.artifactHash.toLowerCase(), CLASS.artifactHash.toLowerCase());
      A.equal(a.contractClass.privateFunctionsRoot.toLowerCase(), CLASS.privateFunctionsRoot.toLowerCase());
      A.equal(a.classSource.kind, 'recomputed');
      A.equal(a.classSource.install.storePath, INSTALL, 'not the pinned read-only install');
      A.match(a.classSource.install.narHash, /^sha256-/);
    }
    A.equal(got[2].ok, false);
    A.ok(got[2].attempts.some((t) => t.refusal === 'artifact-hash-mismatch'), JSON.stringify(got[2]).slice(0, 300));
    A.equal(got[3].ok, false);
    A.match(got[3].reason, /no pinned artifact recomputes to class/);
  });

  await arm('T3 a refused batch exits 2 and answers nothing', async () => {
    const r = viaUnitCommand(lines([OK, { ...OK, installRoot: '/tmp/x' }]));
    A.equal(r.status, 2, r.stderr);
    A.equal(r.stdout, '');
    A.match(r.stderr, /the batch is refused: line 2 names installRoot/);
  });

  await arm('T4 the script of a source checkout answers nothing (exit 3): it embeds no recomputer pin', async () => {
    const r = direct(join(root, TOOL_REL), lines([OK]));
    A.equal(r.status, 3, r.stderr.slice(0, 300));
    const [a] = answers(r);
    A.equal(a.ok, false);
    A.match(a.unavailable, /embeds no recomputer pin/);
  });

  await arm('T5 the release script run directly with AZTEC_RECOMPUTER_PIN set answers nothing (exit 3): only a test build honours it', async () => {
    const r = direct(join(RELEASE, TOOL_REL), lines([OK]), { AZTEC_RECOMPUTER_PIN: '/nix/store/forged-pin.json' });
    A.equal(r.status, 3, r.stderr.slice(0, 300));
    A.match(answers(r)[0].unavailable, /honoured only by a test build/);
  });

  await arm('T6 the release fetches come from the release output: AZTEC_PINNED_RELEASE_FETCHES naming another tree changes nothing', async () => {
    const r = direct(join(RELEASE, TOOL_REL), lines([OK]), { AZTEC_PINNED_RELEASE_FETCHES: join(scratch, 'absent') });
    A.equal(r.status, 0, r.stderr.slice(0, 300));
    A.equal(answers(r)[0].ok, true);
  });

  await arm('T7 a recomputation that names no read-only install is refused, not answered', async () => {
    const [a] = await tool.answerRequests([OK], { rec: noInstall, releases: [], recomputers: new Map() });
    A.equal(a.ok, false);
    A.match(a.reason, /names no read-only install/);
  });
  await arm('T8 the input is bounded, every line counts, a blank line or an empty batch is refused, ids are lower case', async () => {
    const huge = viaUnitCommand(' '.repeat(tool.MAX_INPUT_BYTES + 1));
    A.equal(huge.status, 2, huge.stderr);
    A.equal(huge.stdout, '');
    A.match(huge.stderr, new RegExp(`the input is longer than ${tool.MAX_INPUT_BYTES} bytes`));
    const blank = viaUnitCommand(`${JSON.stringify(OK)}\n   \n${JSON.stringify(OK)}\n`);
    A.equal(blank.status, 2, blank.stderr);
    A.equal(blank.stdout, '');
    A.match(blank.stderr, /line 2 is blank/);
    const empty = viaUnitCommand('');
    A.equal(empty.status, 2, empty.stderr);
    A.match(empty.stderr, /the batch is empty/);
    A.match(tool.parseRequests('\n').problem, /line 1 is blank/);
    A.match(tool.parseRequests(lines([OK, { executedClassId: '0x12' }])).problem, /^line 2:/);
    const upper = `0x${CLASS.id.slice(2).toUpperCase()}`;
    A.equal(tool.parseRequests(lines([{ executedClassId: upper }])).requests[0].executedClassId, upper.toLowerCase());
    // The bound itself, on a file of exactly the limit and one byte more.
    const f = join(scratch, 'bounded');
    writeFileSync(f, 'x'.repeat(tool.MAX_INPUT_BYTES));
    let fd = openSync(f, 'r');
    A.equal(tool.readBounded(fd).text?.length, tool.MAX_INPUT_BYTES);
    closeSync(fd);
    writeFileSync(f, 'x'.repeat(tool.MAX_INPUT_BYTES + 1));
    fd = openSync(f, 'r');
    A.match(tool.readBounded(fd).problem ?? '', /longer than/);
    closeSync(fd);
  });

  await arm('T9 reached through a symlink to the release script, the tool answers (it used to exit 0 with nothing)', async () => {
    const dir = join(scratch, 'linked', 'tools');
    mkdirSync(dir, { recursive: true });
    const link = join(dir, 'recompute_executed_classes.mjs');
    symlinkSync(join(RELEASE, TOOL_REL), link);
    const r = spawnSync(join(RELEASE, 'bin', 'recompute-node'), ['--experimental-strip-types', link],
      { input: lines([OK]), encoding: 'utf8', env: cleanEnv(), timeout: 600000 });
    A.equal(r.status, 0, r.stderr.slice(0, 300));
    const got = answers(r);
    A.equal(got.length, 1, 'one answer per request');
    A.equal(got[0].ok, true);
  });
} else {
  await arm('mutation: without the byte bound an over-long input is read whole (T8 goes RED)', async () => {
    const m = await mutant('    if (total > limit) return', '    if (false) return');
    const f = join(scratch, 'bounded-mutant');
    writeFileSync(f, 'x'.repeat(tool.MAX_INPUT_BYTES + 1));
    const fd = openSync(f, 'r');
    A.equal(m.readBounded(fd).text?.length, tool.MAX_INPUT_BYTES + 1);
    closeSync(fd);
  });
  await arm('mutation: without the blank-line check a blank line is accepted (T8 goes RED)', async () => {
    const m = await mutant("    if (line.trim() === '') return { problem: `${at} is blank` };\n", '');
    A.equal(typeof m.parseRequests(`${JSON.stringify(OK)}\n   \n`).problem, 'string', 'a blank line is still JSON-refused');
    A.doesNotMatch(m.parseRequests(`${JSON.stringify(OK)}\n   \n`).problem, /is blank/);
    A.match(tool.parseRequests(`${JSON.stringify(OK)}\n   \n`).problem, /line 2 is blank/);
  });
  await arm('mutation: without the unknown-key check a request naming installRoot is accepted (T1 goes RED)', async () => {
    const m = await mutant('    if (unknown.length > 0) return', '    if (unknown.length < 0) return');
    A.equal(m.parseRequests(lines(REFUSED_BATCHES['an installRoot key'])).requests?.length, 1);
    A.equal(typeof tool.parseRequests(lines(REFUSED_BATCHES['an installRoot key'])).problem, 'string');
  });
  await arm('mutation: without the install check a recomputation with no install is answered (T7 goes RED)', async () => {
    const m = await mutant('    if (!namesReadOnlyInstall(found.source)) {', '    if (false) {');
    const [a] = await m.answerRequests([OK], { rec: noInstall, releases: [], recomputers: new Map() });
    A.equal(a.ok, true);
  });
}

const label = `verify_recompute_executed_classes${MUTATE ? ' --mutate' : ''}`;
console.log(`${label}: ${assertions} assertion(s), ${failures} failure(s)`);
console.log(`${label}: ${failures === 0 && assertions > 0 ? 'PASS' : 'FAIL'}`);
process.exit(failures === 0 && assertions > 0 ? 0 : 1);
