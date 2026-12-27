#!/usr/bin/env node
// L7's negative controls, held against the live-captured bridge claims rather than a table.
//
// Each arm replays a COPY of replay/fixtures/testnet_l1_to_l2_claim_tx.json (tx 0x24e7877e…,
// block 80425, leaf 8228) through the real driver, offline, with one thing changed, and requires
// the named refusal:
//
//   N1  the node's witness answers a DIFFERENT hash: the captured confirmation is moved to a key one
//       bit away from the real hash, and the real hash answers null -> L1ToL2MessageNotConfirmed
//       (no-witness), and no trace is written (--ct names a file that must not appear).
//   N2  the witness index is i+1 -> L1ToL2MessageNotConfirmed (index-mismatch).
//   N3  the module's recorded hash is perturbed (one bit) before the node is asked, by a mutant copy
//       of replay/tools/l1_to_l2_host_methods.ts -> L1ToL2MessageNotConfirmed (no-witness).
//   N5  a module WITHOUT the record export (the published 0f2fb11e, $AVM_WASM_NO_OVERLAY_PATH) over
//       BOTH captured claims, unedited -> L1ToL2MessageReadUnanswerable.
//   N4  the seed skipped (`--control skip-l1-to-l2-seed`), unedited fixture: the replay reverts where
//       the chain did not, the comparator reports it divergent, and the report says it is a control.
//       The flag is refused (exit 2) without --fixture, beside --url, --ct, --capture or
//       --body-file, and when it names no known control.
//
// WHAT IS SYNTHESISED, AND WHY. N1's moved answer and the null answers in N1 and N3 are written
// into the copy, because they are answers the live node cannot be made to give on demand: a node
// that holds the message under another hash, and a node asked about a hash nobody sent. Everything
// else in the copy is the node's captured answer. N2 edits one number in a captured answer.
//
// MUTATIONS (--mutate), the spec's two, each against a mutant copy of
// replay/src/l1_to_l2_message_seed.ts; the arm named must go RED:
//   - drop the index comparison           -> N2 no longer refuses;
//   - accept a missing witness as absent  -> N1 no longer refuses as NotConfirmed;
// and one for N4's flag:
//   - the loop ignores the control option -> N4 reproduces instead of diverging.
//
// Usage: test_l7_negative_controls.mjs [--mutate]
//   $AVM_WASM_PATH           a module with the L1-to-L2 overlay (N1-N3)
//   $AVM_WASM_NO_OVERLAY_PATH a module without it, e.g. the published 0f2fb11e (N5)
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { counter, editedFixture, makeMutant, replayFixture, scratch } from './lib_replay_fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mutate = process.argv.includes('--mutate');
const name = 'test_l7_negative_controls' + (mutate ? ' --mutate' : '');

const overlay = process.env.AVM_WASM_PATH;
const plain = process.env.AVM_WASM_NO_OVERLAY_PATH;
for (const [v, p] of [['AVM_WASM_PATH', overlay], ['AVM_WASM_NO_OVERLAY_PATH', plain]]) {
  if (!p || !existsSync(p)) {
    console.error(`${name}: cannot run: ${v} names no module (${p ?? 'unset'}).`);
    process.exit(2);
  }
}

const FIXTURE = join(root, 'replay/fixtures/testnet_l1_to_l2_claim_tx.json');
const FIXTURE_2 = join(root, 'replay/fixtures/testnet_l1_to_l2_claim_tx_2.json');
const WITNESS = 'aztec_getL1ToL2MessageMembershipWitness';

/** Flip the lowest bit of a 0x-hex hash. */
const flip = (h) => h.slice(0, -1) + (parseInt(h.slice(-1), 16) ^ 1).toString(16);
const witnessCalls = (fx) => fx.calls.filter((c) => c.method === WITNESS);
const confirmed = (fx) => {
  const c = witnessCalls(fx).filter((x) => x.result !== null);
  if (c.length !== 1) throw new Error(`expected one confirmed witness in the fixture, found ${c.length}`);
  return c[0];
};

