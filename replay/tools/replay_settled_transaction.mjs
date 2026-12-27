#!/usr/bin/env node
// replay_settled_transaction.mjs — L2's driver: a settled transaction, re-executed.
//
// TWO MODES, AND THE SECOND IS WHY THE FIRST EXISTS.
//
//   --fixture <path>   play a recording back. NO NETWORK. This is the mode the checks run in.
//   --url <rpc> --capture <path>
//                      drive a LIVE node through `recordingFetch` and write the recording, so that
//                      every node call the replay made — including the per-slot hydration reads —
//                      is in the fixture and the check that comes after it is offline.
//
// AND ONE INPUT THAT IS NEITHER A MODE NOR A MOCK:
//
//   --body-store auto|<base>   answer `getTxByHash` from Aztec's published `TxFileStore` instead of
//                              from the node's mempool, which is the ONE call that has a horizon.
//                              `auto` reads the base from the published network config. Everything
//                              else still comes from the node. `--body-file <path>` is the same
//                              join with a body already on disk.
//
// AND ONE BOUND: `--budget-s <whole seconds>` (default 1200) is the replay's wall-clock budget. Over
// it the replay refuses as `ReplayBudgetExceeded`; see `replay/src/replay_budget.ts`.
//
// WHAT THAT UNLOCKS, MEASURED ON MAINNET 2026-10-10: transaction
// 0x00c67f6f…753ed18d settled in block 68062 and the chain tip was 118225 — 50,163 blocks past the
// mempool's horizon, `getTxByHash` answering null. With the store joined in, the replay reproduced
// the corpus's own frozen row EXACTLY: 2 hydration rounds, 1 nullifier + 2 public-data leaves
// seeded, 208 instructions, 13/13 published effects matched, the same six skipped values with the
// same reasons, the same four tree-root pairs. The SAME run on 0x0f191b2d…e8699dbb (block 68231):
// 338 instructions, 20/20 matched. COST: 8 JSON-RPC requests and ONE store GET per transaction, of
// which the `getNodeInfo` is once per deployment and not per transaction.
//
// SO THE HISTORY IS NOT FROZEN. The corpus's containers are CTFS version 3 and the reader at
// `pins.json`'s `trace_format_nim` anchor refuses them by name ("this reader reads version 5 only.
// Re-record"); the re-recording above writes version 5 with a `meta.dat` v6 header, and both
// `ct-print` and `ct-split-probe` at that anchor open it and read every stream.
//
// The capture mode is the only honest way to build the fixture. L1's capture recorded the calls
// `fetchSettledTransaction` makes, which are known in advance; L2's hydration calls are NOT known in
// advance — the AVM discovers them — so the only list that can be right is the one produced by
// running the thing. `historical_state.ts` explains why that is the design and not a shortcut.
//
// AND THE HYDRATION READS GO THROUGH THE CLIENT, NOT THROUGH `fetch`. Both of them,
// `getPublicDataWitness` and `getNullifierMembershipWitness`, are already on L0's permitted fourteen
// and are members of the `MembershipWitnessSource` seam L0 declared for exactly this. So L2 needs no
// widening of the surface, no adapter, and no second wire path — and a recording made through the
// client is a recording upstream's own zod validates on every playback.

// FIRST, BEFORE ANYTHING ELSE IS EVALUATED: run this driver as a supervised child, so that a death
// by a signal is still reported by name (`RuntimeCrashed`, kind 'runtime-crashed'). Why it must
// be outside the process that dies, and why it is synchronous: runtime_crash_guard.mjs.
import './runtime_crash_guard.mjs';

import { readFile, writeFile } from 'node:fs/promises';

import { boundedJsonRpcFetch } from '../src/bounded_rpc_fetch.ts';
import { TxHash } from '@aztec-labs/stdlib/tx/tx-hash';

import {
  RUNG_BYTECODE_VALUE,
  RUNG_SOURCE_VALUE,
  admittedForRecording,
  buildSettledRecording,
  classBindingsFor,
  contractSourcesFor,
  createReplayNodeClient,
  encodeRecordingInputs,
  encodeReplayInputs,
  fetchSettledTransaction,
  fetchVerifiedIntraBlockBody,
  parseBudgetSeconds,
  recordingIdFor,
  recordingPass,
  replaySettledTransaction,
  resolveContractArtifact,
  sourceLevelResolutions,
  startReplayBudget,
} from '../src/index.ts';
import { CtWriter, ContractSourceMap, instantiateCtWriter, resolveTracingConfig,
  WRITER_PATH_B_NIM } from '../../ct-host/src/index.ts';
import { artifactLoaders, contractClassPublicLike, liveChainProviders }
  from './artifact_sources.mjs';
import { COMPONENTS_VERSION_FIELDS } from '../src/pinned_protocol_version.ts';
import { installedAztecLibsVersion } from '../src/runtime_libs.ts';
import { probeProtocolVersion, protocolVersionLine } from '../src/node_client.ts';
import { artifactReportEntryFor, sourcesDocumentFor, refusalFactsOf, REFUSAL_FACTS_PREFIX } from './capture_outputs.mjs';
import { runtimeIdentity } from './runtime_identity.mjs';
import { createNodeAvmHost } from './node_avm_host.ts';
import {
  bodyStoreFetch,
  chainNameFor,
  createBodyFetcher,
  initializeReplayCrypto,
  resolveBody,
} from './body_store.mjs';
import {
  SETTLED_FIXTURE_FORMAT,
  fixtureFetch,
  loadSettledFixture,
  recordingFetch,
} from './settled_fixture.ts';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

