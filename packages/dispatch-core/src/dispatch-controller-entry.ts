/**
 * v2 dispatch background controller (dispatch v2, PLN-0004 S1 Wave 2a).
 *
 * The v2 analog of `controller-entry.ts` (v1). Runs as a detached child
 * process spawned by `dispatch-background.ts`: receives a pre-minted run id
 * from the launcher (identity injection downward — the orchestrator mints,
 * controller and pipeline share the same dir), writes `state.json`
 * (schema_version 2) with a `running` status, starts a 120s heartbeat,
 * awaits the synchronous `runDispatch()` pipeline, then writes the terminal
 * `state.json` UNCONDITIONALLY in a `finally` — UNLESS the SIGTERM cancel
 * handler has already started, in which case the handler's own write and
 * `exit(143)` are the controller's only exit (see `main()` below).
 *
 * That unconditional terminal write is the point of this rewrite: v1's
 * `controller-entry.ts` gates its terminal write on a `metadataDir` that is
 * only set once a `run_created` event fires (see `controller-entry.ts`),
 * which is exactly the WK-0013 staleness class — a run whose terminal write
 * gets skipped leaves `state.json` stuck reporting `running` forever. Here
 * the terminal write always happens, on every exit path, including a thrown
 * pipeline error (`deriveTerminalFields` handles the thrown-pipeline path
 * explicitly).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getClonePathForRun } from './clone.js';
import { computeTranscriptSha256 } from './capture.js';
import type { DispatchResult } from './errors.js';
import {
  FORWARDER_EXIT_TIMEOUT_MS,
  SALVAGE_BUDGET_MS,
  runDispatch,
  type CancelCleanupReport,
  type CancelHandle,
  type CancelPhase,
  type DispatchResult2,
} from './pipeline.js';
import { parseHandoff, type HandoffMode } from './ho.js';
import { getRunDir } from './paths.js';
import { writeJsonAtomic } from './run-state.js';

/** v2 heartbeat cadence (operator ruling 2026-09-07, s1-rulings #4): 120s, not v1's 1s. */
export const V2_HEARTBEAT_INTERVAL_MS = 120_000;

/**
 * Bound on the cancel cleanup closure the SIGTERM handler awaits when the
 * worker had already finished (phase `done`): two forwarder waits (SIGTERM
 * then SIGKILL, each `FORWARDER_EXIT_TIMEOUT_MS`) plus 5s for the scrub
 * itself.
 */
export const CANCEL_CLEANUP_TIMEOUT_MS = 2 * FORWARDER_EXIT_TIMEOUT_MS + 5_000;

/**
 * Bound on the cancel cleanup closure when the worker had NOT already
 * finished (phase `before`, `running`, or `salvaging`) — here the pipeline's
 * own `finally` runs the cleanup, which may include a full salvage attempt,
 * so the bound adds `SALVAGE_BUDGET_MS` on top of the plain cleanup bound.
 */
export const CANCEL_SALVAGE_TIMEOUT_MS = CANCEL_CLEANUP_TIMEOUT_MS + SALVAGE_BUDGET_MS;

/**
 * Holds the one `CancelHandle` `main()`'s `registerCancelCleanup` callback
 * receives from the pipeline. `register()` may run before or after
 * `start()` (the pipeline registers its handle during setup, step 12f; a
 * SIGTERM may arrive before or after that point) — when `start()` has
 * already run, a late `register()` call latches the handle at once, so a
 * cancel that arrived before the handle existed still takes effect the
 * moment it does.
 */
export interface CancelHandleSlot {
  /** `main()`'s `registerCancelCleanup` callback: stores the handle; if `start()` has already run, calls `handle.latch()` at once. */
  register(handle: CancelHandle): void;
  /** Marks the cancel as started and returns the stored handle, if any. */
  start(): CancelHandle | undefined;
  /** The stored handle, if any. */
  get(): CancelHandle | undefined;
}

export function createCancelHandleSlot(): CancelHandleSlot {
  let handle: CancelHandle | undefined;
  let started = false;
  return {
    register(h: CancelHandle): void {
      handle = h;
      if (started) {
        handle.latch();
      }
    },
    start(): CancelHandle | undefined {
      started = true;
      return handle;
    },
    get(): CancelHandle | undefined {
      return handle;
    },
  };
}

/**
 * SIGTERM to the caller's own process group. Never throws: a failed kill
 * (ESRCH when the process leads no group, EPERM) is logged with its error
 * code and the handler goes on.
 */
