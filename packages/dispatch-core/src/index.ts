export const VERSION = '0.0.1';

// Error types and helpers
export type { DispatchErrorCode, DispatchResult } from './errors.js';
export { ok, fail, V2_REFUSAL_CODES } from './errors.js';

// Dispatch types
export type {
  HandoffMode,
  HandoffStatus,
  HandoffFrontmatter,
  ReviewedWriteScopePathKind,
  ReviewedWriteScopeAccessSource,
  ReviewedWriteScopeEntry,
  ReviewedWriteScope,
  EnvironmentWritability,
  ContainerDetection,
  RouteViability,
  RouteVerdict,
  HostConfigReport,
  CheckEnvironmentResult,
  TokenPayload,
  DispatchToken,
  CreateHandoffOpts,
  CreateHandoffInput,
  CreateHandoffResult,
  ReviewOpts,
  ReviewResult,
  CleanupOpts,
  CleanupReport,
  StatusResult,
  TokenInfo,
  ActiveLaunchInfo,
} from './types.js';

// Background launch types
export type {
  BackgroundLaunchResult,
  TerminalRunStatus,
  RunStatus,
  InternalRunStatus,
  WaitForRunResult,
  RunArtifactResult,
  ControllerMetadata,
  ResolvedRun,
  BackgroundLaunchOpts,
  WaitForRunOpts,
  GetResponseOpts,
} from './types-background.js';

// Zod schemas
export {
  handoffModeSchema,
  tokenPayloadSchema,
} from './schemas.js';

// Platform-aware paths
export {
  resolveConfigDir,
  getConfigDir,
  getReviewDir,
  getRunDir,
  getKbRoot,
} from './paths.js';

// Agent framing files (contract/agents/<name>/prompt.md)
export type { AgentFile } from './agent-files.js';
export { loadAgentFile } from './agent-files.js';

// Run state (shared v1/v2 seam). NOTE: `TerminalRunStatus` is intentionally NOT re-exported here
// under its own name — `types-background.ts` already exports a structurally identical
// `TerminalRunStatus` (same literal union) via the "Background launch types" section above, and
// re-exporting run-state.ts's copy under the same bare name is a duplicate-identifier compile
// error (TS2300). Consumers needing the type get it from that existing export; code inside this
// package imports it directly from './run-state.js'.
export { writeAtomic, writeJsonAtomic, writeStateMetadata, isAlive, isRecordedProcessAlive, signalChildProcessGroup, HEARTBEAT_INTERVAL_MS } from './run-state.js';

// Mountability containment check (mountability.ts) — shared by admission.ts's
// data-mount rule and code-freshness.ts's write-scope overlap check.
export { isWithinRoot } from './mountability.js';

// Environment
export {
  checkEnvironment,
  deriveRouteVerdicts,
  detectContainer,
  probeWritability,
  runProcess,
} from './environment.js';

// Cleanup
export { cleanup } from './cleanup.js';

// Worker event parsing (WK-0153)
export type { WorkerEventProjection } from './worker-events.js';
export { parseWorkerEvents } from './worker-events.js';

// Handoff creation
export { FIXUP_AUTHORING_RULES, createHandoff, renderHandoff } from './create-handoff.js';

// Review derivation (WK-0132 Slice 2)
export type { DeriveReviewOpts, DeriveReviewResult } from './derive-review.js';
export { deriveReview } from './derive-review.js';

// Post-run artifact commit (DEC-0038)
export { commitArtifacts, commitWorkItemRecord } from './commit-artifacts.js';

// Status
export { status, readLogTail } from './status.js';

// Lookup
export { resolveRun, readRunArtifacts } from './lookup.js';

// Wait
export { waitForRun } from './wait.js';

// Wrapper (convenience functions)
export {
  cleanupState,
  readDispatchStatus,
} from './wrapper.js';

// ---------------------------------------------------------------------------
// V2 dispatch pipeline (PLN-0004 S0). Lives alongside v1 above; nothing in
// this section replaces or modifies a v1 export. `HandoffMode` collides with
// v1's own export of the same name (types.ts) — the v2 one is re-exported as
// `V2HandoffMode`.
// ---------------------------------------------------------------------------

// HO frontmatter parsing (§5)
export type { Handoff, HandoffMode as V2HandoffMode } from './ho.js';
export { parseHandoff, parseHandoffContent } from './ho.js';

