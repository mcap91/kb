/**
 * The login keeper — real temp folders, no mocks. Proves: a
 * host file replaced by a rename is copied within 500ms, with s2's copy
 * shape (`CLAUDE_LOGIN_RULE.jailCopy`, refreshToken stripped); a host file
 * rewritten in place (same inode, new size) is copied the same way; a
 * non-JSON write leaves the copy unchanged and logs one line, and the next
 * valid write is still copied; a new access-token value lands in
 * `secretValues` once the copy holds it, added once only; the log holds no
 * planted value; after `stop()` resolves, a further host change is never
 * copied; the copy's mode is 0600 and the folder's 0700; a host file left
 * not-JSON for 2s logs exactly one line, not one per tick.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startLoginKeeper, type LoginKeeperFile } from '../packages/dispatch-core/src/login-keeper.js';
import { CLAUDE_LOGIN_RULE } from '../packages/dispatch-core/src/adapters/claude.js';
import type { SecretValue } from '../packages/dispatch-core/src/secret-scrub.js';

const INTERVAL_MS = 20;
const LABEL = '.claude/.credentials.json';

function plantedJson(accessToken: string, refreshToken: string): string {
  return JSON.stringify({ claudeAiOauth: { accessToken, refreshToken, expiresAt: Date.now() + 3_600_000 } });
}

// Default timeout is generous (well past the 500ms the keeper itself must
// meet) to absorb this process's own cold-start cost (module transform/
// import) on whichever test vitest happens to run first; the two tests that
// assert the keeper's own 500ms latency requirement pass an explicit,
// tighter `timeoutMs` instead of relying on this default.
async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, stepMs));
  }
}

async function readCopyIfPresent(copyPath: string): Promise<string | null> {
  try {
    return await readFile(copyPath, 'utf8');
  } catch {
    return null;
  }
}

interface Fixture {
  dir: string;
  hostPath: string;
  copyPath: string;
  loginDir: string;
  secretValues: SecretValue[];
  logPath: string;
  file: LoginKeeperFile;
}

/**
 * Mirrors pipeline.ts step 3d-ii/12b-ii: the host file's `stat` is taken
 * right before its one host-side read (the keeper's `baseline`), and the
 * jail's initial copy (s2's shape) is written to `copyPath` BEFORE the
 * keeper ever starts -- so an unchanged host file never looks like a change
 * to the keeper's first tick, exactly as it would not in the real pipeline.
 */
async function setup(initialContent: string): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-login-keeper-'));
  const hostPath = join(dir, '.credentials.json');
  const loginDir = join(dir, 'login');
  await mkdir(loginDir, { recursive: true, mode: 0o700 });
  await writeFile(hostPath, initialContent, 'utf8');
  const copyPath = join(loginDir, '.credentials.json');
  const st = await stat(hostPath);
  await writeFile(copyPath, JSON.stringify(CLAUDE_LOGIN_RULE.jailCopy(JSON.parse(initialContent))), {
    encoding: 'utf8',
    mode: 0o600,
  });
  const secretValues: SecretValue[] = [];
  const logPath = join(dir, 'login-keeper.log');
  const file: LoginKeeperFile = {
    hostPath,
    copyPath,
    label: LABEL,
    rule: CLAUDE_LOGIN_RULE,
    baseline: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs },
  };
  return { dir, hostPath, copyPath, loginDir, secretValues, logPath, file };
}

