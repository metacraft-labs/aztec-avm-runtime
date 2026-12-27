#!/usr/bin/env node
// An undeclared callee whose address is a SET_FF constant in a resolved contract's bytecode is
// discovered, a constant that is no contract costs no node question, and many constants cannot
// make one round ask the node more than MAX_DISCOVERED_PER_ROUND contracts.
//
// THE SUBJECT: testnet transaction 0x0b18421d… (block 111414), replay/fixtures/
// testnet_bytecode_constant_callee_tx.json. Its declared contract 0x0b07eb97… (class 0x06ccac3d…)
// runs as teardown and calls 0x120bf1fe…, which is a SET_FF immediate in that class's bytecode and
// in no seeded value and no calldata. Without the bytecode source the replay aborts on
// "Contract instance should be found if nullifier exists" (ModuleRefusedReplay); with it, it
// discovers 0x120bf1fe… and reproduces all 30 compared effects.
//
// ARMS (offline; A-D need no module, E needs $AVM_WASM_PATH):
//   A. a constant that IS an undeclared contract the AVM asked about: discovered, and the node is
//      asked about exactly that one address (getContract + getContractClass);
//   B. a constant that is NO contract the AVM asked about: nothing discovered, ZERO node questions;
//   C. 40 constants, all asked about, offered in DESCENDING order: one round asks about at most
//      MAX_DISCOVERED_PER_ROUND, the lowest addresses first, the rest are discovered by the
//      following rounds, and no address is asked twice;
//   D. the scan reads SET_FF immediates only: the same 32 bytes not after `2c ?? ?? ?? 00`, zero,
//      or at/above the field modulus are no candidate;
//   E. the real subject replays from its recording and discovers 0x120bf1fe…;
//   F. 9 constants whose nullifiers were asked about but which nobody deployed, all sorting before
//      1 deployed callee: the callee is still discovered, by round 3, and none of the 10 is asked
//      about twice (an undeployed match is remembered, so it does not take the bound every round);
//   G. a node that FAILS on round 1 and answers on round 2: the callee is found in round 2 (a
//      failed question is not remembered as "not deployed").
//
// MUTATION (--mutate): three copies of replay/src, each with one piece removed, under replay/ so
// imports resolve, removed afterwards. Each must fail the arm that names it:
//   no-bytecode-source -> A and E; no-bound -> C; no-sort -> C; every-window -> D;
//   no-unresolved-memory -> F; failure-remembered -> G.
//
// Usage: test_discovery_reads_bytecode_constants.mjs [--mutate]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_discovery_reads_bytecode_constants' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}

const FIXTURE = 'replay/fixtures/testnet_bytecode_constant_callee_tx.json';
const CALLEE = '0x120bf1fe8c548704113679844f28f54b787aafad438bd90f20654f8ffef65e83';

// Each mutation is one exact text, which must occur once; otherwise the mutant refuses to exist.
const MUTANTS = {
  'no-bytecode-source': {
    from: '    if (code !== undefined) for (const constant of bytecodeFieldConstants(code)) offer(constant);\n',
    to: '',
    mustFail: ['A', 'E'],
  },
  'no-bound': {
    from: '  matched.length = Math.min(matched.length, MAX_DISCOVERED_PER_ROUND);\n',
    to: '',
    mustFail: ['C'],
  },
  'no-sort': {
    from: '  matched.sort();\n',
    to: '',
    mustFail: ['C'],
  },
  'no-unresolved-memory': {
    from: '  for (const key of state.unresolved) already.add(key);\n',
    to: '',
    mustFail: ['F'],
  },
  'failure-remembered': {
    from: "    // The reason travels, for the same reason a refused hydration round keeps the module's\n",
    to: "    for (const a of matched) state.unresolved.add(a);\n    // The reason travels, for the same reason a refused hydration round keeps the module's\n",
    mustFail: ['G'],
  },
  'every-window': {
    from: '    if (packedBytecode[i - 5] !== SET_FF_OPCODE || packedBytecode[i - 1] !== FIELD_TAG) continue;\n',
    to: '',
    mustFail: ['D'],
  },
};

