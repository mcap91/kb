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
import { spawn } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readSlices } from '@kb/wiki-core';

import type { DispatchResult } from './errors.js';
import { ok, fail, V2_REFUSAL_CODES } from './errors.js';
import { parseHandoff, type Handoff } from './ho.js';
import { checkAdmission } from './admission.js';
import { createHandoff } from './create-handoff.js';
import { deriveReview } from './derive-review.js';
import type { HostValidationSummary } from './host-validation.js';
import { resolveModelFromConfig, resolveModelByMode, resolveModelInferBackend } from './model-registry.js';
import { getRunDir } from './paths.js';
import { isAlive, isRunActive } from './run-state.js';
import { acquireLock, releaseLockIfOwned } from './file-lock.js';
import { findWorkItemChainHead } from './work-item-chain.js';

// Re-exported: pipeline.ts imports isRunActive from this module.
export { isRunActive };

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 150;


const __dirname = fileURLToPath(new URL('.', import.meta.url));
const controllerEntryPath = join(__dirname, 'dispatch-controller-entry.ts');
// packages/dispatch-core/src/ -> packages/dispatch-core/ -> packages/ -> kb root.
const kbRoot = join(__dirname, '..', '..', '..');
const dispatchCliEntryPath = join(kbRoot, 'packages', 'dispatch-cli', 'src', 'index.ts');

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
    join(__dirname, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs'),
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

async function listRunIds(repoRoot: string, handoffId: string): Promise<string[]> {
  try {
    return await readdir(join(repoRoot, '.agent-runs', 'runs', handoffId));
  } catch {
    return [];
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}


/**
 * s1-rulings ruling 3 — the `ACTIVE_RUN_EXISTS` single-flight guard. Same-HO
 * only (cross-HO concurrency is S4, tracker T14 note): scans
 * `.agent-runs/runs/<handoffId>/` for any run dir whose `state.json` reports
 * a still-active run. Exported for direct unit testing.
 */
export async function checkActiveRunExists(
  repoRoot: string,
  handoffId: string,
): Promise<DispatchResult<{ active: false }>> {
  const runIds = await listRunIds(repoRoot, handoffId);

  for (const runId of runIds) {
    const runDir = join(repoRoot, '.agent-runs', 'runs', handoffId, runId);
    const state = await tryReadJson(join(runDir, 'state.json'));
    if (state && isRunActive(state)) {
      return fail(
        'ACTIVE_RUN_EXISTS',
        `An active run already exists for handoff "${handoffId}" (run ${runId}). Wait for it to finish or cancel it before dispatching again.`,
        { handoffId, runId, runDir },
      );
    }
  }

  return ok({ active: false });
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
 * deterministic state path the launcher minted pre-spawn.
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
      return fail(refusal.code, refusal.message, { runId, controllerPid });
    }
    return fail(
      'BACKGROUND_LAUNCH_FAILED',
      `Controller process exited before start gate was satisfied. Controller error: ${recorded}`,
      { runId, controllerPid },
    );
  }

  return fail(
    'BACKGROUND_LAUNCH_FAILED',
    'Controller process exited before start gate was satisfied.',
    { runId, controllerPid },
  );
}

/**
 * Poll for the controller's `state.json` at the exact known path (the
 * launcher mints the run id pre-spawn, so the path is deterministic).
 * Exported for direct unit testing.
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
    { timeoutMs },
  );
}

/**
 * shortcut: salvage and the start lock are keyed by work item and slice
 * through the handoff files, while runs and branches are still keyed by
 * handoff id; upgrade when one branch per work item is built, which removes
 * this lookup and the salvage branch family.
 *
 * One start at a time: an implement handoff with a
 * `work_item` takes `.agent-runs/locks/start-<work item>.lock` (creating
 * the `locks` directory) before `checkAdmission` runs, closing the window
 * where two dispatches of implement handoffs of one work item start within
 * the same few seconds and both pass admission's own `findActiveWorkItemRun`
 * check before either controller has written its own `running` state.json.
 * A handoff with no `work_item`, or another mode, takes no lock (`null`).
 * `staleMs` is the start gate's timeout in force: a lock whose holder pid is
 * dead and whose file is older than that is taken over (`acquireLock`'s own
 * rule, file-lock.ts) — a launcher killed hard leaves the lock until then.
 * A caller that cannot take the lock refuses `ACTIVE_RUN_EXISTS`, naming the
 * work item and the holder handoff (`acquireLock`'s label, this handoff's
 * own id on the acquiring side) in both the message and `detail`.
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

    const activeCheck = await checkActiveRunExists(repoRoot, handoffId);
    if (!activeCheck.ok) return activeCheck;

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

/** Inputs allowed alongside `handoff`: every other field is wk/fix-up/review/job territory. */
const HANDOFF_FORM_FIELDS = ['model', 'backend', 'effort', 'preflight', 'verbose'] as const;

