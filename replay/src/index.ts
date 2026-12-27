// index.ts — the replay package's public surface.
//
// L0 and L1. This package talks to a node, refuses everything else, and turns a transaction hash
// into an upstream `Tx` plus the block coordinates and contract artifacts a replay needs. It does
// not execute, it does not write a container, and it does not know what a `.ct` is. L2 adds the
// historical state, L3 the recording.

export {
  ANCHOR_ONLY_METHODS,
  AZTEC_NODE_METHOD_COUNT,
  PACKAGE_ONLY_METHODS,
  REFUSAL_GROUPS,
  REFUSED_METHODS,
  REPLAY_NODE_SURFACE,
  type RefusalGroup,
  type ReplayNodeMethod,
  type ReplayNodeSurface,
} from './node_surface.ts';

export {
  ALLOWED_SURFACE,
  NodeUnreachable,
  ProtocolVersionMismatch,
  probeProtocolVersion,
  protocolVersionLine,
  type ProtocolVersionReport,
  REPLAY_CLIENT_OWN_MEMBERS,
  ReplayNodeSurfaceExceeded,
  SettledTransactionBodyMismatch,
  SettledTransactionNotFound,
  createReplayNodeClient,
  createUnguardedNodeClientForControls,
  type ObservedVersionHeaders,
  type ReplayNodeClient,
  type ReplayNodeClientOptions,
} from './node_client.ts';

export { strictSurface } from './strict_surface.ts';

export {
  COMPONENTS_VERSION_FIELDS,
  PINNED_NETWORK,
  PINNED_PROTOCOL_VERSION,
  type ComponentsVersionField,
} from './pinned_protocol_version.ts';

export {
  MEMBERSHIP_WITNESS_QUERIES,
  type AssertReplayClientIsAWitnessSource,
  type MembershipWitnessQuery,
  type MembershipWitnessSource,
} from './membership_witness_source.ts';

// ---- L1 ------------------------------------------------------------------------------------

export {
  CONTRACT_RESOLUTION_METHODS,
  CONTRACT_RESOLUTION_REFERENCE_BLOCK,
  INTRA_BLOCK_BODY_METHODS,
  MISSING_ARTIFACT_STAGES,
  MissingContractArtifact,
  SettlingBlockUnavailable,
  declarePublicHalf,
  fetchIntraBlockBody,
  fetchSettledTransaction,
  fetchVerifiedIntraBlockBody,
  publicCallTargets,
  resolvePublicContracts,
  resolvePublicContractsUnguardedForControls,
  type ContractReferenceBlock,
  type ContractResolution,
  type FetchSettledTransactionOptions,
  type MissingArtifactStage,
  type PublicHalfDeclaration,
  type SettledTransaction,
} from './settled_transaction.ts';

export {
  PRIVATE_HALF_AVAILABLE,
  PRIVATE_HALF_AVAILABLE_REASON,
  PRIVATE_HALF_UNAVAILABLE,
  PRIVATE_HALF_UNAVAILABLE_REASON,
  declarePrivateHalf,
  measureLocalPrivateExecution,
  type LocalPrivateExecution,
  type PrivateHalfDeclaration,
  type PrivateHalfSource,
  type PublishedPrivateEffects,
} from './private_half.ts';

// ---- L2 ------------------------------------------------------------------------------------

export {
  ANSWERABLE_TREES,
  HYDRATION_METHODS,
  HydrationDidNotConverge,
  IntraBlockOverlayInconsistent,
  IntraBlockPredecessorsUnavailable,
  L1ToL2MessageReadUnanswerable,
  ModuleRefusedReplay,
  NoteHashReadUnanswerable,
  ReplayBudgetExceeded,
  NOTE_HASH_PAD_LIMIT,
  NoteHashPlacementRefused,
  type NoteHashPlacementRefusal,
  ROUTE_DISPOSITIONS,
  SEED_SKIP_REASONS,
  UNANSWERABLE_TREES,
  answerQueries,
  emptySeed,
  seedSize,
  type HistoricalStateSource,
  type HydrationRound,
  type ResidentSeed,
  type SeedSkipReason,
  type SeededLeaf,
  type SkippedQuery,
  type WorldStateQuery,
} from './historical_state.ts';
export {
  PROVEN_SOURCE_METHODS,
  WITNESS_NOT_PROVEN_REASONS,
  WitnessNotProven,
  provenStateSource,
  type ProvableNodeSource,
  type ProvenStateSource,
  type WitnessNotProvenReason,
} from './witness_proof.ts';