// Admission gate (§7 S0 subset)
export type { AdmissionResult } from './admission.js';
export { checkAdmission, checkWorkItemExists, checkWorkItemChain } from './admission.js';

// Model registry (T23 S0 seed) — deprecated; superseded by resolveModelFromConfig (S3 block below)
export type { ModelEntry, ModelRegistry } from './model-registry.js';
export { getDefaultRegistry, resolveModel } from './model-registry.js';

// Mechanical prompt assembly (§8)
export type { AssembledPrompt } from './assemble.js';
export { assemblePrompt } from './assemble.js';

// Pi adapter (facts-only; D10)
export type { PiModelsJson, PiInvocation, PiUsage, PiResult } from './adapters/pi.js';
export { buildModelsJson, buildInvocation, parsePiOutput } from './adapters/pi.js';

// Codex adapter (facts-only; D10 / DEC-0009). NOTE: codex.ts's own build
// function is named `buildInvocation` (mirrors pi.ts's naming exactly), so
// it is re-exported here under `buildCodexInvocation` — re-exporting two
// different bindings under the same bare name from this barrel is a
// duplicate-identifier compile error. `parseCodexOutput` has no such
// collision and keeps its own name.
export type { CodexInvocation, CodexUsage, CodexResult } from './adapters/codex.js';
export { buildInvocation as buildCodexInvocation, parseCodexOutput } from './adapters/codex.js';

// Claude adapter (facts-only; D10 / DEC-0009). Same collision as codex.ts:
// claude.ts's own build function is also named `buildInvocation` (mirrors
// pi.ts's naming exactly), so it is re-exported here under
// `buildClaudeInvocation`. `parseClaudeOutput` has no such collision and
// keeps its own name.
export type { ClaudeInvocation, ClaudeUsage, ClaudeResult } from './adapters/claude.js';
export { buildInvocation as buildClaudeInvocation, parseClaudeOutput } from './adapters/claude.js';

// Direct bash execution (D6 Phase 2 — replaces wsl2.ts's execViaWsl2)
export type { ExecBashOpts, ExecBashResult } from './exec-direct.js';
export { execBash, MAX_BUFFER_BYTES } from './exec-direct.js';

// bwrap jail args (§11 S0 minimum). buildJailArgs is superseded by
// buildBwrapPlan (D6) as pipeline.ts's own call path but stays defined/
// exported — its output shares buildJailPlanSteps's mount-logic walk with
// buildBwrapPlan and it remains independently unit-tested
// (tests/dispatch-v2-jail.test.ts).
export type { JailOpts, JailArgs } from './jail.js';
export { buildJailArgs, SYSTEM_ROOTS } from './jail.js';

// Ephemeral clone management (§8)
export type { CloneOpts, CloneResult } from './clone.js';
export { createClone, removeClone, sweepOrphanClones } from './clone.js';

// Delivery gate (§8 — stage -> check -> land). The implement branch stages,
// checks and lands one tree; the advisory branch reuses the stage script for
// mutation detection only.
export type {
  DeliveryOpts,
  DeliveryOutcome,
  BashScript,
  StageScriptOpts,
  StageResult,
  StageParseResult,
  StageRunOpts,
  StageRunResult,
  StageVerdict,
  LandScriptOpts,
  LandOutcome,
  LandParseResult,
  QuarantineScriptOpts,
  StagedBlob,
  ScanStagedBlobsOpts,
  ScanStagedBlobsResult,
} from './delivery.js';
export {
  checkWriteScope,
  STAGE_TEMP_PREFIX,
  STAGE_RAW_LISTING_FILENAME,
  STAGE_IGNORED_FILENAME,
  DELIVERY_SCAN_CAP_BYTES,
  buildStageScript,
  parseStageOutput,
  runStageScript,
  classifyStage,
  scanStagedBlobs,
  buildLandScript,
  parseLandOutput,
  buildQuarantineScript,
} from './delivery.js';

// Capture (§5/§8 — response doc + provenance write-back fields)
export type { CaptureOpts, CaptureResult, ProvenanceWriteBack } from './capture.js';
export { writeResponseDoc, buildProvenanceWriteBack } from './capture.js';

// Host preflight + remediation (T27; DEC-0008 D20)
export type { PreflightResult } from './preflight.js';
export { runPreflight, parsePreflightOutput, gateGitVersion, MIN_GIT_VERSION } from './preflight.js';

