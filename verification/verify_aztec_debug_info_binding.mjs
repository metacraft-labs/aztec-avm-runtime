#!/usr/bin/env node
// verify_aztec_debug_info_binding — an Aztec contract's debug information (`debug_symbols` and
// `file_map`) is shown at source level only when it is bound, and the binding is stated.
//
// WHAT "BOUND" MEANS HERE. The three checks in `verifyCandidate` (public bytecode byte-equal,
// artifact hash, class id) prove an artifact's BYTECODE. The artifact hash does not cover
// `debug_symbols` or `file_map`, so those checks say nothing about the debug information. Every
// resolved artifact therefore carries a `binding`:
//
//   rebuilt         a rebuild of the contract reproduced the class (not produced by this resolver)
//   pinned-package  the debug information is byte-identical to a package this repository's
//                   lockfile pins by integrity hash
//   unbound         any other origin; the recording stays at the bytecode level for that class
//
// and when two verified candidates carry different debug information the class is `unbound` with
// the refusal `debug-conflict`, whatever order the providers answered in. Corroboration counts
// source TYPES (a pinned package, an explorer), never distributor names.
//
// ARMS
//   T0  control: the installed protocol-contracts package, through the shipped offline provider
//       list, resolves FeeJuice with binding `pinned-package`, and its debug information reaches
//       the recording (positioned steps, rung 1).
//   T1  a candidate with the genuine bytecode, artifact hash and class id but different
//       `debug_symbols` / `file_map`, from an explorer provider alone: binding `unbound`, and no
//       debug information reaches the recording or the source bundles.
//   T2  the package's artifact and that candidate together, in both orders: refusal
//       `debug-conflict`, binding `unbound`, no debug information used, and the outcome is the same
//       in both orders.
//   T3  one candidate served under two distributor names of the explorer type: counted once, so not
//       corroborated.
//   T4  the same debug information from the package and from an explorer: corroborated, binding
//       `pinned-package` (the positive control for counting by type).
//   T5  the recorder path: the shipped driver resolves with the default policy and builds its
//       session rung, its source maps and its source bundles only through the binding-aware
//       helpers; driven through the real `buildSettledRecording`, an unbound class writes no source
//       position and declares rung 3, while a pinned-package class in the same transaction is
//       positioned.
//   T6  the lockfile pin: the check that marks a package `pinned-package` refuses a package whose
//       lockfile entry does not match what is installed, and a package release with no pin is
//       offered as type `other`, which resolves `unbound`.
//
// MOCKS, AND WHY EACH IS NEEDED
//   * THE EXPLORER'S HTTP ANSWER is a `fetchImpl` handed to the SHIPPED `aztecscanArtifactProvider`,
//     answering the candidate built here. This check runs offline (no Aztec network in tests), and
//     what is under test is how the resolver treats an explorer's answer, not the explorer.
//   * THE RECORDING WRITER is a stand-in `RecordingWriter` that records `declareRung` and the
//     position passed with each `push`. The ct writer is a wasm module this host does not build;
//     every position and rung it is handed is computed by the real `replay/src` code under test
//     (`contractSourcesFor`, `ContractSourceMap`, `buildSettledRecording`). That the real writer
//     encodes a position it is given is covered by the L5 recording arms.
//   * THE CONTRACT CLASS is the one the installed FeeJuice artifact itself registers (see the two
//     measured constants below), not a captured chain class: the installed release
//     does not reproduce the deployed FeeJuice class, and the property under test is a property of
//     the resolver, not of one deployment.
//   * THE ALTERED CANDIDATE is the installed FeeJuice with every `public_dispatch` debug span
//     shifted, every source text changed and every function location renamed, and its bytecode
//     untouched. It passes the three bytecode checks, which T1 asserts first so the arm cannot pass
//     on a candidate that never verified.
//
// MUTATIONS THAT MUST TURN THIS RED (each measured by hand when the check was written):
//   * drop the `debug-conflict` refusal in `resolveContractArtifact`           -> T2
//   * count corroboration by distributor name instead of source type          -> T3
//   * make `sourceLevelResolutions` ignore the binding (keep every resolved)   -> T1, T2, T5
//   * have the driver hand contractSourcesFor anything but its resolutions     -> T5 (the driver
//     arm is a SOURCE-TEXT match on the driver, not a run of it: the driver needs a node fixture
//     and the ct writer, neither available offline)
//   * type the explorer provider's candidates `pinned-package`                -> T1, T3, T4
//   * drop the install-record comparison from `lockfilePinOf`                 -> T6
//   * drop the registry-tarball comparison from `lockfilePinOf`               -> T6
//
// Offline: no network, no avm.wasm, no ct writer. Writes only a scratch copy of a lockfile under
// $TMPDIR (or the OS temp directory) for T6.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { harness, mod, root } from './_intra_block_fixtures.mjs';