export function signalOwnGroup(
  log: (line: string) => void,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => {
    process.kill(pid, signal);
  },
): void {
  try {
    kill(-process.pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown';
    log(`[dispatch] warning: could not signal own process group (${code}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Deps `installCancelHandler` needs; the handler registers nothing itself. */
export interface CancelHandlerDeps {
  handles: CancelHandleSlot;
  signalOwnGroup(): void;
  stopHeartbeat(): void;
  /** After this call, `writeState` drops every write except the handler's own. */
  markCancelled(): void;
  /** Awaits the controller's serialized write chain. */
  flushWrites(): Promise<void>;
  /** Settles (never rejects) once `main()`'s `runDispatch` call has settled. */
  pipelineSettled(): Promise<void>;
  writeCancelled(report: CancelCleanupReport | undefined): void;
  exit(code: number): void;
  log(line: string): void;
}

/** Awaits `promise`, bounded by `timeoutMs`. Calls `onTimeout` if the bound elapses first, `onError` if `promise` rejects; resolves `undefined` in either case, the resolved value otherwise. */
function awaitBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  onError: (err: unknown) => void,
): Promise<T | undefined> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      resolvePromise(undefined);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onError(err);
        resolvePromise(undefined);
      },
    );
  });
}

/**
 * Build the SIGTERM handler.
 *
 * Steps 1-2 are synchronous, run before any `await`, and sit in one
 * `try`/`catch` so a throw from `latch()` or `signalOwnGroup()` is logged and
 * never becomes an unhandled rejection that kills the controller:
 *   1. `deps.handles.start()` then `handle?.latch()` — captures the phase.
 *   2. Unless the captured phase is `salvaging` (a salvage already running
 *      would die with its own bash/git children), `deps.signalOwnGroup()` —
 *      stops every non-detached child (the forwarder, any setup child).
 * Step 3: `markCancelled`, `stopHeartbeat`, `flushWrites`.
 * Step 4, by phase: `done` awaits `handle.cleanup()` bounded by
 * `CANCEL_CLEANUP_TIMEOUT_MS`; anything else (`before`, `running`,
 * `salvaging`, or no handle yet) awaits `pipelineSettled()` bounded by
 * `CANCEL_SALVAGE_TIMEOUT_MS` and then, if settled in time, `handle.cleanup()`
 * (the same promise the pipeline's own `finally` already awaited).
 * Step 5: `writeCancelled(report)`, `flushWrites`, `exit(143)`.
 *
 * The returned closure keeps its in-flight promise: a second call while the
 * first runs logs one line and returns that same promise, so the cleanup
 * never runs twice.
 */
export function installCancelHandler(deps: CancelHandlerDeps): () => Promise<void> {
  let inFlight: Promise<void> | null = null;

  const run = async (): Promise<void> => {
    let phase: CancelPhase | undefined;
    try {
      const handle = deps.handles.start();
      phase = handle?.latch();
      if (phase !== 'salvaging') {
        deps.signalOwnGroup();
      }
    } catch (err) {
      deps.log(`[dispatch] warning: cancel handler latch/signal step failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    deps.markCancelled();
    deps.stopHeartbeat();
    await deps.flushWrites();

    let report: CancelCleanupReport | undefined;
    if (phase === 'done') {
      report = await awaitBounded(
        deps.handles.get()?.cleanup() ?? Promise.resolve<CancelCleanupReport>({}),
        CANCEL_CLEANUP_TIMEOUT_MS,
        () => deps.log(`[dispatch] warning: cancel cleanup did not finish within ${CANCEL_CLEANUP_TIMEOUT_MS}ms; continuing.`),
        (err) => deps.log(`[dispatch] warning: cancel cleanup failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    } else {
      const settled = await awaitBounded(
        deps.pipelineSettled().then(() => true as const),
        CANCEL_SALVAGE_TIMEOUT_MS,
        () => deps.log(`[dispatch] warning: pipeline did not settle within ${CANCEL_SALVAGE_TIMEOUT_MS}ms; continuing.`),
        () => {
          // pipelineSettled() never rejects (its contract); nothing to log.
        },
      );
      if (settled) {
        const handle = deps.handles.get();
        if (handle) {
          report = await handle.cleanup().catch((err) => {
            deps.log(`[dispatch] warning: cancel cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          });
        }
      }
    }

    deps.writeCancelled(report);
    await deps.flushWrites();
    deps.exit(143);
  };

  return (): Promise<void> => {
    if (inFlight !== null) {
      deps.log('[dispatch] cancel handler already running; ignoring repeated signal.');
      return inFlight;
    }
    inFlight = run();
    return inFlight;
  };
}