const fixturePath = arg('fixture');
const capturePath = arg('capture');
// L5: WHERE THE SOURCE TEXT GOES, AND IT IS NOT THE REPORT.
//
// A resolved FeeJuice carries 32 source files; the token contract would carry 87. Putting them in
// the `--json` report would make a capture tool that pipes the report through a shell buffer carry
// megabytes of Noir per transaction, and `capture-chain.mjs` does exactly that. So the report
// carries the PATHS and the byte counts — enough to assert over — and the text goes to a file the
// consumer reads only if it is going to publish it.
const sourcesPath = arg('sources');
const modulePath = arg('module', process.env.AVM_WASM_PATH);
const ctOut = arg('ct');
const ctWriterPath = arg('ct-writer', process.env.CT_WRITER_WASM_PATH
  ?? 'ct-writer/target/wasm32-unknown-unknown/release/aztec_ct_writer.wasm');
// CCP-6: ASK FOR THE COMPACT CONTAINER PROFILE, in RAW member bytes. Absent or `0` means never
// (`ctfs-container.md` §1e: the threshold is a CEILING and nothing is below zero), which is this
// driver's default and the default the capability shipped with.
//
// IT IS AN OPTION RATHER THAN A DEFAULT, AND ONE OF THE TWO REASONS FOR THAT HAS EXPIRED.
// The reason recorded when the lever landed was that BlockTracer's deployed replay engine could
// not read a version-6 container. Measured 2026-10-12, that is no longer true: the engine pinned
// at `blocktracer`'s `client/hydrate/engine-pin.txt` is now `9f332ae0ddfabe6b…`, which carries
// CCP-5's compact loader, and `blocktracer/tools/deploy/engine-opens.mjs` drove it over a compact
// container through the engine's own VFS — it OPENED, reporting facts identical to the full
// profile's.
//
// What still argues for off-by-default is the OTHER reader in this repository's acceptance path:
// `just replay-record read=1` holds the container to `ct-print --full`, and `ct-print` at the
// pinned revision keeps a version-5-only gate and refuses a compact container BY NAME. The reader
// that opens compact is `ct-split-probe`. So asking for compact also means choosing the reader
// that can read it back, which is the caller's decision and not this file's.
const compactThreshold = (() => {
  const raw = arg('compact-threshold');
  if (raw === undefined) return 0n;
  if (!/^[0-9]+$/.test(raw)) {
    console.error(`replay: --compact-threshold must be a non-negative integer of RAW bytes, got `
      + `'${raw}'. It is a ceiling: the profile is compact when the finished container's members `
      + `total FEWER than this, and 0 means never.`);
    process.exit(2);
  }
  return BigInt(raw);
})();
const json = argv.includes('--json');
// Exit statuses: 0 reproduced, 1 not reproduced or refused, 2 usage, 3 private-only (no public half).
const EXIT_PRIVATE_ONLY = 3;

// `--control skip-l1-to-l2-seed`: L7's N4 control, and NOTHING ELSE. It replays a recorded
// transaction with the L1-to-L2 seed switched off, so a claim that read that tree runs against an
// empty one and must diverge from the chain. Its output is the evidence of a control, never of a
// replay, so it is accepted only on an OFFLINE fixture replay and refused beside every flag that
// reaches a node or writes something a publisher could pick up. The report says it is a control.
const control = arg('control');
if (control !== undefined) {
  const CONTROLS = ['skip-l1-to-l2-seed'];
  const forbidden = ['url', 'tx', 'capture', 'ct', 'body-store', 'body-file', 'sources']
    .filter((f) => argv.includes(`--${f}`));
  const why = !CONTROLS.includes(control) ? `'${control}' is not a control (known: ${CONTROLS.join(', ')})`
    : fixturePath === undefined ? 'a control replays a recorded fixture: pass --fixture'
      : forbidden.length > 0 ? `a control cannot be combined with ${forbidden.map((f) => `--${f}`).join(', ')}`
        : null;
  if (why !== null) {
    console.error(`replay: refusing --control: ${why}.`);
    process.exit(2);
  }
  console.error(`replay: CONTROL RUN (${control}): the L1-to-L2 seed is off; this output is not a replay.`);
}

// THE WALL-CLOCK BUDGET (`replay/src/replay_budget.ts`): `--budget-s <whole seconds>`, default 1200,
// justified there by the slowest converging replay measured (902 s). Started HERE, before the first
// node call, so the time spent fetching the transaction and its block body counts against it too.
// Over budget the replay refuses as `ReplayBudgetExceeded` and this driver exits non-zero with that
// name, never with an outcome. The budget is checked between steps; a caller that must also bound
// the one round in flight when it runs out kills this process at budget + grace.
const budget = (() => {
  try {
    return startReplayBudget(parseBudgetSeconds(arg('budget-s')));
  } catch (err) {
    console.error(`replay: ${err.message}`);
    process.exit(2);
  }
})();

// ---- THE BODY STORE: HOW A TRANSACTION BELOW THE FINALIZED TIP IS STILL REPLAYABLE -------------
//
// `getTxByHash` serves from the mempool, which deletes at the finalized tip; every other call a
// replay makes reads the archive. `--body-store` closes that horizon by joining Aztec's published
// keyless `TxFileStore`: the node supplies everything about the block, the store supplies the body,
// located from the published network config and the node's own `getNodeInfo`, and every body is
// verified (its label, its data's recomputed hash and its calldata hashes) or REFUSED BY NAME. The
// whole mechanism, and the reasons for each part of it, live in `body_store.mjs`, which
// `replay_block.mjs --body-store` uses too: one code path for both drivers.
const bodyStoreArg = arg('body-store');
const bodyFile = arg('body-file');

