#!/usr/bin/env node
// _intra_block_live_assert.mjs — the assertions of `run_intra_block_live.sh`, over the reports it
// wrote. Not a check of its own (no `verify_`/`test_` prefix): it reads a live run's output.
//
// Usage: node _intra_block_live_assert.mjs <out-dir> <chain>...
//
// Spec: L6 ▸ "The heavy real-chain run" ▸ "Assertions over the reports". Each is printed with the
// numbers it rests on; a red one is a FINDING and is never averaged away. Exit 0 all held, 1 one
// failed, 3 all measured ones held and something was NOT MEASURED or NOT RUN.
//
// DEPLOY-AND-CALL (implementation finding 5's added requirement): a subject whose own nullifiers
// include `deploymentNullifier` of a contract it calls (the row's `deployAndCall.contracts`, set by
// `range.ts`) is reported per chain in its own row with its outcome, and is excluded from the
// outcome tally and the k=0 / k>0 reproduced rates. The controls still run over it.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const [out, ...chains] = process.argv.slice(2);
if (!out || !existsSync(out)) { console.error('live-assert: an existing output directory is required'); process.exit(2); }

let failed = 0;
let incomplete = 0;
const verdict = (ok, text) => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); };
const notMeasured = (text) => { incomplete += 1; console.log(`NOT MEASURED ${text}`); };

const INCONSISTENT = 'replay-intra-block-overlay-inconsistent';
const NOT_APPLICABLE = 'replay-intra-block-control-not-applicable';
const CONTROLS = ['overlay-off', 'drop-predecessor', 'perturb', 'reorder', 'leak-own'];

if (chains.length === 0) { notMeasured('no chain ran (no URL was set)'); }
for (const chain of ['aztec-testnet', 'aztec']) if (!chains.includes(chain)) notMeasured(`${chain}: NOT RUN`);

const load = (dir, mode) => {
  const reports = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(`.${mode}.json`)).sort()) {
    try { reports.push(JSON.parse(readFileSync(join(dir, f), 'utf8'))); }
    catch (err) { verdict(false, `${dir}/${f} is not a readable report: ${err.message}`); }
  }
  return reports;
};
const rowsOf = (reports) => reports.flatMap((r) => r.blocks.flatMap((b) => (b.outcomes ?? []).map((o) => ({ ...o }))));
const key = (o) => `${o.blockNumber}:${o.txIndexInBlock}`;

