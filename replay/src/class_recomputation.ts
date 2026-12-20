// class_recomputation.ts — A CONTRACT CLASS THE NODE NO LONGER SERVES, RECOMPUTED FROM A PINNED
// ARTIFACT, AND BOUND TO THE CLASS ID THE CHAIN EXECUTED.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// WHY THIS EXISTS.
//
// `artifact_resolution.ts` proves a candidate artifact against the class the NODE serves: its
// `artifactHash`, its `packedBytecode` and its `id`, with the class's own `privateFunctionsRoot`
// as one input of the id. That needs the node to still serve the class. It does not always:
// a contract can be upgraded, and the node then answers `getContractClass(<the old id>)` with
// nothing. Measured on aztec-testnet: the FeeJuice contract at `0x…03` executed class
// `0x1f85d8b9…` in this campaign's captures, and the node now answers `null` for that id because
// `0x…03` runs a later class. A frozen capture still names the class it executed, and nothing the
// node serves can bind an artifact to it any more.
//
// **THE CLASS ID IS A HASH OF ITS PREIMAGE, AND A PINNED ARTIFACT HOLDS THE PREIMAGE.** A class id
// is `computeContractClassId({ artifactHash, privateFunctionsRoot, publicBytecodeCommitment })`,
// and all three are functions of the artifact: the artifact hash, the root of the tree of its
// private functions (each leaf a function selector and the hash of its verification key), and
// the commitment to its public bytecode. So the class is RECOMPUTED from the artifact, and the
// recomputed preimage's id is compared with the id the chain executed. Equal ids are the binding:
// a different artifact, a changed byte or a different private-function root gives another id.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE RULES, EACH A CONDITION OF THE REVIEW THAT ADMITTED THIS ROUTE.
//
//   1. **ONLY WHEN THE NODE NO LONGER SERVES THE CLASS.** {@link contractClassFor} asks the node
//      first and uses its answer whenever it has one; recomputation runs only when the node
//      answers nothing for the id. It never overrides the node.
//   2. **ONLY FROM A PINNED RELEASE.** The artifacts come from releases the repository reviewed and
//      pins by tarball digest (`replay/pinned-release-fetches.json`, re-hashed at load by
//      `replay/tools/artifact_sources.mjs` `pinnedReleaseFetches`). Nothing is fetched unpinned.
//   3. **KEYED TO THE ARTIFACT'S RELEASE.** An artifact is recomputed with the stdlib OF ITS OWN
//      RELEASE ({@link ClassRecomputer.release} must equal the artifact release's version). The
//      private-function root needs each function's verification key as fields, which bb.js decodes
//      by the release's own key layout: the 5.0 stdlib refuses the 5.3-nightly FeeJuice's keys
//      ("verification key has wrong size: expected 4576, got 5216"). A release with no recomputer
//      of its own is refused, never read with another release's.
//   4. **RECORDED.** Every recomputed class carries a {@link ClassSource} naming the class id, the
//      artifact's release and the tarball's sha256, and the resolution that uses it carries the
//      same record, so a generation's provenance states it.
//
// What is compared is the id RECOMPUTED FROM THE PREIMAGE (`classIdOf`), not the id the stdlib's
// class builder reports beside it: the preimage is what the chain hashed, and a builder that
// reported one id and carried another preimage would otherwise pass.
//
// The recomputed class then goes through `resolveContractArtifact` like a node's class, so the
// artifact shown is still proved three ways against it.

import {
  resolveContractArtifact,
  type ArtifactCrypto,
  type ArtifactLoaders,
  type ArtifactPin,
  type ArtifactProvider,
  type ArtifactResolution,
  type ContractClassPublicLike,
  type ResolveOptions,
} from './artifact_resolution.ts';

/** One class as a release's own stdlib recomputes it from an artifact, as strings. */
export interface RecomputedClass {
  readonly id: string;
  readonly artifactHash: string;
  readonly privateFunctionsRoot: string;
  readonly publicBytecodeCommitment: string;
  /** base64, the same encoding `getContractClass` answers `packedBytecode` in. */
  readonly packedBytecode: string;
}

/**
 * One release's class recomputation, injected (built by `artifact_sources.mjs`
 * `classRecomputers` from a verified install) so a check can drive it.
 */
export interface ClassRecomputer {
  /** The exact release version of the stdlib this recomputes with. */
  readonly release: string;
  /** The pins of the installed packages that do the recomputation (stdlib, foundation). */
  readonly verifiedWith: readonly ArtifactPin[];
  /** The read-only store path the stdlib is loaded from, and its NAR hash (or `unavailable: …`). */
  readonly install?: { readonly storePath: string; readonly narHash: string };
  /** The class an artifact (either key shape) describes. Throws when the stdlib cannot load it. */
  recompute(raw: unknown): Promise<RecomputedClass>;
  /** `computeContractClassId` over a preimage given as hex strings. */
  classIdOf(preimage: {
    artifactHash: string;
    privateFunctionsRoot: string;
    publicBytecodeCommitment: string;
  }): Promise<string>;
}