/** s1-rulings ruling 5's v2 run-state status vocabulary. `blocked`/`partial` retired (DEC-0010). */
export type V2RunStatus =
  | 'running'
  | 'delivered'
  | 'failed'
  | 'refused'
  | 'timed_out'
  | 'cancelled';

/** s1-rulings ruling 5: v2 run state is ONE file, `<runDir>/state.json`, `schema_version: 2`. */
export interface V2RunState {
  schema_version: 2;
  run_id: string;
  handoff_id: string;
  /**
   * The handoff's own `work_item` declaration, recorded at this run's first write —
   * `null` when the handoff declares none (every mode but implement, and an implement handoff
   * with no work_item, which admission refuses before a run ever starts). Read directly by
   * `findActiveWorkItemRun` (work-item-chain.ts), which checks run states alone for an active
   * implement run of a work item and never parses the handoff file to learn this.
   */
  work_item: string | null;
  /** The handoff's own `slice` declaration at this run's first write — `null` when the handoff declares none. */
  slice: string | null;
  /** The handoff's own `mode` at this run's first write — read by `findActiveWorkItemRun` alongside `work_item`. */
  mode: HandoffMode;
  model: string;
  status: V2RunStatus;
  pid: number;
  pgid: number;
  started_at: string;
  heartbeat_at: string;
  completed_at: string | null;
  outcome: string | null;
  delivery_status: string | null;
  branch: string | null;
  error: string | null;
  /** The reason code the run's outcome carries, when there is one (absent for a plain `delivered`) — mirrors the response doc's own `reason` field. */
  reason?: string;
  /** WK-0136: captured stderr tail (spawn-isolated.ts's `SpawnResult.stderr`) from a worker-exit failure. Optional — absent on `running` state and on older run bundles predating this field. */
  error_detail?: string | null;
  /** WK-0244/WK-0260: watchdog-kill diagnostics (record AC4) — the effective per-HO timeout in effect at the kill, in seconds. Present only on a watchdog-timeout terminal write; absent for every other outcome. */
  configured_limit_seconds?: number;
  /** Elapsed seconds between `started_at` and this terminal write, not between `started_at` and the watchdog firing — a kept-work land (below) runs between the two, so on a killed run this includes the land time. Present only alongside `configured_limit_seconds`. */
  elapsed_seconds?: number;
  /** WK-0244/WK-0260: age in seconds of the last `heartbeat_at` at the moment of the kill, before this terminal write's own `heartbeat_at` touch-up. Present only alongside `configured_limit_seconds`. */
  heartbeat_age_seconds?: number;
  /** The kept-work outcome (pipeline.ts's `SalvageStatus`) — present whenever a land was attempted, not only on a watchdog kill. */
  salvage_status?: string;
  /** The landed commit sha, present alongside `salvage_status` when it is not `failed`/`skipped_advisory`; `null` otherwise. */
  kept_commit?: string | null;
  /** The clone path a *failed* land (or a `teardownExhausted` end) kept instead of removing. Present whenever a clone was kept. */
  kept_clone?: string;
  /** Set only on a `teardownExhausted` end — the worker's own exit was never confirmed, only bwrap's, so no salvage was attempted at all. */
  worker_exit_confirmed?: false;
  /**
   * The effective worker watchdog bound (seconds), resolved once per run by
   * `runDispatchCore`'s `onWorkerLimitResolved` callback and spread onto
   * every subsequent write (running, heartbeat, terminal, cancelled) —
   * `wait-for-run`'s watcher derives its own default timeout from this,
   * falling back to `DEFAULT_WORKER_TIMEOUT_SECONDS` + `WATCH_HEADROOM_SECONDS`
   * (3,960s; wait.ts) when absent. Absent in the brief window between the
   * initial write and the callback firing, and absent for good on a run
   * refused before that callback ever runs (a bad handoff, or a failed
   * admission check) — not every run reaches the point where the bound
   * resolves.
   */
  worker_limit_seconds?: number;
  /** Lowercase hex SHA-256 of this run's `worker-output.log` bytes (`computeTranscriptSha256`, capture.ts), spread in by `transcriptStateField` at the normal terminal write only — absent on a cancelled write and on any run whose log is missing. */
  transcript_sha256?: string;
}

export interface ControllerArgv {
  dir: string;
  handoff: string;
  model: string;
  backend: string;
  runId?: string;
  effort?: string;
  preflight: boolean;
}

