#!/usr/bin/env node
// An upgraded contract replays: its update record in the ContractInstanceRegistry is seeded, the
// AVM reads the class in effect from it at the block's timestamp, and a contract that was never
// upgraded costs no extra node question.
//
// THE SUBJECT: mainnet transaction 0x054f7cc5… (block 107418), replay/fixtures/
// mainnet_upgraded_contract_class_tx.json. It calls 0x1478d067…, whose class was upgraded from
// 0x29801331… (original) to 0x12484de6… (current). Before the repair the AVM aborted with "Current
// class id does not match expected class id" after 2 rounds and 0 queries: with the record unseeded
// its hash leaf reads zero, which means "never upgraded", so the AVM expected the original class.
// The record at the parent: class before 0 (falls back to the original), class after 0x12484de6…,
// change at timestamp 1796310275; the block's timestamp is 1798317779.
//
// ARMS (A-C need $AVM_WASM_PATH; D-E are offline):
//   A. the recording replays and every published effect matches;
//  A2. the record is read at the PARENT: the settling block's answers for its leaves rewritten to a
//      record that would refuse, the parent's left as recorded, it still replays;
//   B. the upgrade takes effect EXACTLY at the block (its timestamp of change rewritten to the block's
//      timestamp): it replays, the AVM using the class after; control B0: one second later the AVM
//      uses the class before (0, so the original) and refuses, naming the original as expected;
//   C. a further upgrade is SCHEDULED and not in effect yet (class before = the current class, class
//      after = a third class, change one second after the block): it replays, the AVM using the class
//      before; control C0: the same record in effect at the block refuses, naming that third class
//      as the one it expected, so the refusal can only come from the record's class after;
//   D. a DISCOVERED upgraded contract (in the seed, not declared) gets its 4 leaves asked about, at
//      the parent, exactly the slots upstream derives, and a second call asks nothing more;
//   E. a declared or discovered contract that was never upgraded asks the node nothing;
//   F. a leaf an earlier transaction in the block wrote is taken from the block's overlay, not
//      asked of the node at the parent.
// The rewritten records are encoded and hashed by upstream's own DelayedPublicMutableValuesWithHash,
// in a copy of the recording in a fresh temporary directory, removed afterwards.
//
// MUTATION (--mutate): copies of replay/src with one piece removed, under replay/ so imports
// resolve, removed afterwards. Each must fail the arms that name it:
//   no-update-records -> A (refused with the class-id text); declared-only -> D;
//   every-contract -> E; no-overlay -> F; settling-block -> A2.
//
// Usage: test_upgraded_contract_class.mjs [--mutate]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_upgraded_contract_class' + (mutate ? ' --mutate' : '');
const modulePath = process.env.AVM_WASM_PATH;
if (!modulePath || !existsSync(modulePath)) {
  console.error(`${name}: cannot run: AVM_WASM_PATH names no module (${modulePath ?? 'unset'}).`);
  process.exit(2);
}

const FIXTURE = 'replay/fixtures/mainnet_upgraded_contract_class_tx.json';
const UPGRADED = '0x1478d06759c62f151751aa08e2ce8950dd49e9891c40b9a93774a4686000e8fc';
// The module's sentence names the ids when it has them ("Current class id: 0x… does not match
// expected class id: 0x…") and not when the record was never seeded.
const CLASS_ID_REFUSAL = /Current class id(?:: 0x[0-9a-f]+)? does not match expected class id/;

// Resolved from replay/, whose install it is; verification/ has none of its own.
const replayRequire = createRequire(join(root, 'replay/package.json'));
const { setPublicDataConsistently } = await import(pathToFileURL(join(root, 'verification/_provable_state.mjs')).href);
const upstream = (m) => import(pathToFileURL(replayRequire.resolve(m)).href);
const { DelayedPublicMutableValuesWithHash, ScheduledValueChange, ScheduledDelayChange } =
  await upstream('@aztec-labs/stdlib/delayed-public-mutable');
const { computePublicDataTreeLeafSlot } = await upstream('@aztec-labs/stdlib/hash');
const { ProtocolContractAddress } = await upstream('@aztec-labs/protocol-contracts');
const { Fr } = await upstream('@aztec-labs/foundation/curves/bn254');
const { AztecAddress } = await upstream('@aztec-labs/stdlib/aztec-address');

