// artifact_resolution.ts — L5: THE OFF-CHAIN ARTIFACT, FETCHED AND *PROVED* TO BE THE ONE THE
// CHAIN COMMITTED TO.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// WHAT THIS CLOSES, AND WHY THE THING IT CLOSES WAS NEVER A DEFECT.
//
// `recording.ts`'s header states — correctly, and with upstream's own declarations quoted — that an
// Aztec node serves `{ id, privateFunctionsRoot, version, artifactHash, packedBytecode }` and
// nothing else, so **a chain-fetched contract cannot exceed rung 3 FROM THE NODE ALONE**. That
// sentence is still true and this module does not contradict it. What it does is take the escape
// hatch upstream itself names in `artifactHash`'s doc comment — *"intended to be used by clients to
// verify that an OFFCHAIN FETCHED ARTIFACT matches a registered class"* — and build the offchain
// fetch, with the verification that makes it safe.
//
// **THE CHAIN HOLDS A COMMITMENT TO THE ARTIFACT. THIS MODULE PRODUCES A PREIMAGE AND PROVES IT.**
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE THREE CHECKS, AND WHY ALL THREE RUN RATHER THAN THE CHEAPEST ONE.
//
// A candidate artifact is accepted only if ALL of:
//
//   1. **`computeArtifactHash(candidate)` equals the class's `artifactHash`.** The commitment
//      upstream says this field is for.
//   2. **The candidate's `public_dispatch` bytecode is BYTE-EQUAL to the class's
//      `packedBytecode`.** Direct, cheap, and it is the thing the AVM will actually execute.
//   3. **`computeContractClassId({ artifactHash, privateFunctionsRoot, publicBytecodeCommitment })`
//      equals the class's `id`.** The class id is the chain's identity for the code; recomputing it
//      binds (1) and (2) together into the single number the transaction's contract instance names.
//
// **CHECK 2 ALONE IS WHAT AZTECSCAN DOES, AND IT IS NOT ENOUGH — MEASURED, ON THIS EXACT
// CONTRACT.** `@aztec/protocol-contracts@5.0.0-rc.2`'s `FeeJuice` has bytecode BYTE-IDENTICAL to
// the class deployed at address `0x…03` on both testnet and mainnet, and a DIFFERENT
// `artifactHash` (`0x1df228ba…` against the deployed `0x1a57ff2a…`), a different class id
// (`0x2719c550…` against `0x1f85d8b9…`), and different `debug_symbols` (2,968 base64 characters
// against 2,964). A bytecode-only check accepts it. Check 1 and check 3 reject it, and the arms run
// carries it as an arm for exactly that reason: **the wrong debug map over the right bytecode is
// the failure that produces confident wrong line numbers**, which is the one this whole campaign
// exists not to ship.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// THE VERSION STRING IS NOT EVIDENCE, AND THE NODE'S OWN IS NOT EITHER.
//
// `nodeVersion` on both reachable endpoints reads `5.2.0`. That happens to be a version whose
// `@aztec/protocol-contracts` reproduces the deployed FeeJuice — and `5.3.0-nightly.20260819`, the
// line this package installs, reproduces it too, while `5.0.0-rc.2` does not. **All three ship the
// same bytecode.** So a resolver that picked a package by the node's version string would be right
// here by luck and wrong the moment either side moved, and would have no way to notice. Versions
// are therefore CANDIDATE GENERATORS ONLY: every candidate goes through the same three checks, and
// what is accepted is accepted because of the hashes and not because of where it came from.
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// TWO KEY SHAPES BEHIND ONE ENDPOINT, AND A THIRD PROBLEM UNDERNEATH THEM.
//
// An artifact arrives in one of two spellings and this module handles both, ASSERTS that it handles
// both, and refuses a third rather than reading an unfamiliar shape as an absent one:
//
//   `snake_case`   `NoirCompiledContract` — `file_map`, `functions[].debug_symbols`,
//                  `bytecode` as base64. This is what npm ships and what Aztecscan stores for
//                  THIRD-PARTY contracts. `loadContractArtifact` converts it.
//   `camelCase`    `ContractArtifact` — `fileMap`, `functions[].debugSymbols`, `bytecode` as a
//                  Buffer. This is what Aztecscan stores for PROTOCOL contracts.
//
// **AND THE camelCase SHAPE ARRIVES OVER JSON, WHICH BREAKS IT.** A `ContractArtifact`'s
// `bytecode` is a `Buffer`; `JSON.stringify` turns that into `{ type: 'Buffer', data: [...] }` and
// `JSON.parse` leaves it that way. `computeArtifactHash` over the un-revived object answers a
// DIFFERENT HASH — measured on Aztecscan's stored `FeeJuice`: `0x1f9c94f6…` un-revived,
// `0x1df228ba…` revived, and the second is the correct answer for that artifact. So the shape
// question is not "which spelling of the keys" but "which spelling, and are the values still what
// their types say they are". {@link reviveBuffers} is that second half, and without it the
// camelCase branch would report every protocol artifact as failing verification — an absence that
// looks exactly like "the explorer has nothing".
//
// *(Measured 2026-09-01: Aztecscan's stored camelCase `FeeJuice` is byte-for-byte
// `JSON.stringify(loadContractArtifact(npm 5.0.0-rc.2's FeeJuice.json))`. The explorer's protocol
// artifacts come from the same npm packages, round-tripped through JSON.)*
//
// ────────────────────────────────────────────────────────────────────────────────────────────────
// WHAT `artifactHash` DOES **NOT** COMMIT TO, AND THE DECISION TAKEN ABOUT IT.
//
// `computeArtifactHash`'s own doc comment gives the preimage: the private-function tree root, the
// utility-function tree root, and `computeArtifactMetadataHash`. **Neither `debug_symbols` nor
// `file_map` is in it.** So the three checks above prove the BYTECODE is the deployed code and
// prove the artifact is the registered one — and the SOURCE TEXT rides along uncommitted.
//
// An artifact that passes all three checks therefore proves its bytecode and NOTHING about its debug
// information: the genuine bytecode can be paired with any `debug_symbols` and any source text,
// and all three checks still pass. A `brillig_locations` map keyed past the end of the bytecode is
// still caught (`rungFor` refuses it), but a shifted span or a different `file_map` text is not.
//
// **SO EVERY RESOLVED ARTIFACT CARRIES A `binding`, AND ONLY A BOUND ONE IS SHOWN AT SOURCE LEVEL.**
// ({@link ARTIFACT_BINDINGS}.) What this module checks, and what follows from it:
//
//   * **Each candidate carries a source TYPE** ({@link ARTIFACT_SOURCE_TYPES}), set by the provider
//     that produced it: `pinned-package` for a package release this repository's lockfile pins by
//     integrity hash (`replay/tools/artifact_sources.mjs` `lockfilePinOf`), `explorer` for a block
//     explorer's artifact endpoint, `other` for anything else. A missing or unknown type is `other`.
//   * **Conflicts refuse.** When two candidates both pass the three checks and their debug digests
//     differ, the class is `unbound` with the refusal `debug-conflict`. The provider order never
//     decides which debug information is shown, and the artifact reported is chosen by a rule that
//     does not depend on that order either.
//   * **`pinned-package`** when every verified candidate carries the same debug digest and at least
//     one of them came from a pinned package: the debug information shown is then byte-identical to
//     that package's own, at the version the lockfile pins. It is the package's debug information,
//     not a rebuild of ours.
//   * **`unbound`** otherwise, for example an explorer's artifact alone. The bytecode is still
//     proved, so the class keeps its bytecode-level view, but its `debug_symbols` and `file_map`
//     are REMOVED from the resolution before `resolveContractArtifact` returns
//     ({@link BytecodeLevelArtifact}): no consumer can read them, no source map is built over them
//     and no source bundle is written for the class ({@link sourceLevelResolutions},
//     {@link sourceBundlesFor}). `buildSettledRecording` also refuses a source that is not bound.
//   * **`rebuilt`** is reserved for a rebuild of the contract that reproduces the class. This
//     resolver has no rebuild and never produces it.
//   * **Corroboration counts source TYPES, not names** ({@link SOURCE_CORROBORATION}): a pinned
//     package and an explorer agreeing is `corroborated`; one artifact served under two names of
//     the same type counts once. `requireCorroboration` uses the same count.