/** Parse controller argv. Exported for direct unit testing. */
export function parseControllerArgv(argv: string[]): ControllerArgv {
  let dir = '';
  let handoff = '';
  let model = '';
  let backend = '';
  let runId: string | undefined;
  let effort: string | undefined;
  let preflight = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1]) {
      dir = argv[i + 1]!;
      i++;
    } else if (arg === '--handoff' && argv[i + 1]) {
      handoff = argv[i + 1]!;
      i++;
    } else if (arg === '--model' && argv[i + 1]) {
      model = argv[i + 1]!;
      i++;
    } else if (arg === '--backend' && argv[i + 1]) {
      backend = argv[i + 1]!;
      i++;
    } else if (arg === '--run-id' && argv[i + 1]) {
      runId = argv[i + 1]!;
      i++;
    } else if (arg === '--effort' && argv[i + 1]) {
      effort = argv[i + 1]!;
      i++;
    } else if (arg === '--no-preflight') {
      preflight = false;
    }
  }

  if (!dir || !handoff || !model || !backend) {
    console.error(
      'Usage: dispatch-controller-entry --dir <path> --handoff <rel-path> --model <alias> --backend <name> [--run-id <id>] [--effort <level>] [--no-preflight]',
    );
    process.exit(2);
  }

  return { dir, handoff, model, backend, runId, effort, preflight };
}

/**
 * Build the initial `running` state.json payload. Exported for direct unit testing.
 * `workItem`/`slice` are the handoff's own declarations (`null` when it declares none);
 * `mode` is the handoff's own mode — all three are recorded once, here, at the run's first
 * write, since the handoff itself never changes after a run starts.
 */
export function buildRunningState(opts: {
  runId: string;
  handoffId: string;
  workItem: string | null;
  slice: string | null;
  mode: HandoffMode;
  model: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
}): V2RunState {
  return {
    schema_version: 2,
    run_id: opts.runId,
    handoff_id: opts.handoffId,
    work_item: opts.workItem,
    slice: opts.slice,
    mode: opts.mode,
    model: opts.model,
    status: 'running',
    pid: opts.pid,
    pgid: opts.pid,
    started_at: opts.startedAt,
    heartbeat_at: opts.heartbeatAt,
    completed_at: null,
    outcome: null,
    delivery_status: null,
    branch: null,
    error: null,
  };
}

export interface TerminalFields {
  status: V2RunStatus;
  outcome: string | null;
  delivery_status: string | null;
  branch: string | null;
  error: string | null;
  /** The reason code the run's outcome carries, when there is one (absent for a plain `delivered`) — see `V2RunState`'s doc. */
  reason?: string;
  /** WK-0136: captured stderr tail, extracted from a `fail()` detail payload shaped like `SpawnResult`. Omitted (rather than null) when no such detail was captured, so existing exact-shape assertions of the pre-WK-0136 fields stay unaffected. */
  error_detail?: string | null;
  /** WK-0244/WK-0260: record AC4's kill diagnostics — see `TerminalTiming`'s doc below. Omitted, like `error_detail`, when not applicable. */
  configured_limit_seconds?: number;
  elapsed_seconds?: number;
  heartbeat_age_seconds?: number;
  /** The kept-work outcome and commit — see `V2RunState`'s doc (present whenever a land was attempted, not only on a watchdog kill). */
  salvage_status?: string;
  kept_commit?: string | null;
  /** The clone path a failed salvage (or a `teardownExhausted` end) kept — see `V2RunState`'s doc. */
  kept_clone?: string;
  /** Set only on a `teardownExhausted` end — see `V2RunState`'s doc. */
  worker_exit_confirmed?: false;
}

/**
 * Wall-clock inputs `deriveTerminalFields` needs to compute the AC4 kill
 * diagnostics — supplied by `main()` from its own in-memory `startedAt` and
 * last-written `state.heartbeat_at` (neither of which `pipeline.ts` can see;
 * WK-0244's response explains why). Optional on `deriveTerminalFields`
 * itself so every pre-existing 2-arg call site/test keeps working unchanged
 * (rule 25) — timing is only needed on the watchdog-kill path, detected via
 * `extractConfiguredLimitSeconds` below.
 */
export interface TerminalTiming {
  startedAt: string;
  heartbeatAt: string;
  now: string;
}

/**
 * Extract the captured stderr tail from a `fail()` call's `detail` payload
 * (WK-0136). `detail` is `unknown` — most `DispatchErrorCode`s never attach
 * one, and the ones that do (admission/model/clone/etc.) carry shapes with no
 * `stderr` field. pipeline.ts's own `SpawnResult` (spawn-isolated.ts) is the
 * shape that does: passed as `detail` on the worker-exit `fail('PIPELINE_FAILED',
 * ...)` calls. Duck-typed rather than cast, since `detail`'s static type
 * carries no shape information. Returns null for a missing/non-matching
 * detail or an empty stderr string, so callers can treat null as "nothing to
 * report" uniformly.
 */