// Each mutation is one exact text, which must occur once; otherwise the mutant refuses to exist.
const MUTANTS = {
  'no-update-records': {
    from: '    const updateRecords = await seedContractUpdateRecords(source, parent, settled, seed, view);\n',
    to: '    const updateRecords = { added: 0, seeded: [], skipped: [] };\n',
    mustFail: ['A'],
  },
  'declared-only': {
    from: '  for (const contract of [...settled.contracts, ...seed.contracts.values()]) {\n    const instance = contract.instance;\n',
    to: '  for (const contract of settled.contracts) {\n    const instance = contract.instance;\n',
    mustFail: ['D'],
  },
  'no-overlay': {
    from: '  return answerQueries(source, parent, queries, seed,\n    { nullifiers: new Set<string>(), slots: new Set<string>() }, view);\n',
    to: '  return answerQueries(source, parent, queries, seed,\n    { nullifiers: new Set<string>(), slots: new Set<string>() }, undefined);\n',
    mustFail: ['F'],
  },
  'settling-block': {
    from: '    const updateRecords = await seedContractUpdateRecords(source, parent, settled, seed, view);\n',
    to: '    const updateRecords = await seedContractUpdateRecords(source, BlockNumber(settled.l2BlockNumber), settled, seed, view);\n',
    mustFail: ['A2'],
  },
  'every-contract': {
    from: '    if (instance === undefined || instance.currentContractClassId.equals(instance.originalContractClassId)) continue;\n',
    to: '    if (instance === undefined) continue;\n',
    mustFail: ['E'],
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

// ---- the update record ---------------------------------------------------------------------------

/** The 4 leaf slots (3 values, then the hash) of `address`'s update record, as upstream derives them. */
async function updateLeaves(address) {
  const { delayedPublicMutableSlot, delayedPublicMutableHashSlot } =
    await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(AztecAddress.fromStringUnsafe(address));
  const storage = [0, 1, 2].map((i) => delayedPublicMutableSlot.add(new Fr(i))).concat([delayedPublicMutableHashSlot]);
  const leaves = [];
  for (const slot of storage) {
    leaves.push((await computePublicDataTreeLeafSlot(ProtocolContractAddress.ContractInstanceRegistry, slot)).toString().toLowerCase());
  }
  return { storage, leaves };
}

/**
 * A copy of the recording whose update record for UPGRADED is (pre, post, timestampOfChange),
 * encoded and hashed by upstream. Returns its path; the caller removes `dir`.
 */
async function rewrittenRecording(dir, label, pre, post, timestampOfChange, onlyBlock = undefined) {
  const fixture = JSON.parse(readFileSync(join(root, FIXTURE), 'utf8'));
  const { storage, leaves } = await updateLeaves(UPGRADED);
  const record = new DelayedPublicMutableValuesWithHash(
    new ScheduledValueChange([Fr.fromHexString(pre)], [Fr.fromHexString(post)], BigInt(timestampOfChange)),
    ScheduledDelayChange.empty(),
  );
  const written = new Map();
  await record.writeToTree(storage[0], async (slot, value) => { written.set(slot.toString(), value.toString()); });
  // Each leaf is answered at the parent and at the settling block (the wrong-block control asks at
  // the second); both are rewritten, so no transaction earlier in the block changed the record,
  // unless `onlyBlock` names the one block whose answers are rewritten. CONSISTENTLY: the replay
  // proves every answer against its block's header root, so each rewrite also moves that root and
  // the other witnesses' paths (verification/_provable_state.mjs), as a chain holding this record
  // would have them.
  const atParent = new Set();
  for (const [i, leaf] of leaves.entries()) {
    const value = written.get(storage[i].toString());
    if (value === undefined) throw new Error(`upstream wrote no value at storage slot ${i}`);
    for (const call of fixture.calls) {
      if (call.method === 'aztec_getPublicDataWitness' && String(call.params[1]).toLowerCase() === leaf
        && Number(call.params[0]) === 107417) atParent.add(leaf);
    }
    for (const block of [107417, 107418]) {
      if (onlyBlock !== undefined && block !== onlyBlock) continue;
      await setPublicDataConsistently(fixture.calls, block, leaf, value);
    }
  }
  if (atParent.size !== 4) throw new Error(`expected the recording to answer the 4 update leaves at the parent, found ${atParent.size}`);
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
  const refusedClassId = CLASS_ID_REFUSAL.test(r.stderr + r.stdout);
  // The module prints an id without its leading zeros, so ids are compared as numbers.
  const expected = (r.stderr + r.stdout).match(/does not match expected class id: (0x[0-9a-f]+)/)?.[1];
  const expectedOriginal = expected !== undefined && BigInt(expected) === BigInt(ORIGINAL);
  const expectedThird = expected !== undefined && BigInt(expected) === BigInt(THIRD);
  return { ok, refusedClassId, expectedOriginal, expectedThird, detail: `exit ${r.status}, rounds ${report?.rounds}, matched ${report?.verdict?.matched}`
    + `${refusedClassId ? ', refused: class id does not match' : ''}`
    + `${r.status !== 0 ? `, said: ${(r.stderr.match(/The module said[^\n]{0,300}/) ?? [r.stderr.slice(-300)])[0]}` : ''}` };
}

// ---- the offline arms ----------------------------------------------------------------------------

async function offlineArms(srcDir) {
  const ex = await import(pathToFileURL(join(srcDir, 'replay_execution.ts')).href);
  const results = {};
  const PARENT = 107417;
  // A node that answers every public-data question with "empty" and records it.
  const stubSource = () => {
    const asked = [];
    return {
      asked,
      async getPublicDataWitness(block, slot) { asked.push([Number(block), slot.toString().toLowerCase()]); return undefined; },
    };
  };
  const classId = (hex) => Fr.fromHexString(hex);
  const contract = (address, current, original) => ({
    address, resolved: true, resolvedAsOf: 107418,
    instance: { address: AztecAddress.fromStringUnsafe(address), currentContractClassId: classId(current), originalContractClassId: classId(original) },
  });
  const UPGRADED_CURRENT = '0x12484de614598379501c857f038824ff9b6c41365f60b7e2bff84ce6f81339a7';
  const UPGRADED_ORIGINAL = '0x298013317ed31f54bb6acf265f63a2ad1f25db1f3c3ba769d77a69d5eca9bb55';
  const PLAIN = `0x${'0c'.repeat(32)}`;
  const emptySeed = () => ({ nullifiers: new Map(), publicData: new Map(), contracts: new Map(), seeded: [], skipped: [] });

  // D: discovered, upgraded.
  {
    const source = stubSource();
    const seed = emptySeed();
    seed.contracts.set(UPGRADED, contract(UPGRADED, UPGRADED_CURRENT, UPGRADED_ORIGINAL));
    const settled = { txHash: '0xtest', l2BlockNumber: 107418, contracts: [] };
    await ex.seedContractUpdateRecords(source, PARENT, settled, seed, undefined);
    const first = source.asked.length;
    await ex.seedContractUpdateRecords(source, PARENT, settled, seed, undefined);
    const { leaves } = await updateLeaves(UPGRADED);
    const askedSlots = source.asked.map(([, slot]) => slot).sort();
    results.D = first === 4 && source.asked.length === 4 && source.asked.every(([block]) => block === PARENT)
      && JSON.stringify(askedSlots) === JSON.stringify([...leaves].sort());
    results.Ddetail = `first call ${first} question(s), after a second ${source.asked.length}`;
  }
  // E: never upgraded, declared and discovered.
  {
    const source = stubSource();
    const seed = emptySeed();
    seed.contracts.set(PLAIN, contract(PLAIN, UPGRADED_ORIGINAL, UPGRADED_ORIGINAL));
    const settled = { txHash: '0xtest', l2BlockNumber: 107418, contracts: [contract(`0x${'0d'.repeat(32)}`, UPGRADED_CURRENT, UPGRADED_CURRENT)] };
    const added = await ex.seedContractUpdateRecords(source, PARENT, settled, seed, undefined);
    results.E = source.asked.length === 0 && added.added === 0;
    results.Edetail = `${source.asked.length} question(s)`;
  }
  // F: a predecessor in the block wrote one leaf of the record.
  {
    const source = stubSource();
    const seed = emptySeed();
    const { leaves } = await updateLeaves(UPGRADED);
    const written = `0x${'00'.repeat(31)}05`;
    const view = {
      readPublicData: (slot) => (slot === leaves[3] ? { from: 'overlay', value: written, fromTxIndex: 0 } : undefined),
      nullifierExists: () => undefined,
    };
    const settled = { txHash: '0xtest', l2BlockNumber: 107418, contracts: [contract(UPGRADED, UPGRADED_CURRENT, UPGRADED_ORIGINAL)] };
    await ex.seedContractUpdateRecords(source, PARENT, settled, seed, view);
    const fromOverlay = seed.publicData.get(leaves[3])?.value?.toString();
    results.F = source.asked.length === 3 && !source.asked.some(([, slot]) => slot === leaves[3])
      && BigInt(fromOverlay ?? -1) === 5n;
    results.Fdetail = `${source.asked.length} node question(s), hash leaf ${fromOverlay ?? 'unseeded'}`;
  }
  return results;
}

let failed = 0;
const line = (ok, what, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failed += 1;
};

const BLOCK_TIMESTAMP = 1798317779;
const CURRENT = '0x12484de614598379501c857f038824ff9b6c41365f60b7e2bff84ce6f81339a7';
const ORIGINAL = '0x298013317ed31f54bb6acf265f63a2ad1f25db1f3c3ba769d77a69d5eca9bb55';
const ZERO = `0x${'00'.repeat(32)}`;
// A class id no contract has: only the record's class after can make the AVM expect it.
const THIRD = `0x${'0a'.repeat(32)}`;

if (!mutate) {
  const copy = makeCopy(null);
  const dir = mkdtempSync(join(tmpdir(), 'upgraded-class-'));
  try {
    const a = replay(copy.tool, join(root, FIXTURE));
    line(a.ok, 'A: mainnet 0x054f7cc5 replays from its recording, every effect matching', a.detail);

    const parentOnly = replay(copy.tool, await rewrittenRecording(dir, 'parent-only', ZERO, CURRENT, BLOCK_TIMESTAMP + 1, 107418));
    line(parentOnly.ok, 'A2: the record is read at the parent (the settling block\'s answers would refuse)', parentOnly.detail);

    const atBlock = replay(copy.tool, await rewrittenRecording(dir, 'at-block', ZERO, CURRENT, BLOCK_TIMESTAMP));
    line(atBlock.ok, 'B: an upgrade taking effect exactly at the block\'s timestamp replays (the class after)', atBlock.detail);
    const justAfter = replay(copy.tool, await rewrittenRecording(dir, 'just-after', ZERO, CURRENT, BLOCK_TIMESTAMP + 1));
    line(!justAfter.ok && justAfter.expectedOriginal,
      'B0 (control): the same upgrade one second after the block refuses, the AVM expecting the original class',
      justAfter.detail);

    const scheduled = replay(copy.tool, await rewrittenRecording(dir, 'scheduled', CURRENT, THIRD, BLOCK_TIMESTAMP + 1));
    line(scheduled.ok, 'C: a further upgrade scheduled after the block replays (the class before)', scheduled.detail);
    const inEffect = replay(copy.tool, await rewrittenRecording(dir, 'in-effect', CURRENT, THIRD, BLOCK_TIMESTAMP));
    line(!inEffect.ok && inEffect.expectedThird,
      'C0 (control): the same record in effect at the block refuses, the AVM expecting its class after (a third class)',
      inEffect.detail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const o = await offlineArms(copy.srcDir);
  line(o.D, 'D: a discovered upgraded contract has its 4 update leaves asked about at the parent, once', o.Ddetail);
  line(o.E, 'E: contracts that were never upgraded cost no node question', o.Edetail);
  line(o.F, 'F: a leaf a predecessor in the block wrote comes from the overlay, not the node', o.Fdetail);
} else {
  for (const [mutation, { mustFail }] of Object.entries(MUTANTS)) {
    let copy = null;
    try {
      copy = makeCopy(mutation);
      const o = await offlineArms(copy.srcDir);
      for (const arm of mustFail) {
        if (arm === 'A') {
          const a = replay(copy.tool, join(root, FIXTURE));
          line(!a.ok && a.refusedClassId, `${mutation}: A fails, refused with the class-id text`, a.detail);
        } else if (arm === 'A2') {
          const dir = mkdtempSync(join(tmpdir(), 'upgraded-class-'));
          try {
            const a2 = replay(copy.tool, await rewrittenRecording(dir, 'parent-only', ZERO, CURRENT, BLOCK_TIMESTAMP + 1, 107418));
            line(!a2.ok && a2.refusedClassId, `${mutation}: A2 fails, refused with the class-id text`, a2.detail);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        } else {
          line(o[arm] === false, `${mutation}: ${arm} fails`, o[`${arm}detail`]);
        }
      }
    } finally {
      (copy ?? { cleanup() {
        rmSync(join(root, `replay/.mutant-${mutation}-src`), { recursive: true, force: true });
        rmSync(join(root, `replay/.mutant-${mutation}-tools`), { recursive: true, force: true });
      } }).cleanup();
    }
  }
}
console.log(`${name}: ${failed === 0 ? 'PASS' : `FAIL (${failed})`}`);
process.exit(failed === 0 ? 0 : 1);