import type { ContractClassPublic } from '@aztec-labs/stdlib/contract';

import type { DebugInfoLike, SourceFile } from '../../ct-host/src/source_map.ts';
import { isAdmittedForDisplay } from './source_display_releases.ts';
import type { ClassSource } from './class_recomputation.ts';

// ---------------------------------------------------------------------------------------------
// The shapes
// ---------------------------------------------------------------------------------------------

/**
 * The two spellings an artifact arrives in, named as a closed set.
 *
 * DECLARED AS A SET rather than tested with `'file_map' in raw`, so a check can assert that BOTH
 * are exercised. The research this milestone rests on got its first answer wrong by testing one
 * spelling and reading its absence as the absence of the artifact.
 */
export const ARTIFACT_KEY_SHAPES = ['snake_case', 'camelCase'] as const;
export type ArtifactKeyShape = (typeof ARTIFACT_KEY_SHAPES)[number];

/** Every way a candidate can fail, named rather than collapsed into a boolean. */
export const VERIFICATION_FAULTS = [
  'unrecognised-key-shape',
  'no-public-dispatch',
  'artifact-hash-mismatch',
  'bytecode-mismatch',
  'class-id-mismatch',
  'undecodable-debug-symbols',
  // No loader is declared for the release's major version (see `ArtifactLoaders`). Refused rather
  // than read with another major's stdlib, which can misread the artifact or fail to load it.
  'no-loader-for-release',
  // `public_dispatch`'s debug symbols carry other than exactly one `debug_infos` entry. The digest,
  // the source map and the recording all read `debug_infos[0]`, so a second entry would be bytes
  // that are published and never checked; refused rather than ignored.
  'debug-infos-count',
  // The digest recomputed from the inputs AS STORED (the raw debug symbols and file map a bundle
  // publishes) differs from the digest of what the loader produced, so a bundle could not
  // reproduce its own digest.
  'debug-digest-unreproducible',
] as const;
export type VerificationFault = (typeof VERIFICATION_FAULTS)[number];

/**
 * How well the SOURCE TEXT — the half `artifactHash` does not commit to — is attested.
 *
 * `corroborated` needs two different SOURCE TYPES ({@link ARTIFACT_SOURCE_TYPES}) agreeing on the
 * debug digest, not two names and not two releases: `@aztec/protocol-contracts` at `5.2.0` and at
 * `5.3.0-nightly.20260819` agree byte-for-byte on the digest, and they are one registry's account
 * of itself; one artifact served under two explorer names is one explorer's account.
 * `single-distributor` is every other case, including a `debug-conflict`.
 */
export const SOURCE_CORROBORATION = ['corroborated', 'single-distributor'] as const;
export type SourceCorroboration = (typeof SOURCE_CORROBORATION)[number];

/**
 * Where a candidate came from, as a closed set. Set by the provider; see the module header.
 *
 *   `pinned-package`  a package release this repository's lockfile pins by integrity hash
 *   `explorer`        a block explorer's artifact endpoint
 *   `other`           anything else, including a package release with no lockfile pin
 */
export const ARTIFACT_SOURCE_TYPES = ['pinned-package', 'explorer', 'other'] as const;
export type ArtifactSourceType = (typeof ARTIFACT_SOURCE_TYPES)[number];

/**
 * What a resolved artifact's debug information (`debug_symbols`, `file_map`) is bound to.
 *
 *   `rebuilt`         a rebuild of the contract reproduced the class; never produced here
 *   `pinned-package`  byte-identical to a pinned package's own debug information
 *   `unbound`         anything else; the class is shown at the bytecode level only
 */
export const ARTIFACT_BINDINGS = ['rebuilt', 'pinned-package', 'unbound'] as const;
export type ArtifactBinding = (typeof ARTIFACT_BINDINGS)[number];

/** The bindings under which debug information is shown at source level. */
export const SOURCE_LEVEL_BINDINGS: readonly ArtifactBinding[] = ['rebuilt', 'pinned-package'];

/** Why a class whose bytecode was proved is still `unbound`, when a reason other than origin applies. */
export const BINDING_REFUSALS = ['debug-conflict'] as const;
export type BindingRefusal = (typeof BINDING_REFUSALS)[number];

/**
 * A provider's source type, with anything missing or unrecognised read as `other`, and a
 * `pinned-package` claim with no complete {@link ArtifactPin} read as `other` too.
 */
export function sourceTypeOf(
  candidate: { readonly sourceType?: unknown; readonly pin?: unknown },
): ArtifactSourceType {
  const t = candidate.sourceType;
  if (!(ARTIFACT_SOURCE_TYPES as readonly unknown[]).includes(t)) return 'other';
  // A `pinned-package` claim without the pin it rests on is not one.
  if (t === 'pinned-package' && !isArtifactPin(candidate.pin)) return 'other';
  return t as ArtifactSourceType;
}

/**
 * The lockfile pin a `pinned-package` candidate came from: the package name, the exact version and
 * the sha512 `integrity` this repository's lockfile records for it
 * (`replay/tools/artifact_sources.mjs` `lockfilePinOf`).
 *
 * THIS, AND NOT THE ORIGIN STRING, IS WHAT A PINNED RELEASE IS TOLD APART BY. A pinned and an
 * unpinned release with the same `package.json` fields produce the same origin string.
 */
export interface ArtifactPin {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
}

/**
 * Whether a value is a complete {@link ArtifactPin} with a full sha512 integrity: `sha512-` and the
 * 88-character base64 of a 64-byte digest, the form npm writes into `package-lock.json`
 * (https://w3c.github.io/webappsec-subresource-integrity/#integrity-metadata-description).
 */
export function isArtifactPin(value: unknown): value is ArtifactPin {
  if (value === null || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return typeof p.name === 'string' && p.name.length > 0
    && typeof p.version === 'string' && p.version.length > 0
    && typeof p.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity);
}