export { LeafIndexMalformed, exactLeafIndex } from './leaf_index.ts';
export { NODE_RPC_MAX_BYTES, NODE_RPC_TIMEOUT_MS, boundedJsonRpcFetch } from './bounded_rpc_fetch.ts';

export {
  DEEPEST_MEASURED_REPLAY_MS,
  DEFAULT_BLOCK_BUDGET_MS,
  parseBlockBudgetSeconds,
  DEFAULT_REPLAY_BUDGET_MS,
  checkReplayBudget,
  parseBudgetSeconds,
  replayBudgetElapsedMs,
  startReplayBudget,
  type ReplayBudget,
} from './replay_budget.ts';

export {
  DEFAULT_MAX_ROUNDS,
  RECORDING_PASS_REASON,
  NothingPublicToReplay,
  RecordingPassDiverged,
  STATE_REFERENCE_TREES,
  TREE_ROOTS_DIVERGE_REASON,
  compareToPublishedEffects,
  declareTreeRoots,
  applySeed,
  l1ToL2MessageReadsFrom,
  noteHashReadsFrom,
  queriesFrom,
  recordingPass,
  replaySettledTransaction,
  type EffectComparison,
  type IntraBlockReplayInput,
  type ReplayAvmHost,
  type ReplayAvmInstance,
  type ReplayOptions,
  type ReplayOutcome,
  type ReplayVerdict,
  type RecordingPass,
  type TreeRootDeclaration,
} from './replay_execution.ts';

// ---- L4 ------------------------------------------------------------------------------------

export {
  OUTCOME_KINDS,
  WINDOW_METHODS,
  readReplayableWindow,
  replayBlockPass,
  replayReplayableWindow,
  type BlockPassOptions,
  type BlockPassReport,
  type OutcomeKind,
  type RangeOptions,
  type RangeReport,
  type ReplayableWindow,
  type TransactionOutcome,
} from './range.ts';

export {
  BOUNDARY_CHECKS,
  BOUNDARY_METHODS,
  INTRA_BLOCK_CONTROLS,
  INTRA_BLOCK_PADDING,
  IntraBlockControlNotApplicable,
  SUBJECT_CHECKS,
  assertOverlayExcludesOwnEffects,
  buildIntraBlockOverlay,
  checkBlockBoundaries,
  fieldKey,
  intraBlockBodyFrom,
  isVerifiedIntraBlockBody,
  noteHashLeafIndex,
  overlayForSubject,
  perturbBodyForControls,
  prestateViewOf,
  readsPredecessorEffects,
  verifyIntraBlockBody,
  type BodyEffect,
  type BoundaryCheck,
  type BoundaryFailure,
  type BoundaryLeafCounts,
  type BoundaryReport,
  type BoundarySource,
  type FieldLike,
  type IntraBlockBody,
  type IntraBlockControl,
  type IntraBlockOverlay,
  type IntraBlockProvenance,
  type OverlayNullifierRead,
  type OverlayPublicDataRead,
  type PrestateView,
  type StateReferenceLike,
  type TxEffectLike,
  type VerifiedIntraBlockBody,
} from './intra_block_prestate.ts';

// ---- L1-to-L2 message reads --------------------------------------------------------------

export {
  applyL1ToL2Seed,
  checkConvergedL1ToL2Reads,
  confirmL1ToL2MessageReads,
  decodeL1ToL2MessageReads,
  emptyL1ToL2Seed,
  hintedL1ToL2Indexes,
  L1ToL2MessageNotConfirmed,
  L1ToL2MessageReadsMalformed,
  NOT_CONFIRMED_REASONS,
  type L1ToL2MessageCapableInstance,
  type L1ToL2MessageRead,
  type L1ToL2MessageWitnessSource,
  type L1ToL2Seed,
  type NotConfirmedReason,
  type SeededL1ToL2Message,
} from './l1_to_l2_message_seed.ts';

// ---- L3 ------------------------------------------------------------------------------------

