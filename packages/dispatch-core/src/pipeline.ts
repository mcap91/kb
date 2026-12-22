/**
 * `runDispatch()` — the v2 dispatch pipeline (dispatch v2, PLN-0004 S0 Wave 3;
 * D6 Phase 2 native-spawn rewrite — mid_project_review_rulings.md ruling 7).
 * Wires the skeleton modules into one atomic, gated call (DEC-0007 D1):
 * parse -> admission -> preflight -> clone -> jail+Pi -> stage -> check/land
 * gate -> capture -> clone teardown. Facts-only adapters/scripts stay
 * facts-only (D10); this module is the one place that OWNS policy (which
 * checks gate the run, what happens on refusal, when the clone gets torn
 * down) and the one place that actually executes anything.
 *
 * Deliberately linear: this file reads top-to-bottom as the pipeline itself,
 * not as a set of composed abstractions. Failures short-circuit via early
 * `return`; the ephemeral clone is created before a `try` and always removed
 * in its `finally`, so every early return past clone-creation still cleans up
 * (the 24h orphan sweep in clone.ts is a best-effort safety net, not a
 * license to skip this).
 *
 * D6: the orchestrator runs natively on Linux — there is no Windows host and
 * no `wsl.exe` boundary to cross. Non-worker operations (git stage/land,
 * mkdir, credential/config probes) run via direct `bash -c`
 * (`exec-direct.ts`'s `execBash`) or plain `node:fs`/`node:child_process`
 * calls. The worker itself is jailed via a frozen `BwrapPlan`
 * (`jail.ts`'s `buildBwrapPlan`) spawned directly (`spawn-isolated.ts`'s
 * `spawnIsolated`) — mirrors agent-chassis's direct-spawn architecture
 * (ELv2: design mirrored only, no chassis code copied).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants as fsConstants, createReadStream, existsSync, openSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { parseHandoff, type Handoff } from './ho.js';
import { checkAdmission, checkWriteScopeEntryShape } from './admission.js';
import {
  resolveModelFromConfig,
  checkHarnessVersion,
  gatePiPresence,
  buildFingerprintFragment,
  parseFingerprintOutput,
  DEFAULT_MAX_TOKENS,
  type ResolvedModel,
  type ModelEntry,
} from './model-registry.js';
import { assemblePrompt } from './assemble.js';
import { buildInvocation, buildModelsJson, parsePiOutput } from './adapters/pi.js';
import { buildInvocation as buildCodexInvocation, parseCodexOutput, mapCodexUsageToWorkerUsageDetail, CODEX_LOGIN_RULE } from './adapters/codex.js';
import { buildInvocation as buildClaudeInvocation, parseClaudeOutput, CLAUDE_LOGIN_RULE } from './adapters/claude.js';
import { execBash, MAX_BUFFER_BYTES } from './exec-direct.js';
import {
  buildBwrapPlan,
  classifyEntry,
  deriveExactFileMounts,
  type EntryKind,
  type WikiShape,
} from './jail.js';
import { checkWriteScopeEntryKind } from './write-scope-chain.js';
import { isMountableRoot } from './mountability.js';
import { spawnIsolated, type SpawnResult } from './spawn-isolated.js';
import {
  buildSecretValueList,
  createSecretMatcher,
  loadKnownSecretValues,
  MIN_VALUE_LENGTH,
  namesInListOrder,
  readCredentialLine,
  scrubFileInPlace,
  scrubText,
  scrubValue,
  type CredentialFileSnapshot,
  type SecretValue,
} from './secret-scrub.js';
import { attachStreamErrorHandlers } from './stream-utils.js';
import { buildWorkerEnv } from './env-policy.js';
import { createClone, getClonePathForRun, removeClone, sweepOrphanClones, checkMaskPathsNotSymlinks } from './clone.js';
import { isRunActive } from './dispatch-background.js';
import { probeWikiSource } from './wiki-source.js';
import {
  runStageScript,
  classifyStage,
  buildLandScript,
  parseLandOutput,
  buildQuarantineScript,
  checkWriteScope,
  frozenGitArgs,
  DELIVERY_SCAN_CAP_BYTES,
  DELIVERY_STEP_TIMEOUT_SECONDS,
  describeExecStepFailure,
  type DeliveryOutcome,
} from './delivery.js';
import { writeResponseDoc, buildProvenanceWriteBack, normalizeRawTokenCounts, type WorkerUsageDetail, type ProviderCostCoverage, type ResponseOutcome } from './capture.js';
import { commitArtifacts, hostPathRoots, redactHostPaths } from './commit-artifacts.js';
import { stageReviewEvidence, validateDelivery, type HostValidationSummary } from './host-validation.js';
import { runPreflight, gateGitVersion } from './preflight.js';
import { getRunDir, isRunId } from './paths.js';
import { writeJsonAtomic } from './run-state.js';
import { getHostConfigPath, loadHostConfig } from './host-config.js';
import { loadProfilesConfig, loadBackendsTable, loadLimitsConfig, DEFAULT_WORKER_TIMEOUT_SECONDS, type BackendFamily, type EffortMapping } from './repo-config.js';
import {
  resolveCredentials,
  checkCredentialPolicy,
  type CredentialResolution,
  type LoginFileRule,
} from './credentials.js';
import {
  buildForwarderEnv,
  buildTunnelScripts,
  parseDeniedDestinations,
  TUNNEL_RELAY_PORT,
  TUNNEL_SOCKET_NAME,
  TUNNEL_FORWARDER_SCRIPT_NAME,
  TUNNEL_RELAY_SCRIPT_NAME,
  type ParsedDeniedDestinations,
  type TunnelConfig,
} from './tunnel.js';
import { probeBwrap, APPARMOR_REMEDIATION_TEXT, MISSING_BWRAP_TEXT } from './tier.js';
import { extractRecoveryBlock, type RecoveryBlockEvidence } from './recovery-block.js';
import { startLoginKeeper, writeLoginCopyAtomic, type LoginFileStat, type LoginKeeperFile } from './login-keeper.js';

/** Re-exported for existing external imports (mountability.ts owns the definition, WK-0201 fix-up F2). */
export { isMountableRoot };

/**
 * Claude vendor domain set (DEC-0011 ruling 2, WK-0104). Seed from Anthropic's
 * published network-config. Telemetry excluded — CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
 * is set in the worker env instead.
 */
const CLAUDE_VENDOR_HOSTS: readonly string[] = [
  'api.anthropic.com',
  'auth.anthropic.com',
  'console.anthropic.com',
  'claude.ai',
];

/**
 * Codex vendor domain set (DEC-0011 ruling 2, WK-0104). Covers both API-key
 * backend (api.openai.com) and ChatGPT-seat backend (chatgpt.com,
 * ab.chatgpt.com). Evidence-gated: refine from the forwarder's denied-destination
 * log on real runs. Deliberately excludes `auth.openai.com`, the renewal
 * host: a jailed codex worker must never renew, because a renewal spends
 * the host's single-use refresh token and the jail's copy of the login
 * cannot carry the new one back out.
 */
const CODEX_VENDOR_HOSTS: readonly string[] = [
  'api.openai.com',
  'chatgpt.com',
  'ab.chatgpt.com',
];

/**
 * Family -> login-file rule, for the families whose host login file carries
 * a checkable end time (claude, codex). Pi has no login file and so no
 * entry. The one place pipeline.ts picks a family's `LoginFileRule`
 * (credentials.ts) for both the jail copy (step 12b) and the renew step the
 * login keeper runs while the run is live (step 13/14, login-keeper.ts). No
 * run is ever refused for a login's end (operator ruling) -- there is no
 * launch-time check here.
 */
const LOGIN_RULE_BY_FAMILY: Partial<Record<BackendFamily, LoginFileRule>> = {
  claude: CLAUDE_LOGIN_RULE,
  codex: CODEX_LOGIN_RULE,
};

/** Which of the three steps resolved the effective worker watchdog bound. */
type TimeoutLimitSource = 'handoff' | 'repo_default' | 'built_in';

/** The source phrase a watchdog kill message names, keyed by `TimeoutLimitSource`. */
const TIMEOUT_LIMIT_SOURCE_PHRASE: Record<TimeoutLimitSource, string> = {
  handoff: 'handoff worker_timeout_seconds',
  repo_default: 'limits.json default_worker_timeout_seconds',
  built_in: 'built-in default',
};

/**
 * Group-teardown grace period for the worker's kill timer —
 * spawn-isolated.ts's `SpawnIsolatedOpts.groupTeardown.killGraceMs`: how long
 * each of the SIGTERM and SIGKILL phases waits for a real `exit` before
 * escalating/giving up.
 */
const WORKER_KILL_GRACE_MS = 5_000;

/**
 * Bounded wait for the host-side tunnel forwarder to exit after being
 * killed (WK-0266 ruling 3/Resolutions row 17) — `forwarderChild.kill()`
 * alone does not wait, so a SIGTERM flush (tunnel.ts's own handler, which
 * writes a record for every still-open response before exiting) can land
 * AFTER the pipeline has already read `provider-usage.jsonl`, silently
 * undercounting `n`. 5s is generous for a synchronous
 * `fs.appendFileSync`-only flush of whatever responses are still open.
 */
export const FORWARDER_EXIT_TIMEOUT_MS = 5_000;

/**
 * Bound on a cancel's own salvage attempt (the before/running/salvaging
 * cleanup branches below), on top of `CANCEL_CLEANUP_TIMEOUT_MS`
 * (dispatch-controller-entry.ts). Derived from `DELIVERY_STEP_TIMEOUT_SECONDS`
 * (900s): the worker teardown (two `WORKER_KILL_GRACE_MS` waits, 10s), two
 * delivery steps at the limit (the stage step, then the land script or the
 * quarantine diff — `runStageScript` folds the staged-tree scan into the
 * stage step's own limit, never a separate wait), and the same 50s margin as
 * today for `removeClone`: 1,860s.
 */
export const SALVAGE_BUDGET_MS = 2 * WORKER_KILL_GRACE_MS + 2 * DELIVERY_STEP_TIMEOUT_SECONDS * 1000 + 50_000;

/**
 * WK-0125/DEC-0037: kb-owned location of the `kb-dispatch-recovery.v1` JSON
 * Schema (DEC-0009 carve-out — kb authors this format, so this is a
 * repo-root-relative lookup, not an external-shape assumption). Mirrors
 * createHandoff's own `KB_ROOT` resolution (that file lives at the same
 * `packages/dispatch-core/src/` depth, so the same three-levels-up walk
 * lands on the kb repo root whether running from `src/` or the compiled
 * `dist/`). Deliberately always the RUNNING kb checkout's own contract/ dir
 * — never `opts.dir` (the mother/consumer repo being dispatched into) — the
 * same "kb runs from its own checkout" convention this repo's CLAUDE.md
 * states for every kb invocation.
 */
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const KB_ROOT = resolve(THIS_DIR, '..', '..', '..');
const RECOVERY_SCHEMA_PATH = join(KB_ROOT, 'contract', 'kb-dispatch-recovery.v1.schema.json');
/** In-jail materialization path for the injected schema (bwrapInjectedFiles — mirrors the claude settings.json convention at step 10 below). */
const RECOVERY_SCHEMA_JAIL_PATH = '/tmp/kb-dispatch-recovery.v1.schema.json';

export interface DispatchOpts {
  /** Absolute path to the mother repo */
  dir: string;
  /** Relative path to the HO file from repo root */
  handoff: string;
  /** Model alias from the registry (e.g. 'deepseek', 'qwen3:8b') */
  model: string;
  /** Backend name from the registry (e.g. 'openrouter', 'ollama'). Required at S3. */
  backend: string;
  /** Effort/reasoning level. Refused with EFFORT_UNSUPPORTED when the model cannot carry it. */
  effort?: string;
  /** Pre-minted run id (background controller injects this; standalone callers omit). */
  runId?: string;
  /** Run preflight before dispatch? (default: true) */
  preflight?: boolean;
  /** Verbose output */
  verbose?: boolean;
  /**
   * Register a `CancelHandle` with the caller (dispatch-controller-entry.ts's
   * SIGTERM handler). Called once, right after the tunnel forwarder is
   * spawned (step 12f); `main()` is its only caller.
   */
  registerCancelCleanup?: (handle: CancelHandle) => void;
  /**
   * Called once, right after the effective worker watchdog bound resolves
   * (before model resolution), with that bound in seconds. dispatch-
   * controller-entry.ts's `main()` uses it to record `worker_limit_seconds` on
   * `state.json`, so `wait-for-run`'s watcher can derive its own timeout from
   * the run's actual limit instead of a fixed constant.
   */
  onWorkerLimitResolved?: (seconds: number) => void;
}

export interface DispatchResult2 {
  runId: string;
  handoffId: string;
  model: string;
  delivery: DeliveryOutcome;
  responsePath: string;
  runDir: string;
  /** The run's outcome, as the response doc records it (`capture.ts`'s `deriveVerdict`) — the one outcome every surface (state.json, the CLI line, the artifact commit subject) reports. */
  outcome: ResponseOutcome;
  /** The reason code the response doc's `outcome` carries, when there is one (absent for a plain `delivered`). */
  reason?: string;
  /**
   * Extracted + validated `kb-dispatch-recovery.v1` evidence (D1 ruling 1;
   * mid_project_review_rulings.md) from the worker/reviewer/redteam/
   * researcher's terminal fenced output block. Always populated (a
   * missing/malformed block still yields an evidence envelope with
   * `valid: false` and diagnostics — extraction never throws). V4 note 3
   * role asymmetry: for `implement` this is diagnostic evidence only and
   * never changes the run's verdict; for `code_review`/`redteam` an
   * invalid/absent block falls back to prose delivery in capture.ts's
   * `deriveVerdict` (DEC-0037); for `research` the block is likewise
   * optional structured metadata (WK-0145/WK-0146) and never consulted by
   * `deriveVerdict`.
   */
  recoveryEvidence?: RecoveryBlockEvidence;
  /** Host validation of an implement delivery (absent for every other mode and outcome); `not_run` carries the cause. */
  hostValidation?: HostValidationSummary;
  /**
   * The salvage attempted when the delivery outcome is `conflict` — a
   * conflict's own commit never reaches `dispatch/<handoff id>`, so
   * the clone's tree is salvaged the same way a watchdog kill does. Set only
   * on that outcome; `kept_clone` is set only when `status` is `failed`.
   */
  salvage?: { status: SalvageStatus; branch: string | null; kept_clone?: string };
}

/** Single-quote a value for safe embedding in generated bash (mirrors delivery.ts's private helper). */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function logVerbose(verbose: boolean | undefined, message: string): void {
  if (verbose) process.stderr.write(`[dispatch] ${message}\n`);
}

/**
 * Write a refusal's quarantine diff: exactly one extra exec running a
 * tree-to-tree `git diff --no-renames BASE_SHA TREE` (never a worktree read),
 * capped at `MAX_BUFFER_BYTES` by `execBash` (an over-cap diff therefore
 * surfaces as a failed exec). Any failure fails the run `DELIVERY_FAILED`
 * and names no content.
 */
async function writeQuarantineDiff(opts: {
  runDir: string;
  clonePath: string;
  baseSha: string;
  attrSha: string;
  tree: string;
  secretValues: ReadonlyArray<SecretValue>;
}): Promise<DispatchResult<string>> {
  const quarantinePath = join(opts.runDir, 'quarantine.diff');
  const script = buildQuarantineScript({
    clonePath: opts.clonePath,
    baseSha: opts.baseSha,
    attrSha: opts.attrSha,
    tree: opts.tree,
  });
  const limitMs = DELIVERY_STEP_TIMEOUT_SECONDS * 1000;
  const exec = await execBash({ scriptContent: script.scriptContent, timeoutMs: limitMs });
  if (!exec.ok) return fail('DELIVERY_FAILED', 'Failed to run the quarantine diff script.');
  if (exec.data.exitCode !== 0) {
    return fail('DELIVERY_FAILED', describeExecStepFailure('Quarantine diff', limitMs, exec.data));
  }
  if (Buffer.byteLength(exec.data.stdout, 'utf8') > MAX_BUFFER_BYTES) {
    return fail('DELIVERY_FAILED', 'Quarantine diff exceeded the maximum size.');
  }
  try {
    await writeFile(quarantinePath, scrubText(exec.data.stdout, opts.secretValues), 'utf8');
  } catch (err) {
    return fail('CAPTURE_FAILED', `Failed to write quarantine diff: ${quarantinePath}`, err);
  }
  return ok(quarantinePath);
}

/**
 * The six outcomes a watchdog-kill salvage attempt (`salvageClone` below) can
 * report — merged into a kill's `fail()` detail as `salvage_status`, and
 * named in the kill message's trailing salvage sentence. A
 * salvage branch is evidence and recovery material: it never merges
 * (merge-delivery.ts step 1; admission.ts's `base_ref` gate refuses anything
 * outside `dispatch/`).
 */
export type SalvageStatus = 'saved' | 'no_delta' | 'refused_out_of_scope' | 'secret_in_diff' | 'skipped_advisory' | 'failed';

interface SalvageResult {
  status: SalvageStatus;
  /** Set only when `status` is `saved`. */
  branch: string | null;
  /** Set only when `status` is `failed`. */
  cause?: string;
}

/**
 * The cancel/settle lifecycle phase `runDispatchCore` tracks for its own
 * worker: `before` the spawn call runs, `running` once it has started,
 * `done` once it has returned without a watchdog timeout, and `salvaging`
 * when it returned with a watchdog timeout (or the kill helper below is
 * about to attempt a salvage) and a stop must not start a second one.
 */
export type CancelPhase = 'before' | 'running' | 'done' | 'salvaging';

/** Set only when a salvage was attempted. */
export interface CancelCleanupReport {
  salvage_status?: SalvageStatus;
  salvage_branch?: string | null;
  /** Set only when a salvage attempted on this path failed — names the clone `removeClone` was never called on. */
  kept_clone?: string;
  /** Set only on a `teardownExhausted` end (no `salvageClone` call at all — the worker's exit was never confirmed). */
  worker_exit_confirmed?: false;
}

export interface CancelHandle {
  /** Synchronous and idempotent; returns the phase captured by the first call. */
  latch(): CancelPhase;
  /** Idempotent: every call returns the same promise. */
  cleanup(): Promise<CancelCleanupReport>;
}

/**
 * Stage the clone's uncommitted working tree through the same stage ->
 * check -> land protocol delivery.ts's implement branch uses, and land it on
 * `salvage/<handoffId>/<runId>` instead of `dispatch/<handoffId>` — never a
 * branch anything merges. Called only from the watchdog kill helper below,
 * before the clone is torn down: the worker cannot commit (`.git` is
 * read-only in the jail), so this is the only way a killed run's unfinished
 * work survives past clone removal. The gate is all-or-nothing, like
 * delivery: a gitlink, an out-of-scope path, or a granted credential value
 * anywhere in the diff means no branch — the quarantine diff in the run dir
 * (scrubbed) still holds the changes. Never throws.
 */
async function salvageClone(opts: {
  dir: string;
  clonePath: string;
  baseSha: string;
  attrSha: string;
  writeScope: string[];
  skeletonPaths: string[];
  secretValues: ReadonlyArray<SecretValue>;
  runDir: string;
  handoffId: string;
  runId: string;
  mode: string;
}): Promise<SalvageResult> {
  const failed = (cause: string): SalvageResult => {
    process.stderr.write(`[salvage] ${opts.handoffId} ${opts.runId}: failed: ${cause}\n`);
    return { status: 'failed', branch: null, cause };
  };

  // code_review/redteam/research grant no write authority at all (delivery.ts's
  // advisory branch, step 16 above) — there is never anything of this worker's
  // own to salvage beyond what admission already refused it the ability to write.
  if (opts.mode !== 'implement') {
    return { status: 'skipped_advisory', branch: null };
  }

  const stageRun = await runStageScript({
    clonePath: opts.clonePath,
    baseSha: opts.baseSha,
    attrSha: opts.attrSha,
    writeScope: opts.writeScope,
    skeletonPaths: opts.skeletonPaths,
    secretValues: opts.secretValues,
  });
  if (!stageRun.ok) return failed(stageRun.message);
  const { stage } = stageRun;

  const verdict = classifyStage(stage, opts.writeScope);
  if (verdict.kind === 'no_delta') {
    return { status: 'no_delta', branch: null };
  }
  if (verdict.kind === 'gitlink' || verdict.kind === 'out_of_scope') {
    const quarantine = await writeQuarantineDiff({
      secretValues: opts.secretValues,
      runDir: opts.runDir,
      clonePath: opts.clonePath,
      baseSha: opts.baseSha,
      attrSha: opts.attrSha,
      tree: stage.tree,
    });
    if (!quarantine.ok) return failed(quarantine.message);
    return { status: 'refused_out_of_scope', branch: null };
  }
  if (verdict.kind === 'secret_in_diff') {
    const quarantine = await writeQuarantineDiff({
      secretValues: opts.secretValues,
      runDir: opts.runDir,
      clonePath: opts.clonePath,
      baseSha: opts.baseSha,
      attrSha: opts.attrSha,
      tree: stage.tree,
    });
    if (!quarantine.ok) return failed(quarantine.message);
    return { status: 'secret_in_diff', branch: null };
  }

  // clean: land on the salvage branch, never dispatch/<handoffId>.
  const branch = `salvage/${opts.handoffId}/${opts.runId}`;
  const landScript = buildLandScript({
    clonePath: opts.clonePath,
    motherRepoWsl: opts.dir,
    handoffId: opts.handoffId,
    baseSha: opts.baseSha,
    attrSha: opts.attrSha,
    tree: stage.tree,
    branch,
    message: `salvage: ${opts.handoffId} ${opts.runId}`,
  });
  const salvageLimitMs = DELIVERY_STEP_TIMEOUT_SECONDS * 1000;
  const landExec = await execBash({ scriptContent: landScript.scriptContent, timeoutMs: salvageLimitMs });
  if (!landExec.ok) return failed('salvage land script failed to run');
  if (landExec.data.exitCode !== 0) {
    return failed(describeExecStepFailure('salvage land', salvageLimitMs, landExec.data, { period: false }));
  }
  const land = parseLandOutput(landExec.data.stdout);
  if (!land.ok) return failed(land.message);
  if (land.outcome.status === 'delivered') return { status: 'saved', branch };
  if (land.outcome.status === 'idempotent') return failed('salvage land script reported IDEMPOTENT for a fresh salvage branch');
  return failed(`salvage land script reported CONFLICT (existing tree ${land.outcome.existingTree})`);
}

/**
 * The trailing sentence a salvage outcome adds to a kill/failure message —
 * the one place the mapping from `SalvageResult` to English lives, shared by
 * `handleWatchdogKill` and every new run-end salvage below. `failed` names
 * where the clone was kept, since a failed salvage always keeps it —
 * `clonePath` is threaded through for exactly that case.
 */
function salvageSentence(salvage: SalvageResult, mode: string, clonePath: string): string {
  switch (salvage.status) {
    case 'saved':
      return ` Work so far is saved on branch ${salvage.branch}; it never merges.`;
    case 'no_delta':
      return ' Nothing to save: the clone had no changes.';
    case 'refused_out_of_scope':
    case 'secret_in_diff':
      return ` Work not saved (${salvage.status}); see quarantine.diff in the run dir.`;
    case 'skipped_advisory':
      return ` Nothing to save for a ${mode} handoff.`;
    case 'failed':
      return ` Work not saved: ${salvage.cause}; the clone is kept at ${clonePath}.`;
  }
}

/**
 * The sentence for the `teardownExhausted` case (no `salvageClone` call at
 * all — the worker's own exit was never confirmed, only bwrap's, so staging
 * a clone a process may still be writing to is exactly what this stops).
 * Shared by the three paths that can hit it: `handleWatchdogKill`, the
 * cancel cleanup's own `teardownExhausted` check, and the new run-end
 * salvage below.
 */
function teardownExhaustedSentence(clonePath: string): string {
  return ` Work not saved: worker exit not confirmed; the clone is kept at ${clonePath}.`;
}

/**
 * One run-end salvage attempt's outcome: the trailing
 * sentence, and — unless a cancel latched `done` skipped the attempt
 * entirely (`status` then stays `undefined`) — the salvage status/branch and,
 * for a `failed` or `teardownExhausted` outcome, the clone path kept.
 */
interface SalvageEndResult {
  sentence: string;
  status?: SalvageStatus;
  branch?: string | null;
  keptClone?: string;
  workerExitConfirmedFalse?: boolean;
}

/** The bag every new run-end salvage call needs — the `salvageClone` args plus the cancel/keep-clone plumbing `handleWatchdogKill` already threads through `opts`. */
interface SalvageEndCtx {
  dir: string;
  clonePath: string;
  baseSha: string;
  attrSha: string;
  handoff: Handoff;
  createdSkeletonPaths: string[];
  secretValues: ReadonlyArray<SecretValue>;
  runDir: string;
  runId: string;
  spawnData: SpawnResult;
  /** `capturedCancelPhase === 'done'` — see the call site's own doc for why this must be a closure, not a direct comparison. */
  isLatchedDone: () => boolean;
  markKeepClone: () => void;
  setPhase: (phase: CancelPhase) => void;
  recordSalvageOutcome: (report: CancelCleanupReport) => void;
}