/** Inputs that belong to the `wk` form only — refused together with `handoff`. */
const WK_FORM_FIELDS = [
  'wk', 'slice', 'fixup_context', 'credentials', 'web',
  'runtime_envs', 'data_mounts', 'export_mounts', 'timeout_secs',
] as const;

/**
 * Inputs that belong to the job form only (`mode` of `redteam`, `research` or `explore_code`) —
 * refused on every other form (`handoff`, the `wk` slice/fix-up form, and `mode: code_review`),
 * because each of those derives its title and task text from the handoff it runs or the work item
 * row it builds, or takes none at all. `vars` is not here: it is shared with the slice and fix-up form.
 */
const JOB_ONLY_FIELDS = [
  'title', 'acceptance', 'validation', 'objective', 'context',
  'constraints', 'expected_output', 'read_first', 'work_item',
] as const;

/**
 * Inputs refused together with `mode: code_review`: a review's envelope (write_scope, runtime_envs,
 * web, export_mounts, credentials, data_mounts, vars) is set by `deriveReview` from the implement
 * handoff it reviews, never passed to this call; `slice` and `fixup_context` name a build or a
 * fix-up, neither of which a review is; the job-only fields name a job with no work item, which a
 * review is not either.
 */
const REVIEW_FORM_FORBIDDEN_FIELDS = [
  'slice', 'fixup_context', 'vars', 'credentials', 'web',
  'runtime_envs', 'data_mounts', 'export_mounts', 'timeout_secs',
  ...JOB_ONLY_FIELDS,
] as const;

/** `mode` values with no work item of their own: a job, authored from explicit fields, the same shape `createHandoff` takes for them today. */
const JOB_MODES = ['redteam', 'research', 'explore_code'] as const;
type JobMode = (typeof JOB_MODES)[number];

function isJobMode(mode: unknown): mode is JobMode {
  return typeof mode === 'string' && (JOB_MODES as readonly string[]).includes(mode);
}

/** Inputs that name a work item or a handoff file — refused together with a job `mode`, which names its own task text instead. */
const JOB_FORM_MIX_FIELDS = ['handoff', 'wk', 'slice', 'fixup_context'] as const;

export interface DispatchCallOpts {
  dir: string;
  /** Repo-relative path to an existing HO file. Exactly one of handoff, wk and a job mode is given. */
  handoff?: string;
  /** Work item id (e.g. `WK-0123`) whose `## Slices` table holds the row to build or fix up, or, with `mode: code_review`, whose chain end a review covers. Refused together with a job mode. */
  wk?: string;
  /** Slice row id (e.g. `s1`); required when the table has several rows, else the table's one row is used. Refused together with `mode: code_review` or a job mode. */
  slice?: string;
  /** The findings (or red-test failure) a fix-up of wk's last unmerged delivery repairs. With wk and no fixup_context, wk builds the slice form instead. Refused together with `mode: code_review` or a job mode. */
  fixup_context?: string;
  /** With wk: `code_review` starts a review of the work item's chain end instead of a slice or fix-up build. `redteam`, `research` and `explore_code` start a job with no work item of its own instead, from `title`, `acceptance` and `validation`. */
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
  /** With a job mode: the work item the job is linked to, if any — a job names it this way, never with `wk`. Refused on every other form. */
  work_item?: string;
  /** Model alias from the registry. With wk or a job mode, also names the written handoff's `allowed_agents` (`['*']` when omitted). */
  model?: string;
  backend?: string;
  effort?: string;
  preflight?: boolean;
  verbose?: boolean;
  startupTimeoutMs?: number;
  /** Grants the build may need, with wk or a job mode; each starts empty when omitted (a fix-up copies it from the handoff it repairs instead). Refused together with `mode: code_review`. */
  credentials?: string[];
  web?: boolean;
  runtime_envs?: string[];
  data_mounts?: string[];
  export_mounts?: string[];
  timeout_secs?: number;
  /** With wk, a fix-up of wk, or a job mode: vars written into the handoff (a fix-up copies it from the handoff it repairs when omitted). Refused together with `mode: code_review`, whose envelope is set from the implement handoff. */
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
  /** The write scope written into the handoff; present only when this call wrote it (the wk-driven slice or fix-up form) — a caller-supplied handoff or a review carries none. */
  writeScope?: string[];
  /** Present only for the `mode: code_review` form. */
  review?: DispatchReviewFields;
}