const NM = 'replay/node_modules';
const { loadContractArtifact } = await mod(`${NM}/@aztec-labs/stdlib/dest/abi/index.js`);
const { computeArtifactHash, computeContractClassId, computePublicBytecodeCommitment } =
  await mod(`${NM}/@aztec-labs/stdlib/dest/contract/index.js`);
const { Fr } = await mod(`${NM}/@aztec-labs/foundation/dest/curves/bn254/index.js`);
const resolution = await mod('replay/src/artifact_resolution.ts');
const providers = await mod('replay/src/artifact_providers.ts');
const recording = await mod('replay/src/recording.ts');
const { ContractSourceMap } = await mod('ct-host/src/source_map.ts');
const sources = await mod('replay/tools/artifact_sources.mjs');
const { resolveContractArtifact } = resolution;
const { artifactCrypto } = sources;
const { A, arm, done } = harness('verify_aztec_debug_info_binding');

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const PACKAGE_ROOT = join(root, NM, '@aztec-labs', 'protocol-contracts');
const rawText = readFileSync(join(PACKAGE_ROOT, 'artifacts', 'FeeJuice.json'), 'utf8');
const genuine = () => JSON.parse(rawText);
const fnOf = (raw, name) => raw.functions.find((f) => f.name === name);

// The class the installed artifact registers, as the four strings the resolver reads.
//
// `privateFunctionsRoot` and the class id are the values upstream's `getContractClassFromArtifact`
// returns for the installed @aztec-labs/protocol-contracts 6.0.0 FeeJuice (measured 2026-12-19 under
// Node 26). That function is not called here: it hashes the private functions' verification keys
// through bb.js, which throws `Unknown type name in NamedUnion deserialization: MegaAppVkAsFields`
// under the dev shell's Node 24. The resolver takes `privateFunctionsRoot` as given, so the rest is
// recomputed live and the class id is checked against the measured one before any arm runs.
const REGISTERED_PRIVATE_FUNCTIONS_ROOT = '0x056ab6386ea8654985dc89dc9f083b0e002df2459f12866bf498b0b5546412ff';
const REGISTERED_CLASS_ID = '0x1fa4d16bbcc242b144b07ee9a424083ee404ed9ce11037b24c465057b6a92c59';
const loadedGenuine = loadContractArtifact(genuine());
const dispatchBytecode = Buffer.from(fnOf(genuine(), 'public_dispatch').bytecode, 'base64');
const genuineArtifactHash = (await computeArtifactHash(loadedGenuine)).toString();
const derivedClassId = (await computeContractClassId({
  artifactHash: Fr.fromHexString(genuineArtifactHash),
  privateFunctionsRoot: Fr.fromHexString(REGISTERED_PRIVATE_FUNCTIONS_ROOT),
  publicBytecodeCommitment: await computePublicBytecodeCommitment(dispatchBytecode),
})).toString();
if (derivedClassId !== REGISTERED_CLASS_ID) {
  throw new Error(`the installed FeeJuice no longer registers class ${REGISTERED_CLASS_ID} `
    + `(derived ${derivedClassId}); re-measure the two constants above`);
}
const contractClass = {
  id: derivedClassId,
  artifactHash: genuineArtifactHash,
  privateFunctionsRoot: REGISTERED_PRIVATE_FUNCTIONS_ROOT,
  packedBytecode: dispatchBytecode.toString('base64'),
};