/**
 * Salvage attempt for one of the new (non-watchdog) run ends — mirrors
 * `handleWatchdogKill`'s own salvage/keep-clone contract. Checks the two
 * exclusions first: `spawnData.teardownExhausted` (the worker's exit was
 * never confirmed — never calls `salvageClone` at all) and a cancel already
 * latched `done` (the controller's 15s cleanup bound would cut off a fresh
 * salvage, so the clone is kept for the next dispatch to recover instead).
 * Otherwise runs the same
 * stage -> check -> land protocol `salvageClone` always has, after
 * synchronously flipping the cancel phase to `salvaging` (no `await` between
 * the `isLatchedDone` check and this flip — a stop landing in the gap must
 * see one or the other, never neither). Never throws.
 */
async function salvageAtRunEnd(ctx: SalvageEndCtx): Promise<SalvageEndResult> {
  if (ctx.spawnData.teardownExhausted) {
    ctx.markKeepClone();
    ctx.recordSalvageOutcome({
      salvage_status: 'failed',
      salvage_branch: null,
      kept_clone: ctx.clonePath,
      worker_exit_confirmed: false,
    });
    return {
      sentence: teardownExhaustedSentence(ctx.clonePath),
      status: 'failed',
      branch: null,
      keptClone: ctx.clonePath,
      workerExitConfirmedFalse: true,
    };
  }
  if (ctx.isLatchedDone()) {
    ctx.markKeepClone();
    return { sentence: '', keptClone: ctx.clonePath };
  }
  ctx.setPhase('salvaging');
  const salvage = await salvageClone({
    dir: ctx.dir,
    clonePath: ctx.clonePath,
    baseSha: ctx.baseSha,
    attrSha: ctx.attrSha,
    writeScope: ctx.handoff.write_scope,
    skeletonPaths: ctx.createdSkeletonPaths,
    secretValues: ctx.secretValues,
    runDir: ctx.runDir,
    handoffId: ctx.handoff.id,
    runId: ctx.runId,
    mode: ctx.handoff.mode,
  });
  const keptClone = salvage.status === 'failed' ? ctx.clonePath : undefined;
  if (keptClone !== undefined) ctx.markKeepClone();
  ctx.recordSalvageOutcome({
    salvage_status: salvage.status,
    salvage_branch: salvage.branch,
    ...(keptClone !== undefined ? { kept_clone: keptClone } : {}),
  });
  return {
    sentence: salvageSentence(salvage, ctx.handoff.mode, ctx.clonePath),
    status: salvage.status,
    branch: salvage.branch,
    ...(keptClone !== undefined ? { keptClone } : {}),
  };
}

/**
 * Merge a `salvageAtRunEnd` outcome into a `fail()` result: the code is
 * kept, the sentence is appended to the message,
 * and the detail either gains the salvage fields (a plain-object detail) or
 * is wrapped as `{ cause: <original>, ... }` (anything else — an `Error`, an
 * array, `undefined`). `result` is always the `ok: false` branch in
 * practice — every caller either already narrowed it (`!x.ok`) or built it
 * with `fail()` — but `fail()`'s own return type is the full `DispatchResult`
 * union, so the `result.ok` check below is for the type checker, not a real
 * runtime branch.
 */
function mergeSalvageIntoFail<T>(result: DispatchResult<T>, salvage: SalvageEndResult): DispatchResult<T> {
  if (result.ok) return result;
  const extra: Record<string, unknown> = {};
  if (salvage.status !== undefined) {
    extra.salvage_status = salvage.status;
    extra.salvage_branch = salvage.branch ?? null;
  }
  if (salvage.keptClone !== undefined) extra.kept_clone = salvage.keptClone;
  if (salvage.workerExitConfirmedFalse) extra.worker_exit_confirmed = false;
  const original: unknown = result.detail;
  const isPlainObject = typeof original === 'object' && original !== null && !Array.isArray(original) && !(original instanceof Error);
  const mergedDetail = isPlainObject ? { ...(original as Record<string, unknown>), ...extra } : { cause: original, ...extra };
  return fail(result.error, `${result.message}${salvage.sentence}`, mergedDetail);
}

/** Salvage, then merge: every `fail()` end after the worker ran and before a delivery outcome was computed runs through this one call. */
async function salvageFailedRunEnd<T>(result: DispatchResult<T>, ctx: SalvageEndCtx): Promise<DispatchResult<T>> {
  const salvage = await salvageAtRunEnd(ctx);
  return mergeSalvageIntoFail(result, salvage);
}

/**
 * The one place a watchdog kill becomes a `fail()` result: every
 * watchdog-timeout call site in pipeline.ts funnels through here, so
 * the message text, the salvage attempt, and the detail merge can never
 * drift between the four sites (plus the pi agent_end/teardownExhausted
 * site). `noParseableOutput` is set only by the one pi site whose text reads
 * "no parseable output"; the other sites omit it. `markKeepClone` is the
 * caller's `() => { keepClone = true; }` closure (`runDispatchCore`'s own
 * `let`), set when `removeClone` must not run on this clone yet.
 *
 * `spawnData.teardownExhausted` (spawn-isolated.ts) means the group-teardown
 * fallback fired with no `exit` event ever observed — bwrap itself may be
 * gone, but the worker's own exit was never confirmed, so staging a clone a
 * process might still be writing to is exactly the case `teardownExhausted`
 * exists to stop: `salvageClone` is not called at all, the clone is kept
 * (the caller never calls `removeClone` on it — the 24h orphan sweep removes
 * it later), and the kill message's salvage sentence is the fixed text below
 * rather than anything `salvageClone` could have reported.
 */
async function handleWatchdogKill(opts: {
  siteDetail: Record<string, unknown>;
  noParseableOutput?: boolean;
  spawnData: SpawnResult;
  dir: string;
  clonePath: string;
  baseSha: string;
  attrSha: string;
  handoff: Handoff;
  createdSkeletonPaths: string[];
  secretValues: ReadonlyArray<SecretValue>;
  runDir: string;
  runId: string;
  effectiveTimeoutSeconds: number;
  timeoutLimitSource: TimeoutLimitSource;
  markKeepClone: () => void;
  /** Called with `'salvaging'` right before this helper calls `salvageClone`. */
  setPhase: (phase: CancelPhase) => void;
  /** Called with this helper's own salvage outcome before it returns — a cancel landing while this helper is in flight reads it back out through its `CancelHandle`'s `cleanup()` instead of starting a second salvage. Called in the `teardownExhausted` branch too (no `salvageClone` call there, but the outcome is still `failed`). */
  recordSalvageOutcome: (report: CancelCleanupReport) => void;
}): Promise<DispatchResult<never>> {
  const limitPhrase = TIMEOUT_LIMIT_SOURCE_PHRASE[opts.timeoutLimitSource];
  const watchdogClause = opts.noParseableOutput
    ? `watchdog fired; no parseable output; limit from ${limitPhrase}`
    : `watchdog fired; limit from ${limitPhrase}`;
  const baseMessage =
    `Worker timed out after ${opts.effectiveTimeoutSeconds}s (${watchdogClause}). ` +
    `Raise it with worker_timeout_seconds on the handoff; the operator cap is max_worker_timeout_seconds in wiki/.dispatch/limits.json.`;

  let salvageSentenceText: string;
  let extraDetail: Record<string, unknown>;
  if (opts.spawnData.teardownExhausted) {
    opts.markKeepClone();
    extraDetail = {
      salvage_status: 'failed',
      salvage_branch: null,
      kept_clone: opts.clonePath,
      worker_exit_confirmed: false,
    };
    opts.recordSalvageOutcome(extraDetail as CancelCleanupReport);
    salvageSentenceText = teardownExhaustedSentence(opts.clonePath);
  } else {
    opts.setPhase('salvaging');
    const salvage = await salvageClone({
      dir: opts.dir,
      clonePath: opts.clonePath,
      baseSha: opts.baseSha,
      attrSha: opts.attrSha,
      writeScope: opts.handoff.write_scope,
      skeletonPaths: opts.createdSkeletonPaths,
      secretValues: opts.secretValues,
      runDir: opts.runDir,
      handoffId: opts.handoff.id,
      runId: opts.runId,
      mode: opts.handoff.mode,
    });
    extraDetail = { salvage_status: salvage.status, salvage_branch: salvage.branch };
    if (salvage.status === 'failed') {
      opts.markKeepClone();
      extraDetail.kept_clone = opts.clonePath;
    }
    opts.recordSalvageOutcome(extraDetail as CancelCleanupReport);
    salvageSentenceText = salvageSentence(salvage, opts.handoff.mode, opts.clonePath);
  }

  return fail('PIPELINE_FAILED', `${baseMessage}${salvageSentenceText}`, {
    ...opts.siteDetail,
    configured_limit_seconds: opts.effectiveTimeoutSeconds,
    limit_source: opts.timeoutLimitSource,
    ...extraDetail,
  });
}

/**
 * Waits for `child` to exit, bounded by `timeoutMs` (WK-0266 ruling 3 /
 * Resolutions row 17 — `FORWARDER_EXIT_TIMEOUT_MS` above). Resolves `true`
 * once the process has actually exited (including "already exited before
 * this call"), `false` if the timeout elapsed first — the caller treats a
 * `false` as "the forwarder's SIGTERM flush may not have landed yet" and
 * degrades coverage accordingly rather than trusting the file as complete.
 */
export function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise(true);
      return;
    }
    const timer = setTimeout(() => resolvePromise(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise(true);
    });
  });
}

/**
 * One line of `<runDir>/provider-usage.jsonl` (WK-0266 ruling 1) — the
 * forwarder tap's own record shape (tunnel.ts's `newUsageRecord`/
 * `writeUsageRecord`). Kept here, not in tunnel.ts, because tunnel.ts only
 * emits STRINGS (it generates script text, never runs anything itself —
 * module doc at the top of that file); this is the shape the generated
 * script's own JSON.stringify call produces, read back by the pipeline.
 */
export interface ProviderUsageRecord {
  status: number;
  content_type: string;
  generation_id: string | null;
  providers: string[];
  header_provider: string | null;
  cost: number | null;
  cost_details: unknown;
  ended: boolean;
  dropped_lines: number;
  parse_errors: number;
}

/** One synthetic "uncovered" 2xx record — used both for a line that failed to parse (resolution 16: a SIGKILL-cut final write) and for a forwarder-exit timeout (resolution 17) — never silently treated as a full-coverage response (rule 24). */
function uncoveredRecord(): ProviderUsageRecord {
  return {
    status: 200,
    content_type: '',
    generation_id: null,
    providers: [],
    header_provider: null,
    cost: null,
    cost_details: null,
    ended: false,
    dropped_lines: 0,
    parse_errors: 0,
  };
}

/**
 * Reads and parses `<runDir>/provider-usage.jsonl` (WK-0266 ruling 8: the
 * sole source for cost/provider facts now that the older per-run
 * provenance file is retired). Never throws: a missing file (no request
 * was ever relayed, or the run crashed before any) degrades to zero
 * records; a line that fails
 * to parse (resolution 16 — a write cut mid-line by SIGKILL) is logged with
 * its 1-based line number and counted as one uncovered 2xx record rather
 * than dropped. `forwarderTimedOut` (resolution 17) appends one further
 * uncovered 2xx record when the forwarder did not exit within
 * `FORWARDER_EXIT_TIMEOUT_MS` — its SIGTERM flush may not have reached the
 * file yet, so coverage must not read as complete.
 */
export async function readProviderUsageFile(
  path: string,
  forwarderTimedOut: boolean,
  verbose: boolean | undefined,
): Promise<ProviderUsageRecord[]> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch {
    content = '';
  }
  const lines = content.split('\n').filter((line) => line.trim().length > 0);
  const records: ProviderUsageRecord[] = [];
  lines.forEach((line, index) => {
    try {
      records.push(JSON.parse(line) as ProviderUsageRecord);
    } catch (err) {
      logVerbose(
        verbose,
        `warning: provider-usage.jsonl line ${index + 1} failed to parse (counted as one uncovered 2xx record): ${(err as Error).message}`,
      );
      records.push(uncoveredRecord());
    }
  });
  if (forwarderTimedOut) {
    logVerbose(
      verbose,
      `warning: tunnel forwarder did not exit within ${FORWARDER_EXIT_TIMEOUT_MS}ms; its SIGTERM flush may be missing from provider-usage.jsonl (counted as one uncovered 2xx record)`,
    );
    records.push(uncoveredRecord());
  }
  return records;
}

/**
 * Summary of a run's provider-usage records (WK-0266 rulings 3 and 6):
 * `coverage` feeds `capture.ts`'s `provider_cost_coverage` row and the
 * `cost_usd` override below; `inferenceProvider` is the distinct providers
 * across all 2xx records, in first-seen order, header-fallback per record,
 * `unknown` when neither a body nor a header provider ever appeared.
 */
export interface ProviderUsageSummary {
  inferenceProvider: string;
  coverage: ProviderCostCoverage;
}

export function summarizeProviderUsage(records: ProviderUsageRecord[]): ProviderUsageSummary {
  const twoxx = records.filter((r) => r.status >= 200 && r.status < 300);
  const n = twoxx.length;
  const numericCostRecords = twoxx.filter((r) => typeof r.cost === 'number');
  const k = numericCostRecords.length;
  const billedPartialSum = numericCostRecords.reduce((sum, r) => sum + (r.cost as number), 0);
  // Ruling 3: all-or-nothing — a partial sum is never written as cost_usd,
  // only shown separately (billedPartialSum) in the coverage row. Anything
  // short of full coverage is an unknown bill, never an evidenced 0.
  const costUsd = n > 0 && k === n ? billedPartialSum : null;

  const seenProviders: string[] = [];
  for (const record of twoxx) {
    const perRecordProviders = record.providers.length > 0 ? record.providers : (record.header_provider ? [record.header_provider] : []);
    for (const provider of perRecordProviders) {
      if (!seenProviders.includes(provider)) seenProviders.push(provider);
    }
  }
  const inferenceProvider = seenProviders.length > 0 ? seenProviders.join(', ') : 'unknown';

  return { inferenceProvider, coverage: { n, k, costUsd, billedPartialSum } };
}

/**
 * Read each granted credential's value directly from its named file (D6
 * component 1). The orchestrator now runs on the same Linux host as the
 * credential files, so no shell `grep`/`cut` indirection is needed the way
 * credentials.ts's `buildInjectionScript`'s bash fragments provided it —
 * that function stays defined and independently unit-tested; this is a
 * parallel, simpler path for this one call site. Fails closed with
 * CREDENTIAL_NOT_CONFIGURED on the first named var missing from its file (or
 * the file itself being unreadable) — the same contract
 * `buildInjectionScript`'s `existenceCheckLines` enforced script-side (S3
 * ruling 3), just enforced here in JS, pre-spawn, instead of shell,
 * pre-worker.
 */
async function resolveCredentialEnv(resolution: CredentialResolution): Promise<DispatchResult<Record<string, string>>> {
  const env: Record<string, string> = {};
  const entries: Array<{ varName: string; filePath: string }> = [
    ...resolution.injections.map((i) => ({ varName: i.varName, filePath: i.filePath })),
    ...(resolution.backendApiKeyEnv && resolution.backendSecretsFile
      ? [{ varName: resolution.backendApiKeyEnv, filePath: resolution.backendSecretsFile }]
      : []),
  ];

  for (const { varName, filePath } of entries) {
    const line = await readCredentialLine(varName, filePath);
    if (!line.ok) return line;
    env[varName] = line.data;
  }

  return ok(env);
}

/**
 * Parse "KEY=value" HO `vars` entries into an env object (mirrors
 * credentials.ts's private `parseVarEntry` — kept local rather than exported
 * across the module boundary for this one small parse). Malformed entries
 * (no `=`, leading `=`) are dropped, matching credentials.ts's own tolerance;
 * the vars-vs-credential-var collision policy is already enforced upstream
 * by `checkCredentialPolicy` before this is ever called.
 */
function parseHandoffVarsEnv(vars: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of vars) {
    const idx = entry.indexOf('=');
    if (idx <= 0) continue;
    env[entry.substring(0, idx)] = entry.substring(idx + 1);
  }
  return env;
}

/**
 * Run a child process to completion and collect its output (never throws —
 * a spawn-level error resolves with `code: null`). Used for the pre-jail,
 * non-worker deps-provisioning leg (`npm ci`) — a direct spawn, never
 * bwrap-jailed (D6 component 17).
 */
function spawnAndWait(
  command: string,
  args: string[],
  opts: { cwd?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    attachStreamErrorHandlers(child.stdout, child.stderr);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.once('error', () => resolvePromise({ code: null, stdout, stderr }));
  });
}

/**
 * Per-family write_scope override for the bwrap plan's mount list (D2 ruling
 * 2; Claude edits through Bash with its native write tools denied, so it no
 * longer needs atomic-rename's write+exec on a containing directory). Pi's
 * current sparse-bind recipe is unchanged (identity — every
 * entry binds exactly as written); Claude and Codex both classify exact
 * files vs directories via `deriveExactFileMounts` — only the declared
 * file/dir is writable, never a widened parent. Returns clone-RELATIVE
 * paths: `buildBwrapPlan`'s own `joinUnderClone` re-resolves relative
 * entries onto `clonePath`, the same contract `handoff.write_scope` itself
 * already satisfies, so this is a drop-in override either way. This output
 * is only ever BOUND (`buildJailPlanSteps`'s write_scope loop, jail.ts) —
 * never re-classified: `deriveExactFileMounts` already read each entry's own
 * trailing slash once, here, and a mount path (slash stripped for claude/
 * codex by `relative()` below) must never be run back through
 * `classifyEntry` as if it were a fresh entry.
 */
export function familyWriteScope(family: BackendFamily, writeScope: string[], clonePath: string): string[] {
  if (family === 'claude' || family === 'codex') {
    const { writableDirs, writableFiles } = deriveExactFileMounts(writeScope, clonePath);
    return [...writableDirs, ...writableFiles].map((p) => relative(clonePath, p));
  }
  return writeScope;
}