/** A pinned release's artifacts, as `pinnedReleaseFetches` reads them out of the hashed tarball. */
export interface PinnedArtifactRelease {
  readonly packageName: string;
  readonly version: string;
  readonly artifacts: Readonly<Record<string, unknown>>;
  readonly pin: ArtifactPin;
  /** The sha256 of the release tarball, recomputed at load and equal to the reviewed one. */
  readonly tarballSha256: string;
}

/** Where a contract class came from. Recorded on every resolution that uses one. */
export type ClassSource =
  | { readonly kind: 'node' }
  | {
      readonly kind: 'recomputed';
      readonly classId: string;
      /** `<package>@<version>` of the artifact the class was recomputed from. */
      readonly artifactRelease: string;
      /** The artifact's name inside that release (`FeeJuice`). */
      readonly artifact: string;
      readonly tarballSha256: string;
      readonly tarballIntegrity: string;
      /** The stdlib and foundation pins the recomputation ran on. */
      readonly recomputedWith: readonly ArtifactPin[];
      /** The read-only store path those packages were loaded from, and its NAR hash. */
      readonly install: { readonly storePath: string; readonly narHash: string } | null;
    };

/** Why one artifact did not bind, as a closed set. */
export const RECOMPUTATION_REFUSALS = [
  'no-recomputer-for-release',
  'artifact-unloadable',
  'class-id-mismatch',
  'artifact-hash-mismatch',
] as const;
export type RecomputationRefusal = (typeof RECOMPUTATION_REFUSALS)[number];

export interface RecomputationAttempt {
  readonly artifactRelease: string;
  readonly artifact: string;
  readonly refusal: RecomputationRefusal;
  readonly detail: string;
}

export type ClassRecomputation =
  | { readonly ok: true; readonly contractClass: ContractClassPublicLike; readonly source: ClassSource & { kind: 'recomputed' } }
  | { readonly ok: false; readonly reason: string; readonly attempts: readonly RecomputationAttempt[] };

/** Two field elements as hex strings, compared as values (case-insensitive). */
const sameField = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * THE COMPARISON THE BINDING RESTS ON: the id recomputed from the artifact's preimage equals the
 * id the chain executed. Exported so the mutation arm of the checks can name what it disables.
 */
export function classIdBinds(recomputedFromPreimage: string, executedClassId: string): boolean {
  return sameField(recomputedFromPreimage, executedClassId);
}

export interface RecomputeOptions {
  /** When the caller knows the class's artifact hash (a capture recorded it), it must match too. */
  readonly expectedArtifactHash?: string;
}

/**
 * Recompute class `classId` from the pinned releases' artifacts. Every artifact of every release
 * is tried with the recomputer of its own release; the first whose recomputed preimage hashes to
 * `classId` (and, when given, whose artifact hash is `expectedArtifactHash`) is the answer. Every
 * artifact that did not bind is kept with its named refusal.
 */
export async function recomputeContractClass(
  classId: string,
  releases: readonly PinnedArtifactRelease[],
  recomputers: ReadonlyMap<string, ClassRecomputer>,
  options: RecomputeOptions = {},
): Promise<ClassRecomputation> {
  const attempts: RecomputationAttempt[] = [];
  for (const release of releases) {
    const artifactRelease = `${release.packageName}@${release.version}`;
    const recomputer = recomputers.get(release.version);
    if (recomputer === undefined || recomputer.release !== release.version) {
      attempts.push({ artifactRelease, artifact: '*', refusal: 'no-recomputer-for-release',
        detail: `no stdlib of release ${release.version} is installed to recompute with; `
          + `available: ${[...recomputers.keys()].sort().join(', ') || 'none'}` });
      continue;
    }
    for (const [name, raw] of Object.entries(release.artifacts).sort(([a], [b]) => a.localeCompare(b))) {
      let derived: RecomputedClass;
      try {
        derived = await recomputer.recompute(raw);
      } catch (err) {
        attempts.push({ artifactRelease, artifact: name, refusal: 'artifact-unloadable',
          detail: String((err as Error)?.message ?? err).slice(0, 300) });
        continue;
      }
      const fromPreimage = await recomputer.classIdOf({
        artifactHash: derived.artifactHash,
        privateFunctionsRoot: derived.privateFunctionsRoot,
        publicBytecodeCommitment: derived.publicBytecodeCommitment,
      });
      if (!classIdBinds(fromPreimage, classId)) {
        attempts.push({ artifactRelease, artifact: name, refusal: 'class-id-mismatch',
          detail: `its preimage hashes to ${fromPreimage}, not ${classId}` });
        continue;
      }
      if (options.expectedArtifactHash !== undefined && !sameField(derived.artifactHash, options.expectedArtifactHash)) {
        attempts.push({ artifactRelease, artifact: name, refusal: 'artifact-hash-mismatch',
          detail: `its artifact hash is ${derived.artifactHash}, not ${options.expectedArtifactHash}` });
        continue;
      }
      return {
        ok: true,
        contractClass: {
          id: classId,
          artifactHash: derived.artifactHash,
          privateFunctionsRoot: derived.privateFunctionsRoot,
          packedBytecode: derived.packedBytecode,
        },
        source: {
          kind: 'recomputed',
          classId,
          artifactRelease,
          artifact: name,
          tarballSha256: release.tarballSha256,
          tarballIntegrity: release.pin.integrity,
          recomputedWith: recomputer.verifiedWith,
          install: recomputer.install ?? null,
        },
      };
    }
  }
  const bound = attempts.filter(a => a.refusal !== 'no-recomputer-for-release').length;
  return { ok: false, attempts,
    reason: `no pinned artifact recomputes to class ${classId} `
      + `(${releases.length} release(s), ${bound} artifact(s) tried)` };
}