export {
  CHAIN_CONTRACT_RUNG_CEILING_REASON,
  ExecutedStepsUnusable,
  RECORDING_METADATA_KEYS,
  REPLAY_STEP_PRODUCER,
  RUNG_BYTECODE_VALUE,
  RUNG_FUNCTION_VALUE,
  RUNG_SOURCE_VALUE,
  STEP_STREAM_FAULTS,
  ContractSourceNotAdmitted,
  ContractSourceNotBound,
  admittedForRecording,
  bindingRecordOf,
  buildSettledRecording,
  contractSourcesFor,
  isBoundContractSource,
  recordingIdFor,
  type ContractRungDeclaration,
  type RecordingMetadataKey,
  type RecordingWriter,
  type ResolvedContractSource,
  type SettledRecording,
  type StepStreamFault,
} from './recording.ts';

// ---- L5 --------------------------------------------------------------------------------------

export {
  SOURCE_DISPLAY_DERIVED_FROM,
  SOURCE_DISPLAY_FORMAT,
  SOURCE_DISPLAY_RELEASES,
  isAdmittedForDisplay,
  isAdmittedPin,
  type SourceDisplayRelease,
} from './source_display_releases.ts';

export {
  ARTIFACT_BINDINGS,
  ARTIFACT_KEY_SHAPES,
  ARTIFACT_SOURCE_TYPES,
  BINDING_REFUSALS,
  admissionOf,
  admittedOf,
  loaderFor,
  majorOf,
  SOURCE_CORROBORATION,
  SOURCE_LEVEL_BINDINGS,
  VERIFICATION_FAULTS,
  classBindingsFor,
  debugDigestOf,
  debugDigestPreimageOf,
  isArtifactPin,
  isBound,
  isSourceLevel,
  keyShapeOf,
  resolveContractArtifact,
  reviveBuffers,
  sourceBundlesFor,
  sourceLevelResolutions,
  sourceTypeOf,
  verifyCandidate,
  withoutDebugInformation,
  type ArtifactBinding,
  type ArtifactCandidate,
  type ArtifactCrypto,
  type ArtifactLoader,
  type ArtifactLoaders,
  type ArtifactKeyShape,
  type ArtifactPin,
  type ArtifactProvider,
  type ArtifactResolution,
  type ArtifactSourceType,
  type BindingRefusal,
  type BytecodeLevelArtifact,
  type BytecodeLevelResolution,
  type ClassBinding,
  type ContractClassPublicLike,
  type RejectedCandidate,
  type ResolveOptions,
  type SourceBundle,
  type SourceCorroboration,
  type SourceLevelResolution,
  type VerificationFault,
  type VerifiedArtifact,
} from './artifact_resolution.ts';
export {
  RECOMPUTATION_REFUSALS,
  classIdBinds,
  contractClassFor,
  recomputeContractClass,
  resolveExecutedClass,
  type ClassRecomputation,
  type ClassRecomputer,
  type ClassSource,
  type NodeClassLookup,
  type PinnedArtifactRelease,
  type RecomputationAttempt,
  type RecomputationRefusal,
  type RecomputedClass,
  type RecomputeOptions,
} from './class_recomputation.ts';

export {
  AZTECSCAN_BASE_URLS,
  aztecscanArtifactProvider,
  packageArtifactProvider,
  stdlibArtifactCrypto,
  type PackageArtifacts,
  type PackagePin,
  type StdlibBindings,
} from './artifact_providers.ts';

export {
  PATCH_REQUIRED_CONFIG_FIELDS,
  REPLAY_COLLECTION_FLAGS,
  encodeRecordingInputs,
  encodeReplayInputs,
  recordingSimulatorConfig,
  replaySimulatorConfig,
} from './replay_inputs.ts';

// THE FIXTURE FORMAT IS DELIBERATELY NOT RE-EXPORTED HERE. It lives in `replay/tools/
// settled_fixture.ts` because it assembles a JSON-RPC envelope by hand, and L0's
// `verify_client_uses_upstream_schema` asserts that nothing in `replay/src` declares a wire type —
// which is the invariant that says this client's request and response types are upstream's alone.
// That check is what moved the file; see its header. A caller who wants to record or replay a
// fixture imports it from `replay/tools/settled_fixture.ts` on purpose.
