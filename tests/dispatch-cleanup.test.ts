/**
 * WK-0372 s1 — `cleanup()`'s shared remover (`removeTree`) makes read-only
 * folders writable and retries instead of letting one EACCES abort the
 * whole pass. Permission tests are skipped under root (mode bits are
 * ignored for uid 0), matching this repo's `process.getuid?.() === 0`
 * convention.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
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

describe('cleanup — read-only entry removal (WK-0372 s1)', () => {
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
