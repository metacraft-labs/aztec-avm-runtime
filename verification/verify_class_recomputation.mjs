// verify_class_recomputation — a contract class the node no longer serves is bound by
// recomputation from a pinned artifact, and only by an artifact that hashes to the executed id.
//
// The case is the measured one: aztec-testnet's FeeJuice at 0x…03 executed class 0x1f85d8b9… in
// this campaign's captures, and the node now answers null for that id. The class and its artifact
// hash as the chain served them are replay/fixtures/chain_contract_classes.json; the artifact is
// @aztec/protocol-contracts@5.3.0-nightly.20260819's FeeJuice, read out of the pinned, re-hashed
// tarball (AZTEC_PINNED_RELEASE_FETCHES, the dev shell's); the recomputation runs on the
// @aztec/stdlib of that same release, installed in replay/ and verified against its lockfile.
//
// ARMS
//   R1  the correct artifact recomputes to the captured class id AND artifact hash (and the
//       captured private-functions root and bytecode);
//   R2  the use is RECORDED: class id, artifact release, the tarball's sha256 and integrity, and
//       the stdlib and foundation pins it ran on;
//   R3  the node's answer is used whenever it has one, and the recomputer is then never called;
//       only a null from the node recomputes;
//   R4  a DIFFERENT RELEASE's artifact refuses: (a) offered as its own release (6.0.0), it has no
//       recomputer and is refused as no-recomputer-for-release; (b) forced through the 5.3
//       recomputer under the 5.3 label, it does not bind either;
//   R5  a ONE-BYTE-CHANGED public bytecode refuses (class-id-mismatch);
//   R6  a SWAPPED privateFunctionsRoot refuses (class-id-mismatch);
//   R7  an artifact hash other than the captured one refuses (artifact-hash-mismatch), and no
//       pinned release at all refuses by name;
//   R8  end to end: resolveExecutedClass with a node that answers null resolves FeeJuice at
//       pinned-package, and the resolution and its class binding carry the recomputed source;
//   R9  the pins are checked: a reviewed entry with no sha256, or a different one, is refused at
//       load; a recomputer install that does not declare an exact version yields no recomputer.
//
// MUTATION (--mutate): the module with `classIdBinds` answering true for every pair, imported from
// a scratch copy. R5 and R6 must go RED (the changed artifact and the swapped root then bind).
//
// MOCKS, JUSTIFIED. The node is a function answering `null` or the captured class: the real
// testnet node does answer null for 0x1f85d8b9… today, but a check that needs the network and a
// node's current state is a check that changes verdict on someone else's schedule; the captured
// class is the recording of the chain's answer, not an invention. The R6 recomputer wraps the real
// one and replaces one field of its answer, which is the defect the arm is about. Everything else
// is real: the pinned tarball, the installed 5.3 stdlib and bb.js, the real resolver.
//
// Run: just verify-class-recomputation   (in the dev shell; the recipe also runs --mutate)

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { harness, mod, root } from './_intra_block_fixtures.mjs';

const MUTATE = process.argv.includes('--mutate');
const NAME = MUTATE ? 'verify_class_recomputation --mutate' : 'verify_class_recomputation';
const { A, arm, done } = harness(NAME, { timeoutMs: 120000 });

if (!process.env.AZTEC_PINNED_RELEASE_FETCHES) {
  console.log(`${NAME}: AZTEC_PINNED_RELEASE_FETCHES is not set: run it in the dev shell (nix develop)`);
  process.exit(2);
}

const resolution = await mod('replay/src/artifact_resolution.ts');
const sources = await mod('replay/tools/artifact_sources.mjs');

