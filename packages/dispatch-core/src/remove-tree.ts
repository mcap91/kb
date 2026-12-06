import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toFailure(err: unknown): DispatchResult<void> {
  const code = errorCode(err);
  return fail('CLEANUP_ERROR', `${code}: ${errorMessage(err)}`, { code });
}

/**
 * Walks `path` top-down making real directories writable so a retried
 * removal can succeed. Never follows symlinks, never chmods a file, and
 * never descends outside `path`. Walk errors are ignored — the caller's
 * retried removal reports whatever is still wrong.
 */
async function makeWritable(path: string): Promise<void> {
  let entries: string[];
  try {
    const st = await lstat(path);
    if (!st.isDirectory()) return;
    await chmod(path, st.mode | 0o700);
    entries = await readdir(path);
  } catch {
    return;
  }

  for (const entry of entries) {
    const childPath = join(path, entry);
    try {
      const childStat = await lstat(childPath);
      if (childStat.isDirectory()) {
        await makeWritable(childPath);
      }
    } catch {
      // walk errors are ignored
    }
  }
}

/**
 * Removes `target` recursively. Never throws. On a permission error, makes
 * every real directory under `target` writable (never following symlinks,
 * never touching `target`'s parent) and retries exactly once.
 */
export async function removeTree(target: string): Promise<DispatchResult<void>> {
  try {
    await rm(target, { recursive: true, force: true });
    return ok(undefined);
  } catch (firstErr) {
    const code = errorCode(firstErr);
    if (code !== 'EACCES' && code !== 'EPERM') {
      return toFailure(firstErr);
    }

    let targetStat;
    try {
      targetStat = await lstat(target);
    } catch {
      return toFailure(firstErr);
    }

    if (!targetStat.isDirectory()) {
      return toFailure(firstErr);
    }

    await makeWritable(target);

    try {
      await rm(target, { recursive: true, force: true });
      return ok(undefined);
    } catch (retryErr) {
      return toFailure(retryErr);
    }
  }
}