/**
 * Whether the node's answer is the class that was asked for. A node that answers
 * `getContractClass(X)` with another class is refused, never used: the class proved against must
 * be the executed one, and its id is the caller's, taken from the chain's record of the execution.
 */
export function nodeAnswerIsTheClass(served: ContractClassPublicLike, classId: string): boolean {
  return sameField(served.id, classId);
}

/** A node's answer to `getContractClass`, as the resolver reads it, or nothing. */
export type NodeClassLookup = (classId: string) => Promise<ContractClassPublicLike | null | undefined>;

/**
 * The class `classId`: the node's when it serves one, otherwise recomputed from a pinned artifact.
 * The ONLY entry to recomputation: it never runs while the node answers.
 *
 * `classId` IS THE EXECUTED CLASS ID, FROM THE CHAIN'S RECORD OF THE EXECUTION, and nothing here
 * derives it: a traced row's `artifacts[].contractClassId` whose `contractReferenceBlock` is its
 * block, a capture-time block-pinned `getContract(address, block)`, or a block-pinned node query.
 * NEVER an instance's `currentContractClassId` (wrong for an upgraded contract), an unpinned
 * query, the artifact or the recomputation.
 */
export async function contractClassFor(
  classId: string,
  fromNode: NodeClassLookup,
  releases: readonly PinnedArtifactRelease[],
  recomputers: ReadonlyMap<string, ClassRecomputer>,
  options: RecomputeOptions = {},
): Promise<
  | { readonly contractClass: ContractClassPublicLike; readonly source: ClassSource }
  | { readonly refused: string; readonly attempts: readonly RecomputationAttempt[] }
> {
  const served = await fromNode(classId);
  if (served !== null && served !== undefined) {
    if (!nodeAnswerIsTheClass(served, classId)) {
      return { refused: `the node answered getContractClass(${classId}) with class ${served.id}; `
        + 'a class other than the executed one is refused, never used', attempts: [] };
    }
    return { contractClass: served, source: { kind: 'node' } };
  }
  const r = await recomputeContractClass(classId, releases, recomputers, options);
  if (r.ok) return { contractClass: r.contractClass, source: r.source };
  return { refused: `the node no longer serves class ${classId}, and ${r.reason}`, attempts: r.attempts };
}

/**
 * THE RUNTIME PATH FOR A CLASS A TRANSACTION EXECUTED: the class by {@link contractClassFor} (the
 * node's, or recomputed when the node no longer serves it), then `resolveContractArtifact` over
 * it, with the class's source recorded on the resolution. A class neither source can supply is an
 * unresolved resolution saying why, never a throw.
 */
export async function resolveExecutedClass(
  address: string,
  classId: string,
  fromNode: NodeClassLookup,
  releases: readonly PinnedArtifactRelease[],
  recomputers: ReadonlyMap<string, ClassRecomputer>,
  providers: readonly ArtifactProvider[],
  crypto: ArtifactCrypto | ArtifactLoaders,
  options: ResolveOptions & RecomputeOptions = {},
): Promise<ArtifactResolution & { readonly classAttempts?: readonly RecomputationAttempt[] }> {
  const found = await contractClassFor(classId, fromNode, releases, recomputers, options);
  if ('refused' in found) {
    return { resolved: false, address, contractClassId: classId, rejected: [], candidatesConsidered: 0,
      reason: found.refused, classAttempts: found.attempts };
  }
  return resolveContractArtifact(address, found.contractClass, providers, crypto,
    { ...options, classSource: found.source });
}
