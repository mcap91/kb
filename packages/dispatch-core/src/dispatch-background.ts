/**
 * v2 background dispatch launcher (dispatch v2, PLN-0004 S1 Wave 2a).
 *
 * The v2 analog of `launch-background.ts` (v1): spawns the detached
 * `dispatch-controller-entry.ts` controller and polls for its start gate.
 * Reuses v1's proven mechanics verbatim where they transfer directly
 * (tsx-loader argv resolution, detached spawn + `unref()`, 150ms poll
 * interval, 30s default startup timeout — s1-rulings ruling 4).
 *
 * Identity injection: the launcher mints the run id pre-spawn and passes
 * `--run-id` to the controller, which threads it into `runDispatch()`. One
 * run id → one run dir → state.json and artifacts colocated. The start
 * gate polls one exact path instead of diffing directory listings.
 */
import { randomUUID } from 'node:crypto';
import { execFile as execFileCb, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { readSlices, type SliceRow } from '@kb/wiki-core';

import type { DispatchResult } from './errors.js';
import { ok, fail, V2_REFUSAL_CODES } from './errors.js';
import { parseHandoff, type Handoff } from './ho.js';
import { checkAdmission } from './admission.js';
import { createHandoff, createResolutionHandoff } from './create-handoff.js';
import { deriveReview } from './derive-review.js';
import type { HostValidationSummary } from './host-validation.js';
import { resolveModelFromConfig, resolveModelByMode, resolveModelInferBackend } from './model-registry.js';
import { getKbRoot, getRunDir, isRunId } from './paths.js';
import { isAlive, isRunActive } from './run-state.js';
import { writeJsonAtomic } from './run-state.js';
import { acquireLock, releaseLockIfOwned } from './file-lock.js';
import { getClonePathForRun, removeClone } from './clone.js';
import { buildRecoveryScanList, computeKeptWorkSkeletonPaths, landKeptWork } from './pipeline.js';
import { loadLimitsConfig } from './repo-config.js';
import { DELIVERY_STEP_TIMEOUT_SECONDS } from './delivery.js';
import { findActiveWorkItemRun, findWorkItemChainHead } from './work-item-chain.js';
import { attachReopenOutcome, reopenChainEnd, reopenOutcomeSentence, undoReopen, type ReopenedDelivery } from './reopen-delivery.js';
import type { SecretValue } from './secret-scrub.js';

const execFile = promisify(execFileCb);

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 150;


const __dirname = fileURLToPath(new URL('.', import.meta.url));
const controllerEntryPath = join(__dirname, 'dispatch-controller-entry.ts');
const dispatchCliEntryPath = join(getKbRoot(), 'packages', 'dispatch-cli', 'src', 'index.ts');

export interface DispatchBackgroundOpts {
  dir: string;
  /** Repo-relative path to the HO file (e.g. `wiki/handoffs/HO-0004.md`). */
  handoff: string;
  /** Model alias from the registry (e.g. 'deepseek', 'qwen3:8b'). Optional — resolved by HO mode (WK-0070) when both model and backend are omitted. */
  model?: string;
  /** Backend name from the registry (e.g. 'openrouter', 'ollama'). Optional — resolved by HO mode (WK-0070) when both model and backend are omitted. */
  backend?: string;
  effort?: string;
  /** Run preflight before dispatch? (default: true) */
  preflight?: boolean;
  verbose?: boolean;
  startupTimeoutMs?: number;
}

export interface DispatchBackgroundResult {
  runId: string;
  handoffId: string;
  model: string;
  status: 'running';
  runDir: string;
  statePath: string;
  logPath: string;
  responsePath: string;
  pid: number;
  /** CLI command to block until this run reaches terminal status, JSON output. */
  watch: string;
}

function hasTsxLoader(execArgv: string[]): boolean {
  return execArgv.some((arg) => arg.includes('tsx'));
}

/** Verbatim mechanics from `launch-background.ts`'s `buildControllerArgv` (s1-rulings ruling 4). */
async function buildControllerArgv(): Promise<DispatchResult<string[]>> {
  if (hasTsxLoader(process.execArgv)) {
    return ok([...process.execArgv]);
  }

  const tsxPaths = [
    join(getKbRoot(), 'node_modules', 'tsx', 'dist', 'loader.mjs'),
    join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  ];
  for (const loaderPath of tsxPaths) {
    try {
      await access(loaderPath);
      return ok(['--import', pathToFileURL(loaderPath).href]);
    } catch {
      continue;
    }
  }

  return fail(
    'BACKGROUND_LAUNCH_FAILED',
    'Cannot resolve TypeScript loader (tsx) for controller process. Ensure tsx is installed or the parent process was launched with --import tsx.',
  );
}

async function tryReadJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** True when `code` is one of the known v2 refusal codes (`errors.ts` is the single source). */
function isV2RefusalCode(code: string): code is (typeof V2_REFUSAL_CODES)[number] {
  return (V2_REFUSAL_CODES as readonly string[]).includes(code);
}

/**
 * Recover a typed refusal from the controller's terminal `state.json` `error`
 * string. The controller records a pipeline refusal as `` `${code}: ${message}` ``
 * (`deriveTerminalFields` in `dispatch-controller-entry.ts`); the start gate
 * returns that code and message verbatim when the code is a known refusal code.
 * A recorded error with no known code prefix is free text; it is surfaced in
 * the fallback message, never invented into a code.
 */
function parseRecordedRefusal(
  recorded: string,
): { code: (typeof V2_REFUSAL_CODES)[number]; message: string } | null {
  const separator = recorded.indexOf(': ');
  if (separator <= 0) return null;

  const code = recorded.slice(0, separator);
  if (!isV2RefusalCode(code)) return null;

  return { code, message: recorded.slice(separator + 2) };
}

/**
 * Build the failure result when the controller exits before its start gate.
 * The controller's recorded `error` wins when it carries a known refusal code;
 * a free-text error is named in the fallback message; a missing state or a null
 * `error` keeps the original failure text. Every path carries `runId` and
 * `controllerPid` in `detail` — the run id is the parent directory of the
 * deterministic state path the launcher minted pre-spawn — plus `controllerSpawned:
 * true`: the controller process was spawned before it exited, so the caller
 * (`controllerWasSpawned`, below) keeps the handoff file as this run's own record instead
 * of removing it.
 */
async function controllerExitFailure(
  statePath: string,
  controllerPid: number,
): Promise<DispatchResult<{ pid: number }>> {
  const runId = basename(dirname(statePath));
  const state = await tryReadJson(statePath);
  const recorded = state && typeof state.error === 'string' && state.error.length > 0 ? state.error : null;

  if (recorded !== null) {
    const refusal = parseRecordedRefusal(recorded);
    if (refusal !== null) {
      return fail(refusal.code, refusal.message, { runId, controllerPid, controllerSpawned: true });
    }
    return fail(
      'BACKGROUND_LAUNCH_FAILED',
      `Controller process exited before start gate was satisfied. Controller error: ${recorded}`,
      { runId, controllerPid, controllerSpawned: true },
    );
  }

  return fail(
    'BACKGROUND_LAUNCH_FAILED',
    'Controller process exited before start gate was satisfied.',
    { runId, controllerPid, controllerSpawned: true },
  );
}

/**
 * Poll for the controller's `state.json` at the exact known path (the
 * launcher mints the run id pre-spawn, so the path is deterministic).
 * Exported for direct unit testing. The timeout failure's `detail` carries
 * `controllerSpawned: true` alongside `timeoutMs` and `runId` — a timeout only
 * ever fires while the controller's pid is still alive (a dead pid takes the
 * `controllerExitFailure` path above instead), so the run this handoff started may still be
 * live when the caller sees this refusal.
 */
export async function pollDispatchStartGate(
  statePath: string,
  controllerPid: number,
  timeoutMs: number,
): Promise<DispatchResult<{ pid: number }>> {
  const deadline = Date.now() + timeoutMs;

  const check = async (): Promise<number | null> => {
    const state = await tryReadJson(statePath);
    if (state && state.status === 'running' && typeof state.pid === 'number') {
      return state.pid;
    }
    return null;
  };

  while (Date.now() < deadline) {
    const pid = await check();
    if (pid !== null) return ok({ pid });

    if (!isAlive(controllerPid)) {
      const lastChance = await check();
      if (lastChance !== null) return ok({ pid: lastChance });
      return controllerExitFailure(statePath, controllerPid);
    }

    await sleep(POLL_INTERVAL_MS);
  }

  return fail(
    'BACKGROUND_LAUNCH_FAILED',
    'Startup timeout expired before confirmed controller start.',
    { timeoutMs, runId: basename(dirname(statePath)), controllerSpawned: true },
  );
}

/**
 * True when `result`'s `detail` carries the "a controller process was spawned for this run"
 * marker (`controllerExitFailure` / the start-gate timeout above set it; never a pre-spawn
 * refusal — admission, model resolution, the start lock, a failed spawn itself). Exported so
 * `dispatch`/`dispatchCodeReview`/`dispatchJob` (below) and their tests can tell a post-spawn
 * launch failure, whose handoff file stays as that run's own record, from a pre-spawn one,
 * whose file is removed as before.
 */
export function controllerWasSpawned(result: DispatchResult<unknown>): boolean {
  return (
    !result.ok &&
    typeof result.detail === 'object' &&
    result.detail !== null &&
    (result.detail as { controllerSpawned?: unknown }).controllerSpawned === true
  );
}

/**
 * What every `dispatch`/`dispatchCodeReview`/`dispatchJob` call site (below) does with a
 * launch failure. Before a controller was spawned, the handoff file this call
 * wrote is removed — the id was never claimed by a run, so `allocate` can hand it out again.
 * Once a controller was spawned, the file stays as that run's own record, whatever the start
 * gate said (a timeout, or a controller that failed before the gate); the refusal returned
 * here names the handoff id and the run id and says the run may still be live — check
 * `status` or stop it with `stop-run`.
 */
async function handleLaunchFailure<T>(
  launched: DispatchResult<T>,
  handoffPath: string,
  handoffId: string,
): Promise<DispatchResult<T>> {
  if (launched.ok) return launched;
  if (!controllerWasSpawned(launched)) {
    await rm(handoffPath, { force: true });
    return launched;
  }
  const { detail } = launched;
  const runIdText =
    typeof detail === 'object' && detail !== null && typeof (detail as { runId?: unknown }).runId === 'string'
      ? ` (run ${(detail as { runId: string }).runId})`
      : '';
  return fail(
    launched.error,
    `${launched.message} ${handoffId}'s handoff file is kept as the record of this run${runIdText}; ` +
      'it may still be live — check status or stop it with stop-run.',
    detail,
  );
}

/**
 * The work item's start reservation: one start at a time, per work item. An implement
 * handoff with a `work_item` takes `.agent-runs/locks/start-<work item>.lock` (creating the
 * `locks` directory) before `checkAdmission` runs, closing the window where two dispatches of
 * implement handoffs of one work item start within the same few seconds and both pass
 * admission's own `findActiveWorkItemRun` check — itself keyed by work item, read from run
 * states alone (work-item-chain.ts) — before either controller has written its own `running`
 * state.json. A handoff with no `work_item`, or another mode, takes no lock (`null`).
 * `staleMs` is the start gate's timeout in force: a lock whose holder pid is dead and whose
 * file is older than that is taken over (`acquireLock`'s own rule, file-lock.ts) — a launcher
 * killed hard leaves the lock until then. A caller that cannot take the lock refuses
 * `ACTIVE_RUN_EXISTS`, naming the work item and the holder handoff (`acquireLock`'s label,
 * this handoff's own id on the acquiring side) in both the message and `detail`.
 */
async function acquireWorkItemStartLock(
  repoRoot: string,
  handoff: Pick<Handoff, 'id' | 'mode' | 'work_item'>,
  staleMs: number,
): Promise<DispatchResult<{ lockPath: string; token: string } | null>> {
  if (handoff.mode !== 'implement' || !handoff.work_item) return ok(null);

  const locksDir = join(repoRoot, '.agent-runs', 'locks');
  try {
    await mkdir(locksDir, { recursive: true });
  } catch (err) {
    return fail('BACKGROUND_LAUNCH_FAILED', `Failed to prepare the start-lock folder ${locksDir}.`, err);
  }

  const lockPath = join(locksDir, `start-${handoff.work_item}.lock`);
  const result = await acquireLock(lockPath, staleMs, handoff.id);
  if (!result.acquired) {
    const holder = result.heldByLabel ?? 'another handoff';
    return fail(
      'ACTIVE_RUN_EXISTS',
      `A start of an implement handoff of ${handoff.work_item} is in progress (${holder}); wait for it, ` +
        'then dispatch again',
      { workItem: handoff.work_item, holderHandoffId: result.heldByLabel, holderPid: result.heldByPid },
    );
  }
  return ok({ lockPath, token: result.token });
}

/**
 * Launch the v2 dispatch pipeline in a detached background controller.
 * Mints the run id HERE (identity injection downward) and passes `--run-id`
 * to the controller, which threads it into `runDispatch()`. One run id →
 * one run dir → state.json and all pipeline artifacts colocated.
 */
export async function launchDispatchBackground(
  opts: DispatchBackgroundOpts,
): Promise<DispatchResult<DispatchBackgroundResult>> {
  const repoRoot = resolve(opts.dir);
  const timeoutMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

  // Synchronous gate (ruling 2): all fast, deterministic checks run HERE
  // before spawning. Refusals return immediately with no runId. The controller
  // re-runs these inside runDispatch() (idempotent, cheap).
  const parsed = await parseHandoff(join(repoRoot, opts.handoff));
  if (!parsed.ok) return parsed;
  const handoffId = parsed.data.id;

  // One start at a time, per work item, closing the
  // check-then-act window around admission's own cross-handoff check.
  const startLock = await acquireWorkItemStartLock(repoRoot, parsed.data, timeoutMs);
  if (!startLock.ok) return startLock;
  const lockHandle = startLock.data;

  try {
    const admission = await checkAdmission(parsed.data, repoRoot);
    if (!admission.ok) return admission;

    // Resolve model: explicit wins; model-only → infer backend; both omitted → resolve by HO mode; backend-only → error
    let resolvedSlug: string;
    let resolvedBackend: string;
    if (opts.model && opts.backend) {
      // Explicit — both provided
      const modelResult = await resolveModelFromConfig(repoRoot, opts.model, opts.backend);
      if (!modelResult.ok) return modelResult;
      resolvedSlug = opts.model;
      resolvedBackend = opts.backend;
    } else if (opts.model && !opts.backend) {
      // Model-only — infer backend from available_on (WK-0070 partial spec)
      const inferResult = await resolveModelInferBackend(repoRoot, opts.model);
      if (!inferResult.ok) return inferResult;
      resolvedSlug = inferResult.data.slug;
      resolvedBackend = inferResult.data.backend;
    } else if (!opts.model && !opts.backend) {
      // Mode-based resolution
      const modeResult = await resolveModelByMode(repoRoot, parsed.data.mode);
      if (!modeResult.ok) return modeResult;
      resolvedSlug = modeResult.data.slug;
      resolvedBackend = modeResult.data.backend;
    } else {
      // Backend-only — not supported
      return fail('BAD_RECORD', 'Specify --model (backend will be inferred), or omit both for mode-based resolution.', {
        backend: opts.backend,
      });
    }

    const argvResult = await buildControllerArgv();
    if (!argvResult.ok) return argvResult;

    const runId = `RUN-${randomUUID()}`;
    const runDir = getRunDir(repoRoot, handoffId, runId);
    const statePath = join(runDir, 'state.json');

    const effortArgs = opts.effort ? ['--effort', opts.effort] : [];
    const preflightArgs = opts.preflight === false ? ['--no-preflight'] : [];

    const child = spawn(
      process.execPath,
      [
        ...argvResult.data,
        controllerEntryPath,
        '--dir', repoRoot,
        '--handoff', opts.handoff,
        '--model', resolvedSlug,
        '--backend', resolvedBackend,
        '--run-id', runId,
        ...effortArgs,
        ...preflightArgs,
      ],
      {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      },
    );

    const controllerPid = child.pid;
    if (controllerPid === undefined) {
      return fail('BACKGROUND_LAUNCH_FAILED', 'Failed to spawn controller process.');
    }

    child.unref();

    const gateResult = await pollDispatchStartGate(statePath, controllerPid, timeoutMs);
    if (!gateResult.ok) return gateResult;

    const watch = `npx tsx "${dispatchCliEntryPath}" wait-for-run --dir "${repoRoot}" --run-id ${runId}`;

    return ok({
      runId,
      handoffId,
      model: resolvedSlug,
      status: 'running',
      runDir,
      statePath,
      logPath: join(runDir, 'worker-output.log'),
      responsePath: join(repoRoot, 'wiki', 'handoffs', `${handoffId}.response.md`),
      pid: gateResult.data.pid,
      watch,
    });
  } finally {
    // Released once pollDispatchStartGate returns, on every
    // path — a refused or thrown call leaves no lock behind.
    if (lockHandle !== null) {
      await releaseLockIfOwned(lockHandle.lockPath, lockHandle.token);
    }
  }
}


// ---------------------------------------------------------------------------
// One call starts a build from a work item's row, or a fix-up of its last
// unmerged delivery
// ---------------------------------------------------------------------------

/**
 * Inputs that belong to the job form only (`mode` of `redteam`, `research` or `explore_code`) —
 * refused on every other form (the `work_item` slice/fix-up form and `mode: code_review`),
 * because each of those derives its title and task text from the handoff it runs or the work item
 * row it builds, or takes none at all. `vars` is not here: it is shared with the slice and fix-up form.
 * `work_item` is not here either: every form takes it, as the thing it builds, fixes up or reviews,
 * or, on a job, as the work item it links to.
 */
const JOB_ONLY_FIELDS = [
  'title', 'acceptance', 'validation', 'objective', 'context',
  'constraints', 'expected_output', 'read_first',
] as const;

/**
 * Inputs refused together with `mode: code_review`: a review's envelope (write_scope, runtime_envs,
 * web, export_mounts, credentials, data_mounts, vars) is set by `deriveReview` from the implement
 * handoff it reviews, never passed to this call; `slice` and `fixup_context` name a build or a
 * fix-up, neither of which a review is; the job-only fields name a job with no work item of its
 * own, which a review is not either.
 */
const REVIEW_FORM_FORBIDDEN_FIELDS = [
  'slice', 'fixup_context', 'vars', 'credentials', 'web',
  'runtime_envs', 'data_mounts', 'export_mounts', 'worker_timeout_seconds', 'resume',
  ...JOB_ONLY_FIELDS,
] as const;

/** `mode` values with no work item of their own: a job, authored from explicit fields, the same shape `createHandoff` takes for them today. */
const JOB_MODES = ['redteam', 'research', 'explore_code'] as const;
type JobMode = (typeof JOB_MODES)[number];

function isJobMode(mode: unknown): mode is JobMode {
  return typeof mode === 'string' && (JOB_MODES as readonly string[]).includes(mode);
}

/** Inputs that name a slice row or a fix-up — refused together with a job `mode`, which names its own task text instead. */
const JOB_FORM_MIX_FIELDS = ['slice', 'fixup_context', 'resume'] as const;

/**
 * Inputs refused together with `resolve_conflicts: true`, naming both — a resolution names no
 * slice or fix-up of its own, takes no `resume` (there is no delivery to reopen) and no `mode`
 * (it is always an implement handoff), and takes no job-only field (it derives its task text from
 * the conflict itself, never from caller-supplied title/acceptance/etc).
 */
const RESOLVE_CONFLICTS_FORBIDDEN_FIELDS = ['slice', 'fixup_context', 'resume', 'mode', ...JOB_ONLY_FIELDS] as const;

export interface DispatchCallOpts {
  dir: string;
  /**
   * Work item id (e.g. `WK-0123`): alone, or with `slice`, builds the row's slice; with
   * `fixup_context`, a fix-up of its last unmerged delivery; with `mode: code_review`, a review
   * of its chain end. With a job mode (`redteam`, `research`, `explore_code`), optional: the work
   * item the job is linked to, if any, written as the handoff's `work_item`.
   */
  work_item?: string;
  /** Slice row id (e.g. `s1`); required when the table has several rows, else the table's one row is used. Refused together with `mode: code_review` or a job mode. */
  slice?: string;
  /** The findings (or red-test failure) a fix-up of work_item's last unmerged delivery repairs. With work_item and no fixup_context, work_item builds the slice form instead. Refused together with `mode: code_review` or a job mode. */
  fixup_context?: string;
  /**
   * Turns the chain end's delivery back into kept work (one `unfinished:` commit carrying its own
   * tree and parent), then goes on as a plain dispatch of that slice and kind, which resumes it
   * through the existing kept-work path. `false` is the same as omitting it. Refused together with
   * `mode: code_review` or a job mode.
   */
  resume?: boolean;
  /**
   * Resolves a conflict on `work_item`'s chain: the orchestrator's way out of
   * `conflicts_with_head`, with no operator. Taken with `work_item` alone; refused `INVALID_HANDOFF`
   * with `slice`, `fixup_context`, `resume`, `mode` or any job-only field, naming both. Refused
   * `INVALID_HANDOFF` when the work item has no unmerged delivery, or when the chain end merges
   * clean with `HEAD` — no handoff is written either way. `false` is the same as omitting it.
   */
  resolve_conflicts?: boolean;
  /** With work_item: `code_review` starts a review of the work item's chain end instead of a slice or fix-up build. `redteam`, `research` and `explore_code` start a job with no work item of its own instead, from `title`, `acceptance` and `validation`. */
  mode?: 'code_review' | JobMode;
  /** Required with a job mode: the handoff's title. Refused on every other form. */
  title?: string;
  /** Required with a job mode: at least one acceptance item. Refused on every other form. */
  acceptance?: string[];
  /** Required with a job mode: at least one validation item. Refused on every other form. */
  validation?: string[];
  /** With a job mode: the objective section text. Refused on every other form. */
  objective?: string;
  /** With a job mode: the context section text. Refused on every other form. */
  context?: string;
  /** With a job mode: constraint bullets. Refused on every other form. */
  constraints?: string[];
  /** With a job mode: the expected-output section text. Refused on every other form. */
  expected_output?: string;
  /** With a job mode: read-first paths. Refused on every other form. */
  read_first?: string[];
  /** Model alias from the registry. Picks the model the run uses; it is no longer written into the handoff. */
  model?: string;
  backend?: string;
  effort?: string;
  preflight?: boolean;
  verbose?: boolean;
  startupTimeoutMs?: number;
  /** Grants the build may need, with work_item or a job mode; each starts empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with `mode: code_review`. */
  credentials?: string[];
  web?: boolean;
  runtime_envs?: string[];
  data_mounts?: string[];
  export_mounts?: string[];
  worker_timeout_seconds?: number;
  /** With work_item, a fix-up of work_item, or a job mode: vars written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with `mode: code_review`, whose envelope is set from the implement handoff. */
  vars?: string[];
  /** Test seam: replaces the real background launcher. Defaults to `launchDispatchBackground`. */
  launch?: (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>>;
}

/** The `mode: code_review` form's own result fields, besides the run fields and `handoffRelativePath` — what `deriveReview` returns, minus the identifiers already folded into `handoffRelativePath`/`handoffId`. */
export interface DispatchReviewFields {
  hostValidation: HostValidationSummary;
  evidenceRelativePath: string;
  kind: 'whole_chain' | 'fixup';
  range: string;
  earlierReviewId?: string;
  droppedReadFirst: string[];
}

export interface DispatchOutcome extends DispatchBackgroundResult {
  /** Repo-relative path of the handoff this run uses. */
  handoffRelativePath: string;
  /** The write scope written into the handoff; present only when this call wrote it (the work_item-driven slice or fix-up form) — a caller-supplied handoff or a review carries none. */
  writeScope?: string[];
  /** Present only for the `mode: code_review` form. */
  review?: DispatchReviewFields;
  /**
   * Run ids of a kept clone of this exact slice and kind that `recoverKeptClonesBeforeDispatch`
   * found but did not land — cut from a commit that is no longer the work item's chain head nor
   * an ancestor of HEAD (a given-up branch), or left in place because an implement run of the
   * work item was active. Present only when non-empty; the 24h orphan sweep (clone.ts) still
   * removes the clone eventually.
   */
  unlandedKeptClones?: string[];
  /**
   * The kept commits (newest first) of this slice and kind the work item's branch already ended in
   * when the handoff was written: the run resumes from them. Present only when non-empty, on the
   * work_item slice or fix-up form; the run's response doc names them again as `resumed_from`.
   */
  resumedFrom?: string[];
  /**
   * Present only when this call reopened the chain end's delivery (`resume: true`): the delivery
   * `reopenChainEnd` turned back into kept work -- its handoff id and its own sha, before the
   * reopen replaced it on the branch with a kept commit of the same tree and parent.
   */
  reopened?: { handoff: string; sha: string };
}

/**
 * Resolves the slice id the `work_item` form builds or fixes up, when the caller gives none.
 * Mirrors `createHandoff`'s own `wiki/issues/<work_item>.md` read and `readSlices` call so
 * a missing file or a missing table refuses the same way `createHandoff` does.
 * With `slice` given, a row that does not match it is NOT refused here —
 * `createHandoff`'s own `resolveSliceOpts` gives the authoritative "no such slice"
 * refusal.
 */
async function resolveWorkItemSlice(
  targetDir: string,
  workItem: string,
  slice: string | undefined,
): Promise<DispatchResult<string>> {
  const workItemRelativePath = `wiki/issues/${workItem}.md`;
  let workItemText: string;
  try {
    workItemText = await readFile(join(targetDir, workItemRelativePath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${workItemRelativePath} not found in ${targetDir}.`, err);
  }

  const slices = readSlices(workItemText);
  if (!slices.ok) return fail('PARSE_ERROR', `${workItemRelativePath}: ${slices.message}`, slices);
  if (slices.data.length === 0) {
    return fail(
      'MISSING_FIELD',
      `${workItemRelativePath} has no "## Slices" table. Pass slice, naming a row of one, or add one row to the table.`,
    );
  }

  if (slice !== undefined) return ok(slice);

  if (slices.data.length > 1) {
    return fail(
      'MISSING_FIELD',
      `${workItemRelativePath} has several slices; pass slice to pick one. Its slices are: ${slices.data.map((row) => row.id).join(', ')}.`,
    );
  }

  return ok(slices.data[0]!.id);
}

/** One kept clone of an earlier run of this work item, found entirely from run state and that run's own handoff file. `matchesSliceKind` is set once against the dispatch about to run; a candidate of another slice or kind is listed (so it can be named) but never landed by this dispatch. Exported so `abandon-delivery.ts` can list every kept clone of a work item, to mark them `kept_clone_abandoned` when it drops or gives up the branch. */
export interface KeptCloneCandidate {
  hoId: string;
  runId: string;
  clonePath: string;
  statePath: string;
  matchesSliceKind: boolean;
}

/**
 * List every kept clone of an EARLIER run of this work item — scanned across every
 * `.agent-runs/runs/<handoff id>/<run id>/` directory (a fresh handoff id is minted on every
 * dispatch, so this is never scoped to one handoff id the way the retired per-handoff salvage
 * recovery was). A candidate's own `state.json` must record `work_item` and `mode: 'implement'`
 * matching this dispatch's own; its own handoff file (kept on disk once a controller was spawned
 * for it — `handleLaunchFailure`) is read to set `matchesSliceKind` against `sliceId`/
 * `wantFixupBlank`. Skips a run still active (`isRunActive`), one whose exit was never confirmed
 * (`worker_exit_confirmed: false` — its clone may still be written to), and one already
 * delivered (its commit already supersedes any clone). A candidate whose own `state.json` already
 * carries `kept_clone_abandoned` (written by `abandon-delivery`, which drops or gives up the
 * branch the clone would otherwise land on) is skipped too -- recovering it would bring dropped
 * work back. Unreadable run directories, state files and handoff files are skipped, never refused.
 */
export async function listKeptCloneCandidates(
  repoRoot: string,
  workItem: string,
  sliceId: string,
  wantFixupBlank: boolean,
): Promise<KeptCloneCandidate[]> {
  const runsRoot = join(repoRoot, '.agent-runs', 'runs');
  let hoIds: string[];
  try {
    hoIds = await readdir(runsRoot);
  } catch {
    return [];
  }

  const candidates: KeptCloneCandidate[] = [];
  for (const hoId of hoIds) {
    let runIds: string[];
    try {
      runIds = await readdir(join(runsRoot, hoId));
    } catch {
      continue;
    }
    for (const runId of runIds) {
      if (!isRunId(runId)) continue;
      const statePath = join(runsRoot, hoId, runId, 'state.json');
      let state: Record<string, unknown>;
      try {
        state = JSON.parse(await readFile(statePath, 'utf-8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof state !== 'object' || state === null) continue;
      if (state.mode !== 'implement') continue;
      if (state.work_item !== workItem) continue;
      if (isRunActive(state)) continue;
      if (state.worker_exit_confirmed === false) continue;
      if (state.status === 'delivered') continue;
      if (typeof state.kept_clone_abandoned === 'string') continue;

      const clonePath = getClonePathForRun(runId);
      if (!existsSync(clonePath)) continue;

      const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', `${hoId}.md`));
      if (!parsed.ok) continue;
      const isFixupBlank = (parsed.data.fixup_context ?? '').trim() === '';
      const matchesSliceKind = state.slice === sliceId && isFixupBlank === wantFixupBlank;

      candidates.push({ hoId, runId, clonePath, statePath, matchesSliceKind });
    }
  }
  return candidates;
}

/**
 * Merge a recovery outcome onto a candidate's own `state.json`: `salvage_status`/`kept_commit`
 * always, `recovered_at` (ISO 8601 — no run of this dispatch exists yet, so there is no run id
 * to name), and `kept_clone` set to the clone path when it was kept, removed when it was not. A
 * `status: running` record (its own controller died without ever writing a result) also gets
 * `status: failed`, a fresh `completed_at`, and the fixed error text naming a later dispatch as
 * the one that recovered it.
 */
async function writeRecoveredCandidateState(
  statePath: string,
  state: Record<string, unknown>,
  outcome: { status: string; commit: string | null; keptClonePath?: string },
): Promise<void> {
  const next: Record<string, unknown> = { ...state };
  next.salvage_status = outcome.status;
  next.kept_commit = outcome.commit;
  next.recovered_at = new Date().toISOString();
  if (outcome.keptClonePath !== undefined) {
    next.kept_clone = outcome.keptClonePath;
  } else {
    delete next.kept_clone;
  }
  if (state.status === 'running') {
    next.status = 'failed';
    next.completed_at = new Date().toISOString();
    next.error =
      "PIPELINE_FAILED: The run's controller ended without writing a result; a later dispatch of the work item recovered its clone.";
  }
  await writeJsonAtomic(statePath, next);
}

/**
 * Land one candidate, or leave it in place. Lands only when the work item's current chain head
 * (`findWorkItemChainHead`) is exactly the commit the candidate's clone was cut from (its own
 * `git rev-parse HEAD`), or, when the work item carries no unmerged chain head at all, when that
 * commit is an ancestor of the mother's current `HEAD` (`git merge-base --is-ancestor`) — the
 * land then creates the branch there. A candidate cut from a commit that is neither (the tip of
 * a branch that was given up) is left in place, not landed: landing it would bring the given-up
 * commits back as the work item's chain. Never throws; a land failure (or a failed scan-list
 * build) writes the candidate's own `state.json` as a failed recovery and leaves the clone kept.
 * Returns `true` only when the clone was landed and removed.
 */
async function landOneKeptClone(opts: {
  repoRoot: string;
  workItem: string;
  writeScope: string[];
  attrSha: string;
  candidate: KeptCloneCandidate;
  scanListResult: DispatchResult<SecretValue[]>;
  /** The dispatch's resolved delivery_step_timeout_seconds (ms), from one `loadLimitsConfig` read the caller makes once. */
  deliveryStepTimeoutMs: number;
}): Promise<boolean> {
  const { repoRoot, workItem, writeScope, attrSha, candidate, scanListResult, deliveryStepTimeoutMs } = opts;

  let state: Record<string, unknown>;
  try {
    state = JSON.parse(await readFile(candidate.statePath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return false;
  }

  let cloneHead: string;
  try {
    const head = await execFile('git', ['rev-parse', 'HEAD'], { cwd: candidate.clonePath });
    cloneHead = head.stdout.trim();
  } catch {
    await writeRecoveredCandidateState(candidate.statePath, state, {
      status: 'failed',
      commit: null,
      keptClonePath: candidate.clonePath,
    });
    return false;
  }

  const chainHead = await findWorkItemChainHead(repoRoot, workItem);
  let landable: boolean;
  if (!chainHead.ok) {
    landable = false;
  } else if (chainHead.data !== null) {
    landable = chainHead.data.sha === cloneHead;
  } else {
    try {
      await execFile('git', ['merge-base', '--is-ancestor', cloneHead, 'HEAD'], { cwd: repoRoot });
      landable = true;
    } catch {
      landable = false;
    }
  }
  if (!landable) return false;

  if (!scanListResult.ok) {
    await writeRecoveredCandidateState(candidate.statePath, state, {
      status: 'failed',
      commit: null,
      keptClonePath: candidate.clonePath,
    });
    return false;
  }

  const skeletonPaths = await computeKeptWorkSkeletonPaths(candidate.clonePath, cloneHead, writeScope);
  const landResult = await landKeptWork({
    dir: repoRoot,
    clonePath: candidate.clonePath,
    baseSha: cloneHead,
    attrSha,
    writeScope,
    skeletonPaths,
    secretValues: scanListResult.data,
    runDir: dirname(candidate.statePath),
    handoffId: candidate.hoId,
    workItem,
    runId: candidate.runId,
    mode: 'implement',
    deliveryStepTimeoutMs,
  });

  if (landResult.status === 'failed') {
    await writeRecoveredCandidateState(candidate.statePath, state, {
      status: 'failed',
      commit: null,
      keptClonePath: candidate.clonePath,
    });
    return false;
  }

  await removeClone(candidate.clonePath).catch(() => undefined);
  await writeRecoveredCandidateState(candidate.statePath, state, { status: landResult.status, commit: landResult.commit });
  return true;
}

/**
 * Kept-clone recovery — `landKeptWork`'s only caller outside a live pipeline run. Run from
 * `dispatch()`, before `createHandoff` (so before `resolveSliceOpts` and before admission): a
 * kept clone a failed land, an unconfirmed worker exit, a cut-short stop, or a dead controller
 * left behind gets one chance to reach the work item's branch here, before the chain-position
 * gate (`checkWorkItemChain`, admission.ts) runs against whatever the branch's tip is at that
 * moment.
 *
 * Every kept clone of the work item is listed (so one of another slice or kind can still be
 * named), but only a candidate of THIS dispatch's own slice and kind is ever landed —
 * `writeScope` is the dispatched slice row's own write_scope (the caller's read, mirroring
 * `resolveSliceOpts`'s own), which fits only this slice and kind. A candidate of another slice
 * or kind is left for the dispatch of ITS OWN slice and kind to recover; never landed here, and
 * reported in `unlanded` alongside one that matched but could not be landed.
 *
 * Takes the work item's start lock (the same file `acquireWorkItemStartLock` takes, under the
 * label `kept-clone recovery`), but only when there is at least one candidate, and releases it
 * before returning — `launchDispatchBackground`'s own `acquireWorkItemStartLock` call, later in
 * the same `dispatch()` call, takes it again, so neither call ever holds it twice at once. A
 * caller that cannot take the lock refuses `ACTIVE_RUN_EXISTS`, naming the holder, before any
 * handoff file is written — the same refusal a start gives today. While the lock is held, lands
 * nothing while an implement run of the work item is active (`findActiveWorkItemRun`): landing
 * then would move the tip that run was cut from, and its own land would end `conflict`. The
 * dispatch about to be attempted then goes on to its own usual `ACTIVE_RUN_EXISTS` refusal.
 *
 * Returns the run ids of every candidate found but not landed (left for a later dispatch, or
 * because an implement run was active), for the caller to name on its own result.
 */
async function recoverKeptClonesBeforeDispatch(opts: {
  repoRoot: string;
  workItem: string;
  sliceId: string;
  writeScope: string[];
  wantFixupBlank: boolean;
  staleMs: number;
}): Promise<DispatchResult<{ unlanded: string[] }>> {
  const candidates = await listKeptCloneCandidates(opts.repoRoot, opts.workItem, opts.sliceId, opts.wantFixupBlank);
  if (candidates.length === 0) return ok({ unlanded: [] });

  const locksDir = join(opts.repoRoot, '.agent-runs', 'locks');
  try {
    await mkdir(locksDir, { recursive: true });
  } catch (err) {
    return fail('BACKGROUND_LAUNCH_FAILED', `Failed to prepare the start-lock folder ${locksDir}.`, err);
  }
  const lockPath = join(locksDir, `start-${opts.workItem}.lock`);
  const lockResult = await acquireLock(lockPath, opts.staleMs, 'kept-clone recovery');
  if (!lockResult.acquired) {
    const holder = lockResult.heldByLabel ?? 'another handoff';
    return fail(
      'ACTIVE_RUN_EXISTS',
      `A start of an implement handoff of ${opts.workItem} is in progress (${holder}); wait for it, ` +
        'then dispatch again',
      { workItem: opts.workItem, holderHandoffId: lockResult.heldByLabel, holderPid: lockResult.heldByPid },
    );
  }

  try {
    const activeRun = await findActiveWorkItemRun(opts.repoRoot, opts.workItem);
    if (!activeRun.ok) return activeRun;
    if (activeRun.data !== null) {
      return ok({ unlanded: candidates.map((c) => c.runId) });
    }

    const matching = candidates.filter((c) => c.matchesSliceKind);
    const unlanded: string[] = candidates.filter((c) => !c.matchesSliceKind).map((c) => c.runId);
    if (matching.length === 0) return ok({ unlanded });

    // One `loadLimitsConfig` read, only now that a matching candidate exists — a failed load
    // refuses this dispatch (the same BAD_RECORD `createHandoff`'s own load of the same file
    // gives) and lands nothing, rather than landing under a stale or wrong limit.
    const limitsResult = await loadLimitsConfig(opts.repoRoot);
    if (!limitsResult.ok) return limitsResult;
    const deliveryStepTimeoutMs = (limitsResult.data.deliveryStepTimeoutSeconds ?? DELIVERY_STEP_TIMEOUT_SECONDS) * 1000;

    const attrShaResult = await execFile('git', ['rev-parse', 'HEAD'], { cwd: opts.repoRoot });
    const attrSha = attrShaResult.stdout.trim();
    const scanListResult = await buildRecoveryScanList(opts.repoRoot);

    for (const candidate of matching) {
      const landed = await landOneKeptClone({
        repoRoot: opts.repoRoot,
        workItem: opts.workItem,
        writeScope: opts.writeScope,
        attrSha,
        candidate,
        scanListResult,
        deliveryStepTimeoutMs,
      });
      if (!landed) unlanded.push(candidate.runId);
    }
    return ok({ unlanded });
  } finally {
    await releaseLockIfOwned(lockPath, lockResult.token);
  }
}

/** The dispatched slice row, read the same way `resolveSliceOpts` reads it — `null` when the work item file or the row itself cannot be read, in which case recovery is skipped and `createHandoff`'s own refusal (naming the missing file or row) is left to run unobstructed. */
async function readWorkItemSliceRow(targetDir: string, workItem: string, sliceId: string): Promise<SliceRow | null> {
  let text: string;
  try {
    text = await readFile(join(targetDir, 'wiki', 'issues', `${workItem}.md`), 'utf-8');
  } catch {
    return null;
  }
  const slices = readSlices(text);
  if (!slices.ok) return null;
  return slices.data.find((row) => row.id === sliceId) ?? null;
}


/**
 * The `mode: code_review` form: hands `work_item` straight to `deriveReview`, which finds the work
 * item's own chain end itself (`findWorkItemChainHead`) and reviews `HEAD..dispatch/<work item>`
 * (the whole-chain/fix-up split, the range, the evidence and the
 * `SLICES_UNDELIVERED`/`SLICE_NOT_READY`/already-covered refusals all stay `deriveReview`'s own, with
 * the same codes), then starts the review handoff it writes, the same way the `work_item` slice/fix-up
 * form starts the handoff it writes. No `work_item` is refused `MISSING_FIELD`, naming `work_item`;
 * any of `REVIEW_FORM_FORBIDDEN_FIELDS` given is refused `INVALID_HANDOFF`, naming every one given.
 *
 * No chain end at all is `deriveReview`'s own `BAD_RECORD` refusal, naming `work_item` and saying it
 * has nothing unmerged to review. A refusal from the launch step before a controller was spawned
 * removes the review handoff `deriveReview` wrote, and `allocate` can hand its id out again; once a
 * controller was spawned, the file stays as that run's own record instead (`handleLaunchFailure`).
 */
async function dispatchCodeReview(opts: DispatchCallOpts): Promise<DispatchResult<DispatchOutcome>> {
  if (opts.work_item === undefined) {
    return fail('MISSING_FIELD', 'mode: code_review needs work_item: the work item whose chain end it reviews.');
  }

  const extra = REVIEW_FORM_FORBIDDEN_FIELDS.filter((field) => opts[field] !== undefined);
  if (extra.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      'mode: code_review derives its envelope from the implement handoff it reviews; its only other ' +
        `inputs are work_item, model, backend, effort, preflight and verbose. Got also: ${extra.join(', ')}.`,
    );
  }

  const derived = await deriveReview({ dir: opts.dir, work_item: opts.work_item });
  if (!derived.ok) return derived;

  const launch = opts.launch ?? launchDispatchBackground;
  const launched = await launch({
    dir: opts.dir,
    handoff: derived.data.reviewRelativePath,
    model: opts.model,
    backend: opts.backend,
    effort: opts.effort,
    preflight: opts.preflight,
    verbose: opts.verbose,
    startupTimeoutMs: opts.startupTimeoutMs,
  });

  if (!launched.ok) {
    return handleLaunchFailure(launched, derived.data.reviewPath, derived.data.reviewId);
  }

  return ok({
    ...launched.data,
    handoffRelativePath: derived.data.reviewRelativePath,
    review: {
      hostValidation: derived.data.hostValidation,
      evidenceRelativePath: derived.data.evidenceRelativePath,
      kind: derived.data.kind,
      range: derived.data.range,
      ...(derived.data.earlierReviewId !== undefined ? { earlierReviewId: derived.data.earlierReviewId } : {}),
      droppedReadFirst: derived.data.droppedReadFirst,
    },
  });
}

/**
 * The job form (`mode` of `redteam`, `research` or `explore_code`): writes the handoff
 * `createHandoff` writes for the same explicit fields, then starts it the same way the
 * `work_item` form does for the handoff it writes. A job names no slice or fix-up of its own:
 * it is linked to a work item, if any, only through `work_item`. `model` picks which model
 * the run uses; it is no longer written into the handoff.
 *
 * `JOB_FORM_MIX_FIELDS` (`slice`, `fixup_context`) given with a job mode is
 * refused `INVALID_HANDOFF`, naming every one given — a job never names a slice or a fix-up.
 * Every refusal `createHandoff` and admission give for a job
 * handoff (`MISSING_FIELD` for a missing `title`, `acceptance` or `validation`;
 * `ENVELOPE_EXCEEDS_MODE` for `write_scope`, `web: true` outside `research`, or `runtime_envs`,
 * none of which a job mode other than `implement` may declare) is given here too, with the
 * same code. A refusal after the write, before a controller was spawned, removes the handoff
 * file, as for every other form; once a controller was spawned, the file stays instead
 * (`handleLaunchFailure`).
 */
async function dispatchJob(opts: DispatchCallOpts & { mode: JobMode }): Promise<DispatchResult<DispatchOutcome>> {
  const mixExtra = JOB_FORM_MIX_FIELDS.filter((field) => opts[field] !== undefined);
  if (mixExtra.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      `mode: ${opts.mode} is a job with no slice or fix-up of its own: it takes no slice or ` +
        `fixup_context. A job names a linked work item, if any, with work_item. Got also: ${mixExtra.join(', ')}.`,
    );
  }

  const created = await createHandoff({
    dir: opts.dir,
    title: opts.title,
    mode: opts.mode,
    acceptance: opts.acceptance,
    validation: opts.validation,
    work_item: opts.work_item,
    objective: opts.objective,
    context: opts.context,
    constraints: opts.constraints,
    expected_output: opts.expected_output,
    read_first: opts.read_first,
    vars: opts.vars,
    credentials: opts.credentials,
    web: opts.web,
    runtime_envs: opts.runtime_envs,
    data_mounts: opts.data_mounts,
    export_mounts: opts.export_mounts,
    worker_timeout_seconds: opts.worker_timeout_seconds,
  });
  if (!created.ok) return created;

  const launch = opts.launch ?? launchDispatchBackground;
  const launched = await launch({
    dir: opts.dir,
    handoff: created.data.handoffRelativePath,
    model: opts.model,
    backend: opts.backend,
    effort: opts.effort,
    preflight: opts.preflight,
    verbose: opts.verbose,
    startupTimeoutMs: opts.startupTimeoutMs,
  });

  if (!launched.ok) {
    return handleLaunchFailure(launched, created.data.handoffPath, created.data.handoffId);
  }

  return ok({ ...launched.data, handoffRelativePath: created.data.handoffRelativePath, writeScope: created.data.writeScope });
}

/**
 * `resolve_conflicts: true`: writes a conflict-resolution handoff for `work_item`
 * (`createResolutionHandoff`, the handoff-authoring module) and starts it the same way the other forms do.
 * Every refusal `createResolutionHandoff` gives (no unmerged delivery, a clean chain, an
 * unfinished tail, the resolution limit, a conflicted path outside every slice row's write_scope)
 * is given here too, with the same code, before any handoff id is allocated. `work_item` missing
 * is `MISSING_FIELD`; any of `RESOLVE_CONFLICTS_FORBIDDEN_FIELDS` given is `INVALID_HANDOFF`,
 * naming every one given. A refusal from the launch step before a controller was spawned removes
 * the handoff file, as for every other form; once a controller was spawned, the file stays
 * instead (`handleLaunchFailure`).
 */
async function dispatchResolveConflicts(opts: DispatchCallOpts): Promise<DispatchResult<DispatchOutcome>> {
  if (opts.work_item === undefined) {
    return fail('MISSING_FIELD', 'resolve_conflicts needs work_item: the work item whose chain it resolves a conflict on.');
  }

  const extra = RESOLVE_CONFLICTS_FORBIDDEN_FIELDS.filter((field) => opts[field] !== undefined);
  if (extra.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      'resolve_conflicts: true names no slice or fix-up of its own, takes no resume and no mode, and no job-only ' +
        `field; it takes work_item plus the grants it copies from the chain end. Got also: ${extra.join(', ')}.`,
    );
  }

  const created = await createResolutionHandoff({
    dir: opts.dir,
    work_item: opts.work_item,
    credentials: opts.credentials,
    web: opts.web,
    runtime_envs: opts.runtime_envs,
    data_mounts: opts.data_mounts,
    export_mounts: opts.export_mounts,
    worker_timeout_seconds: opts.worker_timeout_seconds,
    vars: opts.vars,
  });
  if (!created.ok) return created;

  const launch = opts.launch ?? launchDispatchBackground;
  const launched = await launch({
    dir: opts.dir,
    handoff: created.data.handoffRelativePath,
    model: opts.model,
    backend: opts.backend,
    effort: opts.effort,
    preflight: opts.preflight,
    verbose: opts.verbose,
    startupTimeoutMs: opts.startupTimeoutMs,
  });

  if (!launched.ok) {
    return handleLaunchFailure(launched, created.data.handoffPath, created.data.handoffId);
  }

  return ok({ ...launched.data, handoffRelativePath: created.data.handoffRelativePath, writeScope: created.data.writeScope });
}

/**
 * The one function that picks what a `dispatch` call means and runs it: `work_item` writes the
 * handoff `createHandoff` would write for the work item's row (the slice form, as
 * `dispatchFromWorkItem` did before this), or, with `fixup_context` also given, a fix-up of
 * the work item's last unmerged delivery — then starts the run the same way for either shape.
 * `work_item` with `mode: code_review` (`dispatchCodeReview`, above) starts a review of the work
 * item's chain end instead, and a job `mode` (`dispatchJob`, above) starts a job with no slice or
 * fix-up of its own instead.
 *
 * `fixup_context` given without `work_item` is refused `INVALID_HANDOFF`, naming both — a fix-up
 * names the work item it repairs. Neither `work_item` nor a job `mode` is refused `MISSING_FIELD`,
 * naming the four forms. A job-only field (`JOB_ONLY_FIELDS`) given on the `work_item` form is
 * refused `INVALID_HANDOFF`, naming every one given; the same fields given on `mode: code_review`
 * are refused inside `dispatchCodeReview` (`REVIEW_FORM_FORBIDDEN_FIELDS` already carries them).
 *
 * For the `work_item` form, every refusal `createHandoff` gives for the row (or, for a fix-up,
 * for the fix-up) is given here too, with the same code — including the "no unmerged
 * delivery" refusal for a fix-up with no chain end to build on. This function keeps no
 * chain-end lookup of its own: `createHandoff` (`resolveSliceOpts`) finds the chain end
 * itself and is the only place that does. A blank `fixup_context` is refused
 * `MISSING_FIELD`, naming the input, before the call. Every other fix-up refusal
 * (`FIXUP_LIMIT`, `SLICE_NOT_READY` — `conflicts_with_head` and the rest) comes from
 * `createHandoff` itself.
 *
 * A refusal from the launch step before a controller was spawned (an unknown model, an active
 * run, admission) removes the file the earlier `createHandoff` call wrote, and `allocate` can
 * hand the handoff id it used out again. Once a controller was spawned, the file stays instead,
 * as the record of that run (`handleLaunchFailure`) — whatever the start gate says, naming the
 * handoff id and the run id and saying the run may still be live (`status`, `stop-run`).
 */
export async function dispatch(opts: DispatchCallOpts): Promise<DispatchResult<DispatchOutcome>> {
  if (opts.resolve_conflicts === true) {
    return dispatchResolveConflicts(opts);
  }

  if (isJobMode(opts.mode)) {
    return dispatchJob(opts as DispatchCallOpts & { mode: JobMode });
  }

  if (opts.mode === 'code_review') {
    return dispatchCodeReview(opts);
  }

  const jobOnlyGiven = JOB_ONLY_FIELDS.filter((field) => opts[field] !== undefined);
  if (jobOnlyGiven.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      `${JOB_ONLY_FIELDS.join(', ')} belong to a job with no slice or fix-up of its own (mode: redteam, ` +
        `research or explore_code); work_item (alone, with fixup_context, or with mode: code_review) takes none of them. ` +
        `Got also: ${jobOnlyGiven.join(', ')}.`,
    );
  }

  const fixupGiven = opts.fixup_context !== undefined;

  if (fixupGiven && opts.work_item === undefined) {
    return fail(
      'INVALID_HANDOFF',
      'fixup_context needs work_item: a fix-up names the work item whose last unmerged delivery it repairs. ' +
        'Got fixup_context without work_item.',
    );
  }

  if (opts.work_item === undefined) {
    return fail(
      'MISSING_FIELD',
      'dispatch needs work_item (alone for a slice, with fixup_context for a fix-up, or with ' +
        'mode: code_review for a review) or a job mode (redteam, research or explore_code) ' +
        'with title, acceptance and validation.',
    );
  }

  const targetDir = resolve(opts.dir);

  const sliceId = await resolveWorkItemSlice(targetDir, opts.work_item, opts.slice);
  if (!sliceId.ok) return sliceId;

  if (fixupGiven && opts.fixup_context!.trim() === '') {
    return fail('MISSING_FIELD', 'fixup_context must not be blank.');
  }

  const staleMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

  // resume: true turns the chain end's delivery back into kept work before anything else runs
  // (reopenChainEnd's own refusals -- ACTIVE_RUN_EXISTS, nothing_to_resume -- change nothing and
  // are returned as-is). Every step from here on runs inside one try: a refusal that comes back
  // before a controller is spawned undoes the reopen and decorates its own message/detail
  // (attachReopenOutcome); one that comes back after a controller was spawned, or a thrown error,
  // never undoes it, only decorates it with the "stays" sentence.
  let reopened: ReopenedDelivery | undefined;
  if (opts.resume === true) {
    const reopenedResult = await reopenChainEnd({
      dir: targetDir,
      work_item: opts.work_item,
      slice: sliceId.data,
      fixupGiven,
      staleMs,
    });
    if (!reopenedResult.ok) return reopenedResult;
    reopened = reopenedResult.data;
  }

  const withUndo = async <T>(result: DispatchResult<T>): Promise<DispatchResult<T>> => {
    if (result.ok || reopened === undefined) return result;
    const spawned = controllerWasSpawned(result);
    const undone = spawned ? false : await undoReopen({ dir: targetDir, work_item: opts.work_item!, reopenedSha: reopened.sha, keptSha: reopened.kept, staleMs });
    return attachReopenOutcome(result, { workItem: opts.work_item!, slice: sliceId.data, reopened, undone });
  };

  try {
    // Kept-clone recovery: land an earlier run's own kept clone of this exact slice and kind
    // onto the work item's branch — before createHandoff (so before resolveSliceOpts and
    // admission); see recoverKeptClonesBeforeDispatch's own doc. Needs the row's own
    // write_scope; a row that cannot be read (a bad work item or slice) is left to createHandoff's
    // own refusal, with no recovery attempted.
    let unlandedKeptClones: string[] = [];
    const rowForRecovery = await readWorkItemSliceRow(targetDir, opts.work_item, sliceId.data);
    if (rowForRecovery !== null) {
      const recovered = await recoverKeptClonesBeforeDispatch({
        repoRoot: targetDir,
        workItem: opts.work_item,
        sliceId: sliceId.data,
        writeScope: rowForRecovery.write_scope,
        wantFixupBlank: !fixupGiven,
        staleMs,
      });
      if (!recovered.ok) return await withUndo(recovered);
      unlandedKeptClones = recovered.data.unlanded;
    }

    const created = await createHandoff({
      dir: opts.dir,
      work_item: opts.work_item,
      slice: sliceId.data,
      fixup_context: opts.fixup_context,
      credentials: opts.credentials,
      web: opts.web,
      runtime_envs: opts.runtime_envs,
      data_mounts: opts.data_mounts,
      export_mounts: opts.export_mounts,
      worker_timeout_seconds: opts.worker_timeout_seconds,
      vars: opts.vars,
    });
    if (!created.ok) return await withUndo(created);

    const launch = opts.launch ?? launchDispatchBackground;
    const launched = await launch({
      dir: opts.dir,
      handoff: created.data.handoffRelativePath,
      model: opts.model,
      backend: opts.backend,
      effort: opts.effort,
      preflight: opts.preflight,
      verbose: opts.verbose,
      startupTimeoutMs: opts.startupTimeoutMs,
    });

    if (!launched.ok) {
      const handled = await handleLaunchFailure<DispatchOutcome>(launched, created.data.handoffPath, created.data.handoffId);
      return await withUndo(handled);
    }

    return ok({
      ...launched.data,
      handoffRelativePath: created.data.handoffRelativePath,
      writeScope: created.data.writeScope,
      ...(unlandedKeptClones.length > 0 ? { unlandedKeptClones } : {}),
      ...(created.data.resumedFrom !== undefined ? { resumedFrom: created.data.resumedFrom } : {}),
      ...(reopened !== undefined ? { reopened: { handoff: reopened.handoff, sha: reopened.sha } } : {}),
    });
  } catch (err) {
    if (reopened === undefined) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const sentence = reopenOutcomeSentence({ workItem: opts.work_item, slice: sliceId.data, reopened, undone: false });
    return fail(
      'BACKGROUND_LAUNCH_FAILED',
      `dispatch stopped on an unexpected error after the reopen: ${message}.${sentence}`,
      { cause: message, reopen: { handoff: reopened.handoff, sha: reopened.sha, kept: reopened.kept, undone: false } },
    );
  }
}
