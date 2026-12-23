/**
 * PLN-0004 S1 Wave 2a — background dispatch pair tests.
 *
 * Covers `dispatch-background.ts` (ACTIVE_RUN_EXISTS guard, start-gate poll)
 * and `dispatch-controller-entry.ts` (controller state-writing logic: argv
 * parsing, the initial `running` state.json shape, and the pipeline-result ->
 * terminal-state mapping, including the thrown-pipeline path). These are
 * unit tests against the exported pure/scoped helpers only — no real
 * controller process is spawned and no real pipeline run happens; that
 * full end-to-end proof is Wave 3's job. No personal/absolute paths appear
 * in fixtures (WK-0043 rule); all filesystem tests use temp dirs.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { execFileSync } from 'node:child_process';

import {
  controllerWasSpawned,
  dispatch,
  launchDispatchBackground,
  pollDispatchStartGate,
  type DispatchCallOpts,
} from '../packages/dispatch-core/src/dispatch-background.js';
import {
  buildRunningState,
  deriveTerminalFields,
  parseControllerArgv,
  transcriptStateField,
} from '../packages/dispatch-core/src/dispatch-controller-entry.js';
import { createHash } from 'node:crypto';
import { ok, fail, type DispatchResult } from '../packages/dispatch-core/src/errors.js';
import type { DeliveryOutcome } from '../packages/dispatch-core/src/delivery.js';
import type { DispatchResult2 } from '../packages/dispatch-core/src/pipeline.js';
import { writeJsonAtomic } from '../packages/dispatch-core/src/run-state.js';
import { getClonePathForRun } from '../packages/dispatch-core/src/clone.js';
import { acquireLock } from '../packages/dispatch-core/src/file-lock.js';
import { bootstrap } from '@kb/wiki-core';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import * as execDirectModule from '../packages/dispatch-core/src/exec-direct.js';

// The "forced order" test below needs the controller spawn
// itself to be a fake that never writes state.json, so the start lock stays
// held for a controlled window while a second launch tries it — every
// other export (notably `execFileSync`, used by this file's own git
// fixture setup) passes through to the real module untouched.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

import * as childProcessModule from 'node:child_process';

// No top-level await (this file resolves as a CommonJS module under the
// root tsconfig): lazily resolved and cached on first use instead.
let realSpawnFnPromise: Promise<typeof import('node:child_process')['spawn']> | undefined;
async function getRealSpawn(): Promise<typeof import('node:child_process')['spawn']> {
  realSpawnFnPromise ??= vi
    .importActual<typeof import('node:child_process')>('node:child_process')
    .then((actual) => actual.spawn);
  return realSpawnFnPromise;
}

async function readdirSafe(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

// An implausibly large pid: reliably not a live process on any real host,
// used to simulate "controller is dead" / "recorded pid is dead" without
// actually killing anything.
const DEAD_PID = 999_999_999;

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), 'kb-dispatch-bg-'));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

async function writeState(handoffId: string, runId: string, state: Record<string, unknown>): Promise<string> {
  const runDir = join(repoRoot, '.agent-runs', 'runs', handoffId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  return runDir;
}

// ---------------------------------------------------------------------------
// Start-gate poll (dispatch-background.ts)
//
// WK-0461 s3: the per-handoff active-run guard that used to live here is gone — the
// work-item-level check (admission's `checkWorkItemChain`, via
// `findActiveWorkItemRun`) covers every case it had. Its heartbeat/pid
// liveness matrix now lives in tests/run-key.test.ts, against `isRunActive`
// directly.
// ---------------------------------------------------------------------------

describe('pollDispatchStartGate (exact-path polling)', () => {
  it('returns once state.json appears at the exact path with running status', async () => {
    const handoffId = 'HO-0300';
    const runId = 'RUN-new1';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');

    const pollPromise = pollDispatchStartGate(statePath, process.pid, 5000);

    setTimeout(() => {
      void writeState(handoffId, runId, {
        schema_version: 2,
        status: 'running',
        pid: 4242,
        heartbeat_at: new Date().toISOString(),
      });
    }, 250);

    const result = await pollPromise;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.pid).toBe(4242);
    }
  });

  it('times out when no state.json ever appears at the path', async () => {
    const statePath = join(repoRoot, '.agent-runs', 'runs', 'HO-0302', 'RUN-nonexist', 'state.json');
    const result = await pollDispatchStartGate(statePath, process.pid, 400);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toMatch(/timeout/i);
    }
    // WK-0461 s3: a timeout only ever fires while the controller pid is still alive, so the
    // handoff file this run started stays — controllerWasSpawned is true.
    expect(controllerWasSpawned(result)).toBe(true);
  });

  it('fails fast (not a full timeout) when the controller pid is already dead', async () => {
    const statePath = join(repoRoot, '.agent-runs', 'runs', 'HO-0303', 'RUN-dead', 'state.json');
    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toMatch(/exited/i);
    }
    // The controller process was spawned (it ran, then exited before the gate) — its handoff
    // file stays too.
    expect(controllerWasSpawned(result)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Start-gate controller-exit error recovery
// ---------------------------------------------------------------------------

describe('pollDispatchStartGate (controller-exit error recovery)', () => {
  it('returns the recorded typed refusal code and message, with detail.runId', async () => {
    const handoffId = 'HO-0310';
    const runId = 'RUN-11111111-1111-4111-8111-111111111111';
    const recorded =
      'WORKER_TIMEOUT_EXCEEDS_CAP: Handoff HO-0310 declares worker_timeout_seconds 3600, exceeding the operator cap of 1800s.';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');
    await writeState(handoffId, runId, {
      schema_version: 2,
      status: 'failed',
      pid: DEAD_PID,
      error: recorded,
    });

    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('WORKER_TIMEOUT_EXCEEDS_CAP');
      expect(result.message).toBe(
        'Handoff HO-0310 declares worker_timeout_seconds 3600, exceeding the operator cap of 1800s.',
      );
      expect(result.detail).toMatchObject({ runId, controllerPid: DEAD_PID });
    }
  });

  it('keeps BACKGROUND_LAUNCH_FAILED when the recorded error has no code prefix, including its text', async () => {
    const handoffId = 'HO-0311';
    const runId = 'RUN-22222222-2222-4222-8222-222222222222';
    const recorded = 'Pipeline produced no result.';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');
    await writeState(handoffId, runId, {
      schema_version: 2,
      status: 'failed',
      pid: DEAD_PID,
      error: recorded,
    });

    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toContain(recorded);
      expect(result.detail).toMatchObject({ runId, controllerPid: DEAD_PID });
    }
  });

  it('treats an unknown code prefix as free text, not a code', async () => {
    const handoffId = 'HO-0312';
    const runId = 'RUN-33333333-3333-4333-8333-333333333333';
    const recorded = 'NOT_A_CODE: x';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');
    await writeState(handoffId, runId, {
      schema_version: 2,
      status: 'failed',
      pid: DEAD_PID,
      error: recorded,
    });

    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toContain(recorded);
    }
  });

  it('keeps the original failure when the failed state has no recorded error', async () => {
    const handoffId = 'HO-0313';
    const runId = 'RUN-44444444-4444-4444-8444-444444444444';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');
    await writeState(handoffId, runId, {
      schema_version: 2,
      status: 'failed',
      pid: DEAD_PID,
      error: null,
    });

    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toBe('Controller process exited before start gate was satisfied.');
      expect(result.detail).toMatchObject({ runId, controllerPid: DEAD_PID });
    }
  });

  it('keeps the original failure when there is no state.json, still carrying detail.runId', async () => {
    const handoffId = 'HO-0314';
    const runId = 'RUN-55555555-5555-4555-8555-555555555555';
    const statePath = join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'state.json');

    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toBe('Controller process exited before start gate was satisfied.');
      expect(result.detail).toMatchObject({ runId, controllerPid: DEAD_PID });
    }
  });
});

// ---------------------------------------------------------------------------
// Controller state-writing logic (dispatch-controller-entry.ts)
// ---------------------------------------------------------------------------

describe('parseControllerArgv', () => {
  it('parses required and optional flags including --run-id', () => {
    const parsed = parseControllerArgv([
      '--dir', 'C:\\repo',
      '--handoff', 'wiki/handoffs/HO-0004.md',
      '--model', 'deepseek',
      '--backend', 'openrouter',
      '--run-id', 'RUN-abc-123',
      '--effort', 'high',
      '--no-preflight',
    ]);
    expect(parsed).toEqual({
      dir: 'C:\\repo',
      handoff: 'wiki/handoffs/HO-0004.md',
      model: 'deepseek',
      backend: 'openrouter',
      runId: 'RUN-abc-123',
      effort: 'high',
      preflight: false,
    });
  });

  it('defaults preflight to true, leaves effort and runId undefined when omitted', () => {
    const parsed = parseControllerArgv([
      '--dir', 'C:\\repo',
      '--handoff', 'HO-1.md',
      '--model', 'qwen3:8b',
      '--backend', 'ollama',
    ]);
    expect(parsed.preflight).toBe(true);
    expect(parsed.effort).toBeUndefined();
    expect(parsed.runId).toBeUndefined();
    expect(parsed.backend).toBe('ollama');
  });
});

describe('buildRunningState', () => {
  it('produces the schema_version 2 running shape, carrying work_item/slice/mode', () => {
    const state = buildRunningState({
      runId: 'RUN-abc',
      handoffId: 'HO-0004',
      workItem: 'WK-0123',
      slice: 's1',
      mode: 'implement',
      model: 'deepseek',
      pid: 1234,
      startedAt: '2026-09-07T00:00:00.000Z',
      heartbeatAt: '2026-09-07T00:00:00.000Z',
    });

    expect(state).toEqual({
      schema_version: 2,
      run_id: 'RUN-abc',
      handoff_id: 'HO-0004',
      work_item: 'WK-0123',
      slice: 's1',
      mode: 'implement',
      model: 'deepseek',
      status: 'running',
      pid: 1234,
      pgid: 1234,
      started_at: '2026-09-07T00:00:00.000Z',
      heartbeat_at: '2026-09-07T00:00:00.000Z',
      completed_at: null,
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });
  });
});

describe('deriveTerminalFields', () => {
  const pipelineOk = (
    delivery: DeliveryOutcome,
    outcome: DispatchResult2['outcome'],
    reason?: string,
  ): DispatchResult<DispatchResult2> =>
    ok({
      runId: 'RUN-x',
      handoffId: 'HO-1',
      model: 'deepseek',
      delivery,
      responsePath: 'C:\\run\\HO-1.response.md',
      runDir: 'C:\\run',
      outcome,
      ...(reason !== undefined ? { reason } : {}),
    });

  it('maps a delivered outcome to delivered, carrying the branch', () => {
    const result = pipelineOk({ status: 'delivered', branch: 'dispatch/HO-1', commitSha: 'abc123', changedFiles: ['src/a.ts'] }, 'delivered');
    const terminal = deriveTerminalFields(result, null);
    expect(terminal).toEqual({
      status: 'delivered',
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-1',
      error: null,
    });
    expect(terminal).not.toHaveProperty('reason');
  });

  it('maps a no_changes outcome to delivered with no branch', () => {
    const result = pipelineOk({ status: 'no_changes' }, 'delivered');
    const terminal = deriveTerminalFields(result, null);
    expect(terminal).toEqual({
      status: 'delivered',
      outcome: 'delivered',
      delivery_status: 'no_changes',
      branch: null,
      error: null,
    });
    expect(terminal).not.toHaveProperty('reason');
  });

  it('maps refused_out_of_scope to refused with a null error (refusals are data, not errors)', () => {
    const result = pipelineOk(
      { status: 'refused_out_of_scope', offendingPaths: ['../outside'], quarantinePath: 'C:\\q.diff' },
      'refused',
      'refused_out_of_scope',
    );
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'refused',
      outcome: 'refused',
      delivery_status: 'refused_out_of_scope',
      branch: null,
      error: null,
      reason: 'refused_out_of_scope',
    });
  });

  it('maps secret_in_diff to refused with a null error', () => {
    const result = pipelineOk(
      { status: 'secret_in_diff', names: ['API_TOKEN'], quarantinePath: 'C:\\q.diff' },
      'refused',
      'secret_in_diff',
    );
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'refused',
      outcome: 'refused',
      delivery_status: 'secret_in_diff',
      branch: null,
      error: null,
      reason: 'secret_in_diff',
    });
  });

  it('maps conflict to failed with a descriptive error', () => {
    const result = pipelineOk({ status: 'conflict', existingTree: 'tree1', newTree: 'tree2' }, 'failed', 'delivery_conflict');
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.status).toBe('failed');
    expect(terminal.outcome).toBe('failed');
    expect(terminal.delivery_status).toBe('conflict');
    expect(terminal.branch).toBeNull();
    expect(terminal.error).toMatch(/conflict/i);
    expect(terminal.reason).toBe('delivery_conflict');
  });

  it('maps a delivery-level error to failed, surfacing the delivery message', () => {
    const result = pipelineOk({ status: 'error', message: 'delivery script exploded' }, 'failed', 'delivery_error');
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'failed',
      outcome: 'failed',
      delivery_status: 'error',
      branch: null,
      error: 'delivery script exploded',
      reason: 'delivery_error',
    });
  });

  it('maps an ok:false pipeline result to failed, surfacing the error code and message', () => {
    const result: DispatchResult<DispatchResult2> = fail('PREFLIGHT_FAILED', 'bwrap userns unavailable');
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'PREFLIGHT_FAILED: bwrap userns unavailable',
    });
  });

  it('maps any other ok:false error code to failed too', () => {
    const result: DispatchResult<DispatchResult2> = fail('WSL2_EXEC_FAILED', 'exec timed out');
    expect(deriveTerminalFields(result, null).status).toBe('failed');
  });

  it('maps a thrown pipeline exception to failed (the thrown-pipeline path)', () => {
    expect(deriveTerminalFields(null, new Error('boom'))).toEqual({
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'boom',
    });
  });

  it('maps a non-Error thrown value to failed via String() coercion', () => {
    expect(deriveTerminalFields(null, 'raw string throw')).toEqual({
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'raw string throw',
    });
  });

  it('maps a null result with nothing thrown to failed (defensive default)', () => {
    expect(deriveTerminalFields(null, null)).toEqual({
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'Pipeline produced no result.',
    });
  });

  // WK-0244/WK-0260 (record AC4): a watchdog kill's terminal state.json must
  // carry configured_limit_seconds / elapsed_seconds / heartbeat_age_seconds, computed
  // from fixed/injected timestamps — never a real 30-minute wait.
  it('a watchdog-timeout failure carries configured_limit_seconds, elapsed_seconds and heartbeat_age_seconds, computed from injected timing', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      'Worker timed out after 3600s (watchdog fired).',
      { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', truncated: false, timedOut: true, streamDrainTimedOut: false, configured_limit_seconds: 3600 },
    );
    const terminal = deriveTerminalFields(result, null, {
      startedAt: '2026-11-12T00:00:00.000Z',
      heartbeatAt: '2026-11-12T00:58:00.000Z',
      now: '2026-11-12T01:00:00.000Z',
    });
    expect(terminal).toEqual({
      status: 'failed',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: Worker timed out after 3600s (watchdog fired).',
      configured_limit_seconds: 3600,
      elapsed_seconds: 3600,
      heartbeat_age_seconds: 120,
    });
  });

  it('a watchdog-kill detail carrying salvage_status/kept_commit returns both alongside the three AC4 fields', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      "Worker timed out after 3600s (watchdog fired). Work so far is kept on the work item's branch (commit deadbeef0301); the next build of this slice resumes from it.",
      {
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM',
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
        configured_limit_seconds: 3600,
        salvage_status: 'saved',
        kept_commit: 'deadbeef0301',
      },
    );
    const terminal = deriveTerminalFields(result, null, {
      startedAt: '2026-11-12T00:00:00.000Z',
      heartbeatAt: '2026-11-12T00:58:00.000Z',
      now: '2026-11-12T01:00:00.000Z',
    });
    expect(terminal.salvage_status).toBe('saved');
    expect(terminal.kept_commit).toBe('deadbeef0301');
  });

  it('a non-timeout failure carries none of the three AC4 fields nor the two kept-work fields, even when timing is supplied', () => {
    const result: DispatchResult<DispatchResult2> = fail('PREFLIGHT_FAILED', 'bwrap userns unavailable');
    const terminal = deriveTerminalFields(result, null, {
      startedAt: '2026-11-12T00:00:00.000Z',
      heartbeatAt: '2026-11-12T00:58:00.000Z',
      now: '2026-11-12T01:00:00.000Z',
    });
    expect(terminal).not.toHaveProperty('configured_limit_seconds');
    expect(terminal).not.toHaveProperty('elapsed_seconds');
    expect(terminal).not.toHaveProperty('heartbeat_age_seconds');
    expect(terminal).not.toHaveProperty('salvage_status');
    expect(terminal).not.toHaveProperty('kept_commit');
  });

  // salvage_status/kept_commit/kept_clone are written by EVERY run end
  // that lands kept work, not only a watchdog kill — decoupled from the
  // three watchdog kill fields, which stay watchdog-only.
  it('a non-timeout failure whose detail carries salvage_status, kept_commit and kept_clone writes all three and none of the three kill fields', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'DELIVERY_FAILED',
      'Stage script exited with code 1. Work not kept: stage always fails; the clone is kept at /tmp/kb-dispatch-clone-abc.',
      {
        salvage_status: 'failed',
        kept_commit: null,
        kept_clone: '/tmp/kb-dispatch-clone-abc',
      },
    );
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.salvage_status).toBe('failed');
    expect(terminal.kept_commit).toBeNull();
    expect(terminal.kept_clone).toBe('/tmp/kb-dispatch-clone-abc');
    expect(terminal).not.toHaveProperty('configured_limit_seconds');
    expect(terminal).not.toHaveProperty('elapsed_seconds');
    expect(terminal).not.toHaveProperty('heartbeat_age_seconds');
  });

  it('a conflict delivery result with salvage set writes salvage_status/kept_commit/kept_clone from it', () => {
    const result: DispatchResult<DispatchResult2> = ok({
      runId: 'RUN-conflict',
      handoffId: 'HO-0001',
      model: 'claude-sonnet-5',
      delivery: { status: 'conflict', existingTree: 'tree-a', newTree: 'tree-b' },
      responsePath: '/tmp/response.md',
      runDir: '/tmp/run-dir',
      outcome: 'failed',
      reason: 'delivery_conflict',
      salvage: { status: 'saved', keptCommit: 'deadbeef0302', kept_clone: undefined },
    });
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.salvage_status).toBe('saved');
    expect(terminal.kept_commit).toBe('deadbeef0302');
    expect(terminal).not.toHaveProperty('kept_clone');
    expect(terminal.reason).toBe('delivery_conflict');
  });

  // deriveVerdict's advisory-mode fault — the response doc's outcome
  // (process_error/empty_transcript) must reach state.json's status/outcome,
  // not just delivery_status (every advisory run's delivery is no_changes).
  it('a no_changes delivery with outcome failed/process_error reports failed, not delivered', () => {
    const result = pipelineOk({ status: 'no_changes' }, 'failed', 'process_error');
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'failed',
      outcome: 'failed',
      delivery_status: 'no_changes',
      branch: null,
      error: null,
      reason: 'process_error',
    });
  });

  it('a no_changes delivery with outcome failed/empty_transcript reports failed, not delivered', () => {
    const result = pipelineOk({ status: 'no_changes' }, 'failed', 'empty_transcript');
    expect(deriveTerminalFields(result, null)).toEqual({
      status: 'failed',
      outcome: 'failed',
      delivery_status: 'no_changes',
      branch: null,
      error: null,
      reason: 'empty_transcript',
    });
  });

  it('a no_changes delivery with outcome delivered/prose_fallback stays delivered, carrying the reason', () => {
    const result = pipelineOk({ status: 'no_changes' }, 'delivered', 'prose_fallback');
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.status).toBe('delivered');
    expect(terminal.outcome).toBe('delivered');
    expect(terminal.reason).toBe('prose_fallback');
  });
});

describe('transcriptStateField', () => {
  let runDir: string;

  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'kb-transcript-state-field-'));
  });

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it('gives { transcript_sha256 } equal to the SHA-256 of worker-output.log bytes, for a folder that has one', async () => {
    await writeFile(join(runDir, 'worker-output.log'), 'some transcript content\n', 'utf8');
    const bytes = await readFile(join(runDir, 'worker-output.log'));
    const expectedSha = createHash('sha256').update(bytes).digest('hex');

    expect(transcriptStateField(runDir)).toEqual({ transcript_sha256: expectedSha });
  });

  it('gives {} for a folder with no worker-output.log', () => {
    expect(transcriptStateField(runDir)).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// WK-0244/WK-0260 record AC4 — the controller's terminal state.json write
// ---------------------------------------------------------------------------

describe('controller terminal state.json write (AC4 kill diagnostics)', () => {
  it('carries the three named fields through writeState on a watchdog kill, with fixed timestamps', async () => {
    const statePath = join(repoRoot, 'state.json');
    const startedAt = '2026-11-12T00:00:00.000Z';
    const lastHeartbeatAt = '2026-11-12T00:58:00.000Z';
    const now = '2026-11-12T01:00:00.000Z';

    const runningState = buildRunningState({
      runId: 'RUN-wd1',
      handoffId: 'HO-0260',
      workItem: 'WK-0260',
      slice: 's1',
      mode: 'implement',
      model: 'claude-sonnet-5',
      pid: 1234,
      startedAt,
      heartbeatAt: lastHeartbeatAt,
    });

    const timeoutResult: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      'Worker timed out after 3600s (watchdog fired).',
      { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', truncated: false, timedOut: true, streamDrainTimedOut: false, configured_limit_seconds: 3600 },
    );
    const terminal = deriveTerminalFields(timeoutResult, null, { startedAt, heartbeatAt: lastHeartbeatAt, now });

    const terminalState = {
      ...runningState,
      status: terminal.status,
      heartbeat_at: now,
      completed_at: now,
      outcome: terminal.outcome,
      delivery_status: terminal.delivery_status,
      branch: terminal.branch,
      error: terminal.error,
      error_detail: terminal.error_detail,
      configured_limit_seconds: terminal.configured_limit_seconds,
      elapsed_seconds: terminal.elapsed_seconds,
      heartbeat_age_seconds: terminal.heartbeat_age_seconds,
    };
    await writeJsonAtomic(statePath, terminalState);

    const written = JSON.parse(await readFile(statePath, 'utf-8'));
    expect(written.configured_limit_seconds).toBe(3600);
    expect(written.elapsed_seconds).toBe(3600);
    expect(written.heartbeat_age_seconds).toBe(120);
  });

  it('a non-timeout terminal state has none of the three AC4 fields', async () => {
    const statePath = join(repoRoot, 'state.json');
    const startedAt = '2026-11-12T00:00:00.000Z';
    const lastHeartbeatAt = '2026-11-12T00:58:00.000Z';
    const now = '2026-11-12T01:00:00.000Z';

    const runningState = buildRunningState({
      runId: 'RUN-wd2',
      handoffId: 'HO-0260',
      workItem: 'WK-0260',
      slice: 's1',
      mode: 'implement',
      model: 'claude-sonnet-5',
      pid: 1234,
      startedAt,
      heartbeatAt: lastHeartbeatAt,
    });

    const deliveredResult: DispatchResult<DispatchResult2> = ok({
      runId: 'RUN-wd2',
      handoffId: 'HO-0260',
      model: 'claude-sonnet-5',
      delivery: { status: 'delivered', branch: 'dispatch/HO-0260', commitSha: 'abc123', changedFiles: ['src/a.ts'] },
      responsePath: '/run/HO-0260.response.md',
      runDir: '/run',
      outcome: 'delivered',
    });
    const terminal = deriveTerminalFields(deliveredResult, null, { startedAt, heartbeatAt: lastHeartbeatAt, now });

    const terminalState = {
      ...runningState,
      status: terminal.status,
      heartbeat_at: now,
      completed_at: now,
      outcome: terminal.outcome,
      delivery_status: terminal.delivery_status,
      branch: terminal.branch,
      error: terminal.error,
      error_detail: terminal.error_detail,
      configured_limit_seconds: terminal.configured_limit_seconds,
      elapsed_seconds: terminal.elapsed_seconds,
      heartbeat_age_seconds: terminal.heartbeat_age_seconds,
    };
    await writeJsonAtomic(statePath, terminalState);

    const written = JSON.parse(await readFile(statePath, 'utf-8'));
    expect(written).not.toHaveProperty('configured_limit_seconds');
    expect(written).not.toHaveProperty('elapsed_seconds');
    expect(written).not.toHaveProperty('heartbeat_age_seconds');
  });
});



// ---------------------------------------------------------------------------
// launchDispatchBackground — start lock, one implement start per work item
// at a time. `setupLockRepo` is the minimal fixture
// `launchDispatchBackground` itself needs to pass admission and model
// resolution (mirrors tests/dispatch.test.ts's setupTimeoutRepo, scoped
// down since no worker or controller ever actually runs here).
// ---------------------------------------------------------------------------

describe('launchDispatchBackground — start lock (ACTIVE_RUN_EXISTS)', () => {
  let roots: string[] = [];

  afterEach(async () => {
    vi.mocked(childProcessModule.spawn).mockReset();
    vi.mocked(childProcessModule.spawn).mockImplementation(await getRealSpawn());
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots = [];
  });

  async function lockPath(root: string, workItem: string): Promise<string> {
    return join(root, '.agent-runs', 'locks', `start-${workItem}.lock`);
  }

  async function lockExists(root: string, workItem: string): Promise<boolean> {
    try {
      await readFile(await lockPath(root, workItem), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  async function writeHandoff(root: string, hoId: string, workItem: string, mode: string): Promise<void> {
    await mkdir(join(root, 'wiki', 'handoffs'), { recursive: true });
    const workItemFields = mode === 'implement' ? `work_item: ${workItem}\nslice: s1\n` : '';
    const hoContent = `---
id: ${hoId}
title: Lock fixture
mode: ${mode}
write_scope: ${mode === 'implement' ? '["src/"]' : '[]'}
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
${workItemFields}acceptance:
  - "AC-1: placeholder"
validation: ["npm test"]
status: draft
---

## Task
Placeholder; spawnIsolated/controller never actually run in this test.
`;
    await writeFile(join(root, 'wiki', 'handoffs', `${hoId}.md`), hoContent, 'utf8');
  }

  /** A git repo whose `HO-<n>` implement handoffs of `workItem` pass admission and model resolution outright — no worker or controller ever actually runs. */
  async function setupLockRepo(workItem: string, hoIds: string[]): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'kb-dispatch-lock-'));
    roots.push(root);
    execFileSync('git', ['init'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });

    for (const hoId of hoIds) {
      await writeHandoff(root, hoId, workItem, 'implement');
    }
    await writeFile(join(root, 'README.md'), 'fixture\n', 'utf8');

    await mkdir(join(root, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(root, 'wiki', 'issues', `${workItem}.md`),
      `---\nid: "${workItem}"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9000\n---\n\n# ${workItem}: Fixture\n\n` +
        '## Slices\n\n| id | title | write_scope | depends_on | validation | status |\n' +
        '|----|-------|-------------|------------|------------|--------|\n' +
        '| s1 | Fixture slice | src/ | | npm test | todo |\n',
      'utf8',
    );

    await mkdir(join(root, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(root, 'wiki', '.dispatch', 'backends.json'),
      JSON.stringify({ 'claude-saas': { family: 'claude', base_url: null, api_key_env: null } }, null, 2),
      'utf8',
    );
    await writeFile(
      join(root, 'wiki', '.dispatch', 'models.json'),
      JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }, null, 2),
      'utf8',
    );
    await writeFile(join(root, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
    await writeHostConfig({ backends: { 'claude-saas': null } });

    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root });

    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
    for (const hoId of hoIds) {
      const hoPath = join(root, 'wiki', 'handoffs', `${hoId}.md`);
      const stamped = (await readFile(hoPath, 'utf8')).replace('base_ref: null\n', `base_ref: null\nbase_sha: "${head}"\n`);
      await writeFile(hoPath, stamped, 'utf8');
    }
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'stamp'], { cwd: root });

    return root;
  }

  it('a non-implement handoff takes no lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-dispatch-lock-noho-'));
    roots.push(root);
    await writeHandoff(root, 'HO-0493', 'WK-9493', 'research');

    const result = await launchDispatchBackground({ dir: root, handoff: 'wiki/handoffs/HO-0493.md' });
    expect(result.ok).toBe(false); // this fixture has no real repo/admission setup; the point is the lock path.
    expect(await lockExists(root, 'WK-9493')).toBe(false);
  });

  it('an implement handoff with no work_item takes no lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-dispatch-lock-nowk-'));
    roots.push(root);
    await mkdir(join(root, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      join(root, 'wiki', 'handoffs', 'HO-0494.md'),
      `---
id: HO-0494
title: Lock fixture (no work_item)
mode: implement
write_scope: ["src/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
acceptance:
  - "AC-1: placeholder"
validation: ["npm test"]
status: draft
---

## Task
Placeholder.
`,
      'utf8',
    );

    const result = await launchDispatchBackground({ dir: root, handoff: 'wiki/handoffs/HO-0494.md' });
    expect(result.ok).toBe(false); // WORK_ITEM_NOT_FOUND at admission; no lock was ever a candidate.
    // No work_item means no lock path even applies -- nothing under .agent-runs/locks/ at all.
    await expect(readdirSafe(join(root, '.agent-runs', 'locks'))).resolves.toEqual([]);
  });

  it('a refusal before any spawn (unknown model) leaves no lock', async () => {
    const root = await setupLockRepo('WK-9495', ['HO-0495']);

    const result = await launchDispatchBackground({
      dir: root,
      handoff: 'wiki/handoffs/HO-0495.md',
      model: 'no-such-model',
      backend: 'claude-saas',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(await lockExists(root, 'WK-9495')).toBe(false);
  });

  it('forced order: a second dispatch of an implement handoff of the same work item refuses ACTIVE_RUN_EXISTS while the first holds the start lock, naming the work item and the holder; both settle leaving no lock', async () => {
    const root = await setupLockRepo('WK-9496', ['HO-0496', 'HO-0497']);

    // The fake controller: a real, inert, detached process that never
    // writes state.json, so pollDispatchStartGate's own timeout (not a
    // dead pid) is what ends launch1 -- the lock is held for the whole
    // window in between, which is what gives launch2 a forced, reliable
    // "lock still held" moment to try against.
    const realSpawnFn = await getRealSpawn();
    vi.mocked(childProcessModule.spawn).mockImplementation((command: any, args?: any, options?: any) => {
      if (Array.isArray(args) && args.some((a: unknown) => typeof a === 'string' && a.includes('dispatch-controller-entry'))) {
        return realSpawnFn('sleep', ['5'], { detached: true, stdio: 'ignore' });
      }
      return realSpawnFn(command, args, options);
    });

    const launch1Promise = launchDispatchBackground({
      dir: root,
      handoff: 'wiki/handoffs/HO-0496.md',
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      startupTimeoutMs: 600,
    });

    // Give launch1 time to clear parseHandoff/admission/model-resolution and
    // acquire the lock + spawn its fake controller before launch2 tries.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    expect(await lockExists(root, 'WK-9496')).toBe(true);

    const launch2 = await launchDispatchBackground({
      dir: root,
      handoff: 'wiki/handoffs/HO-0497.md',
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      startupTimeoutMs: 600,
    });
    expect(launch2.ok).toBe(false);
    if (!launch2.ok) {
      expect(launch2.error).toBe('ACTIVE_RUN_EXISTS');
      expect(launch2.message).toContain('WK-9496');
      expect(launch2.message).toContain('HO-0496');
      expect(launch2.detail).toMatchObject({ workItem: 'WK-9496', holderHandoffId: 'HO-0496' });
    }

    const launch1 = await launch1Promise;
    expect(launch1.ok).toBe(false); // the fake controller never writes state.json, so launch1 itself times out.

    expect(await lockExists(root, 'WK-9496')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// dispatch() — kept-clone recovery before admission (recoverKeptClonesBeforeDispatch,
// dispatch-background.ts). Full real git + run-state fixtures; `launch` is
// stubbed (mockLaunch) so no controller is ever spawned — recovery itself is
// pure git + fs work, independent of the pipeline.
// ---------------------------------------------------------------------------

describe('dispatch — kept-clone recovery before admission', () => {
  let roots: string[] = [];
  let cloneRunIds: string[] = [];

  afterEach(async () => {
    // clone.ts's CANONICAL_CLONE_ROOT freezes os.homedir() at module import,
    // before any test's HOME override could apply -- every kept clone this
    // suite makes lands under the real operator HOME. Removed by run id here,
    // never left for the 24h orphan sweep.
    await Promise.all(cloneRunIds.map((runId) => rm(getClonePathForRun(runId), { recursive: true, force: true })));
    cloneRunIds = [];
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots = [];
  });

  /** A git repo with a two-row `## Slices` table (`s1`, `s2`), each scoped to its own `src/<id>.ts`. */
  async function setupRecoveryRepo(workItem: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'kb-dispatch-recovery-'));
    roots.push(root);
    await mkdir(join(root, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: root, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    execFileSync('git', ['init'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });

    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 's1.ts'), 'export const s1 = 1;\n', 'utf8');
    await writeFile(join(root, 'src', 's2.ts'), 'export const s2 = 1;\n', 'utf8');
    await mkdir(join(root, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(root, 'wiki', 'issues', `${workItem}.md`),
      `---\nid: "${workItem}"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9000\n---\n\n# ${workItem}: Fixture\n\n` +
        '## Objective\n\nFixture work item.\n\n' +
        '## Slices\n\n| id | title | write_scope | depends_on | validation | status |\n' +
        '|----|-------|-------------|------------|------------|--------|\n' +
        '| s1 | Slice one | src/s1.ts | | npm test | todo |\n' +
        '| s2 | Slice two | src/s2.ts | | npm test | todo |\n' +
        '\n### Slice s1\n\nBuild s1.\n\n#### Acceptance\n\n- [ ] s1 works\n' +
        '\n### Slice s2\n\nBuild s2.\n\n#### Acceptance\n\n- [ ] s2 works\n',
      'utf8',
    );
    await mkdir(join(root, 'wiki', 'handoffs'), { recursive: true });
    await mkdir(join(root, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(root, 'wiki', '.dispatch', 'backends.json'),
      JSON.stringify({ 'claude-saas': { family: 'claude', base_url: null, api_key_env: null } }, null, 2),
      'utf8',
    );
    await writeFile(
      join(root, 'wiki', '.dispatch', 'models.json'),
      JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }, null, 2),
      'utf8',
    );
    await writeFile(join(root, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
    await writeHostConfig({ backends: { 'claude-saas': null } });

    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root });
    return root;
  }

  /** A candidate run's own handoff file — work-item-chain.ts/listKeptCloneCandidates read it live off disk for its fixup/slice kind. */
  async function writeCandidateHandoff(
    root: string,
    hoId: string,
    opts: { workItem: string; slice: string; fixupContext?: string },
  ): Promise<void> {
    const fixupLine = opts.fixupContext !== undefined ? `\nfixup_context: ${JSON.stringify(opts.fixupContext)}` : '';
    await writeFile(
      join(root, 'wiki', 'handoffs', `${hoId}.md`),
      [
        '---',
        `id: ${hoId}`,
        'title: Candidate fixture',
        'mode: implement',
        `write_scope: ["src/${opts.slice}.ts"]`,
        'base_ref: null',
        'web: false',
        'credentials: []',
        'data_mounts: []',
        'read_first: []',
        `work_item: ${opts.workItem}`,
        `slice: ${opts.slice}${fixupLine}`,
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["npm test"]',
        'status: draft',
        '---',
        '',
        '## Task',
        'Candidate fixture; never dispatched directly.',
        '',
      ].join('\n'),
      'utf8',
    );
  }

  /** A real `git clone` at `getClonePathForRun`'s own path, checked out at `baseSha`, with `files` written uncommitted. */
  async function makeKeptClone(runId: string, root: string, baseSha: string, files: Record<string, string>): Promise<string> {
    const clonePath = getClonePathForRun(runId);
    cloneRunIds.push(runId);
    await rm(clonePath, { recursive: true, force: true });
    await mkdir(dirname(clonePath), { recursive: true });
    execFileSync('git', ['clone', root, clonePath], { stdio: 'ignore' });
    execFileSync('git', ['checkout', baseSha], { cwd: clonePath, stdio: 'ignore' });
    for (const [relPath, content] of Object.entries(files)) {
      await writeFile(join(clonePath, relPath), content, 'utf8');
    }
    return clonePath;
  }

  async function writeCandidateState(root: string, hoId: string, runId: string, state: Record<string, unknown>): Promise<string> {
    const runDir = join(root, '.agent-runs', 'runs', hoId, runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return runDir;
  }

  async function readCandidateState(root: string, hoId: string, runId: string): Promise<Record<string, unknown>> {
    const raw = await readFile(join(root, '.agent-runs', 'runs', hoId, runId, 'state.json'), 'utf8');
    return JSON.parse(raw) as Record<string, unknown>;
  }

  function mockLaunch(): { launch: DispatchCallOpts['launch']; calls: unknown[] } {
    const calls: unknown[] = [];
    const launch = (async (opts: unknown) => {
      calls.push(opts);
      return ok({
        runId: 'RUN-mock',
        handoffId: 'HO-mock',
        model: 'claude-sonnet-5',
        status: 'running' as const,
        runDir: '/mock/run-dir',
        statePath: '/mock/run-dir/state.json',
        logPath: '/mock/run-dir/worker-output.log',
        responsePath: '/mock/HO-mock.response.md',
        pid: 4242,
        watch: 'npx tsx mock-watch --run-id RUN-mock',
      });
    }) as DispatchCallOpts['launch'];
    return { launch, calls };
  }

  it('lands a matching candidate before createHandoff/admission, removes its clone, and leaves a different-slice candidate in place, named in the result', async () => {
    const root = await setupRecoveryRepo('WK-9600');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();

    await writeCandidateHandoff(root, 'HO-9603', { workItem: 'WK-9600', slice: 's1' });
    const clone1 = await makeKeptClone('RUN-00000000-0000-4000-8000-000000009601', root, baseSha, { 'src/s1.ts': 'export const s1 = 2;\n' });
    await writeCandidateState(root, 'HO-9603', 'RUN-00000000-0000-4000-8000-000000009601', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009601', handoff_id: 'HO-9603', work_item: 'WK-9600', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'PIPELINE_FAILED: stage always fails; the clone is kept.',
    });

    await writeCandidateHandoff(root, 'HO-9604', { workItem: 'WK-9600', slice: 's2' });
    const clone2 = await makeKeptClone('RUN-00000000-0000-4000-8000-000000009602', root, baseSha, { 'src/s2.ts': 'export const s2 = 2;\n' });
    await writeCandidateState(root, 'HO-9604', 'RUN-00000000-0000-4000-8000-000000009602', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009602', handoff_id: 'HO-9604', work_item: 'WK-9600', slice: 's2', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:01:00.000Z', heartbeat_at: '2026-01-01T00:01:05.000Z', completed_at: '2026-01-01T00:01:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'PIPELINE_FAILED: stage always fails; the clone is kept.',
    });

    const { launch, calls } = mockLaunch();
    const result = await dispatch({ dir: root, work_item: 'WK-9600', slice: 's1', launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(result.data.unlandedKeptClones).toEqual(['RUN-00000000-0000-4000-8000-000000009602']);

    const branchSha = execFileSync('git', ['rev-parse', 'dispatch/WK-9600'], { cwd: root }).toString().trim();
    expect(execFileSync('git', ['log', '-1', '--format=%s', branchSha], { cwd: root }).toString().trim()).toBe('unfinished: HO-9603');
    expect(execFileSync('git', ['show', `${branchSha}:src/s1.ts`], { cwd: root }).toString()).toBe('export const s1 = 2;\n');
    expect(execFileSync('git', ['rev-parse', `${branchSha}^`], { cwd: root }).toString().trim()).toBe(baseSha);

    const state1 = await readCandidateState(root, 'HO-9603', 'RUN-00000000-0000-4000-8000-000000009601');
    expect(state1.salvage_status).toBe('saved');
    expect(state1.kept_commit).toBe(branchSha);
    expect(state1.recovered_at).toEqual(expect.any(String));
    expect(await readdirSafe(dirname(clone1))).not.toContain(basename(clone1));

    const state2 = await readCandidateState(root, 'HO-9604', 'RUN-00000000-0000-4000-8000-000000009602');
    expect(state2.salvage_status).toBeUndefined();
    await readFile(join(clone2, 'src', 's2.ts'), 'utf8');
  });

  it('a recovery with a matching kept-clone candidate and delivery_step_timeout_seconds: 60 runs its stage step and its land under timeoutMs: 60000', async () => {
    const root = await setupRecoveryRepo('WK-9610');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
    await writeFile(
      join(root, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 }),
      'utf8',
    );

    await writeCandidateHandoff(root, 'HO-9611', { workItem: 'WK-9610', slice: 's1' });
    await makeKeptClone('RUN-00000000-0000-4000-8000-000000009612', root, baseSha, { 'src/s1.ts': 'export const s1 = 2;\n' });
    await writeCandidateState(root, 'HO-9611', 'RUN-00000000-0000-4000-8000-000000009612', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009612', handoff_id: 'HO-9611', work_item: 'WK-9610', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    });

    const calls: Array<{ scriptContent: string; timeoutMs: number | undefined }> = [];
    const realExecBash = execDirectModule.execBash;
    vi.spyOn(execDirectModule, 'execBash').mockImplementation(async (opts) => {
      calls.push({ scriptContent: opts.scriptContent, timeoutMs: opts.timeoutMs });
      return realExecBash(opts);
    });

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: root, work_item: 'WK-9610', slice: 's1', launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.unlandedKeptClones).toBeUndefined();
    expect(() => execFileSync('git', ['rev-parse', '--verify', 'refs/heads/dispatch/WK-9610'], { cwd: root, stdio: 'ignore' })).not.toThrow();

    const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
    expect(stageCall?.timeoutMs).toBe(60_000);
    const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
    expect(landCall?.timeoutMs).toBe(60_000);
  });

  it('a recovery with a matching kept-clone candidate and delivery_step_timeout_seconds: 0 refuses BAD_RECORD naming the key, and lands nothing', async () => {
    const root = await setupRecoveryRepo('WK-9620');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
    await writeFile(
      join(root, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 0 }),
      'utf8',
    );

    await writeCandidateHandoff(root, 'HO-9621', { workItem: 'WK-9620', slice: 's1' });
    const clone1 = await makeKeptClone('RUN-00000000-0000-4000-8000-000000009622', root, baseSha, { 'src/s1.ts': 'export const s1 = 2;\n' });
    await writeCandidateState(root, 'HO-9621', 'RUN-00000000-0000-4000-8000-000000009622', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009622', handoff_id: 'HO-9621', work_item: 'WK-9620', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    });

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: root, work_item: 'WK-9620', slice: 's1', launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('delivery_step_timeout_seconds');

    expect(() => execFileSync('git', ['rev-parse', '--verify', 'refs/heads/dispatch/WK-9620'], { cwd: root, stdio: 'ignore' })).toThrow();
    const state1 = await readCandidateState(root, 'HO-9621', 'RUN-00000000-0000-4000-8000-000000009622');
    expect(state1.salvage_status).toBeUndefined();
    await readFile(join(clone1, 'src', 's1.ts'), 'utf8');
  });

  it('while an implement run of the work item is active, lands no kept clone, and the branch tip is unchanged', async () => {
    const root = await setupRecoveryRepo('WK-9601');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();

    await writeCandidateHandoff(root, 'HO-9605', { workItem: 'WK-9601', slice: 's1' });
    await makeKeptClone('RUN-00000000-0000-4000-8000-000000009610', root, baseSha, { 'src/s1.ts': 'export const s1 = 2;\n' });
    await writeCandidateState(root, 'HO-9605', 'RUN-00000000-0000-4000-8000-000000009610', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009610', handoff_id: 'HO-9605', work_item: 'WK-9601', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    });

    // A second, ACTIVE run of the same work item (this test process's own pid, so isRunActive is true).
    await writeCandidateHandoff(root, 'HO-9606', { workItem: 'WK-9601', slice: 's1' });
    await writeCandidateState(root, 'HO-9606', 'RUN-00000000-0000-4000-8000-000000009611', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009611', handoff_id: 'HO-9606', work_item: 'WK-9601', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'running', pid: process.pid, pgid: process.pid,
      started_at: '2026-01-01T00:02:00.000Z', heartbeat_at: new Date().toISOString(), completed_at: null,
      outcome: null, delivery_status: null, branch: null, error: null,
    });

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: root, work_item: 'WK-9601', slice: 's1', launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.unlandedKeptClones).toEqual(['RUN-00000000-0000-4000-8000-000000009610']);

    // No branch was ever created -- the tip the active run was cut from never moved.
    expect(() => execFileSync('git', ['rev-parse', '--verify', 'refs/heads/dispatch/WK-9601'], { cwd: root, stdio: 'ignore' })).toThrow();
    const state1 = await readCandidateState(root, 'HO-9605', 'RUN-00000000-0000-4000-8000-000000009610');
    expect(state1.salvage_status).toBeUndefined();
  });

  it('a recovery that finds the start lock held refuses ACTIVE_RUN_EXISTS, naming the holder, and writes no handoff file', async () => {
    const root = await setupRecoveryRepo('WK-9602');
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();

    await writeCandidateHandoff(root, 'HO-9607', { workItem: 'WK-9602', slice: 's1' });
    await makeKeptClone('RUN-00000000-0000-4000-8000-000000009620', root, baseSha, { 'src/s1.ts': 'export const s1 = 2;\n' });
    await writeCandidateState(root, 'HO-9607', 'RUN-00000000-0000-4000-8000-000000009620', {
      schema_version: 2, run_id: 'RUN-00000000-0000-4000-8000-000000009620', handoff_id: 'HO-9607', work_item: 'WK-9602', slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    });

    await mkdir(join(root, '.agent-runs', 'locks'), { recursive: true });
    const lockResult = await acquireLock(join(root, '.agent-runs', 'locks', 'start-WK-9602.lock'), 30_000, 'HO-OTHER');
    expect(lockResult.acquired).toBe(true);

    const before = (await readdirSafe(join(root, 'wiki', 'handoffs'))).sort();
    const { launch, calls } = mockLaunch();
    const result = await dispatch({ dir: root, work_item: 'WK-9602', slice: 's1', launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-OTHER');
    expect(calls).toHaveLength(0);
    const after = (await readdirSafe(join(root, 'wiki', 'handoffs'))).sort();
    expect(after).toEqual(before);
  });
});
