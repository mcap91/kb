/**
 * `cleanup()`'s shared remover (`removeTree`) makes read-only folders
 * writable and retries instead of letting one EACCES abort the whole
 * pass. Permission tests are skipped under root (mode bits are ignored
 * for uid 0), matching this repo's `process.getuid?.() === 0` convention.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { cleanup } from '../packages/dispatch-core/src/cleanup.js';

const ROOT = resolve(process.cwd());
const TSX = resolve(ROOT, 'node_modules/.bin/tsx');
const CLI = resolve(ROOT, 'packages/dispatch-cli/src/index.ts');

const isRoot = process.getuid?.() === 0;

const cleanupDirs: string[] = [];

async function makeTempDir(prefix = 'kb-dispatch-cleanup-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    // Permission tests may leave read-only directories behind on failure;
    // restore owner write+exec recursively before removing, best effort.
    await restoreWritable(dir).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function restoreWritable(path: string): Promise<void> {
  let entries: string[];
  try {
    const st = await stat(path);
    if (!st.isDirectory()) return;
    await chmod(path, st.mode | 0o700);
    entries = await readdir(path);
  } catch {
    return;
  }
  for (const entry of entries) {
    await restoreWritable(join(path, entry)).catch(() => {});
  }
}

describe('cleanup — read-only entry removal', () => {
  it.skipIf(isRoot)('Test A: removes an expired run dir containing a 0555 folder', async () => {
    const repoRoot = await makeTempDir();
    const runId = `RUN-${randomUUID()}`;
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-T', runId);
    const lockedDir = join(runDir, 'locked');
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, 'file.txt'), 'content');
    await chmod(lockedDir, 0o555);

    try {
      const result = await cleanup({ dir: repoRoot, maxAgeDays: 0 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.orphanRuns).toContain(`HO-T/${runId}`);
      expect(result.data.skipped).toEqual([]);
      expect(await pathExists(runDir)).toBe(false);
    } finally {
      await chmod(lockedDir, 0o755).catch(() => {});
    }
  });

  it.skipIf(isRoot)('Test B: removes an orphan review dir containing a 0555 folder', async () => {
    const repoRoot = await makeTempDir();
    const reviewId = `RV-${randomUUID()}`;
    const reviewDir = join(repoRoot, '.agent-runs', 'reviews', reviewId);
    const lockedDir = join(reviewDir, 'locked');
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, 'file.txt'), 'content');
    await chmod(lockedDir, 0o555);

    try {
      const result = await cleanup({ dir: repoRoot, maxAgeDays: 0 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.orphanReviews).toContain(reviewId);
      expect(await pathExists(reviewDir)).toBe(false);
    } finally {
      await chmod(lockedDir, 0o755).catch(() => {});
    }
  });

  it.skipIf(isRoot)(
    'Test C: a read-only handoff dir blocks one run dir; the other is removed and skipped carries the blocked one',
    async () => {
      const repoRoot = await makeTempDir();
      const handoffDirA = join(repoRoot, '.agent-runs', 'runs', 'HO-A');
      const handoffDirB = join(repoRoot, '.agent-runs', 'runs', 'HO-B');
      const runIdA = `RUN-${randomUUID()}`;
      const runIdB = `RUN-${randomUUID()}`;
      const runDirA = join(handoffDirA, runIdA);
      const runDirB = join(handoffDirB, runIdB);
      await mkdir(runDirA, { recursive: true });
      await mkdir(runDirB, { recursive: true });

      await chmod(handoffDirA, 0o555);

      try {
        const result = await cleanup({ dir: repoRoot, maxAgeDays: 0 });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.skipped).toHaveLength(1);
        expect(result.data.skipped[0]?.path).toBe(resolve(runDirA));
        expect(result.data.skipped[0]?.error).toMatch(/^EACCES/);
        expect(result.data.orphanRuns).toContain(`HO-B/${runIdB}`);
        expect(await pathExists(runDirB)).toBe(false);

        const handoffAStat = await stat(handoffDirA);
        expect(handoffAStat.mode & 0o777).toBe(0o555);
      } finally {
        await chmod(handoffDirA, 0o755).catch(() => {});
      }
    },
  );

  it.skipIf(isRoot)(
    'Test D: a symlink to a 0555 folder outside the repo is never followed',
    async () => {
      const repoRoot = await makeTempDir();
      const outsideRoot = await makeTempDir('kb-dispatch-cleanup-outside-');
      const outsideDir = join(outsideRoot, 'outside');
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, 'file.txt'), 'content');
      await chmod(outsideDir, 0o555);

      const runId = `RUN-${randomUUID()}`;
      const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-D', runId);
      const lockedDir = join(runDir, 'locked');
      await mkdir(lockedDir, { recursive: true });
      await writeFile(join(lockedDir, 'file.txt'), 'content');
      await chmod(lockedDir, 0o555);
      await symlink(outsideDir, join(runDir, 'link-to-outside'), 'dir');

      try {
        const result = await cleanup({ dir: repoRoot, maxAgeDays: 0 });

        expect(result.ok).toBe(true);
        expect(await pathExists(runDir)).toBe(false);

        const outsideStat = await stat(outsideDir);
        expect(outsideStat.mode & 0o777).toBe(0o555);
        expect(await pathExists(join(outsideDir, 'file.txt'))).toBe(true);
      } finally {
        await chmod(outsideDir, 0o755).catch(() => {});
        await chmod(lockedDir, 0o755).catch(() => {});
      }
    },
  );

  it.skipIf(isRoot)(
    'Test D2: the run entry itself is a symlink to a 0555 outside folder, behind a read-only HO dir',
    async () => {
      const repoRoot = await makeTempDir();
      const outsideRoot = await makeTempDir('kb-dispatch-cleanup-outside-');
      const outsideDir = join(outsideRoot, 'outside');
      await mkdir(outsideDir, { recursive: true });
      await chmod(outsideDir, 0o555);

      const runId = `RUN-${randomUUID()}`;
      const handoffDir = join(repoRoot, '.agent-runs', 'runs', 'HO-S');
      await mkdir(handoffDir, { recursive: true });
      const runEntry = join(handoffDir, runId);
      await symlink(outsideDir, runEntry, 'dir');
      await chmod(handoffDir, 0o555);

      try {
        const result = await cleanup({ dir: repoRoot, maxAgeDays: 0 });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.skipped.some((entry) => entry.path === resolve(runEntry))).toBe(true);

        const outsideStat = await stat(outsideDir);
        expect(outsideStat.mode & 0o777).toBe(0o555);
      } finally {
        await chmod(handoffDir, 0o755).catch(() => {});
        await chmod(outsideDir, 0o755).catch(() => {});
      }
    },
  );

  it.skipIf(isRoot)(
    'Test E: the CLI reports a skipped count and the skipped path, exiting 0',
    async () => {
      const repoRoot = await makeTempDir();
      const handoffDirA = join(repoRoot, '.agent-runs', 'runs', 'HO-A');
      const handoffDirB = join(repoRoot, '.agent-runs', 'runs', 'HO-B');
      const runIdA = `RUN-${randomUUID()}`;
      const runIdB = `RUN-${randomUUID()}`;
      const runDirA = join(handoffDirA, runIdA);
      const runDirB = join(handoffDirB, runIdB);
      await mkdir(runDirA, { recursive: true });
      await mkdir(runDirB, { recursive: true });

      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await utimes(runDirA, eightDaysAgo, eightDaysAgo);
      await utimes(runDirB, eightDaysAgo, eightDaysAgo);
      await utimes(handoffDirA, eightDaysAgo, eightDaysAgo);
      await utimes(handoffDirB, eightDaysAgo, eightDaysAgo);

      await chmod(handoffDirA, 0o555);

      try {
        const output = execFileSync(
          TSX,
          [CLI, 'cleanup', '--dir', repoRoot],
          { cwd: ROOT, stdio: 'pipe' },
        ).toString();

        expect(output).toContain('Skipped (could not remove): 1');
        expect(output).toContain(resolve(runDirA));
      } finally {
        await chmod(handoffDirA, 0o755).catch(() => {});
      }
    },
  );
});

describe('cleanup — cancelled and superseded run dirs', () => {
  const liveChildren: ChildProcess[] = [];

  afterEach(() => {
    for (const child of liveChildren.splice(0)) {
      try {
        if (child.pid) process.kill(child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });

  function hoursAgo(hours: number): string {
    return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  }

  function daysAgo(days: number): string {
    return hoursAgo(days * 24);
  }

  async function writeV2State(runDir: string, overrides: Record<string, unknown>): Promise<void> {
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, 'state.json'),
      `${JSON.stringify(
        {
          schema_version: 2,
          run_id: 'RUN-placeholder',
          handoff_id: 'HO-placeholder',
          model: 'deepseek',
          status: 'running',
          pid: 0,
          pgid: 0,
          started_at: hoursAgo(1),
          heartbeat_at: new Date().toISOString(),
          completed_at: null,
          outcome: null,
          delivery_status: null,
          branch: null,
          error: null,
          ...overrides,
        },
        null,
        2,
      )}\n`,
      'utf-8',
    );
  }

  /** A trivial process, spawned and reaped so its pid is confirmed dead — a real ESRCH fixture. */
  async function spawnDeadPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const pid = child.pid;
    if (!pid) throw new Error('failed to spawn fixture process');
    await new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error('process did not exit within timeout')), 5000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
    return pid;
  }

  /** A live process that stays up until killed — its own process group leader (detached). */
  function spawnLongRunning(): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
    liveChildren.push(child);
    return child;
  }

  it('Test F: an eligible cancelled run is removed; one inside the grace period is kept', async () => {
    const repoRoot = await makeTempDir();
    const deadPid = await spawnDeadPid();

    const oldRunId = `RUN-${randomUUID()}`;
    const oldRunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-F-old', oldRunId);
    await writeV2State(oldRunDir, {
      run_id: oldRunId,
      handoff_id: 'HO-F-old',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(26),
      completed_at: hoursAgo(25),
    });

    const youngRunId = `RUN-${randomUUID()}`;
    const youngRunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-F-young', youngRunId);
    await writeV2State(youngRunDir, {
      run_id: youngRunId,
      handoff_id: 'HO-F-young',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(2),
      completed_at: hoursAgo(1),
    });

    const result = await cleanup({ dir: repoRoot });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.cancelledRuns).toEqual([`HO-F-old/${oldRunId}`]);
    expect(await pathExists(oldRunDir)).toBe(false);
    expect(await pathExists(youngRunDir)).toBe(true);
  });

  it('Test G: an eligible failed run with a newer real rerun is removed as superseded; the newer run is kept', async () => {
    const repoRoot = await makeTempDir();
    const deadPid = await spawnDeadPid();

    const olderRunId1 = `RUN-${randomUUID()}`;
    const olderRunDir1 = join(repoRoot, '.agent-runs', 'runs', 'HO-G1', olderRunId1);
    await writeV2State(olderRunDir1, {
      run_id: olderRunId1,
      handoff_id: 'HO-G1',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });

    const newerRunId1 = `RUN-${randomUUID()}`;
    const newerRunDir1 = join(repoRoot, '.agent-runs', 'runs', 'HO-G1', newerRunId1);
    await writeV2State(newerRunDir1, {
      run_id: newerRunId1,
      handoff_id: 'HO-G1',
      status: 'delivered',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: hoursAgo(1),
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-G1',
    });

    const olderRunId2 = `RUN-${randomUUID()}`;
    const olderRunDir2 = join(repoRoot, '.agent-runs', 'runs', 'HO-G2', olderRunId2);
    await writeV2State(olderRunDir2, {
      run_id: olderRunId2,
      handoff_id: 'HO-G2',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });

    const newerRunId2 = `RUN-${randomUUID()}`;
    const newerRunDir2 = join(repoRoot, '.agent-runs', 'runs', 'HO-G2', newerRunId2);
    await writeV2State(newerRunDir2, {
      run_id: newerRunId2,
      handoff_id: 'HO-G2',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: daysAgo(1),
      error: 'Worker exited 1',
    });

    const result = await cleanup({ dir: repoRoot });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.supersededRuns.sort()).toEqual([`HO-G1/${olderRunId1}`, `HO-G2/${olderRunId2}`].sort());
    expect(await pathExists(olderRunDir1)).toBe(false);
    expect(await pathExists(newerRunDir1)).toBe(true);
    expect(await pathExists(olderRunDir2)).toBe(false);
    expect(await pathExists(newerRunDir2)).toBe(true);
  });

  it('Test H: every keep guard survives a cleanup({ dir }) call', async () => {
    const repoRoot = await makeTempDir();
    const deadPid = await spawnDeadPid();
    const liveChild = spawnLongRunning();
    const livePid = liveChild.pid;
    if (!livePid) throw new Error('failed to spawn live fixture process');

    // 1. running, completed_at null.
    const runningId = `RUN-${randomUUID()}`;
    const runningDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H1', runningId);
    await writeV2State(runningDir, {
      run_id: runningId,
      handoff_id: 'HO-H1',
      status: 'running',
      pid: livePid,
      pgid: livePid,
      started_at: hoursAgo(1),
      completed_at: null,
    });

    // 2. delivered completed 30 days ago, with an older sibling.
    const h2OlderId = `RUN-${randomUUID()}`;
    const h2OlderDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H2', h2OlderId);
    await writeV2State(h2OlderDir, {
      run_id: h2OlderId,
      handoff_id: 'HO-H2',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(31),
      completed_at: daysAgo(31),
      error: 'Worker exited 1',
    });
    const h2DeliveredId = `RUN-${randomUUID()}`;
    const h2DeliveredDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H2', h2DeliveredId);
    await writeV2State(h2DeliveredDir, {
      run_id: h2DeliveredId,
      handoff_id: 'HO-H2',
      status: 'delivered',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(30),
      completed_at: daysAgo(30),
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-H2',
    });

    // 3. refused, with a newer sibling, completed 2 days ago.
    const h3RefusedId = `RUN-${randomUUID()}`;
    const h3RefusedDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H3', h3RefusedId);
    await writeV2State(h3RefusedDir, {
      run_id: h3RefusedId,
      handoff_id: 'HO-H3',
      status: 'refused',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      outcome: 'refused',
      delivery_status: 'refused_out_of_scope',
    });
    const h3NewerId = `RUN-${randomUUID()}`;
    const h3NewerDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H3', h3NewerId);
    await writeV2State(h3NewerDir, {
      run_id: h3NewerId,
      handoff_id: 'HO-H3',
      status: 'delivered',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: hoursAgo(1),
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-H3',
    });

    // 4. failed, the only run of its HO, completed 2 days ago.
    const h4Id = `RUN-${randomUUID()}`;
    const h4Dir = join(repoRoot, '.agent-runs', 'runs', 'HO-H4', h4Id);
    await writeV2State(h4Dir, {
      run_id: h4Id,
      handoff_id: 'HO-H4',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(2),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });

    // 5. failed, completed 2 days ago, whose only newer run is refused.
    const h5OlderId = `RUN-${randomUUID()}`;
    const h5OlderDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H5', h5OlderId);
    await writeV2State(h5OlderDir, {
      run_id: h5OlderId,
      handoff_id: 'HO-H5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });
    const h5NewerId = `RUN-${randomUUID()}`;
    const h5NewerDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H5', h5NewerId);
    await writeV2State(h5NewerDir, {
      run_id: h5NewerId,
      handoff_id: 'HO-H5',
      status: 'refused',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: hoursAgo(1),
      outcome: 'refused',
      delivery_status: 'refused_out_of_scope',
    });

    // 6. failed, completed 2 days ago, whose only newer run is cancelled (that cancelled run,
    //    completed 25h ago, is removed by the cancelled rule, and the failed run stays).
    const h6OlderId = `RUN-${randomUUID()}`;
    const h6OlderDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H6', h6OlderId);
    await writeV2State(h6OlderDir, {
      run_id: h6OlderId,
      handoff_id: 'HO-H6',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });
    const h6NewerId = `RUN-${randomUUID()}`;
    const h6NewerDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H6', h6NewerId);
    await writeV2State(h6NewerDir, {
      run_id: h6NewerId,
      handoff_id: 'HO-H6',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: hoursAgo(25),
    });

    // 7. failed, completed 2 days ago, whose only newer run is failed with a refusal-coded error.
    const h7OlderId = `RUN-${randomUUID()}`;
    const h7OlderDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H7', h7OlderId);
    await writeV2State(h7OlderDir, {
      run_id: h7OlderId,
      handoff_id: 'HO-H7',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
      error: 'Worker exited 1',
    });
    const h7NewerId = `RUN-${randomUUID()}`;
    const h7NewerDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H7', h7NewerId);
    await writeV2State(h7NewerDir, {
      run_id: h7NewerId,
      handoff_id: 'HO-H7',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: daysAgo(1),
      completed_at: hoursAgo(1),
      error: 'DIRTY_REPO: repo has uncommitted changes',
    });

    // 8. failed with a newer real rerun, but completed 1h ago (inside the grace period).
    const h8OlderId = `RUN-${randomUUID()}`;
    const h8OlderDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H8', h8OlderId);
    await writeV2State(h8OlderDir, {
      run_id: h8OlderId,
      handoff_id: 'HO-H8',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(2),
      completed_at: hoursAgo(1),
      error: 'Worker exited 1',
    });
    const h8NewerId = `RUN-${randomUUID()}`;
    const h8NewerDir = join(repoRoot, '.agent-runs', 'runs', 'HO-H8', h8NewerId);
    await writeV2State(h8NewerDir, {
      run_id: h8NewerId,
      handoff_id: 'HO-H8',
      status: 'delivered',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(0.5),
      completed_at: new Date().toISOString(),
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-H8',
    });

    // 9. cancelled, completed 2 days ago, recorded pid/pgid belong to a live child.
    const h9Id = `RUN-${randomUUID()}`;
    const h9Dir = join(repoRoot, '.agent-runs', 'runs', 'HO-H9', h9Id);
    await writeV2State(h9Dir, {
      run_id: h9Id,
      handoff_id: 'HO-H9',
      status: 'cancelled',
      pid: livePid,
      pgid: livePid,
      started_at: daysAgo(3),
      completed_at: daysAgo(2),
    });

    const result = await cleanup({ dir: repoRoot });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Case 6's cancelled sibling is removed by the cancelled rule; case 2's
    // older failed sibling is a legitimate superseded removal (its newer
    // sibling is a real, delivered rerun) — the delivered run itself is the
    // keep guard under test, not its older sibling's fate.
    expect(result.data.cancelledRuns).toEqual([`HO-H6/${h6NewerId}`]);
    expect(result.data.supersededRuns).toEqual([`HO-H2/${h2OlderId}`]);

    expect(await pathExists(runningDir)).toBe(true);
    expect(await pathExists(h2OlderDir)).toBe(false);
    expect(await pathExists(h2DeliveredDir)).toBe(true);
    expect(await pathExists(h3RefusedDir)).toBe(true);
    expect(await pathExists(h3NewerDir)).toBe(true);
    expect(await pathExists(h4Dir)).toBe(true);
    expect(await pathExists(h5OlderDir)).toBe(true);
    expect(await pathExists(h5NewerDir)).toBe(true);
    expect(await pathExists(h6OlderDir)).toBe(true);
    expect(await pathExists(h6NewerDir)).toBe(false);
    expect(await pathExists(h7OlderDir)).toBe(true);
    expect(await pathExists(h7NewerDir)).toBe(true);
    expect(await pathExists(h8OlderDir)).toBe(true);
    expect(await pathExists(h8NewerDir)).toBe(true);
    expect(await pathExists(h9Dir)).toBe(true);
  });

  it('Test I: the CLI on the Test F layout prints the cancelled-runs count', async () => {
    const repoRoot = await makeTempDir();
    const deadPid = await spawnDeadPid();

    const oldRunId = `RUN-${randomUUID()}`;
    const oldRunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-I-old', oldRunId);
    await writeV2State(oldRunDir, {
      run_id: oldRunId,
      handoff_id: 'HO-I-old',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(26),
      completed_at: hoursAgo(25),
    });

    const youngRunId = `RUN-${randomUUID()}`;
    const youngRunDir = join(repoRoot, '.agent-runs', 'runs', 'HO-I-young', youngRunId);
    await writeV2State(youngRunDir, {
      run_id: youngRunId,
      handoff_id: 'HO-I-young',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: hoursAgo(2),
      completed_at: hoursAgo(1),
    });

    const output = execFileSync(TSX, [CLI, 'cleanup', '--dir', repoRoot], { cwd: ROOT, stdio: 'pipe' }).toString();

    expect(output).toContain('Cancelled runs removed:   1');
  });
});