/** Every node call this run made, counted — see `--json`'s `nodeCalls`. */
const nodeCalls = { httpPosts: 0, rpcRequests: 0, byMethod: {} };
/** Every body-store GET this run made, and what each one was. */
const bodyStoreCalls = { gets: 0, verified: 0, outcomes: [] };

/** A `JsonRpcFetch` that counts what it forwards and forwards everything. */
function countingFetch(inner) {
  return async (host, body, extraHeaders, noRetry, config) => {
    const requests = Array.isArray(body) ? body : body === undefined ? [] : [body];
    nodeCalls.httpPosts += 1;
    nodeCalls.rpcRequests += requests.length;
    for (const r of requests) {
      if (typeof r?.method === 'string') {
        nodeCalls.byMethod[r.method] = (nodeCalls.byMethod[r.method] ?? 0) + 1;
      }
    }
    return inner(host, body, extraHeaders, noRetry, config);
  };
}

if (!modulePath) {
  console.error('replay: --module <avm.wasm> (or AVM_WASM_PATH) is required. The shipped module is '
    + 'the one M9\'s observer patch is in; an unpatched build refuses the encoding by name.');
  process.exit(2);
}

let client;
let txHash;
let sink;
let url;
// LIVE ONLY: what the node says about its protocol, against the pin. Stated (stderr line, report,
// a capture's provenance) and never a refusal: each transaction still decides by its own checks.
let protocolVersion = null;

if (fixturePath) {
  const fixture = loadSettledFixture(JSON.parse(await readFile(fixturePath, 'utf8')), fixturePath,
    { runtimeLibsVersion: installedAztecLibsVersion() });
  // Use the same hash/decompression setup as live body-store reads, including
  // the WASM fallback with no network or pre-existing proving CRS cache.
  await initializeReplayCrypto();
  url = fixture.provenance.endpoint;
  txHash = fixture.provenance.txHash;
  client = createReplayNodeClient({ url, fetchImpl: fixtureFetch(fixture) });
} else {
  url = arg('url');
  if (!url) {
    console.error('replay: either --fixture <path> or --url <rpc> is required');
    process.exit(2);
  }
  sink = { calls: [], batchHeaders: {}, headerNames: COMPONENTS_VERSION_FIELDS.map(f => `x-aztec-${f.toLowerCase()}`) };
  // The store location is resolved lazily from `getNodeInfo` through THIS client, so that call
  // lands in the capture like any other (body_store.mjs, `createBodyFetcher`).
  const fetchBody = createBodyFetcher({
    getNodeInfo: () => client.getNodeInfo(), bodyStore: bodyStoreArg, bodyFile, calls: bodyStoreCalls,
  });
  const counted = countingFetch(boundedJsonRpcFetch());
  client = createReplayNodeClient({
    url,
    fetchImpl: recordingFetch(
      bodyStoreArg || bodyFile
        ? bodyStoreFetch(counted, (key) => resolveBody(key, fetchBody)) : counted, sink),
  });
  // A body from the node decodes its compressed proof through bb.js too, so crypto is initialised
  // here as in fixture mode; before, a live run without --body-store died decoding the body
  // ("First call BarretenbergSync.initSingleton()"), found by test_v6_floor V6.
  await initializeReplayCrypto();
  protocolVersion = await probeProtocolVersion(url);
  console.error(protocolVersionLine(protocolVersion));
  txHash = arg('tx');
  if (!txHash) {
    // Walk back from the tip for a transaction whose BODY the node still serves. The horizon is a
    // finality lag, so `getBlockNumber('finalized')` bounds the search rather than a guessed depth.
    const tip = await client.getBlockNumber();
    const finalized = await client.getBlockNumber('finalized');
    console.error(`replay: tip ${tip}, finalized ${finalized} — ${tip - finalized} replayable block(s)`);
    search: for (let n = tip; n > finalized; n--) {
      const block = await client.getBlock(n, { includeTransactions: true });
      for (const effect of block?.body?.txEffects ?? []) {
        // FIRST IN ITS BLOCK ONLY. `IntraBlockPredecessorsUnavailable` is the refusal, and finding
        // out here rather than after a fetch keeps the recording free of a transaction it cannot use.
        if (effect !== block.body.txEffects[0]) continue;
        try { await client.fetchSettledTx(effect.txHash); } catch { continue; }
        txHash = effect.txHash.toString();
        break search;
      }
    }
    if (!txHash) {
      console.error('replay: no first-in-block transaction with a retained body above the finalized tip');
      process.exit(1);
    }
  }
}

console.error(`replay: ${txHash} via ${url}`);

const settled = await fetchSettledTransaction(client, TxHash.fromString(txHash), {
  pinToSettlingBlock: true,
});
// PRIVATE-ONLY: the chain's answer, not a refusal and not a replay. Its own outcome and its own
// exit status (3), so a run over many rows counts it apart from both; a capture still records it.
if (!settled.publicHalf.present) {
  const report = {
    outcome: 'private-only',
    ...(protocolVersion === null ? {} : { protocolVersion }),
    txHash: settled.txHash,
    l2BlockNumber: settled.l2BlockNumber,
    txIndexInBlock: settled.txIndexInBlock,
    publicHalf: settled.publicHalf,
    verdict: null,
    nodeCalls: fixturePath ? null : nodeCalls,
    bodyStore: bodyStoreArg || bodyFile ? bodyStoreCalls : null,
  };
  console.error(`replay: private-only — ${settled.publicHalf.reason} Not a refusal, and not counted as replayed.`);
  if (json) console.log(JSON.stringify(report, null, 2));
  else console.log(`private-only: ${settled.txHash} enqueued no public calls; nothing for the AVM to replay.`);
  if (capturePath) await writeCapture(report, null);
  process.exit(EXIT_PRIVATE_ONLY);
}
const host = await createNodeAvmHost(modulePath);