function extractStderrTail(detail: unknown): string | null {
  if (typeof detail !== 'object' || detail === null || !('stderr' in detail)) return null;
  const { stderr } = detail as { stderr: unknown };
  return typeof stderr === 'string' && stderr.length > 0 ? stderr : null;
}

/**
 * Extract the effective watchdog limit (seconds) from a `fail()` call's
 * `detail` payload (WK-0244/WK-0260). Every watchdog-timeout `fail(
 * 'PIPELINE_FAILED', ...)` in pipeline.ts attaches `configured_limit_seconds`
 * onto its detail object; no other failure does. Duck-typed like
 * `extractStderrTail` above, for the same reason — `detail` is `unknown`.
 * A non-null return is this function's way of telling `deriveTerminalFields`
 * "this is a watchdog kill", not just "there happens to be a number here".
 */
function extractConfiguredLimitSeconds(detail: unknown): number | null {
  if (typeof detail !== 'object' || detail === null || !('configured_limit_seconds' in detail)) return null;
  const { configured_limit_seconds } = detail as { configured_limit_seconds: unknown };
  return typeof configured_limit_seconds === 'number' ? configured_limit_seconds : null;
}

/**
 * Extract the kept-work outcome from a `fail()` call's `detail` payload —
 * pipeline.ts merges `salvage_status`/`kept_commit` onto every run end
 * that lands kept work, not only a watchdog kill, so this is no longer gated
 * behind `extractConfiguredLimitSeconds`. A missing/malformed value degrades to
 * both fields staying absent rather than throwing.
 */
function extractSalvageFields(detail: unknown): { status: string; commit: string | null } | null {
  if (typeof detail !== 'object' || detail === null || !('salvage_status' in detail)) return null;
  const { salvage_status, kept_commit } = detail as { salvage_status: unknown; kept_commit: unknown };
  if (typeof salvage_status !== 'string') return null;
  return { status: salvage_status, commit: typeof kept_commit === 'string' ? kept_commit : null };
}

/** Extract the clone path a failed salvage (or a `teardownExhausted` end) kept — pipeline.ts merges `kept_clone` onto the `fail()` detail whenever a clone was kept. */
function extractKeptClone(detail: unknown): string | null {
  if (typeof detail !== 'object' || detail === null || !('kept_clone' in detail)) return null;
  const { kept_clone } = detail as { kept_clone: unknown };
  return typeof kept_clone === 'string' ? kept_clone : null;
}

/** Extract the `teardownExhausted` marker — pipeline.ts sets `worker_exit_confirmed: false` on the `fail()` detail only for that case. */
function extractWorkerExitConfirmedFalse(detail: unknown): boolean {
  if (typeof detail !== 'object' || detail === null || !('worker_exit_confirmed' in detail)) return false;
  return (detail as { worker_exit_confirmed: unknown }).worker_exit_confirmed === false;
}

/** Whole seconds between two ISO timestamps, `later` minus `earlier`. */
function secondsBetween(earlier: string, later: string): number {
  return Math.round((new Date(later).getTime() - new Date(earlier).getTime()) / 1000);
}

/**
 * `kept_clone` for the SIGTERM handler's own cancelled write: the cleanup
 * report's own value when it carries one; otherwise the run's
 * clone directory, but only when it still exists at the moment this handler
 * writes — a stop after the worker finished (whose cleanup report never ran
 * a salvage at all) and a stop whose pipeline did not settle within its
 * bound both leave a clone behind with no `kept_clone` of their own, and
 * this is the one place that names it instead of leaving the stop silent
 * until the 24h orphan sweep. Exported — and taking the existence check as a
 * plain boolean rather than probing the filesystem itself — so this mapping
 * is directly testable without running `main()`.
 */
export function resolveCancelledKeptClone(
  report: CancelCleanupReport | undefined,
  clonePath: string,
  clonePathExists: boolean,
): string | undefined {
  if (report?.kept_clone !== undefined) return report.kept_clone;
  return clonePathExists ? clonePath : undefined;
}

/**
 * `{ transcript_sha256: <hex> }` for this run's `worker-output.log`
 * (`computeTranscriptSha256`, capture.ts), or `{}` when the log is missing
 * — spread directly onto the state object so a missing log adds no field
 * at all rather than a null. Exported for direct unit testing, same as
 * `resolveCancelledKeptClone` above.
 */