/** One artifact, from one place, before anything has been checked about it. */
export interface ArtifactCandidate {
  /** The distributor's name, for the record: `npm`, `aztecscan`, … */
  readonly distributor: string;
  /**
   * Where it came from, which is what binding and corroboration are decided on. `pinned-package`
   * counts only with a {@link pin}; without one the candidate is treated as `other`.
   */
  readonly sourceType: ArtifactSourceType;
  /** The lockfile pin, for a `pinned-package` candidate. */
  readonly pin?: ArtifactPin;
  /** The exact provenance, for the record: `npm:@aztec/protocol-contracts@5.3.0-nightly.20260819`. */
  readonly origin: string;
  /** The parsed JSON, in whichever shape it arrived. */
  readonly raw: unknown;
}

/** A candidate that failed, with the reason it failed. Kept, never discarded — see the resolver. */
export interface RejectedCandidate {
  readonly distributor: string;
  readonly origin: string;
  readonly fault: VerificationFault;
  readonly detail: string;
}

/** A candidate that passed all three checks. */
export interface VerifiedArtifact {
  readonly distributor: string;
  readonly sourceType: ArtifactSourceType;
  /** The lockfile pin when `sourceType` is `pinned-package`, otherwise `null`. */
  readonly pin: ArtifactPin | null;
  /** For people: the same for a pinned and an unpinned release. Never decides the binding. */
  readonly origin: string;
  readonly shape: ArtifactKeyShape;
  /** `computeArtifactHash` over the candidate — equal to the class's, or this object would not exist. */
  readonly artifactHash: string;
  /** Recomputed from the artifact's own bytecode and the class's `privateFunctionsRoot`. */
  readonly contractClassId: string;
  /** The `public_dispatch` bytecode, byte-equal to the class's `packedBytecode`. */
  readonly bytecode: Uint8Array;
  /** Decoded through upstream's own `parseDebugSymbols`, never a second spelling of it. */
  readonly debugInfo: DebugInfoLike;
  /** `fileId -> { path, source }`, the input rung 1 needs and rung 2 does not have. */
  readonly files: ReadonlyMap<number, SourceFile>;
  /**
   * The `public_dispatch` function's `debug_symbols` EXACTLY as the artifact stores it (base64 of a
   * raw-DEFLATE JSON `{ debug_infos }`), the input {@link debugDigest} decodes `debugInfo` from.
   * Published in an admitted class's {@link SourceBundle} so a consumer can recompute the digest.
   */
  readonly rawDebugSymbols: { readonly public_dispatch: string };
  /** The artifact's `file_map` (`fileMap` in the camelCase shape) exactly as stored: id -> entry. */
  readonly rawFileMap: Readonly<Record<string, unknown>>;
  /**
   * A digest over exactly the two things `artifactHash` does NOT commit to.
   *
   * This is the number corroboration and conflicts are decided on, and it is deliberately NOT
   * `artifactHash`: two artifacts with different `artifactHash`es can carry identical debug info,
   * and two with the same `artifactHash` CAN carry different debug info, because `artifactHash`
   * does not cover it. The second case is the one `debug-conflict` refuses.
   */
  readonly debugDigest: string;
  /**
   * The stdlib release whose loader and hash functions verified this candidate, `{name, version,
   * integrity}` from the lockfile that pins it, or `null` when the caller passed one
   * `ArtifactCrypto` rather than {@link ArtifactLoaders}.
   */
  readonly verifiedWith: ArtifactPin | null;
}

/**
 * A verified artifact with its debug information removed: what an `unbound` resolution carries.
 *
 * The bytecode, the artifact hash, the class id and the debug digest stay, because they are what
 * was proved (the digest is how a conflict is reported). `debugInfo` and `files` are not present
 * at all, so no consumer can read the debug symbols, the source texts or the function locations of
 * a class whose debug information is not bound.
 */
export type BytecodeLevelArtifact = Omit<VerifiedArtifact, 'debugInfo' | 'files' | 'rawDebugSymbols' | 'rawFileMap'>;

/** The fields every resolved resolution carries, whatever its binding. */
interface ResolvedFields {
  readonly resolved: true;
  readonly address: string;
  readonly contractClassId: string;
  readonly corroboration: SourceCorroboration;
  /** Distinct distributor names whose verified artifacts share {@link VerifiedArtifact.debugDigest}. */
  readonly agreeingDistributors: readonly string[];
  /** Distinct source types whose verified artifacts share that digest; corroboration counts these. */
  readonly agreeingSourceTypes: readonly ArtifactSourceType[];
  /** The stdlib release that verified the reported artifact, or `null` (one bare crypto). */
  readonly verifiedWith: ArtifactPin | null;
  /** {@link admittedOf}: this runtime's admission, decided once by {@link resolveContractArtifact}. */
  readonly admitted?: boolean;
  /** Where the class proved against came from: the node, or recomputed from a pinned artifact. */
  readonly classSource?: ClassSource;
  readonly rejected: readonly RejectedCandidate[];
  readonly reason: string;
}

/** A resolution whose debug information is bound, and is therefore carried and shown at source level. */
export interface SourceLevelResolution extends ResolvedFields {
  readonly artifact: VerifiedArtifact;
  /** Every verified candidate, in the order the providers answered. */
  readonly agreeing: readonly VerifiedArtifact[];
  readonly binding: Exclude<ArtifactBinding, 'unbound'>;
  readonly bindingRefusal: null;
  /** For `pinned-package`, the lockfile pin the shown debug information is byte-identical to. */
  readonly pin: ArtifactPin | null;
}

/**
 * A resolution whose bytecode was proved and whose debug information is not bound.
 *
 * Its artifacts carry no debug information ({@link BytecodeLevelArtifact}): it is removed when
 * {@link resolveContractArtifact} returns, so the class can only be shown at the bytecode level.
 */
export interface BytecodeLevelResolution extends ResolvedFields {
  readonly artifact: BytecodeLevelArtifact;
  /** Every verified candidate, in the order the providers answered, without debug information. */
  readonly agreeing: readonly BytecodeLevelArtifact[];
  readonly binding: 'unbound';
  /** `debug-conflict` when verified candidates disagree on the debug digest, otherwise `null`. */
  readonly bindingRefusal: BindingRefusal | null;
  /** Always `null`: no pin binds this class's debug information. */
  readonly pin: null;
}

/**
 * A class whose debug information is BOUND (`pinned-package`, no refusal) but NOT ADMITTED by the
 * source-display list. Like an unbound one it carries no debug information at all: the resolver
 * removes it ({@link resolveContractArtifact}), so no consumer can read the debug symbols, the
 * source texts or the function locations of a class that may not be shown. Its binding and pin are
 * kept, because they are the facts a consumer needs to say why it is not shown.
 */
export interface UnadmittedResolution extends ResolvedFields {
  readonly artifact: BytecodeLevelArtifact;
  readonly agreeing: readonly BytecodeLevelArtifact[];
  readonly binding: Exclude<ArtifactBinding, 'unbound'>;
  readonly bindingRefusal: null;
  readonly pin: ArtifactPin | null;
  readonly admitted: false;
}