// THE REFUSAL PATH WRITES THE FIXTURE TOO. See `writeCapture`: the subject is perishable, and the
// run that refuses is the run whose evidence is worth the most. The error is re-thrown unchanged —
// salvaging the capture must not turn a refusal into a success, and the exit status and the stack
// a reader sees are the ones they would have seen without this block.
let outcome;
try {
  outcome = await replaySettledTransaction(host, client, settled, encodeReplayInputs, {
    budget,
    ...(control === 'skip-l1-to-l2-seed' ? { skipL1ToL2SeedForControl: true } : {}),
    // L1->L2 MESSAGE READS are confirmed against the same client, at the settling block
    // (`l1_to_l2_message_seed.ts`); a read it does not confirm is refused by name.
    l1ToL2MessageSource: client,
    // L6: A TRANSACTION AFTER THE FIRST IN ITS BLOCK READS THROUGH ITS INTRA-BLOCK OVERLAY, built
    // from the block body and held against the node at both boundaries before the first round
    // (`fetchVerifiedIntraBlockBody`; an inconsistent body refuses by name). ONLY for k > 0: at
    // k = 0 the two extra calls would make every committed fixture, all index 0, a FixtureMiss.
    // Inside the `try` so a refusal still writes the capture.
    ...(settled.txIndexInBlock > 0
      ? { intraBlock: { verified: await fetchVerifiedIntraBlockBody(client, settled) } }
      : {}),
    // THE SAME CLIENT, THROUGH A SECOND NARROW VIEW. See `ContractDiscoverySource`: a transaction
    // that calls a contract it did not declare needs that contract resolved, and the alternative
    // to resolving it is the module aborting on `maybe_instance.has_value()`.
    discovery: client,
    onRound: (r) => console.error(
      `replay: round ${r.round} — ${r.queries} quer(y|ies) reported, ${r.added} leaf/leaves seeded, `
      + `${r.skipped.length} skipped`
      + (r.discoveredContracts === undefined
        ? ''
        : `, DISCOVERED ${r.discoveredContracts.length} undeclared callee(s): `
          + r.discoveredContracts.join(', '))
      // SAID OUT LOUD. A fixture captured before discovery existed cannot answer it, so the
      // round degrades to "nothing discovered" — and a replay that then aborts on
      // `maybe_instance.has_value()` would otherwise look like a module refusing rather than
      // like a recording that could not be asked.
      + (r.discoveryUnreachable === undefined
        ? ''
        : `, discovery could not ask (${r.discoveryUnreachable})`)
      // A read deferred because the round also seeded state its hash may depend on: decided again
      // next round, refused by name only on a round that changes nothing else.
      + (r.deferredL1ToL2Reads === undefined
        ? ''
        : `, DEFERRED ${r.deferredL1ToL2Reads.length} L1->L2 read(s) to the next round (`
          + r.deferredL1ToL2Reads.map((d) => `leaf ${d.leafIndex}: ${d.reason}`).join('; ') + ')')),
  });
} catch (err) {
  // THE CONTRACTS THIS TRANSACTION RESOLVED BEFORE IT REFUSED, pinned to the settling block, so a
  // refused row can record the classes it would have run (Chain-Data-Ingestion §2). One stderr
  // line; the refusal below is unchanged.
  console.error(`${REFUSAL_FACTS_PREFIX}${JSON.stringify(refusalFactsOf(settled))}`);
  if (capturePath) {
    const refusal = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    try {
      await writeCapture(null, refusal);
    } catch (writeErr) {
      // A SALVAGE THAT FAILS MUST NOT REPLACE THE DIAGNOSIS. The refusal below is the finding; a
      // failure to write the fixture about it is a second, smaller fact and it is reported as one.
      console.error(`replay: could not salvage the capture: ${writeErr?.message ?? writeErr}`);
    }
  }
  throw err;
}

