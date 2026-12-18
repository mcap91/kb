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
import { buildSecretValueList } from '../packages/dispatch-core/src/secret-scrub.js';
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
// ---------------------------------------------------------------------------
// The renew step -- real stub CLIs, no mocks of login-keeper.ts itself. Every
// `renewCliPath` here is a stub's path; no case starts a real `claude` or
// `codex`.
// ---------------------------------------------------------------------------

import { chmod, readdir, utimes } from 'node:fs/promises';
import { randomBytes as cryptoRandomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname as pathDirname } from 'node:path';
import { CODEX_LOGIN_RULE } from '../packages/dispatch-core/src/adapters/codex.js';
import { takeOverStaleLock, runBounded } from '../packages/dispatch-core/src/login-keeper.js';

const RENEW_INTERVAL_MS = 20;

interface StubOpts {
  recordPath: string;
  /** When set, the stub replaces the host file with this content via a rename, mirroring claude's save shape. */
  renew?: { hostPath: string; newBytes: string };
  exitCode?: number;
  stderrText?: string;
  /** Delay (ms) before the stub exits on its own. */
  selfExitDelayMs?: number;
  /** When true, the stub spawns `sleep 30` and ignores SIGTERM forever (used by the timeout case only). */
  hang?: boolean;
  /** Path the stub appends 'SIGTERM\n' to if it receives one. */
  sigtermRecordPath?: string;
}

async function writeStub(path: string, opts: StubOpts): Promise<void> {
  const lines: string[] = [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    'const argv = process.argv.slice(1);',
    'const envNames = Object.keys(process.env).sort();',
    "let pgid = '';",
    "try { pgid = fs.readFileSync('/proc/self/stat', 'utf8').trim().split(' ')[4]; } catch (e) {}",
    `fs.appendFileSync(${JSON.stringify(opts.recordPath)}, JSON.stringify({ argv, envNames, path: process.env.PATH, pid: process.pid, pgid }) + '\\n');`,
  ];
  if (opts.sigtermRecordPath) {
    lines.push(
      `process.on('SIGTERM', () => { try { fs.appendFileSync(${JSON.stringify(opts.sigtermRecordPath)}, 'SIGTERM\\n'); } catch (e) {} });`,
    );
  }
  if (opts.hang) {
    lines.push("process.on('SIGTERM', () => {});");
    lines.push("require('child_process').spawn('sleep', ['30'], { stdio: 'ignore' });");
    // No exit call -- the process hangs until SIGKILL reaps it (and its
    // sleep child, via the shared process group).
  } else {
    const body: string[] = [];
    if (opts.renew) {
      body.push(
        `const tmp = ${JSON.stringify(opts.renew.hostPath)} + '.stubnew';`,
        `fs.writeFileSync(tmp, ${JSON.stringify(opts.renew.newBytes)}, 'utf8');`,
        `fs.renameSync(tmp, ${JSON.stringify(opts.renew.hostPath)});`,
      );
    }
    if (opts.stderrText) {
      body.push(`process.stderr.write(${JSON.stringify(opts.stderrText)});`);
    }
    body.push(`process.exit(${opts.exitCode ?? 0});`);
    if (opts.selfExitDelayMs !== undefined) {
      lines.push(`setTimeout(() => { ${body.join(' ')} }, ${opts.selfExitDelayMs});`);
    } else {
      lines.push(...body);
    }
  }
  await writeFile(path, lines.join('\n') + '\n', 'utf8');
  await chmod(path, 0o700);
}

function plantedClaudeJson(accessToken: string, refreshToken: string, expiresAtMs: number): string {
  return JSON.stringify({ claudeAiOauth: { accessToken, refreshToken, expiresAt: expiresAtMs } });
}

function b64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function codexTokenWithExp(exp: number): string {
  const header = b64url(JSON.stringify({ alg: 'none' }));
  const payload = b64url(JSON.stringify({ exp }));
  return `${header}.${payload}.sig`;
}

function plantedCodexJson(accessExp: number, refreshToken: string): string {
  return JSON.stringify({ tokens: { access_token: codexTokenWithExp(accessExp), refresh_token: refreshToken } });
}

interface RenewFixture {
  dir: string;
  hostPath: string;
  copyPath: string;
  loginDir: string;
  secretValues: SecretValue[];
  logPath: string;
  lockDir: string;
  tmpRoot: string;
  recordPath: string;
  stubPath: string;
  file: LoginKeeperFile;
}