export function transcriptStateField(runDir: string): { transcript_sha256?: string } {
  const sha256 = computeTranscriptSha256(runDir);
  return sha256 !== null ? { transcript_sha256: sha256 } : {};
}

/**
 * Map a `runDispatch()` result (or a thrown pipeline error) to the terminal
 * `state.json` fields. Pure and exported for direct unit testing — this is
 * the "controller state-writing logic" the S1 Wave 2a unit tests exercise
 * without spawning a real process or running the real pipeline.
 *
 * Delivery-gate refusals (`refused_out_of_scope` / `secret_in_diff`) are DATA,
 * not errors (s1-rulings ruling 2) — the pipeline ran correctly, the WORK was
 * refused, so `error` stays null for those; `delivery_status` already carries
 * the refusal reason (and the response doc / quarantine diff carry the
 * detail). `error` is reserved for cases where the pipeline itself did not
 * complete cleanly: a thrown exception, an `ok:false` pipeline result, or a
 * delivery-script-level `conflict`/`error`.
 *
 * `status` and `outcome` are the run's outcome as the response doc records
 * it (capture.ts's `deriveVerdict`), copied straight off `result.data.outcome`.
 * `delivery_status` is the delivery gate's own result — a separate fact, not
 * a fallback for `outcome`.
 *
 * `timing` (WK-0244/WK-0260, record AC4) supplies the wall-clock inputs for
 * the kill diagnostics; it is only consulted on the watchdog-timeout path
 * (`extractConfiguredLimitSeconds(result.detail)` non-null) and is otherwise
 * ignored, so omitting it is correct for every other outcome.
 */
export function deriveTerminalFields(
  result: DispatchResult<DispatchResult2> | null,
  thrown: unknown,
  timing?: TerminalTiming,
): TerminalFields {
  if (thrown !== null && thrown !== undefined) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return { status: 'failed', outcome: null, delivery_status: null, branch: null, error: message };
  }

  if (!result) {
    return {
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'Pipeline produced no result.',
    };
  }

  if (!result.ok) {
    const terminal: TerminalFields = {
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: `${result.error}: ${result.message}`,
    };
    const stderrTail = extractStderrTail(result.detail);
    if (stderrTail !== null) terminal.error_detail = stderrTail;
    const configuredLimitSeconds = extractConfiguredLimitSeconds(result.detail);
    if (configuredLimitSeconds !== null && timing) {
      terminal.configured_limit_seconds = configuredLimitSeconds;
      terminal.elapsed_seconds = secondsBetween(timing.startedAt, timing.now);
      terminal.heartbeat_age_seconds = secondsBetween(timing.heartbeatAt, timing.now);
    }
    // salvage_status/kept_commit/kept_clone are written by EVERY run
    // end that landed kept work, not only a watchdog kill — decoupled from
    // configured_limit_seconds/timing above, which stay watchdog-only.
    const salvage = extractSalvageFields(result.detail);
    if (salvage !== null) {
      terminal.salvage_status = salvage.status;
      terminal.kept_commit = salvage.commit;
    }
    const keptClone = extractKeptClone(result.detail);
    if (keptClone !== null) terminal.kept_clone = keptClone;
    if (extractWorkerExitConfirmedFalse(result.detail)) terminal.worker_exit_confirmed = false;
    return terminal;
  }

  const { delivery, outcome, reason } = result.data;
  // `status` and `outcome` are the run's own outcome (deriveVerdict), not a
  // value derived per delivery.status here — see the doc comment above.
  const status = outcome as V2RunStatus;
  const withReason = (terminal: TerminalFields): TerminalFields => {
    if (reason !== undefined) terminal.reason = reason;
    return terminal;
  };
  switch (delivery.status) {
    case 'delivered':
      return withReason({
        status,
        outcome,
        delivery_status: delivery.status,
        branch: delivery.branch,
        error: null,
      });
    case 'no_changes':
      return withReason({ status, outcome, delivery_status: delivery.status, branch: null, error: null });
    case 'no_delta':
      return withReason({ status, outcome, delivery_status: delivery.status, branch: null, error: null });
    case 'refused_out_of_scope':
      return withReason({ status, outcome, delivery_status: delivery.status, branch: null, error: null });
    case 'secret_in_diff':
      return withReason({ status, outcome, delivery_status: delivery.status, branch: null, error: null });
    case 'conflict': {
      // A conflict's own salvage, when one was attempted, rides on
      // `result.data.salvage` (the `ok` result) rather than a
      // `fail()` detail — the same three fields a failed salvage writes.
      const terminal: TerminalFields = withReason({
        status,
        outcome,
        delivery_status: delivery.status,
        branch: null,
        error: `Delivery conflict: branch already carries a different tree from the same base (existing tree ${delivery.existingTree}, new tree ${delivery.newTree}).`,
      });
      const salvage = result.data.salvage;
      if (salvage) {
        terminal.salvage_status = salvage.status;
        terminal.kept_commit = salvage.keptCommit;
        if (salvage.kept_clone !== undefined) terminal.kept_clone = salvage.kept_clone;
      }
      return terminal;
    }
    case 'error':
      return withReason({ status, outcome, delivery_status: delivery.status, branch: null, error: delivery.message });
    default: {
      const exhaustive: never = delivery;
      return exhaustive;
    }
  }
}