// ---- L3: THE RECORDING --------------------------------------------------------------------------
// Written BEFORE the wrong-block control pass, deliberately: the control re-runs the loop and would
// leave `outcome` describing an execution nobody wants a container of.
// ---- L5: RESOLVE THE ARTIFACTS *BEFORE* THE WRITER EXISTS -----------------------------------
//
// THE ORDER IS FORCED AND IT IS NOT A STYLE CHOICE. A session's mapping rung and its column
// awareness are fixed when the `CtWriter` is CONSTRUCTED — `resolveTracingConfig` throws
// `ColumnAwarenessUnavailable` for `columns: true` below rung 1 — so whether this transaction can
// be recorded at source level has to be known before the constructor runs. Resolution reaches a
// registry and an explorer; the writer reaches a wasm module; doing them in the other order would
// mean either opening at rung 3 and discovering source we cannot use, or opening at rung 1 on
// speculation and refusing the container at close.
const artifactResolutions = [];
if (ctOut) {
  const providers = liveChainProviders({
    // OMITTED FOR A FIXTURE PLAYBACK, ON PURPOSE. `--fixture` is the mode the offline checks run
    // in, and reaching an explorer from it would make `just verify-l3` depend on somebody else's
    // uptime — the rule `verify-l1`'s header states. With no chain named the resolver asks the
    // installed package and nothing else, which is enough for a protocol contract and honestly
    // reports "no artifact proved" for a third-party one.
    chain: fixturePath ? undefined : chainNameFor(await client.getNodeInfo()),
  });
  // THE DISCOVERED CALLEES GET AN ARTIFACT LOOKUP TOO, AND THIS WAS THE SAME DEFECT ONE LAYER UP.
  // `discoverContractsFromSeed` fixed the AVM's view — a contract the transaction calls without
  // declaring is now registered, so it executes. Its STEPS still could not be positioned, because
  // this loop asked for artifacts over the declared set alone, so a discovered contract was
  // unresolvable by construction however well published its source was. The replay has already
  // run by this point, so `outcome.seed.contracts` is exactly the set discovery found.
  // ONE LOADER PER ARTIFACT RELEASE MAJOR (`artifact_sources.mjs` `artifactLoaders`): a 5.x
  // release is read with a 5.x stdlib, a 6.x one exactly as before, and any other major is refused.
  const loaders = await artifactLoaders();
  for (const [major, why] of Object.entries(loaders.absent)) {
    console.error(`replay: no ${major}.x artifact loader, so ${major}.x releases are refused: ${why}`);
  }
  for (const contract of [...settled.contracts, ...outcome.seed.contracts.values()]) {
    if (!contract.resolved || contract.contractClass === undefined) continue;
    const resolution = await resolveContractArtifact(
      contract.address,
      contractClassPublicLike(contract.contractClass),
      providers,
      loaders,
    );
    artifactResolutions.push(resolution);
    console.error(`replay: artifact ${contract.address.slice(0, 14)}… class `
      + `${contract.contractClassId.slice(0, 14)}… -> `
      + (resolution.resolved
        ? `PROVED by ${resolution.artifact.origin} (binding ${resolution.binding}`
          + (resolution.bindingRefusal === null ? '' : `, ${resolution.bindingRefusal}`)
          + (resolution.pin === null ? ''
            : `, pin ${resolution.pin.name}@${resolution.pin.version} ${resolution.pin.integrity}`)
          + `, ${resolution.corroboration})`
        : `NOT PROVED — ${resolution.candidatesConsidered} candidate(s), `
          + `${resolution.rejected.length} rejected`));
  }
}
// SOURCE LEVEL ONLY FOR A BOUND CLASS. A class whose bytecode was proved but whose debug
// information is `unbound` (an explorer's artifact alone, or a `debug-conflict`) is recorded at the
// bytecode level: it contributes nothing to the session rung, gets no source map and no bundle.
// And only for an ADMITTED one: a bound class whose pin is not on the source-display list is
// recorded at the bytecode level too, so it does not open the session at rung 1 either.
const anythingResolved = admittedForRecording(sourceLevelResolutions(artifactResolutions)).length > 0;

