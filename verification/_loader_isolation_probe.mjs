#!/usr/bin/env node
// _loader_isolation_probe.mjs <v6-first|v5-first> <v5-artifact.json> — one process, both stdlibs.
//
// Driven by verify_aztec_debug_info_binding T19, once per load order. A test harness and not part
// of the loader: the runtime loads both stdlibs in its own process; this exists only so the check
// can choose which one a fresh process loads FIRST. For `v5-first` the 5.x modules are imported by
// the very URLs `artifact_sources.mjs` `v5Loader` imports, before anything 6.x is, so the module
// instances v5Loader then gets are the ones loaded first.
//
// Prints one JSON line: each class verified through the real resolver with the real loaders, the
// first one verified again after the second loaded, both cross-loader refusals, and the globals
// the two paths added.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url).pathname;
const [order, v5ArtifactPath] = process.argv.slice(2);
const globalsBefore = new Set(Object.getOwnPropertyNames(globalThis));
const at = (rel) => pathToFileURL(join(ROOT, rel)).href;

if (order === 'v5-first') {
  for (const m of ['stdlib/dest/abi/index.js', 'stdlib/dest/contract/index.js',
    'foundation/dest/curves/bn254/index.js', 'foundation/dest/crypto/sha256/index.js']) {
    await import(at(`orchestration/node_modules/@aztec/${m}`));
  }
} else if (order !== 'v6-first') {
  throw new Error(`order must be v6-first or v5-first, not ${order}`);
}

const resolution = await import(at('replay/src/artifact_resolution.ts'));
const providers = await import(at('replay/src/artifact_providers.ts'));
const sources = await import(at('replay/tools/artifact_sources.mjs'));
const loaders = await sources.artifactLoaders();

const v5Raw = JSON.parse(readFileSync(v5ArtifactPath, 'utf8'));
const chain = JSON.parse(readFileSync(join(ROOT, 'replay/fixtures/chain_contract_classes.json'), 'utf8'))
  .chains['aztec-testnet'].contracts.feeJuice;
const v5Class = { id: chain.class.id, artifactHash: chain.class.artifactHash,
  privateFunctionsRoot: chain.class.privateFunctionsRoot, packedBytecode: chain.class.packedBytecode };
const v6Raw = JSON.parse(readFileSync(join(ROOT, 'replay/node_modules/@aztec-labs/protocol-contracts/artifacts/FeeJuice.json'), 'utf8'));
const v6Loaded = sources.artifactCrypto.loadContractArtifact(v6Raw);
const v6Class = {
  id: '0x1fa4d16bbcc242b144b07ee9a424083ee404ed9ce11037b24c465057b6a92c59',
  artifactHash: (await sources.artifactCrypto.computeArtifactHash(v6Loaded)).toString(),
  privateFunctionsRoot: '0x056ab6386ea8654985dc89dc9f083b0e002df2459f12866bf498b0b5546412ff',
  packedBytecode: v6Raw.functions.find((f) => f.name === 'public_dispatch').bytecode,
};
const pin5 = { name: '@aztec/protocol-contracts', version: '5.3.0-nightly.20260819', integrity: `sha512-${Buffer.alloc(64, 5).toString('base64')}`, lockfile: 'probe' };
const pin6 = { name: '@aztec-labs/protocol-contracts', version: '6.0.0', integrity: `sha512-${Buffer.alloc(64, 6).toString('base64')}`, lockfile: 'probe' };
const rel = (raw, pin) => providers.packageArtifactProvider([{ packageName: pin.name, version: pin.version,
  artifacts: { FeeJuice: raw }, pin }]);
const resolveWith = async (raw, pin, klass, l) => {
  const r = await resolution.resolveContractArtifact('0x03', klass, [rel(raw, pin)], l);
  return r.resolved ? { classId: r.contractClassId, verifiedWith: r.verifiedWith?.version ?? null,
    digest: r.artifact.debugDigest } : { refused: r.rejected.map((x) => x.fault) };
};
const steps = order === 'v6-first' ? ['v6', 'v5'] : ['v5', 'v6'];
const job = { v6: () => resolveWith(v6Raw, pin6, v6Class, loaders), v5: () => resolveWith(v5Raw, pin5, v5Class, loaders) };
const out = { order, majors: [...loaders.byMajor.keys()].sort(), absent: loaders.absent };
for (const s of steps) out[s] = await job[s]();
out.firstAgain = await job[steps[0]]();
// Cross-loader: each artifact read with the OTHER major's loader, by re-keying the closed map.
const only = (major, loader) => ({ byMajor: new Map([[major, loader]]), unpinnedMajor: major });
out.v5ThroughV6 = await resolveWith(v5Raw, pin5, v5Class, only(5, loaders.byMajor.get(6)));
out.v6ThroughV5 = await resolveWith(v6Raw, pin6, v6Class, only(6, loaders.byMajor.get(5)));
out.distinctCrypto = loaders.byMajor.get(5).crypto !== loaders.byMajor.get(6).crypto;
out.newGlobals = Object.getOwnPropertyNames(globalThis).filter((k) => !globalsBefore.has(k)).sort();
out.bbBinaryPath = process.env.BB_BINARY_PATH ?? null;
console.log(JSON.stringify(out));
