/**
 * PLN-0004 S1 Wave 3 — surface + integration tests.
 *
 * Covers the four wave-3 surfaces named in s1-rulings.md:
 * 1. The MCP `dispatch` tool's registration + input schema (tools.ts).
 * 2. `status()`'s new `runs[]` array against a v2 run dir (status.ts).
 * 3. `status()`'s dual-layout scan across a v1 and a v2 run dir together.
 * 4. `waitForRun()`'s v2 dual-layout lookup returning a terminal v2 run
 *    immediately (wait.ts + lookup.ts's `resolveRun` v2 fallback).
 *
 * Pure unit/fixture tests only — no real controller process is spawned and no
 * real pipeline run happens (mirrors dispatch-background.test.ts). No
 * personal/absolute paths in fixtures (WK-0043 rule); all filesystem tests
 * use temp dirs.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { tools } from '../packages/dispatch-mcp/src/tools.js';
import { dispatch } from '../packages/dispatch-core/src/dispatch-background.js';
import { status } from '../packages/dispatch-core/src/status.js';
import { waitForRun, resolveWatchTimeoutSeconds } from '../packages/dispatch-core/src/wait.js';
import { DEFAULT_WORKER_TIMEOUT_SECONDS } from '../packages/dispatch-core/src/repo-config.js';

// dispatch-cli isn't a tsconfig.tests.json project reference (only test-file
// subjects are) — loaded by file-URL dynamic import, same runtime module tsx
// resolves at the CLI entry point, instead of a static specifier that would
// pull packages/dispatch-cli into this composite project's file list (TS6307).
async function loadDispatchCliRun(): Promise<(args: string[]) => Promise<number>> {
  const modulePath = resolve(process.cwd(), 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  return mod.run;
}

let repoRoot: string;

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), 'kb-dispatch-surface-'));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): Promise<void> {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

async function writeV2State(runDir: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await mkdir(runDir, { recursive: true });
  await writeJson(join(runDir, 'state.json'), {
    schema_version: 2,
    run_id: 'RUN-placeholder',
    handoff_id: 'HO-placeholder',
    model: 'deepseek',
    status: 'running',
    pid: process.pid,
    pgid: process.pid,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date().toISOString(),
    completed_at: null,
    outcome: null,
    delivery_status: null,
    branch: null,
    error: null,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// 1. MCP `dispatch` tool
// ---------------------------------------------------------------------------

describe('dispatch MCP tool', () => {
  it('is registered with the expected input schema fields', () => {
    const dispatchTool = tools.find((t) => t.name === 'dispatch');
    expect(dispatchTool).toBeTruthy();
    expect(dispatchTool?.description).toBeTruthy();
    expect(typeof dispatchTool?.handler).toBe('function');

    // Duck-typed rather than importing zod's internal ZodObject/shape type names
    // (which zod v4 restructured under a `$Zod*` core namespace) — this is a
    // runtime introspection of the same z.object({...}) shape tools.ts builds.
    const shape = (dispatchTool?.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect(Object.keys(shape)).not.toContain('handoff');
    expect(Object.keys(shape).sort()).toEqual(
      [
        'acceptance', 'backend', 'constraints', 'context', 'credentials', 'data_mounts', 'dir', 'effort',
        'expected_output', 'export_mounts', 'fixup_context', 'mode', 'model', 'objective',
        'preflight', 'read_first', 'resolve_conflicts', 'resume', 'runtime_envs', 'slice', 'worker_timeout_seconds', 'title', 'validation', 'vars',
        'verbose', 'web', 'work_item',
      ].sort(), // a new dispatch form (resolve_conflicts) adds a key here -- a stale pin
    );
  });

  it('resume with mode: code_review, or with a job mode, is refused INVALID_HANDOFF naming resume', async () => {
    const withCodeReview = await dispatch({ dir: repoRoot, work_item: 'WK-0001', mode: 'code_review', resume: true });
    expect(withCodeReview.ok).toBe(false);
    if (!withCodeReview.ok) {
      expect(withCodeReview.error).toBe('INVALID_HANDOFF');
      expect(withCodeReview.message).toContain('resume');
    }

    const withJobMode = await dispatch({
      dir: repoRoot,
      mode: 'redteam',
      resume: true,
      title: 'A job',
      acceptance: ['a'],
      validation: ['v'],
    });
    expect(withJobMode.ok).toBe(false);
    if (!withJobMode.ok) {
      expect(withJobMode.error).toBe('INVALID_HANDOFF');
      expect(withJobMode.message).toContain('resume');
    }
  });

  it('requires dir; every other field is optional at the schema level — the schema checks types only, and dispatch() itself picks the form and refuses a mix', () => {
    const dispatchTool = tools.find((t) => t.name === 'dispatch')!;

    const valid = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
      model: 'deepseek',
      backend: 'openrouter',
    });
    expect(valid.success).toBe(true);

    // WK-0070: model/backend are optional at the schema level — omitting both
    // is a valid call that resolves by HO mode downstream in
    // launchDispatchBackground, not a schema violation.
    const omittedModelAndBackend = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
    });
    expect(omittedModelAndBackend.success).toBe(true);

    const missingDir = dispatchTool.inputSchema.safeParse({
      work_item: 'WK-0001',
      model: 'deepseek',
      backend: 'openrouter',
    });
    expect(missingDir.success).toBe(false);

    // The schema drops unknown keys, as for every kb tool — a stray `handoff`
    // key (the removed call) is silently stripped, not refused by name.
    const strayHandoff = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
      handoff: 'wiki/handoffs/HO-0004.md',
    });
    expect(strayHandoff.success).toBe(true);
    if (strayHandoff.success) {
      expect((strayHandoff.data as Record<string, unknown>).handoff).toBeUndefined();
    }
  });

  // dispatch takes work_item (writing the handoff from a work item's row, or, with fixup_context, a
  // fix-up of its last unmerged delivery) as one of its four forms. The schema itself enforces
  // no cross-field combination — that lives in dispatch() itself
  // (tests/dispatch-from-work-item.test.ts covers its refusals: neither work_item nor a job mode,
  // fixup_context without work_item).
  it('accepts work_item (with slice or fixup_context) at the schema level', () => {
    const dispatchTool = tools.find((t) => t.name === 'dispatch')!;

    const byWorkItem = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
      model: 'deepseek',
    });
    expect(byWorkItem.success).toBe(true);

    const withSlice = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
      slice: 's1',
    });
    expect(withSlice.success).toBe(true);

    const withFixupContext = dispatchTool.inputSchema.safeParse({
      dir: repoRoot,
      work_item: 'WK-0001',
      fixup_context: 'F1: fix it',
    });
    expect(withFixupContext.success).toBe(true);
  });

  it('the CLI help shows --fixup-context under the dispatch command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      await runDispatchCli(['--help']);
      const helpText = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      const dispatchStart = helpText.indexOf('  dispatch                   Run the v2 dispatch pipeline (always backgrounds)');
      const dispatchSection = helpText.slice(dispatchStart, helpText.indexOf('  wait-for-run', dispatchStart));
      expect(dispatchSection).toContain('--fixup-context');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('the CLI help shows --mode code_review under the dispatch command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      await runDispatchCli(['--help']);
      const helpText = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      const dispatchStart = helpText.indexOf('  dispatch                   Run the v2 dispatch pipeline (always backgrounds)');
      const dispatchSection = helpText.slice(dispatchStart, helpText.indexOf('  wait-for-run', dispatchStart));
      expect(dispatchSection).toContain('--mode code_review');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('the CLI help shows the job flags under the dispatch command', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      await runDispatchCli(['--help']);
      const helpText = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      const dispatchStart = helpText.indexOf('  dispatch                   Run the v2 dispatch pipeline (always backgrounds)');
      const dispatchSection = helpText.slice(dispatchStart, helpText.indexOf('  wait-for-run', dispatchStart));
      for (const flag of [
        '--title', '--acceptance', '--validation', '--objective', '--context', '--constraints',
        '--expected-output', '--read-first', '--work-item', '--vars',
      ]) {
        expect(dispatchSection, flag).toContain(flag);
      }
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  // The removed start calls leave no trace in the CLI help text.
  it('the CLI help names no create-handoff, no restamp and no --handoff', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      await runDispatchCli(['--help']);
      const helpText = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(helpText).not.toContain('create-handoff');
      expect(helpText).not.toContain('restamp');
      expect(helpText).not.toContain('--handoff');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  // dispatch() refuses MISSING_FIELD before any launch when neither work_item nor a job mode is given;
  // a stray --handoff flag (the removed call) is simply ignored, not read.
  it('the CLI --handoff flag is ignored: dispatch exits non-zero with MISSING_FIELD and starts no run', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      const exitCode = await runDispatchCli([
        'dispatch', '--dir', repoRoot, '--handoff', 'wiki/handoffs/HO-0004.md', '--json',
      ]);
      expect(exitCode).not.toBe(0);
      const stdoutJson = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
      expect(stdoutJson).toMatchObject({ ok: false, error: 'MISSING_FIELD' });
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// init-dispatch MCP tool (S3 ruling 11)
// ---------------------------------------------------------------------------

describe('init-dispatch MCP tool', () => {
  it('is registered with a {dir} input schema', () => {
    const initDispatchTool = tools.find((t) => t.name === 'init-dispatch');
    expect(initDispatchTool).toBeTruthy();
    expect(initDispatchTool?.description).toBeTruthy();
    expect(typeof initDispatchTool?.handler).toBe('function');

    const shape = (initDispatchTool?.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect(Object.keys(shape).sort()).toEqual(['dir'].sort());
  });

  it('scaffolds wiki/.dispatch/ (blank tables + README) when invoked through the tool handler', async () => {
    const initDispatchTool = tools.find((t) => t.name === 'init-dispatch')!;
    const result = (await initDispatchTool.handler({ dir: repoRoot })) as {
      ok: boolean;
      data?: { created: string[]; updated: string[] };
    };
    expect(result.ok).toBe(true);
    expect(result.data?.created.sort()).toEqual(
      ['README.md', 'backends.json', 'models.json', 'profiles.json'].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// 2 & 3. status() runs[]
// ---------------------------------------------------------------------------

describe('status() runs[] (s1-rulings ruling 6)', () => {
  it('includes a v2 run with the expected RunInfo shape and a log tail', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0500', 'RUN-v2a');
    await writeV2State(runDir, { run_id: 'RUN-v2a', handoff_id: 'HO-0500' });

    const logLines = Array.from({ length: 15 }, (_, i) => `line-${i}`);
    await writeFile(join(runDir, 'worker-output.log'), `${logLines.join('\n')}\n`, 'utf-8');

    const result = await status(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const run = result.data.runs.find((r) => r.runId === 'RUN-v2a');
    expect(run).toBeTruthy();
    expect(run?.handoffId).toBe('HO-0500');
    expect(run?.schemaVersion).toBe(2);
    expect(run?.model).toBe('deepseek');
    expect(run?.status).toBe('running');
    expect(run?.stale).toBe(false);
    expect(run?.runtimeSeconds).toEqual(expect.any(Number));
    expect(run?.heartbeatAgeSeconds).toEqual(expect.any(Number));
    expect(run?.logTail).toEqual(logLines.slice(-10));
  });

  it('marks an active run stale when its heartbeat is old and its pid is dead', async () => {
    const DEAD_PID = 999_999_999;
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0510', 'RUN-v2stale');
    await writeV2State(runDir, {
      run_id: 'RUN-v2stale',
      handoff_id: 'HO-0510',
      pid: DEAD_PID,
      pgid: DEAD_PID,
      heartbeat_at: new Date(Date.now() - 3600_000).toISOString(),
    });

    const result = await status(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const run = result.data.runs.find((r) => r.runId === 'RUN-v2stale');
    expect(run?.stale).toBe(true);
    expect(run?.logTail).toBeNull(); // no worker-output.log written for this fixture
  });

  it('enumerates both v1 (metadata/state.json) and v2 (root state.json) run dirs together', async () => {
    const v1RunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0501', 'RUN-v1a');
    await mkdir(join(v1RunDir, 'metadata'), { recursive: true });
    await writeJson(join(v1RunDir, 'metadata', 'state.json'), {
      schema_version: 1,
      run_id: 'RUN-v1a',
      status: 'completed',
      pid: process.pid,
      pgid: process.pid,
      started_at: new Date(Date.now() - 120_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 60_000).toISOString(),
    });

    const v2RunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0502', 'RUN-v2b');
    await writeV2State(v2RunDir, {
      run_id: 'RUN-v2b',
      handoff_id: 'HO-0502',
      model: 'qwen3:8b',
      status: 'completed',
      completed_at: new Date(Date.now() - 60_000).toISOString(),
      started_at: new Date(Date.now() - 120_000).toISOString(),
      outcome: 'completed',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-0502',
    });

    const result = await status(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const v1Run = result.data.runs.find((r) => r.runId === 'RUN-v1a');
    const v2Run = result.data.runs.find((r) => r.runId === 'RUN-v2b');

    expect(v1Run).toBeTruthy();
    expect(v1Run?.handoffId).toBe('HO-0501');
    expect(v1Run?.schemaVersion).toBe(1);
    expect(v1Run?.status).toBe('completed');
    expect(v1Run?.model).toBeNull();
    expect(v1Run?.deliveryStatus).toBeNull();

    expect(v2Run).toBeTruthy();
    expect(v2Run?.schemaVersion).toBe(2);
    expect(v2Run?.deliveryStatus).toBe('delivered');
    expect(v2Run?.branch).toBe('dispatch/HO-0502');

    // Repo-scoped run count (unlike the token buckets, this reads only under
    // repoRoot, so it's safe to assert without isolating the operator config dir).
    expect(result.data.runCount).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 4. waitForRun v2 dual-layout lookup
// ---------------------------------------------------------------------------

describe('waitForRun v2 dual-layout lookup (s1-rulings ruling 5/7)', () => {
  it('returns immediately with the terminal status for a v2 run, timeout 0', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0503', 'RUN-v2c');
    await writeV2State(runDir, {
      run_id: 'RUN-v2c',
      handoff_id: 'HO-0503',
      status: 'completed',
      started_at: new Date(Date.now() - 30_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 5_000).toISOString(),
      completed_at: new Date(Date.now() - 5_000).toISOString(),
      outcome: 'completed',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-0503',
    });

    const result = await waitForRun({ dir: repoRoot, runId: 'RUN-v2c', timeoutSeconds: 0 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.status).toBe('completed');
    expect(result.data.runId).toBe('RUN-v2c');
    expect(result.data.handoffId).toBe('HO-0503');
    expect(result.data.completedAt).toEqual(expect.any(String));
    expect(result.data.reviewId).toBe('');
  });

  it('returns the current (non-terminal) v2 status on timeout without a v1 metadata dir', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0504', 'RUN-v2d');
    await writeV2State(runDir, { run_id: 'RUN-v2d', handoff_id: 'HO-0504', status: 'running' });

    const result = await waitForRun({
      dir: repoRoot,
      runId: 'RUN-v2d',
      timeoutSeconds: 0,
      pollIntervalMs: 10,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.status).toBe('running');
    expect(result.data.runId).toBe('RUN-v2d');
  });
});

// ---------------------------------------------------------------------------
// resolveWatchTimeoutSeconds
// ---------------------------------------------------------------------------

describe('resolveWatchTimeoutSeconds', () => {
  it('an explicit timeoutSeconds always wins, including 0', () => {
    expect(resolveWatchTimeoutSeconds(100, 3600)).toBe(100);
    expect(resolveWatchTimeoutSeconds(0, 3600)).toBe(0);
  });

  it('falls back to the worker limit + 360s when no explicit timeout is given', () => {
    expect(resolveWatchTimeoutSeconds(undefined, 3600)).toBe(3960);
  });

  it('falls back to the built-in default + 360s when neither an explicit timeout nor a worker limit is known', () => {
    expect(resolveWatchTimeoutSeconds(undefined, undefined)).toBe(DEFAULT_WORKER_TIMEOUT_SECONDS + 360);
    expect(resolveWatchTimeoutSeconds(undefined, null)).toBe(DEFAULT_WORKER_TIMEOUT_SECONDS + 360);
  });
});

// ---------------------------------------------------------------------------
// waitForRun onProgress
// ---------------------------------------------------------------------------

describe('waitForRun onProgress', () => {
  it('calls onProgress at least once with elapsed/heartbeat age and the run worker limit, while the run stays running', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0505', 'RUN-v2e');
    await writeV2State(runDir, {
      run_id: 'RUN-v2e',
      handoff_id: 'HO-0505',
      status: 'running',
      started_at: new Date(Date.now() - 90_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 90_000).toISOString(),
      worker_limit_seconds: 600,
    });

    const progressCalls: Array<{ runId: string; status: string; elapsedSeconds: number; heartbeatAgeSeconds: number; workerLimitSeconds: number | null }> = [];

    const result = await waitForRun({
      dir: repoRoot,
      runId: 'RUN-v2e',
      timeoutSeconds: 1,
      pollIntervalMs: 20,
      progressIntervalMs: 200,
      onProgress: (progress) => {
        progressCalls.push(progress);
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('running');

    expect(progressCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of progressCalls) {
      expect(call.elapsedSeconds).toBeGreaterThanOrEqual(90);
      expect(call.heartbeatAgeSeconds).toBeGreaterThanOrEqual(90);
      expect(call.workerLimitSeconds).toBe(600);
    }
  });

  it('never calls onProgress when progressIntervalMs is 0', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0506', 'RUN-v2f');
    await writeV2State(runDir, {
      run_id: 'RUN-v2f',
      handoff_id: 'HO-0506',
      status: 'running',
      started_at: new Date(Date.now() - 90_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 90_000).toISOString(),
      worker_limit_seconds: 600,
    });

    const progressCalls: unknown[] = [];

    const result = await waitForRun({
      dir: repoRoot,
      runId: 'RUN-v2f',
      timeoutSeconds: 1,
      pollIntervalMs: 20,
      progressIntervalMs: 0,
      onProgress: (progress) => {
        progressCalls.push(progress);
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('running');
    expect(progressCalls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// waitForRun deadline derives from the run's worker limit
// ---------------------------------------------------------------------------
//
// Real timers throughout (waitForRun does a real file read on every poll —
// faking timers would leave that read's own microtasks/timeouts unresolved).
// Date.now() is stubbed to advance by a fixed step on every call instead, so
// the loop's own deadline math — not wall-clock time — decides when it
// exits; the stub records the last value it returned so the assertion below
// reads exactly what the code under test last saw, without an extra call of
// its own perturbing it.
// ---------------------------------------------------------------------------

describe('waitForRun deadline derives from the run worker limit (mocked clock)', () => {
  let dateNowSpy: ReturnType<typeof vi.spyOn> | undefined;

  afterEach(() => {
    dateNowSpy?.mockRestore();
    dateNowSpy = undefined;
  });

  function mockAdvancingClock(startMs: number, stepMs: number): () => number {
    let next = startMs;
    let last = startMs;
    dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      last = next;
      next += stepMs;
      return last;
    });
    return () => last;
  }

  it('with a 10s worker limit and no explicit timeout, the deadline is the limit + 360s', async () => {
    const startMs = 1_700_000_000_000;
    const getLastClockValue = mockAdvancingClock(startMs, 5_000);

    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0507', 'RUN-v2g');
    await mkdir(runDir, { recursive: true });
    await writeJson(join(runDir, 'state.json'), {
      schema_version: 2,
      run_id: 'RUN-v2g',
      handoff_id: 'HO-0507',
      model: 'deepseek',
      status: 'running',
      pid: null,
      pgid: null,
      started_at: new Date(startMs).toISOString(),
      heartbeat_at: new Date(startMs).toISOString(),
      completed_at: null,
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
      worker_limit_seconds: 10,
    });

    const result = await waitForRun({
      dir: repoRoot,
      runId: 'RUN-v2g',
      pollIntervalMs: 1,
      progressIntervalMs: 0,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('running');

    const lastClockValue = getLastClockValue();
    expect(lastClockValue).toBeGreaterThanOrEqual(startMs + 370_000);
    expect(lastClockValue).toBeLessThan(startMs + 380_000);
  });

  it('with no worker limit recorded, the deadline is the built-in default + 360s', async () => {
    const startMs = 1_700_000_000_000;
    const getLastClockValue = mockAdvancingClock(startMs, 5_000);

    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0508', 'RUN-v2h');
    await mkdir(runDir, { recursive: true });
    await writeJson(join(runDir, 'state.json'), {
      schema_version: 2,
      run_id: 'RUN-v2h',
      handoff_id: 'HO-0508',
      model: 'deepseek',
      status: 'running',
      pid: null,
      pgid: null,
      started_at: new Date(startMs).toISOString(),
      heartbeat_at: new Date(startMs).toISOString(),
      completed_at: null,
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });

    const result = await waitForRun({
      dir: repoRoot,
      runId: 'RUN-v2h',
      pollIntervalMs: 1,
      progressIntervalMs: 0,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('running');

    const lastClockValue = getLastClockValue();
    expect(lastClockValue).toBeGreaterThanOrEqual(startMs + 3_960_000);
    expect(lastClockValue).toBeLessThan(startMs + 3_970_000);
  });
});

// ---------------------------------------------------------------------------
// wait-for-run CLI progress line + watch timeout
// ---------------------------------------------------------------------------

describe('wait-for-run CLI progress line', () => {
  it('prints a progress line naming the run worker limit on stderr, and exits 3 on watch timeout', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0509', 'RUN-v2i');
    await writeV2State(runDir, {
      run_id: 'RUN-v2i',
      handoff_id: 'HO-0509',
      status: 'running',
      worker_limit_seconds: 600,
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      const exitCode = await runDispatchCli([
        'wait-for-run',
        '--dir', repoRoot,
        '--run-id', 'RUN-v2i',
        '--timeout-seconds', '3',
        '--progress-seconds', '1',
      ]);

      expect(exitCode).toBe(3);

      const stderrLines = errorSpy.mock.calls.map((call) => String(call[0]));
      expect(
        stderrLines.some((line) =>
          /^wait-for-run: RUN-\S+ running; elapsed \d+s of a 600s worker limit; heartbeat \d+s ago$/.test(line),
        ),
      ).toBe(true);

      const stdoutJson = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
      expect(stdoutJson).toMatchObject({ ok: false, error: 'WATCH_TIMEOUT' });
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  }, 10_000);
});