for (const chain of chains) {
  const dir = join(out, chain);
  console.log(`\n=== ${chain}`);
  const base = load(dir, 'baseline');
  if (base.length === 0) { notMeasured(`${chain}: no baseline report (no block selected?)`); continue; }

  // C2 green on every block where it ran.
  const blocks = base.flatMap((r) => r.blocks);
  const ran = blocks.filter((b) => b.block?.boundary?.status === 'consistent' || b.block?.boundary?.status === 'inconsistent');
  const red = ran.filter((b) => b.block.boundary.status === 'inconsistent');
  verdict(red.length === 0, `${chain}: C2 consistent on ${ran.length - red.length}/${ran.length} block(s)`
    + (red.length ? `; INCONSISTENT: ${red.map((b) => `${b.blockNumber} (${b.block.boundary.checks.join(',')})`).join('; ')}` : ''));
  const unavailable = blocks.filter((b) => b.unreadable || b.block?.boundary?.status === 'body-unavailable');
  if (unavailable.length) notMeasured(`${chain}: ${unavailable.length} block(s) with no body or parent header`);

  // The per-transaction outcome table, k > 0 split out. DEPLOY-AND-CALL SUBJECTS ARE NOT IN IT
  // (finding 5): a transaction whose own nullifiers include the deployment nullifier of a contract
  // it calls is reported below in its own row, and is in neither the tally nor the rates.
  const allRows = rowsOf(base);
  const isDeployAndCall = (o) => (o.deployAndCall?.contracts?.length ?? 0) > 0;
  const deployAndCall = allRows.filter(isDeployAndCall);
  const rows = allRows.filter((o) => !isDeployAndCall(o));
  const cls = (o) => (o.kind === 'replayed' ? (o.reproduced ? 'reproduced' : 'divergent')
    : o.kind === 'no-public-half' ? 'private-only' : o.kind === 'failed' ? `refused:${o.refusalKind}` : o.kind);
  for (const [label, sel] of [['k=0', (o) => o.txIndexInBlock === 0], ['k>0', (o) => o.txIndexInBlock > 0]]) {
    const tally = {};
    for (const o of rows.filter(sel)) tally[cls(o)] = (tally[cls(o)] ?? 0) + 1;
    console.log(`     ${chain} ${label}: ${JSON.stringify(tally)}`);
  }
  const unnamed = allRows.filter((o) => o.kind === 'failed' && !o.refusalKind);
  verdict(unnamed.length === 0, `${chain}: every refusal is named (${unnamed.length} unnamed)`);

  // The deploy-and-call row, separate from everything above. Each subject is listed with its outcome,
  // and each must be replayed (reproduced or divergent) or refused BY NAME; nothing else is an
  // outcome for it. Rows refused before their body was read cannot be classified, and are counted.
  console.log(`     ${chain} deploy-and-call: ${deployAndCall.length} subject(s), in this row only, not in the totals`);
  for (const o of deployAndCall) {
    console.log(`       ${key(o)} ${o.txHash} deploys and calls ${o.deployAndCall.contracts.join(' ')}: ${cls(o)}`);
  }
  const outOfClass = deployAndCall.filter((o) => !(o.kind === 'replayed' || (o.kind === 'failed' && o.refusalKind)));
  verdict(outOfClass.length === 0, `${chain} deploy-and-call: every subject replayed or refused by name `
    + `(${outOfClass.length} otherwise: ${outOfClass.map((o) => `${key(o)}=${o.kind}`).join(' ')})`);
  const unclassified = allRows.filter((o) => o.deployAndCall === undefined);
  console.log(`     ${chain} deploy-and-call: ${unclassified.length} row(s) refused before their body was read, not classifiable`);

  // The k > 0 reproduced rate against k = 0 on the same blocks: REPORTED, judged by a person.
  const rate = (sel) => { const r = rows.filter((o) => o.kind === 'replayed' && sel(o));
    return [r.filter((o) => o.reproduced).length, r.length]; };
  const [r0, n0] = rate((o) => o.txIndexInBlock === 0);
  const [rk, nk] = rate((o) => o.txIndexInBlock > 0);
  console.log(`     ${chain}: reproduced k=0 ${r0}/${n0}, k>0 ${rk}/${nk} (no systematic gap is the claim; judge it)`);

  const replayedK = new Map(allRows.filter((o) => o.txIndexInBlock > 0 && o.kind === 'replayed').map((o) => [key(o), o]));
  for (const control of CONTROLS) {
    const crow = rowsOf(load(dir, control)).filter((o) => replayedK.has(key(o)));
    if (crow.length === 0) { notMeasured(`${chain} ${control}: no k>0 subject replayed in the baseline`); continue; }
    if (control === 'overlay-off') {
      const reading = crow.filter((o) => o.kind === 'replayed' && o.intraBlock?.readsPredecessorEffects);
      const mismatching = reading.filter((o) => o.reproduced === false);
      verdict(mismatching.length >= 1, `${chain} overlay-off: ${mismatching.length} subject(s) mismatch (at least one must)`);
      const silent = crow.filter((o) => o.kind === 'replayed' && o.intraBlock?.readsPredecessorEffects && o.reproduced === true);
      verdict(silent.length === 0, `${chain} overlay-off: every subject reading a predecessor's write mismatches or refuses `
        + `(${silent.length} reproduced anyway: ${silent.map(key).join(' ')})`);
      continue;
    }
    const applicable = crow.filter((o) => o.refusalKind !== NOT_APPLICABLE);
    const refused = applicable.filter((o) => o.kind === 'failed' && o.refusalKind === INCONSISTENT);
    console.log(`     ${chain} ${control}: ${crow.length - applicable.length} subject(s) not applicable`);
    if (applicable.length === 0) { notMeasured(`${chain} ${control}: applicable to no subject`); continue; }
    verdict(refused.length === applicable.length, `${chain} ${control}: ${refused.length}/${applicable.length} refused as `
      + `IntraBlockOverlayInconsistent; others: ${applicable.filter((o) => !refused.includes(o)).map((o) => `${key(o)}=${o.kind}/${o.refusalKind}`).join(' ')}`);
    const replayed = applicable.filter((o) => o.kind === 'replayed');
    verdict(replayed.length === 0, `${chain} ${control}: ${replayed.length} replay(s) reported under the control`);
  }
}

notMeasured('L1->L2 messages are inserted before a block\'s first transaction (no tool here measures it)');
notMeasured('no contract-class upgrade takes effect between two transactions of one block (no tool here measures it)');
// NOT COVERED counts toward the incomplete verdict exactly as NOT MEASURED does: the run must never
// exit 0 while a part of the spec's run was not exercised at all.
const notCovered = (text) => { incomplete += 1; console.log(`NOT COVERED ${text}`); };
console.log('');
notCovered('.ct containers (replay_block.mjs takes no --ct-dir yet), so "0 containers written" is not evidence');
console.log(`\nlive-assert: ${failed} failed, ${incomplete} not measured / not run / not covered`);
process.exit(failed > 0 ? 1 : incomplete > 0 ? 3 : 0);