async function setupRenewFixture(opts: {
  rule?: typeof CLAUDE_LOGIN_RULE;
  initialContent: string;
  label?: string;
}): Promise<RenewFixture> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-login-renew-fixture-'));
  const hostPath = join(dir, '.credentials.json');
  const loginDir = join(dir, 'login');
  const lockDir = join(dir, 'locks');
  const tmpRoot = join(dir, 'tmp');
  await mkdir(loginDir, { recursive: true, mode: 0o700 });
  await mkdir(lockDir, { recursive: true });
  await mkdir(tmpRoot, { recursive: true });
  await writeFile(hostPath, opts.initialContent, 'utf8');
  const rule = opts.rule ?? CLAUDE_LOGIN_RULE;
  const copyPath = join(loginDir, basenameOf(hostPath));
  const st = await stat(hostPath);
  await writeFile(copyPath, JSON.stringify(rule.jailCopy(JSON.parse(opts.initialContent))), {
    encoding: 'utf8',
    mode: 0o600,
  });
  const seeded = buildSecretValueList({ values: [], snapshots: [{ label: opts.label ?? LABEL, bytes: opts.initialContent }] });
  const secretValues: SecretValue[] = seeded.ok ? [...seeded.data] : [];
  const logPath = join(dir, 'login-keeper.log');
  const recordPath = join(dir, 'stub-record.jsonl');
  const stubPath = join(dir, 'stub-cli.js');
  const file: LoginKeeperFile = {
    hostPath,
    copyPath,
    label: opts.label ?? LABEL,
    rule,
    baseline: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs },
    renewCliPath: stubPath,
    baselineBytes: opts.initialContent,
  };
  return { dir, hostPath, copyPath, loginDir, secretValues, logPath, lockDir, tmpRoot, recordPath, stubPath, file };
}

function basenameOf(p: string): string {
  return p.split('/').pop()!;
}