// Under --mutate, the module under test is a copy whose one comparison always binds.
let rec;
let mutantDir = null;
if (MUTATE) {
  mutantDir = join(root, 'replay', '.g3-mutant-src');
  mkdirSync(mutantDir, { recursive: true });
  const src = readFileSync(join(root, 'replay/src/class_recomputation.ts'), 'utf8');
  const needle = '  return sameField(recomputedFromPreimage, executedClassId);';
  if (src.split(needle).length !== 2) throw new Error('the mutation site is not exactly once in class_recomputation.ts');
  writeFileSync(join(mutantDir, 'class_recomputation.ts'), src
    .replace(needle, '  return recomputedFromPreimage.length >= 0 && executedClassId.length >= 0; // MUTANT: always binds')
    .replace("from './artifact_resolution.ts'", "from '../src/artifact_resolution.ts'"));
  rec = await import(pathToFileURL(join(mutantDir, 'class_recomputation.ts')).href);
} else {
  rec = await mod('replay/src/class_recomputation.ts');
}

const fixture = JSON.parse(readFileSync(join(root, 'replay/fixtures/chain_contract_classes.json'), 'utf8'));
const CAPTURED = fixture.chains['aztec-testnet'].contracts.feeJuice;
const CLASS = CAPTURED.class;
const TOKEN_ROOT = fixture.chains['aztec-testnet'].contracts.thirdPartyToken.class.privateFunctionsRoot;
const TARBALL_SHA256 = '808ea3d67e1b6aff9c9d1e691c8f89bf51b7af7df9d38ea9b265e6ed699a320c';
const RELEASE_VERSION = '5.3.0-nightly.20260819';

const releases = sources.pinnedReleaseFetches();
const pinned = releases.find(r => r.packageName === '@aztec/protocol-contracts' && r.version === RELEASE_VERSION);
const { recomputers, absent } = sources.classRecomputers();
const asLike = (c) => ({ id: c.id, artifactHash: c.artifactHash, privateFunctionsRoot: c.privateFunctionsRoot,
  packedBytecode: c.packedBytecode });
const only = (r, names) => ({ ...r, artifacts: Object.fromEntries(names.map(n => [n, r.artifacts[n]])) });

// The FeeJuice artifact with ONE byte of its public bytecode changed.
function oneByteChanged(raw) {
  const copy = JSON.parse(JSON.stringify(raw));
  const fn = copy.functions.find(f => f.name === 'public_dispatch');
  const bytes = Buffer.from(fn.bytecode, 'base64');
  bytes[bytes.length >> 1] ^= 0x01;
  fn.bytecode = bytes.toString('base64');
  return copy;
}

// R6's recomputer: the real one, with one field of its answer replaced.
const swappingRoot = (real) => ({ ...real, recompute: async (raw) => ({ ...(await real.recompute(raw)),
  privateFunctionsRoot: TOKEN_ROOT }) });

const red = {};
const expectRefusal = async (label, run, refusal) => {
  const r = await run();
  if (MUTATE) { red[label] = r.ok === true; return; }
  A.equal(r.ok, false, `${label}: it bound`);
  A.ok(r.attempts.some(a => a.refusal === refusal), `${label}: refusals ${JSON.stringify(r.attempts.map(a => a.refusal))}`);
};