function makeCopy(mutation) {
  const tag = mutation ? `.mutant-${mutation}` : null;
  if (!tag) return { srcDir: join(root, 'replay/src'), tool: join(root, 'replay/tools/replay_settled_transaction.mjs'), cleanup() {} };
  const src = join(root, `replay/${tag}-src`);
  const tools = join(root, `replay/${tag}-tools`);
  rmSync(src, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), src, { recursive: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const file = join(src, 'replay_execution.ts');
  const text = readFileSync(file, 'utf8');
  const { from, to } = MUTANTS[mutation];
  if (text.split(from).length !== 2) throw new Error(`mutation ${mutation}: its text is not exactly once in ${file}`);
  writeFileSync(file, text.replace(from, to));
  for (const f of readdirSync(tools)) {
    if (!/\.(mjs|ts)$/.test(f)) continue;
    const p = join(tools, f);
    writeFileSync(p, readFileSync(p, 'utf8').replaceAll("'../src/", `'../${tag}-src/`));
  }
  return {
    srcDir: src,
    tool: join(tools, 'replay_settled_transaction.mjs'),
    cleanup() { rmSync(src, { recursive: true, force: true }); rmSync(tools, { recursive: true, force: true }); },
  };
}

// ---- the offline arms ----------------------------------------------------------------------

const FIELD_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
const hex32 = (v) => v.toString(16).padStart(64, '0');
// A SET_FF instruction: opcode 0x2c, addressing mode, destination u16, tag FIELD (0), 32 bytes.
const setFF = (value, dst = 0x45) => Buffer.from(`2c00${dst.toString(16).padStart(4, '0')}00${hex32(value)}`, 'hex');
// A plausible address: below the modulus, non-zero, deterministic.
const address = (i) => (BigInt(`0x0${'1f'.repeat(31)}`) * BigInt(i + 7)) % FIELD_MODULUS;

async function offlineArms(srcDir) {
  const ex = await import(pathToFileURL(join(srcDir, 'replay_execution.ts')).href);
  // Resolved from replay/, whose install it is; verification/ has none of its own.
  const { MerkleTreeId } = await import(pathToFileURL(
    createRequire(join(root, 'replay/package.json')).resolve('@aztec-labs/stdlib/trees')).href);
  const results = {};
  const bound = ex.MAX_DISCOVERED_PER_ROUND;

  // A node that serves exactly the addresses in `deployed`, and counts every question.
  const stubNode = (deployed) => {
    const asked = [];
    return {
      asked,
      client: {
        url: 'stub:',
        async getContract(addr) {
          asked.push(['getContract', addr.toString().toLowerCase()]);
          const a = addr.toString().toLowerCase();
          if (!deployed.has(a)) return undefined;
          const id = { toString: () => `0x${'aa'.repeat(32)}` };
          return { address: addr, currentContractClassId: id, originalContractClassId: id };
        },
        async getContractClass(id) {
          asked.push(['getContractClass', id.toString()]);
          return { id, packedBytecode: Buffer.from([0x01]) };
        },
      },
    };
  };
  const settledWith = (bytecode) => ({
    txHash: '0xtest',
    contracts: [{ address: `0x${'0b'.repeat(32)}`, resolvedAsOf: 'latest', resolved: true, contractClass: { packedBytecode: bytecode } }],
    tx: { getPublicCallRequestsWithCalldata: () => [], getTeardownPublicCallRequestWithCalldata: () => undefined },
  });
  const emptySeed = () => ({ nullifiers: new Map(), publicData: new Map(), contracts: new Map() });
  const askAbout = async (addrs) => Promise.all(addrs.map(async (a) => ({
    treeId: MerkleTreeId.NULLIFIER_TREE,
    value: (await ex.deploymentNullifier(`0x${hex32(a)}`)).toString(),
    alreadyPresent: false,
  })));
  const filler = Buffer.alloc(37, 0x11);

  // A
  {
    const callee = address(1);
    const node = stubNode(new Set([`0x${hex32(callee)}`]));
    const r = await ex.discoverContractsFromSeed(node.client, settledWith(Buffer.concat([filler, setFF(callee), filler])),
      emptySeed(), await askAbout([callee]));
    results.A = r.added === 1 && r.addresses[0]?.toLowerCase() === `0x${hex32(callee)}`
      && node.asked.length === 2 && node.asked[0][1] === `0x${hex32(callee)}`;
    results.Adetail = `added ${r.added}, node questions ${node.asked.length}`;
  }
  // B
  {
    const notAContract = address(2);
    const node = stubNode(new Set());
    const r = await ex.discoverContractsFromSeed(node.client, settledWith(Buffer.concat([filler, setFF(notAContract), filler])),
      emptySeed(), await askAbout([address(3)]));
    results.B = r.added === 0 && node.asked.length === 0;
    results.Bdetail = `added ${r.added}, node questions ${node.asked.length}`;
  }
  // C
  {
    const many = Array.from({ length: 40 }, (_, i) => address(100 + i));
    const node = stubNode(new Set(many.map((a) => `0x${hex32(a)}`)));
    const descending = [...many].sort((x, y) => (x < y ? 1 : x > y ? -1 : 0));
    const settled = settledWith(Buffer.concat(descending.map((a, i) => setFF(a, i))));
    const lowest = [...many].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).slice(0, bound).map((a) => `0x${hex32(a)}`);
    const seed = emptySeed();
    const queries = await askAbout(many);
    const perRound = [];
    for (let round = 0; round < 10; round++) {
      const before = node.asked.length;
      const r = await ex.discoverContractsFromSeed(node.client, settled, seed, queries);
      perRound.push(node.asked.length - before);
      if (r.added === 0) break;
    }
    const contractsAsked = node.asked.filter(([m]) => m === 'getContract').map(([, a]) => a);
    const firstRound = contractsAsked.slice(0, bound);
    const lowestFirst = firstRound.length === lowest.length && firstRound.every((a, i) => a === lowest[i]);
    results.C = perRound.every((n) => n <= 2 * bound) && seed.contracts.size === 40
      && new Set(contractsAsked).size === contractsAsked.length && lowestFirst;
    results.Cdetail = `bound ${bound}; node questions per round ${perRound.join('/')}; discovered ${seed.contracts.size}; round 1 the lowest ${bound}: ${lowestFirst}`;
  }
  // F
  {
    const all = Array.from({ length: 10 }, (_, i) => address(300 + i)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    const callee = all[9];
    const node = stubNode(new Set([`0x${hex32(callee)}`]));
    const settled = settledWith(Buffer.concat(all.map((a, i) => setFF(a, i))));
    const seed = emptySeed();
    const queries = await askAbout(all);
    let foundIn = null;
    for (let round = 1; round <= 6 && foundIn === null; round++) {
      await ex.discoverContractsFromSeed(node.client, settled, seed, queries);
      if (seed.contracts.has(`0x${hex32(callee)}`)) foundIn = round;
    }
    const contractsAsked = node.asked.filter(([m]) => m === 'getContract').map(([, a]) => a);
    results.F = foundIn !== null && foundIn <= 3 && new Set(contractsAsked).size === contractsAsked.length;
    results.Fdetail = `callee found in round ${foundIn}; getContract asked ${contractsAsked.length}, distinct ${new Set(contractsAsked).size}`;
  }
  // D
  {
    const v = address(9);
    const bytes = Buffer.concat([
      setFF(v),
      Buffer.from(`2b0000450${'0'}${hex32(address(10))}`, 'hex'), // opcode SET_128 (0x2b), not SET_FF
      Buffer.from(`2c00004501${hex32(address(11))}`, 'hex'), // tag 1, not FIELD
      setFF(0n),
      Buffer.from(`2c0000450${'0'}${hex32(FIELD_MODULUS)}`, 'hex'),
      filler,
    ]);
    const got = ex.bytecodeFieldConstants(bytes);
    results.D = got.length === 1 && got[0] === `0x${hex32(v)}`;
    results.Ddetail = `constants ${got.length}`;
  }
  // G
  {
    const callee = address(400);
    const served = stubNode(new Set([`0x${hex32(callee)}`]));
    let calls = 0;
    const flaky = { url: 'stub:', async getContract(addr, ...rest) {
      calls += 1;
      if (calls === 1) throw new Error('stub: the node is unreachable this round');
      return served.client.getContract(addr, ...rest);
    }, getContractClass: (id) => served.client.getContractClass(id) };
    const settled = settledWith(Buffer.concat([filler, setFF(callee), filler]));
    const seed = emptySeed();
    const queries = await askAbout([callee]);
    const r1 = await ex.discoverContractsFromSeed(flaky, settled, seed, queries);
    const r2 = await ex.discoverContractsFromSeed(flaky, settled, seed, queries);
    results.G = r1.added === 0 && r1.unreachable !== undefined && r2.added === 1;
    results.Gdetail = `round 1 added ${r1.added} (unreachable: ${r1.unreachable !== undefined}), round 2 added ${r2.added}`;
  }
  return results;
}

// ---- the real subject ------------------------------------------------------------------------

function armE(tool) {
  const r = spawnSync(process.execPath, ['--experimental-wasm-exnref', tool, '--fixture', join(root, FIXTURE), '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* reported below */ }
  const discovered = (report?.hydration ?? report?.roundsDetail ?? []).flatMap?.((x) => x.discoveredContracts ?? []) ?? [];
  const sawCallee = r.stderr.includes(`DISCOVERED 1 undeclared callee(s): ${CALLEE}`) || discovered.includes(CALLEE);
  const ok = r.status === 0 && report?.verdict?.reproduced === true && report?.verdict?.mismatched === 0 && sawCallee;
  const refusedAsBefore = /Contract instance should be found if nullifier exists/.test(r.stderr + r.stdout);
  return { ok, detail: `exit ${r.status}, reproduced ${report?.verdict?.reproduced}, matched ${report?.verdict?.matched}, callee ${sawCallee ? 'found' : 'not found'}${refusedAsBefore ? ', refused: instance should be found' : ''}`, refusedAsBefore };
}

let failed = 0;
const line = (ok, what, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failed += 1;
};

if (!mutate) {
  const copy = makeCopy(null);
  const a = await offlineArms(copy.srcDir);
  line(a.A, 'A: a SET_FF constant that is an undeclared, asked-about contract is discovered, asking only about it', a.Adetail);
  line(a.B, 'B: a constant that is no asked-about contract costs zero node questions', a.Bdetail);
  line(a.C, 'C: 40 asked-about constants: each round asks about at most the bound, all are found, none twice', a.Cdetail);
  line(a.D, 'D: only SET_FF field immediates, non-zero and below the modulus, are candidates', a.Ddetail);
  const e = armE(copy.tool);
  line(e.ok, 'E: testnet 0x0b18421d replays from its recording and discovers 0x120bf1fe', e.detail);
  line(a.G, 'G: a node that fails on round 1 is asked again on round 2, and the callee is found', a.Gdetail);
  line(a.F, 'F: 9 asked-about but undeployed constants before a deployed callee: it is found by round 3, nothing asked twice', a.Fdetail);
} else {
  for (const [mutation, { mustFail }] of Object.entries(MUTANTS)) {
    let copy = null;
    try {
      copy = makeCopy(mutation);
      const a = await offlineArms(copy.srcDir);
      for (const arm of mustFail) {
        if (arm === 'E') {
          const e = armE(copy.tool);
          line(!e.ok && e.refusedAsBefore, `${mutation}: E fails, refused "Contract instance should be found if nullifier exists"`, e.detail);
        } else {
          line(a[arm] === false, `${mutation}: ${arm} fails`, a[`${arm}detail`]);
        }
      }
    } finally {
      // The copy's directories are removed even when making it failed half-way.
      (copy ?? { cleanup() {
        rmSync(join(root, `replay/.mutant-${mutation}-src`), { recursive: true, force: true });
        rmSync(join(root, `replay/.mutant-${mutation}-tools`), { recursive: true, force: true });
      } }).cleanup();
    }
  }
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