async function main(): Promise<void> {
  const parsedArgv = parseControllerArgv(process.argv.slice(2));
  const dir = resolve(parsedArgv.dir);
  const { handoff, model, preflight } = parsedArgv;

  const parsedHandoff = await parseHandoff(join(dir, handoff));
  if (!parsedHandoff.ok) {
    console.error(`dispatch-controller-entry: failed to parse handoff "${handoff}": ${parsedHandoff.message}`);
    process.exit(2);
  }
  const handoffId = parsedHandoff.data.id;

  // Identity injection: the launcher mints the run id and passes --run-id;
  // controller mints only when invoked standalone (debugging/direct CLI).
  const runId = parsedArgv.runId ?? `RUN-${randomUUID()}`;
  const runDir = getRunDir(dir, handoffId, runId);
  const statePath = join(runDir, 'state.json');

  try {
    await mkdir(runDir, { recursive: true });
  } catch (err) {
    console.error(`dispatch-controller-entry: failed to create run dir ${runDir}: ${String(err)}`);
    process.exit(2);
  }

  const startedAt = new Date().toISOString();
  const pid = process.pid;

  // All state.json writes are serialized through this chain so an in-flight
  // heartbeat write can never complete its rename after the terminal write,
  // which would regress state.json back to `running` (the WK-0013 class).
  let writeChain: Promise<void> = Promise.resolve();
  let state = buildRunningState({
    runId,
    handoffId,
    workItem: parsedHandoff.data.work_item ?? null,
    slice: parsedHandoff.data.slice ?? null,
    mode: parsedHandoff.data.mode,
    model,
    pid,
    startedAt,
    heartbeatAt: startedAt,
  });
  // Set by the SIGTERM handler; after it, only the handler's own
  // `writeCancelled` writes (see the deps below).
  let cancelled = false;

  const writeState = (next: V2RunState): void => {
    if (cancelled) return;
    state = next;
    writeChain = writeChain.then(() => writeJsonAtomic(statePath, state)).catch(() => undefined);
  };

  // The handler's own terminal write, deliberately bypassing the `cancelled`
  // guard above — the same `status`/`heartbeat_at`/`completed_at` fields
  // `stopRun` (stop-run.ts) writes, plus the cleanup's salvage fields when it
  // attempted one. `kept_clone` falls back to this run's own clone directory
  // (`resolveCancelledKeptClone`) when the report carries none —
  // a stop after the worker finished, or one whose pipeline did not settle,
  // reaches this write with no salvage fields of its own, so the clone it
  // leaves behind would otherwise go unnamed until the 24h orphan sweep.
  const writeCancelled = (report: CancelCleanupReport | undefined): void => {
    const now = new Date().toISOString();
    const clonePath = getClonePathForRun(runId);
    const keptClone = resolveCancelledKeptClone(report, clonePath, existsSync(clonePath));
    state = {
      ...state,
      status: 'cancelled',
      heartbeat_at: now,
      completed_at: now,
      ...(report?.salvage_status !== undefined ? { salvage_status: report.salvage_status } : {}),
      ...(report?.kept_commit !== undefined ? { kept_commit: report.kept_commit } : {}),
      ...(keptClone !== undefined ? { kept_clone: keptClone } : {}),
      ...(report?.worker_exit_confirmed !== undefined ? { worker_exit_confirmed: report.worker_exit_confirmed } : {}),
    };
    writeChain = writeChain.then(() => writeJsonAtomic(statePath, state)).catch((err) => {
      console.error(`[dispatch] warning: could not write cancelled state: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  writeState(state);
  await writeChain;

  let shuttingDown = false;
  const heartbeatTimer = setInterval(() => {
    if (shuttingDown) return;
    writeState({ ...state, heartbeat_at: new Date().toISOString() });
  }, V2_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  const handleSlot = createCancelHandleSlot();

  // Resolved as the first statement of the pipeline's own `finally` below,
  // before it awaits `cancelRun` — never rejects, so the cancel handler's own
  // bounded wait on it can never hang the handler.
  let resolvePipelineSettled: () => void = () => {};
  const pipelineSettledPromise = new Promise<void>((resolvePromise) => {
    resolvePipelineSettled = resolvePromise;
  });

  const cancelHandler = installCancelHandler({
    handles: handleSlot,
    signalOwnGroup: () => signalOwnGroup((line) => console.error(line)),
    stopHeartbeat: () => {
      shuttingDown = true;
      clearInterval(heartbeatTimer);
    },
    markCancelled: () => {
      cancelled = true;
    },
    flushWrites: () => writeChain,
    pipelineSettled: () => pipelineSettledPromise,
    writeCancelled,
    exit: (code) => process.exit(code),
    log: (line) => console.error(line),
  });

  // `process.on`, not `once`: a second SIGTERM (including the copy the
  // controller itself receives from `signalOwnGroup`'s self-signal) must
  // reach this guard, which `installCancelHandler`'s in-flight promise
  // absorbs, rather than falling through to the default action and killing
  // the controller mid-salvage. Once started, the handler is the only exit
  // (see the `finally` below).
  let cancelRun: Promise<void> | null = null;
  process.on('SIGTERM', () => {
    cancelRun = cancelHandler();
  });

  let pipelineResult: DispatchResult<DispatchResult2> | null = null;
  let thrown: unknown = null;

  try {
    pipelineResult = await runDispatch({
      dir,
      handoff,
      model,
      backend: parsedArgv.backend,
      effort: parsedArgv.effort,
      runId,
      preflight,
      verbose: false,
      registerCancelCleanup: (handle) => handleSlot.register(handle),
      onWorkerLimitResolved: (seconds) => {
        writeState({ ...state, worker_limit_seconds: seconds });
      },
    });
  } catch (err) {
    thrown = err;
  } finally {
    resolvePipelineSettled();

    if (cancelRun === null) {
      shuttingDown = true;
      clearInterval(heartbeatTimer);

      const now = new Date().toISOString();
      // Capture the last heartbeat BEFORE this terminal write's own heartbeat_at
      // touch-up below overwrites it — WK-0244/WK-0260's heartbeat_age_seconds is
      // the age of that last heartbeat at the moment of the kill, not of the
      // terminal write itself.
      const lastHeartbeatAt = state.heartbeat_at;
      const terminal = deriveTerminalFields(pipelineResult, thrown, { startedAt, heartbeatAt: lastHeartbeatAt, now });
      writeState({
        ...state,
        status: terminal.status,
        heartbeat_at: now,
        completed_at: now,
        outcome: terminal.outcome,
        reason: terminal.reason,
        delivery_status: terminal.delivery_status,
        branch: terminal.branch,
        error: terminal.error,
        error_detail: terminal.error_detail,
        configured_limit_seconds: terminal.configured_limit_seconds,
        elapsed_seconds: terminal.elapsed_seconds,
        heartbeat_age_seconds: terminal.heartbeat_age_seconds,
        salvage_status: terminal.salvage_status,
        kept_commit: terminal.kept_commit,
        kept_clone: terminal.kept_clone,
        worker_exit_confirmed: terminal.worker_exit_confirmed,
        ...transcriptStateField(runDir),
      });
      // Await the chain so the terminal write completes before exit — an
      // in-flight heartbeat write that started before shuttingDown=true will
      // finish first (serialized), then this terminal write wins last.
      await writeChain;
    } else {
      // The cancel handler has started: it is the only exit from here on. No
      // terminal write of this `finally`'s own, and no `process.exit` below —
      // the handler's own write and `exit(143)` are what end the process.
      await cancelRun;
    }
  }

  if (cancelRun === null) {
    process.exit(pipelineResult?.ok === true ? 0 : 1);
  }
}

// Only auto-run when this file is the process entry point (spawned by
// `dispatch-background.ts`), never on import — so `tests/` can import the
// pure helpers above directly without triggering `main()`'s argv parsing
// (which would call `process.exit(2)` under vitest and kill the test run).
// v1's `controller-entry.ts` doesn't need this guard because no test imports
// it as a module; it's only ever exercised by spawning it as a subprocess.
const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  main().catch((err) => {
    console.error('dispatch-controller-entry fatal error:', err);
    process.exit(1);
  });
}
