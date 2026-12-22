/**
 * WK-0461 s3 — runs keyed by work item and slice.
 *
 * Covers the three plumbing changes this slice makes: a run's `state.json` records
 * `work_item`/`slice`/`mode` from its first write (`buildRunningState`,
 * dispatch-controller-entry.ts); `findActiveWorkItemRun` (work-item-chain.ts) reads those
 * fields from run states alone, excluding one run by run id rather than by handoff id; and a
 * post-spawn launch failure keeps its handoff file instead of removing it
 * (`handleLaunchFailure`/`controllerWasSpawned`, dispatch-background.ts). The heartbeat/pid
 * liveness matrix that used to live on the now-removed per-handoff active-run guard lives here now,
 * against `isRunActive` directly — no personal/absolute paths in fixtures (WK-0043 rule).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';

import { buildRunningState } from '../packages/dispatch-core/src/dispatch-controller-entry.js';
import { isRunActive } from '../packages/dispatch-core/src/run-state.js';
import { findActiveWorkItemRun } from '../packages/dispatch-core/src/work-item-chain.js';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import {
  controllerWasSpawned,
  dispatch,
  type DispatchBackgroundOpts,
  type DispatchBackgroundResult,
} from '../packages/dispatch-core/src/dispatch-background.js';
import type { Handoff } from '../packages/dispatch-core/src/ho.js';
import { ok, fail, type DispatchResult } from '../packages/dispatch-core/src/errors.js';
import { SLICE_ID, slicesSection, writeSliceWorkItem } from './helpers/slice-fixture.js';

const WK = 'WK-9500';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
}

async function listHandoffFiles(repo: string): Promise<string[]> {
  try {
    return (await readdir(join(repo, 'wiki', 'handoffs'))).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

async function writeRunState(dir: string, hoId: string, runId: string, state: Record<string, unknown>): Promise<void> {
  const runDir = join(dir, '.agent-runs', 'runs', hoId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

// ---------------------------------------------------------------------------
// buildRunningState — work_item/slice/mode recorded from the first write
// ---------------------------------------------------------------------------

describe('buildRunningState', () => {
  it('records the handoff\'s own work_item, slice and mode', () => {
    const state = buildRunningState({
      runId: 'RUN-abc',
      handoffId: 'HO-0004',
      workItem: 'WK-0123',
      slice: 's2',
      mode: 'implement',
      model: 'deepseek',
      pid: 1234,
      startedAt: '2026-09-07T00:00:00.000Z',
      heartbeatAt: '2026-09-07T00:00:00.000Z',
    });

    expect(state.work_item).toBe('WK-0123');
    expect(state.slice).toBe('s2');
    expect(state.mode).toBe('implement');
  });

  it('records null work_item/slice for a handoff that declares neither (e.g. a job mode)', () => {
    const state = buildRunningState({
      runId: 'RUN-def',
      handoffId: 'HO-0005',
      workItem: null,
      slice: null,
      mode: 'redteam',
      model: 'deepseek',
      pid: 1234,
      startedAt: '2026-09-07T00:00:00.000Z',
      heartbeatAt: '2026-09-07T00:00:00.000Z',
    });

    expect(state.work_item).toBeNull();
    expect(state.slice).toBeNull();
    expect(state.mode).toBe('redteam');
  });
});

// ---------------------------------------------------------------------------
// isRunActive — the heartbeat/pid liveness matrix (moved from the removed
// the removed per-handoff active-run guard, s1-rulings ruling 3)
// ---------------------------------------------------------------------------

// An implausibly large pid: reliably not a live process on any real host.
const DEAD_PID = 999_999_999;

describe('isRunActive (heartbeat/pid liveness matrix)', () => {
  it('a fresh heartbeat and a live pid is active', () => {
    expect(isRunActive({ status: 'running', pid: process.pid, heartbeat_at: new Date().toISOString() })).toBe(true);
  });

  it('a dead pid with a fresh heartbeat is still active (heartbeat wins)', () => {
    expect(isRunActive({ status: 'running', pid: DEAD_PID, heartbeat_at: new Date().toISOString() })).toBe(true);
  });

  it('a stale heartbeat with a live pid is still active (pid wins)', () => {
    expect(
      isRunActive({ status: 'running', pid: process.pid, heartbeat_at: new Date(Date.now() - 3_600_000).toISOString() }),
    ).toBe(true);
  });

  it('a stale heartbeat and a dead pid is not active (crashed run)', () => {
    expect(
      isRunActive({ status: 'running', pid: DEAD_PID, heartbeat_at: new Date(Date.now() - 3_600_000).toISOString() }),
    ).toBe(false);
  });

  it('a terminal status is never active, whatever the heartbeat or pid', () => {
    expect(
      isRunActive({ status: 'completed', pid: process.pid, heartbeat_at: new Date(Date.now() - 3_600_000).toISOString() }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// findActiveWorkItemRun — run states alone, never a handoff file read
// ---------------------------------------------------------------------------

describe('findActiveWorkItemRun (run states alone)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-run-key-active-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await writeFile(join(repo, 'README.md'), '# fixture\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('finds an active implement run of the work item from state.json alone — no wiki/handoffs/ directory exists at all', async () => {
    expect(await listHandoffFiles(repo)).toEqual([]);
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-0002', runId: 'RUN-0001' });
    // Still no handoff file: the match came from state.json's own fields, not a parse.
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('a state.json recording a different work_item is not found', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: 'WK-9999',
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('a state.json recording a non-implement mode is not found, even with a matching work_item', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'code_review',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('excludeRunId leaves out one run BY RUN ID: excluding the only active run finds nothing', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK, 'RUN-0001');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('excludeRunId does not exclude a DIFFERENT run under the same handoff id', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });
    await writeRunState(repo, 'HO-0002', 'RUN-0002', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK, 'RUN-0001');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-0002', runId: 'RUN-0002' });
  });
});

// ---------------------------------------------------------------------------
// checkAdmission / checkWorkItemChain — excludeRunId self-exclusion
// ---------------------------------------------------------------------------

describe('checkAdmission — excludeRunId (the controller\'s own re-run of admission)', () => {
  let repo: string;

  function headSha(): string {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
  }

  function chainHandoff(overrides: Partial<Handoff> = {}): Handoff {
    return {
      id: 'HO-9501',
      title: 'Self-exclusion fixture',
      mode: 'implement',
      write_scope: ['src/'],
      base_ref: null,
      base_sha: headSha(),
      web: false,
      credentials: [],
      data_mounts: [],
      export_mounts: [],
      runtime_envs: [],
      read_first: ['README.md'],
      vars: [],
      acceptance: ['AC-1: example'],
      validation: ['true'],
      status: 'draft',
      work_item: WK,
      slice: SLICE_ID,
      ...overrides,
    };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-run-key-self-exclude-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
    await writeFile(join(repo, 'README.md'), 'test repo\n', 'utf8');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export {};\n', 'utf8');
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', 'issues', `${WK}.md`),
      `---\nid: "${WK}"\ntitle: "Fixture WK"\nstatus: todo\n---\n\n# ${WK}: Fixture\n\n${slicesSection()}`,
      'utf8',
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('with no excludeRunId, the handoff\'s own just-written running state refuses it ACTIVE_RUN_EXISTS', async () => {
    await writeRunState(repo, 'HO-9501', 'RUN-self', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await checkAdmission(chainHandoff(), repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
  });

  it('passing the run\'s own id as excludeRunId admits it — the controller never refuses its own re-run', async () => {
    await writeRunState(repo, 'HO-9501', 'RUN-self', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await checkAdmission(chainHandoff(), repo, 'RUN-self');
    expect(result.ok).toBe(true);
  });

  it('excludeRunId only excludes that one run id: another active run of the same work item still refuses', async () => {
    await writeRunState(repo, 'HO-9501', 'RUN-self', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });
    await writeRunState(repo, 'HO-9502', 'RUN-other', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: DEAD_PID,
      work_item: WK,
      mode: 'implement',
    });

    const result = await checkAdmission(chainHandoff(), repo, 'RUN-self');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect((result.detail as { runId: string }).runId).toBe('RUN-other');
  });
});

// ---------------------------------------------------------------------------
// controllerWasSpawned — the post-spawn/pre-spawn launch-failure marker
// ---------------------------------------------------------------------------

describe('controllerWasSpawned', () => {
  it('is false for an ok result', () => {
    expect(controllerWasSpawned(ok({}))).toBe(false);
  });

  it('is false for a failure with no controllerSpawned marker in detail (a pre-spawn refusal)', () => {
    expect(controllerWasSpawned(fail('MODEL_NOT_FOUND', 'no such model'))).toBe(false);
  });

  it('is false for a failure whose detail is not an object', () => {
    expect(controllerWasSpawned(fail('MODEL_NOT_FOUND', 'no such model', 'just a string'))).toBe(false);
  });

  it('is true for a failure whose detail carries controllerSpawned: true', () => {
    expect(controllerWasSpawned(fail('BACKGROUND_LAUNCH_FAILED', 'timed out', { runId: 'RUN-x', controllerSpawned: true }))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// dispatch() — a post-spawn launch failure keeps the handoff file; a
// pre-spawn one removes it, so the next dispatch of the same slice gets a
// fresh handoff id
// ---------------------------------------------------------------------------

describe('dispatch — kept vs removed handoff file on launch failure', () => {
  let repo: string;

  async function bootstrapRepo(dir: string): Promise<void> {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
  }

  async function commitAll(dir: string): Promise<void> {
    git(dir, 'init');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 'T');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'init');
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-run-key-kept-file-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  /** A `launch` stub that fails every call, carrying `controllerSpawned` as given. */
  function failingLaunch(
    controllerSpawned: boolean,
  ): (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>> {
    return async () =>
      fail(
        'BACKGROUND_LAUNCH_FAILED',
        'Startup timeout expired before confirmed controller start.',
        controllerSpawned ? { runId: 'RUN-kept', controllerSpawned: true } : undefined,
      );
  }

  it('a post-spawn failure (controllerSpawned: true) keeps the handoff file and names the run in the refusal', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK, { title: 'Kept-file fixture' });
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK, launch: failingLaunch(true) });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
    expect(result.message).toContain('HO-0001');
    expect(result.message).toContain('RUN-kept');
    expect(result.message).toMatch(/may still be live/);
    expect(await listHandoffFiles(repo)).toEqual(['HO-0001.md']);
  });

  it('a pre-spawn failure (no controllerSpawned marker) removes the handoff file, so the next dispatch of the same slice gets a fresh id', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK, { title: 'Removed-file fixture' });
    await commitAll(repo);

    const first = await dispatch({ dir: repo, work_item: WK, launch: failingLaunch(false) });
    expect(first.ok).toBe(false);
    expect(await listHandoffFiles(repo)).toEqual([]);

    const second = await dispatch({ dir: repo, work_item: WK, launch: failingLaunch(false) });
    expect(second.ok).toBe(false);
    // Both refused calls allocated (and removed) HO-0001: nothing claimed it, so it is handed out again.
    if (!first.ok) expect(first.error).toBe('BACKGROUND_LAUNCH_FAILED');
    if (!second.ok) expect(second.error).toBe('BACKGROUND_LAUNCH_FAILED');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('after a kept file (post-spawn failure), the next dispatch of the same slice writes a new handoff id', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK, { title: 'Next-id fixture' });
    await commitAll(repo);

    const first = await dispatch({ dir: repo, work_item: WK, launch: failingLaunch(true) });
    expect(first.ok).toBe(false);
    expect(await listHandoffFiles(repo)).toEqual(['HO-0001.md']);

    const second = await dispatch({ dir: repo, work_item: WK, launch: failingLaunch(true) });
    expect(second.ok).toBe(false);
    // HO-0001.md stayed claimed by the first (kept) run, so the second call allocates HO-0002.
    expect(await listHandoffFiles(repo)).toEqual(['HO-0001.md', 'HO-0002.md']);
  });
});
