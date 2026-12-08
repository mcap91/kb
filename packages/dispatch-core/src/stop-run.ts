import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { resolveRun } from './lookup.js';
import { isAlive, isRecordedProcessAlive, writeJsonAtomic, writeStateMetadata } from './run-state.js';

/**
 * Input shape for {@link stopRun}, exported for symmetry with dispatch-core's other
 * `<Verb>Opts`/`<Verb>Result` pairs (e.g. `MergeDeliveryOpts`). `stopRun` itself takes
 * `dir`/`runId` as positional args, not this object — kept as a documented type only.
 */
export interface StopRunOpts {
  dir: string;
  runId: string;
}

export interface StopRunResult {
  runId: string;
  handoffId: string;
  /** True when the run was already in a terminal status — no signal was sent, state untouched. */
  alreadyTerminal: boolean;
  /** The run's status as found before this call. */
  previousStatus: string;
  /** Set when the recorded process was already dead, the run was already terminal, or the cancel cleanup is still running when the wait bound elapses. */
  note?: string;
  /** The watchdog/cancel salvage outcome, copied from the run's final `state.json` when present (v2 runs only). */
  salvageStatus?: string;
  /** The salvage branch, copied from the run's final `state.json` when present (v2 runs only). */
  salvageBranch?: string | null;
}

/** Bound on how long `stopRun` waits for a signaled process to actually exit (or the run's own `state.json` to reach a terminal status) before giving up and reporting "still running". An optional third `{ waitMs }` argument overrides it, for tests. */
export const STOP_RUN_WAIT_MS = 60_000;

