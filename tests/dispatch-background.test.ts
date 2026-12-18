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
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkActiveRunExists,
  pollDispatchStartGate,
} from '../packages/dispatch-core/src/dispatch-background.js';
import {
  buildRunningState,
  deriveTerminalFields,
  parseControllerArgv,
} from '../packages/dispatch-core/src/dispatch-controller-entry.js';
import { ok, fail, type DispatchResult } from '../packages/dispatch-core/src/errors.js';
import type { DeliveryOutcome } from '../packages/dispatch-core/src/delivery.js';
import type { DispatchResult2 } from '../packages/dispatch-core/src/pipeline.js';
import { writeJsonAtomic } from '../packages/dispatch-core/src/run-state.js';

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
// ACTIVE_RUN_EXISTS guard (dispatch-background.ts)
// ---------------------------------------------------------------------------

describe('checkActiveRunExists (ACTIVE_RUN_EXISTS guard)', () => {
  it('refuses when a running run has a fresh heartbeat and a live pid', async () => {
    await writeState('HO-0200', 'RUN-aaa', {
      schema_version: 2,
      status: 'running',
      pid: process.pid,
      heartbeat_at: new Date().toISOString(),
    });

    const result = await checkActiveRunExists(repoRoot, 'HO-0200');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    }
  });

  it('refuses when a running run has a dead pid but a fresh heartbeat', async () => {
    await writeState('HO-0201', 'RUN-bbb', {
      schema_version: 2,
      status: 'running',
      pid: DEAD_PID,
      heartbeat_at: new Date().toISOString(),
    });

    const result = await checkActiveRunExists(repoRoot, 'HO-0201');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    }
  });

  it('refuses when a running run has a stale heartbeat but a live pid', async () => {
    await writeState('HO-0202', 'RUN-ccc', {
      schema_version: 2,
      status: 'running',
      pid: process.pid,
      heartbeat_at: new Date(Date.now() - 3600_000).toISOString(), // 1h stale
    });

    const result = await checkActiveRunExists(repoRoot, 'HO-0202');
    expect(result.ok).toBe(false);
  });

  it('passes when the only run for the handoff is terminal', async () => {
    await writeState('HO-0203', 'RUN-ddd', {
      schema_version: 2,
      status: 'completed',
      pid: process.pid,
      heartbeat_at: new Date(Date.now() - 3600_000).toISOString(),
    });

    const result = await checkActiveRunExists(repoRoot, 'HO-0203');
    expect(result.ok).toBe(true);
  });

  it('passes when a running run has both a stale heartbeat and a dead pid (crashed run)', async () => {
    await writeState('HO-0204', 'RUN-eee', {
      schema_version: 2,
      status: 'running',
      pid: DEAD_PID,
      heartbeat_at: new Date(Date.now() - 3600_000).toISOString(),
    });

    const result = await checkActiveRunExists(repoRoot, 'HO-0204');
    expect(result.ok).toBe(true);
  });

  it('passes when no run directory exists yet for the handoff', async () => {
    const result = await checkActiveRunExists(repoRoot, 'HO-NONE');
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Start-gate poll (dispatch-background.ts)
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
  });

  it('fails fast (not a full timeout) when the controller pid is already dead', async () => {
    const statePath = join(repoRoot, '.agent-runs', 'runs', 'HO-0303', 'RUN-dead', 'state.json');
    const result = await pollDispatchStartGate(statePath, DEAD_PID, 5000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
      expect(result.message).toMatch(/exited/i);
    }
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
      'WORKER_TIMEOUT_EXCEEDS_CAP: Handoff HO-0310 declares timeout_secs 3600, exceeding the operator cap of 1800s.';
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
        'Handoff HO-0310 declares timeout_secs 3600, exceeding the operator cap of 1800s.',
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
  it('produces the schema_version 2 running shape', () => {
    const state = buildRunningState({
      runId: 'RUN-abc',
      handoffId: 'HO-0004',
      model: 'deepseek',
      pid: 1234,
      startedAt: '2026-09-07T00:00:00.000Z',
      heartbeatAt: '2026-09-07T00:00:00.000Z',
    });

    expect(state).toEqual({
      schema_version: 2,
      run_id: 'RUN-abc',
      handoff_id: 'HO-0004',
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
  // carry configured_limit_secs / elapsed_secs / heartbeat_age_secs, computed
  // from fixed/injected timestamps — never a real 30-minute wait.
  it('a watchdog-timeout failure carries configured_limit_secs, elapsed_secs and heartbeat_age_secs, computed from injected timing', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      'Worker timed out after 3600s (watchdog fired).',
      { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', truncated: false, timedOut: true, streamDrainTimedOut: false, configured_limit_secs: 3600 },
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
      configured_limit_secs: 3600,
      elapsed_secs: 3600,
      heartbeat_age_secs: 120,
    });
  });

  it('a watchdog-kill detail carrying salvage_status/salvage_branch returns both alongside the three AC4 fields', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      'Worker timed out after 3600s (watchdog fired). Work so far is saved on branch salvage/HO-0001/RUN-abc; it never merges.',
      {
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM',
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
        configured_limit_secs: 3600,
        salvage_status: 'saved',
        salvage_branch: 'salvage/HO-0001/RUN-abc',
      },
    );
    const terminal = deriveTerminalFields(result, null, {
      startedAt: '2026-11-12T00:00:00.000Z',
      heartbeatAt: '2026-11-12T00:58:00.000Z',
      now: '2026-11-12T01:00:00.000Z',
    });
    expect(terminal.salvage_status).toBe('saved');
    expect(terminal.salvage_branch).toBe('salvage/HO-0001/RUN-abc');
  });

  it('a non-timeout failure carries none of the three AC4 fields nor the two salvage fields, even when timing is supplied', () => {
    const result: DispatchResult<DispatchResult2> = fail('PREFLIGHT_FAILED', 'bwrap userns unavailable');
    const terminal = deriveTerminalFields(result, null, {
      startedAt: '2026-11-12T00:00:00.000Z',
      heartbeatAt: '2026-11-12T00:58:00.000Z',
      now: '2026-11-12T01:00:00.000Z',
    });
    expect(terminal).not.toHaveProperty('configured_limit_secs');
    expect(terminal).not.toHaveProperty('elapsed_secs');
    expect(terminal).not.toHaveProperty('heartbeat_age_secs');
    expect(terminal).not.toHaveProperty('salvage_status');
    expect(terminal).not.toHaveProperty('salvage_branch');
  });

  // salvage_status/salvage_branch/kept_clone are written by EVERY run end
  // that salvaged, not only a watchdog kill — decoupled from the three
  // watchdog kill fields, which stay watchdog-only.
  it('a non-timeout failure whose detail carries salvage_status, salvage_branch and kept_clone writes all three and none of the three kill fields', () => {
    const result: DispatchResult<DispatchResult2> = fail(
      'DELIVERY_FAILED',
      'Stage script exited with code 1. Work not saved: stage always fails; the clone is kept at /tmp/kb-dispatch-clone-abc.',
      {
        salvage_status: 'failed',
        salvage_branch: null,
        kept_clone: '/tmp/kb-dispatch-clone-abc',
      },
    );
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.salvage_status).toBe('failed');
    expect(terminal.salvage_branch).toBeNull();
    expect(terminal.kept_clone).toBe('/tmp/kb-dispatch-clone-abc');
    expect(terminal).not.toHaveProperty('configured_limit_secs');
    expect(terminal).not.toHaveProperty('elapsed_secs');
    expect(terminal).not.toHaveProperty('heartbeat_age_secs');
  });

  it('a conflict delivery result with salvage set writes salvage_status/salvage_branch/kept_clone from it', () => {
    const result: DispatchResult<DispatchResult2> = ok({
      runId: 'RUN-conflict',
      handoffId: 'HO-0001',
      model: 'claude-sonnet-5',
      delivery: { status: 'conflict', existingTree: 'tree-a', newTree: 'tree-b' },
      responsePath: '/tmp/response.md',
      runDir: '/tmp/run-dir',
      outcome: 'failed',
      reason: 'delivery_conflict',
      salvage: { status: 'saved', branch: 'salvage/HO-0001/RUN-conflict', kept_clone: undefined },
    });
    const terminal = deriveTerminalFields(result, null);
    expect(terminal.salvage_status).toBe('saved');
    expect(terminal.salvage_branch).toBe('salvage/HO-0001/RUN-conflict');
    expect(terminal).not.toHaveProperty('kept_clone');
    expect(terminal.reason).toBe('delivery_conflict');
  });

  // HO-0459: deriveVerdict's advisory-mode fault — the response doc's outcome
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
      model: 'claude-sonnet-5',
      pid: 1234,
      startedAt,
      heartbeatAt: lastHeartbeatAt,
    });

    const timeoutResult: DispatchResult<DispatchResult2> = fail(
      'PIPELINE_FAILED',
      'Worker timed out after 3600s (watchdog fired).',
      { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', truncated: false, timedOut: true, streamDrainTimedOut: false, configured_limit_secs: 3600 },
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
      configured_limit_secs: terminal.configured_limit_secs,
      elapsed_secs: terminal.elapsed_secs,
      heartbeat_age_secs: terminal.heartbeat_age_secs,
    };
    await writeJsonAtomic(statePath, terminalState);

    const written = JSON.parse(await readFile(statePath, 'utf-8'));
    expect(written.configured_limit_secs).toBe(3600);
    expect(written.elapsed_secs).toBe(3600);
    expect(written.heartbeat_age_secs).toBe(120);
  });

  it('a non-timeout terminal state has none of the three AC4 fields', async () => {
    const statePath = join(repoRoot, 'state.json');
    const startedAt = '2026-11-12T00:00:00.000Z';
    const lastHeartbeatAt = '2026-11-12T00:58:00.000Z';
    const now = '2026-11-12T01:00:00.000Z';

    const runningState = buildRunningState({
      runId: 'RUN-wd2',
      handoffId: 'HO-0260',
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
      configured_limit_secs: terminal.configured_limit_secs,
      elapsed_secs: terminal.elapsed_secs,
      heartbeat_age_secs: terminal.heartbeat_age_secs,
    };
    await writeJsonAtomic(statePath, terminalState);

    const written = JSON.parse(await readFile(statePath, 'utf-8'));
    expect(written).not.toHaveProperty('configured_limit_secs');
    expect(written).not.toHaveProperty('elapsed_secs');
    expect(written).not.toHaveProperty('heartbeat_age_secs');
  });
});
