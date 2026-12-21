/**
 * A cross-process exclusive file lock: exclusive-create (`wx`), a pid+random
 * token so a holder can prove ownership on release, and a stale-takeover
 * path for a holder whose process is dead. Moved out of `login-keeper.ts`
 * which was its one caller; `login-keeper.ts` now imports
 * these and re-exports `takeOverStaleLock` under its own name, since
 * `tests/dispatch-login-keeper.test.ts` still imports it from there.
 */
import { randomBytes } from 'node:crypto';
import { link, open, readFile, rename, rm, stat } from 'node:fs/promises';

/** The error's `code` (e.g. `ENOENT`) when it has one, else its `name`, else a fixed fallback — never its `message` (which can quote file content). */
function errorTag(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  if (err instanceof Error) return err.name;
  return 'UnknownError';
}

/** `process.kill(pid, 0)` -- alive unless it throws `ESRCH`. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

/** `pid hex iso`, or `pid hex iso label` when `label` is given — appended after the date so `parseLockToken`'s pattern still holds. */
function makeLockToken(label?: string): string {
  const base = `${process.pid} ${randomBytes(8).toString('hex')} ${new Date().toISOString()}`;
  return label ? `${base} ${label}` : base;
}

function parseLockToken(content: string): { pid: number; label: string | null } | null {
  const match = /^(\d+) [0-9a-f]{16} \S+(?: (.+))?$/.exec(content);
  if (!match) return null;
  const pid = Number(match[1]);
  if (!Number.isFinite(pid)) return null;
  return { pid, label: match[2] ?? null };
}

/** A lock is stale when its mtime is more than `staleMs` away from now (past or future) AND its token's pid is not alive or its content is not a token. Never throws (a read/stat failure is "not stale" -- the caller's own rename/create errors are what surface). */
export async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
  let mtimeMs: number;
  let content: string;
  try {
    const st = await stat(lockPath);
    mtimeMs = st.mtimeMs;
    content = await readFile(lockPath, 'utf8');
  } catch {
    return false;
  }
  if (Math.abs(Date.now() - mtimeMs) <= staleMs) return false;
  const token = parseLockToken(content);
  return token === null || !isPidAlive(token.pid);
}

/**
 * Take over a lock already judged stale by the caller. Renames `lockPath` to
 * a name only this taker uses, judges IT stale again by the same rule (a
 * race may mean what is now at that name is a fresh lock another holder just
 * made), and either removes it (`taken: true`) or puts it back with `link`
 * and reports `taken: false`. Never rejects. Residuals: three takers meeting
 * one stale lock within the same few milliseconds can still leave two
 * holders (needs a holder killed mid-lock-hold and three attempts on one
 * lock); a dead holder's pid reused by a live process keeps the lock held
 * until that process ends (the caller's own log line names the pid).
 */
export async function takeOverStaleLock(lockPath: string, staleMs: number): Promise<{ taken: boolean; errorCode: string | null }> {
  const takenPath = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await rename(lockPath, takenPath);
  } catch (err) {
    return { taken: false, errorCode: errorTag(err) };
  }
  let stale: boolean;
  try {
    stale = await isLockStale(takenPath, staleMs);
  } catch (err) {
    return { taken: false, errorCode: errorTag(err) };
  }
  if (stale) {
    try {
      await rm(takenPath, { force: true });
    } catch (err) {
      return { taken: false, errorCode: errorTag(err) };
    }
    return { taken: true, errorCode: null };
  }
  // Not stale: another taker already took the original over and made a
  // fresh one between this taker's first look and this rename. Put it back.
  try {
    await link(takenPath, lockPath);
  } catch (err) {
    // link refuses to replace a lock made in between -- the taken copy is
    // removed anyway; the fresh lock already at lockPath is left alone.
    await rm(takenPath, { force: true }).catch(() => undefined);
    return { taken: false, errorCode: errorTag(err) };
  }
  try {
    await rm(takenPath, { force: true });
  } catch (err) {
    return { taken: false, errorCode: errorTag(err) };
  }
  return { taken: false, errorCode: null };
}

async function readLockHolder(lockPath: string): Promise<{ heldByPid: string; heldByLabel: string | null }> {
  try {
    const content = await readFile(lockPath, 'utf8');
    const token = parseLockToken(content);
    return token ? { heldByPid: String(token.pid), heldByLabel: token.label } : { heldByPid: 'unknown', heldByLabel: null };
  } catch {
    return { heldByPid: 'unknown', heldByLabel: null };
  }
}

export type LockAcquireResult =
  | { acquired: true; token: string }
  | { acquired: false; heldByPid: string; heldByLabel: string | null };

/**
 * Exclusive create (`open` with `wx`); on `EEXIST`, take over a stale lock
 * once (judged by `staleMs`) and retry. `label`, when given, is appended to
 * the token after the date (`makeLockToken`) and returned to a caller that
 * cannot acquire, alongside the holder's pid.
 */
export async function acquireLock(lockPath: string, staleMs: number, label?: string): Promise<LockAcquireResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = makeLockToken(label);
    let handle;
    try {
      handle = await open(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return { acquired: false, heldByPid: 'unknown', heldByLabel: null };
      }
      const stale = await isLockStale(lockPath, staleMs);
      if (!stale) {
        return { acquired: false, ...(await readLockHolder(lockPath)) };
      }
      const takeover = await takeOverStaleLock(lockPath, staleMs);
      if (!takeover.taken) {
        return { acquired: false, ...(await readLockHolder(lockPath)) };
      }
      continue;
    }
    try {
      await handle.writeFile(token, 'utf8');
    } finally {
      await handle.close();
    }
    const readBack = await readFile(lockPath, 'utf8').catch(() => '');
    if (readBack === token) {
      return { acquired: true, token };
    }
    return { acquired: false, ...(await readLockHolder(lockPath)) };
  }
  return { acquired: false, ...(await readLockHolder(lockPath)) };
}

/** Release `lockPath` only when its content is still exactly `token` (this caller's own, never another holder's). */
export async function releaseLockIfOwned(lockPath: string, token: string): Promise<void> {
  try {
    const content = await readFile(lockPath, 'utf8');
    if (content === token) {
      await rm(lockPath, { force: true });
    }
  } catch {
    // Already gone, or unreadable -- nothing to release.
  }
}