/**
 * Resolves the row the `wk` form builds or fixes up, and its title (`createHandoff`
 * needs it for `subject`, which it does not derive on its own). Mirrors
 * `create-handoff.ts`'s own `wiki/issues/<wk>.md` read and `readSlices` call so
 * a missing file or a missing table refuses the same way `createHandoff` does.
 * With `slice` given, a row that does not match it is NOT refused here — the
 * placeholder title is dropped on the floor once `createHandoff`'s own
 * `resolveSliceOpts` gives the authoritative "no such slice" refusal.
 */
async function resolveWorkItemSliceRow(
  targetDir: string,
  wk: string,
  slice: string | undefined,
): Promise<DispatchResult<{ slice: string; title: string }>> {
  const wkRelativePath = `wiki/issues/${wk}.md`;
  let wkText: string;
  try {
    wkText = await readFile(join(targetDir, wkRelativePath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${wkRelativePath} not found in ${targetDir}.`, err);
  }

  const slices = readSlices(wkText);
  if (!slices.ok) return fail('PARSE_ERROR', `${wkRelativePath}: ${slices.message}`, slices);
  if (slices.data.length === 0) {
    return fail(
      'MISSING_FIELD',
      `${wkRelativePath} has no "## Slices" table. Pass slice, naming a row of one, or add one row to the table.`,
    );
  }

  if (slice !== undefined) {
    const row = slices.data.find((candidate) => candidate.id === slice);
    return ok({ slice, title: row?.title ?? slice });
  }

  if (slices.data.length > 1) {
    return fail(
      'MISSING_FIELD',
      `${wkRelativePath} has several slices; pass slice to pick one. Its slices are: ${slices.data.map((row) => row.id).join(', ')}.`,
    );
  }

  const [only] = slices.data;
  return ok({ slice: only.id, title: only.title });
}

/**
 * The `mode: code_review` form: finds `wk`'s own chain end (`findWorkItemChainHead`), hands its
 * id to `deriveReview` (unchanged — the whole-chain/fix-up split, the range, the evidence and the
 * `SLICES_UNDELIVERED`/`SLICE_NOT_READY`/already-covered refusals all stay its own, with the same
 * codes), then starts the review handoff it writes exactly as `dispatch` does for a caller-supplied
 * `handoff` path. `handoff` given alongside `mode: code_review` is refused `INVALID_HANDOFF`, naming
 * both; no `wk` is refused `MISSING_FIELD`, naming `wk`; any of `REVIEW_FORM_FORBIDDEN_FIELDS` given
 * is refused `INVALID_HANDOFF`, naming every one given.
 *
 * No chain end at all (`findWorkItemChainHead` gives `null`) is refused `BAD_RECORD`, naming `wk`
 * and saying it has nothing unmerged to review; two chain ends come back as `findWorkItemChainHead`'s
 * own `SLICE_NOT_READY`/`two_chain_heads` refusal, unchanged. A refusal from the launch step removes
 * the review handoff `deriveReview` wrote; its id is not reused.
 */
async function dispatchCodeReview(opts: DispatchCallOpts): Promise<DispatchResult<DispatchOutcome>> {
  if (opts.handoff !== undefined) {
    return fail(
      'INVALID_HANDOFF',
      'mode: code_review takes wk, not handoff: a review is derived from the work item\'s own chain ' +
        'end, never a caller-supplied handoff path. Got mode and handoff.',
    );
  }

  if (opts.wk === undefined) {
    return fail('MISSING_FIELD', 'mode: code_review needs wk: the work item whose chain end it reviews.');
  }

  const extra = REVIEW_FORM_FORBIDDEN_FIELDS.filter((field) => opts[field] !== undefined);
  if (extra.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      'mode: code_review derives its envelope from the implement handoff it reviews; its only other ' +
        `inputs are wk, model, backend, effort, preflight and verbose. Got also: ${extra.join(', ')}.`,
    );
  }

  const targetDir = resolve(opts.dir);

  const head = await findWorkItemChainHead(targetDir, opts.wk);
  if (!head.ok) return head;
  if (head.data === null) {
    return fail(
      'BAD_RECORD',
      `${opts.wk} has nothing unmerged to review: no implement delivery of this work item is still unmerged.`,
    );
  }

  const derived = await deriveReview({ dir: opts.dir, handoff_id: head.data.hoId });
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
    await rm(derived.data.reviewPath, { force: true });
    return launched;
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
 * `createHandoff` writes for the same explicit fields (`subject` the `title`,
 * `allowed_agents` the named `model` or `['*']`), then starts it exactly as `dispatch` does
 * for a caller-supplied `handoff` path. A job names no work item of its own through `wk`: it
 * is linked to one, if any, only through `work_item`.
 *
 * `JOB_FORM_MIX_FIELDS` (`handoff`, `wk`, `slice`, `fixup_context`) given with a job mode is
 * refused `INVALID_HANDOFF`, naming every one given — a job never runs a caller-supplied file
 * or names a slice or a fix-up. Every refusal `createHandoff` and admission give for a job
 * handoff (`MISSING_FIELD` for a missing `title`, `acceptance` or `validation`;
 * `ENVELOPE_EXCEEDS_MODE` for `write_scope`, `web: true` outside `research`, or `runtime_envs`,
 * none of which a job mode other than `implement` may declare) is given here too, with the
 * same code. A refusal after the write removes the handoff file, as for every other form.
 */
async function dispatchJob(opts: DispatchCallOpts & { mode: JobMode }): Promise<DispatchResult<DispatchOutcome>> {
  const mixExtra = JOB_FORM_MIX_FIELDS.filter((field) => opts[field] !== undefined);
  if (mixExtra.length > 0) {
    return fail(
      'INVALID_HANDOFF',
      `mode: ${opts.mode} is a job with no work item of its own: it takes no handoff, wk, slice or ` +
        `fixup_context. A job names a linked work item, if any, with work_item. Got also: ${mixExtra.join(', ')}.`,
    );
  }

  const created = await createHandoff({
    dir: opts.dir,
    title: opts.title,
    mode: opts.mode,
    subject: opts.title ?? '',
    allowed_agents: opts.model ? [opts.model] : ['*'],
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
    timeout_secs: opts.timeout_secs,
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
    await rm(created.data.handoffPath, { force: true });
    return launched;
  }

  return ok({ ...launched.data, handoffRelativePath: created.data.handoffRelativePath, writeScope: created.data.writeScope });
}

/**
 * The one function that picks what a `dispatch` call means and runs it: `handoff` runs
 * that file; `wk` writes the handoff `createHandoff` would write for the work item's row
 * (the slice form, as `dispatchFromWorkItem` did before this), or, with `fixup_context`
 * also given, a fix-up of the work item's last unmerged delivery — then starts the run
 * exactly as it does for a caller-supplied `handoff` path. `wk` with `mode: code_review`
 * (`dispatchCodeReview`, above) starts a review of the work item's chain end instead, and a
 * job `mode` (`dispatchJob`, above) starts a job with no work item of its own instead.
 *
 * `handoff` accepts no other input than `model`, `backend`, `effort`, `preflight` and
 * `verbose`: it is refused `INVALID_HANDOFF`, naming every other field given, because
 * those fields belong to the `wk` form or the job form. `fixup_context` given without `wk` is
 * refused `INVALID_HANDOFF`, naming both — a fix-up names the work item it repairs, regardless
 * of whether `handoff` is also given. Neither `handoff` nor `wk` nor a job `mode` is refused
 * `MISSING_FIELD`. A job-only field (`JOB_ONLY_FIELDS`) given on the `handoff` or `wk` form is
 * refused `INVALID_HANDOFF`, naming every one given; the same fields given on `mode: code_review`
 * are refused inside `dispatchCodeReview` (`REVIEW_FORM_FORBIDDEN_FIELDS` already carries them).
 *
 * For the `wk` form, every refusal `createHandoff` gives for the row (or, for a fix-up,
 * for the fix-up) is given here too, with the same code. The fix-up form finds the work
 * item's chain end itself (`findWorkItemChainHead`) and passes it to `createHandoff` as
 * `base_ref` — the one fix-up check this function owns, because there is no chain end to
 * pass when there is none: that case is refused `INVALID_HANDOFF` here, the same message
 * `createHandoff` gives for it. A blank `fixup_context` is refused `MISSING_FIELD`, naming
 * the input, before any chain lookup. Every other fix-up refusal (`FIXUP_LIMIT`,
 * `SLICE_NOT_READY` — `conflicts_with_head`, `two_chain_heads` — and the rest) comes from
 * `createHandoff` itself, reached with `base_ref` already set.
 *
 * No refused call leaves a handoff file behind: a refusal from the launch step (an unknown
 * model, an active run, admission) removes the file the earlier `createHandoff` call wrote;
 * the handoff id it used is not reused, which is acceptable.
 */
export async function dispatch(opts: DispatchCallOpts): Promise<DispatchResult<DispatchOutcome>> {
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
      `${JOB_ONLY_FIELDS.join(', ')} belong to a job with no work item of its own (mode: redteam, ` +
        `research or explore_code); handoff, wk and mode: code_review take none of them. ` +
        `Got also: ${jobOnlyGiven.join(', ')}.`,
    );
  }

  const fixupGiven = opts.fixup_context !== undefined;

  if (fixupGiven && opts.wk === undefined) {
    return fail(
      'INVALID_HANDOFF',
      'fixup_context needs wk: a fix-up names the work item whose last unmerged delivery it repairs. ' +
        'Got fixup_context without wk.',
    );
  }

  if (opts.handoff !== undefined) {
    const extra = WK_FORM_FIELDS.filter((field) => opts[field] !== undefined);
    if (extra.length > 0) {
      return fail(
        'INVALID_HANDOFF',
        `handoff runs that file; its only other inputs are ${HANDOFF_FORM_FIELDS.join(', ')}. ` +
          `Got also: ${extra.join(', ')}.`,
      );
    }

    const launch = opts.launch ?? launchDispatchBackground;
    const launched = await launch({
      dir: opts.dir,
      handoff: opts.handoff,
      model: opts.model,
      backend: opts.backend,
      effort: opts.effort,
      preflight: opts.preflight,
      verbose: opts.verbose,
      startupTimeoutMs: opts.startupTimeoutMs,
    });
    if (!launched.ok) return launched;
    return ok({ ...launched.data, handoffRelativePath: opts.handoff });
  }

  if (opts.wk === undefined) {
    return fail('MISSING_FIELD', 'Exactly one of handoff and wk must be given.');
  }

  const targetDir = resolve(opts.dir);

  const row = await resolveWorkItemSliceRow(targetDir, opts.wk, opts.slice);
  if (!row.ok) return row;

  if (fixupGiven && opts.fixup_context!.trim() === '') {
    return fail('MISSING_FIELD', 'fixup_context must not be blank.');
  }

  let baseRef: string | undefined;
  if (fixupGiven) {
    const head = await findWorkItemChainHead(targetDir, opts.wk);
    if (!head.ok) return head;
    if (head.data === null) {
      return fail(
        'INVALID_HANDOFF',
        `A fix-up repairs the last unmerged delivery of ${opts.wk}, and it has none. Next step: stop and report ` +
          '(a change to merged work is an operator decision).',
      );
    }
    baseRef = `dispatch/${head.data.hoId}`;
  }

  const allowedAgents = opts.model ? [opts.model] : ['*'];

  const created = await createHandoff({
    dir: opts.dir,
    wk: opts.wk,
    slice: row.data.slice,
    subject: row.data.title,
    allowed_agents: allowedAgents,
    base_ref: baseRef,
    fixup_context: opts.fixup_context,
    credentials: opts.credentials,
    web: opts.web,
    runtime_envs: opts.runtime_envs,
    data_mounts: opts.data_mounts,
    export_mounts: opts.export_mounts,
    timeout_secs: opts.timeout_secs,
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
    await rm(created.data.handoffPath, { force: true });
    return launched;
  }

  return ok({ ...launched.data, handoffRelativePath: created.data.handoffRelativePath, writeScope: created.data.writeScope });
}
