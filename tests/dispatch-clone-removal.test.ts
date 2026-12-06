/**
 * `removeClone` and `sweepOrphanClones` share the remove-tree.ts shared
 * remover (`removeTree`): a read-only folder inside a clone no longer fails the
 * removal, and the sweep keeps going past an entry it cannot remove instead
 * of aborting the whole pass (the old bash scripts' failure modes). Skip the
 * permission tests when running as root (mode bits are ignored for uid 0),
 * matching this repo's `process.getuid?.() === 0` convention.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, accessSync, realpathSync, constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { CANONICAL_CLONE_ROOT, removeClone, sweepOrphanClones } from '../packages/dispatch-core/src/clone.js';

const isRoot = process.getuid?.() === 0;

function canUseCanonicalRoot(): boolean {
  try {
    mkdirSync(CANONICAL_CLONE_ROOT, { recursive: true });
    accessSync(CANONICAL_CLONE_ROOT, fsConstants.W_OK);
    return realpathSync(CANONICAL_CLONE_ROOT) === CANONICAL_CLONE_ROOT;
  } catch {
    return false;
  }
}
const canonicalRootUsable = canUseCanonicalRoot();

const cleanupDirs: string[] = [];

async function makeTempDir(prefix = 'kb-dispatch-clone-removal-'): Promise<string> {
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

async function isSymlink(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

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

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await restoreWritable(dir).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('removeClone -- read-only entry removal', () => {
  it.skipIf(isRoot || !canonicalRootUsable)(
    'Test J: removeClone succeeds on a clone holding a 0555 folder',
    async () => {
      const clonePath = join(CANONICAL_CLONE_ROOT, `RUN-${randomUUID()}`);
      const lockedDir = join(clonePath, 'locked');
      await mkdir(lockedDir, { recursive: true });
      await writeFile(join(lockedDir, 'file.txt'), 'content');
      await chmod(lockedDir, 0o555);

      try {
        const result = await removeClone(clonePath);

        expect(result.ok).toBe(true);
        expect(await pathExists(clonePath)).toBe(false);
      } finally {
        await chmod(lockedDir, 0o755).catch(() => {});
        if (await pathExists(clonePath)) {
          await rm(clonePath, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  );
});

describe('sweepOrphanClones -- read-only entries and the orphan selection guard', () => {
  it.skipIf(isRoot)(
    'Test K: sweep removes both expired entries when the read-only one sorts first',
    async () => {
      const root = await makeTempDir();
      const runA = join(root, 'RUN-aaaa');
      const lockedDir = join(runA, 'locked');
      await mkdir(lockedDir, { recursive: true });
      await writeFile(join(lockedDir, 'file.txt'), 'content');
      await chmod(lockedDir, 0o555);

      const runB = join(root, 'RUN-bbbb');
      await mkdir(runB, { recursive: true });

      const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(runA, twentyFiveHoursAgo, twentyFiveHoursAgo);
      await utimes(runB, twentyFiveHoursAgo, twentyFiveHoursAgo);

      try {
        const result = await sweepOrphanClones(root);

        expect(result.ok).toBe(true);
        expect(await pathExists(runA)).toBe(false);
        expect(await pathExists(runB)).toBe(false);
      } finally {
        await chmod(lockedDir, 0o755).catch(() => {});
      }
    },
  );

  it.skipIf(isRoot)(
    'Test L: sweep continues past a failure and reports every skipped entry',
    async () => {
      const root = await makeTempDir();
      const runA = join(root, 'RUN-aaaa');
      const runB = join(root, 'RUN-bbbb');
      await mkdir(runA, { recursive: true });
      await mkdir(runB, { recursive: true });

      const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(runA, twentyFiveHoursAgo, twentyFiveHoursAgo);
      await utimes(runB, twentyFiveHoursAgo, twentyFiveHoursAgo);

      await chmod(root, 0o555);

      try {
        const result = await sweepOrphanClones(root);

        expect(result.ok).toBe(false);
        if (result.ok) return;
        const detail = result.detail as { removed: string[]; skipped: { path: string; error: string }[] };
        expect(detail.skipped.map((s) => s.path).sort()).toEqual([runA, runB].sort());
      } finally {
        await chmod(root, 0o755).catch(() => {});
      }
    },
  );

  it('Test M: a fresh entry and a dot-named expired entry both survive a sweep', async () => {
    const root = await makeTempDir();

    const freshDir = join(root, 'RUN-fresh');
    await mkdir(freshDir, { recursive: true });
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(freshDir, oneHourAgo, oneHourAgo);

    const dotDir = join(root, '.RUN-hidden');
    await mkdir(dotDir, { recursive: true });
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(dotDir, twentyFiveHoursAgo, twentyFiveHoursAgo);

    const result = await sweepOrphanClones(root);

    expect(result.ok).toBe(true);
    expect(await pathExists(freshDir)).toBe(true);
    expect(await pathExists(dotDir)).toBe(true);
  });

  it('Test N: an expired symlink directly under the root is not swept', async () => {
    const root = await makeTempDir();
    const outsideRoot = await makeTempDir('kb-dispatch-clone-removal-outside-');
    const outsideDir = join(outsideRoot, 'outside');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, 'file.txt'), 'content');

    const linkPath = join(root, 'RUN-link');
    await symlink(outsideDir, linkPath, 'dir');
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await lutimes(linkPath, twentyFiveHoursAgo, twentyFiveHoursAgo);

    const result = await sweepOrphanClones(root);

    expect(result.ok).toBe(true);
    expect(await isSymlink(linkPath)).toBe(true);
    expect(await pathExists(outsideDir)).toBe(true);
    expect(await pathExists(join(outsideDir, 'file.txt'))).toBe(true);
  });
});