let recording = null;
if (ctOut) {
  const writerBytes = await readFile(ctWriterPath);
  // THE SESSION RUNG IS NOW A MEASUREMENT AND NOT A CONSTANT.
  //
  // It was `RUNG_BYTECODE_VALUE` unconditionally, with a comment explaining that an Aztec node
  // serves no debug symbols and no file map — which is still true and is still why an unresolved
  // transaction opens here at rung 3 with `columns: false`. What changed is that when an artifact
  // has been PROVED off-chain there is a real `(path, line, column)` for a step to carry, and
  // `SOURCE-MAPPING.md` §3.1's rule then applies: columns are recordable when the recording
  // resolves to rung 1.
  //
  // THE SESSION'S RUNG AND A CONTRACT'S RUNG ARE DIFFERENT QUESTIONS (M29's distinction, kept). The
  // session's says what SHAPE the positions this recording writes have; each contract's says how
  // much of ITS execution was covered, and `buildSettledRecording` measures that per contract over
  // the executed stream. A transaction with one resolved contract opens at rung 1 and can still
  // declare rung 3 for a second contract that resolved nothing.
  const writer = new CtWriter(
    await instantiateCtWriter(writerBytes),
    resolveTracingConfig({
      program: 'aztec-live-chain-replay',
      recordingId: recordingIdFor(settled.txHash,
        settled.blockData.header.globalVariables.timestamp),
      sourcePath: `/aztec/${settled.txHash}.avm`,
      workdir: '/aztec',
      mappingRung: anythingResolved ? RUNG_SOURCE_VALUE : RUNG_BYTECODE_VALUE,
      // COLUMNS FOLLOW THE RUNG, AND THE ARTEFACT REFUSED THEM BEFORE THIS COMMENT EXISTED.
      // L3's first draft copied `columns: true` from the browser path while opening at rung 3, and
      // `resolveTracingConfig` threw `ColumnAwarenessUnavailable`: "enabling column mode would
      // advertise breakpoint-sharp columns over positions that are program counters." That guard is
      // exactly right and it still runs — what L5 changed is that when an artifact is proved the
      // positions are no longer program counters, so the guard is satisfied rather than bypassed.
      columns: anythingResolved,
    }, WRITER_PATH_B_NIM),
    { batchRecords: 64 },
  );
  // SET BEFORE ANY RECORD IS WRITTEN, AND ANNOUNCED. The module's own initial value is 0, so
  // calling this with 0 changes nothing — but it is called unconditionally, because an export that
  // is only exercised when a flag is set is an export whose absence is discovered by the one run
  // that needs it. `verify_compact_profile_emission_is_opt_in` makes the same argument for the
  // same reason.
  writer.setCompactThreshold(compactThreshold);
  console.error(`replay: compact threshold ${compactThreshold} raw byte(s)`
    + (compactThreshold === 0n
      ? ' — the FULL profile, which is this driver\'s default'
      : ' — COMPACT if the finished members total fewer than that (ctfs-container.md §1e)'));
  // THE STEP PASS. The hydration pass ran with `collectHints` on and therefore produced NO step
  // stream — see RECORDING_PASS_REASON. This runs the same seed again with the flags the other way
  // round, and REFUSES if the two passes do not describe the same execution.
  // The budget is checked again after this simulation (`recordingPass`), before the container is
  // written, so a refusal leaves nothing behind that looks like a trace.
  const pass = await recordingPass(host, settled, outcome, encodeRecordingInputs, { budget });
  console.error(`replay: step pass — ${pass.steps?.length ?? 'NULL'} step(s), revertCode `
    + `${pass.revertCode}, ${pass.verdict.matched}/${pass.verdict.comparisons.length} matched, `
    + 'and it agrees with the hydration pass');
  // THE MAPS ARE BUILT HERE, AFTER THE WRITER, BECAUSE `internPath` NEEDS AN OPEN SESSION. The
  // proof was done above with no writer at all, which is the split that matters: what is proved is
  // a fact about the chain, and what is interned is a fact about this container.
  const sources = contractSourcesFor(artifactResolutions, (debugInfo, bytecodeLength, files) =>
    new ContractSourceMap(debugInfo, bytecodeLength, files, (p, ll) => writer.internPath(p, ll)));
  recording = buildSettledRecording(writer, settled, { ...outcome, steps: pass.steps }, pass.steps,
    sources, classBindingsFor(artifactResolutions));
  await writeFile(ctOut, recording.container);
  console.error(`replay: wrote ${ctOut} — ${recording.bytes} bytes, ${recording.events} event(s), `
    + `${recording.steps} step(s), ${recording.callsOpened} frame(s), `
    + `${recording.logEvents} log event(s), rung ${recording.declaredRung}, `
    + `sourceLevel ${recording.sourceLevel}, positioned ${recording.stepsPositioned}/`
    + `${recording.stepsPositioned + recording.stepsUnpositioned}`);
  for (const c of recording.contractRungs) {
    console.error(`replay:   ${c.address.slice(0, 14)}… rung ${c.rung} `
      + `(${c.positioned}/${c.steps} positioned${c.resolved ? '' : ', no artifact proved'})`);
  }

  // ---- L5: THE SOURCE BUNDLE, KEYED BY CONTRACT CLASS ID ---------------------------------------
  //
  // Written only for contracts whose debug information is BOUND and ADMITTED (`sourceBundlesFor`, which keys by
  // class id and keeps the artifact's own paths — see its doc). A bundle for an unbound class would
  // be source text nothing has bound to the deployed code, published beside a trace.
  if (sourcesPath) {
    // Admitted classes only (`sourceBundlesFor` applies the source-display list); the file is
    // still written, with an empty `bundles`, when no class is admitted.
    const sourcesDoc = sourcesDocumentFor({
      txHash: settled.txHash, sourceLevel: recording.sourceLevel, resolutions: artifactResolutions });
    const { bundles } = sourcesDoc;
    await writeFile(sourcesPath, `${JSON.stringify(sourcesDoc, null, 2)}\n`);
    console.error(`replay: wrote ${sourcesPath} — ${bundles.length} source bundle(s), `
      + `${bundles.reduce((n, b) => n + Object.keys(b.files).length, 0)} file(s)`);
  }
}

// ---- THE CONTROL'S DATA, CAPTURED AS A REAL CHAIN ANSWER ----------------------------------------
// `e2e_replay_matches_published_effects`'s control replays against the WRONG block's state — the
// SETTLING block instead of its parent — so every read returns the value the transaction itself
// wrote and the comparison must fail. That control has to run OFFLINE like everything else, so its
// answers are captured here, from the live node, in the same run.
//
// IT IS A SECOND PASS AND NOT A SECOND FUNCTION. The loop is re-run with
// `preStateBlockForControls: 'settling-block'`, so what gets recorded is exactly the set of calls
// the control will make — the same discovery, at the other block. Listing the slots by hand would
// be a guess about what the control asks for, which is the mistake `historical_state.ts` exists to
// stop being made about the subject.
//
// L1's precedent: its fabricated probes are asked OF THE LIVE NODE so that its own answers are on
// record, rather than synthesised. Same here, with nothing fabricated at all — every one of these
// is a real witness at a real block.
if (capturePath) {
  console.error('replay: capturing the wrong-block control\'s answers (pre-state at the SETTLING '
    + 'block, which is what the control replays against)');
  try {
    await replaySettledTransaction(host, client, settled, encodeReplayInputs, {
      // DISCOVERY IS ON FOR THE CONTROL TOO, SO THE CONTROL VARIES ONE THING. Without it the
      // control fails for two reasons at once — the wrong block AND an unregistered callee — and
      // "the control failed" would stop being evidence about the block.
      discovery: client,
      l1ToL2MessageSource: client,
      preStateBlockForControls: 'settling-block',
      onRound: (r) => console.error(
        `replay: [control] round ${r.round} — ${r.queries} reported, ${r.added} seeded`),
    });
    console.error('replay: [control] the wrong-block run CONVERGED — its calls are recorded');
  } catch (err) {
    // A control that refuses is still a control, and its calls are still recorded. What must not
    // happen is the capture aborting: the subject's own recording is already complete by this
    // point, and losing it because the control threw would be the tail wagging the dog.
    console.error(`replay: [control] the wrong-block run ended with ${err?.name ?? 'an error'} — `
      + 'recorded anyway, which is what the control is for');
  }
}