const EDITS = {
  // N1: the node holds the message under a hash one bit away; the real hash answers null.
  N1: (fx) => {
    const c = confirmed(fx);
    fx.calls.push({ method: WITNESS, params: [c.params[0], flip(c.params[1])], result: c.result });
    c.result = null;
  },
  // N2: the node places the message at i+1.
  N2: (fx) => {
    const c = confirmed(fx);
    c.result = [String(BigInt(c.result[0]) + 1n), ...c.result.slice(1)];
  },
  // N3: the node holds nothing under the perturbed hashes the mutant module records.
  N3: (fx) => {
    for (const c of witnessCalls(fx)) fx.calls.push({ method: WITNESS, params: [c.params[0], flip(c.params[1])], result: null });
  },
};

// N3's perturbation: every record's hash, one bit flipped, before the loop sees it.
const PERTURB_RECORDS = {
  file: 'tools/l1_to_l2_host_methods.ts',
  from: '      return decoded as readonly unknown[];',
  to: `      return (decoded as Record<string, unknown>[]).map((r) => {
        const h = r['msgHash'];
        if (typeof h === 'string') return { ...r, msgHash: h.slice(0, -1) + (parseInt(h.slice(-1), 16) ^ 1).toString(16) };
        const b = Uint8Array.from(h as Uint8Array);
        b[b.length - 1] ^= 1;
        return { ...r, msgHash: b };
      });`,
};
const DROP_INDEX_CHECK = { file: 'src/l1_to_l2_message_seed.ts', from: 'if (witnessIndex !== read.leafIndex) {', to: 'if (false) {' };
const IGNORE_CONTROL = {
  file: 'src/replay_execution.ts',
  from: "outcome === undefined || options.skipL1ToL2SeedForControl === true",
  to: 'outcome === undefined',
};
const MISSING_AS_ABSENT = {
  file: 'src/l1_to_l2_message_seed.ts',
  from: `    if (witness === undefined) {
      refuse(new L1ToL2MessageNotConfirmed(tx.txHash, tx.l2BlockNumber, read, 'no-witness'));
      continue;
    }`,
  to: `    if (witness === undefined) {
      continue;
    }`,
};