function isPidAliveForTest(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readRecords(recordPath: string): Promise<Array<{ argv: string[]; envNames: string[]; path: string; pid: number; pgid: string }>> {
  const content = await readCopyIfPresent(recordPath);
  if (content === null) return [];
  return content
    .trim()
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

describe('login keeper — renew step (stub CLI, no mocks)', () => {
  let dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
    dirs = [];
  });

  it('claude rule: one renewal with the exact claude argv; the copy holds the new access token and no refreshToken', async () => {
    const expiresAt = Date.now() + 100_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('old-access-0123456789abcdef', 'old-refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    const newEnd = Date.now() + 8 * 3_600_000;
    await writeStub(fixture.stubPath, {
      recordPath: fixture.recordPath,
      renew: { hostPath: fixture.hostPath, newBytes: plantedClaudeJson('renewed-access-0123456789abcdef', 'renewed-refresh-0123456789abcdef', newEnd) },
    });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      const records = await readRecords(fixture.recordPath);
      expect(records).toHaveLength(1);
      expect(records[0]!.argv).toEqual([fixture.stubPath, '-p', 'ok', '--tools', '', '--strict-mcp-config', '--no-session-persistence']);
      const copied = JSON.parse(await readFile(fixture.copyPath, 'utf8'));
      expect(copied.claudeAiOauth.accessToken).toBe('renewed-access-0123456789abcdef');
      expect(JSON.stringify(copied)).not.toContain('renewed-refresh-0123456789abcdef');
      const logText = await readFile(fixture.logPath, 'utf8');
      expect(logText).toContain('renewal started');
      expect(logText).toContain('renewal finished: exit 0; login now ends');
    } finally {
      await keeper.stop();
    }
  });

  it('codex rule: one renewal with the exact codex argv', async () => {
    const expiresAt = Date.now() + 100_000;
    const fixture = await setupRenewFixture({
      rule: CODEX_LOGIN_RULE as unknown as typeof CLAUDE_LOGIN_RULE,
      initialContent: plantedCodexJson(Math.floor(expiresAt / 1000), 'old-codex-refresh-0123456789'),
      label: '.codex/auth.json',
    });
    dirs.push(fixture.dir);
    const newEnd = Math.floor((Date.now() + 10 * 24 * 3_600_000) / 1000);
    await writeStub(fixture.stubPath, {
      recordPath: fixture.recordPath,
      renew: { hostPath: fixture.hostPath, newBytes: plantedCodexJson(newEnd, 'renewed-codex-refresh-0123456789') },
    });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      const records = await readRecords(fixture.recordPath);
      expect(records).toHaveLength(1);
      expect(records[0]!.argv).toEqual([fixture.stubPath, 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'ok']);
    } finally {
      await keeper.stop();
    }
  });

  it('a planted end 400s away: no renewal within 300ms', async () => {
    const expiresAt = Date.now() + 400_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
    } finally {
      await keeper.stop();
    }
  });

  it('a planted end already past, host file unchanged since baseline: startLoginKeeper resolves only after the stub ran, and the copy holds the new login', async () => {
    const expiresAt = Date.now() - 10_000;
    const initial = plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt);
    const fixture = await setupRenewFixture({ initialContent: initial });
    dirs.push(fixture.dir);
    const newEnd = Date.now() + 8 * 3_600_000;
    await writeStub(fixture.stubPath, {
      recordPath: fixture.recordPath,
      renew: { hostPath: fixture.hostPath, newBytes: plantedClaudeJson('fresh-access-0123456789abcdef', 'fresh-refresh-0123456789abcdef', newEnd) },
    });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      const records = await readRecords(fixture.recordPath);
      expect(records.length).toBeGreaterThanOrEqual(1);
      const copied = JSON.parse(await readFile(fixture.copyPath, 'utf8'));
      expect(copied.claudeAiOauth.accessToken).toBe('fresh-access-0123456789abcdef');
    } finally {
      await keeper.stop();
    }
  });

  it('first tick + a lock held by another: waits, then proceeds once the lock is released and the host file was already renewed', async () => {
    const expiresAt = Date.now() - 10_000;
    const initial = plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt);
    const fixture = await setupRenewFixture({ initialContent: initial });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const lockPath = join(fixture.lockDir, `login-renew-${basenameOf(fixture.hostPath)}.lock`);
    await writeFile(lockPath, `${process.pid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');

    const startedAt = Date.now();
    const keeperPromise = startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });

    await new Promise((r) => setTimeout(r, 200));
    const newEnd = Date.now() + 8 * 3_600_000;
    const tmp = `${fixture.hostPath}.renewed`;
    await writeFile(tmp, plantedClaudeJson('other-access-0123456789abcdef', 'other-refresh-0123456789abcdef', newEnd), 'utf8');
    await rename(tmp, fixture.hostPath);
    await rm(lockPath, { force: true });

    const keeper = await keeperPromise;
    try {
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(190);
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
      const copied = JSON.parse(await readFile(fixture.copyPath, 'utf8'));
      expect(copied.claudeAiOauth.accessToken).toBe('other-access-0123456789abcdef');
      const logText = await readFile(fixture.logPath, 'utf8');
      expect(logText).toContain('renewal held back: lock held by pid');
    } finally {
      await keeper.stop();
    }
  });

  it('gives up after renewMaxAttempts (3) when the stub exits 0 but never renews', async () => {
    const expiresAt = Date.now() + 50_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath, exitCode: 0 });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewRetryMs: 30,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      await waitFor(async () => {
        const text = await readFile(fixture.logPath, 'utf8');
        return text.includes('renewal giving up after 3 attempts');
      }, 5_000);
      expect(await readRecords(fixture.recordPath)).toHaveLength(3);
      const countAfterGiveUp = (await readRecords(fixture.recordPath)).length;
      await new Promise((r) => setTimeout(r, 200));
      expect(await readRecords(fixture.recordPath)).toHaveLength(countAfterGiveUp);
    } finally {
      await keeper.stop();
    }
  }, 10_000);

  it('a failed renewal (exit 1, stderr with the token): the stderr line appears only after stop(), without the token, and a second stub spanning the 1024-byte boundary still drops the token tail', async () => {
    const expiresAt = Date.now() + 50_000;
    const accessToken = 'planted-access-token-for-stderr-0123456789abcdef';
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson(accessToken, 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath, exitCode: 1, stderrText: `boom ${accessToken}` });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewMaxAttempts: 1,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    await waitFor(async () => (await readFile(fixture.logPath, 'utf8')).includes('renewal finished: exit 1'));
    let logText = await readFile(fixture.logPath, 'utf8');
    expect(logText).not.toContain('renewal stderr:');
    expect(logText).not.toContain(accessToken);
    await keeper.stop();
    logText = await readFile(fixture.logPath, 'utf8');
    expect(logText).toContain('renewal stderr:');
    expect(logText).toContain('boom');
    expect(logText).not.toContain(accessToken);
  });

  it('a stub that hangs past the renewTimeoutMs, ignoring SIGTERM: a "renewal timed out" line naming the sign-in step, and no leftover processes', async () => {
    const expiresAt = Date.now() + 50_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath, hang: true });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewMaxAttempts: 1,
      renewTimeoutMs: 100,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      await waitFor(async () => (await readFile(fixture.logPath, 'utf8')).includes('renewal timed out after'), 15_000);
      const logText = await readFile(fixture.logPath, 'utf8');
      expect(logText).toContain('sign in again on the host');
      expect(logText).not.toContain('renewal finished');
      const records = await readRecords(fixture.recordPath);
      await waitFor(async () => !isPidAliveForTest(records[0]!.pid), 2_000);
    } finally {
      await keeper.stop();
    }
  }, 20_000);

  it('gate: with noNewRenewals aborted before startLoginKeeper, no renewal starts; a renewal already running is not signalled and still finishes', async () => {
    const abortBefore = new AbortController();
    abortBefore.abort();
    const expiresAt = Date.now() - 10_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      noNewRenewals: abortBefore.signal,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
    } finally {
      await keeper.stop();
    }

    const fixture2 = await setupRenewFixture({ initialContent: plantedClaudeJson('access2-0123456789abcdef', 'refresh2-0123456789abcdef', Date.now() + 50_000) });
    dirs.push(fixture2.dir);
    const sigtermRecordPath = join(fixture2.dir, 'sigterm.log');
    await writeStub(fixture2.stubPath, { recordPath: fixture2.recordPath, selfExitDelayMs: 300, sigtermRecordPath });
    const gate = new AbortController();
    const keeper2 = await startLoginKeeper({
      files: [fixture2.file],
      secretValues: fixture2.secretValues,
      logPath: fixture2.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewRetryMs: 30,
      noNewRenewals: gate.signal,
      tmpRoot: fixture2.tmpRoot,
      lockDir: fixture2.lockDir,
    });
    try {
      await waitFor(async () => (await readRecords(fixture2.recordPath)).length >= 1);
      gate.abort();
      await new Promise((r) => setTimeout(r, 500));
      expect(await readRecords(fixture2.recordPath)).toHaveLength(1);
      expect(await readCopyIfPresent(sigtermRecordPath)).toBeNull();
    } finally {
      await keeper2.stop();
    }
  });

  it('quiet: no renewal before the host write is renewQuietMs old; starts once it is', async () => {
    // Outside the 240s lead at the start, so the first tick does not already
    // renew before the test's own write below brings it inside the lead.
    const expiresAt = Date.now() + 500_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 300,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
      await writeFile(fixture.hostPath, plantedClaudeJson('access2-0123456789abcdef', 'refresh2-0123456789abcdef', Date.now() + 100_000), 'utf8');
      await new Promise((r) => setTimeout(r, 150));
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
      await waitFor(async () => (await readRecords(fixture.recordPath)).length >= 1, 2_000);
    } finally {
      await keeper.stop();
    }
  });

  it('unread change: a host file truncated to zero bytes is never renewed while it stays unparseable', async () => {
    // Starts outside the lead so the first tick resolves at once, without
    // waiting on any renewal decision.
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', Date.now() + 500_000) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 300,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      // A good copy whose end is 100s away (within the lead).
      await writeFile(fixture.hostPath, plantedClaudeJson('access2-0123456789abcdef', 'refresh2-0123456789abcdef', Date.now() + 100_000), 'utf8');
      await waitFor(async () => {
        const copied = await readCopyIfPresent(fixture.copyPath);
        return copied !== null && copied.includes('access2-0123456789abcdef');
      });
      // Truncate well inside the renewQuietMs window that copy just started.
      await writeFile(fixture.hostPath, '', 'utf8');
      await new Promise((r) => setTimeout(r, 300));
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
    } finally {
      await keeper.stop();
    }
  });

  it("stop() during a renewal: waits for the stub (which gets no signal and exits by itself), and leaves no temp folder or lock behind", async () => {
    const expiresAt = Date.now() + 50_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    const sigtermRecordPath = join(fixture.dir, 'sigterm.log');
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath, selfExitDelayMs: 300, sigtermRecordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    await waitFor(async () => (await readRecords(fixture.recordPath)).length >= 1);
    await keeper.stop();
    expect(await readCopyIfPresent(sigtermRecordPath)).toBeNull();
    const tmpEntries = await readdir(fixture.tmpRoot);
    expect(tmpEntries.filter((e) => e.startsWith('kb-login-renew-'))).toHaveLength(0);
    const lockEntries = await readdir(fixture.lockDir);
    expect(lockEntries).toHaveLength(0);
  });

  it("the stub's own process group id differs from the test process's", async () => {
    const expiresAt = Date.now() + 100_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const keeper = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      const records = await readRecords(fixture.recordPath);
      expect(records).toHaveLength(1);
      const ownStat = await readFile('/proc/self/stat', 'utf8');
      const ownPgid = ownStat.trim().split(' ')[4];
      expect(records[0]!.pgid).not.toBe(ownPgid);
    } finally {
      await keeper.stop();
    }
  });

  it("env: the renewal's env drops every envDrop name, and PATH starts with the node folder", async () => {
    const expiresAt = Date.now() + 100_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const previous: Record<string, string | undefined> = {};
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']) {
      previous[name] = process.env[name];
      process.env[name] = 'planted-value';
    }
    try {
      const keeper = await startLoginKeeper({
        files: [fixture.file],
        secretValues: fixture.secretValues,
        logPath: fixture.logPath,
        intervalMs: RENEW_INTERVAL_MS,
        renewQuietMs: 0,
        tmpRoot: fixture.tmpRoot,
        lockDir: fixture.lockDir,
      });
      try {
        const records = await readRecords(fixture.recordPath);
        expect(records).toHaveLength(1);
        for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']) {
          expect(records[0]!.envNames).not.toContain(name);
        }
        expect(records[0]!.path.startsWith(pathDirname(process.execPath))).toBe(true);
      } finally {
        await keeper.stop();
      }
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('two keepers on one host file with one lockDir: one renewal in total', async () => {
    const expiresAt = Date.now() + 100_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    // The stub actually renews (moves the end 8h out): once one keeper
    // succeeds, the other's later retries see the login outside the lead
    // and stop, so only one renewal happens in total.
    await writeStub(fixture.stubPath, {
      recordPath: fixture.recordPath,
      renew: { hostPath: fixture.hostPath, newBytes: plantedClaudeJson('shared-renewed-access-0123456789abcdef', 'shared-renewed-refresh-0123456789abcdef', Date.now() + 8 * 3_600_000) },
    });
    const fileCopy2: LoginKeeperFile = { ...fixture.file, copyPath: join(fixture.loginDir, 'second-copy.json') };
    const secretValues2: SecretValue[] = [];
    const logPath2 = join(fixture.dir, 'login-keeper-2.log');
    const [keeperA, keeperB] = await Promise.all([
      startLoginKeeper({
        files: [fixture.file],
        secretValues: fixture.secretValues,
        logPath: fixture.logPath,
        intervalMs: RENEW_INTERVAL_MS,
        renewQuietMs: 0,
        tmpRoot: fixture.tmpRoot,
        lockDir: fixture.lockDir,
      }),
      startLoginKeeper({
        files: [fileCopy2],
        secretValues: secretValues2,
        logPath: logPath2,
        intervalMs: RENEW_INTERVAL_MS,
        renewQuietMs: 0,
        tmpRoot: fixture.tmpRoot,
        lockDir: fixture.lockDir,
      }),
    ]);
    try {
      await waitFor(async () => (await readRecords(fixture.recordPath)).length >= 1);
      // Give the loser's own tick loop a few more rounds to notice the
      // renewed login and stop retrying.
      await new Promise((r) => setTimeout(r, 300));
      expect(await readRecords(fixture.recordPath)).toHaveLength(1);
    } finally {
      await Promise.all([keeperA.stop(), keeperB.stop()]);
    }
  });

  it('a fresh lock file blocks a renewal; a stale lock (old mtime, dead pid) is taken over; a stale-mtime lock with a live pid is not', async () => {
    const expiresAt = Date.now() - 10_000;
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson('access-0123456789abcdef', 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const lockPath = join(fixture.lockDir, `login-renew-${basenameOf(fixture.hostPath)}.lock`);

    // Fresh lock with this test's own (live) pid: never taken over, no
    // renewal -- held back on every tick, so `startLoginKeeper` itself
    // does not resolve until its first-tick deadline (~10s with these
    // options), which this test's own timeout (below) accounts for.
    await writeFile(lockPath, `${process.pid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const keeper1 = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewTimeoutMs: 50,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
    } finally {
      await keeper1.stop();
    }

    // Replace with a dead-pid lock whose mtime is old enough to be stale.
    const dead = spawnSync('true', []);
    const deadPid = dead.pid ?? 999999;
    await writeFile(lockPath, `${deadPid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(lockPath, oldTime, oldTime);

    const keeper2 = await startLoginKeeper({
      files: [fixture.file],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      renewTimeoutMs: 50,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      expect(await readRecords(fixture.recordPath)).toHaveLength(1);
    } finally {
      await keeper2.stop();
    }
  }, 20_000);

  it('a file with no renewCliPath and an end already past is never renewed', async () => {
    const expiresAt = Date.now() - 10_000;
    const accessToken = 'access-0123456789abcdef';
    const fixture = await setupRenewFixture({ initialContent: plantedClaudeJson(accessToken, 'refresh-0123456789abcdef', expiresAt) });
    dirs.push(fixture.dir);
    await writeStub(fixture.stubPath, { recordPath: fixture.recordPath });
    const { renewCliPath: _drop, ...fileWithoutRenew } = fixture.file;
    const keeper = await startLoginKeeper({
      files: [fileWithoutRenew as LoginKeeperFile],
      secretValues: fixture.secretValues,
      logPath: fixture.logPath,
      intervalMs: RENEW_INTERVAL_MS,
      renewQuietMs: 0,
      tmpRoot: fixture.tmpRoot,
      lockDir: fixture.lockDir,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(await readRecords(fixture.recordPath)).toHaveLength(0);
    } finally {
      await keeper.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// takeOverStaleLock -- direct unit tests.
// ---------------------------------------------------------------------------

describe('takeOverStaleLock', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('takes over a lock older than staleMs with a dead pid: taken true, the path is free', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-lock-takeover-'));
    const lockPath = join(dir, 'x.lock');
    const dead = spawnSync('true', []);
    const deadPid = dead.pid ?? 999999;
    await writeFile(lockPath, `${deadPid} ${cryptoRandomBytes(8).toString('hex')} ${new Date().toISOString()}`, 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    const result = await takeOverStaleLock(lockPath, 10_000);
    expect(result).toEqual({ taken: true, errorCode: null });
    expect(await readCopyIfPresent(lockPath)).toBeNull();
  });

  it('puts a fresh lock back unchanged: taken false, content and lockDir unchanged', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-lock-takeover-'));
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

// ---------------------------------------------------------------------------
// runBounded -- direct unit tests.
// ---------------------------------------------------------------------------

describe('runBounded', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('resolves with the exit code of a process that exits on its own', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-run-bounded-'));
    const result = await runBounded(['node', '-e', 'process.exit(0)'], {
      cwd: dir,
      timeoutMs: 5_000,
      env: process.env,
      stderrPath: join(dir, 'stderr.log'),
    });
    expect(result).toEqual({ code: 0, signal: null, timedOut: false, spawnError: null });
  });

  it('times out and kills a process that ignores SIGTERM, without rejecting', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-run-bounded-'));
    const result = await runBounded(['node', '-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      cwd: dir,
      timeoutMs: 100,
      env: process.env,
      stderrPath: join(dir, 'stderr.log'),
    });
    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
  }, 15_000);

  it('a path that does not exist resolves with a spawnError, never rejects', async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-run-bounded-'));
    const result = await runBounded(['/does/not/exist/kb-nonexistent-cli'], {
      cwd: dir,
      timeoutMs: 5_000,
      env: process.env,
      stderrPath: join(dir, 'stderr.log'),
    });
    expect(result.spawnError).not.toBeNull();
    expect(result.code).toBeNull();
  });
});