// ---- the report -------------------------------------------------------------------------------
const report = {
  ...(control === undefined ? {} : { control }),
  // Which revision of this runtime made the decisions below (binding, pin, admission).
  runtime: runtimeIdentity(),
  // Live runs: the node's protocol headers against the pin (`status` match / differs / unverified).
  ...(protocolVersion === null ? {} : { protocolVersion }),
  txHash: settled.txHash,
  l2BlockNumber: settled.l2BlockNumber,
  preStateReadAt: settled.l2BlockNumber - 1,
  txIndexInBlock: settled.txIndexInBlock,
  // L6: `applied` / `empty`, the predecessors, and how many seeded leaves a predecessor supplied.
  intraBlock: {
    overlay: outcome.intraBlock.overlay,
    predecessors: outcome.intraBlock.predecessors.length,
    leavesFromPredecessors: outcome.intraBlock.leaves.length,
    boundaryConsistent: outcome.intraBlock.boundary?.consistent ?? null,
  },
  contractReferenceBlock: settled.contracts[0]?.resolvedAsOf ?? null,
  rounds: outcome.rounds.length,
  seedSize: outcome.seedSize,
  instructionsExecuted: outcome.instructionsExecuted,
  published: { revertCode: settled.revertCode },
  replayed: { revertCode: outcome.revertCode },
  verdict: {
    reproduced: outcome.verdict.reproduced,
    matched: outcome.verdict.matched,
    mismatched: outcome.verdict.mismatched,
  },
  mismatches: outcome.verdict.comparisons.filter(c => !c.matches),
  steps: outcome.steps?.length ?? null,
  recording: recording === null ? null : {
    bytes: recording.bytes, events: recording.events, steps: recording.steps,
    callsOpened: recording.callsOpened, logEvents: recording.logEvents,
    declaredRung: recording.declaredRung, distinctOpcodes: recording.distinctOpcodes,
    contexts: recording.contexts, stepsPositioned: recording.stepsPositioned,
    stepsUnpositioned: recording.stepsUnpositioned,
    // L5. `sourceLevel` is the field `blocktracer`'s manifest publishes, and it travels with the
    // per-contract detail so a consumer never has to infer the second from the first.
    sourceLevel: recording.sourceLevel,
    contractRungs: recording.contractRungs,
  },
  // L5: THE RESOLUTION ITSELF, INCLUDING EVERY REJECTION. A capture that recorded only successes
  // could not tell "we did not look" from "we looked and nothing matched", and the second is the
  // sentence a transaction page has to be able to say.
  artifacts: artifactResolutions.map(artifactReportEntryFor),
  roots: outcome.roots.declarations,
  rootsAnyAgree: outcome.roots.anyAgrees,
  skipped: outcome.rounds.flatMap(r => r.skipped.map(s => ({ value: s.value, reason: s.reason }))),
  // WHAT THIS ONE TRANSACTION COST, which is the number that decides whether a corpus-wide
  // re-recording is hours or months. `rpcRequests` is the honest count — upstream BATCHES, so
  // `httpPosts` is smaller and is not what a rate limiter counts.
  nodeCalls: fixturePath ? null : nodeCalls,
  bodyStore: bodyStoreArg || bodyFile ? bodyStoreCalls : null,
};

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`\ntransaction ${report.txHash}`);
  console.log(`block ${report.l2BlockNumber} (index ${report.txIndexInBlock}), `
    + `pre-state read at ${report.preStateReadAt}, contracts resolved as of ${report.contractReferenceBlock}`);
  console.log(`hydration: ${report.rounds} round(s), `
    + `${report.seedSize.nullifiers} nullifier(s) + ${report.seedSize.publicData} public-data leaf/leaves seeded`);
  console.log(`executed:  ${report.instructionsExecuted} instruction(s)`);
  console.log(`revertCode: published ${report.published.revertCode}, replayed ${report.replayed.revertCode}`);
  console.log(`published effects reproduced: ${report.verdict.reproduced ? 'YES' : 'NO'} `
    + `(${report.verdict.matched} matched, ${report.verdict.mismatched} mismatched)`);
  for (const m of report.mismatches) {
    console.log(`   MISMATCH ${m.field}: published ${m.published} replayed ${m.replayed}`);
  }
  if (report.nodeCalls) {
    console.log(`node calls: ${report.nodeCalls.rpcRequests} JSON-RPC request(s) in `
      + `${report.nodeCalls.httpPosts} HTTP POST(s)`
      + (report.bodyStore ? `, plus ${report.bodyStore.gets} body-store GET(s)` : ''));
    for (const [m, n] of Object.entries(report.nodeCalls.byMethod).sort((a, b) => b[1] - a[1])) {
      console.log(`   ${String(n).padStart(4)}  ${m}`);
    }
  }
  console.log('\ntree roots — EXPECTED TO DIFFER, and the reason travels with the outcome:');
  for (const d of report.roots) {
    console.log(`   ${d.tree.padEnd(20)} resident ${d.resident.slice(0, 18)}…  chain ${d.chain.slice(0, 18)}…  ${d.agrees ? 'AGREES' : 'differs'}`);
  }
}

/**
 * WRITE THE FIXTURE. CALLED FROM THE SUCCESS PATH *AND* FROM A REFUSED REPLAY.
 *
 * THE SUBJECT IS PERISHABLE AND THAT IS THE WHOLE REASON THIS IS A FUNCTION. `getTxByHash` serves
 * a transaction for a matter of hours; `0x1e984eaa…` was captured, refused, and by the next run the
 * node answered `not found` for it. The first version of this tool wrote the fixture only after a
 * converged replay, so the one outcome that NEEDS a fixture to iterate on — the module refusing —
 * was exactly the outcome that destroyed the evidence. A refusal is a finding, and a finding you
 * cannot re-open is a finding you have to re-discover from a different subject every time.
 *
 * A SALVAGE FIXTURE SAYS SO IN ITS OWN PROVENANCE. `replayReport` is null and `replayRefused`
 * carries the module's sentence, so nothing can read a salvage as a converged capture. It also
 * carries NO wrong-block control calls, because the control pass runs after the subject and a
 * refused subject never reaches it — `controlPassRecorded` states that rather than leaving a reader
 * to infer it from a shorter call list.
 */