const t = counter();
const tmp = scratch('l7-negative-');
const cleanups = [tmp.cleanup];
try {
  const fx = (arm) => editedFixture(FIXTURE, join(tmp.dir, `${arm}.json`), EDITS[arm]);
  const notConfirmed = (r, reason) => r.report === null && r.refusal === 'L1ToL2MessageNotConfirmed' && r.reason === reason;
  const said = (r) => `status ${r.status}, refusal ${r.refusal ?? 'none'}${r.reason ? ` (${r.reason})` : ''}`;

  if (!mutate) {
    const ct = join(tmp.dir, 'n1.ct');
    const n1 = replayFixture(root, { fixturePath: fx('N1'), modulePath: overlay, extraArgs: ['--ct', ct] });
    t.check(notConfirmed(n1, 'no-witness'), 'N1: a witness under a different hash is refused as not confirmed (no-witness)', said(n1));
    t.check(!existsSync(ct), 'N1: …and no trace is written');

    const n2 = replayFixture(root, { fixturePath: fx('N2'), modulePath: overlay });
    t.check(notConfirmed(n2, 'index-mismatch'), 'N2: a witness at index i+1 is refused as not confirmed (index-mismatch)', said(n2));

    const m3 = makeMutant(root, [PERTURB_RECORDS], 'n3');
    cleanups.push(m3.cleanup);
    const n3 = replayFixture(root, { tool: m3.tool, fixturePath: fx('N3'), modulePath: overlay });
    t.check(notConfirmed(n3, 'no-witness'), 'N3: a recorded hash perturbed before the node is asked is refused as not confirmed', said(n3));

    for (const f of [FIXTURE, FIXTURE_2]) {
      const n5 = replayFixture(root, { fixturePath: f, modulePath: plain });
      t.check(n5.report === null && n5.refusal === 'L1ToL2MessageReadUnanswerable',
        `N5: ${f.split('/').pop()} on a module without the record export is refused as read-unanswerable`, said(n5));
    }
    const n4 = replayFixture(root, { fixturePath: FIXTURE, modulePath: overlay, extraArgs: ['--control', 'skip-l1-to-l2-seed'] });
    // A divergent replay exits 1 WITH a report; a refusal exits non-zero WITHOUT one.
    t.check(n4.status === 1 && n4.report !== null && n4.report?.control === 'skip-l1-to-l2-seed'
      && n4.report?.verdict?.reproduced === false && n4.report?.replayed?.revertCode !== n4.report?.published?.revertCode,
      'N4: with the seed skipped the replay reverts where the chain did not, and is reported divergent, as a control',
      `${said(n4)}; published ${JSON.stringify(n4.report?.published)}, replayed ${JSON.stringify(n4.report?.replayed)}, `
      + `verdict ${JSON.stringify(n4.report?.verdict && { r: n4.report.verdict.reproduced, m: n4.report.verdict.mismatched })}`);
    for (const [why, args] of [
      ['without --fixture', ['--url', 'https://example.invalid', '--tx', '0x' + '11'.repeat(32), '--control', 'skip-l1-to-l2-seed']],
      ['beside --ct', ['--ct', join(tmp.dir, 'x.ct'), '--control', 'skip-l1-to-l2-seed']],
      ['beside --capture', ['--capture', join(tmp.dir, 'x.json'), '--control', 'skip-l1-to-l2-seed']],
      ['beside --body-file', ['--body-file', join(tmp.dir, 'x.bin'), '--control', 'skip-l1-to-l2-seed']],
      ['naming no known control', ['--control', 'skip-everything']],
    ]) {
      const r = why === 'without --fixture'
        ? replayFixture(root, { fixturePath: FIXTURE, modulePath: overlay, extraArgs: [] , rawArgs: args })
        : replayFixture(root, { fixturePath: FIXTURE, modulePath: overlay, extraArgs: args });
      t.check(r.status === 2 && /refusing --control/.test(r.stderr) && r.report === null,
        `N4: the control flag is refused ${why}`, `status ${r.status}`);
    }

    // CONTROL: the unedited fixture on the overlay module reproduces, so each refusal above is the
    // edit's doing and not the fixture's.
    const ok = replayFixture(root, { fixturePath: FIXTURE, modulePath: overlay });
    t.check(ok.status === 0 && ok.report?.verdict?.reproduced === true, 'control: the unedited fixture reproduces', said(ok));
  } else {
    const mi = makeMutant(root, [DROP_INDEX_CHECK], 'mut-index');
    cleanups.push(mi.cleanup);
    const n2 = replayFixture(root, { tool: mi.tool, fixturePath: fx('N2'), modulePath: overlay });
    t.check(!notConfirmed(n2, 'index-mismatch'), 'mutation "drop the index comparison" turns N2 red', said(n2));

    const mc = makeMutant(root, [IGNORE_CONTROL], 'mut-control');
    cleanups.push(mc.cleanup);
    const n4 = replayFixture(root, { tool: mc.tool, fixturePath: FIXTURE, modulePath: overlay, extraArgs: ['--control', 'skip-l1-to-l2-seed'] });
    t.check(!(n4.report?.verdict?.reproduced === false), 'mutation "the loop ignores the control option" turns N4 red', said(n4));

    const ma = makeMutant(root, [MISSING_AS_ABSENT], 'mut-absent');
    cleanups.push(ma.cleanup);
    const n1 = replayFixture(root, { tool: ma.tool, fixturePath: fx('N1'), modulePath: overlay });
    t.check(!notConfirmed(n1, 'no-witness'), 'mutation "accept a missing witness as absent" turns N1 red', said(n1));
  }
} finally {
  for (const c of cleanups.reverse()) c();
}

console.log(`${name}: ${t.passed + t.failed} assertion(s), ${t.failed} failure(s)`);
process.exit(t.failed === 0 ? 0 : 1);