const STOP_RUN_POLL_INTERVAL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * True for every non-active status across both run-state layouts this repo writes:
 * v1 (`completed|failed|timed_out|cancelled|rejected`, `run-state.ts`'s `TerminalRunStatus`)
 * and v2 (`delivered|failed|refused|timed_out|cancelled`, `dispatch-controller-entry.ts`'s
 * `V2RunStatus`). Mirrors `status.ts`'s `isTerminalRunStatus`: anything that isn't
 * `launching`/`running` is terminal, rather than hand-listing both unions (which would
 * silently miss v2's `delivered`/`refused`).
 */
function isTerminalStatus(status: string): boolean {
  return status !== 'launching' && status !== 'running';
}

function isEsrch(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ESRCH';
}

async function tryReadJsonRecord(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Copy `salvage_status`/`salvage_branch` off a (possibly null) state record, when present. */
function extractSalvageFields(record: Record<string, unknown> | null): { salvageStatus?: string; salvageBranch?: string | null } {
  if (!record) return {};
  const fields: { salvageStatus?: string; salvageBranch?: string | null } = {};
  if (typeof record.salvage_status === 'string') fields.salvageStatus = record.salvage_status;
  if ('salvage_branch' in record && (record.salvage_branch === null || typeof record.salvage_branch === 'string')) {
    fields.salvageBranch = record.salvage_branch as string | null;
  }
  return fields;
}

/**
 * Kill a running dispatch by run id and mark its state cancelled (WK-0144).
 *
 * Locates the run via `resolveRun` (the same v1/v2 dual-layout scan `status`/`lookup` already
 * use — reused here rather than re-walking `.agent-runs/runs/` a third time), then re-reads
 * its `state.json` directly for the raw `pid`/`pgid` fields, which `ResolvedRun` doesn't carry.
 *
 * v1 run dirs keep `metadata/state.json` (schema_version 1); v2 run dirs keep ONE `state.json`
 * at the run root (schema_version 2, plus fields like `handoff_id`/`model`/`outcome`/
 * `delivery_status`/`branch`/`error`). The write-back preserves whichever shape it found —
 * blindly writing v1's fixed shape over a v2 run's `state.json` would downgrade it to
 * `schema_version: 1` and drop those fields, which `status()`/`cleanup()`/`wait()` all key off
 * `schema_version === 2` to read correctly.
 *
 * Already-terminal runs and already-dead recorded processes (ESRCH) are both a no-op success,
 * not an error — the goal ("this run is not running") is already achieved in both cases.
 *
 * For a v2 run, the signal target is the recorded `pid` only, never `-pgid`: the controller
 * (dispatch-controller-entry.ts) owns teardown of its own non-detached children (the forwarder,
 * any setup child, and a salvage's own bash/git children — all spawned without `detached`, so
 * they share the controller's group). Signaling the group directly, as a repeated `stopRun`
 * call would, could kill a salvage mid-flight. v1 runs have no such controller and keep the
 * group signal.
 *
 * After a live process is signaled, `stopRun` no longer writes `cancelled` at once — it waits
 * up to `STOP_RUN_WAIT_MS` (polling every `STOP_RUN_POLL_INTERVAL_MS`) for the process to exit
 * or for `state.json` to reach a terminal status, whichever comes first, then re-reads
 * `state.json` to decide what to do:
 *   - process gone, state still not terminal: write `cancelled` (preserving every field).
 *   - process gone, state already terminal (the controller's own SIGTERM handler got there
 *     first): leave it — a second write here would race it.
 *   - process still alive after the wait: write nothing; report a note naming `state.json`'s
 *     path as the final source of truth once the controller's own cleanup ends.
 * "Exited" means `isAlive(pid)` (a signal-0 probe of the recorded pid) is false — the group
 * check `isRecordedProcessAlive` would stay true while any group member (a salvage's own
 * children, say) lingers.
 */
export async function stopRun(dir: string, runId: string, opts?: { waitMs?: number }): Promise<DispatchResult<StopRunResult>> {
  const resolved = await resolveRun({ dir, runId });
  if (!resolved.ok) {
    return resolved;
  }

  const { runId: resolvedRunId, runDir, handoffId } = resolved.data;

  const v2Path = join(runDir, 'state.json');
  const v1Path = join(runDir, 'metadata', 'state.json');

  const v2State = await tryReadJsonRecord(v2Path);
  const isV2 = v2State !== null && v2State.schema_version === 2;
  const statePath = isV2 ? v2Path : v1Path;
  const state = isV2 ? v2State : await tryReadJsonRecord(v1Path);

  if (!state) {
    return fail('LOOKUP_FAILED', `Run ${resolvedRunId} resolved to ${runDir} but no state.json was readable there.`);
  }

  const previousStatus = typeof state.status === 'string' ? state.status : 'unknown';

  if (isTerminalStatus(previousStatus)) {
    return ok({
      runId: resolvedRunId,
      handoffId,
      alreadyTerminal: true,
      previousStatus,
      note: `Run ${resolvedRunId} is already terminal (${previousStatus}); no signal sent.`,
    });
  }

  const pid = typeof state.pid === 'number' ? state.pid : 0;
  const pgid = typeof state.pgid === 'number' ? state.pgid : pid;
  const startedAt = typeof state.started_at === 'string' ? state.started_at : new Date().toISOString();

  const alive = pid > 0 && isRecordedProcessAlive(pid, pgid);
  let note: string | undefined;
  let waitForExit = false;

  if (alive) {
    // v2: signal the recorded pid only — the controller owns teardown of its
    // own group (see this function's doc above). v1: signal the group, as
    // today (never `-pgid` when `pgid<=0`, which would negate to a no-op or,
    // at `pgid===0`, the caller's OWN group — fall back to the plain pid).
    const target = isV2 ? pid : process.platform !== 'win32' && pgid > 0 ? -pgid : pid;
    try {
      process.kill(target, 'SIGTERM');
      waitForExit = true;
    } catch (err) {
      if (isEsrch(err)) {
        note = `Process ${isV2 ? '' : `group ${pgid} `}(pid ${pid}) was already gone when signaled.`;
      } else {
        return fail('LOOKUP_FAILED', `Failed to signal run ${resolvedRunId} (pid ${pid}, pgid ${pgid}).`, err);
      }
    }
  } else {
    note = `Run ${resolvedRunId} process (pid ${pid}, pgid ${pgid}) was already dead; state marked cancelled.`;
  }

  if (waitForExit) {
    const waitMs = opts?.waitMs ?? STOP_RUN_WAIT_MS;
    const deadline = Date.now() + waitMs;
    let processGone = !isAlive(pid);
    let latest = await tryReadJsonRecord(statePath);
    let latestStatus = latest && typeof latest.status === 'string' ? latest.status : undefined;
    let stateTerminal = latestStatus !== undefined && isTerminalStatus(latestStatus);

    while (!processGone && !stateTerminal && Date.now() < deadline) {
      await sleep(STOP_RUN_POLL_INTERVAL_MS);
      processGone = !isAlive(pid);
      latest = await tryReadJsonRecord(statePath);
      latestStatus = latest && typeof latest.status === 'string' ? latest.status : undefined;
      stateTerminal = latestStatus !== undefined && isTerminalStatus(latestStatus);
    }

    if (!processGone && !stateTerminal) {
      return ok({
        runId: resolvedRunId,
        handoffId,
        alreadyTerminal: false,
        previousStatus,
        note: `Run ${resolvedRunId}'s cancel cleanup may still be running; see ${statePath} for the final state (including any salvage fields) once it ends.`,
      });
    }

    if (stateTerminal) {
      // The controller's own SIGTERM handler (or another writer) already
      // wrote a terminal state — leave it; a write here would race it.
      return ok({
        runId: resolvedRunId,
        handoffId,
        alreadyTerminal: false,
        previousStatus,
        ...extractSalvageFields(latest),
      });
    }
  }

  const latestForWrite = waitForExit ? await tryReadJsonRecord(statePath) : null;
  const now = new Date().toISOString();
  try {
    if (isV2) {
      await writeJsonAtomic(v2Path, {
        ...(latestForWrite ?? state),
        status: 'cancelled',
        heartbeat_at: now,
        completed_at: now,
      });
    } else {
      await writeStateMetadata(join(runDir, 'metadata'), {
        runId: resolvedRunId,
        status: 'cancelled',
        pid,
        pgid,
        startedAt,
        heartbeatAt: now,
      });
    }
  } catch (err) {
    return fail('LOOKUP_FAILED', `Signaled run ${resolvedRunId} but failed to write cancelled state.`, err);
  }

  return ok({
    runId: resolvedRunId,
    handoffId,
    alreadyTerminal: false,
    previousStatus,
    ...(note ? { note } : {}),
  });
}