/** A contract's artifact, resolved and proved, or not resolved and saying why. */
export type ArtifactResolution =
  | SourceLevelResolution
  | BytecodeLevelResolution
  | UnadmittedResolution
  | {
      readonly resolved: false;
      readonly admitted?: false;
      readonly address: string;
      readonly contractClassId: string;
      readonly rejected: readonly RejectedCandidate[];
      readonly candidatesConsidered: number;
      readonly classSource?: ClassSource;
      readonly reason: string;
    };

/**
 * A source of candidate artifacts for one contract class.
 *
 * INJECTED rather than imported, for `settled_transaction.ts`'s reason and for one more: a provider
 * that reaches a network is a provider a check cannot run offline, and every check in this campaign
 * that needed somebody else's uptime has been a check that went red on somebody else's schedule.
 * The shipped providers are below; the arms run drives the same resolver over fixed candidates.
 */
export type ArtifactProvider = (
  contractClass: ContractClassPublicLike,
) => Promise<readonly ArtifactCandidate[]>;

/**
 * The half of `ContractClassPublic` this module reads, as plain strings.
 *
 * STRUCTURAL, so the resolver can be driven from a fixture without constructing upstream's `Fr`s —
 * and so `replay/src` continues to declare no wire type of its own, which is L0's invariant.
 */
export interface ContractClassPublicLike {
  readonly id: string;
  readonly artifactHash: string;
  readonly privateFunctionsRoot: string;
  /** base64, exactly as `getContractClass` answers it. */
  readonly packedBytecode: string;
}

// ---------------------------------------------------------------------------------------------
// The shape normalisation
// ---------------------------------------------------------------------------------------------

/**
 * Turn `{ type: 'Buffer', data: [...] }` back into a `Buffer`, recursively.
 *
 * See the module header: without this, every camelCase artifact fetched over JSON hashes to the
 * wrong value and the whole explorer branch reports a clean, plausible, wrong "not verified".
 */
export function reviveBuffers(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const asRecord = value as Record<string, unknown>;
  if (asRecord.type === 'Buffer' && Array.isArray(asRecord.data)) {
    return Buffer.from(asRecord.data as number[]);
  }
  if (Array.isArray(value)) return value.map(reviveBuffers);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(asRecord)) out[k] = reviveBuffers(v);
  return out;
}

/** Which spelling this is, or `null` for a shape neither branch recognises. */
export function keyShapeOf(raw: unknown): ArtifactKeyShape | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.functions)) return null;
  // The DISCRIMINANT IS `file_map` / `fileMap` AND NOT the functions' own key, because a contract
  // with no source at all has an empty `file_map` and the functions still carry `debug_symbols`.
  if ('file_map' in r) return 'snake_case';
  if ('fileMap' in r) return 'camelCase';
  return null;
}

// ---------------------------------------------------------------------------------------------
// The verification
// ---------------------------------------------------------------------------------------------

/** The three functions this module needs out of `@aztec/stdlib`, injected so a check can drive it. */
export interface ArtifactCrypto {
  loadContractArtifact: (raw: unknown) => unknown;
  computeArtifactHash: (artifact: unknown) => Promise<{ toString(): string }>;
  computePublicBytecodeCommitment: (bytecode: Buffer) => Promise<{ toString(): string }>;
  computeContractClassId: (preimage: {
    artifactHash: unknown;
    privateFunctionsRoot: unknown;
    publicBytecodeCommitment: unknown;
  }) => Promise<{ toString(): string }>;
  frFromHexString: (hex: string) => unknown;
  parseDebugSymbols: (debugSymbols: string) => unknown[];
  sha256Hex: (bytes: Uint8Array) => string;
}

/** One stdlib release's {@link ArtifactCrypto}, and the pin of the release it is bound to. */
export interface ArtifactLoader {
  readonly crypto: ArtifactCrypto;
  readonly verifiedWith: ArtifactPin;
}

/**
 * THE LOADER FOR EACH ARTIFACT RELEASE, BY MAJOR VERSION, AS A CLOSED MAP.
 *
 * A protocol-contracts release is read with the stdlib of its own major version: the 6.x stdlib
 * cannot load a 5.x artifact (its storage-layout reader expects the 6.x `outputs.globals` shape and
 * throws on the 5.x one), so one stdlib for every candidate refuses every older release by
 * construction. A `pinned-package` candidate is read with `byMajor.get(major of its pin's
 * version)`; any other candidate (an explorer's, an unpinned package's) carries no release to key
 * on and is read with `byMajor.get(unpinnedMajor)`, the stdlib this tree runs. A major with no entry
 * is REFUSED as `no-loader-for-release`, never defaulted to another one.
 */
export interface ArtifactLoaders {
  readonly byMajor: ReadonlyMap<number, ArtifactLoader>;
  readonly unpinnedMajor: number;
}

