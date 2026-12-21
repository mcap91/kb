/**
 * `file-lock.ts` — the generic exclusive-create file lock,
 * moved out of `login-keeper.ts`. Real temp folders, no mocks; a "dead" pid
 * is a real short-lived child (`spawnSync('true', [])`) whose pid is
 * guaranteed to have exited by the time these tests read it back.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes as cryptoRandomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireLock,
  isLockStale,
  releaseLockIfOwned,
  takeOverStaleLock,
} from '../packages/dispatch-core/src/file-lock.js';

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

describe('acquireLock / releaseLockIfOwned', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('acquires a free lock: the file holds the returned token', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');

    const result = await acquireLock(lockPath, 10_000);
    expect(result.acquired).toBe(true);
    if (!result.acquired) return;
    expect(await readFile(lockPath, 'utf8')).toBe(result.token);
  });

  it('a label is appended to the token after the date, and returned to a refused caller', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');

    const first = await acquireLock(lockPath, 10_000, 'HO-0001');
    expect(first.acquired).toBe(true);

    const second = await acquireLock(lockPath, 10_000, 'HO-0002');
    expect(second).toMatchObject({ acquired: false, heldByPid: String(process.pid), heldByLabel: 'HO-0001' });
  });

  it('a refusal with no label on the holder side reports heldByLabel null', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');

    const first = await acquireLock(lockPath, 10_000);
    expect(first.acquired).toBe(true);

    const second = await acquireLock(lockPath, 10_000);
    expect(second).toMatchObject({ acquired: false, heldByLabel: null });
  });

  it('a live holder (fresh mtime) is not taken over: acquire refuses, the lock is unchanged', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    const first = await acquireLock(lockPath, 10_000, 'holder');
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    const second = await acquireLock(lockPath, 10_000, 'challenger');
    expect(second.acquired).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toBe(first.token);
  });

  it('a stale holder (dead pid, old mtime) is taken over: acquire succeeds with a fresh token', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    const dead = spawnSync('true', []);
    const deadPid = dead.pid ?? 999_999;
    await writeFile(lockPath, `${deadPid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()} holder`, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    const result = await acquireLock(lockPath, 10_000, 'challenger');
    expect(result.acquired).toBe(true);
    if (!result.acquired) return;
    expect(await readFile(lockPath, 'utf8')).toBe(result.token);
  });

  it('releaseLockIfOwned removes the lock only when its content is still this token', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    const acquired = await acquireLock(lockPath, 10_000);
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) return;

    await releaseLockIfOwned(lockPath, 'not-the-real-token');
    expect(await readIfPresent(lockPath)).toBe(acquired.token);

    await releaseLockIfOwned(lockPath, acquired.token);
    expect(await readIfPresent(lockPath)).toBeNull();
  });
});

describe('isLockStale', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('a fresh lock with a live pid is not stale', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    await writeFile(lockPath, `${process.pid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');

    expect(await isLockStale(lockPath, 10_000)).toBe(false);
  });

  it('an old lock with a live pid is not stale (the pid, not just the age, decides)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    await writeFile(lockPath, `${process.pid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    expect(await isLockStale(lockPath, 10_000)).toBe(false);
  });

  it('an old lock with a dead pid is stale', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'x.lock');
    const dead = spawnSync('true', []);
    const deadPid = dead.pid ?? 999_999;
    await writeFile(lockPath, `${deadPid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    expect(await isLockStale(lockPath, 10_000)).toBe(true);
  });

  it('a missing lock file is not stale (nothing to take over)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-'));
    const lockPath = join(dir, 'does-not-exist.lock');
    expect(await isLockStale(lockPath, 10_000)).toBe(false);
  });
});

describe('takeOverStaleLock', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('takes over a lock older than staleMs with a dead pid: taken true, the path is free', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-takeover-'));
    const lockPath = join(dir, 'x.lock');
    const dead = spawnSync('true', []);
    const deadPid = dead.pid ?? 999_999;
    await writeFile(lockPath, `${deadPid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    const result = await takeOverStaleLock(lockPath, 10_000);
    expect(result).toEqual({ taken: true, errorCode: null });
    expect(await readIfPresent(lockPath)).toBeNull();
  });

  it('puts a fresh lock back unchanged: taken false, content and lockDir unchanged', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-file-lock-takeover-'));
    const lockPath = join(dir, 'x.lock');
    const content = `${process.pid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`;
    await writeFile(lockPath, content, 'utf8');

    const result = await takeOverStaleLock(lockPath, 10_000);
    expect(result.taken).toBe(false);
    expect(await readFile(lockPath, 'utf8')).toBe(content);
    const entries = await readdir(dir);
    expect(entries).toEqual(['x.lock']);
  });
});