/** The installed FeeJuice with its debug information changed and its bytecode left alone. */
function altered() {
  const raw = genuine();
  const dispatch = fnOf(raw, 'public_dispatch');
  const symbols = JSON.parse(inflateRawSync(Buffer.from(dispatch.debug_symbols, 'base64')).toString('utf8'));
  for (const info of symbols.debug_infos) {
    for (const loc of info.location_tree.locations) {
      loc.value.span.start += 7;
      loc.value.span.end += 7;
    }
  }
  dispatch.debug_symbols = deflateRawSync(Buffer.from(JSON.stringify(symbols))).toString('base64');
  for (const entry of Object.values(raw.file_map)) {
    entry.source = `// different text\n${entry.source}`;
    for (const loc of entry.function_locations ?? []) loc.name = `other_${loc.name}`;
  }
  return raw;
}

const ADDRESS_A = `0x${'0'.repeat(63)}5`;
const ADDRESS_B = `0x${'0'.repeat(63)}6`;

// The shipped offline provider list: the installed package, through the lockfile check.
const packageProvider = () => sources.liveChainProviders()[0];

// The shipped explorer provider over an answer built here (see MOCKS).
function explorerProvider(raw, baseUrl = 'https://explorer.invalid/v1/key') {
  const fetchImpl = async () => new Response(JSON.stringify(raw), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  return providers.aztecscanArtifactProvider({ baseUrl, fetchImpl });
}

// A hand-built provider of one explorer-type candidate under a distributor name of our choosing.
const namedExplorer = (distributor, raw) => async () => [{
  distributor, sourceType: 'explorer', origin: `${distributor}:test`, raw,
}];

const resolve = (address, providerList, options) =>
  resolveContractArtifact(address, contractClass, providerList, artifactCrypto, options);

/** The fields an outcome is compared on across provider orders. */
const outcomeOf = (r) => JSON.stringify({
  resolved: r.resolved, binding: r.binding, refusal: r.bindingRefusal,
  corroboration: r.corroboration, types: r.agreeingSourceTypes,
});

/** Every pc the artifact's `brillig_locations` keys, sorted. */
const mappedPcsOf = (debugInfo) => [...new Set(
  Object.values(debugInfo.brillig_locations).flatMap((o) => Object.keys(o).map(Number)),
)].sort((a, b) => a - b);

/** `buildSettledRecording` through a writer that records the rungs and positions it is handed. */
function recordThrough(sourceList, stepsByAddress) {
  const rungs = new Map();
  const pushes = [];
  let pathIds = 0;
  const writer = {
    declareRung: (address, rung) => rungs.set(Buffer.from(address).toString('hex'), rung),
    call: () => {},
    returnFrame: () => {},
    push: (event, position) => pushes.push({ address: Buffer.from(event.contractAddress).toString('hex'), position }),
    logEvent: () => {},
    internPath: () => pathIds++,
    close: () => ({ container: new Uint8Array(0), events: pushes.length, callsOpened: 0, logEvents: 0,
      stepsPositioned: pushes.filter((p) => p.position !== undefined).length,
      stepsUnpositioned: pushes.filter((p) => p.position === undefined).length, writerKind: 0 }),
  };
  const bytesOf = (address) => Buffer.from(address.slice(2).padStart(64, '0'), 'hex');
  const steps = [];
  // One call context per contract, in order.
  stepsByAddress.forEach(([address, pcs], contextId) => {
    for (const pc of pcs) {
      steps.push({ contextId, pc, opcode: 1, gasUsed: { l2Gas: 1, daGas: 0 },
        contractAddress: new Uint8Array(bytesOf(address)) });
    }
  });
  const settled = {
    txHash: `0x${'1'.repeat(64)}`, l2BlockNumber: 1, l2BlockHash: `0x${'0'.repeat(64)}`, txIndexInBlock: 0,
    revertCode: 0, source: { url: 'offline://verify_aztec_debug_info_binding' },
    contracts: stepsByAddress.map(([address]) => ({ address, resolvedAsOf: 1 })),
    privateHalf: { status: 'unavailable', origin: 'offline', reason: 'not part of this check' },
  };
  const outcome = {
    instructionsExecuted: steps.length, preStateBlock: 0, revertCode: 0,
    verdict: { reproduced: true, matched: 0, mismatched: 0, comparisons: [] },
    roots: { declarations: [], reason: 'not compared in this check', anyAgrees: false },
    rounds: [],
  };
  recording.buildSettledRecording(writer, settled, outcome, steps, sourceList);
  return { rungs, pushes, hexOf: (address) => address.slice(2).padStart(64, '0') };
}

const makeMap = (debugInfo, length, files) => new ContractSourceMap(debugInfo, length, files, () => 0);

// ---------------------------------------------------------------------------------------------
// T0 — control
// ---------------------------------------------------------------------------------------------
let pinned;
await arm('T0 the pinned package resolves FeeJuice with binding pinned-package', async () => {
  pinned = await resolve(ADDRESS_A, [packageProvider()]);
  A.equal(pinned.resolved, true, `the installed FeeJuice did not resolve: ${pinned.reason}`);
  A.equal(pinned.artifact.sourceType, 'pinned-package', 'the installed package was not offered as pinned-package');
  A.equal(pinned.binding, 'pinned-package', `binding is ${pinned.binding}`);
  A.equal(pinned.bindingRefusal, null, `refusal is ${pinned.bindingRefusal}`);
  A.ok(pinned.artifact.files.size > 0, 'the control artifact carries no source files');
  A.equal(resolution.sourceLevelResolutions([pinned]).length, 1, 'a pinned-package class is not source level');
});

await arm('T0 the pinned package\'s debug information reaches the recording', async () => {
  A.equal(typeof recording.contractSourcesFor, 'function', 'recording.ts exports no contractSourcesFor');
  const list = recording.contractSourcesFor([pinned], makeMap);
  A.equal(list.length, 1);
  A.equal(list[0].binding, 'pinned-package');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 8);
  const { rungs, pushes, hexOf } = recordThrough(list, [[ADDRESS_A, pcs]]);
  A.equal(rungs.get(hexOf(ADDRESS_A)), recording.RUNG_SOURCE_VALUE);
  A.ok(pushes.every((p) => p.position !== undefined), 'a step of the pinned class carries no position');
});