// The runDispatch() pipeline
export type { DispatchOpts, DispatchResult2 } from './pipeline.js';
export { runDispatch } from './pipeline.js';

// ---------------------------------------------------------------------------
// V2 background dispatch (S1)
// ---------------------------------------------------------------------------

export type { DispatchBackgroundOpts, DispatchBackgroundResult, DispatchCallOpts, DispatchOutcome } from './dispatch-background.js';
export { launchDispatchBackground, dispatch } from './dispatch-background.js';

// ---------------------------------------------------------------------------
// V2 repo-local dispatch config (S3) — wiki/.dispatch/ models.json, backends.json,
// profiles.json loaders + types
// ---------------------------------------------------------------------------

export type { BackendEntry, BackendFamily, ModelTableEntry, ProfileEntry, ProfilesConfig, RepoDispatchConfig } from './repo-config.js';
export { loadModelsTable, loadBackendsTable, loadProfilesConfig } from './repo-config.js';
export type { ValidationCommand, ValidationRegistry } from './repo-config.js';
export { loadValidationRegistry, validationRegistryFingerprint } from './repo-config.js';
export type { ValidationEvidence, ValidationStepResult, HostValidationSummary, HostValidationBaselineSummary } from './host-validation.js';
export { VALIDATION_EVIDENCE_FILE, readValidationEvidence, renderValidationEvidence, runHostValidation } from './host-validation.js';

// ---------------------------------------------------------------------------
// V2 credential resolution (S3)
// ---------------------------------------------------------------------------

export type { CredentialResolution, InjectionScriptLines } from './credentials.js';
export {
  resolveCredentials,
  checkCredentialPolicy,
  buildInjectionScript,
} from './credentials.js';

// ---------------------------------------------------------------------------
// V2 model registry resolution + harness version gate + backend fingerprint (S3)
// ---------------------------------------------------------------------------

export type { ResolvedModel, VersionGateResult, BackendFingerprint } from './model-registry.js';
export { PI_HARNESS_INFO } from './model-registry.js';
export {
  resolveModelFromConfig,
  resolveModelByMode,
  checkHarnessVersion,
  buildFingerprintFragment,
  parseFingerprintOutput,
} from './model-registry.js';

// ---------------------------------------------------------------------------
// init-dispatch (S3 ruling 11) — scaffolds blank wiki/.dispatch/ tables + README
// ---------------------------------------------------------------------------

export type { InitDispatchOpts, InitDispatchResult } from './init-dispatch.js';
export { initDispatch } from './init-dispatch.js';

// ---------------------------------------------------------------------------
// Reading list -- kb's default standing doc, the repo's standing docs per
// kind (wiki/.dispatch/reading.json), and a work item's docs frontmatter
// entries. buildReadingList is the writer-facing function (an explicit
// base_ref and already entries); readingList is the read-only seat-facing
// call (already: [], the working tree at HEAD, plus the menu).
// ---------------------------------------------------------------------------

export type {
  BuildReadingListOpts,
  ReadingListResult,
  ReadingListKind,
  ReadingMenuEntry,
  ReadingListOpts,
  SeatReadingListResult,
} from './reading-list.js';
export { buildReadingList, readingList, READING_LIST_KINDS } from './reading-list.js';

// ---------------------------------------------------------------------------
// Host-local config — host.json loader + coverage report.
// Dispatch does not read this file yet.
// ---------------------------------------------------------------------------

export type { HostBackendEntry, HostConfig, HostConfigCoverage } from './host-config.js';
export { getHostConfigPath, loadHostConfig, computeHostConfigCoverage } from './host-config.js';

// ---------------------------------------------------------------------------
// V2 required enforcement — tier resolution + tunnel + jail S5 (PLN-0004 S5)
// ---------------------------------------------------------------------------

// Tier resolution (§11 platform matrix; §7.11 no_isolation_route)
export type { HostTier, TierResolution, TierProbeInputs, TierEnvironmentInfo } from './tier.js';
export { resolveTier, checkIsolationRoute, buildTierEnvironmentInfo } from './tier.js';

// Network egress tunnel (§11 D21; T26)
export type { TunnelConfig, TunnelScripts, TunnelBashLines } from './tunnel.js';
export { buildTunnelScripts, buildTunnelBashLines, TUNNEL_RELAY_PORT, TUNNEL_SOCKET_NAME } from './tunnel.js';

