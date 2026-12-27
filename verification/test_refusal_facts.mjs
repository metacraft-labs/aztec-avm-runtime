// test_refusal_facts — a replay that refuses AFTER resolving its contracts says which classes they
// were, pinned to the settling block (Chain-Data-Ingestion §2, a refused row's `contracts[]`).
//
// The driver prints one stderr line, `replay: refusal-facts {...}`, before it rethrows: the
// transaction's resolved contracts with their class ids and the block each was resolved as of. A
// consumer (blocktracer's lib/replay.mjs) records them on the refused row. A refusal before the
// contracts were resolved prints nothing, and the row then records none.
//
// ARMS
//   F1  unit: refusalFactsOf keeps every contract that has a class id, with its resolvedAsOf, and
//       drops one without;
//   F2  the real driver over L7's bridge-claim fixture edited so the node places the message at
//       i+1 (N2): it refuses L1ToL2MessageNotConfirmed as before, and prints EXACTLY ONE facts
//       line whose contracts are non-empty, each with a class id and resolved as of the
//       transaction's settling block;
//   F3  the same fixture with the settling block's data answered null: the driver refuses in the
//       fetch stage, before any contract is resolved, and prints NO facts line.
//
// MUTATION (--mutate): a driver whose catch does not print the facts line; F2 must go RED.
//
// No mocks: the real driver and module over a live-captured fixture; the edits are to the
// recorded node answers, as test_l7_negative_controls.mjs makes them.
//
// Run: AVM_WASM_PATH=<module with the overlay> node verification/test_refusal_facts.mjs [--mutate]

import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { counter, editedFixture, makeMutant, replayFixture, scratch } from './lib_replay_fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const NAME = mutate ? 'test_refusal_facts --mutate' : 'test_refusal_facts';
const overlay = process.env.AVM_WASM_PATH;
if (!overlay) {
  console.log(`${NAME}: AVM_WASM_PATH names no module`);
  process.exit(2);
}
const FIXTURE = join(root, 'replay/fixtures/testnet_l1_to_l2_claim_tx.json');
const WITNESS = 'aztec_getL1ToL2MessageMembershipWitness';
const PREFIX = 'replay: refusal-facts ';
const factsLines = (stderr) => stderr.split('\n').filter((l) => l.startsWith(PREFIX))
  .map((l) => JSON.parse(l.slice(PREFIX.length)));
const N2 = (fx) => {
  const c = fx.calls.filter((x) => x.method === WITNESS && x.result !== null);
  if (c.length !== 1) throw new Error(`expected one confirmed witness, found ${c.length}`);
  c[0].result = [String(BigInt(c[0].result[0]) + 1n), ...c[0].result.slice(1)];
};
// The SETTLING block's header, which the fetch stage reads; the parent's (added for the root check,
// listed in provenance.supplementedCalls) is left as it is.
const NO_BLOCK = (fx) => {
  const added = new Set((fx.provenance.supplementedCalls ?? []).map((x) => `${x.method}${JSON.stringify(x.params)}`));
  const c = fx.calls.filter((x) => x.method === 'aztec_getBlockData' && !added.has(`${x.method}${JSON.stringify(x.params)}`));
  if (c.length !== 1) throw new Error(`expected one settling-block getBlockData call, found ${c.length}`);
  c[0].result = null;
};

const t = counter();
const tmp = scratch('refusal-facts-');
const cleanups = [tmp.cleanup];
try {
  const n2 = editedFixture(FIXTURE, join(tmp.dir, 'n2.json'), N2);
  if (!mutate) {
    const { refusalFactsOf, REFUSAL_FACTS_FORMAT } = await import(pathToFileURL(join(root, 'replay/tools/capture_outputs.mjs')).href);
    const f = refusalFactsOf({ txHash: '0x1', l2BlockNumber: 7, contracts: [
      { address: '0xa', contractClassId: '0xc', originalContractClassId: '0xc', resolvedAsOf: 7 },
      { address: '0xb', contractClassId: undefined, resolvedAsOf: 7 }] });
    t.check(f.format === REFUSAL_FACTS_FORMAT && f.l2BlockNumber === 7 && f.contracts.length === 1
      && f.contracts[0].resolvedAsOf === 7 && f.contracts[0].contractClassId === '0xc',
    'F1: the facts keep each contract with a class id, with the block it was resolved as of');

    const r = replayFixture(root, { fixturePath: n2, modulePath: overlay });
    t.check(r.report === null && r.refusal === 'L1ToL2MessageNotConfirmed' && r.reason === 'index-mismatch',
      'F2: the driver still refuses as before (L1ToL2MessageNotConfirmed, index-mismatch)', `refusal ${r.refusal} (${r.reason})`);
    const lines = factsLines(r.stderr);
    t.check(lines.length === 1, 'F2: …and prints exactly one refusal-facts line', `${lines.length} line(s)`);
    const facts = lines[0] ?? { contracts: [] };
    t.check(facts.contracts.length > 0 && Number.isInteger(facts.l2BlockNumber), 'F2: …naming the transaction\'s contracts and block');
    t.check(facts.contracts.every((c) => typeof c.contractClassId === 'string' && c.resolvedAsOf === facts.l2BlockNumber),
      'F2: …each with its class id, resolved as of the settling block', JSON.stringify(facts.contracts));

    const nb = replayFixture(root, { fixturePath: editedFixture(FIXTURE, join(tmp.dir, 'nb.json'), NO_BLOCK), modulePath: overlay });
    t.check(nb.report === null && nb.refusal === 'SettlingBlockUnavailable',
      'F3: a refusal in the fetch stage, before any contract is resolved', `refusal ${nb.refusal}`);
    t.check(factsLines(nb.stderr).length === 0, 'F3: …prints no refusal-facts line');
  } else {
    const m = makeMutant(root, [{ file: 'tools/replay_settled_transaction.mjs',
      from: '  console.error(`${REFUSAL_FACTS_PREFIX}${JSON.stringify(refusalFactsOf(settled))}`);',
      to: '  // MUTANT: no refusal facts' }], 'refusal-facts-mutant');
    cleanups.push(m.cleanup);
    const r = replayFixture(root, { tool: m.tool, fixturePath: n2, modulePath: overlay });
    t.check(r.refusal === 'L1ToL2MessageNotConfirmed' && factsLines(r.stderr).length === 0,
      'mutation: a driver that does not print the facts refuses with none, so F2 goes RED');
  }
} finally {
  for (const c of cleanups.reverse()) c();
}

console.log(`${NAME}: ${t.passed + t.failed} assertion(s), ${t.failed} failure(s)`);
process.exit(t.failed === 0 ? 0 : 1);