// ---------------------------------------------------------------------------------------------
// T1 — explorer alone
// ---------------------------------------------------------------------------------------------
let explorerOnly;
await arm('T1 the altered candidate passes the three bytecode checks (precondition)', async () => {
  const v = await resolution.verifyCandidate(
    { distributor: 'aztecscan', sourceType: 'explorer', origin: 'test', raw: altered() },
    contractClass, artifactCrypto);
  A.equal(v.fault, undefined, `the altered candidate did not verify: ${v.fault} ${v.detail}`);
  A.notEqual(v.debugDigest, pinned.artifact.debugDigest, 'the altered candidate has the same debug digest');
});

await arm('T1 an explorer-only class resolves unbound', async () => {
  explorerOnly = await resolve(ADDRESS_B, [explorerProvider(altered())]);
  A.equal(explorerOnly.resolved, true, 'the bytecode-level proof was lost');
  A.equal(explorerOnly.artifact.sourceType, 'explorer', `source type is ${explorerOnly.artifact.sourceType}`);
  A.equal(explorerOnly.binding, 'unbound', `binding is ${explorerOnly.binding}`);
});

await arm('T1 no debug information from an unbound class reaches the recorder or the bundles', async () => {
  A.equal(typeof resolution.sourceLevelResolutions, 'function', 'artifact_resolution.ts exports no sourceLevelResolutions');
  A.deepEqual(resolution.sourceLevelResolutions([explorerOnly]), []);
  A.equal(typeof recording.contractSourcesFor, 'function', 'recording.ts exports no contractSourcesFor');
  A.deepEqual(recording.contractSourcesFor([explorerOnly], makeMap), []);
  A.equal(typeof resolution.sourceBundlesFor, 'function', 'artifact_resolution.ts exports no sourceBundlesFor');
  A.deepEqual(resolution.sourceBundlesFor([explorerOnly]), []);
});