async function writeCapture(report, refusal) {
  const nodeInfo = await client.getNodeInfo();
  const fixture = {
    format: SETTLED_FIXTURE_FORMAT,
    provenance: {
      endpoint: url,
      chain: chainNameFor(nodeInfo),
      l1ChainId: nodeInfo.l1ChainId,
      rollupVersion: nodeInfo.rollupVersion,
      l1RollupAddress: nodeInfo.l1ContractAddresses.rollupAddress.toString(),
      nodeVersion: nodeInfo.nodeVersion,
      capturedAt: new Date().toISOString(),
      capturedBy: 'replay/tools/replay_settled_transaction.mjs --capture',
      txHash: settled.txHash,
      l2BlockNumber: settled.l2BlockNumber,
      txIndexInBlock: settled.txIndexInBlock,
      chainTipAtCapture: await client.getBlockNumber(),
      contractReferenceBlock: settled.contracts[0]?.resolvedAsOf ?? 'latest',
      contractReferenceBlockRequested: 'settling-block',
      replayReport: report,
      replayRefused: refusal,
      // A private-only transaction runs no pass at all, so none was recorded.
      controlPassRecorded: refusal === null && report?.outcome !== 'private-only',
      nodeReported: {
        revertCode: settled.revertCode,
        l2BlockHash: settled.l2BlockHash,
        transactionFee: settled.txEffect.data.transactionFee.toString(),
        enqueuedPublicCalls: settled.publicHalf.enqueuedCalls,
        hasTeardown: settled.publicHalf.hasTeardown,
        publicCallTargets: settled.contracts.map(c => c.address),
        contracts: settled.contracts.map(c => ({
          address: c.address, contractClassId: c.contractClassId,
          originalContractClassId: c.originalContractClassId,
          packedBytecodeBytes: c.packedBytecodeBytes,
        })),
        publishedEffects: {
          noteHashes: settled.txEffect.data.noteHashes.length,
          nullifiers: settled.txEffect.data.nullifiers.length,
          privateLogs: settled.txEffect.data.privateLogs.length,
          publicLogs: settled.txEffect.data.publicLogs.length,
          publicDataWrites: settled.txEffect.data.publicDataWrites.length,
          contractClassLogs: settled.txEffect.data.contractClassLogs.length,
          l2ToL1Msgs: settled.txEffect.data.l2ToL1Msgs.length,
        },
        globalVariables: {
          blockNumber: settled.blockData.header.globalVariables.blockNumber,
          timestamp: String(settled.blockData.header.globalVariables.timestamp),
          chainId: settled.blockData.header.globalVariables.chainId.toString(),
          version: settled.blockData.header.globalVariables.version.toString(),
          feePerDaGas: String(settled.blockData.header.globalVariables.gasFees.feePerDaGas),
          feePerL2Gas: String(settled.blockData.header.globalVariables.gasFees.feePerL2Gas),
        },
        stateReference: {
          noteHashTreeRoot: settled.blockData.header.state.partial.noteHashTree.root.toString(),
          nullifierTreeRoot: settled.blockData.header.state.partial.nullifierTree.root.toString(),
          publicDataTreeRoot: settled.blockData.header.state.partial.publicDataTree.root.toString(),
          l1ToL2MessageTreeRoot: settled.blockData.header.state.l1ToL2MessageTree.root.toString(),
          archiveRoot: settled.blockData.archive.root.toString(),
        },
      },
      fabricatedProbes: {
        note: 'This L2 recording contains NO fabricated values. Every call in it is a call the '
          + 'replay itself made against a live node. L1\'s fixtures carry deliberate probes for '
          + 'their refusal controls; this one does not, and says so rather than leaving the field out.',
      },
      versionHeaders: {
        onBatchPost: sink.batchHeaders,
        // Keyed by HEADER NAME (x-aztec-<field, lowercased>), as onBatchPost is and as the
        // player (`fixtureFetch`) reads them back.
        onSingleObjectPost: Object.fromEntries(Object.entries(protocolVersion?.node ?? {})
          .map(([field, value]) => [`x-aztec-${field.toLowerCase()}`, value])),
        ...(protocolVersion === null ? {} : { protocolVersion }),
        note: 'onSingleObjectPost is one aztec_getNodeInfo asked as a single-object POST (probeProtocolVersion), '
          + 'and protocolVersion compares it with the pin; a difference is recorded, not refused. '
          + 'onBatchPost is what upstream\'s client SAW. This capture does not take the un-batched '
          + 'reconstruction L1\'s does — see pins.json live_chain: the proxy strips the headers on '
          + 'the batch POST upstream always sends, which is measured there and not re-measured here.',
      },
    },
    calls: sink.calls,
  };
  await writeFile(capturePath, `${JSON.stringify(fixture, null, 2)}\n`);
  console.error(`replay: wrote ${capturePath} — ${sink.calls.length} recorded call(s)`
    + (refusal === null ? '' : ' (SALVAGE: the replay was refused; see provenance.replayRefused)'));
}

if (capturePath) {
  await writeCapture(report, null);
}

process.exit(outcome.verdict.reproduced ? 0 : 1);