/** The major version of an exact `x.y.z[-pre]` version string, or `null`. */
export function majorOf(version: string): number | null {
  const m = /^(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  return m === null ? null : Number(m[1]);
}

const isLoaders = (x: ArtifactCrypto | ArtifactLoaders): x is ArtifactLoaders =>
  (x as ArtifactLoaders).byMajor instanceof Map;

/**
 * The loader a candidate is verified with, or why there is none. With a bare `ArtifactCrypto`
 * every candidate is read with it, exactly as before loaders existed.
 */
export function loaderFor(
  candidate: ArtifactCandidate,
  loaders: ArtifactCrypto | ArtifactLoaders,
): { crypto: ArtifactCrypto; verifiedWith: ArtifactPin | null } | { refused: string } {
  if (!isLoaders(loaders)) return { crypto: loaders, verifiedWith: null };
  const pinned = sourceTypeOf(candidate) === 'pinned-package' && isArtifactPin(candidate.pin);
  const major = pinned ? majorOf(candidate.pin!.version) : loaders.unpinnedMajor;
  const loader = major === null ? undefined : loaders.byMajor.get(major);
  if (loader === undefined) {
    return { refused: `no loader is declared for ${pinned
      ? `release ${candidate.pin!.name}@${candidate.pin!.version} (major ${major ?? 'unparsable'})`
      : `major ${major}`}; declared majors: ${[...loaders.byMajor.keys()].sort().join(', ') || 'none'}` };
  }
  return loader;
}

/**
 * Verify one candidate against one class. Returns the artifact, or the fault that stopped it.
 *
 * EVERY FAULT IS NAMED AND NONE IS A BOOLEAN, because "this candidate did not verify" is the answer
 * a caller can do nothing with: an artifact-hash mismatch means the wrong RELEASE, a bytecode
 * mismatch means the wrong CONTRACT, and an unrecognised shape means the resolver has stopped
 * reading its input — three different things to do about it.
 */
export async function verifyCandidate(
  candidate: ArtifactCandidate,
  contractClass: ContractClassPublicLike,
  crypto: ArtifactCrypto,
  verifiedWith: ArtifactPin | null = null,
): Promise<VerifiedArtifact | RejectedCandidate> {
  const reject = (fault: VerificationFault, detail: string): RejectedCandidate => ({
    distributor: candidate.distributor,
    origin: candidate.origin,
    fault,
    detail,
  });

  const shape = keyShapeOf(candidate.raw);
  if (shape === null) {
    return reject('unrecognised-key-shape',
      'the payload has neither a `file_map` (NoirCompiledContract) nor a `fileMap` '
      + '(ContractArtifact) beside a `functions` array, so it is not an artifact this resolver '
      + 'knows how to read. REPORTED rather than treated as "no artifact": an unrecognised shape '
      + 'and an absent one are the same value and only one of them is a fact about the contract.');
  }

  // snake_case goes through upstream's own loader; camelCase is already loaded and needs its
  // Buffers back. Both end at the same `ContractArtifact`, which is the point of doing it here
  // rather than in each provider.
  let artifact: Record<string, unknown>;
  try {
    artifact = (shape === 'snake_case'
      ? crypto.loadContractArtifact(candidate.raw)
      : reviveBuffers(candidate.raw)) as Record<string, unknown>;
  } catch (err) {
    return reject('unrecognised-key-shape',
      `loading the ${shape} payload threw ${(err as Error)?.name ?? 'an error'}: `
      + `${String((err as Error)?.message).slice(0, 200)}`);
  }

  const functions = (artifact.functions ?? []) as { name?: string; bytecode?: unknown;
    debugSymbols?: string }[];
  const dispatch = functions.find(f => f.name === 'public_dispatch');
  if (dispatch === undefined) {
    return reject('no-public-dispatch',
      `the artifact declares ${functions.length} function(s) and none is \`public_dispatch\`, so `
      + 'it carries no public bytecode to compare against the class\'s `packedBytecode`');
  }

  const bytecode = Buffer.isBuffer(dispatch.bytecode)
    ? dispatch.bytecode
    : Buffer.from(String(dispatch.bytecode), 'base64');
  const chainBytecode = Buffer.from(contractClass.packedBytecode, 'base64');
  if (!bytecode.equals(chainBytecode)) {
    return reject('bytecode-mismatch',
      `the artifact's public_dispatch is ${bytecode.length} byte(s) and the class's `
      + `packedBytecode is ${chainBytecode.length}; they are not the same code`);
  }

  const artifactHash = (await crypto.computeArtifactHash(artifact)).toString();
  if (artifactHash !== contractClass.artifactHash) {
    return reject('artifact-hash-mismatch',
      `computeArtifactHash answers ${artifactHash} and the class commits to `
      + `${contractClass.artifactHash}. THE BYTECODE MATCHED AND THIS DID NOT, which is the case `
      + 'a bytecode-only check accepts: a different release of the same contract, with a '
      + 'different debug map over identical code.');
  }

  const publicBytecodeCommitment = await crypto.computePublicBytecodeCommitment(bytecode);
  const contractClassId = (await crypto.computeContractClassId({
    artifactHash: crypto.frFromHexString(artifactHash),
    privateFunctionsRoot: crypto.frFromHexString(contractClass.privateFunctionsRoot),
    publicBytecodeCommitment,
  })).toString();
  if (contractClassId !== contractClass.id) {
    return reject('class-id-mismatch',
      `recomputing the class id from this artifact gives ${contractClassId} and the chain's `
      + `instance names ${contractClass.id}`);
  }

  // The debug info, through upstream's decoder. `source_map.ts` refuses to re-implement
  // deflate-raw + base64 + JSON and this module refuses for the same reason.
  let debugInfo: DebugInfoLike;
  try {
    const infos = crypto.parseDebugSymbols(String(dispatch.debugSymbols ?? ''));
    if (!Array.isArray(infos)) throw new Error('debug_infos is not an array');
    if (infos.length !== 1) {
      return reject('debug-infos-count',
        `public_dispatch's debug symbols carry ${infos.length} debug_infos entries, not exactly 1`);
    }
    debugInfo = infos[0] as DebugInfoLike;
  } catch (err) {
    return reject('undecodable-debug-symbols',
      `the artifact verified but its public_dispatch debug_symbols did not decode: `
      + `${(err as Error)?.name ?? 'error'} ${String((err as Error)?.message).slice(0, 160)}`);
  }

  // `function_locations` IS CARRIED THROUGH, AND IT STAYS snake_case ON BOTH SHAPES.
  //
  // It is what names a Noir frame — `ContractSourceMap.framesFor` answers "which function contains
  // this offset" out of it, and without it every frame in the call tree would be an anonymous file
  // basename. Measured on `@aztec/protocol-contracts@5.3.0-nightly.20260819`'s FeeJuice: upstream's
  // `loadContractArtifact` leaves the key spelled `function_locations` inside each `fileMap` entry
  // even though the entry's siblings are camelCase, so it survives the snake_case branch's loader
  // and the camelCase branch's `reviveBuffers` alike — 45 entries on file 17, 726 across the 32
  // files. `functionLocations` is accepted too rather than assumed absent, because an unrecognised
  // spelling and an artifact with no functions are the same empty array otherwise.
  const files = new Map<number, SourceFile>();
  for (const [id, entry] of Object.entries(
    (artifact.fileMap ?? {}) as Record<string, {
      path: string;
      source: string;
      function_locations?: { name: string; start: number }[];
      functionLocations?: { name: string; start: number }[];
    }>,
  )) {
    files.set(Number(id), {
      path: entry.path,
      source: entry.source,
      functionLocations: entry.function_locations ?? entry.functionLocations ?? [],
    });
  }

  // The digest's inputs as the ARTIFACT stores them, taken from the candidate's own payload rather
  // than from the loaded artifact, so a consumer given them decodes the same bytes this did.
  const rawObj = candidate.raw as { functions?: { name?: string; debug_symbols?: unknown; debugSymbols?: unknown }[];
    file_map?: unknown; fileMap?: unknown };
  const rawDispatch = rawObj.functions?.find(f => f?.name === 'public_dispatch');
  const rawSymbols = shape === 'snake_case' ? rawDispatch?.debug_symbols : rawDispatch?.debugSymbols;
  if (typeof rawSymbols !== 'string' || rawSymbols !== String(dispatch.debugSymbols ?? '')) {
    return reject('undecodable-debug-symbols',
      'the stored public_dispatch debug_symbols is not a string, or is not the one the loader decoded');
  }
  const rawFileMap = JSON.parse(JSON.stringify((shape === 'snake_case' ? rawObj.file_map : rawObj.fileMap) ?? {}));
  // THE PUBLISHED GUARANTEE: the digest recomputes from the stored inputs a bundle carries. The
  // debug symbols are the same string (checked above); the file map is recomputed from the stored
  // one by the same rule a consumer follows (`SourceBundle`'s doc), and must give the same digest.
  const debugDigest = debugDigestOf(debugInfo, files, crypto);
  const rawFiles = new Map<number, SourceFile>(Object.entries(rawFileMap as Record<string, {
    path: string; source: string;
    function_locations?: { name: string; start: number }[]; functionLocations?: { name: string; start: number }[];
  }>).map(([id, e]) => [Number(id), { path: e?.path, source: e?.source,
    functionLocations: e?.function_locations ?? e?.functionLocations ?? [] }]));
  let fromStored: string | null = null;
  try {
    fromStored = debugDigestOf(debugInfo, rawFiles, crypto);
  } catch {
    fromStored = null;
  }
  if (fromStored !== debugDigest) {
    return reject('debug-digest-unreproducible',
      'the debug digest recomputed from the stored debug_symbols and file_map differs from the '
      + 'digest of what the loader produced, so a published bundle could not reproduce it');
  }

  const sourceType = sourceTypeOf(candidate);
  const pin = sourceType === 'pinned-package' && isArtifactPin(candidate.pin)
    ? { name: candidate.pin.name, version: candidate.pin.version, integrity: candidate.pin.integrity }
    : null;
  return {
    distributor: candidate.distributor,
    sourceType,
    pin,
    origin: candidate.origin,
    shape,
    artifactHash,
    contractClassId,
    bytecode,
    debugInfo,
    files,
    debugDigest,
    verifiedWith,
    rawDebugSymbols: { public_dispatch: rawSymbols },
    rawFileMap,
  };
}

/**
 * The digest corroboration is counted on: exactly `debug_symbols` and `file_map`, and nothing else.
 *
 * `file_map` is all of each entry the resolver carries: the path, the source text AND the
 * `function_locations`, which name the Noir frames a recording opens. Two candidates that differ
 * only in function names therefore have different digests and refuse as `debug-conflict`.
 *
 * The file entries are sorted by id, and each file's function locations by `(start, name)`, and
 * rendered as tuples, so the digest is a function of the CONTENT rather than of a JSON key order
 * or a list order two producers need not share.
 */
export function debugDigestOf(
  debugInfo: DebugInfoLike,
  files: ReadonlyMap<number, SourceFile>,
  crypto: Pick<ArtifactCrypto, 'sha256Hex'>,
): string {
  return crypto.sha256Hex(new TextEncoder().encode(debugDigestPreimageOf(debugInfo, files)));
}

/**
 * The exact text {@link debugDigestOf} hashes (its sha256 over the UTF-8 bytes is the digest):
 * `JSON.stringify({ debugInfo, files })` with `files` as `[id, path, source, [[start, name]…]]`
 * sorted as described there. Exported so a shared test vector can pin its length and hash.
 */
export function debugDigestPreimageOf(
  debugInfo: DebugInfoLike,
  files: ReadonlyMap<number, SourceFile>,
): string {
  const functionLocationsOf = (f: SourceFile): [number, string][] =>
    (f.functionLocations ?? [])
      .map((l): [number, string] => [l.start, l.name])
      .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonical = JSON.stringify({
    debugInfo,
    files: [...files.entries()].sort((a, b) => a[0] - b[0])
      .map(([id, f]) => [id, f.path, f.source, functionLocationsOf(f)]),
  });
  return canonical;
}

// ---------------------------------------------------------------------------------------------
// The resolution
// ---------------------------------------------------------------------------------------------

export interface ResolveOptions {
  /**
   * Refuse a resolution whose debug digest is attested by only one source type.
   *
   * DEFAULT `false`, and the default is a decision rather than a convenience: as measured on
   * 2026-09-01 the only class any of this campaign's captured containers resolves — FeeJuice at
   * `0x…03`, class `0x1f85d8b9…` — is served by npm and by nothing else, so `true` would ship a
   * capability that resolves zero contracts. `false` resolves it AND makes the container say
   * `corroboration=single-distributor` with the distributor named. Whether the debug information
   * is SHOWN is decided by `binding`, not by this option: an `unbound` class resolves under either
   * setting and stays at the bytecode level.
   */
  readonly requireCorroboration?: boolean;
  /**
   * Where `contractClass` came from, recorded on the resolution as `classSource`. Omitted, it is
   * the node. `class_recomputation.ts` `resolveExecutedClass` passes the record of a class
   * recomputed from a pinned artifact, so every resolution that rests on one says so.
   */
  readonly classSource?: ClassSource;
}

/**
 * Ask every provider, verify every answer, and report what was proved.
 *
 * **EVERY PROVIDER IS ASKED EVEN AFTER ONE SUCCEEDS.** A resolver that stopped at the first
 * verified candidate could never report `corroborated`, and would make the corroboration field a
 * constant dressed as a measurement — this campaign's most-repeated defect. The cost is one extra
 * fetch per contract; the alternative is a claim nothing can contradict.
 *
 * **AND EVERY REJECTION IS KEPT.** A resolution that failed because three providers each answered
 * `artifact-hash-mismatch` is a different fact from one where three providers answered nothing, and
 * a caller reading only `resolved: false` cannot tell them apart.
 */
export async function resolveContractArtifact(
  address: string,
  contractClass: ContractClassPublicLike,
  providers: readonly ArtifactProvider[],
  crypto: ArtifactCrypto | ArtifactLoaders,
  options: ResolveOptions = {},
): Promise<ArtifactResolution> {
  // THE ADMISSION IS DECIDED HERE, ONCE, AND RECORDED ON THE RESOLUTION. Every admission fact a
  // recording or a capture states (the report's `admitted`, a bundle, a class binding, the
  // container's `admitted=yes|no`) and every filter that withholds debug information reads this
  // one value through `admittedOf`, so none of them can come to a different answer.
  const r0 = await resolveUnrecorded(address, contractClass, providers, crypto, options);
  const r = { ...r0, classSource: options.classSource ?? { kind: 'node' } } as typeof r0;
  const admitted = admissionOf(r);
  // A BOUND class that is NOT ADMITTED loses its debug information here, exactly as an unbound one
  // does in `resolveUnrecorded`: what leaves the resolver for it is its bytecode-level proof, its
  // binding, its pin and `admitted: false`, and nothing a consumer could display.
  if (!admitted && r.resolved && isBound(r)) {
    return { ...r, artifact: withoutDebugInformation(r.artifact as VerifiedArtifact),
      agreeing: (r.agreeing as readonly VerifiedArtifact[]).map(withoutDebugInformation),
      admitted: false } as UnadmittedResolution;
  }
  return { ...r, admitted } as ArtifactResolution;
}

async function resolveUnrecorded(
  address: string,
  contractClass: ContractClassPublicLike,
  providers: readonly ArtifactProvider[],
  crypto: ArtifactCrypto | ArtifactLoaders,
  options: ResolveOptions,
): Promise<ArtifactResolution> {
  const candidates: ArtifactCandidate[] = [];
  for (const provider of providers) {
    try {
      candidates.push(...(await provider(contractClass)));
    } catch (err) {
      // A provider that throws is a provider that answered nothing, and it is recorded as such
      // rather than aborting the resolution — one unreachable registry must not cost a contract
      // that another registry serves.
      candidates.push({
        distributor: 'provider-error',
        sourceType: 'other',
        origin: `${(err as Error)?.name ?? 'Error'}: ${String((err as Error)?.message).slice(0, 160)}`,
        raw: null,
      });
    }
  }

  const verified: VerifiedArtifact[] = [];
  const rejected: RejectedCandidate[] = [];
  for (const candidate of candidates) {
    const loader = loaderFor(candidate, crypto);
    if ('refused' in loader) {
      rejected.push({ distributor: candidate.distributor, origin: candidate.origin,
        fault: 'no-loader-for-release', detail: loader.refused });
      continue;
    }
    const outcome = await verifyCandidate(candidate, contractClass, loader.crypto, loader.verifiedWith);
    if ('fault' in outcome) rejected.push(outcome);
    else verified.push(outcome);
  }

  if (verified.length === 0) {
    return {
      resolved: false,
      address,
      contractClassId: contractClass.id,
      rejected,
      candidatesConsidered: candidates.length,
      reason:
        `no off-chain artifact was proved to be class ${contractClass.id}. `
        + `${candidates.length} candidate(s) were considered and ${rejected.length} rejected`
        + (rejected.length === 0 ? '' : `: ${rejected.map(r => `${r.origin} -> ${r.fault}`).join('; ')}`)
        + '. THE RUNG STAYS 3 AND THE STEPS STAY UNPOSITIONED — a chain-fetched contract whose '
        + 'artifact cannot be proved is exactly the case recording.ts\'s ceiling describes.',
    };
  }

  // THE BINDING, decided before anything is chosen, and from the whole set rather than its order.
  //
  // Every verified candidate agrees on `artifactHash` and the bytecode by construction, so which
  // one is reported cannot change what the AVM runs. It CAN change the debug information, which is
  // why disagreement refuses rather than picks: a class whose verified candidates carry more than
  // one debug digest is `unbound` with `debug-conflict`, and the provider order plays no part.
  const digests = new Set(verified.map(v => v.debugDigest));
  const conflict = digests.size > 1;
  // The reported artifact: a pinned-package candidate when there is one, then the lowest
  // (debugDigest, origin). Neither depends on the order the providers answered in.
  const chosen = [...verified].sort((a, b) =>
    Number(b.sourceType === 'pinned-package') - Number(a.sourceType === 'pinned-package')
    || a.debugDigest.localeCompare(b.debugDigest)
    || a.origin.localeCompare(b.origin))[0]!;
  const agreeing = conflict ? [] : verified;
  const agreeingDistributors = [...new Set(agreeing.map(v => v.distributor))].sort();
  const agreeingSourceTypes = [...new Set(agreeing.map(v => v.sourceType))].sort();
  const corroboration: SourceCorroboration =
    agreeingSourceTypes.length >= 2 ? 'corroborated' : 'single-distributor';
  const binding: ArtifactBinding =
    !conflict && agreeingSourceTypes.includes('pinned-package') ? 'pinned-package' : 'unbound';
  const bindingRefusal: BindingRefusal | null = conflict ? 'debug-conflict' : null;

  if (options.requireCorroboration === true && corroboration !== 'corroborated') {
    return {
      resolved: false,
      address,
      contractClassId: contractClass.id,
      rejected,
      candidatesConsidered: candidates.length,
      reason:
        `class ${contractClass.id} WAS proved — ${verified.length} candidate(s) matched its `
        + `artifactHash, its packedBytecode and its class id — but its debug_symbols and file_map `
        + (conflict
          ? `differ between the verified candidates (${digests.size} digests), `
          : `are attested by ${agreeingSourceTypes.length} source type `
            + `(${agreeingSourceTypes.join(', ')}; distributors ${agreeingDistributors.join(', ')}), `)
        + 'and requireCorroboration was set. artifactHash does not commit to either, and this '
        + 'caller asked for two source types to agree.',
    };
  }

  const reason =
      `class ${contractClass.id} is proved by ${chosen.origin}: computeArtifactHash = `
      + `${chosen.artifactHash} equals the class's, public_dispatch is byte-equal to the class's `
      + `packedBytecode (${chosen.bytecode.length} bytes), and recomputing the class id from them `
      + `returns ${chosen.contractClassId}. artifactHash does NOT commit to debug_symbols or `
      + 'file_map; '
      + (conflict
        ? `the ${verified.length} verified candidates carry ${digests.size} different debug digests `
          + `(${verified.map(v => `${v.origin}=${v.debugDigest.slice(0, 16)}`).join(', ')}), so the `
          + 'debug information is not used: binding=unbound, refusal=debug-conflict'
        : `they are attested at digest ${chosen.debugDigest.slice(0, 16)} by `
          + `${agreeingSourceTypes.length} source type(s) (${agreeingSourceTypes.join(', ')}; `
          + `distributors ${agreeingDistributors.join(', ')}): binding=${binding}`
          + (binding === 'unbound' ? ', so the class is recorded at the bytecode level' : ''));
  const common = {
    resolved: true as const,
    address,
    contractClassId: contractClass.id,
    corroboration,
    agreeingDistributors,
    agreeingSourceTypes,
    rejected,
    reason,
    // The stdlib release that verified the reported artifact; see `VerifiedArtifact.verifiedWith`.
    verifiedWith: chosen.verifiedWith,
  };
  if (binding !== 'unbound' && bindingRefusal === null) {
    // `chosen` is a pinned-package candidate whenever the binding is pinned-package (see the sort
    // above), so its pin is the one the shown debug information is byte-identical to.
    return { ...common, artifact: chosen, agreeing: verified, binding, bindingRefusal, pin: chosen.pin };
  }
  // NOT SOURCE LEVEL: THE DEBUG INFORMATION IS REMOVED HERE, before any caller sees it. Only the
  // proved bytecode-level facts leave this function, so no consumer can read the debug symbols,
  // the source texts or the function locations of a class whose debug information is not bound,
  // whether or not it goes through the binding-aware helpers below.
  return {
    ...common,
    artifact: withoutDebugInformation(chosen),
    agreeing: verified.map(withoutDebugInformation),
    binding: 'unbound',
    bindingRefusal,
    pin: null,
  };
}

// ---------------------------------------------------------------------------------------------
// What a recording may use
// ---------------------------------------------------------------------------------------------

/**
 * Whether this resolution's debug information may be recorded as source positions and published:
 * bound ({@link isBound}) AND admitted, as the resolver recorded (`admitted`). Only such a resolution
 * still carries its debug information.
 */
export function isSourceLevel(resolution: ArtifactResolution): resolution is SourceLevelResolution {
  return isBound(resolution) && resolution.admitted === true;
}

/**
 * Whether a resolution's debug information is BOUND: resolved, a source-level binding and no
 * refusal. Bound is necessary and not sufficient for display; {@link isSourceLevel} also requires
 * the admission the resolver recorded.
 */
export function isBound(resolution: ArtifactResolution): boolean {
  return resolution.resolved && SOURCE_LEVEL_BINDINGS.includes(resolution.binding)
    && resolution.bindingRefusal === null;
}

/** A verified artifact without its debug information; see {@link BytecodeLevelArtifact}. */
export function withoutDebugInformation(artifact: VerifiedArtifact): BytecodeLevelArtifact {
  const { debugInfo: _debugInfo, files: _files, rawDebugSymbols: _rawDebugSymbols, rawFileMap: _rawFileMap,
    ...bytecodeLevel } = artifact;
  return bytecodeLevel;
}

/**
 * The resolutions whose `debug_symbols` and `file_map` a recording may use.
 *
 * THE ONE PLACE THE BINDING IS HONOURED AT RECORD TIME. The driver takes its session rung, its
 * source maps (`recording.ts` `contractSourcesFor`) and its source bundles ({@link sourceBundlesFor})
 * from this list, so an `unbound` class — an explorer's artifact alone, or a `debug-conflict` —
 * keeps its proved bytecode and writes no source position.
 */
export function sourceLevelResolutions(
  resolutions: readonly ArtifactResolution[],
): SourceLevelResolution[] {
  return resolutions.filter(isSourceLevel);
}

/**
 * THE ONE ADMISSION DECISION for a resolution: resolved, source level and admitted by the
 * source-display list (`source_display_releases.ts` `isAdmittedForDisplay`). Every record that
 * states admission (the report's `admitted`, a bundle's, a class binding's, the container's
 * `admitted=yes|no`) and every filter that withholds debug information (bundles, source maps, Noir
 * frames) calls this, so a recorded admission and the debug data recorded beside it cannot differ.
 * A consumer that shows source requires its own list to admit the class too; this is the runtime's
 * half of that intersection.
 */
export function admissionOf(resolution: ArtifactResolution): boolean {
  return resolution.resolved && isBound(resolution) && isAdmittedForDisplay(resolution);
}

/**
 * The admission {@link resolveContractArtifact} recorded on a resolution. A resolution that carries
 * none (one built by hand) is NOT admitted: fail closed.
 */
export function admittedOf(resolution: ArtifactResolution): boolean {
  return resolution.admitted === true;
}

/**
 * One contract class's published source, keyed by class id. Only an ADMITTED class has one.
 *
 * HOW A CONSUMER RECOMPUTES `debugDigest` FROM THE BUNDLE ALONE (no Aztec stdlib needed; this is the
 * definition {@link debugDigestOf} implements, and `verify_aztec_debug_info_binding` T23 follows it
 * with Node's zlib and crypto only):
 *   1. `debugInfo` = `JSON.parse(inflateRaw(base64decode(debugSymbols.public_dispatch))).debug_infos[0]`
 *      (the runtime refuses an artifact whose `debug_infos` has other than exactly one entry)
 *      (raw DEFLATE, RFC 1951; the parsed object's key order is kept as `JSON.parse` yields it);
 *   2. `files` = the entries of `fileMap`, sorted by `Number(id)`, each
 *      `[Number(id), path, source, locs]`, where `locs` is `function_locations` (or, if an entry has
 *      none, `functionLocations`, or else `[]`) mapped to
 *      `[start, name]` and sorted by `start`, then by `name` (UTF-16 code-unit order);
 *   3. `debugDigest` = lower-case hex of `sha256(UTF-8(JSON.stringify({ debugInfo, files })))`.
 */
export interface SourceBundle {
  readonly address: string;
  /** The class id, which is the chain's code hash. */
  readonly codeHash: string;
  /** Always `true`: a bundle exists only for a class {@link admissionOf} admits. */
  readonly admitted: true;
  readonly artifactHash: string;
  readonly origin: string;
  readonly shape: ArtifactKeyShape;
  readonly binding: ArtifactBinding;
  /** The lockfile pin for `pinned-package`; see {@link ArtifactPin}. */
  readonly pin: ArtifactPin | null;
  readonly corroboration: SourceCorroboration;
  readonly agreeingDistributors: readonly string[];
  readonly agreeingSourceTypes: readonly ArtifactSourceType[];
  readonly debugDigest: string;
  /** `path -> content`, with the artifact's own paths, which are the strings the container interned. */
  readonly files: Readonly<Record<string, string>>;
  /**
   * `{ public_dispatch: <base64> }`: that function's `debug_symbols` exactly as the artifact stores
   * it. Only `public_dispatch` is carried: it is the only function whose debug symbols the digest,
   * the source map and the recording use (the artifact carries them on its other functions too).
   */
  readonly debugSymbols: { readonly public_dispatch: string };
  /** The artifact's `file_map` exactly as stored: id -> `{ path, source, function_locations }`. */
  readonly fileMap: Readonly<Record<string, unknown>>;
}

/**
 * The source bundles a recording publishes: one per source-level class that the source-display
 * list ADMITS (`source_display_releases.ts` `isAdmittedForDisplay`), none for any other.
 *
 * ADMISSION IS APPLIED HERE, NOT BY THE CALLER, so no caller can publish a bundle the recording
 * would not show. A class bound by a release that is not on the list (SEC-962) is recorded with
 * the recorder's own frames only; a bundle for it would publish its source text, paths, origin and
 * pin beside a trace that names none of them.
 *
 * **KEYED BY CLASS ID AND NOT BY ADDRESS**, because the class id is the chain's code hash: two
 * instances of one class run the same bytecode and must not each publish a copy of its source.
 * The paths are the artifact's own (absolute build paths out of upstream's CI) and are NOT
 * rewritten, because they are the exact strings the container interned.
 */
export function sourceBundlesFor(resolutions: readonly ArtifactResolution[]): SourceBundle[] {
  // The recorded admission AND the admission itself, recomputed: a resolution built by hand that
  // claims `admitted: true` for a pin not on the list gets no bundle.
  return sourceLevelResolutions(resolutions).filter(r => admittedOf(r) && admissionOf(r)).map(r => ({
    address: r.address,
    codeHash: r.contractClassId,
    admitted: true as const,
    artifactHash: r.artifact.artifactHash,
    origin: r.artifact.origin,
    shape: r.artifact.shape,
    binding: r.binding,
    pin: r.pin,
    corroboration: r.corroboration,
    agreeingDistributors: r.agreeingDistributors,
    agreeingSourceTypes: r.agreeingSourceTypes,
    debugDigest: r.artifact.debugDigest,
    files: Object.fromEntries([...r.artifact.files.values()].map(f => [f.path, f.source])),
    debugSymbols: r.artifact.rawDebugSymbols,
    fileMap: r.artifact.rawFileMap,
  }));
}

/**
 * One class's binding, as every record a recording writes states it: decided once, by
 * {@link resolveContractArtifact}, and copied from the resolution, never re-derived.
 */
export interface ClassBinding {
  readonly address: string;
  readonly contractClassId: string;
  readonly binding: ArtifactBinding;
  readonly bindingRefusal: BindingRefusal | null;
  readonly pin: ArtifactPin | null;
  /** {@link admissionOf}: whether this runtime admitted the class's debug information. */
  readonly admitted: boolean;
  /** Where the class came from (`node`, or `recomputed` with its release and tarball digest);
   *  `null` when the resolution does not say, which is never read as the node. */
  readonly classSource: ClassSource | null;
}

/** The binding of every resolved class, for the records that describe a class without its source. */
export function classBindingsFor(resolutions: readonly ArtifactResolution[]): ClassBinding[] {
  return resolutions.flatMap(r => (r.resolved
    ? [{ address: r.address, contractClassId: r.contractClassId, binding: r.binding,
      bindingRefusal: r.bindingRefusal, pin: r.pin, admitted: admittedOf(r),
      classSource: r.classSource ?? null }]
    : []));
}