// ---------------------------------------------------------------------------------------------
// T2 — conflicting debug information
// ---------------------------------------------------------------------------------------------
await arm('T2 package + explorer with different debug information refuses as debug-conflict, either order', async () => {
  const packageFirst = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(altered())]);
  const explorerFirst = await resolve(ADDRESS_A, [explorerProvider(altered()), packageProvider()]);
  for (const [label, r] of [['package first', packageFirst], ['explorer first', explorerFirst]]) {
    A.equal(r.resolved, true, `${label}: the bytecode-level proof was lost`);
    A.equal(r.bindingRefusal, 'debug-conflict', `${label}: refusal is ${r.bindingRefusal}`);
    A.equal(r.binding, 'unbound', `${label}: binding is ${r.binding}`);
    A.deepEqual(resolution.sourceLevelResolutions([r]), [], `${label}: a conflicting class is source level`);
    A.deepEqual(recording.contractSourcesFor([r], makeMap), [], `${label}: debug information was used`);
  }
  A.equal(outcomeOf(packageFirst), outcomeOf(explorerFirst), 'the provider order changed the outcome');
  A.equal(packageFirst.artifact.debugDigest, explorerFirst.artifact.debugDigest,
    'the provider order changed which candidate is reported');
});

// ---------------------------------------------------------------------------------------------
// T3 — two names, one type
// ---------------------------------------------------------------------------------------------
await arm('T3 one candidate under two explorer names is not corroborated', async () => {
  const r = await resolve(ADDRESS_B, [explorerProvider(altered()), namedExplorer('explorer-mirror', altered())]);
  A.equal(r.resolved, true);
  A.deepEqual([...r.agreeingDistributors].sort(), ['aztecscan', 'explorer-mirror'],
    'the precondition (two names) does not hold');
  A.equal(r.corroboration, 'single-distributor', `corroboration is ${r.corroboration}`);
  A.deepEqual(r.agreeingSourceTypes, ['explorer'], `agreeing source types are ${JSON.stringify(r.agreeingSourceTypes)}`);
  A.equal(r.binding, 'unbound', `binding is ${r.binding}`);
  const strict = await resolve(ADDRESS_B, [explorerProvider(altered()), namedExplorer('explorer-mirror', altered())],
    { requireCorroboration: true });
  A.equal(strict.resolved, false, 'requireCorroboration accepted two names of one type');
});

// ---------------------------------------------------------------------------------------------
// T4 — two types, same debug information
// ---------------------------------------------------------------------------------------------
await arm('T4 the same debug information from a package and an explorer is corroborated', async () => {
  const r = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(genuine())]);
  A.equal(r.resolved, true);
  A.equal(r.corroboration, 'corroborated', `corroboration is ${r.corroboration}`);
  A.deepEqual(r.agreeingSourceTypes, ['explorer', 'pinned-package'],
    `agreeing source types are ${JSON.stringify(r.agreeingSourceTypes)}`);
  A.equal(r.bindingRefusal, null, `refusal is ${r.bindingRefusal}`);
  A.equal(r.binding, 'pinned-package', `binding is ${r.binding}`);
  const strict = await resolve(ADDRESS_A, [packageProvider(), explorerProvider(genuine())],
    { requireCorroboration: true });
  A.equal(strict.resolved, true, `requireCorroboration refused two source types: ${strict.reason}`);
});