if (!MUTATE) {
  await arm('setup: the pinned release and its recomputer are present and verified', async () => {
    A.ok(pinned, `no pinned ${RELEASE_VERSION} release among ${releases.map(r => r.version)}`);
    A.equal(pinned.tarballSha256, TARBALL_SHA256);
    A.ok(recomputers.has(RELEASE_VERSION), `no recomputer: ${JSON.stringify(absent)}`);
    A.deepEqual(recomputers.get(RELEASE_VERSION).verifiedWith.map(p => `${p.name}@${p.version}`),
      [`@aztec/stdlib@${RELEASE_VERSION}`, `@aztec/foundation@${RELEASE_VERSION}`]);
  });

  await arm('R1 the correct artifact recomputes to the captured class id AND artifact hash', async () => {
    const r = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])], recomputers,
      { expectedArtifactHash: CLASS.artifactHash });
    A.equal(r.ok, true, `refused: ${r.reason} ${JSON.stringify(r.attempts)}`);
    A.equal(r.contractClass.id, CLASS.id);
    A.equal(r.contractClass.artifactHash, CLASS.artifactHash);
    A.equal(r.contractClass.privateFunctionsRoot, CLASS.privateFunctionsRoot);
    A.equal(r.contractClass.packedBytecode, CLASS.packedBytecode, 'the recomputed bytecode is not the captured');
  });

  await arm('R2 the use is recorded: class id, release, tarball sha256 and the stdlib pins', async () => {
    const r = await rec.recomputeContractClass(CLASS.id, releases, recomputers);
    A.equal(r.ok, true);
    A.deepEqual({ ...r.source, recomputedWith: r.source.recomputedWith.map(p => p.name) }, {
      kind: 'recomputed', classId: CLASS.id, artifactRelease: `@aztec/protocol-contracts@${RELEASE_VERSION}`,
      artifact: 'FeeJuice', tarballSha256: TARBALL_SHA256, tarballIntegrity: pinned.pin.integrity,
      recomputedWith: ['@aztec/stdlib', '@aztec/foundation'] });
  });

  await arm('R3 the node answers first; only its null recomputes', async () => {
    let calls = 0;
    const counting = new Map([[RELEASE_VERSION, { ...recomputers.get(RELEASE_VERSION),
      recompute: async (raw) => { calls += 1; return recomputers.get(RELEASE_VERSION).recompute(raw); } }]]);
    const served = await rec.contractClassFor(CLASS.id, async () => asLike(CLASS), releases, counting);
    A.deepEqual(served.source, { kind: 'node' });
    A.equal(served.contractClass.id, CLASS.id);
    A.equal(calls, 0, 'the recomputer ran although the node served the class');
    const gone = await rec.contractClassFor(CLASS.id, async () => null, releases, counting);
    A.equal(gone.source?.kind, 'recomputed');
    A.ok(calls > 0, 'a null from the node did not recompute');
  });
}

if (!MUTATE) {
  await arm('R4 a different release\'s artifact: no recomputer for its release, and no binding under 5.3', async () => {
    const v6 = JSON.parse(readFileSync(join(root, 'replay/node_modules/@aztec-labs/protocol-contracts/artifacts/FeeJuice.json'), 'utf8'));
    const ownRelease = { packageName: '@aztec-labs/protocol-contracts', version: '6.0.0', artifacts: { FeeJuice: v6 },
      pin: { name: '@aztec-labs/protocol-contracts', version: '6.0.0', integrity: 'sha512-x' }, tarballSha256: '0'.repeat(64) };
    const a = await rec.recomputeContractClass(CLASS.id, [ownRelease], recomputers);
    A.equal(a.ok, false);
    A.deepEqual(a.attempts.map(x => x.refusal), ['no-recomputer-for-release']);
    const forced = await rec.recomputeContractClass(CLASS.id, [{ ...pinned, artifacts: { FeeJuice: v6 } }], recomputers);
    A.equal(forced.ok, false, '6.0.0 FeeJuice bound under the 5.3 recomputer');
    A.equal(forced.attempts.length, 1);
    A.ok(['class-id-mismatch', 'artifact-unloadable'].includes(forced.attempts[0].refusal), forced.attempts[0].refusal);
    console.log(`     (6.0.0 FeeJuice under the 5.3 recomputer: ${forced.attempts[0].refusal}: ${forced.attempts[0].detail.slice(0, 100)})`);
  });
}

await arm(`R5 a one-byte-changed public bytecode refuses${MUTATE ? ' (mutation)' : ''}`, async () => {
  await expectRefusal('R5', () => rec.recomputeContractClass(CLASS.id,
    [{ ...pinned, artifacts: { FeeJuice: oneByteChanged(pinned.artifacts.FeeJuice) } }], recomputers), 'class-id-mismatch');
  if (MUTATE) A.ok(true);
});

await arm(`R6 a swapped privateFunctionsRoot refuses${MUTATE ? ' (mutation)' : ''}`, async () => {
  await expectRefusal('R6', () => rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])],
    new Map([[RELEASE_VERSION, swappingRoot(recomputers.get(RELEASE_VERSION))]])), 'class-id-mismatch');
  if (MUTATE) A.ok(true);
});