// jail.ts S5 exports (T15/T25 — buildJailArgs already exported above at S0)
export type { WikiShape } from './jail.js';
export { classifyWikiShape } from './jail.js';

// ---------------------------------------------------------------------------
// D6 native spawn pipeline (PLN-0004 mid_project_review_rulings.md ruling 7) —
// frozen bwrap plan + direct spawn + worker env policy + boolean bwrap probe.
// ---------------------------------------------------------------------------

// Frozen bwrap plan (jail.ts) — replaces the generated-bash-script pattern.
export type { BwrapMount, BwrapInjectedFile, BwrapPlan, BuildBwrapPlanOpts } from './jail.js';
export { buildBwrapPlan } from './jail.js';

// Direct bwrap spawn (spawn-isolated.ts) — bounded capture + two-clock timeout.
export type { SpawnIsolatedOpts, SpawnResult } from './spawn-isolated.js';
export { spawnIsolated } from './spawn-isolated.js';

// Worker env deny-list (env-policy.ts).
export { buildWorkerEnv } from './env-policy.js';

// Value-list secret scrubber (secret-scrub.ts) — builds the resolved-value
// list and rewrites it out of a worker's stdout/stderr before capture.
export type { SecretValue, SecretValuePair, CredentialFileSnapshot, BuildSecretValueListInput, SecretScrubber, SecretMatcher } from './secret-scrub.js';
export { MIN_VALUE_LENGTH, buildSecretValueList, createSecretScrubber, createSecretMatcher, scrubText } from './secret-scrub.js';

// Boolean bwrap probe (tier.ts) — no tier enum; provenance records facts.
export type { BwrapProbeResult } from './tier.js';
export { probeBwrap, buildBwrapEnvironmentInfo } from './tier.js';

// ---------------------------------------------------------------------------
// Recovery block (PLN-0004 Session C / S6a.1 — mid_project_review_rulings.md
// ruling 1, "D1: Structured recovery signal"): `kb-dispatch-recovery.v1`
// terminal-block extraction + validation. Replaces the deleted `.dispatch-out/
// review.yaml` file channel and response-header.ts's `parseReviewFile` with
// one schema across every role that emits it (implement/worker,
// code_review/reviewer, redteam).
// ---------------------------------------------------------------------------

export type {
  RecoveryBlockEvidence,
  RecoveryBlockPayload,
  RecoveryDiagnostic,
  RecoveryKind,
  RecoveryExtractionKind,
  RecoveryFinding,
  FindingCounts,
  ReviewedControl,
  FindingSeverity as RecoveryFindingSeverity,
} from './recovery-block.js';
export { extractRecoveryBlock, validateRecoveryPayload, KB_DISPATCH_RECOVERY_VERSION } from './recovery-block.js';

// ---------------------------------------------------------------------------
// Merge delivery (WK-0132 Slice 3) — merges a dispatch delivery branch into
// the target branch after review evidence confirms a pass. Local only.
// ---------------------------------------------------------------------------

export type { FindingJudgment, MergeDeliveryOpts, MergeDeliveryResult, MergeJudgment, MergeOverride } from './merge-delivery.js';
export { FINDING_JUDGMENTS, mergeDelivery } from './merge-delivery.js';

// ---------------------------------------------------------------------------
// Stop run (WK-0144) — kills a running dispatch by run-id and marks its state
// cancelled. Local only; MCP-only entry point (no CLI command).
// ---------------------------------------------------------------------------

export type { StopRunOpts, StopRunResult } from './stop-run.js';
export { stopRun } from './stop-run.js';

// ---------------------------------------------------------------------------
// Abandon delivery — moves an unmerged implement delivery branch
// out of its work item's chain by renaming it; local only.
// ---------------------------------------------------------------------------

export type { AbandonDeliveryOpts, AbandonDeliveryResult } from './abandon-delivery.js';
export { abandonDelivery } from './abandon-delivery.js';

// ---------------------------------------------------------------------------
// Parallel-check — whether two or more work items (and, optionally, branches)
// can be built at the same time; local only, writes nothing.
// ---------------------------------------------------------------------------

export type { ParallelCheckKind, ParallelCheckFinding, ParallelCheckOpts, ParallelCheckResult } from './parallel-check.js';
export { overlaps, parallelCheck } from './parallel-check.js';