// ---------------------------------------------------------------------------------------------
// T5 — the recorder path
// ---------------------------------------------------------------------------------------------
await arm('T5 the driver resolves with the default policy and records only through the binding-aware helpers', async () => {
  const driver = readFileSync(join(root, 'replay/tools/replay_settled_transaction.mjs'), 'utf8');
  const calls = [...driver.matchAll(/resolveContractArtifact\(([\s\S]*?)\);/g)].map((m) => m[1]);
  A.equal(calls.length, 1, `expected one resolveContractArtifact call, found ${calls.length}`);
  const args = calls[0].split(',').map((s) => s.trim()).filter(Boolean);
  A.equal(args.length, 4, `the driver passes ${args.length} argument(s); the default policy is four`);
  A.match(driver, /sourceLevelResolutions\(artifactResolutions\)/, 'the session rung is not taken from sourceLevelResolutions');
  A.match(driver, /contractSourcesFor\(artifactResolutions,/, 'the source maps are not built by contractSourcesFor');
  A.match(driver, /sourceBundlesFor\(artifactResolutions\)/, 'the source bundles are not built by sourceBundlesFor');
  A.doesNotMatch(driver, /artifact\.debugInfo/, 'the driver reads debugInfo directly, around the binding');
});

await arm('T5 an unbound class writes no source position; a pinned class in the same transaction does', async () => {
  const both = [pinned, { ...explorerOnly, address: ADDRESS_B }];
  const list = recording.contractSourcesFor(both, makeMap);
  A.deepEqual(list.map((s) => s.address), [ADDRESS_A], 'contractSourcesFor kept an unbound class');
  const pcs = mappedPcsOf(pinned.artifact.debugInfo).slice(0, 8);
  const { rungs, pushes, hexOf } = recordThrough(list, [[ADDRESS_A, pcs], [ADDRESS_B, pcs]]);
  const ofB = pushes.filter((p) => p.address === hexOf(ADDRESS_B));
  const ofA = pushes.filter((p) => p.address === hexOf(ADDRESS_A));
  A.equal(ofB.length, pcs.length);
  A.ok(ofB.every((p) => p.position === undefined), 'a step of the unbound class carries a source position');
  A.equal(rungs.get(hexOf(ADDRESS_B)), recording.RUNG_BYTECODE_VALUE);
  A.ok(ofA.every((p) => p.position !== undefined), 'the pinned class lost its positions');
  const bundles = resolution.sourceBundlesFor(both);
  A.deepEqual(bundles.map((b) => [b.address, b.binding]), [[ADDRESS_A, 'pinned-package']]);
});

// ---------------------------------------------------------------------------------------------
// T6 — the lockfile pin
// ---------------------------------------------------------------------------------------------
await arm('T6 the lockfile check pins the installed package and refuses a mismatched lockfile', async () => {
  A.equal(typeof sources.lockfilePinOf, 'function', 'artifact_sources.mjs exports no lockfilePinOf');
  const name = sources.PROTOCOL_CONTRACTS_PACKAGE;
  const ok = sources.lockfilePinOf(PACKAGE_ROOT, name);
  A.equal(ok.pinned, true, `the installed package is not pinned: ${ok.reason}`);
  A.match(ok.integrity, /^sha512-/);
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'debug-binding-'));
  try {
    const lock = JSON.parse(readFileSync(join(root, 'replay/package-lock.json'), 'utf8'));
    lock.packages[`node_modules/${name}`].integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
    const altLock = join(scratch, 'package-lock.json');
    writeFileSync(altLock, JSON.stringify(lock));
    const refused = sources.lockfilePinOf(PACKAGE_ROOT, name, { lockfilePath: altLock });
    A.equal(refused.pinned, false, 'a lockfile whose integrity differs from the install was accepted');
    A.match(refused.reason, /integrity/);
    // A lock entry at the right version and integrity, but resolved from somewhere other than the
    // registry's tarball for that release, is not a pin.
    const local = JSON.parse(readFileSync(join(root, 'replay/package-lock.json'), 'utf8'));
    local.packages[`node_modules/${name}`].resolved = 'file:../vendor/protocol-contracts-6.0.0.tgz';
    const localLock = join(scratch, 'package-lock.local.json');
    writeFileSync(localLock, JSON.stringify(local));
    const notRegistry = sources.lockfilePinOf(PACKAGE_ROOT, name, { lockfilePath: localLock });
    A.equal(notRegistry.pinned, false, 'a lock entry resolved from a file: tarball was accepted');
    A.match(notRegistry.reason, /resolves node_modules\/\S+ from "file:/, `refused for another reason: ${notRegistry.reason}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await arm('T6 a package release without a pin is type other and resolves unbound', async () => {
  const release = sources.readPackageArtifacts(PACKAGE_ROOT, sources.PROTOCOL_CONTRACTS_PACKAGE);
  const r = await resolve(ADDRESS_A, [providers.packageArtifactProvider([release])]);
  A.equal(r.resolved, true);
  A.equal(r.artifact.sourceType, 'other', `source type is ${r.artifact.sourceType}`);
  A.equal(r.binding, 'unbound', `binding is ${r.binding}`);
});

done();