/** True when `target` (pre-resolved absolute) is `root` itself or one of its descendants (mirrors admission.ts's/write-scope-chain.ts's private helper of the same name). */
function isWithinRoot(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Mount guard — the last line of defense against a tracked symlink inside
 * the clone (e.g. `alias -> .`, `alias2 ->
 * .git`) that admission's entry-shape check (`checkWriteScopeEntryShape`,
 * admission.ts) could only evaluate against the MOTHER repo, not the clone
 * `familyWriteScope` actually mounts. Called from `runDispatch` after the
 * write_scope skeleton exists on disk (so every declared mount can be
 * `realpath`'d) and before `buildBwrapPlan`, over the FAMILY-RESOLVED mount
 * list (post-`familyWriteScope`, clone-relative) — never the raw unwidened
 * `handoff.write_scope`. Refuses `STALE_WRITE_SCOPE`, naming the entry, when
 * a mount's realpath equals the clone root's realpath, or equals, contains,
 * or lies inside the realpath of `<clone>/.git`; an ordinary nested mount
 * passes through untouched. Mirrors agent-chassis's
 * `launch-isolation-plan-mounts.mjs` (realpath'd writable roots).
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function checkWriteScopeMountGuard(mounts: readonly string[], clonePath: string): Promise<DispatchResult<null>> {
  let realClone: string;
  try {
    realClone = await realpath(clonePath);
  } catch (err) {
    return fail('STALE_WRITE_SCOPE', `Failed to resolve the clone root's realpath for the write_scope mount guard: ${clonePath}.`, err);
  }
  let realGit: string | null;
  try {
    realGit = await realpath(join(clonePath, '.git'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return fail('STALE_WRITE_SCOPE', `Failed to resolve the clone's ".git" realpath for the write_scope mount guard: ${clonePath}.`, err);
    }
    realGit = null; // clone has no ".git" on disk yet — nothing to guard against.
  }

  for (const entry of mounts) {
    const absPath = resolve(clonePath, entry);
    let realMount: string;
    try {
      realMount = await realpath(absPath);
    } catch (err) {
      return fail('STALE_WRITE_SCOPE', `write_scope mount "${entry}" could not be resolved for the mount guard.`, err);
    }
    if (realMount === realClone) {
      return fail('STALE_WRITE_SCOPE', `write_scope mount "${entry}" resolves to the clone root.`, { entry });
    }
    if (realGit !== null && (realMount === realGit || isWithinRoot(realGit, realMount) || isWithinRoot(realMount, realGit))) {
      return fail('STALE_WRITE_SCOPE', `write_scope mount "${entry}" resolves into, or contains, ".git".`, { entry });
    }
  }

  return ok(null);
}

/**
 * The match a same-base salvage resume selects, before the clone is
 * created: the branch name under `refs/heads/salvage/<handoff id>/` and the
 * commit it resolved to.
 */
export interface SalvageMatch {
  branch: string;
  commit: string;
}

/**
 * One salvage branch not taken by a resume selection, and why: the reason
 * vocabulary is one of `parent <12 chars> is not the base <12 chars>`, `its
 * handoff has a delivery`, `its handoff's delivery was abandoned`, `its
 * changes fall outside the current write_scope`, in that priority order.
 */
export interface SalvageSkip {
  branch: string;
  reason: string;
}

/**
 * shortcut: salvage and the start lock are keyed by work item and slice
 * through the handoff files, while runs and branches are still keyed by
 * handoff id; upgrade when one branch per work item is built, which removes
 * this lookup and the salvage branch family.
 *
 * First 12 characters of a full sha, for a `SalvageSkip` parent-mismatch
 * reason — never used to look anything up.
 */
function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * Select the newest salvage branch parented on the admission `baseSha`, in
 * the mother repo, before any clone exists. Lists `refs/heads/salvage/<handoff
 * id>/` with `git for-each-ref --sort=-refname --sort=-committerdate` (git
 * makes the LAST `--sort` flag the primary key, so this orders by committer
 * date, newest first, breaking a tie by refname, descending), then takes the
 * first branch in that order whose commit has exactly one parent equal to
 * `baseSha` (`git rev-list --parents -n 1 <commit>` prints exactly two
 * hashes, the second one the parent). A branch parented on a different base
 * (main moved, a fresh handoff was dispatched for the same slice, or it chains on a different
 * `base_ref`) is skipped, not refused, and recorded in `skipped` — a `null`
 * match means no matching salvage was found and the run
 * simply starts from its base, or falls through to the cross-handoff lookup
 * below when the handoff carries a `work_item`/`slice`. Only a failure to
 * run git itself fails the dispatch.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function findLatestMatchingSalvage(opts: {
  dir: string;
  handoffId: string;
  baseSha: string;
}): Promise<DispatchResult<{ match: SalvageMatch | null; skipped: SalvageSkip[] }>> {
  const prefix = `refs/heads/salvage/${opts.handoffId}/`;
  const list = await spawnAndWait(
    'git',
    [...frozenGitArgs(), 'for-each-ref', '--sort=-refname', '--sort=-committerdate', '--format=%(refname)', prefix],
    { cwd: opts.dir },
  );
  if (list.code !== 0) {
    return fail('PIPELINE_FAILED', `Failed to list salvage branches for handoff ${opts.handoffId}.`, list);
  }
  const refs = list.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const skipped: SalvageSkip[] = [];
  for (const ref of refs) {
    const branch = ref.replace(/^refs\/heads\//, '');
    const parents = await spawnAndWait(
      'git',
      [...frozenGitArgs(), 'rev-list', '--parents', '-n', '1', ref],
      { cwd: opts.dir },
    );
    if (parents.code !== 0) continue;
    const hashes = parents.stdout.trim().split(/\s+/).filter((hash) => hash.length > 0);
    if (hashes.length === 2 && hashes[1] === opts.baseSha) {
      return ok({ match: { branch, commit: hashes[0]! }, skipped });
    }
    const parentLabel = hashes[1] !== undefined ? shortSha(hashes[1]) : 'none';
    skipped.push({ branch, reason: `parent ${parentLabel} is not the base ${shortSha(opts.baseSha)}` });
  }
  return ok({ match: null, skipped });
}

/**
 * `has_delivery` when `dispatch/<hoId>` still exists (an unmerged delivery —
 * a merged one deletes its branch, so this reads `none` for it, same as a
 * handoff that never delivered: the parent test stays the only guard);
 * `abandoned` when no `dispatch/<hoId>` branch exists but at
 * least one `abandoned/<hoId>/` branch does (`abandon-delivery.ts`'s rename
 * target); else `none`.
 * shortcut: salvage and the start lock are keyed by work item and slice
 * through the handoff files, while runs and branches are still keyed by
 * handoff id; upgrade when one branch per work item is built, which removes
 * this lookup and the salvage branch family.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function findHandoffDeliveryStatus(
  dir: string,
  hoId: string,
): Promise<DispatchResult<'has_delivery' | 'abandoned' | 'none'>> {
  const dispatchBranch = await spawnAndWait(
    'git',
    [...frozenGitArgs(), 'rev-parse', '--verify', '--quiet', `refs/heads/dispatch/${hoId}`],
    { cwd: dir },
  );
  if (dispatchBranch.code === 0) return ok('has_delivery');

  const abandoned = await spawnAndWait(
    'git',
    [...frozenGitArgs(), 'for-each-ref', '--format=%(refname)', `refs/heads/abandoned/${hoId}/`],
    { cwd: dir },
  );
  if (abandoned.code !== 0) {
    return fail('PIPELINE_FAILED', `Failed to list abandoned/${hoId}/ branches.`, abandoned);
  }
  return ok(abandoned.stdout.trim().length > 0 ? 'abandoned' : 'none');
}

/**
 * The cross-handoff fallback salvage lookup: run only when
 * the handoff being run has no matching salvage of its own and carries a
 * `work_item`/`slice`. Lists `refs/heads/salvage/` once (same ordering as
 * `findLatestMatchingSalvage`), takes the handoff id from each ref's second
 * path segment (leaving out `excludeHandoffId`, the handoff being run, whose
 * own salvage was already checked), and parses each distinct handoff id at
 * most once (`wiki/handoffs/<id>.md`, read live from disk, the model
 * `abandon-delivery.ts`'s `findContainingChainBranches` sets). A ref whose
 * handoff does not parse is counted in `unparsedCount`, not named. A parsed
 * handoff that is not `mode: implement`, does not name `workItem`/`slice`, or
 * whose `fixup_context` blankness differs from `wantFixupBlank` is left out
 * silently — never listed as a skip, since it is not a candidate for this
 * run at all. Of the remaining candidates, newest first, each is checked in
 * this priority order — delivery, then abandoned, then parent, then
 * write_scope — and the first with none of those reasons is the match,
 * ending the scan; every candidate checked before it is recorded in
 * `skipped` with the first reason that applied. A candidate's write_scope
 * check runs against `writeScope` (the handoff being run's CURRENT
 * write_scope), the same rule `checkSalvageAgainstWriteScope` applies to the
 * handoff's own salvage — a candidate that fails it is skipped, never
 * refused, so a narrowed slice scope never blocks a later dispatch.
 * shortcut: salvage and the start lock are keyed by work item and slice
 * through the handoff files, while runs and branches are still keyed by
 * handoff id; upgrade when one branch per work item is built, which removes
 * this lookup and the salvage branch family.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function findCrossHandoffSalvageMatch(opts: {
  dir: string;
  excludeHandoffId: string;
  workItem: string;
  slice: string;
  fixupContext: string | undefined;
  baseSha: string;
  writeScope: string[];
}): Promise<DispatchResult<{ match: SalvageMatch | null; skipped: SalvageSkip[]; unparsedCount: number }>> {
  const list = await spawnAndWait(
    'git',
    [...frozenGitArgs(), 'for-each-ref', '--sort=-refname', '--sort=-committerdate', '--format=%(refname)', 'refs/heads/salvage/'],
    { cwd: opts.dir },
  );
  if (list.code !== 0) {
    return fail('PIPELINE_FAILED', 'Failed to list salvage branches under refs/heads/salvage/.', list);
  }
  const refs = list.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const wantFixupBlank = (opts.fixupContext ?? '').trim() === '';
  const parseCache = new Map<string, Handoff | null>();
  const deliveryStatusCache = new Map<string, 'has_delivery' | 'abandoned' | 'none'>();

  const skipped: SalvageSkip[] = [];
  let unparsedCount = 0;

  for (const ref of refs) {
    const branch = ref.replace(/^refs\/heads\//, '');
    const segmentMatch = /^salvage\/([^/]+)\//.exec(branch);
    if (!segmentMatch) continue;
    const hoId = segmentMatch[1]!;
    if (hoId === opts.excludeHandoffId) continue;

    let parsed: Handoff | null;
    if (parseCache.has(hoId)) {
      parsed = parseCache.get(hoId)!;
    } else {
      const parseResult = await parseHandoff(join(opts.dir, 'wiki', 'handoffs', `${hoId}.md`));
      parsed = parseResult.ok ? parseResult.data : null;
      parseCache.set(hoId, parsed);
    }
    if (parsed === null) {
      unparsedCount += 1;
      continue;
    }
    if (parsed.mode !== 'implement') continue;
    if (parsed.work_item !== opts.workItem) continue;
    if (parsed.slice !== opts.slice) continue;
    const isFixupBlank = (parsed.fixup_context ?? '').trim() === '';
    if (isFixupBlank !== wantFixupBlank) continue;

    let deliveryStatus: 'has_delivery' | 'abandoned' | 'none';
    if (deliveryStatusCache.has(hoId)) {
      deliveryStatus = deliveryStatusCache.get(hoId)!;
    } else {
      const statusResult = await findHandoffDeliveryStatus(opts.dir, hoId);
      if (!statusResult.ok) return statusResult;
      deliveryStatus = statusResult.data;
      deliveryStatusCache.set(hoId, deliveryStatus);
    }
    if (deliveryStatus === 'has_delivery') {
      skipped.push({ branch, reason: 'its handoff has a delivery' });
      continue;
    }
    if (deliveryStatus === 'abandoned') {
      skipped.push({ branch, reason: "its handoff's delivery was abandoned" });
      continue;
    }

    const parents = await spawnAndWait(
      'git',
      [...frozenGitArgs(), 'rev-list', '--parents', '-n', '1', ref],
      { cwd: opts.dir },
    );
    if (parents.code !== 0) continue;
    const hashes = parents.stdout.trim().split(/\s+/).filter((hash) => hash.length > 0);
    const commit = hashes[0];
    const parent = hashes[1];
    if (commit === undefined || parent === undefined || parent !== opts.baseSha) {
      const parentLabel = parent !== undefined ? shortSha(parent) : 'none';
      skipped.push({ branch, reason: `parent ${parentLabel} is not the base ${shortSha(opts.baseSha)}` });
      continue;
    }

    const scopeCheck = await checkSalvageAgainstWriteScope({
      dir: opts.dir,
      baseSha: opts.baseSha,
      commit,
      writeScope: opts.writeScope,
    });
    if (!scopeCheck.ok) return scopeCheck;
    if (scopeCheck.data.length > 0) {
      skipped.push({ branch, reason: 'its changes fall outside the current write_scope' });
      continue;
    }

    return ok({ match: { branch, commit }, skipped, unparsedCount });
  }

  return ok({ match: null, skipped, unparsedCount });
}

/**
 * Diff a salvage commit against the admission `baseSha`, in the mother
 * repo, and check the changed paths against the handoff's CURRENT
 * `write_scope` — run before any clone exists, so a salvage whose scope was
 * narrowed since the kill refuses the run before it costs a clone. Returns
 * the offending paths (empty array = in scope).
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function checkSalvageAgainstWriteScope(opts: {
  dir: string;
  baseSha: string;
  commit: string;
  writeScope: string[];
}): Promise<DispatchResult<string[]>> {
  const diff = await spawnAndWait(
    'git',
    [...frozenGitArgs(), 'diff', '--name-only', '--no-renames', '-z', opts.baseSha, opts.commit],
    { cwd: opts.dir },
  );
  if (diff.code !== 0) {
    return fail('PIPELINE_FAILED', `Failed to diff salvage commit ${opts.commit} against base ${opts.baseSha}.`, diff);
  }
  const changedFiles = diff.stdout.split('\0').filter((path) => path.length > 0);
  const scopeCheck = checkWriteScope(changedFiles, opts.writeScope);
  return ok(scopeCheck.ok ? [] : scopeCheck.offendingPaths);
}

// ---------------------------------------------------------------------------
// Recovery of a handoff's earlier runs' kept clones, run once per
// dispatch right before step 6c picks a salvage branch to resume from, so a
// recovered branch on the same base is resumed exactly like any other salvage
// branch. Implement handoffs only: an advisory mode grants no write
// authority (salvageClone's own `skipped_advisory` short-circuit), so there
// is never a kept clone from one to recover.
// ---------------------------------------------------------------------------

/** One earlier run of this handoff whose kept clone (`getClonePathForRun`, clone.ts) still exists on disk. */
interface RecoveryCandidate {
  runId: string;
  runDir: string;
  statePath: string;
  clonePath: string;
  /** `NaN` when `state.json`'s `started_at` is missing, unparseable, or the file itself could not be read — sorted last. */
  startedAtMs: number;
}

/**
 * List every OTHER run directory under `.agent-runs/runs/<handoffId>/` whose
 * kept clone directory still exists, sorted ascending by `state.json`'s
 * `started_at` (a run with no readable `started_at` last) — the recovery's
 * candidate list. A missing `.agent-runs/runs/<handoffId>/` (no earlier run
 * ever happened) is zero candidates, not a failure.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function listKeptCloneCandidates(
  dir: string,
  handoffId: string,
  thisRunId: string,
): Promise<RecoveryCandidate[]> {
  const handoffRunsDir = join(dir, '.agent-runs', 'runs', handoffId);
  let entries: string[];
  try {
    entries = await readdir(handoffRunsDir);
  } catch {
    return [];
  }

  const candidates: RecoveryCandidate[] = [];
  for (const entry of entries) {
    if (entry === thisRunId) continue;
    const clonePath = getClonePathForRun(entry);
    if (!existsSync(clonePath)) continue;

    const runDir = join(handoffRunsDir, entry);
    const statePath = join(runDir, 'state.json');
    let startedAtMs = NaN;
    try {
      const raw = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
      const parsed = typeof raw.started_at === 'string' ? Date.parse(raw.started_at) : NaN;
      if (Number.isFinite(parsed)) startedAtMs = parsed;
    } catch {
      // Missing or unparseable state.json — sorts last; whether this
      // candidate is recoverable at all is decided later, when it is read
      // again (recoverOneKeptClone skips it the same way).
    }
    candidates.push({ runId: entry, runDir, statePath, clonePath, startedAtMs });
  }

  candidates.sort((a, b) => {
    const aNaN = Number.isNaN(a.startedAtMs);
    const bNaN = Number.isNaN(b.startedAtMs);
    if (aNaN && bNaN) return 0;
    if (aNaN) return 1;
    if (bNaN) return -1;
    return a.startedAtMs - b.startedAtMs;
  });
  return candidates;
}

/**
 * The recovery's own scan list: built once per dispatch, only when a
 * candidate exists, never from this run's own `ctx.secretValues` — an
 * earlier run may have carried other grants, another backend key, or another
 * family. `loadKnownSecretValues` (secret-scrub.ts)
 * already filters/dedupes through `buildSecretValueList`; its output is fed
 * back in as plain pairs alongside the snapshot of every family login file
 * that exists on the host, read here through this function's own call —
 * never through step 3d's loop above, and never with the literal expression
 * that loop's own check greps for (see step 3d-ii's comment).
 */
async function buildRecoveryScanList(dir: string): Promise<DispatchResult<SecretValue[]>> {
  const known = await loadKnownSecretValues(dir);
  if (!known.ok) return known;

  const snapshots: CredentialFileSnapshot[] = [];
  for (const family of ['claude', 'codex'] as const) {
    for (const leaf of buildAuthLeafBinds(family)) {
      if (!existsSync(leaf.path)) continue;
      let bytes: string;
      try {
        bytes = await readFile(leaf.path, 'utf8');
      } catch (err) {
        return fail('CREDENTIAL_NOT_CONFIGURED', `Recovery could not read login file "${leaf.path}".`, err);
      }
      snapshots.push({ label: leaf.label, bytes });
    }
  }

  return buildSecretValueList({
    values: known.data.map((entry) => ({ name: entry.name, value: entry.value })),
    snapshots,
  });
}

/**
 * The recovery's own skeleton-path list for one recovered clone: write_scope
 * file entries that exist in the clone but are absent from its own HEAD tree
 * (the files the earlier run's own step 9b created) — mirrors what
 * `precreateWriteScopeSkeleton` itself returned for that run, without
 * re-running that step.
 */
async function computeRecoverySkeletonPaths(clonePath: string, headSha: string, writeScope: string[]): Promise<string[]> {
  const skeletonPaths: string[] = [];
  for (const rel of writeScope) {
    if (classifyEntry(rel) !== 'file') continue;
    const trimmed = rel.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!trimmed) continue;
    const absPath = join(clonePath, trimmed);
    if (!existsSync(absPath)) continue;
    const lsTree = await spawnAndWait('git', [...frozenGitArgs(), 'ls-tree', headSha, '--', trimmed], { cwd: clonePath });
    if (lsTree.code === 0 && lsTree.stdout.trim().length === 0) {
      skeletonPaths.push(trimmed);
    }
  }
  return skeletonPaths;
}

/**
 * Merge a recovery outcome onto an earlier run's own `state.json`:
 * `salvage_status`/`salvage_branch`/`recovered_by_run` always; `kept_clone`
 * set to the clone path when it was kept, removed from the object when it
 * was not. A `status: running` record (its own
 * controller died without ever writing a terminal result) also gets
 * `status: failed`, a fresh `completed_at`, and the fixed error text naming
 * this run as the one that recovered it.
 */
async function writeRecoveredRunState(
  statePath: string,
  state: Record<string, unknown>,
  thisRunId: string,
  outcome: { status: string; branch: string | null; keptClonePath?: string },
): Promise<void> {
  const next: Record<string, unknown> = { ...state };
  next.salvage_status = outcome.status;
  next.salvage_branch = outcome.branch;
  next.recovered_by_run = thisRunId;
  if (outcome.keptClonePath !== undefined) {
    next.kept_clone = outcome.keptClonePath;
  } else {
    delete next.kept_clone;
  }
  if (state.status === 'running') {
    next.status = 'failed';
    next.completed_at = new Date().toISOString();
    next.error =
      `PIPELINE_FAILED: The run's controller ended without writing a result; run ${thisRunId} recovered its clone.`;
  }
  await writeJsonAtomic(statePath, next);
}

/**
 * Recover one kept clone. Never throws, and never
 * fails the run calling it: an unreadable/unparseable `state.json` skips the
 * candidate outright (none of the skip rules below can be read for it, so it
 * is left exactly as it is — the 24h orphan sweep is its only path forward);
 * any other failure (a `git` failure, a failed scan-list build, a failed
 * `salvageClone`) is written to the CANDIDATE's own `state.json` as
 * `salvage_status: 'failed'` with `kept_clone`, and logged verbose-only —
 * never surfaced on this run's own result.
 */
async function recoverOneKeptClone(opts: {
  dir: string;
  handoffId: string;
  thisRunId: string;
  attrSha: string;
  writeScope: string[];
  verbose: boolean | undefined;
  candidate: RecoveryCandidate;
  scanListResult: DispatchResult<SecretValue[]>;
}): Promise<void> {
  const { dir, handoffId, thisRunId, attrSha, writeScope, verbose, candidate, scanListResult } = opts;

  let state: Record<string, unknown>;
  try {
    state = JSON.parse(await readFile(candidate.statePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }

  const recordFailure = async (cause: string): Promise<void> => {
    logVerbose(verbose, `warning: recovery of ${handoffId} ${candidate.runId}'s kept clone failed: ${cause}`);
    try {
      await writeRecoveredRunState(candidate.statePath, state, thisRunId, {
        status: 'failed',
        branch: null,
        keptClonePath: candidate.clonePath,
      });
    } catch (err) {
      logVerbose(verbose, `warning: recovery of ${handoffId} ${candidate.runId} could not write its state.json: ${err}`);
    }
  };

  try {
    if (isRunActive(state)) return;
    if (state.worker_exit_confirmed === false) return;
    if (state.status === 'delivered') return;

    const head = await spawnAndWait('git', [...frozenGitArgs(), 'rev-parse', 'HEAD'], { cwd: candidate.clonePath });
    if (head.code !== 0) {
      await recordFailure(`could not resolve the kept clone's HEAD (git exited ${head.code}).`);
      return;
    }
    const cloneHead = head.stdout.trim();

    const dispatchParent = await spawnAndWait(
      'git',
      [...frozenGitArgs(), 'rev-parse', '--verify', `refs/heads/dispatch/${handoffId}^`],
      { cwd: dir },
    );
    if (dispatchParent.code === 0 && dispatchParent.stdout.trim() === cloneHead) {
      // A delivery already landed on this exact base — it supersedes this clone.
      return;
    }

    const branch = `salvage/${handoffId}/${candidate.runId}`;
    const existingBranch = await spawnAndWait(
      'git',
      [...frozenGitArgs(), 'rev-parse', '--verify', `refs/heads/${branch}`],
      { cwd: dir },
    );
    if (existingBranch.code === 0) {
      await removeClone(candidate.clonePath).catch(() => undefined);
      await writeRecoveredRunState(candidate.statePath, state, thisRunId, { status: 'saved', branch });
      return;
    }

    if (!scanListResult.ok) {
      await recordFailure(`could not build the recovery scan list (${scanListResult.message}).`);
      return;
    }

    const skeletonPaths = await computeRecoverySkeletonPaths(candidate.clonePath, cloneHead, writeScope);
    const salvage = await salvageClone({
      dir,
      clonePath: candidate.clonePath,
      baseSha: cloneHead,
      attrSha,
      writeScope,
      skeletonPaths,
      secretValues: scanListResult.data,
      runDir: candidate.runDir,
      handoffId,
      runId: candidate.runId,
      mode: 'implement',
    });

    if (salvage.status === 'failed') {
      await writeRecoveredRunState(candidate.statePath, state, thisRunId, {
        status: salvage.status,
        branch: salvage.branch,
        keptClonePath: candidate.clonePath,
      });
      return;
    }
    await removeClone(candidate.clonePath).catch(() => undefined);
    await writeRecoveredRunState(candidate.statePath, state, thisRunId, { status: salvage.status, branch: salvage.branch });
  } catch (err) {
    await recordFailure(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Recover every kept clone of this handoff's OTHER runs before the
 * salvage-resume selection at step 6c below.
 * Implement only; never fails this run — see `recoverOneKeptClone`'s own
 * doc.
 *
 * shortcut: a value that changed between an earlier run's launch and this
 * recovery (a rotated login, a re-issued profile value), or that the repo's
 * tables no longer name, is not in the scan list this builds — a rotated
 * login's old token is revoked by the rotation, so this is not a live leak.
 * Upgrade when a recovered salvage branch is found to hold a credential
 * value, or when a granted credential stays valid after it is replaced.
 */
async function recoverKeptClones(opts: {
  dir: string;
  handoffId: string;
  thisRunId: string;
  attrSha: string;
  writeScope: string[];
  verbose: boolean | undefined;
}): Promise<void> {
  const candidates = await listKeptCloneCandidates(opts.dir, opts.handoffId, opts.thisRunId);
  if (candidates.length === 0) return;

  const scanListResult = await buildRecoveryScanList(opts.dir);
  for (const candidate of candidates) {
    await recoverOneKeptClone({ ...opts, candidate, scanListResult });
  }
}

/**
 * Build the Claude settings.json content injected at
 * `/tmp/.claude-settings/settings.json`. `Edit`, `Write`
 * and `NotebookEdit` are denied in EVERY mode — a managed Claude worker
 * edits exact-file-bound files through
 * Bash instead (mirrors AgentChassis's managed-Claude editing limits: a
 * bare-name deny wins over a per-path `Edit(...)` allow entry, so the former
 * per-write_scope-path `Edit(...)` grants this function used to emit would
 * be dead the moment the deny list also carried the bare name — they are
 * dropped rather than left as inert grants). `Read` is granted over the
 * whole clone (workers need to read outside write_scope for context) and
 * `Bash` is allowed outright — with Edit/Write/NotebookEdit denied, Bash is
 * Claude's only write path, writing in place through the exact-file bwrap
 * binds `familyWriteScope`/`deriveExactFileMounts` lay down (jail.ts), never
 * through its own native editor tools' atomic-rename-into-sibling-temp-file
 * pattern (captured against an exact-file bind: EROFS, no in-place
 * fallback). `readFiles` adds one exact-file `Read` rule per entry, for files
 * outside the clone the worker must still open — the staged review evidence
 * lives in the run dir, which the jail binds read-only but the clone-wide
 * `Read` rule does not cover, so a reviewer that opens it with `Read` instead
 * of `Bash` would otherwise hit a permission denial and fail the run. Each
 * entry is absolute and is emitted as `Read(//<path>)` (an exact file, no
 * `/**`); an empty list renders exactly the clone-wide `Read` plus `Bash`.
 * The rest of the deny list closes off subagent/web tools
 * entirely — `--permission-mode default` + `--settings <path>` (pipeline.ts's
 * Claude branch) make this allow-list the SOLE grant.
 */
export function buildClaudeSettingsJson(
  writeScope: string[],
  clonePath: string,
  mode: string,
  readFiles: ReadonlyArray<string>,
): string {
  // WK-0131: mode=implement requires a non-empty write_scope (admission.ts's
  // MISSING_WRITE_SCOPE gate already guarantees this pre-spawn — this is
  // defense-in-depth for direct callers). Non-implement modes are the
  // opposite: admission.ts's envelope_exceeds_mode gate REQUIRES write_scope
  // be empty outside mode=implement, so an empty array here is the only
  // valid input for those modes and must not be rejected.
  if (mode === 'implement' && writeScope.length === 0) {
    throw new Error('buildClaudeSettingsJson: write_scope must not be empty for mode "implement".');
  }
  for (const entry of writeScope) {
    if (entry.startsWith('/')) {
      throw new Error(`buildClaudeSettingsJson: write_scope entries must be relative, got absolute path "${entry}".`);
    }
    if (entry.includes('..')) {
      throw new Error(`buildClaudeSettingsJson: write_scope entries must not contain "..": "${entry}".`);
    }
  }
  for (const entry of readFiles) {
    if (!entry.startsWith('/')) {
      throw new Error(`buildClaudeSettingsJson: readFiles entries must be absolute, got "${entry}".`);
    }
    if (entry.includes('..')) {
      throw new Error(`buildClaudeSettingsJson: readFiles entries must not contain "..": "${entry}".`);
    }
  }

  // The Read rule must be absolute (`//<clonePath>/...`) — Claude
  // Code resolves a RELATIVE allow pattern against the session's current
  // directory, and a worker's Bash `cd` moves that directory, so a relative
  // rule stops matching the moment the worker leaves the clone root. An
  // absolute pattern is immune to `cd`.
  const clonePathTrimmed = clonePath.replace(/^\/+/, '');
  const readFileRules = readFiles.map((entry) => `Read(//${entry.replace(/^\/+/, '')})`);
  const settings = {
    permissions: {
      allow: [`Read(//${clonePathTrimmed}/**)`, ...readFileRules, 'Bash'],
      deny: ['WebFetch', 'WebSearch', 'Task', 'Agent', 'Workflow', 'Skill', 'Monitor', 'Edit', 'Write', 'NotebookEdit'],
      disableBypassPermissionsMode: 'disable',
    },
  };
  return JSON.stringify(settings, null, 2);
}

/**
 * An allowlist entry "names a port" when it ends in `:<digits>` and the part
 * before that colon is a bracketed IPv6 literal or holds no colon of its own
 * (— the same split rule `repo-config.ts`'s `isValidEndpointEntry` and the
 * generated forwarder's `matchesAllowlist` use). Every entry
 * `buildAllowedHosts` is given here already passed that validation at
 * profile-load time, so this only needs to detect the split, never
 * re-validate the port's range.
 */
function endpointNamesPort(entry: string): boolean {
  const match = /^(.*):([0-9]{1,5})$/.exec(entry);
  if (!match) return false;
  const host = match[1];
  if (/^\[[0-9A-Fa-f:.]+\]$/.test(host)) return true;
  return !host.includes(':');
}

/**
 * Build the run's forwarder allowlist: every entry is a host-and-port pair,
 * `<host>:<port>`.
 * Pi: the host of `base_url` with its own port (the URL's explicit port,
 * else 443 for `https:`/80 for `http:`); a Pi model with no `base_url`
 * contributes no entry (model resolution already refuses that case). Codex
 * and Claude: every host of the family's vendor set (`CLAUDE_VENDOR_HOSTS`/
 * `CODEX_VENDOR_HOSTS` above), each on port 443. Plus every granted
 * credential profile's `endpoints` entries (`credResolution.credentialEndpoints`
 * — credentials.ts's `resolveCredentials`): kept as written when an entry
 * already names a port, with `:443` appended when it does not. Pure/sync —
 * never gates, never fails.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export function buildAllowedHosts(
  model: ResolvedModel,
  credResolution: CredentialResolution,
): string[] {
  let familyEntries: string[];
  if (model.family === 'pi') {
    if (model.baseUrl) {
      const url = new URL(model.baseUrl);
      const port = url.port.length > 0 ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
      familyEntries = [`${url.hostname}:${port}`];
    } else {
      familyEntries = [];
    }
  } else if (model.family === 'claude') {
    familyEntries = CLAUDE_VENDOR_HOSTS.map((host) => `${host}:443`);
  } else {
    familyEntries = CODEX_VENDOR_HOSTS.map((host) => `${host}:443`);
  }
  // Append credential endpoint sets, defaulting a portless entry to 443.
  const credentialEntries = credResolution.credentialEndpoints.map((entry) =>
    endpointNamesPort(entry) ? entry : `${entry}:443`,
  );
  return [...familyEntries, ...credentialEntries];
}

/**
 * Resolve-first toolchain result (WK-0174, DEC-0009 SRC-0013): the CLI and
 * node's ABSOLUTE REAL paths (resolved BEFORE any $HOME check — see this
 * function's doc below for why order matters), the dirs to bind into the
 * visibility wall, and — when a real path lands outside every mountable root
 * — the `unmountable` fact `runDispatch` refuses on with
 * `CLI_PATH_NOT_MOUNTABLE` rather than letting a bare-name exec die with a
 * raw exit 127 inside the jail.
 */
export interface ToolchainResolution {
  /** Absolute resolved CLI path — used for the exec line itself, never a bare name. */
  cliRealPath: string | null;
  /** Absolute resolved dir containing the real `node` binary (for the jail PATH / shebang). */
  nodeRealDir: string | null;
  /** `npm prefix -g`, trimmed; also feeds the jail PATH (`<npmPrefix>/bin`). */
  npmPrefix: string | null;
  /** Dirs to feed into jail.ts's `toolchainPaths` bind list — only those under $HOME (SYSTEM_ROOTS dirs are already bound by the jail baseline). */
  bindPaths: string[];
  /** Set when a resolved path (CLI dir, node dir, or npm prefix) lands outside $HOME and SYSTEM_ROOTS — the CLI_PATH_NOT_MOUNTABLE refusal fact. */
  unmountable: { what: string; resolvedPath: string } | null;
}

/** `command -v <cmd>` then `readlink -f` on the result — the real, symlink-resolved path, or null if either step fails. */
async function resolveRealPath(cmd: string): Promise<string | null> {
  const whichResult = await execBash({ scriptContent: `command -v ${cmd} 2>/dev/null`, timeoutMs: 5000 });
  if (!whichResult.ok) return null;
  const cmdPath = whichResult.data.stdout.trim();
  if (cmdPath.length === 0) return null;

  const realResult = await execBash({ scriptContent: `readlink -f ${cmdPath} 2>/dev/null`, timeoutMs: 5000 });
  if (!realResult.ok) return null;
  const realPath = realResult.data.stdout.trim();
  return realPath.length > 0 ? realPath : null;
}

/**
 * Resolve the family's CLI toolchain to absolute real paths, RESOLVE-FIRST
 * (WK-0174, amending DEC-0011 ruling 1 / WK-0103): `command -v` + `readlink
 * -f` run BEFORE any $HOME check, so a symlink farm outside $HOME (e.g. fnm's
 * `/run/user/<uid>/fnm_multishells/.../bin/claude`) still resolves to its
 * real, bindable target under `~/.local/share/fnm/...` (SRC-0013 confirms
 * this) instead of being discarded at the `which` step the old order used.
 * A real path that lands OUTSIDE both $HOME and jail.ts's SYSTEM_ROOTS sets
 * `unmountable` — `runDispatch` refuses pre-launch on that fact
 * (CLI_PATH_NOT_MOUNTABLE) rather than deriving a bind list that silently
 * narrows visibility (the old best-effort contract): a CLI dispatch cannot
 * reach is not a "narrower jail", it's a guaranteed exit-127.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function resolveToolchainPaths(family: BackendFamily): Promise<ToolchainResolution> {
  const home = process.env.HOME ?? '';
  const cliName = family === 'pi' ? 'pi' : family === 'codex' ? 'codex' : 'claude';

  const cliRealPath = await resolveRealPath(cliName);
  const nodeReal = await resolveRealPath('node');
  const nodeRealDir = nodeReal !== null ? nodeReal.replace(/\/[^/]+$/, '') : null;

  const npmPrefixResult = await execBash({ scriptContent: 'npm prefix -g 2>/dev/null', timeoutMs: 5000 });
  const npmPrefixRaw = npmPrefixResult.ok ? npmPrefixResult.data.stdout.trim() : '';
  const npmPrefix = npmPrefixRaw.length > 0 ? npmPrefixRaw : null;

  const cliRealDir = cliRealPath !== null ? cliRealPath.replace(/\/[^/]+$/, '') : null;

  let unmountable: { what: string; resolvedPath: string } | null = null;
  const mountabilityChecks: Array<{ what: string; path: string | null }> = [
    { what: 'cli', path: cliRealDir },
    { what: 'node', path: nodeRealDir },
    { what: 'npm-prefix', path: npmPrefix },
  ];
  for (const check of mountabilityChecks) {
    if (check.path !== null && !isMountableRoot(check.path, home)) {
      unmountable = { what: check.what, resolvedPath: check.path };
      break;
    }
  }

  const bindCandidates = [npmPrefix, nodeRealDir, cliRealDir].filter((p): p is string => p !== null);
  const bindPaths = [...new Set(bindCandidates.filter((p) => home.length > 0 && p.startsWith(home)))];

  return { cliRealPath, nodeRealDir, npmPrefix, bindPaths, unmountable };
}

/**
 * Build the explicit in-jail `export PATH=...` line from resolve-first
 * toolchain paths (WK-0174): the resolved node dir + npm global bin dir,
 * plus the curated SYSTEM_ROOTS executable dirs. Covers the
 * `#!/usr/bin/env node` shebang and any other PATH-dependent lookup inside
 * the worker's own inner script — the exec line itself never relies on this
 * PATH (it invokes the CLI by absolute path), but node/npm shebangs the CLI
 * spawns internally do.
 *
 * `runtimeEnvPaths` (WK-0201, admission-validated operator-declared env
 * roots) are appended AFTER the system dirs — never before — so a project
 * runtime's `python3`/`pytest`/etc. is reachable without shadowing `git`,
 * `bash`, `curl`, or any other curated system tool (HO-0086 F4 mitigation).
 */
export function buildJailPathExport(toolchain: ToolchainResolution, runtimeEnvPaths?: readonly string[]): string {
  const dirs: string[] = [];
  if (toolchain.nodeRealDir !== null) dirs.push(toolchain.nodeRealDir);
  if (toolchain.npmPrefix !== null) dirs.push(`${toolchain.npmPrefix}/bin`);
  dirs.push('/usr/bin', '/bin', '/usr/sbin', '/sbin');
  for (const p of runtimeEnvPaths ?? []) dirs.push(`${p}/bin`);
  return `export PATH=${shQuote(dirs.join(':'))}`;
}

/**
 * The `$HOME`-relative paths a family's CLI needs to reach its login. The
 * launch reads each once on the host, then writes a copy with
 * its renewal credential stripped or replaced into the run's own
 * `<runDir>/login/` folder and symlinks the file's jail path to that copy —
 * never `--ro-bind-data`, and the host path itself is never bind-mounted, so
 * nothing else under `$HOME` is exposed. A worker can read the copy but
 * never write or replace it (the run dir is bound read-only); a login-keeper
 * timer (login-keeper.ts) rewrites the copy within a second of each host
 * renewal, for as long as the run is live.
 *
 * The family's fixed needs (the visibility wall):
 * - Claude: `~/.claude/.credentials.json` only.
 * - Codex: `~/.codex/auth.json` only. `~/.codex/config.toml` is NOT read or
 *   mounted — the worker's config dir is jail tmpfs, so a host config.toml
 *   would only leak host settings.
 * - Pi: none (its key is env-injected, its config dir is jail tmpfs).
 *
 * `$HOME` is read at call time. No `$HOME` means no credential file: the
 * caller's read then fails closed with `CREDENTIAL_NOT_CONFIGURED`.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export function buildAuthLeafBinds(family: BackendFamily): Array<{ path: string; label: string; readOnly: true }> {
  const home = process.env.HOME ?? '';
  if (!home) return [];

  if (family === 'claude') {
    return [{ path: `${home}/.claude/.credentials.json`, label: '.claude/.credentials.json', readOnly: true }];
  }

  if (family === 'codex') {
    return [{ path: `${home}/.codex/auth.json`, label: '.codex/auth.json', readOnly: true }];
  }

  return [];
}

/**
 * Build the raw CLI tokens for an effort/reasoning-level splice, per the
 * resolved backend's `effort_mapping` config (repo-config.ts's
 * `EffortMapping`; WK-0122). `flag_value` style emits `<flag> <level>`
 * (Claude: `--effort high`); `key_equals_value` style emits `<flag>
 * <key>=<level>` (Codex: `-c model_reasoning_effort=high`, no quotes around
 * the value — WK-0069 note). Pure/sync — never gates; the EFFORT_UNSUPPORTED
 * refusal already ran at step 3b before this is ever called. This is the
 * generic, config-driven splice used for the hand-built exec line strings
 * (step 10) — distinct from (but currently producing the same tokens as)
 * each adapter's own hardcoded facts-only `effort` param.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export function buildEffortArgs(mapping: EffortMapping, effort: string): string[] {
  if (mapping.style === 'key_equals_value') {
    return [mapping.flag, `${mapping.key}=${effort}`];
  }
  return [mapping.flag, effort];
}

/** Maximum number of files one export-mount scan may select before it fails. */
export const EXPORT_SCAN_MAX_FILES = 10_000;

interface MountEntry {
  relPath: string;
  kind: 'file' | 'symlink';
  size: number;
  ctimeMs: number;
}

/** Recursively list a mount without ever following a symlink; every walk/lstat error fails closed. */
async function walkMount(mountPath: string): Promise<DispatchResult<MountEntry[]>> {
  const entries: MountEntry[] = [];
  const dirs: string[] = [''];
  while (dirs.length > 0) {
    const rel = dirs.pop()!;
    const full = rel === '' ? mountPath : join(mountPath, rel);
    let children;
    try {
      children = await readdir(full, { withFileTypes: true });
    } catch (err) {
      return fail('DELIVERY_FAILED', `Failed to walk export_mount ${mountPath}.`, err);
    }
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      const childRel = rel === '' ? child.name : `${rel}/${child.name}`;
      let childStat;
      try {
        childStat = await lstat(join(mountPath, childRel));
      } catch (err) {
        return fail('DELIVERY_FAILED', `Failed to inspect an export_mount entry in ${mountPath}.`, err);
      }
      if (childStat.isDirectory()) {
        dirs.push(childRel);
      } else if (childStat.isSymbolicLink()) {
        entries.push({ relPath: childRel, kind: 'symlink', size: childStat.size, ctimeMs: childStat.ctimeMs });
      } else if (childStat.isFile()) {
        entries.push({ relPath: childRel, kind: 'file', size: childStat.size, ctimeMs: childStat.ctimeMs });
      }
    }
  }
  return ok(entries);
}

/** Stream one mount file through a fresh matcher; never holds the whole file in memory. */
async function scanMountFile(
  fullPath: string,
  secretValues: ReadonlyArray<SecretValue>,
): Promise<{ ok: true; names: string[] } | { ok: false; detail: unknown }> {
  const matcher = createSecretMatcher(secretValues);
  return new Promise((resolve) => {
    const stream = createReadStream(fullPath);
    stream.on('data', (chunk) => matcher.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('error', (err) => resolve({ ok: false, detail: err }));
    stream.on('end', () => resolve({ ok: true, names: matcher.names() }));
  });
}

/**
 * Step 19b: host-side export-mount scan.
 * Walks each `export_mount` path on the HOST — never inside the jail, never a
 * worker self-report — selects entries whose ctime is newer than `since`
 * (the run's start time), then streams every selected path, regular file and
 * symlink target through a fresh `createSecretMatcher`. A walk/lstat/readlink/
 * read failure, more selected files than `limits.maxFiles`, more bytes than
 * `limits.maxBytes`, or a granted value in any selected entry all fail the
 * run with `DELIVERY_FAILED`; the value message names the variables, never a
 * path or content. An empty value list returns the selection and reads no
 * file.
 * @internal pipeline.ts internal — exported only for direct unit testing.
 */
export async function collectMountWrites(
  exportMounts: string[],
  since: Date,
  secretValues: ReadonlyArray<SecretValue>,
  limits: { maxBytes: number; maxFiles: number } = {
    maxBytes: DELIVERY_SCAN_CAP_BYTES,
    maxFiles: EXPORT_SCAN_MAX_FILES,
  },
): Promise<DispatchResult<Array<{ mountPath: string; files: string[] }>>> {
  const perMount = new Map<string, MountEntry[]>();
  let selectedCount = 0;
  let totalBytes = 0;
  for (const mountPath of exportMounts) {
    const walked = await walkMount(mountPath);
    if (!walked.ok) return walked;
    const selected = walked.data.filter((entry) => entry.ctimeMs > since.getTime());
    selectedCount += selected.length;
    for (const entry of selected) totalBytes += entry.size;
    if (selectedCount > limits.maxFiles) {
      return fail('DELIVERY_FAILED', `Export mount scan selected more than ${limits.maxFiles} files.`);
    }
    if (totalBytes > limits.maxBytes) {
      return fail('DELIVERY_FAILED', `Export mount scan content exceeded the cap of ${limits.maxBytes} bytes.`);
    }
    perMount.set(mountPath, selected);
  }

  const found = new Set<string>();
  const scanActive = secretValues.some((entry) => entry.value.length >= MIN_VALUE_LENGTH);
  if (scanActive) {
    for (const mountPath of exportMounts) {
      for (const entry of perMount.get(mountPath) ?? []) {
        const pathMatcher = createSecretMatcher(secretValues);
        pathMatcher.push(Buffer.from(entry.relPath, 'utf8'));
        for (const name of pathMatcher.names()) found.add(name);
        if (entry.kind === 'symlink') {
          let target: string;
          try {
            target = await readlink(join(mountPath, entry.relPath));
          } catch (err) {
            return fail('DELIVERY_FAILED', `Failed to read a symlink in export mount ${mountPath}.`, err);
          }
          const targetMatcher = createSecretMatcher(secretValues);
          targetMatcher.push(Buffer.from(target, 'utf8'));
          for (const name of targetMatcher.names()) found.add(name);
        } else {
          const fileScan = await scanMountFile(join(mountPath, entry.relPath), secretValues);
          if (!fileScan.ok) {
            return fail('DELIVERY_FAILED', `Failed to read an export mount file in ${mountPath}.`, fileScan.detail);
          }
          for (const name of fileScan.names) found.add(name);
        }
      }
    }
  }
  if (found.size > 0) {
    return fail(
      'DELIVERY_FAILED',
      `An export mount file holds credential value(s): ${namesInListOrder(secretValues, found).join(', ')}.`,
    );
  }
  return ok(
    exportMounts.map((mountPath) => ({
      mountPath,
      files: (perMount.get(mountPath) ?? []).map((entry) => entry.relPath),
    })),
  );
}

/**
 * Step 9b: pre-create the write_scope skeleton in the CLONE (never the
 * mother repo — D1, WK-0163) so every declared path exists on disk before
 * `buildBwrapPlan` (bwrap cannot mkdir a new path under a ro-bound root,
 * jail.ts's own module doc).
 *
 * Checks EVERY entry against the shared entry-shape rule
 * (`checkWriteScopeEntryShape`, admission.ts — the same `.git`-segment /
 * root-aliasing / ancestor-resolved rule admission runs against the mother
 * repo) against the RAW entry, resolved here against the CLONE, before
 * creating anything for ANY entry: a validation pass over the whole list
 * runs first, then a creation pass, so one bad entry anywhere in the list
 * leaves the clone unchanged (a corrected redteam finding — the previous
 * per-entry interleaving could create an earlier good entry's file, inside
 * a tracked symlink's target, before a later entry's refusal ever ran). An
 * entry that is absolute or escapes the clone via `..` resolves outside
 * `clonePath` and is refused here even in isolation from admission, which
 * has already run against every entry reaching this call site in the real
 * pipeline. File entries: mkdir the parent, touch the file (chassis
 * pattern: O_CREAT | O_EXCL). Directory entries: mkdir the entry itself.
 *
 * Returns the write_scope-relative paths of the file skeletons actually
 * created in THIS run (the `O_CREAT | O_EXCL` succeeded — not an existing
 * path that raced to `EEXIST`, and never a directory entry, since those get
 * `mkdir` only). Delivery (WK-0263) uses this list, not a blob-shape guess,
 * to tell an untouched step-9b skeleton apart from a worker-created
 * zero-byte file.
 */
export async function precreateWriteScopeSkeleton(writeScope: string[], clonePath: string): Promise<DispatchResult<string[]>> {
  const createdSkeletonPaths: string[] = [];

  const toCreate: Array<{ entryPath: string; trimmed: string; kind: EntryKind }> = [];
  for (const rel of writeScope) {
    const shapeCheck = await checkWriteScopeEntryShape(clonePath, rel);
    if (!shapeCheck.ok) return shapeCheck;

    const kindCheck = await checkWriteScopeEntryKind(clonePath, rel);
    if (!kindCheck.ok) return kindCheck;

    const trimmed = rel.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!trimmed) continue;
    toCreate.push({ entryPath: join(clonePath, trimmed), trimmed, kind: classifyEntry(rel) });
  }

  for (const { entryPath, trimmed, kind } of toCreate) {
    if (kind === 'file') {
      const parentDir = dirname(entryPath);
      try {
        await mkdir(parentDir, { recursive: true });
      } catch (err) {
        return fail('PIPELINE_FAILED', `Failed to create write_scope skeleton dir: ${parentDir}`, err);
      }
      try {
        closeSync(openSync(entryPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o644));
        createdSkeletonPaths.push(trimmed);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          return fail('PIPELINE_FAILED', `Failed to create write_scope skeleton file: ${entryPath}`, err);
        }
      }
    } else {
      try {
        await mkdir(entryPath, { recursive: true });
      } catch (err) {
        return fail('PIPELINE_FAILED', `Failed to create write_scope skeleton dir: ${entryPath}`, err);
      }
    }
  }

  return ok(createdSkeletonPaths);
}

/**
 * Step 9c: wiki mount-target skeleton for nested-private shape (WK-0149).
 * Extracted as-is (WK-0163 scope note) — throws unhandled on mkdir failure,
 * unlike 9b's Result-returning contract; the two failure modes are
 * deliberately left unnormalized.
 */
export async function precreateWikiMountSkeleton(wikiShape: WikiShape, clonePath: string): Promise<void> {
  if (wikiShape === 'nested-private') {
    await mkdir(join(clonePath, 'wiki'), { recursive: true });
  }
}

/**
 * Step 12c: in-jail command wrapper script — bring lo up, start the relay,
 * conditionally `npm rebuild` when a lockfile is present, then run the
 * worker as a TRACKED FOREGROUND CHILD, not `exec`'d (WK-0156 fix): `exec`
 * replaces the shell with the worker, destroying the backgrounded relay's
 * PID/trap along with it, so a TERM/EXIT/INT trap can no longer reach it.
 * Backgrounding the worker and `wait`ing on it explicitly lets the trap
 * interrupt promptly and kill both the worker and the relay (WK-0162:
 * extracted verbatim from the inline step 12c block — all inputs are plain
 * locals from the caller, no side effects, no early returns).
 */
export function buildInnerScript(opts: {
  execLines: string[];
  relayScriptPath: string;
  tunnelSocketPath: string;
  hasLockfile: boolean;
}): string {
  const { execLines, relayScriptPath, tunnelSocketPath, hasLockfile } = opts;
  const lastExecLine = execLines[execLines.length - 1] ?? '';
  const workerLine = lastExecLine.startsWith('exec ') ? lastExecLine.slice('exec '.length) : lastExecLine;
  return [
    'set -euo pipefail',
    'ip link set lo up 2>/dev/null || true',
    `node ${shQuote(relayScriptPath)} ${shQuote(String(TUNNEL_RELAY_PORT))} ${shQuote(tunnelSocketPath)} < /dev/null > /dev/null 2>&1 &`,
    'RELAY_PID=$!',
    'WORKER_PID=""',
    'cleanup() {',
    '  if [ -n "$WORKER_PID" ]; then kill "$WORKER_PID" 2>/dev/null || true; fi',
    '  kill "$RELAY_PID" 2>/dev/null || true',
    '}',
    'trap cleanup EXIT TERM INT',
    'sleep 0.2',
    ...(hasLockfile ? ['npm rebuild 1>&2'] : []),
    ...execLines.slice(0, -1),
    `${workerLine} &`,
    'WORKER_PID=$!',
    'wait "$WORKER_PID"',
  ].join('\n');
}

interface DispatchRunCtx {
  /** The launch value list; empty until the core builds it (step 12b-i). */
  secretValues: SecretValue[];
}

/**
 * Exported entry point: runs the core, then scrubs every string leaf of the
 * returned result — ok data (refusal details included) and a fail result's
 * message and detail alike. A thrown error becomes a new Error with its
 * message scrubbed and no `cause` (the cause would carry the plaintext),
 * because the controller's `deriveTerminalFields` has a thrown path. With an
 * empty list, results and errors pass through unchanged.
 */
export async function runDispatch(opts: DispatchOpts): Promise<DispatchResult<DispatchResult2>> {
  const ctx: DispatchRunCtx = { secretValues: [] };
  try {
    const result = await runDispatchCore(opts, ctx);
    return scrubValue(result, ctx.secretValues);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(scrubText(message, ctx.secretValues));
  }
}

async function runDispatchCore(opts: DispatchOpts, ctx: DispatchRunCtx): Promise<DispatchResult<DispatchResult2>> {
  const dir = resolve(opts.dir);
  const { verbose } = opts;
  // WK-0164: run start timestamp, captured before any clone/jail work — the
  // watermark the post-exit export_mount walk (step 19b) compares file mtimes
  // against.
  const runStartTime = new Date();

  // 0. Best-effort orphan-clone sweep (D6 ruling 7 component 13 / ruling 6
  // item 4): never blocks or fails the run — a failure here is logged only.
  try {
    const sweepResult = await sweepOrphanClones();
    if (!sweepResult.ok) {
      logVerbose(verbose, `warning: sweepOrphanClones failed: ${sweepResult.message}`);
    }
  } catch (err) {
    logVerbose(verbose, `warning: sweepOrphanClones threw: ${err}`);
  }

  // 1. Parse HO
  logVerbose(verbose, `parsing handoff ${opts.handoff}`);
  const parsed = await parseHandoff(join(dir, opts.handoff));
  if (!parsed.ok) return parsed;
  const handoff = parsed.data;

  // 2. Admission — full §7 gate (PLN-0004 S4): bad_record, envelope_exceeds_mode,
  // missing/stale_write_scope, missing_read_first, dirty_repo, bad_base_ref,
  // bad_data_mount, base_drift; resolves base_sha.
  logVerbose(verbose, `running admission checks for ${handoff.id}`);
  const admission = await checkAdmission(handoff, dir);
  if (!admission.ok) return admission;

  // Per-HO watchdog override, admission-capped (WORKER_TIMEOUT_EXCEEDS_CAP)
  // against wiki/.dispatch/limits.json before this point — so a declared
  // `worker_timeout_seconds` reaching here is already within the operator's cap. The
  // effective bound resolves in three steps, in order: (1) the handoff's own
  // `worker_timeout_seconds`; (2) the repo's `limits.json` `default_worker_timeout_seconds`;
  // (3) the built-in `DEFAULT_WORKER_TIMEOUT_SECONDS` constant. `limitsForDefault` is
  // loaded on every run (not only when the handoff declares `worker_timeout_seconds`),
  // so a malformed limits.json refuses every dispatch.
  const limitsForDefault = await loadLimitsConfig(dir);
  if (!limitsForDefault.ok) return limitsForDefault;
  const [effectiveTimeoutSeconds, timeoutLimitSource]: [number, TimeoutLimitSource] =
    handoff.worker_timeout_seconds !== undefined
      ? [handoff.worker_timeout_seconds, 'handoff']
      : limitsForDefault.data.defaultWorkerTimeoutSeconds !== undefined
        ? [limitsForDefault.data.defaultWorkerTimeoutSeconds, 'repo_default']
        : [DEFAULT_WORKER_TIMEOUT_SECONDS, 'built_in'];
  const effectiveTimeoutMs = effectiveTimeoutSeconds * 1000;
  opts.onWorkerLimitResolved?.(effectiveTimeoutSeconds);

  // 3. Resolve model (repo-local two-table config — S3 ruling 1; supersedes the S0 seed registry)
  logVerbose(verbose, `resolving model "${opts.model}" on backend "${opts.backend}"`);
  const modelResult = await resolveModelFromConfig(dir, opts.model, opts.backend);
  if (!modelResult.ok) return modelResult;
  const model = modelResult.data;
  const canonicalModel = `${model.backend}/${model.modelId}`;
  // WK-0123: `ResolvedModel` (model-registry.ts) doesn't carry `billing` —
  // that module is out of this WK's write scope — so re-load the backends
  // table here for the one field capture.ts needs. `resolveModelFromConfig`
  // above already proved backends.json parses, so this call cannot newly
  // fail; ok() defaults to 'api' (repo-config.ts's BackendEntry doc comment).
  const backendsForBilling = await loadBackendsTable(dir);
  const billing = backendsForBilling.ok ? backendsForBilling.data[model.backend]?.billing ?? 'api' : 'api';
  // WK-0266 ruling 5: same table load, no second file read.
  const rateKeyPrefix = backendsForBilling.ok ? backendsForBilling.data[model.backend]?.rate_key_prefix : undefined;

  // 3b. Effort gate (S3 ruling 9; WK-0122 — keyed on effort_mapping existence,
  // not the old supportsEffort boolean: the mapping IS the capability
  // declaration) — refuse pre-spawn when the resolved model/backend cannot
  // carry an effort/reasoning parameter.
  if (opts.effort && !model.effortMapping) {
    return fail(
      'EFFORT_UNSUPPORTED',
      `Model "${opts.model}" on backend "${opts.backend}" does not support effort/reasoning parameters.`,
    );
  }

  // 3c. Credential resolution + policy (S3 T10/T12) — after admission+model resolution,
  // before spawn (S1 ruling 2 order: synchronous gate checks run before any clone/jail work).
  // Host config loaded once here — resolveModelFromConfig
  // above already proved it loads, for this backend at least.
  logVerbose(verbose, 'resolving credential profiles');
  const profilesResult = await loadProfilesConfig(dir);
  if (!profilesResult.ok) {
    // Malformed profiles.json refuses credentialed dispatches only (ruling 1); an
    // uncredentialed dispatch proceeds with an empty profiles config below.
    if (handoff.credentials.length > 0) return profilesResult;
  }
  const profilesConfig = profilesResult.ok ? profilesResult.data : { schemaVersion: 1 as const, profiles: {} };
  const hostConfigForCredsResult = await loadHostConfig();
  if (!hostConfigForCredsResult.ok) return hostConfigForCredsResult;
  const hostConfigPathForCredsResult = getHostConfigPath();
  if (!hostConfigPathForCredsResult.ok) return hostConfigPathForCredsResult;
  const credResult = resolveCredentials(
    handoff,
    profilesConfig,
    hostConfigForCredsResult.data,
    hostConfigPathForCredsResult.data,
    {
      api_key_env: model.apiKeyEnv,
      secretsFile: model.secretsFile,
    },
  );
  if (!credResult.ok) return credResult;

  const policyResult = checkCredentialPolicy(handoff, credResult.data);
  if (!policyResult.ok) return policyResult;

  // 3d. Resolve toolchain paths + auth leaf binds for the visibility wall
  // (DEC-0011, WK-0103) — depends only on model.family/handoff.mode (already
  // resolved above), so this runs alongside the other pre-spawn resolution
  // steps and well before the clone/jail work at step 9+.
  logVerbose(verbose, 'resolving toolchain paths for the visibility wall');
  const toolchainResult = await resolveToolchainPaths(model.family);
  if (toolchainResult.unmountable) {
    return fail(
      'CLI_PATH_NOT_MOUNTABLE',
      `Resolved ${toolchainResult.unmountable.what} path "${toolchainResult.unmountable.resolvedPath}" ` +
        `is outside $HOME and every curated system root; refusing rather than exec with an unreachable CLI.`,
      toolchainResult.unmountable,
    );
  }
  const credentialFiles = buildAuthLeafBinds(model.family);

  // 3d-ii. Credential snapshots. Each family file is read once here on the
  // host as UTF-8. A missing or unreadable file fails closed, naming the
  // file, before any spawn; malformed JSON is caught by buildSecretValueList
  // below. Pi has no files, so this loop is empty for it. The bytes are
  // stored here; step 12b-ii writes the jail's login copy from them, with
  // no second read. No run is ever refused for a login's end (operator
  // ruling): while a run that authenticates with a login file (no
  // api_key_env) is live, the login keeper (step 13/14, login-keeper.ts)
  // starts the host's own CLI near that login's end so the CLI renews it,
  // instead of refusing here.
  //
  // Each file's `stat` (inode, size, mtime in ms) is recorded right before
  // this same read, next to the snapshot -- the login keeper's `baseline`,
  // so a host change between this stat and this read costs that keeper one
  // extra copy on its first tick, never a missed one.
  const credentialSnapshots: CredentialFileSnapshot[] = [];
  const credentialBaselines: LoginFileStat[] = [];
  for (const file of credentialFiles) {
    let statBeforeRead;
    try {
      statBeforeRead = await stat(file.path);
    } catch {
      return fail(
        'CREDENTIAL_NOT_CONFIGURED',
        `Credential file "${file.path}" is not readable; cannot configure the run.`,
      );
    }
    let bytes: string;
    try {
      bytes = await readFile(file.path, 'utf8');
    } catch {
      return fail(
        'CREDENTIAL_NOT_CONFIGURED',
        `Credential file "${file.path}" is not readable; cannot configure the run.`,
      );
    }
    credentialSnapshots.push({ label: file.label, bytes });
    credentialBaselines.push({ ino: statBeforeRead.ino, size: statBeforeRead.size, mtimeMs: statBeforeRead.mtimeMs });
  }

  // 5. Run ID — injected by the background controller, or minted here for standalone callers.
  const runId = opts.runId ?? `RUN-${randomUUID()}`;
  if (!isRunId(runId)) {
    return fail('PIPELINE_FAILED', `Invalid run id format: ${runId}`);
  }

  // 6. Create run dir (idempotent — controller may have already created it)
  const runDir = getRunDir(dir, handoff.id, runId);
  try {
    await mkdir(runDir, { recursive: true });
  } catch (err) {
    return fail('PIPELINE_FAILED', `Failed to create run dir: ${runDir}`, err);
  }

  // The run's login copy folder (step 12b-ii below materializes
  // it; the keeper, step 13/14, keeps it current). `loginKeeper` is declared
  // here, before the big `try` below whose `finally` is this function's
  // OUTER `finally`, so that `finally` can reach it; `removeLoginDir` is a
  // standalone closure (needs only `loginDir`, already in scope) called from
  // three places -- right after the worker call settles (below),
  // `runCancelCleanup` below, and the outer `finally` -- each a no-op once an
  // earlier one has already run.
  const loginDir = join(runDir, 'login');
  let loginKeeper: { stop(): Promise<void> } | undefined;
  // `rmSync`, not an async fs call, on a small, at most few-file directory:
  // negligible cost, and it keeps this cleanup a plain synchronous step
  // wherever it is called from.
  const removeLoginDir = (): void => {
    try {
      rmSync(loginDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(
        `[login-keeper] warning: could not remove ${loginDir}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  };

  // 4. Run preflight (if enabled) — gate BEFORE any clone/jail work is done.
  // This is the T27 diagnostic leg (host-setup remediation text + the Pi
  // harness version gate); bwrap ISOLATION itself is gated unconditionally
  // below (step 4b), independent of this flag (D14: required enforcement,
  // never bare-host).
  let piVersion: string | undefined;
  if (opts.preflight !== false) {
    logVerbose(verbose, 'running T27 host preflight (bwrap presence / live unshare-user / AppArmor userns)');
    const preflight = await runPreflight();
    if (!preflight.ok) return preflight;
    if (preflight.data.remediationNeeded) {
      return fail(
        'PREFLIGHT_FAILED',
        preflight.data.remediationText ?? 'Preflight failed: bwrap user namespace support is unavailable.',
        preflight.data,
      );
    }

    // Host git version gate — refuse-below 2.41 before any
    // clone/jail/worker work. Host delivery pins path attributes with
    // `--attr-source`, an option git added in 2.41; an older git would reject
    // it mid-delivery, so the run fails closed here with the found version.
    const gitGate = gateGitVersion(preflight.data.gitVersion);
    if (gitGate) {
      return fail('PREFLIGHT_FAILED', gitGate, preflight.data);
    }

    // Harness version gate (S3 ruling 7) — refuse-below/warn-above/fail-closed,
    // gated against the in-code PI_HARNESS_INFO constant (model-registry.ts).
    piVersion = preflight.data.piVersion;
    // Refuse a pi-family dispatch when pi is not installed (WK-0165) — the
    // preflight probe returns undefined and would otherwise silently skip the
    // gate and fail later at worker invocation.
    const presenceGate = gatePiPresence(model.family, piVersion);
    if (presenceGate) {
      return fail('PREFLIGHT_FAILED', presenceGate.message);
    }
    if (piVersion) {
      const versionGate = checkHarnessVersion(piVersion);
      if (versionGate.status === 'refuse') {
        return fail('PREFLIGHT_FAILED', versionGate.message);
      }
      if (versionGate.status === 'warn') {
        logVerbose(verbose, `version warning: ${versionGate.message}`);
      }
    }
  }

  // 4b. Isolation route (D6/D8 — mid_project_review_rulings.md rulings 7/8).
  // Boolean bwrap probe, no tier enum: mirrors agent-chassis, which has no
  // execution-tier enum (README.md:117-131). `enforced:false` bare-host
  // dispatch is retired (spec §11 D14) — if bwrap isn't available and working,
  // this refuses instead of falling back to an unenforced run. Provenance
  // records facts (`isolation: 'bwrap'` + the probe result), never a tier name.
  logVerbose(verbose, 'probing bwrap availability');
  const bwrapProbe = await probeBwrap();
  if (!bwrapProbe.available) {
    return fail(
      'NO_ISOLATION_ROUTE',
      bwrapProbe.bwrapVersion === null ? MISSING_BWRAP_TEXT : APPARMOR_REMEDIATION_TEXT,
      bwrapProbe,
    );
  }
  // capture.ts's CaptureOpts.isolationBackend is a plain string (unmodified
  // by D6 — capture.ts is out of scope for this slice); the fuller probe
  // facts (version/kernel/sysctl) are logged verbose-only since there is no
  // structured provenance field to carry them yet.
  logVerbose(verbose, `bwrap available: version=${bwrapProbe.bwrapVersion} kernel=${bwrapProbe.kernelVersion} usernsSysctl=${bwrapProbe.usernsSysctl}`);
  const isolationBackend = 'bwrap';

  // 6b. Derived review (WK-0294/WK-0295, DEC-0047 A3.3 + A4.1): copy the
  // host validation evidence and the implement response into this run dir,
  // already bound into the jail, so the reviewer reads them in both wiki
  // shapes. The merge gate reads only the host original.
  const stagedEvidence = await stageReviewEvidence({ dir, handoff, runDir });
  if (!stagedEvidence.ok) return stagedEvidence;

  // 6b-ii. Recover each kept clone of this handoff's earlier runs — before
  // 6c picks a salvage branch to resume from, so a clone a
  // failed salvage, an unconfirmed worker exit, a cut-short stop, or a dead
  // controller left behind gets one more chance to reach a salvage branch
  // (or be removed outright) instead of only waiting out the 24h orphan
  // sweep. Implement only; never fails this run (see `recoverKeptClones`'s
  // own doc).
  if (handoff.mode === 'implement') {
    await recoverKeptClones({
      dir,
      handoffId: handoff.id,
      thisRunId: runId,
      attrSha: admission.data.attrSha,
      writeScope: handoff.write_scope,
      verbose,
    });
  }

  // 6c. Salvage resume selection (implement only, same base_sha only) — runs
  // in the mother repo, before step 7 (so a matched resume's prompt carries
  // the paragraph below) and before the clone at step 9 (so an out-of-scope
  // salvage refuses before it costs a clone). The actual working-tree
  // restore happens later, after step 12e's pre-jail npm ci. When the
  // handoff's own salvage is absent, and it carries a `work_item`/`slice`,
  // `findCrossHandoffSalvageMatch` looks for a matching
  // salvage of an earlier handoff of the same work item and slice; the 6c
  // refusal below stays scoped to the handoff's own out-of-scope salvage
  // only — a cross-handoff candidate that fails the scope check is skipped
  // inside that lookup, never refused here.
  let resumedSalvage: SalvageMatch | null = null;
  const skippedSalvage: { entries: SalvageSkip[]; unparsedCount: number } = { entries: [], unparsedCount: 0 };
  if (handoff.mode === 'implement') {
    const ownSalvage = await findLatestMatchingSalvage({
      dir,
      handoffId: handoff.id,
      baseSha: admission.data.baseSha,
    });
    if (!ownSalvage.ok) return ownSalvage;
    skippedSalvage.entries.push(...ownSalvage.data.skipped);

    if (ownSalvage.data.match !== null) {
      const scopeCheck = await checkSalvageAgainstWriteScope({
        dir,
        baseSha: admission.data.baseSha,
        commit: ownSalvage.data.match.commit,
        writeScope: handoff.write_scope,
      });
      if (!scopeCheck.ok) return scopeCheck;
      if (scopeCheck.data.length > 0) {
        return fail(
          'PIPELINE_FAILED',
          `Salvage branch ${ownSalvage.data.match.branch} changes path(s) outside the current write_scope: ` +
            `${scopeCheck.data.join(', ')}. Start fresh (git branch -D ${ownSalvage.data.match.branch}, then ` +
            'dispatch again) or restore the write_scope the salvage was made under.',
          { branch: ownSalvage.data.match.branch, offendingPaths: scopeCheck.data, skippedSalvage },
        );
      }
      resumedSalvage = ownSalvage.data.match;
    } else if (handoff.work_item && handoff.slice) {
      const crossSalvage = await findCrossHandoffSalvageMatch({
        dir,
        excludeHandoffId: handoff.id,
        workItem: handoff.work_item,
        slice: handoff.slice,
        fixupContext: handoff.fixup_context,
        baseSha: admission.data.baseSha,
        writeScope: handoff.write_scope,
      });
      if (!crossSalvage.ok) return crossSalvage;
      skippedSalvage.entries.push(...crossSalvage.data.skipped);
      skippedSalvage.unparsedCount = crossSalvage.data.unparsedCount;
      if (crossSalvage.data.match !== null) {
        resumedSalvage = crossSalvage.data.match;
      }
    }
  }

  // 7. Assemble prompt — the worker is told RESOLVED mount paths (a
  // `host:<name>` entry expands here); the committed handoff keeps the
  // authored text.
  logVerbose(verbose, 'assembling worker prompt');
  const assembled = await assemblePrompt(
    { ...handoff, data_mounts: [...admission.data.dataMountPaths], export_mounts: [...admission.data.exportMountPaths] },
    dir,
    {
    family: model.family,
    ...(stagedEvidence.data !== null ? { reviewEvidence: stagedEvidence.data } : {}),
    ...(resumedSalvage !== null ? { resumedFrom: resumedSalvage.branch } : {}),
  });
  if (!assembled.ok) return assembled;

  // 7b. Context budget gate (§7.13) — runs post-assembly (not in admission.ts)
  // because it needs the real measured size; refuse with the measured size
  // rather than truncating silently.
  if (assembled.data.tokenEstimate > model.contextWindow) {
    return fail(
      'CONTEXT_BUDGET_EXCEEDED',
      `Assembled prompt for handoff ${handoff.id} is an estimated ${assembled.data.tokenEstimate} tokens, exceeding model "${opts.model}" on backend "${opts.backend}"'s context window of ${model.contextWindow} tokens.`,
      { tokenEstimate: assembled.data.tokenEstimate, contextWindow: model.contextWindow },
    );
  }

  // 8. Write prompt to run dir
  const promptPath = join(runDir, 'prompt.txt');
  try {
    await writeFile(promptPath, assembled.data.text, 'utf8');
  } catch (err) {
    return fail('PIPELINE_FAILED', `Failed to write prompt file: ${promptPath}`, err);
  }

  // 8b/8c. Wiki shape + wiki source commit (T25/D19; WK-0135) via the shared
  // probeWikiSource helper (WK-0152). Best-effort, as before: a failed probe
  // degrades to the fail-safe 'nested-private' shape (no wiki bind) and an
  // undefined wiki_commit rather than refusing the dispatch.
  const wikiSource = await probeWikiSource(dir);
  const wikiShape: WikiShape = wikiSource.ok ? wikiSource.data.shape : 'nested-private';
  let wikiCommit: string | undefined;
  if (wikiShape === 'tracked') {
    wikiCommit = admission.data.baseSha;
  } else if (wikiSource.ok && wikiSource.data.head !== null) {
    wikiCommit = wikiSource.data.head;
  } else {
    logVerbose(verbose, `warning: could not probe wiki source in ${dir}: ${wikiSource.ok ? 'no wiki HEAD' : wikiSource.message}`);
  }

  // 9. Clone (ephemeral full clone @ pinned base_sha, same-host ext4)
  logVerbose(verbose, `cloning mother repo at base_sha ${admission.data.baseSha}`);
  const cloneResult = await createClone({
    motherRepo: dir,
    runId,
    baseSha: admission.data.baseSha,
  });
  if (!cloneResult.ok) return cloneResult;
  const { clonePath } = cloneResult.data;

  // Cancel/settle cleanup shared by the controller's SIGTERM handler and the
  // outer `finally` below: stop the host-side tunnel forwarder, then scrub
  // the run-dir files it and the worker can carry a resolved value into. A
  // no-op until the forwarder is spawned; idempotent (the second call returns
  // the first call's promise, so nothing is signalled or rewritten twice).
  let forwarderChild: ChildProcess | null = null;
  let cancelCleanupPromise: Promise<void> | null = null;
  const runCancelCleanup = (): Promise<void> => {
    if (cancelCleanupPromise === null) {
      cancelCleanupPromise = (async (): Promise<void> => {
        // Stop the login keeper (so it cannot rewrite the copy
        // mid-teardown) and remove its folder before the forwarder stop/scrub
        // below -- belt + suspenders with the spawn `finally` and the outer
        // `finally`, each a no-op once an earlier one already ran.
        await loginKeeper?.stop();
        loginKeeper = undefined;
        removeLoginDir();
        const forwarder = forwarderChild;
        if (forwarder !== null && forwarder.pid !== undefined && forwarder.exitCode === null && forwarder.signalCode === null) {
          try {
            forwarder.kill('SIGTERM');
          } catch (err) {
            logVerbose(verbose, `warning: could not signal tunnel forwarder: ${err}`);
          }
          const exited = await waitForChildExit(forwarder, FORWARDER_EXIT_TIMEOUT_MS);
          if (!exited) {
            try {
              forwarder.kill('SIGKILL');
            } catch (err) {
              logVerbose(verbose, `warning: could not SIGKILL tunnel forwarder: ${err}`);
            }
            await waitForChildExit(forwarder, FORWARDER_EXIT_TIMEOUT_MS);
          }
        }
        const files = [
          join(runDir, 'forwarder.log'),
          join(runDir, 'tunnel-destinations.log'),
          join(runDir, 'provider-usage.jsonl'),
        ];
        for (const path of files) {
          const scrubbed = await scrubFileInPlace(path, ctx.secretValues);
          if (!scrubbed.ok) {
            process.stderr.write(`[secret-scrub] warning: could not scrub ${path}: ${scrubbed.error}\n`);
          }
        }
      })();
    }
    return cancelCleanupPromise;
  };

  // Set only on the `teardownExhausted` watchdog-kill path (via
  // `handleWatchdogKill`'s `markKeepClone` closure, or the same check inside
  // the cancel handle's own cleanup below) — a worker exit the group-teardown
  // fallback never confirmed, so removing the clone here could race with a
  // process that may still be writing to it. The outer `finally` skips
  // `removeClone` when this is true; the 24h orphan sweep (clone.ts's
  // `sweepOrphanClones`) removes it later instead.
  let keepClone = false;

  // Cancel/settle lifecycle state (CancelPhase above). `cancelPhase` starts
  // `before`; moves to `running` just before the worker spawn call, to `done`
  // once that call returns without a watchdog timeout, or to `salvaging` once
  // it returns WITH one (so a stop landing in the window before the watchdog
  // kill helper actually runs cannot latch `done` and lose the salvage).
  // `createdSkeletonPaths` moves here (from a `const` inside the `try` below)
  // so the cancel handle's cleanup can pass it to `salvageClone`; `clonePath`
  // is already in scope at this point. `lastSpawnResult` mirrors whatever the
  // worker spawn call last resolved, for the cleanup's own `teardownExhausted`
  // check. `watchdogSalvageReport` is set by `handleWatchdogKill` (via
  // `recordSalvageOutcome`) right before it returns, so a cancel that lands
  // mid-salvage reads the same outcome back out instead of starting a second
  // one.
  let cancelPhase: CancelPhase = 'before';
  let cancelStarted = false;
  let createdSkeletonPaths: string[] = [];
  let lastSpawnResult: SpawnResult | undefined;
  let watchdogSalvageReport: CancelCleanupReport | undefined;
  const abortController = new AbortController();
  let resolveWorkerSettled: () => void = () => {};
  const workerSettled = new Promise<void>((resolvePromise) => {
    resolveWorkerSettled = resolvePromise;
  });

  // Stops the login keeper from starting a NEW renewal -- never ends one
  // already running -- once the worker's own end is near: aborted by the
  // run's own cancel signal (immediately, and on every later abort), and by
  // a timer set right before the worker spawn call, `effectiveTimeoutMs`
  // later (the bound the worker's watchdog uses). Reason: the watcher's
  // headroom after the worker limit (`WATCH_HEADROOM_SECONDS`, wait.ts) budgets
  // salvage, not a renewal, and a `stop-run` waits `STOP_RUN_WAIT_MS` (60s,
  // stop-run.ts) from its own signal; a renewal still running at the
  // worker's end can push either bound by up to ~55s, and the watch then
  // returns the run still running, or `stop-run` reports that cancel
  // cleanup may still be running -- neither is a failure.
  const renewalGate = new AbortController();
  if (abortController.signal.aborted) {
    renewalGate.abort();
  } else {
    abortController.signal.addEventListener('abort', () => renewalGate.abort());
  }
  let renewalGateTimer: NodeJS.Timeout | undefined;

  // The cancel handle's own cleanup, by the phase `latch()` captured (or, when
  // no latch ever ran, the live `cancelPhase` at the moment `cleanup()` is
  // first called — the outer `finally`'s own call, after it has forced the
  // phase to `done`).
  const runCancelPhaseCleanup = async (phase: CancelPhase): Promise<CancelCleanupReport> => {
    if (phase === 'done') {
      await runCancelCleanup();
      return {};
    }
    if (phase === 'salvaging') {
      // The watchdog kill helper's own salvage is already running (or has
      // already run) inside the pipeline; never start a second one here.
      await runCancelCleanup();
      return watchdogSalvageReport ?? {};
    }
    // `before` or `running`: the worker was stopped before it finished.
    await workerSettled;
    await runCancelCleanup();
    if (lastSpawnResult?.teardownExhausted) {
      keepClone = true;
      process.stderr.write(
        `[salvage] ${handoff.id} ${runId}: failed: worker exit not confirmed; the clone was kept.\n`,
      );
      return { salvage_status: 'failed', salvage_branch: null, kept_clone: clonePath, worker_exit_confirmed: false };
    }
    const salvage = await salvageClone({
      dir,
      clonePath,
      baseSha: admission.data.baseSha,
      attrSha: admission.data.attrSha,
      writeScope: handoff.write_scope,
      skeletonPaths: createdSkeletonPaths,
      secretValues: ctx.secretValues,
      runDir,
      handoffId: handoff.id,
      runId,
      mode: handoff.mode,
    });
    if (salvage.status === 'failed') {
      // A failed salvage keeps the clone — never call `removeClone`
      // on it; the outer `finally`'s own `keepClone` check mirrors this.
      keepClone = true;
      return { salvage_status: salvage.status, salvage_branch: salvage.branch, kept_clone: clonePath };
    }
    await removeClone(clonePath).catch(() => undefined);
    return { salvage_status: salvage.status, salvage_branch: salvage.branch };
  };

  let capturedCancelPhase: CancelPhase | null = null;
  let cancelCleanupPhasePromise: Promise<CancelCleanupReport> | null = null;
  const cancelHandle: CancelHandle = {
    latch(): CancelPhase {
      if (capturedCancelPhase === null) {
        cancelStarted = true;
        capturedCancelPhase = cancelPhase;
        if (capturedCancelPhase === 'before' || capturedCancelPhase === 'running') {
          abortController.abort();
        }
      }
      return capturedCancelPhase;
    },
    cleanup(): Promise<CancelCleanupReport> {
      if (cancelCleanupPhasePromise === null) {
        cancelCleanupPhasePromise = runCancelPhaseCleanup(capturedCancelPhase ?? cancelPhase);
      }
      return cancelCleanupPhasePromise;
    },
  };

  // Shared plumbing closures for every salvage attempt from here
  // on — `handleWatchdogKill`'s own `opts.markKeepClone`/`setPhase`/
  // `recordSalvageOutcome` below are these same three, not re-declared
  // inline. `isLatchedDone` is its own closure, not a direct
  // `capturedCancelPhase === 'done'` comparison at the call site, because
  // TypeScript narrows that variable to `null` there (it only ever sees the
  // initial `let` assignment from its own control-flow analysis of
  // `runDispatchCore`'s body — the reassignment lives inside `latch()`,
  // a separate closure it does not trace through).
  const markKeepClone = (): void => {
    keepClone = true;
  };
  const setCancelPhase = (phase: CancelPhase): void => {
    cancelPhase = phase;
  };
  const recordSalvageOutcome = (report: CancelCleanupReport): void => {
    watchdogSalvageReport = report;
  };
  const isLatchedDone = (): boolean => capturedCancelPhase === 'done';

  try {
    // 9b. Pre-create skeleton for write_scope sparse binds — bwrap cannot
    // mkdir a new path under a ro-bound root (jail.ts's own module doc), so
    // every write_scope path must already exist on disk before buildBwrapPlan.
    const skeletonResult = await precreateWriteScopeSkeleton(handoff.write_scope, clonePath);
    if (!skeletonResult.ok) return skeletonResult;
    createdSkeletonPaths = skeletonResult.data;

    // 9c. Wiki mount-target skeleton for nested-private shape (WK-0149).
    await precreateWikiMountSkeleton(wikiShape, clonePath);

    // 9d. Mount guard — resolve the per-family write mount shape ONCE here
    // (not inline at step 12d below)
    // and refuse, before any worker starts, any mount whose realpath is the
    // clone root or touches `.git`. Runs after the skeleton steps above (so
    // every declared mount already exists on disk for `realpath` to
    // resolve) and before the plan is built, catching a tracked symlink
    // (e.g. `alias -> .`, `alias2 -> .git`) that the admission-time entry
    // rule (checkWriteScopeEntryShape, admission.ts) could only check
    // against the MOTHER repo, not the clone.
    const scopedWriteScope = familyWriteScope(model.family, handoff.write_scope, clonePath);
    const mountGuardCheck = await checkWriteScopeMountGuard(scopedWriteScope, clonePath);
    if (!mountGuardCheck.ok) return mountGuardCheck;

    // 10. Build the family-specific worker invocation (T33 family-aware
    // pipeline). Each branch below produces two family-agnostic outputs
    // consumed downstream: `execLines` (the bash line(s) appended to the
    // in-jail inner script at step 12c) and `bwrapInjectedFiles` (bwrap
    // `--file` materializations needed at plan-build time, step 12d).
    // `workerDir` (PI_CODING_AGENT_DIR) is Pi-only and also feeds step 12b's
    // worker env. Declared here (rather than `const` inside each branch) so
    // they survive into the later, family-agnostic steps without needing
    // per-callsite `model.family` re-narrowing.
    let workerDir = '';
    let execLines: string[] = [];
    let bwrapInjectedFiles: Array<{ content: string; dest: string; readOnly?: boolean }> = [];

    // WK-0125/DEC-0037: implement-mode constrained decoding. Read once here
    // (consumed by the codex/claude branches below) — Pi has no constrained-
    // decoding support and stays on the existing fenced-example prompt path
    // (DEC-0037 part 1), and advisory modes (code_review/redteam/research)
    // never get a schema flag at all (DEC-0037 part 2: the block stays
    // opportunistic there; forcing the whole response to be schema-only
    // JSON would conflict with wanting free review narrative). A missing/
    // unreadable schema file fails the pipeline rather than silently
    // dispatching without constrained decoding (fail loud) — the file is a
    // static, checked-in artifact that should always exist once WK-0125 has
    // shipped.
    let recoverySchemaContent: string | undefined;
    if (handoff.mode === 'implement' && model.family !== 'pi') {
      try {
        recoverySchemaContent = await readFile(RECOVERY_SCHEMA_PATH, 'utf8');
      } catch (err) {
        return fail('PIPELINE_FAILED', `Failed to read recovery block schema: ${RECOVERY_SCHEMA_PATH}`, err);
      }
    }

    if (model.family === 'pi') {
      // workerDir is a path INSIDE THE JAIL, not under clonePath: jail.ts's
      // S5 recipe mounts a fresh --tmpfs /tmp (step 4 of the §11 recipe) that
      // is always writable regardless of write_scope, unlike the rest of the
      // ro-bound clone. A clone-relative path here (the old S0 shape) would
      // put Pi's config dir outside write_scope and hit EROFS the moment Pi
      // tries to write auth.json/models.json, since S5 made the clone
      // read-only except for declared write_scope paths. The bwrap plan's
      // `injectedFiles` (D6 component 15) materializes models.json inside the
      // jail for the same reason this path is chosen here: the tmpfs does
      // not exist until bwrap itself mounts it, so nothing pre-jail can see
      // or populate it.
      workerDir = '/tmp/.pi-agent';

      // S5 T26: the worker's own baseUrl now points at the in-jail relay
      // loopback — the forwarder (started pre-jail, outside bwrap) is the only
      // process that actually reaches the real endpoint; the worker itself runs
      // under --unshare-net and can reach nothing but 127.0.0.1. This retires
      // the {{WIN_HOST}} template from models.json entirely; WIN_HOST is still
      // resolved below, but only to feed the tunnel's own targetUrl.
      // S6a fix (gate-2 bug, 2026-09-13): the loopback origin alone is not
      // enough — buildPiBaseUrl preserves model.baseUrl's own path (`/v1` for
      // Ollama, `/api/v1` for OpenRouter, per init-dispatch.ts's backends.json
      // README) so Pi's relative-to-baseUrl requests still land on the right
      // route once the forwarder puts the real host back.
      //
      // model.baseUrl is `string | null` (ResolvedModel, model-registry.ts),
      // but resolveModelFromConfig already refuses BAD_RECORD pre-spawn for
      // any pi-family backend with a null base_url, so this is guaranteed
      // non-null by this point — the check below only satisfies the type
      // checker (never pass a possibly-null value into buildPiBaseUrl's own
      // `new URL()` call).
      if (model.baseUrl === null) {
        return fail(
          'PIPELINE_FAILED',
          `Model "${opts.model}" on backend "${opts.backend}" resolved with family "pi" but no base_url.`,
        );
      }
      const piBaseUrl = buildPiBaseUrl(model.baseUrl);
      // adapters/pi.ts still expects the legacy ModelEntry shape; build one from the
      // resolved two-table model (S3 ruling 1) rather than widening the adapter's
      // facts-only interface (D10) for a single-slice-old type.
      const piModelEntry: ModelEntry = {
        provider: model.backend,
        modelId: model.modelId,
        displayName: `${model.slug} (${model.backend})`,
        baseUrl: piBaseUrl,
        api: 'openai-completions',
        // Pi's backend key never enters the jail.
        // A null apiKeyEnv makes buildModelsJson emit the literal
        // `placeholder` (adapters/pi.ts) and buildInvocation add no key
        // variable; the host-side forwarder supplies the real key instead.
        apiKeyEnv: null,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const invocation = buildInvocation(promptPath, piModelEntry, clonePath, workerDir);
      // Parity with the codex/claude branches below: exec by the
      // resolve-first absolute path, never bare `pi` — a bare-name exec
      // relies on the jail's inherited PATH, which points at symlink-farm
      // dirs (e.g. fnm multishell's /run/user/.../bin) that are never
      // mounted into the curated jail.
      if (toolchainResult.cliRealPath === null) {
        return fail('CLI_PATH_NOT_MOUNTABLE', 'Resolved pi CLI path is null; cannot exec by absolute path.');
      }
      execLines = [
        buildJailPathExport(toolchainResult, admission.data.runtimeEnvPaths),
        `exec ${[toolchainResult.cliRealPath, ...invocation.args].map(shQuote).join(' ')}`,
      ];
      const modelsJsonContent = model.requestParams
        ? JSON.stringify(buildModelsJson(piModelEntry, model.requestParams))
        : invocation.modelsJsonContent;
      bwrapInjectedFiles = [{ content: modelsJsonContent, dest: `${workerDir}/models.json` }];
    } else if (model.family === 'codex') {
      // codexOutputPath lives under the jail's writable /tmp tmpfs — same
      // EROFS reasoning as Pi's workerDir above applies here: codex itself
      // (running inside the jail) writes its `-o` mirror file, and `runDir`
      // (a host path outside the clone) is only ro-bound into the jail.
      // pipeline.ts never reads this file back (step 15 parses the captured
      // stdout instead — same event data, per adapters/codex.ts's own doc
      // comment), so its exact location only needs to be writable, not
      // host-visible.
      const codexOutputPath = '/tmp/codex-last-message.txt';
      // D2 ruling 2: bwrap's exact-file kernel binds (deriveExactFileMounts,
      // wired into the plan at step 12d below) are the real enforcement
      // boundary for implement mode now — `danger-full-access` disables
      // Codex's OWN sandbox so it doesn't double-restrict inside a jail
      // that already confines it. Advisory modes carry no write_scope at
      // all, so they keep Codex's own `read-only` sandbox as an extra layer.
      const sandbox = handoff.mode === 'implement' ? 'danger-full-access' as const : 'read-only' as const;
      // Built for shape/parity with the adapter's D10 contract (facts-only:
      // "adapters may not... build shell strings elsewhere"). The actual exec
      // line below is hand-built rather than `codexInvocation.args`, because
      // that array embeds the full prompt TEXT inline — accurate as a fact
      // report, but too large to splice verbatim into the generated bash
      // script. The prompt is read from `promptPath` at container runtime
      // instead, mirroring Pi's own `@promptFilePath` file-reference
      // convention (adapters/pi.ts's buildInvocation).
      buildCodexInvocation(assembled.data.text, model, clonePath, codexOutputPath, sandbox, opts.effort);
      // WK-0122: config-driven effort splice (distinct from the adapter call
      // above — both must reflect effort, per the WK's own scope note). The
      // step 3b gate already refused EFFORT_UNSUPPORTED when opts.effort is
      // set and model.effortMapping is absent, so effortMapping is guaranteed
      // present here whenever opts.effort is; the `&&` guard is defensive.
      const codexEffortSuffix =
        opts.effort && model.effortMapping
          ? ` ${buildEffortArgs(model.effortMapping, opts.effort).map(shQuote).join(' ')}`
          : '';
      // WK-0125/DEC-0037: implement-mode constrained decoding. Codex's
      // `--output-schema` takes a FILE PATH (verified: `codex exec --help`,
      // 2026-09-20 — "Path to a JSON Schema file describing the model's
      // final response shape"; live capture of a real `codex exec ...
      // --output-schema <path>` run confirmed the final agent_message is
      // schema-shaped JSON) — the injected in-jail path is passed directly,
      // no read-back needed (contrast the claude branch below).
      const codexSchemaSuffix =
        recoverySchemaContent !== undefined ? ` --output-schema ${shQuote(RECOVERY_SCHEMA_JAIL_PATH)}` : '';
      // WK-0174: exec by the resolve-first absolute path, never bare `codex`
      // — a bare-name exec relies on the jail's inherited PATH, which points
      // at symlink-farm dirs (e.g. fnm multishell's /run/user/.../bin) that
      // are never mounted into the curated jail (SRC-0013). Guarded here
      // even though the step-4 preflight/toolchain gate above already
      // refuses CLI_PATH_NOT_MOUNTABLE before this branch runs.
      if (toolchainResult.cliRealPath === null) {
        return fail('CLI_PATH_NOT_MOUNTABLE', 'Resolved codex CLI path is null; cannot exec by absolute path.');
      }
      execLines = [
        `PROMPT=$(cat ${shQuote(promptPath)})`,
        buildJailPathExport(toolchainResult, admission.data.runtimeEnvPaths),
        `exec ${shQuote(toolchainResult.cliRealPath)} exec "$PROMPT" --sandbox ${sandbox} --json -o ${shQuote(codexOutputPath)} --model ${shQuote(model.modelId)}${codexEffortSuffix}${codexSchemaSuffix}`,
      ];
      if (recoverySchemaContent !== undefined) {
        bwrapInjectedFiles = [{ content: recoverySchemaContent, dest: RECOVERY_SCHEMA_JAIL_PATH }];
      }
    } else {
      // Claude family (D2 ruling 2): a settings.json allow-list keyed off
      // write_scope (buildClaudeSettingsJson) replaces the old blanket
      // `acceptEdits` bypass — `--permission-mode default` makes that
      // allow-list the SOLE grant. Same file-read rationale as the codex
      // branch above for calling claude.ts's buildInvocation (shape/parity
      // only; the actual exec line is hand-built to read the prompt from
      // promptPath at container runtime).
      const claudeSettingsPath = '/tmp/.claude-settings/settings.json';
      // A derived review stages its evidence copies into the run dir (bound
      // read-only into the jail, outside the clone); grant `Read` on exactly
      // those two files so a reviewer can open them with its own tool. Every
      // other run passes an empty list.
      const readFiles = stagedEvidence.data === null ? [] : [stagedEvidence.data.evidencePath, stagedEvidence.data.responsePath];
      const claudeSettingsContent = buildClaudeSettingsJson(handoff.write_scope, clonePath, handoff.mode, readFiles);

      buildClaudeInvocation(assembled.data.text, model, clonePath, claudeSettingsPath, opts.effort);
      // WK-0122: config-driven effort splice, inserted BEFORE the `--`
      // terminator (same positional constraint as the adapter above — the
      // prompt must stay the last positional arg after `--`). Same
      // effortMapping-guaranteed-present reasoning as the codex branch.
      const claudeEffortSuffix =
        opts.effort && model.effortMapping
          ? ` ${buildEffortArgs(model.effortMapping, opts.effort).map(shQuote).join(' ')}`
          : '';
      // WK-0125/DEC-0037: implement-mode constrained decoding. Claude's
      // `--json-schema` takes the JSON SCHEMA TEXT INLINE, not a path
      // (verified: `claude --help`, 2026-09-20 — "JSON Schema for
      // structured output validation. Example: {...}"; confirmed against
      // agent-chassis's own `resolveAgentRoleResultSchemaJson()`, which
      // reads and returns file CONTENT — contrast codex's
      // `resolveAgentRoleResultSchemaPath()`, a bare path. Live capture of
      // a real `claude -p --json-schema '{...}'` run confirmed the `result`
      // field becomes schema-shaped JSON text). The schema is still
      // injected into the jail via `bwrapInjectedFiles` (mirrors the
      // settings.json pattern immediately below) and read into a shell var
      // at jail runtime with the same `$(cat ...)` convention already used
      // for `$PROMPT`, so the inline value never has to be re-embedded into
      // the generated bash script as a literal.
      const claudeSchemaSuffix = recoverySchemaContent !== undefined ? ' --json-schema "$SCHEMA"' : '';
      // WK-0174: exec by the resolve-first absolute path, never bare `claude`
      // — same PATH-independence rationale as the codex branch above.
      if (toolchainResult.cliRealPath === null) {
        return fail('CLI_PATH_NOT_MOUNTABLE', 'Resolved claude CLI path is null; cannot exec by absolute path.');
      }
      execLines = [
        `PROMPT=$(cat ${shQuote(promptPath)})`,
        ...(recoverySchemaContent !== undefined ? [`SCHEMA=$(cat ${shQuote(RECOVERY_SCHEMA_JAIL_PATH)})`] : []),
        buildJailPathExport(toolchainResult, admission.data.runtimeEnvPaths),
        `exec ${shQuote(toolchainResult.cliRealPath)} -p --output-format json --permission-mode default --settings ${shQuote(claudeSettingsPath)}${claudeSchemaSuffix} --model ${shQuote(model.modelId)}${claudeEffortSuffix} -- "$PROMPT"`,
      ];
      bwrapInjectedFiles = [{ content: claudeSettingsContent, dest: claudeSettingsPath }];
      if (recoverySchemaContent !== undefined) {
        bwrapInjectedFiles.push({ content: recoverySchemaContent, dest: RECOVERY_SCHEMA_JAIL_PATH });
      }
    }

    // 10b. Resolved tunnel target endpoint + allowlist (DEC-0011, WK-0104).
    // D6/D3: the orchestrator IS the Linux host now (no separate Windows host
    // whose loopback could be confused with the jail's own), so
    // `model.baseUrl` — including a same-host loopback like
    // `http://localhost:11434/v1` — is already the correct address to hand
    // the forwarder for Pi's origin-form routing. (Formerly resolved via a
    // WIN_HOST lookup on bwrap-wsl2 only; that tier and its lookup are
    // retired post-D3 — see the D6 dead-code deletion list.) codex/claude
    // backends resolve with `baseUrl: null` (their CLIs reach their SaaS
    // provider directly — s3 two-table config, repo-config.ts's BackendEntry)
    // — SaaS CLIs use proxy protocol (absolute-URI / CONNECT) exclusively,
    // never origin-form, so 'https://unused.local' is never dereferenced;
    // egress for those families is enforced entirely by `allowedHosts` below,
    // not by targetUrl.
    const resolvedTargetUrl = model.baseUrl ?? 'https://unused.local';
    const allowedHosts = buildAllowedHosts(model, credResult.data);

    // 11. Tunnel config (T26/D21) — the socket/relay/log all live under the
    // clone / run dir (never inside stage/land's view: they are
    // dispatch infrastructure, not worker output). web:true widens the
    // forwarder's own destination policy to the public internet plus the
    // run's granted set -- every other destination is resolved once and
    // refused when it resolves to a special-purpose address (tunnel.ts's
    // SPECIAL_PURPOSE_RANGES). Socket lives under the clone path (same
    // filesystem as everything else dispatch stages there).
    const tunnelSocketPath = join(clonePath, TUNNEL_SOCKET_NAME);
    const relayScriptPath = join(runDir, TUNNEL_RELAY_SCRIPT_NAME);
    const forwarderScriptPath = join(runDir, TUNNEL_FORWARDER_SCRIPT_NAME);
    const forwarderLogPath = join(runDir, 'forwarder.log');
    const tunnelDestinationsLogPath = join(runDir, 'tunnel-destinations.log');
    const tunnelConfig: TunnelConfig = {
      socketPath: tunnelSocketPath,
      targetUrl: resolvedTargetUrl,
      allowedHosts,
      webEnabled: handoff.web,
      relayPort: TUNNEL_RELAY_PORT,
      logPath: tunnelDestinationsLogPath,
    };
    // D6 component 14: forwarder/relay SCRIPT CONTENT (not the old bash-line
    // splice) — the forwarder is spawned directly pre-jail below; the relay
    // is started from inside the bwrap command wrapper.
    const { forwarderScript, relayScript } = buildTunnelScripts(tunnelConfig);
    try {
      await writeFile(forwarderScriptPath, forwarderScript, 'utf8');
      await writeFile(relayScriptPath, relayScript, 'utf8');
    } catch (err) {
      return fail('PIPELINE_FAILED', 'Failed to write tunnel forwarder/relay scripts.', err);
    }

    // Mother wiki path for the nested-private + redteam/research bind (T25/D19).
    const motherWikiPath = join(dir, 'wiki');

    // 12a. Backend fingerprint (S3 ruling 8) — best-effort, facts-only, never
    // gating. D6: its own small execBash round trip now; it no longer needs
    // to ride inside the worker's (now-deleted) generated execution script.
    const fingerprintLines = buildFingerprintFragment({ ...model, baseUrl: resolvedTargetUrl });
    const fingerprintExec = await execBash({ scriptContent: fingerprintLines.join('\n'), timeoutMs: 10_000 });
    const fingerprint = fingerprintExec.ok ? parseFingerprintOutput(fingerprintExec.data.stdout) : null;

    // 12b. Worker env (D6 component 9, WK-0298: env-policy's allowlist-minted,
    // deny-filtered host env as the base, credential/vars/proxy vars
    // layered on top — never the other way
    // around, so an operator's own ambient HTTP_PROXY can never silently
    // survive into the jail alongside kb's relay address). PI_* vars are
    // Pi-only (T33) — codex/claude have no equivalent config-dir/offline env
    // contract.
    const credentialEnvResult = await resolveCredentialEnv(credResult.data);
    if (!credentialEnvResult.ok) return credentialEnvResult;
    // The backend key leaves the jail for pi and
    // rides the host-side forwarder's spawn env instead. Granted profile
    // values stay; the value list below still includes the backend key, so
    // every kb-written surface still scrubs it if it ever appears. Other
    // families keep it in the jail env, covered by the scrubber.
    const backendApiKeyEnvName = credResult.data.backendApiKeyEnv;
    const backendApiKeyValue = backendApiKeyEnvName ? credentialEnvResult.data[backendApiKeyEnvName] : undefined;
    const workerCredentialEnv: Record<string, string> =
      model.family === 'pi' && backendApiKeyEnvName
        ? Object.fromEntries(
            Object.entries(credentialEnvResult.data).filter(([name]) => name !== backendApiKeyEnvName),
          )
        : credentialEnvResult.data;
    // 12b-i. Value list for the stdout/stderr scrubber, built at launch from
    // the exact resolved pairs the worker env injects — never from a
    // re-read that could disagree with what was actually exported — plus the
    // credential files just read. Built BEFORE the jail copy below (12b-ii),
    // so a credential file that is not JSON still refuses
    // CREDENTIAL_NOT_CONFIGURED here, naming the snapshot label only, rather
    // than reaching a `jailCopy` call on a value that never parsed.
    const secretValueListResult = buildSecretValueList({
      values: Object.entries(credentialEnvResult.data).map(([name, value]) => ({ name, value })),
      snapshots: credentialSnapshots,
    });
    if (!secretValueListResult.ok) return secretValueListResult;
    ctx.secretValues = secretValueListResult.data;
    // 12b-ii. Credential snapshots were read once already, at step 3d above.
    // The jail never gets those exact bytes: each family's
    // `LoginFileRule.jailCopy` (credentials.ts, adapters/claude.ts,
    // adapters/codex.ts) strips or replaces the login's renewal credential
    // first, so the copy written into `<runDir>/login/` (reached by a
    // `--symlink` from the login file's jail path, never `--ro-bind-data`,
    // and never bind-mounted from `$HOME`; the run dir is already bound
    // read-only into the jail at step 13a) carries nothing a worker could
    // renew with. The value list just built above still comes from the real
    // host bytes, so the real renewal credential is still scrubbed from
    // worker output. The keeper started below (step 13/14, login-keeper.ts)
    // rewrites this copy within a second of each host change, for as long
    // as the run is live -- and, for a file whose run authenticates with it
    // (`renewCliPath` below), starts the host's own CLI near that login's
    // end so the CLI renews it.
    const symlinks: Array<{ target: string; dest: string }> = [];
    const loginKeeperFiles: LoginKeeperFile[] = [];
    if (credentialFiles.length > 0) {
      try {
        await mkdir(loginDir, { recursive: true, mode: 0o700 });
        await chmod(loginDir, 0o700);
      } catch (err) {
        return fail('PIPELINE_FAILED', `Failed to create login dir: ${loginDir}`, err);
      }
    }
    for (let i = 0; i < credentialFiles.length; i += 1) {
      const file = credentialFiles[i]!;
      const snapshot = credentialSnapshots[i]!;
      const baseline = credentialBaselines[i]!;
      const bytesText = typeof snapshot.bytes === 'string' ? snapshot.bytes : snapshot.bytes.toString('utf8');
      const loginRule = LOGIN_RULE_BY_FAMILY[model.family];
      const content = loginRule ? JSON.stringify(loginRule.jailCopy(JSON.parse(bytesText))) : bytesText;
      const copyPath = join(loginDir, basename(file.path));
      try {
        await writeLoginCopyAtomic(copyPath, content);
      } catch (err) {
        return fail('PIPELINE_FAILED', `Failed to write login copy: ${copyPath}`, err);
      }
      symlinks.push({ target: copyPath, dest: file.path });
      if (loginRule) {
        // `renewCliPath` is set only when this run authenticates with this
        // login file (no api_key_env) -- a backend on an API key keeps the
        // copy step above but gets no renewal. The pipeline has already
        // refused a null `toolchainResult.cliRealPath` for claude/codex by
        // this point (step 10), so it is never null here.
        loginKeeperFiles.push({
          hostPath: file.path,
          copyPath,
          label: file.label,
          rule: loginRule,
          baseline,
          renewCliPath: model.apiKeyEnv === null ? (toolchainResult.cliRealPath ?? undefined) : undefined,
          baselineBytes: bytesText,
        });
      }
    }
    const proxyUrl = `http://127.0.0.1:${TUNNEL_RELAY_PORT}`;
    const baseWorkerEnv: Record<string, string> = {
      ...buildWorkerEnv({}),
      ...workerCredentialEnv,
      ...parseHandoffVarsEnv(handoff.vars),
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    const workerEnv: Record<string, string> = model.family === 'pi'
      ? { ...baseWorkerEnv, PI_CODING_AGENT_DIR: workerDir, PI_OFFLINE: '1' }
      : model.family === 'claude'
        ? { ...baseWorkerEnv, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
        : { ...baseWorkerEnv };

    // 12c. In-jail command wrapper: bring lo up (a fresh netns starts with it
    // down), start the relay, run `npm rebuild` under containment when a
    // lockfile is present (F12 fix, WK-0089: no `|| true` — `set -e` makes a
    // rebuild failure fail the whole command), then run the worker as a
    // TRACKED FOREGROUND CHILD, not `exec`'d (WK-0156 fix). `exec` used to
    // replace this shell with the worker, destroying the backgrounded
    // relay's PID/trap along with it — the relay then outlived the worker as
    // a host orphan (10+ observed across completed/failed runs). Backgrounding
    // the worker and `wait`ing on it explicitly lets an EXIT/TERM/INT trap
    // interrupt it promptly and kill both the worker and the relay — verified
    // empirically (2026-09-27, live bash + Node child_process spawn probes): a
    // plain synchronous foreground command is NOT reliably interruptible
    // mid-run by a trap while bash is blocked in its own implicit wait, but
    // `cmd & wait "$!"` is. `set -e` still makes the worker's own exit status
    // the script's own (the `wait` is the last command on both the success
    // and failure paths), so step 15's exit-code check below is unaffected;
    // the timeout path (spawn-isolated.ts's SIGTERM) now lands on the TERM
    // trap instead of the worker directly, which explicitly kills the worker
    // before the wrapper exits — confirmed via a live spawn() probe that the
    // parent still observes a clean terminal exit (code=143, signal=null)
    // with no surviving relay/worker processes. A worker that dies from an
    // unrelated raw signal (e.g. a crash) now surfaces as the equivalent
    // 128+N exit code rather than `spawnData.signal` — `succeeded`/`timedOut`
    // classification below is unaffected either way, only the diagnostic
    // stderr-tail.log write condition (step 15) gets marginally more
    // permissive (a strict improvement: more debugging info retained, never
    // less). execLines (built per-family at step 10 above) still ends with a
    // literal `exec <cmd>` line; the leading `exec ` is stripped here rather
    // than touching all three per-family branches.
    const lockfilePath = join(clonePath, 'package-lock.json');
    const hasLockfile = existsSync(lockfilePath);
    const innerScript = buildInnerScript({ execLines, relayScriptPath, tunnelSocketPath, hasLockfile });

    // 12d. Build the frozen bwrap plan (D6 ruling 7 components 1-4/15).
    // `bwrapInjectedFiles` is Pi's models.json or Claude's settings.json
    // (step 10 above) — empty for codex. `scopedWriteScope` (step 9d above)
    // is the per-family write mount shape — Pi's own shape is
    // unchanged (identity passthrough); the post-hoc scope check at step 17
    // below still verifies the delivered diff against the UNWIDENED
    // `handoff.write_scope`, so this override only narrows/reshapes the
    // PREVENTIVE bwrap mount, never the actual granted scope. `buildBwrapPlan`
    // itself now bakes in the `.env`/`.claude/` secret masks and the final
    // read-only `.git` bind (jail.ts's `buildJailPlanSteps`) — no post-step
    // layers them on afterward any more.
    const plan = buildBwrapPlan({
      clonePath,
      writeScope: scopedWriteScope,
      wikiShape,
      mode: handoff.mode,
      motherWikiPath,
      dataMounts: [
        ...admission.data.dataMountPaths.map((path) => ({ path, access: 'ro' as const })),
        ...admission.data.exportMountPaths.map((path) => ({ path, access: 'rw' as const })),
      ],
      unshareNet: true,
      tunnelSocketPath,
      relayScriptPath,
      toolchainPaths: toolchainResult.bindPaths,
      runtimeEnvPaths: admission.data.runtimeEnvPaths,
      runDirPath: runDir,
      command: ['bash', '-c', innerScript],
      env: workerEnv,
      injectedFiles: bwrapInjectedFiles,
      symlinks,
    });

    // 12e. Pre-jail: lockfile-gated `npm ci --ignore-scripts` (s5-rulings.md
    // ruling 2), direct spawn, no bwrap — best-effort, never gating (only the
    // IN-JAIL `npm rebuild` above became fail-loud per F12/WK-0089).
    if (hasLockfile) {
      logVerbose(verbose, 'running npm ci --ignore-scripts (pre-jail)');
      const npmCi = await spawnAndWait('npm', ['ci', '--ignore-scripts'], { cwd: clonePath });
      if (npmCi.code !== 0) {
        logVerbose(verbose, `warning: npm ci --ignore-scripts exited ${npmCi.code}: ${npmCi.stderr}`);
      }
    }

    // 12e-r. Restore the matched salvage's working tree onto the clone —
    // AFTER every host-side setup step that reads the clone (the pre-jail
    // npm ci just above) has already run against the trusted base tree, and
    // BEFORE the worker ever starts. `--attr-source` pins attributes to the
    // mother HEAD, never to a restored `.gitattributes`. The clone's index
    // and HEAD stay at the base; only the worktree changes.
    if (resumedSalvage !== null) {
      // classifyEntry decides by the entry's own trailing slash alone, never
      // by disk state (jail.ts), so this runs the same regardless of where
      // it falls relative to the restore below.
      const directoryEntries: string[] = [];
      for (const rel of handoff.write_scope) {
        const trimmed = rel.replace(/^\/+/, '').replace(/\/+$/, '');
        if (!trimmed) continue;
        const entryPath = join(clonePath, trimmed);
        if (classifyEntry(rel) !== 'file') {
          directoryEntries.push(entryPath);
        }
      }

      logVerbose(verbose, `restoring salvage branch ${resumedSalvage.branch} into the clone`);
      const restore = await spawnAndWait(
        'git',
        [...frozenGitArgs(admission.data.attrSha), 'restore', `--source=${resumedSalvage.commit}`, '--worktree', '--', '.'],
        { cwd: clonePath },
      );
      if (restore.code !== 0) {
        return fail(
          'PIPELINE_FAILED',
          `Failed to restore salvage branch ${resumedSalvage.branch} into the clone.`,
          restore,
        );
      }

      // `git restore` removes a directory once the salvage deleted its last
      // tracked file under it — re-create every write_scope entry classified
      // as a directory above (never a file entry: a deleted exact-file
      // entry must still refuse below) so the mount guard has something to
      // resolve.
      for (const entryPath of directoryEntries) {
        try {
          await mkdir(entryPath, { recursive: true });
        } catch (err) {
          return fail(
            'PIPELINE_FAILED',
            `Failed to re-create write_scope directory after salvage restore: ${entryPath}`,
            err,
          );
        }
      }

      // Re-run both clone-time guards over the restored tree: the mount
      // guard (step 9d ran it on the base tree only; bwrap resolves its
      // binds at spawn) and the secret-mask symlink check (createClone ran
      // it on the base tree only).
      const resumeMountGuard = await checkWriteScopeMountGuard(scopedWriteScope, clonePath);
      if (!resumeMountGuard.ok) {
        return fail(
          'STALE_WRITE_SCOPE',
          `${resumeMountGuard.message} (restored from salvage branch ${resumedSalvage.branch}.)`,
          resumeMountGuard.detail,
        );
      }
      const resumeMaskCheck = await checkMaskPathsNotSymlinks(clonePath);
      if (!resumeMaskCheck.ok) return resumeMaskCheck;
    }

    // 12f. Pre-jail: start the host-side tunnel forwarder (T26/D21) — the
    // only process in the whole run that ever touches a real network
    // interface for egress. Runs for the worker's lifetime; killed below.
    logVerbose(verbose, 'starting tunnel forwarder');
    // WK-0266 ruling 1/8: replaces the retired older per-run provenance
    // file — one JSON line per relayed response, written by the
    // forwarder's own tap (tunnel.ts).
    const providerUsagePath = join(runDir, 'provider-usage.jsonl');
    const forwarderLogFd = openSync(forwarderLogPath, 'a');
    // The forwarder is the one process outside
    // bwrap that can hold the pi backend key, so it is handed the key in its
    // OWN spawn env (buildForwarderEnv), never on argv and never inside the
    // generated script text. For every other family the key is undefined and
    // the name is deleted from the forwarder's env copy. `process.execPath`
    // replaces the bare `'node'` name (argv is otherwise unchanged) so the
    // forwarder runs under the same interpreter as this process regardless of
    // the jail's curated PATH.
    const forwarderApiKey = model.family === 'pi' ? backendApiKeyValue : undefined;
    const forwarder = spawn(
      process.execPath,
      [forwarderScriptPath, tunnelSocketPath, resolvedTargetUrl, handoff.web ? 'true' : 'false', tunnelDestinationsLogPath, JSON.stringify(allowedHosts), providerUsagePath],
      { stdio: ['ignore', forwarderLogFd, forwarderLogFd], env: buildForwarderEnv(process.env, forwarderApiKey) },
    );
    forwarderChild = forwarder;
    closeSync(forwarderLogFd);
    opts.registerCancelCleanup?.(cancelHandle);
    // A forwarder that cannot start must stop the
    // run before the worker spawns. Record the FIRST 'error' event (a spawn
    // failure, e.g. ENOENT) and, after the existing 300ms readiness wait,
    // fail closed when either that error or an early child exit is observed.
    // The outer `finally` still runs its cleanup closure, so no forwarder
    // or run-dir secret file is left behind.
    const forwarderStartErrors: Error[] = [];
    forwarder.on('error', (err) => {
      if (forwarderStartErrors.length === 0) forwarderStartErrors.push(err);
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    const forwarderStartError = forwarderStartErrors[0] ?? null;
    if (forwarderStartError !== null || forwarder.exitCode !== null || forwarder.signalCode !== null) {
      const reason =
        forwarderStartError !== null
          ? forwarderStartError.message
          : forwarder.exitCode !== null
            ? `exit code ${forwarder.exitCode}`
            : `signal ${forwarder.signalCode}`;
      return fail('PIPELINE_FAILED', `Tunnel forwarder failed to start: ${reason}`);
    }

    // 13/14. Spawn the jailed worker directly (D6 ruling 7 components 5-8).
    cancelPhase = 'running';
    let spawnData: SpawnResult;
    try {
      // Start the login keeper so the jail's login copy is
      // already current when the worker starts; it keeps rewriting it on a
      // timer (within a second of a host change) until `stop()` below stops
      // it, and -- for a file with `renewCliPath` -- starts the host's own
      // CLI near that login's end so the CLI renews it, gated off by
      // `renewalGate` (declared above) once the worker's own end is near.
      if (loginKeeperFiles.length > 0) {
        loginKeeper = await startLoginKeeper({
          files: loginKeeperFiles,
          secretValues: ctx.secretValues,
          logPath: join(runDir, 'login-keeper.log'),
          noNewRenewals: renewalGate.signal,
        });
      }
      // Set right before the worker spawn call, `effectiveTimeoutMs` later
      // (the same bound the worker's watchdog uses) -- cleared in the
      // `finally` below.
      renewalGateTimer = setTimeout(() => renewalGate.abort(), effectiveTimeoutMs);
      logVerbose(verbose, `invoking ${canonicalModel} via bwrap+pi`);
      const spawnResult = await spawnIsolated(plan, {
        timeoutMs: effectiveTimeoutMs,
        stdoutLogPath: join(runDir, 'worker-output.log'),
        secretValues: ctx.secretValues,
        groupTeardown: { killGraceMs: WORKER_KILL_GRACE_MS },
        signal: abortController.signal,
      });
      if (!spawnResult.ok) {
        cancelPhase = 'done';
        resolveWorkerSettled();
        return spawnResult;
      }
      spawnData = spawnResult.data;
      lastSpawnResult = spawnData;
    } finally {
      // Stop the host-side forwarder here -- nothing else reaps it, since it
      // runs outside bwrap and --die-with-parent doesn't reach it. Clear the
      // renewal-gate timer and abort the gate unconditionally (belt +
      // suspenders: the cancel-signal listener above already aborts it on
      // every cancel path; this covers the spawn's own failure and the
      // normal finish, both of which return/fall through this `finally`).
      // The login keeper itself is stopped below, right after `cancelPhase`
      // settles and `resolveWorkerSettled()` runs -- not here, where a
      // renewal that `stop()` must wait for (up to ~55s) would sit between
      // `cancelPhase`'s assignment and the `cancelStarted` check just past
      // this block, turning a finished worker into "Worker stopped before
      // it finished" for a cancel landing in that window.
      if (renewalGateTimer !== undefined) {
        clearTimeout(renewalGateTimer);
        renewalGateTimer = undefined;
      }
      renewalGate.abort();
      forwarder.kill();
    }
    // The spawn call has returned without going through the early-failure
    // return above: `done` unless the watchdog fired, in which case
    // `salvaging` (so a stop in the window before the kill helper below
    // actually runs — the forwarder wait, the export-mount scan, the
    // worker-output.log read — cannot latch `done` and lose the salvage).
    // Set right after the `finally` above, whose only remaining work
    // (`forwarder.kill()`, the timer clear, the gate abort) is synchronous —
    // so this still runs in the same synchronous stretch as `spawnIsolated`'s
    // own resolution that the old placement (inside the `try`) relied on.
    cancelPhase = spawnData.timedOut ? 'salvaging' : 'done';
    resolveWorkerSettled();
    // Stop the login keeper (it must not rewrite the copy once the worker
    // that reads it is gone) and remove its run-dir folder -- belt +
    // suspenders with `runCancelCleanup` and the outer `finally` below, each
    // a no-op once an earlier one already ran. Moved here, after
    // `cancelPhase` has already settled, because `stop()` now waits out a
    // renewal already running (up to ~55s): the outer `finally` is the
    // backstop for every early return, the spawn's own failure included. A
    // cancel that lands in phase `done`/`salvaging` while this waits is
    // bounded by the cancel handler's own `CANCEL_CLEANUP_TIMEOUT_MS` (15s),
    // after which the controller exits: the detached renewal CLI finishes on
    // its own, leaving its temp folders and lock behind (the lock then goes
    // stale once its pid is gone).
    await loginKeeper?.stop();
    loginKeeper = undefined;
    removeLoginDir();

    // A cancel landed before or while the worker was running (`cancelStarted`
    // set by the handle's `latch()`), or the spawn result itself reports
    // `stopped` (the signal aborted while `spawnIsolated` was running it) —
    // either way the worker did not finish on its own. Never reach the
    // export-mount scan, delivery or capture.
    if (cancelStarted || spawnData.stopped) {
      return fail('PIPELINE_FAILED', 'Worker stopped before it finished.');
    }

    // The shared salvage-end context for every run end from here
    // through the delivery outcome below — every such end salvages the
    // clone unless `spawnData.teardownExhausted` or a cancel has
    // already latched `done` (both checked inside `salvageAtRunEnd`/
    // `salvageFailedRunEnd` themselves).
    const salvageEndCtx: SalvageEndCtx = {
      dir,
      clonePath,
      baseSha: admission.data.baseSha,
      attrSha: admission.data.attrSha,
      handoff,
      createdSkeletonPaths,
      secretValues: ctx.secretValues,
      runDir,
      runId,
      spawnData,
      isLatchedDone,
      markKeepClone,
      setPhase: setCancelPhase,
      recordSalvageOutcome,
    };

    // Hoisted out of the try/catch below (a throw in that
    // block becomes a `fail()` result, so every binding the capture step and
    // the final `return ok(...)` still need must survive past the try's own
    // scope). The non-null-asserted ones are unconditionally assigned before
    // the try can complete normally — the three-way parse branch assigns
    // workerOutcome/workerUsage/lastAssistantText/stopReason/compaction/
    // accumulatedText in every leg, mountWrites and recoveryEvidence are each
    // assigned once right after the step that produces them, and delivery is
    // assigned in every leg of the implement/advisory branch.
    let mountWrites!: Array<{ mountPath: string; files: string[] }>;
    let deniedDestinations: ParsedDeniedDestinations | undefined;
    let workerOutcome!: string;
    let workerUsage!: WorkerUsageDetail;
    let lastAssistantText!: string;
    let compaction = { total: 0, succeeded: 0, failed: 0 };
    // WK-0187 fix-up (HO-0066 F1): `stopReason` is on all three adapters'
    // result shapes; `accumulatedText` (the whole-transcript backstop signal)
    // is pi-only — codex/claude have no equivalent field, so it stays
    // undefined for those families (capture.ts's `deriveVerdict` skips the
    // backstop entirely when absent, not just when empty).
    let stopReason: string | undefined;
    let accumulatedText: string | undefined;
    // Claude-only: the distinct models the CLI's own result line reports it
    // ran (adapters/claude.ts's canonicalModels) -- undefined for pi/codex,
    // which leaves capture.ts's rate-lookup id unchanged (the configured
    // model_id).
    let claudeReportedModels: string[] | undefined;
    let recoveryEvidence!: RecoveryBlockEvidence;
    let inferenceProvider: string | undefined;
    let providerCostCoverage: ProviderCostCoverage | undefined;
    let delivery!: DeliveryOutcome;
    // Set only when `delivery` ends up `conflict` — the
    // conflict outcome stays `ok`, so this rides on `DispatchResult2.salvage`
    // rather than a `fail()` detail.
    let conflictSalvage: DispatchResult2['salvage'];

    try {
    // WK-0266 ruling 3/Resolutions row 17: wait for the forwarder to actually
    // exit (bounded — FORWARDER_EXIT_TIMEOUT_MS) BEFORE reading
    // provider-usage.jsonl, since its SIGTERM handler flushes a record for
    // every still-open response before exiting. `kill()` alone (above) does
    // not wait; reading immediately after it risked a race where that flush
    // lands after the read, silently undercounting n.
    const forwarderExited = await waitForChildExit(forwarder, FORWARDER_EXIT_TIMEOUT_MS);

    // 19b. Export-mount scan: host-side,
    // deterministic walk of every export_mount path — never a worker
    // self-report. Runs here, as soon as the worker and its forwarder have
    // exited and BEFORE the exit-code check below, so a worker that writes a
    // granted value to a mount and then fails is still caught. A hit, an
    // over-cap mount, or a scan error fails the run with `DELIVERY_FAILED`.
    logVerbose(verbose, 'scanning export_mounts for granted values');
    // A failed export-mount scan signals a leaked value or an over-cap
    // overflow — nothing more is copied out of this run, but the clone's
    // OTHER changes (everything inside write_scope) still salvage below
    // same as every other end past this point.
    const mountScan = await collectMountWrites([...admission.data.exportMountPaths], runStartTime, ctx.secretValues);
    if (!mountScan.ok) return await salvageFailedRunEnd(mountScan, salvageEndCtx);
    // One result per mount, in input order — relabel each with its AUTHORED
    // entry, so the committed response's "## Mount Writes" headings carry
    // `host:<name>` text and never the resolved host path. The capture
    // formatter only prints these strings; nothing else changes.
    mountWrites = mountScan.data.map((entry, index) => ({
      mountPath: handoff.export_mounts[index] ?? entry.mountPath,
      files: entry.files,
    }));

    // Denied-destination summary, read beside the export-mount scan above:
    // the host-side destination log the forwarder wrote for the whole run.
    // A missing log means no denied destination was ever attempted; any
    // other read error is logged and the run goes on with no list -- this
    // is diagnostic surfacing only and must never fail the run.
    try {
      const destinationsLogText = await readFile(tunnelDestinationsLogPath, 'utf8');
      deniedDestinations = parseDeniedDestinations(destinationsLogText);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        logVerbose(verbose, `warning: could not read tunnel-destinations.log: ${err}`);
      }
    }

    // Exit/signal interpretation (D6 ruling 7 component 8; chassis
    // deriveTerminalStatus: `code === 0 && !signal` -> succeeded — native
    // Linux's `.signal` is authoritative, no classifySignalExit guessing).
    // WK-0156: `spawnData` now reflects the wrapper script's own exit (it no
    // longer `exec`s into the worker — see step 12c above), so a worker that
    // dies from a raw signal on its own (unrelated to the timeout path,
    // which is still exercised via `spawnData.timedOut` below, independent
    // of code/signal) surfaces as a 128+N exit code rather than a populated
    // `signal` field. `succeeded` and the timeout branch are unaffected
    // either way; only the diagnostic message text below shifts.
    const succeeded = spawnData.exitCode === 0 && spawnData.signal === null;
    if (!succeeded && !spawnData.timedOut) {
      // WK-0136: persist the captured stderr tail to the run bundle on a
      // non-zero worker exit — best-effort; a write failure here must not
      // mask the real pipeline failure being returned below.
      if (spawnData.exitCode !== null && spawnData.exitCode !== 0 && spawnData.stderr.length > 0) {
        try {
          await writeFile(join(runDir, 'stderr-tail.log'), spawnData.stderr, 'utf8');
        } catch (err) {
          logVerbose(verbose, `warning: could not write stderr-tail.log: ${err}`);
        }
      }
      // Salvage the clone before it is removed — this is the
      // observed loss case the slice names (the worker edited files, then
      // exited non-zero, and the clone used to be removed with no record).
      return await salvageFailedRunEnd(
        fail('PIPELINE_FAILED', `Worker exited with code ${spawnData.exitCode} (signal=${spawnData.signal}).`, spawnData),
        salvageEndCtx,
      );
    }

    // 15. Parse worker output (timedOut = watchdog fired). For Pi, recoverable
    // only if Pi wrote agent_end before the kill — the pi#4303 post-completion
    // flavor; the codex/claude adapters report no equivalent "already
    // finished" signal, so a timeout there is always a hard failure. The
    // stdout capture file is still named worker-output.log for every family
    // (spawnIsolated's stdoutLogPath, wired at step 13/14 above) — only the
    // parser consulted below differs.
    //
    // WK-0260: every watchdog-timeout `fail()` below attaches
    // `configured_limit_seconds: effectiveTimeoutSeconds` onto its `detail` payload
    // — dispatch-controller-entry.ts's `deriveTerminalFields` duck-types that
    // field back out (mirroring `error_detail`/`extractStderrTail`) to tell a
    // watchdog kill apart from any other failure and to compute the
    // run-record kill diagnostics (AC4).
    const piOutputLogPath = join(runDir, 'worker-output.log');
    let piOutputContent: string;
    try {
      piOutputContent = await readFile(piOutputLogPath, 'utf8');
    } catch (err) {
      // An I/O fault reading the pipeline's own capture file,
      // not a worker-timeout path — but the clone's own edits still
      // salvage below, same as every other end past the spawn call.
      return await salvageFailedRunEnd(
        fail('PIPELINE_FAILED', `Failed to read worker-output.log: ${piOutputLogPath}`, err),
        salvageEndCtx,
      );
    }

    // Shared fields for every `handleWatchdogKill` call below —
    // only `siteDetail` (and, for one pi site, `noParseableOutput`) differ
    // per site.
    const watchdogKillOpts = {
      spawnData,
      dir,
      clonePath,
      baseSha: admission.data.baseSha,
      attrSha: admission.data.attrSha,
      handoff,
      createdSkeletonPaths,
      secretValues: ctx.secretValues,
      runDir,
      runId,
      effectiveTimeoutSeconds,
      timeoutLimitSource,
      markKeepClone,
      setPhase: setCancelPhase,
      recordSalvageOutcome,
    };

    if (model.family === 'pi') {
      const piParsed = parsePiOutput(piOutputContent);
      if (!piParsed.ok) {
        if (spawnData.timedOut) {
          return await handleWatchdogKill({ ...watchdogKillOpts, siteDetail: { ...spawnData }, noParseableOutput: true });
        }
        return await salvageFailedRunEnd(piParsed, salvageEndCtx);
      }

      if (spawnData.timedOut && !piParsed.data.hasAgentEnd) {
        return await handleWatchdogKill({
          ...watchdogKillOpts,
          siteDetail: { timedOut: true, piOutcome: piParsed.data.outcome },
        });
      }

      // The agent_end signal was seen, so the watchdog reaped pi after it had
      // already finished (the pi#4303 post-completion flavor) — ordinarily
      // recoverable. But when the spawn result carries `teardownExhausted`,
      // the worker's own exit was never confirmed, only bwrap's — staging a
      // clone a process may still be writing to is exactly the case
      // `teardownExhausted` exists to stop, so this does not continue to
      // delivery either; it is a kill too.
      if (spawnData.timedOut && spawnData.teardownExhausted) {
        return await handleWatchdogKill({
          ...watchdogKillOpts,
          siteDetail: { timedOut: true, piOutcome: piParsed.data.outcome },
        });
      }

      if (spawnData.timedOut) {
        logVerbose(verbose, 'watchdog reaped pi after completion (pi#4303 flavor)');
        // Recoverable, not a kill: this run continues to delivery, so a stop
        // from here on is the same as any other stop after the worker call
        // has settled.
        cancelPhase = 'done';
      }
      logVerbose(verbose, `pi outcome: ${piParsed.data.outcome}`);

      workerOutcome = piParsed.data.outcome;
      // WK-0123 (DEC-0009 capture-first ruling): pi.ts now parses the
      // per-field split when the stream carries it (real Pi/OpenRouter
      // captures do); a stream that genuinely lacks it reports null fields
      // here, and capture.ts's computeEstCostUsd falls back to a bounded
      // floor–ceiling range in that case rather than inventing one.
      workerUsage = {
        inputTokens: piParsed.data.usage.inputTokens,
        outputTokens: piParsed.data.usage.outputTokens,
        cacheReadTokens: piParsed.data.usage.cacheReadTokens,
        cacheWriteTokens: piParsed.data.usage.cacheWriteTokens,
        reasoningTokens: piParsed.data.usage.reasoningTokens,
        totalTokens: piParsed.data.usage.totalTokens,
        // Overridden unconditionally below (step 15c) from the forwarder's
        // provider-usage tap — the one source of a billed amount for this
        // family; Pi's own per-turn usage.cost is never read.
        costUsd: null,
      };
      lastAssistantText = piParsed.data.lastAssistantText;
      compaction = piParsed.data.compaction;
      stopReason = piParsed.data.stopReason;
      accumulatedText = piParsed.data.accumulatedText;
    } else if (model.family === 'codex') {
      if (spawnData.timedOut) {
        return await handleWatchdogKill({ ...watchdogKillOpts, siteDetail: { ...spawnData } });
      }
      const codexParsed = parseCodexOutput(piOutputContent);
      if (!codexParsed.ok) return await salvageFailedRunEnd(codexParsed, salvageEndCtx);
      logVerbose(verbose, `codex outcome: ${codexParsed.data.outcome}`);

      workerOutcome = codexParsed.data.outcome;
      // One normalizer, one mapping function (item 2/3) — no hand-rolled
      // cache-subtraction arithmetic here.
      workerUsage = mapCodexUsageToWorkerUsageDetail(codexParsed.data.usage);
      lastAssistantText = codexParsed.data.lastAssistantText;
      stopReason = codexParsed.data.stopReason;
    } else {
      if (spawnData.timedOut) {
        return await handleWatchdogKill({ ...watchdogKillOpts, siteDetail: { ...spawnData } });
      }
      const claudeParsed = parseClaudeOutput(piOutputContent);
      if (!claudeParsed.ok) return await salvageFailedRunEnd(claudeParsed, salvageEndCtx);
      logVerbose(verbose, `claude outcome: ${claudeParsed.data.outcome}`);

      workerOutcome = claudeParsed.data.outcome;
      // One normalizer (item 2/4): Claude's own input count already excludes
      // cache (includesCache: false), so this is a disjointness passthrough,
      // not a subtraction — kept on the same function as Codex's so neither
      // family hand-rolls its own arithmetic.
      {
        const normalized = normalizeRawTokenCounts(
          {
            inputTokens: claudeParsed.data.usage.inputTokens,
            cacheReadTokens: claudeParsed.data.usage.cacheReadInputTokens,
            cacheWriteTokens: claudeParsed.data.usage.cacheCreationInputTokens,
            cacheWrite1hTokens: claudeParsed.data.usage.cacheCreationEphemeral1hInputTokens,
            outputTokens: claudeParsed.data.usage.outputTokens,
            reasoningTokens: claudeParsed.data.usage.thinkingTokens,
          },
          false,
        );
        workerUsage = {
          ...normalized,
          totalTokens:
            (normalized.inputTokens ?? 0) +
            (normalized.cacheReadTokens ?? 0) +
            (normalized.cacheWriteTokens ?? 0) +
            (normalized.outputTokens ?? 0),
          // Claude's CLI reports no bill, only its own `total_cost_usd`
          // list-price estimate (never read — adapters/claude.ts module
          // doc); capture.ts's resolveCostUsd reports `not_reported` (or
          // `seat_billing`), never an evidenced zero.
          costUsd: null,
        };
      }
      lastAssistantText = claudeParsed.data.lastAssistantText;
      stopReason = claudeParsed.data.stopReason;
      claudeReportedModels = claudeParsed.data.canonicalModels;
    }

    // 15b. Extract the kb-dispatch-recovery.v1 recovery block (D1 ruling 1,
    // mid_project_review_rulings.md; V4 note 3 role asymmetry). Transport is
    // the worker's own terminal LLM output (assemble.ts's prompt contract
    // instructs every mode, including `research`, to emit it — WK-0145/
    // WK-0146) — no file artifact, no `.dispatch-out/`. Extraction is
    // attempted for every mode; a missing/malformed block still yields an
    // evidence envelope with `valid: false` and diagnostics rather than
    // throwing. Extraction never gates the pipeline by itself; V4 note 3's
    // role asymmetry (implement: evidence only; code_review/redteam: the
    // block drives mechanical merge gating; research: evidence only, same
    // as implement) is enforced downstream in capture.ts's `deriveVerdict`,
    // not here.
    recoveryEvidence = extractRecoveryBlock(lastAssistantText);
    if (!recoveryEvidence.valid) {
      logVerbose(verbose, `recovery block invalid: ${recoveryEvidence.diagnostics.map((d) => d.code).join(', ')}`);
    }

    // 15c. Read provider-usage.jsonl (forwarder tap; WK-0266 rulings 1, 3, 6,
    // 8 — the sole source now that the older per-run provenance file is
    // retired). Scoped to the `pi` family only: codex/claude traffic is
    // CONNECT-tunnelled TLS, so the forwarder's plain-HTTP tap never
    // produces a record for it (WK-0266 Scope "Out") — their own
    // adapter-reported `costUsd` (set at step 15 above) is left untouched,
    // and no `provider_cost_coverage` row renders for them (capture.ts's
    // `formatProviderCostCoverage` omits it when `providerCostCoverage` is
    // undefined).
    if (model.family === 'pi') {
      const providerUsageRecords = await readProviderUsageFile(providerUsagePath, !forwarderExited, verbose);
      const summary = summarizeProviderUsage(providerUsageRecords);
      inferenceProvider = summary.inferenceProvider;
      providerCostCoverage = summary.coverage;
      // Ruling 3: Pi's own usage.cost is never used as cost_usd — the
      // forwarder's all-or-nothing billed sum (summarizeProviderUsage above)
      // replaces whatever parsePiOutput reported at step 15.
      workerUsage.costUsd = summary.coverage.costUsd;
      logVerbose(
        verbose,
        `inference provider: ${inferenceProvider}; provider_cost_coverage ${summary.coverage.k}/${summary.coverage.n}`,
      );
    }

    // 16. Stage -> check -> land (implement) / advisory mutation check
    // (S6a T30). Advisory-mode file mutations are still discarded with a
    // warning, exactly as the execution gate item requires. Only `implement` mode lands a
    // scope-checked commit; code_review/redteam/research are advisory —
    // their §6 envelope grants no write authority at all (their
    // assemble.ts framings each instruct "do not modify any files"), and
    // the worker's own findings/review ARE the deliverable, captured below
    // as the response doc rather than a git delta. The worker's own
    // `.pi-agent/` config dir lives under the jail's /tmp tmpfs (never under
    // clonePath any more), so it never appears in either branch's view below
    // — no infra-prefix filtering is needed here (the old per-path filter is
    // now moot since the directory never touches the clone).
    if (handoff.mode === 'implement') {
      // One staged tree, checked once, landed exactly. The stage script
      // seeds a temp index from `base_sha`, stages the clone's
      // full delta with `--attr-source=<mother HEAD>`, and writes the raw NUL
      // listing plus the ignored-in-scope list into a temp dir that
      // `runStageScript` removes in a `finally`. `attrSha` is the admission
      // HEAD, never a chained `base_ref` (which can be an unreviewed
      // `dispatch/` commit). `runStageScript` then streams every staged blob
      // through `createSecretMatcher` host-side; only var NAMES cross back
      // (`StageResult.secretNames`), never a value. A non-zero stage exit
      // fails closed BEFORE any parse, so a stage that printed TREE and then
      // failed never reaches check or land.
      logVerbose(verbose, 'staging changes in the clone');
      const stageRun = await runStageScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        writeScope: handoff.write_scope,
        skeletonPaths: createdSkeletonPaths,
        secretValues: ctx.secretValues,
      });
      if (!stageRun.ok) {
        return await salvageFailedRunEnd(fail('DELIVERY_FAILED', stageRun.message), salvageEndCtx);
      }
      const stage = stageRun.stage;
      const ignoredFiles = stage.ignoredFiles.length > 0 ? stage.ignoredFiles : undefined;

      // 17. Check the ONE staged tree, in order: NO_DELTA -> gitlinks ->
      // write_scope over every listed path -> value-scan verdict. Refusals
      // are DATA (a DeliveryOutcome variant), not a DispatchResult failure;
      // the pipeline ran correctly. A gitlink on either side is an escape
      // hatch around the write_scope check (a nested repo's own contents are
      // not paths of this tree), so it is refused before the scope check.
      // `writeQuarantineDiff` below is the one extra exec a refusal runs:
      // a tree-to-tree `git diff --no-renames BASE_SHA TREE`, capped at
      // MAX_BUFFER_BYTES; an over-cap or failed diff is DELIVERY_FAILED and
      // names no content.
      const verdict = classifyStage(stage, handoff.write_scope);
      if (verdict.kind === 'no_delta') {
        delivery = ignoredFiles ? { status: 'no_delta', ignoredFiles } : { status: 'no_delta' };
      } else if (verdict.kind !== 'clean') {
        // Every refusal writes its quarantine diff before it names the
        // offending paths or values (the diff is the evidence a reviewer
        // reads; it names those paths itself).
        const quarantine = await writeQuarantineDiff({
          secretValues: ctx.secretValues,
          runDir,
          clonePath,
          baseSha: admission.data.baseSha,
          attrSha: admission.data.attrSha,
          tree: stage.tree,
        });
        if (!quarantine.ok) return await salvageFailedRunEnd(quarantine, salvageEndCtx);
        if (verdict.kind === 'gitlink') {
          logVerbose(verbose, `refused: gitlink path(s) ${verdict.offendingPaths.join(', ')}`);
          delivery = { status: 'refused_out_of_scope', offendingPaths: verdict.offendingPaths, quarantinePath: quarantine.data };
        } else if (verdict.kind === 'out_of_scope') {
          logVerbose(verbose, `refused: out-of-scope paths ${verdict.offendingPaths.join(', ')}`);
          delivery = { status: 'refused_out_of_scope', offendingPaths: verdict.offendingPaths, quarantinePath: quarantine.data };
        } else {
          logVerbose(verbose, `refused: granted credential value(s) found in diff: ${verdict.names.join(', ')}`);
          delivery = { status: 'secret_in_diff', names: verdict.names, quarantinePath: quarantine.data };
        }
      } else {
        // 18. Land exactly the checked tree.
        logVerbose(verbose, 'landing the checked tree');
        const landScript = buildLandScript({
          clonePath,
          motherRepoWsl: dir,
          handoffId: handoff.id,
          baseSha: admission.data.baseSha,
          attrSha: admission.data.attrSha,
          tree: stage.tree,
        });
        const landLimitMs = DELIVERY_STEP_TIMEOUT_SECONDS * 1000;
        const landExec = await execBash({
          scriptContent: landScript.scriptContent,
          timeoutMs: landLimitMs,
        });
        if (!landExec.ok) return await salvageFailedRunEnd(landExec, salvageEndCtx);
        if (landExec.data.exitCode !== 0) {
          return await salvageFailedRunEnd(
            fail('DELIVERY_FAILED', describeExecStepFailure('Land', landLimitMs, landExec.data), landExec.data),
            salvageEndCtx,
          );
        }
        // 19. Parse land output — the land script prints exactly one line.
        const land = parseLandOutput(landExec.data.stdout);
        if (!land.ok) {
          return await salvageFailedRunEnd(fail('DELIVERY_FAILED', land.message), salvageEndCtx);
        }
        if (land.outcome.status === 'delivered') {
          delivery = {
            status: 'delivered',
            branch: `dispatch/${handoff.id}`,
            commitSha: land.outcome.commitSha,
            changedFiles: stage.changedFiles,
            ...(ignoredFiles ? { ignoredFiles } : {}),
          };
        } else if (land.outcome.status === 'idempotent') {
          delivery = { status: 'no_changes' };
        } else {
          // A conflict's own commit never reaches
          // `dispatch/<handoff id>` (the land script refused it), so the
          // clone's tree salvages the same way a watchdog kill's does,
          // before it is removed below.
          const conflictEndResult = await salvageAtRunEnd(salvageEndCtx);
          if (conflictEndResult.status !== undefined) {
            conflictSalvage = {
              status: conflictEndResult.status,
              branch: conflictEndResult.branch ?? null,
              ...(conflictEndResult.keptClone !== undefined ? { kept_clone: conflictEndResult.keptClone } : {}),
            };
          }
          delivery = { status: 'conflict', existingTree: land.outcome.existingTree, newTree: stage.tree };
        }
        logVerbose(verbose, `delivery outcome: ${delivery.status}`);
      }
    } else {
      // Advisory path (code_review/redteam/research; spec §8: "response
      // only, mutations discarded with a warning"). These three modes never
      // land a commit, so there is no write-scope/secret-scan gate to run —
      // the stage below is best-effort DETECTION only, never a gate: it runs
      // the same stage script as the implement branch with an EMPTY scope and
      // no skeleton paths, so every changed file is reported and the strict
      // stdout/listing parse is the only thing it checks. The ephemeral clone
      // is torn down in `finally` regardless, so a mutation an advisory worker
      // made anyway never reaches the mother repo either way, and a failed
      // stage (exec error, non-zero exit, or a parse failure) never blocks
      // capture — the response doc is this mode's real deliverable and does
      // not depend on this check.
      logVerbose(verbose, `mode ${handoff.mode} is advisory — skipping delivery, checking for stray mutations`);
      const advisoryStage = await runStageScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        writeScope: [],
      });
      if (advisoryStage.ok) {
        const mutatedFiles = [...advisoryStage.stage.changedFiles, ...advisoryStage.stage.ignoredFiles];
        if (mutatedFiles.length > 0) {
          logVerbose(
            verbose,
            `warning: advisory-mode worker (${handoff.mode}) modified ${mutatedFiles.length} file(s) — mutations discarded: ${mutatedFiles.join(', ')}`,
          );
        }
      }
      delivery = { status: 'no_changes' };
    }
    } catch (err) {
      // A throw anywhere between the spawn call
      // returning and a delivery outcome being computed above — never
      // propagates past here; salvages the same way a `fail()` end at the
      // same point would, and never reaches the catch once `delivery` has a
      // value (every path above either assigns it or returns first).
      const message = err instanceof Error ? err.message : String(err);
      return await salvageFailedRunEnd(
        fail('PIPELINE_FAILED', `Pipeline error after the worker ran: ${message}.`),
        salvageEndCtx,
      );
    }

    // 19c. Host validation of the delivery. A red suite or a validation that
    // cannot run never changes the delivered outcome; it is evidence, shown in
    // the response doc and the run result.
    let hostValidation: HostValidationSummary | undefined;
    if (handoff.mode === 'implement' && delivery.status === 'delivered') {
      logVerbose(verbose, 'running host validation on the delivery');
      hostValidation = await validateDelivery({
        dir,
        handoffId: handoff.id,
        runId,
        deliveryBranch: delivery.branch,
        deliverySha: delivery.commitSha,
      });
      logVerbose(verbose, `host validation: ${hostValidation.status}`);
    }

    // 20. Capture. `piResult`/`compaction`/`lastAssistantText` are
    // capture.ts's pre-existing field names (CaptureOpts); their shapes
    // ({outcome: string; usage: {totalTokens, costUsd}} and PiCompaction)
    // are already family-agnostic, so the normalized codex/claude values
    // computed at step 15 fit them unchanged — no capture.ts edit needed for
    // this. (`piResult` is a Pi-only-named leftover field on CaptureOpts; the
    // `agent: 'pi'` hardcode this comment used to point at was fixed by
    // WK-0136 — see buildProvenanceWriteBack's `family` parameter below.)
    // WK-0187 fix-up (HO-0066 F1): `stopReason`/`accumulatedText` threaded
    // from step 15's per-family parse so the `worker_stop_reason` frontmatter
    // field and the advisory-mode empty-transcript backstop are live on real
    // runs, not just in unit tests that call deriveVerdict/writeResponseDoc
    // directly.
    const captureResult = await writeResponseDoc({
      secretValues: ctx.secretValues,
      runDir,
      handoff: { id: handoff.id, title: handoff.title, mode: handoff.mode },
      delivery,
      piResult: { outcome: workerOutcome, usage: workerUsage, stopReason },
      compaction,
      model: canonicalModel,
      modelId: model.modelId,
      billing,
      rateKeyPrefix,
      providerCostCoverage,
      isolationBackend,
      lastAssistantText,
      accumulatedText,
      claudeReportedModels,
      credentialsGranted: credResult.data.granted,
      recoveryEvidence,
      agentFile: assembled.data.agentFile,
      // Resolved-value provenance (S3 ruling 8): the real endpoint the tunnel
      // forwarder was configured to reach (resolvedTargetUrl === model.baseUrl
      // post-D3/D6 — there is no more WIN_HOST template to resolve).
      baseUrl: resolvedTargetUrl,
      backend: model.backend,
      piVersion,
      backendFingerprint: fingerprint ?? undefined,
      effort: opts.effort,
      startedAt: runStartTime.toISOString(),
      wikiCommit,
      inferenceProvider,
      mountWrites,
      deniedDestinations,
      hostValidation,
      ...(resumedSalvage !== null ? { resumedFrom: resumedSalvage.branch } : {}),
      skippedSalvage,
    });
    if (!captureResult.ok) return captureResult;

    // 20b. Canonical response copy (T7-full closure item 2, S1). The run-dir
    // copy above is dispatch's own staging evidence; the response doc's
    // canonical home is `wiki/handoffs/HO-XXXX.response.md` in the mother
    // repo (spec §5). Best-effort — dispatch does not own the wiki dir
    // structure, and a write failure here must never fail an otherwise
    // successful run.
    const canonicalDir = join(dir, 'wiki', 'handoffs');
    const canonicalPath = join(canonicalDir, `${handoff.id}.response.md`);
    try {
      await mkdir(canonicalDir, { recursive: true });
      const redactedResponse = redactHostPaths(captureResult.data.responseContent, await hostPathRoots(dir));
      await writeFile(canonicalPath, redactedResponse, 'utf8');
    } catch (err) {
      logVerbose(verbose, `warning: could not write canonical response to ${canonicalPath}: ${err}`);
    }

    // 20c. Provenance write-back (T7-full closure item 3, S1): merge
    // buildProvenanceWriteBack's fields into the HO's own frontmatter.
    // Best-effort, same as the canonical copy above. The pipeline auto-commits
    // both artifact paths immediately after this step (DEC-0038, step 20d).
    // WK-0136: `agent` in the write-back now reflects the resolved
    // `model.family` (pi/codex/claude) instead of a hardcoded 'pi'.
    const provenance = buildProvenanceWriteBack({
      runDir,
      handoff: { id: handoff.id, title: handoff.title, mode: handoff.mode },
      delivery,
      model: canonicalModel,
      family: model.family,
      isolationBackend,
      credentialsGranted: credResult.data.granted,
      compaction,
      // Resolved-value provenance (S3 ruling 8): the real endpoint the tunnel
      // forwarder was configured to reach (resolvedTargetUrl === model.baseUrl
      // post-D3/D6 — there is no more WIN_HOST template to resolve).
      baseUrl: resolvedTargetUrl,
      backend: model.backend,
      piVersion,
      backendFingerprint: fingerprint ?? undefined,
      wikiCommit,
      inferenceProvider,
    });
    const hoPath = join(dir, opts.handoff);
    try {
      const hoContent = await readFile(hoPath, 'utf8');
      const updated = mergeProvenanceFrontmatter(hoContent, provenance.fields);
      await writeFile(hoPath, updated, 'utf8');
    } catch (err) {
      logVerbose(verbose, `warning: could not write provenance to ${hoPath}: ${err}`);
    }

    // 20d. Auto-commit artifacts (DEC-0038): pipeline commits the response doc
    // + provenance write-back immediately after writing them. Supersedes the
    // s1-rulings "NEVER commits" rule.
    await commitArtifacts({
      dir,
      handoffId: handoff.id,
      outcome: captureResult.data.outcome,
      model: canonicalModel,
      verbose,
    });

    // 22. Return result
    return ok({
      runId,
      handoffId: handoff.id,
      model: canonicalModel,
      delivery,
      responsePath: captureResult.data.responsePath,
      runDir,
      recoveryEvidence,
      hostValidation,
      outcome: captureResult.data.outcome,
      ...(captureResult.data.reason !== undefined ? { reason: captureResult.data.reason } : {}),
      ...(conflictSalvage !== undefined ? { salvage: conflictSalvage } : {}),
    });
  } finally {
    // Settle the cancel/settle phase before the cleanup runs: a run that
    // ends any other way than a latch already in flight (a forwarder that
    // fails to start, a watchdog kill that already salvaged, a normal
    // finish) must run only the forwarder stop and scrub here, never start a
    // fresh salvage of its own — the salvage, if any, already happened
    // synchronously above. A latch that ran earlier already captured its own
    // phase and ignores this.
    cancelPhase = 'done';
    resolveWorkerSettled();
    // Cancel/settle cleanup before the clone goes away — a scrub failure is
    // logged and never changes the run's result. Awaited before this
    // `finally`'s own `removeClone` below, so the clone is never removed
    // while a salvage (started by an earlier latch) is still running.
    await cancelHandle.cleanup().catch((err) => {
      process.stderr.write(`[secret-scrub] warning: cancel cleanup failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return undefined;
    });
    // Belt + suspenders with the spawn `finally` and
    // `runCancelCleanup` (already reached via `cancelHandle.cleanup()` just
    // above on every path this run could have taken) — a no-op once the
    // keeper has already stopped and the login folder is already gone.
    await loginKeeper?.stop();
    loginKeeper = undefined;
    removeLoginDir();
    // 21. Remove clone — best-effort; clone.ts's 24h orphan sweep is the
    // safety net if this itself fails to run (never rejects, but belt+suspenders).
    // Skipped when `keepClone` is set (a `teardownExhausted`
    // watchdog kill) — the orphan sweep removes it later instead.
    if (!keepClone) {
      await removeClone(clonePath).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// S6a fix: Pi baseUrl path preservation (gate-2 bug, 2026-09-13). Not part of
// the package's public surface — exported at module scope only so tests can
// assert on it directly (mirrors `mergeProvenanceFrontmatter` below), without
// needing a live bwrap host to drive `runDispatch()` all the way to step 10.
// ---------------------------------------------------------------------------

/**
 * Builds the in-jail loopback baseUrl Pi's own model entry points at
 * (`http://127.0.0.1:<TUNNEL_RELAY_PORT>`), preserving the path component of
 * the operator's configured `model.baseUrl` (e.g. `/v1` for an Ollama
 * `backends.json` entry, `/api/v1` for OpenRouter — see init-dispatch.ts's
 * own README for both shapes). Pi constructs API requests relative to
 * baseUrl, so a bare loopback origin with no path would send requests to
 * `/chat/completions` instead of the operator's real route — 404 from
 * Ollama, errors from OpenRouter. A trailing slash on the original path is
 * stripped so the rebuilt URL never double-slashes.
 */
export function buildPiBaseUrl(baseUrl: string): string {
  const originalPath = new URL(baseUrl).pathname.replace(/\/$/, '');
  return `http://127.0.0.1:${TUNNEL_RELAY_PORT}${originalPath}`;
}


// ---------------------------------------------------------------------------
// T7-full closure (S1): provenance frontmatter write-back merge helper. Not
// part of the package's public surface (src/index.ts exports only
// DispatchOpts/DispatchResult2/runDispatch from this module) — exported here
// at module scope only so tests can import it directly, the same way this
// codebase's other v2 modules are unit-tested (see tests/dispatch-v2-*.test.ts).
// ---------------------------------------------------------------------------

function formatFrontmatterValue(value: string | boolean | string[]): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => JSON.stringify(entry)).join(', ')}]`;
  }
  return String(value);
}

/**
 * Merge provenance write-back fields (`buildProvenanceWriteBack`'s output)
 * into an HO record's existing YAML frontmatter. A field that already has a
 * `key: value` line (e.g. `run_id` from a prior run on the same HO) is
 * replaced in place; a field with no existing line is appended just before
 * the closing `---`, so the HO's original field order and body are otherwise
 * untouched. Returns `content` unchanged if it has no recognizable
 * `---`-delimited frontmatter block, rather than guessing at a malformed
 * file's structure (mirrors ho.ts's splitFrontmatter tolerance).
 */
export function mergeProvenanceFrontmatter(
  content: string,
  fields: Record<string, string | boolean | string[]>,
): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return content;

  const frontmatterText = match[1] ?? '';
  const body = match[2] ?? '';
  const lines = frontmatterText.split('\n');
  const remainingKeys = new Set(Object.keys(fields));

  const updatedLines = lines.map((line) => {
    const kvMatch = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
    if (!kvMatch) return line;
    const key = kvMatch[1]!;
    if (!Object.prototype.hasOwnProperty.call(fields, key)) return line;
    remainingKeys.delete(key);
    return `${key}: ${formatFrontmatterValue(fields[key]!)}`;
  });

  for (const key of Object.keys(fields)) {
    if (remainingKeys.has(key)) {
      updatedLines.push(`${key}: ${formatFrontmatterValue(fields[key]!)}`);
    }
  }

  return `---\n${updatedLines.join('\n')}\n---\n${body}`;
}