describe('startLoginKeeper', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('copies a host file replaced by a rename within 500ms, with s2 copy shape (refreshToken stripped)', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      const newAccessToken = 'renewed-access-token-0123456789-abcdef';
      const newRefreshToken = 'renewed-refresh-token-0123456789-abcdef';
      const tempPath = `${fixture.hostPath}.new`;
      await writeFile(tempPath, plantedJson(newAccessToken, newRefreshToken), 'utf8');
      await rename(tempPath, fixture.hostPath);

      // The 500ms this handoff requires, measured from the actual host change.
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(newAccessToken);
      }, 500);
      const copied: unknown = JSON.parse((await readFile(fixture.copyPath, 'utf8')));
      expect(copied).toMatchObject({ claudeAiOauth: { accessToken: newAccessToken } });
      expect(JSON.stringify(copied)).not.toContain(newRefreshToken);
    } finally {
      await keeper.stop();
    }
  });

  it('copies a host file rewritten in place (same inode, new size)', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      const newAccessToken = 'inplace-access-token-0123456789-abcdef-longer';
      const newRefreshToken = 'inplace-refresh-token-0123456789-abcdef-longer';
      // Overwrite in place (no rename): same inode, different size/mtime.
      await writeFile(fixture.hostPath, plantedJson(newAccessToken, newRefreshToken), 'utf8');

      // The 500ms this handoff requires, measured from the actual host change.
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(newAccessToken);
      }, 500);
      const copied: unknown = JSON.parse((await readFile(fixture.copyPath, 'utf8')));
      expect(copied).toMatchObject({ claudeAiOauth: { accessToken: newAccessToken } });
    } finally {
      await keeper.stop();
    }
  });

  it('a non-JSON write leaves the copy unchanged and logs one line; the next valid write is copied', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      // Baseline tick: copy the initial content so there is a known-good copy to protect.
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(accessToken);
      });
      const copyBeforeBadWrite = await readFile(fixture.copyPath, 'utf8');

      await writeFile(fixture.hostPath, 'not json at all', 'utf8');
      // Give the keeper several ticks to observe and reject the bad write.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, INTERVAL_MS * 5));
      expect(await readFile(fixture.copyPath, 'utf8')).toBe(copyBeforeBadWrite);
      const logAfterBadWrite = await readFile(fixture.logPath, 'utf8');
      expect(logAfterBadWrite.trim().split('\n').filter((l) => l.includes('read failed'))).toHaveLength(1);

      const newAccessToken = 'recovered-access-token-0123456789-abcdef';
      const newRefreshToken = 'recovered-refresh-token-0123456789-abcdef';
      await writeFile(fixture.hostPath, plantedJson(newAccessToken, newRefreshToken), 'utf8');
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(newAccessToken);
      });
    } finally {
      await keeper.stop();
    }
  });

  it('a host file left not-JSON for 2s logs exactly one line, not one per tick', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(accessToken);
      });
      await writeFile(fixture.hostPath, 'still not json', 'utf8');
      // 2s at a 20ms interval is ~100 ticks; the bad stat never changes again
      // after this single write, so only one log line should ever appear.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
      const logText = await readFile(fixture.logPath, 'utf8');
      const badLines = logText.trim().split('\n').filter((l) => l.includes('read failed'));
      expect(badLines).toHaveLength(1);
    } finally {
      await keeper.stop();
    }
  }, 10_000);

  it('a new access-token value lands in secretValues once the copy holds it, added once only, and the log holds no planted value', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      // Deliberately a different length than the initial tokens (never the
      // same byte count): an in-place overwrite only changes `size`/`mtime`,
      // never `ino`, so a same-length replacement could coincide with an
      // unchanged size and -- on a coarse mtime clock -- an unchanged mtime
      // too, which would make this an unfair test of a case the keeper is
      // not required to handle (this is a length-must-differ test fixture
      // issue, not a keeper requirement -- the real token-rotation JSON
      // essentially never matches the old one byte-for-byte in this way).
      const newAccessToken = 'freshly-tracked-access-token-0123456789-abcdef';
      const newRefreshToken = 'freshly-tracked-refresh-token-0123456789-abcdef';
      await writeFile(fixture.hostPath, plantedJson(newAccessToken, newRefreshToken), 'utf8');

      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(newAccessToken);
      });
      // Give it a few more ticks: the value must be added exactly once even
      // though the copy (and thus the "changed" check) only fires once too.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, INTERVAL_MS * 5));

      const matchesAccess = fixture.secretValues.filter((v) => v.value === newAccessToken);
      expect(matchesAccess).toHaveLength(1);
      const matchesRefresh = fixture.secretValues.filter((v) => v.value === newRefreshToken);
      expect(matchesRefresh).toHaveLength(1);

      const logText = await readFile(fixture.logPath, 'utf8');
      expect(logText).not.toContain(newAccessToken);
      expect(logText).not.toContain(newRefreshToken);
      expect(logText).not.toContain(accessToken);
      expect(logText).not.toContain(refreshToken);
    } finally {
      await keeper.stop();
    }
  });

  it('after stop() resolves, a further host change is never copied', async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    await waitFor(async () => {
      const copied = await readCopyIfPresent(fixture.copyPath);
      return copied !== null && copied.includes(accessToken);
    });
    await keeper.stop();
    const copyAfterStop = await readFile(fixture.copyPath, 'utf8');

    const neverSeenAccessToken = 'never-copied-access-token-0123456789';
    const neverSeenRefreshToken = 'never-copied-refresh-token-0123456789';
    await writeFile(fixture.hostPath, plantedJson(neverSeenAccessToken, neverSeenRefreshToken), 'utf8');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, INTERVAL_MS * 10));
    expect(await readFile(fixture.copyPath, 'utf8')).toBe(copyAfterStop);
  });

  it("the copy's mode is 0600 and the folder's 0700", async () => {
    const accessToken = 'initial-access-token-0123456789-abcdef';
    const refreshToken = 'initial-refresh-token-0123456789-abcdef';
    const fixture = await setup(plantedJson(accessToken, refreshToken));
    dir = fixture.dir;
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: INTERVAL_MS,
    });
    try {
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes(accessToken);
      });
      const copyStat = await stat(fixture.copyPath);
      const folderStat = await stat(fixture.loginDir);
      expect(copyStat.mode & 0o777).toBe(0o600);
      expect(folderStat.mode & 0o777).toBe(0o700);
    } finally {
      await keeper.stop();
    }
  });
});