if (MUTATE) {
  await arm('mutation: with the id comparison skipped, R5 and R6 both go RED (the bad artifact binds)', async () => {
    A.equal(red.R5, true, 'R5 still refused under the mutation: it does not depend on the id comparison');
    A.equal(red.R6, true, 'R6 still refused under the mutation: it does not depend on the id comparison');
  });
  rmSync(mutantDir, { recursive: true, force: true });
  done();
}

await arm('R7 another artifact hash refuses, and no pinned release refuses by name', async () => {
  const r = await rec.recomputeContractClass(CLASS.id, [only(pinned, ['FeeJuice'])], recomputers,
    { expectedArtifactHash: TOKEN_ROOT });
  A.equal(r.ok, false);
  A.deepEqual(r.attempts.map(x => x.refusal), ['artifact-hash-mismatch']);
  const none = await rec.contractClassFor(CLASS.id, async () => null, [], recomputers);
  A.ok('refused' in none);
  A.match(none.refused, /no longer serves class 0x1f85d8b9.*no pinned artifact recomputes/);
});

await arm('R8 end to end: a null node resolves FeeJuice at pinned-package, recorded as recomputed', async () => {
  const loaders = await sources.artifactLoaders();
  const providers = sources.liveChainProviders({ pinnedFetches: releases });
  const r = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => null, releases, recomputers,
    providers, loaders);
  A.equal(r.resolved, true, `not resolved: ${r.reason}`);
  A.equal(r.contractClassId, CLASS.id);
  A.equal(r.binding, 'pinned-package', `binding ${r.binding}`);
  A.equal(r.classSource?.kind, 'recomputed');
  A.equal(r.classSource.tarballSha256, TARBALL_SHA256);
  const [binding] = resolution.classBindingsFor([r]);
  A.deepEqual(binding.classSource, r.classSource, 'the class binding does not carry the source');
  const outputs = await mod('replay/tools/capture_outputs.mjs');
  A.deepEqual(outputs.artifactReportEntryFor(r).classSource, r.classSource, 'the report entry does not record the source');
  const unresolved = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => null, [], recomputers,
    providers, loaders);
  A.equal(unresolved.resolved, false);
  A.match(outputs.artifactReportEntryFor(unresolved).reason, /no longer serves class/);
  const viaNode = await rec.resolveExecutedClass(CAPTURED.address, CLASS.id, async () => asLike(CLASS), releases,
    recomputers, providers, loaders);
  A.deepEqual(viaNode.classSource, { kind: 'node' });
});

await arm('R9 the pins are checked: a missing or different sha256, and an install without an exact version', async () => {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'g3-pins-'));
  try {
    const manifest = JSON.parse(readFileSync(sources.PINNED_RELEASE_FETCHES_MANIFEST, 'utf8'));
    const write = (entry) => { const p = join(scratch, `m-${Math.random()}.json`);
      writeFileSync(p, JSON.stringify({ ...manifest, releases: [entry] })); return p; };
    const [entry] = manifest.releases;
    A.equal(sources.pinnedReleaseFetches({ manifestPath: write(entry) }).length, 1, 'control: the reviewed entry loads');
    const { sha256: _drop, ...noSha } = entry;
    A.throws(() => sources.pinnedReleaseFetches({ manifestPath: write(noSha) }), /records no sha256/);
    A.throws(() => sources.pinnedReleaseFetches({ manifestPath: write({ ...entry, sha256: 'f'.repeat(64) }) }),
      /has sha256 808ea3d6\S+, not the reviewed f+/);
    const install = join(scratch, 'install');
    mkdirSync(join(install, 'node_modules'), { recursive: true });
    writeFileSync(join(install, 'package.json'), JSON.stringify({ dependencies: { '@aztec/stdlib': `^${RELEASE_VERSION}` } }));
    copyFileSync(join(root, 'replay', 'package-lock.json'), join(install, 'package-lock.json'));
    const r = sources.classRecomputers({ installRoot: install });
    A.equal(r.recomputers.size, 0);
    A.match(r.absent['@aztec/stdlib'], /does not declare an exact version/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

done();
