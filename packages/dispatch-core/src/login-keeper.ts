/**
 * The login keeper: rewrites a run's jail-visible login copy
 * within a second of each change to the host login file it mirrors, and --
 * while a run that authenticates with a login file is live -- starts the
 * host's own CLI near that login's end so the CLI renews it. A host session
 * renewing a claude/codex login revokes the worker's old access token; both
 * CLIs re-read their login file after a 401 and continue with a newer token
 * when the file holds one. kb never sends a refresh token anywhere and never
 * writes a host login file -- only the vendor's own CLI does; the renewal
 * step here only ever starts that CLI and reads what it wrote.
 *
 * `startLoginKeeper` runs one tick immediately (so the copy is already
 * current when the worker starts, waiting out a renewal its own first tick
 * starts, or one another keeper on the same host file holds the lock for),
 * then starts a timer; `stop()` clears the timer, waits out any tick already
 * in flight, and waits for a renewal already running to settle -- it never
 * ends one and never starts one. Neither ever rejects or throws: every
 * per-file error is caught, logged (label + error code/name only, never a
 * credential value) and otherwise swallowed, so a bad host read, or a failed
 * or timed-out renewal, never takes down the run.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { LoginFileRule } from './credentials.js';
import { buildSecretValueList, createSecretScrubber, type SecretValue } from './secret-scrub.js';

const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_RENEW_TIMEOUT_MS = 45_000;
const DEFAULT_RENEW_RETRY_MS = 60_000;
const DEFAULT_RENEW_MAX_ATTEMPTS = 3;
const DEFAULT_RENEW_QUIET_MS = 5_000;
/** `process.kill(-pid, 'SIGTERM')`, then SIGKILL this many ms later. */
const RENEW_KILL_GRACE_MS = 5_000;
/** How long `runBounded` waits for the exit event after its own SIGKILL before giving up on it. */
const RENEW_KILL_FALLBACK_MS = 5_000;

function nowIso(): string {
  return new Date().toISOString();
}

/** A file's identity, compared field by field -- never as a single composite value. */
export interface LoginFileStat {
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface LoginKeeperFile {
  /** The real login file on the host, outside the run dir. */
  hostPath: string;
  /** The copy inside `<runDir>/login/`, reached by the jail's `--symlink`. */
  copyPath: string;
  /** How a log line names this file. */
  label: string;
  /** The family's login-file rule -- how to read its end time, build the jail copy, and renew it on the host. */
  rule: LoginFileRule;
  /** The stat pipeline.ts took right before it first read `hostPath` (step 3d-ii), before this keeper's own first tick. */
  baseline: LoginFileStat;
  /**
   * The family's real host CLI path (pipeline.ts's `toolchainResult.cliRealPath`),
   * set only when this run authenticates with this login file (`model.apiKeyEnv
   * === null`). Absent on a backend that uses an API key, which gets the copy
   * step above but no renewal.
   */
  renewCliPath?: string;
  /**
   * The exact bytes pipeline.ts's step 3d-ii read for this file
   * (`credentialSnapshots`), the same bytes the launch jail copy was made
   * from. Lets the keeper see a login that has already ended at launch, even
   * when the host file never changes again.
   */
  baselineBytes?: string;
}

export interface StartLoginKeeperOpts {
  files: Array<LoginKeeperFile>;
  /** The run's one secret-value list -- appended to in place, never replaced. */
  secretValues: SecretValue[];
  /** `<runDir>/login-keeper.log` -- one line per rewrite, per renewal event, or per distinct error; never a credential value. */
  logPath: string;
  /** Default 250. */
  intervalMs?: number;
  /** Bound on one renewal CLI call. Default 45_000. */
  renewTimeoutMs?: number;
  /** Minimum gap between two renewal attempts for the same login end, in this keeper. Default 60_000. */
  renewRetryMs?: number;
  /** Renewals this keeper starts for one login end before it gives up. Default 3. */
  renewMaxAttempts?: number;
  /** A host write to the login file must be at least this old before the keeper renews it. Default 5_000. */
  renewQuietMs?: number;
  /** Aborted to stop NEW renewals from starting; a renewal already running is not signalled and still settles. */
  noNewRenewals?: AbortSignal;
  /** Folder for a renewal's scratch cwd/stderr folders. Default `os.tmpdir()`. */
  tmpRoot?: string;
  /** Folder for the cross-run renewal lock file. Default `~/.kb-dispatch`, created if missing. */
  lockDir?: string;
}

export interface LoginKeeper {
  /** Stop the timer, wait out any tick already in flight, and wait for a renewal already running to settle. Idempotent -- a second call resolves at once. */
  stop(): Promise<void>;
}

/**
 * Write `content` to `path` atomically: a temp file in the same dir, mode
 * 0600, then rename into place. Exported so pipeline.ts's launch-time write
 * (step 12b-ii) and this module's own rewrites share the one shape.
 */
export async function writeLoginCopyAtomic(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  const tempPath = join(dir, `.tmp-login-${randomUUID()}`);
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tempPath, path);
}

/** The error's `code` (e.g. `ENOENT`) when it has one, else its `name`, else a fixed fallback -- never its `message` (which can quote file content). */
function errorTag(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  if (err instanceof Error) return err.name;
  return 'UnknownError';
}

async function appendLogLine(logPath: string, line: string): Promise<void> {
  try {
    await appendFile(logPath, `${line}\n`, 'utf8');
  } catch (err) {
    process.stderr.write(
      `[login-keeper] warning: could not write ${logPath}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

function sameStat(a: LoginFileStat, b: LoginFileStat): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function statKey(s: LoginFileStat): string {
  return `${s.ino}:${s.size}:${s.mtimeMs}`;
}

/** How many renewals this keeper has started for one login end, and when the last one started. */
interface AttemptsForEnd {
  end: number;
  count: number;
}

/** Per-file tick state: what the keeper last copied, what it has already logged, and its renewal bookkeeping. */
interface FileTickState {
  lastSeen: LoginFileStat;
  lastLoggedStatErrorCode: string | undefined;
  lastLoggedBadReadKey: string | undefined;
  /** The parsed value of the last good host read (baseline or copy-step) -- the renew decision's own source of the login's end. `undefined` until a good parse exists. */
  lastGoodParsed: unknown;
  renewalRunning: boolean;
  attemptsForEnd: AttemptsForEnd | undefined;
  lastAttemptStartMs: number | undefined;
  /** The `end` value a "giving up" line has already been logged for, so it is logged once, not once per tick thereafter. */
  gaveUpLoggedForEnd: number | undefined;
  /** The in-flight renewal's own settle promise, so `stop()` can wait for it without starting or ending it. */
  activeRenewalPromise: Promise<unknown> | null;
  /** Scrubbed stderr-tail lines from a failed/timed-out renewal, held here and appended only by `stop()` (never while the worker, which can read this log, is still running). */
  pendingStderrLines: string[];
}

interface AttemptSnapshot {
  attemptsForEnd: AttemptsForEnd | undefined;
  lastAttemptStartMs: number | undefined;
}

function snapshotAttempts(state: FileTickState): AttemptSnapshot {
  return {
    attemptsForEnd: state.attemptsForEnd ? { ...state.attemptsForEnd } : undefined,
    lastAttemptStartMs: state.lastAttemptStartMs,
  };
}

function undoAttempt(state: FileTickState, snapshot: AttemptSnapshot): void {
  state.attemptsForEnd = snapshot.attemptsForEnd;
  state.lastAttemptStartMs = snapshot.lastAttemptStartMs;
  state.renewalRunning = false;
}

/**
 * One file's tick. Stats the host file; on a stat failure, logs once per
 * distinct error code (reset once a stat succeeds again) and returns. On a
 * stat that matches `state.lastSeen`, there is nothing to do. Otherwise
 * reads the file: a read or JSON-parse failure keeps the last copy, leaves
 * `state.lastSeen` alone (so the next tick retries), and logs once per
 * distinct stat. A clean read appends any new secret values to
 * `opts.secretValues` (in list order, before the copy is written), writes
 * the new copy, records the parsed value as the renew decision's own
 * "last good host read", then logs the rewrite -- in that order, so a value
 * the worker could newly read is already scrubbable before it can reach it.
 */
async function tickOne(file: LoginKeeperFile, state: FileTickState, opts: StartLoginKeeperOpts): Promise<void> {
  let st;
  try {
    st = await stat(file.hostPath);
  } catch (err) {
    const code = errorTag(err);
    if (state.lastLoggedStatErrorCode !== code) {
      state.lastLoggedStatErrorCode = code;
      await appendLogLine(opts.logPath, `${nowIso()} ${file.label} stat failed: ${code}`);
    }
    return;
  }
  state.lastLoggedStatErrorCode = undefined;

  // Recorded as seen BEFORE the read below (never a stat taken after it): a
  // change between this stat and the read then costs one extra copy on the
  // next tick, never a missed one.
  const current: LoginFileStat = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  if (sameStat(current, state.lastSeen)) return;

  let bytes: string;
  let parsed: unknown;
  try {
    bytes = await readFile(file.hostPath, 'utf8');
    parsed = JSON.parse(bytes);
  } catch (err) {
    const key = statKey(current);
    if (state.lastLoggedBadReadKey !== key) {
      state.lastLoggedBadReadKey = key;
      await appendLogLine(opts.logPath, `${nowIso()} ${file.label} read failed: ${errorTag(err)}`);
    }
    return;
  }

  const newValues = buildSecretValueList({ values: [], snapshots: [{ label: file.label, bytes }] });
  if (newValues.ok) {
    const existingValues = new Set(opts.secretValues.map((v) => v.value));
    for (const entry of newValues.data) {
      if (!existingValues.has(entry.value)) {
        existingValues.add(entry.value);
        opts.secretValues.push(entry);
      }
    }
  }

  try {
    await writeLoginCopyAtomic(file.copyPath, JSON.stringify(file.rule.jailCopy(parsed)));
  } catch (err) {
    await appendLogLine(opts.logPath, `${nowIso()} ${file.label} copy write failed: ${errorTag(err)}`);
    return;
  }

  state.lastSeen = current;
  state.lastLoggedBadReadKey = undefined;
  state.lastGoodParsed = parsed;
  const endMs = file.rule.endMs(parsed);
  const endText = endMs === null ? 'unknown' : new Date(endMs).toISOString();
  await appendLogLine(opts.logPath, `${nowIso()} ${file.label} copy rewritten; login ends ${endText}`);
}

// ---------------------------------------------------------------------------
// Renewal lock -- one renewal at a time for one login file, across kb runs.
// ---------------------------------------------------------------------------

function lockPathFor(lockDir: string, hostPath: string): string {
  return join(lockDir, `login-renew-${basename(hostPath)}.lock`);
}

function makeLockToken(): string {
  return `${process.pid} ${randomBytes(8).toString('hex')} ${nowIso()}`;
}

function parseLockToken(content: string): { pid: number } | null {
  const match = /^(\d+) [0-9a-f]{16} .+$/.exec(content);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isFinite(pid) ? { pid } : null;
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

/** A lock is stale when its mtime is more than `staleMs` away from now (past or future) AND its token's pid is not alive or its content is not a token. Never throws (a read/stat failure is "not stale" -- the caller's own rename/create errors are what surface). */
async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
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
 * race may mean what is now at that name is a fresh lock another keeper just
 * made), and either removes it (`taken: true`) or puts it back with `link`
 * and reports `taken: false`. Never rejects. Residuals: three keepers
 * meeting one stale lock within the same few milliseconds can still leave
 * two holders (needs a controller killed mid-lock-hold and three runs on one
 * login); a dead holder's pid reused by a live process keeps the lock held
 * until that process ends (the "held back" log line names the pid).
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
  // Not stale: another keeper already took the original over and made a
  // fresh one between this keeper's first look and this rename. Put it back.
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

async function readLockHolderPid(lockPath: string): Promise<string> {
  try {
    const content = await readFile(lockPath, 'utf8');
    const token = parseLockToken(content);
    return token ? String(token.pid) : 'unknown';
  } catch {
    return 'unknown';
  }
}

type LockAcquireResult = { acquired: true; token: string } | { acquired: false; heldByPid: string };

/** Exclusive create (`open` with `wx`); on EEXIST, take over a stale lock once and retry. */
async function acquireRenewalLock(lockPath: string, renewTimeoutMs: number): Promise<LockAcquireResult> {
  const staleMs = renewTimeoutMs + 15_000;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = makeLockToken();
    let handle;
    try {
      handle = await open(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return { acquired: false, heldByPid: 'unknown' };
      }
      const stale = await isLockStale(lockPath, staleMs);
      if (!stale) {
        return { acquired: false, heldByPid: await readLockHolderPid(lockPath) };
      }
      const takeover = await takeOverStaleLock(lockPath, staleMs);
      if (!takeover.taken) {
        return { acquired: false, heldByPid: await readLockHolderPid(lockPath) };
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
    return { acquired: false, heldByPid: await readLockHolderPid(lockPath) };
  }
  return { acquired: false, heldByPid: await readLockHolderPid(lockPath) };
}

async function releaseLockIfOwned(lockPath: string, token: string): Promise<void> {
  try {
    const content = await readFile(lockPath, 'utf8');
    if (content === token) {
      await rm(lockPath, { force: true });
    }
  } catch {
    // Already gone, or unreadable -- nothing to release.
  }
}

// ---------------------------------------------------------------------------
// runBounded -- a spawn that is never cut short from outside.
// ---------------------------------------------------------------------------

export interface RunBoundedResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: string | null;
}

/**
 * Run `argv` with no shell, in its own process group (`detached: true`), its
 * stdout/stdin discarded and its stderr written to `opts.stderrPath`. Never
 * rejects.
 *
 * It takes no abort signal: a CLI killed between the vendor's reply and its
 * save has spent the refresh token and saved nothing, which logs the host
 * out. The one exception is its own `timeoutMs` bound, kept so a hung CLI
 * cannot hold a run's end forever: each CLI renews before its first model
 * request (captured), so a kill at the timeout usually lands after the save,
 * but a slow renewal call can still be caught mid-save and log the host out
 * -- the caller logs a timeout as its own outcome, naming that risk.
 *
 * New code because no existing helper fits: `runProcess` (environment.ts)
 * sends only SIGKILL on a timeout, does not wait for the exit, and signals
 * one process, not a group; `spawnIsolated` (jail.ts) runs bwrap only;
 * `spawnAndWait` is private to pipeline.ts and has no bound.
 */
export async function runBounded(
  argv: string[],
  opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv; stderrPath: string },
): Promise<RunBoundedResult> {
  let stderrFd: number;
  try {
    stderrFd = openSync(opts.stderrPath, 'w');
  } catch (err) {
    return { code: null, signal: null, timedOut: false, spawnError: errorTag(err) };
  }

  return await new Promise<RunBoundedResult>((resolvePromise) => {
    let settled = false;
    let timingOut = false;
    let termTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      if (termTimer !== undefined) clearTimeout(termTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    };

    const finish = (result: RunBoundedResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise(result);
    };

    let child: ChildProcess;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'ignore', stderrFd],
      });
    } catch (err) {
      closeSync(stderrFd);
      finish({ code: null, signal: null, timedOut: false, spawnError: errorTag(err) });
      return;
    }
    closeSync(stderrFd);

    child.on('error', (err) => {
      finish({ code: null, signal: null, timedOut: false, spawnError: errorTag(err) });
    });

    child.on('exit', (code, signal) => {
      if (timingOut) {
        finish({ code: null, signal: null, timedOut: true, spawnError: null });
      } else {
        finish({ code, signal, timedOut: false, spawnError: null });
      }
    });

    termTimer = setTimeout(() => {
      if (settled) return;
      timingOut = true;
      const pid = child.pid;
      if (pid !== undefined) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          // ESRCH (group already gone) or any other -- ignore.
        }
      }
      killTimer = setTimeout(() => {
        if (settled) return;
        if (pid !== undefined) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            // ESRCH or any other -- ignore.
          }
        }
        fallbackTimer = setTimeout(() => {
          finish({ code: null, signal: null, timedOut: true, spawnError: null });
        }, RENEW_KILL_FALLBACK_MS);
      }, RENEW_KILL_GRACE_MS);
    }, opts.timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// The renew step.
// ---------------------------------------------------------------------------

interface RenewDecision {
  start: boolean;
  end: number | null;
}

/**
 * Decide whether to start a renewal for `file` on this tick. All of: the
 * last good host read has a usable end; that end is within `renew.leadSecs`
 * (an end already past counts); no renewal for this file is already
 * running; fewer than `renewMaxAttempts` were started for this exact `end`;
 * none was started in the last `renewRetryMs`; `noNewRenewals` is not
 * aborted; the host file has not changed since the last good read (no
 * unread change pending); and that read's mtime is at least `renewQuietMs`
 * old. The last two keep family names out of this module and narrow, but do
 * not close, the race with a host session renewing at the same moment.
 */
async function decideRenewal(file: LoginKeeperFile, state: FileTickState, opts: StartLoginKeeperOpts): Promise<RenewDecision> {
  if (file.renewCliPath === undefined) return { start: false, end: null };
  if (state.lastGoodParsed === undefined) return { start: false, end: null };
  const end = file.rule.endMs(state.lastGoodParsed);
  if (end === null) return { start: false, end: null };
  if (end - Date.now() > file.rule.renew.leadSecs * 1000) return { start: false, end };
  if (state.renewalRunning) return { start: false, end };

  const renewMaxAttempts = opts.renewMaxAttempts ?? DEFAULT_RENEW_MAX_ATTEMPTS;
  if (state.attemptsForEnd !== undefined && state.attemptsForEnd.end === end && state.attemptsForEnd.count >= renewMaxAttempts) {
    return { start: false, end };
  }

  const renewRetryMs = opts.renewRetryMs ?? DEFAULT_RENEW_RETRY_MS;
  if (state.lastAttemptStartMs !== undefined && Date.now() - state.lastAttemptStartMs < renewRetryMs) {
    return { start: false, end };
  }

  if (opts.noNewRenewals?.aborted === true) return { start: false, end };

  let hostStat;
  try {
    hostStat = await stat(file.hostPath);
  } catch {
    return { start: false, end };
  }
  const current: LoginFileStat = { ino: hostStat.ino, size: hostStat.size, mtimeMs: hostStat.mtimeMs };
  if (!sameStat(current, state.lastSeen)) return { start: false, end };

  const renewQuietMs = opts.renewQuietMs ?? DEFAULT_RENEW_QUIET_MS;
  if (Date.now() - current.mtimeMs < renewQuietMs) return { start: false, end };

  return { start: true, end };
}

/**
 * Run one renewal attempt: take the cross-run lock, re-check the host file
 * under it (another process may already be renewing or have renewed),
 * start the bounded CLI call, re-run the copy step so a new login joins the
 * run's list before anything else is written, log the outcome, hold a
 * scrubbed stderr tail for `stop()` to append on a non-zero/timeout result,
 * and clean up its temp folders and the lock. Returns `ranCli: true` only
 * once `runBounded` was actually invoked -- every earlier return ("held
 * back", already renewed, `noNewRenewals` aborted) undoes the attempt
 * bookkeeping the caller set before calling this, per the per-file decision
 * contract.
 */
async function fireRenewal(
  file: LoginKeeperFile,
  state: FileTickState,
  opts: StartLoginKeeperOpts,
  end: number,
  snapshot: AttemptSnapshot,
): Promise<{ ranCli: boolean }> {
  const cliPath = file.renewCliPath;
  if (cliPath === undefined) {
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }

  const renewTimeoutMs = opts.renewTimeoutMs ?? DEFAULT_RENEW_TIMEOUT_MS;
  const renewQuietMs = opts.renewQuietMs ?? DEFAULT_RENEW_QUIET_MS;
  const tmpRoot = opts.tmpRoot ?? tmpdir();
  const lockDir = opts.lockDir ?? join(homedir(), '.kb-dispatch');
  const label = file.label;

  try {
    await mkdir(lockDir, { recursive: true });
  } catch (err) {
    await appendLogLine(opts.logPath, `${nowIso()} ${label} renewal failed: could not prepare the lock folder: ${errorTag(err)}`);
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }

  const lockPath = lockPathFor(lockDir, file.hostPath);
  const lock = await acquireRenewalLock(lockPath, renewTimeoutMs);
  if (!lock.acquired) {
    await appendLogLine(opts.logPath, `${nowIso()} ${label} renewal held back: lock held by pid ${lock.heldByPid}`);
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }

  // Re-check under the lock: another process may already be renewing or
  // have just renewed.
  let recheckOk = false;
  let recheckStat;
  let recheckParsed: unknown;
  try {
    recheckStat = await stat(file.hostPath);
    const bytes = await readFile(file.hostPath, 'utf8');
    recheckParsed = JSON.parse(bytes);
    recheckOk = true;
  } catch {
    recheckOk = false;
  }
  const recheckEnd = recheckOk ? file.rule.endMs(recheckParsed) : null;
  const stillEligible =
    recheckOk &&
    recheckEnd !== null &&
    recheckEnd - Date.now() <= file.rule.renew.leadSecs * 1000 &&
    recheckStat !== undefined &&
    Date.now() - recheckStat.mtimeMs >= renewQuietMs;

  if (!stillEligible) {
    await releaseLockIfOwned(lockPath, lock.token);
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }

  if (opts.noNewRenewals?.aborted === true) {
    await releaseLockIfOwned(lockPath, lock.token);
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }

  let renewDir: string;
  let stderrDir: string;
  try {
    renewDir = await mkdtemp(join(tmpRoot, 'kb-login-renew-'));
    stderrDir = await mkdtemp(join(tmpRoot, 'kb-login-renew-'));
  } catch (err) {
    await appendLogLine(opts.logPath, `${nowIso()} ${label} renewal failed: could not prepare its temp folders: ${errorTag(err)}`);
    await releaseLockIfOwned(lockPath, lock.token);
    undoAttempt(state, snapshot);
    return { ranCli: false };
  }
  const stderrPath = join(stderrDir, 'stderr.log');

  await appendLogLine(opts.logPath, `${nowIso()} ${label} renewal started; login ends ${new Date(end).toISOString()}`);

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of file.rule.renew.envDrop) delete env[name];
  env.PATH = `${dirname(process.execPath)}:${env.PATH ?? ''}`;

  const result = await runBounded(file.rule.renew.argv(cliPath), {
    cwd: renewDir,
    timeoutMs: renewTimeoutMs,
    env,
    stderrPath,
  });

  // Join a new login into the run's list before anything else is written.
  await tickOne(file, state, opts);

  const newEnd = state.lastGoodParsed !== undefined ? file.rule.endMs(state.lastGoodParsed) : null;
  const newEndText = newEnd === null ? 'unknown' : new Date(newEnd).toISOString();

  if (result.timedOut) {
    await appendLogLine(
      opts.logPath,
      `${nowIso()} ${label} renewal timed out after ${Math.round(renewTimeoutMs / 1000)} s and was killed; ` +
        `login now ends ${newEndText}; if the host login no longer works, sign in again on the host`,
    );
  } else {
    const outcome =
      result.spawnError !== null
        ? `spawn error ${result.spawnError}`
        : result.signal !== null
          ? `signal ${result.signal}`
          : `exit ${result.code}`;
    await appendLogLine(opts.logPath, `${nowIso()} ${label} renewal finished: ${outcome}; login now ends ${newEndText}`);
  }

  const notCleanExit = result.timedOut || result.spawnError !== null || result.signal !== null || result.code !== 0;
  if (notCleanExit) {
    let stderrRaw: Buffer | null = null;
    try {
      stderrRaw = await readFile(stderrPath);
    } catch {
      stderrRaw = null;
    }
    if (stderrRaw !== null && stderrRaw.length > 0) {
      const scrubber = createSecretScrubber(opts.secretValues);
      const scrubbed = Buffer.concat([scrubber.push(stderrRaw), scrubber.flush()]);
      const tail = scrubbed
        .subarray(Math.max(0, scrubbed.length - 1024))
        .toString('utf8')
        .replace(/\r?\n/g, ' ');
      state.pendingStderrLines.push(`${nowIso()} ${label} renewal stderr: ${tail}`);
    }
  }

  await rm(renewDir, { recursive: true, force: true }).catch(() => undefined);
  await rm(stderrDir, { recursive: true, force: true }).catch(() => undefined);
  await releaseLockIfOwned(lockPath, lock.token);

  if (
    state.attemptsForEnd !== undefined &&
    state.attemptsForEnd.end === end &&
    state.attemptsForEnd.count >= (opts.renewMaxAttempts ?? DEFAULT_RENEW_MAX_ATTEMPTS) &&
    newEnd === end &&
    state.gaveUpLoggedForEnd !== end
  ) {
    state.gaveUpLoggedForEnd = end;
    await appendLogLine(
      opts.logPath,
      `${nowIso()} ${label} renewal giving up after ${state.attemptsForEnd.count} attempts; login ends ${new Date(end).toISOString()}`,
    );
  }

  state.renewalRunning = false;
  return { ranCli: true };
}

/** Set the per-attempt bookkeeping synchronously (before any `await`), resetting it for a new `end`, then fire the renewal. The caller decides whether to await the result. */
function startRenewalAttempt(
  file: LoginKeeperFile,
  state: FileTickState,
  opts: StartLoginKeeperOpts,
  end: number,
): Promise<{ ranCli: boolean }> {
  const snapshot = snapshotAttempts(state);
  if (state.attemptsForEnd === undefined || state.attemptsForEnd.end !== end) {
    state.attemptsForEnd = { end, count: 0 };
    state.gaveUpLoggedForEnd = undefined;
  }
  state.attemptsForEnd.count += 1;
  state.lastAttemptStartMs = Date.now();
  state.renewalRunning = true;
  const promise = fireRenewal(file, state, opts, end, snapshot);
  state.activeRenewalPromise = promise;
  return promise;
}

/** Fire-and-forget renewal decision for the regular interval tick -- never awaited by the tick itself; `stop()` waits for it via `state.activeRenewalPromise`. */
async function maybeStartRenewal(file: LoginKeeperFile, state: FileTickState, opts: StartLoginKeeperOpts): Promise<void> {
  if (file.renewCliPath === undefined || state.renewalRunning) return;
  const decision = await decideRenewal(file, state, opts);
  if (!decision.start || decision.end === null) return;
  startRenewalAttempt(file, state, opts, decision.end).catch((err) => {
    process.stderr.write(
      `[login-keeper] warning: ${file.label} renewal failed unexpectedly: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    state.renewalRunning = false;
  });
}

/**
 * The first tick's own extended loop (only run when `file.renewCliPath` is
 * set): copy step + decision, waiting out a renewal of its own or one a
 * lock holds, until the end is outside the lead, a renewal of its own
 * settles, `noNewRenewals` aborts, or `renewQuietMs + renewTimeoutMs + 10s`
 * has passed. Then one more copy step.
 */
async function runFirstTick(file: LoginKeeperFile, state: FileTickState, opts: StartLoginKeeperOpts): Promise<void> {
  await tickOne(file, state, opts);
  if (file.renewCliPath === undefined) return;

  const quietMs = opts.renewQuietMs ?? DEFAULT_RENEW_QUIET_MS;
  const renewTimeoutMs = opts.renewTimeoutMs ?? DEFAULT_RENEW_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + quietMs + renewTimeoutMs + 10_000;
  let ownRenewalSettled = false;

  for (;;) {
    if (!ownRenewalSettled && !opts.noNewRenewals?.aborted) {
      const decision = await decideRenewal(file, state, opts);
      if (decision.start && decision.end !== null) {
        const outcome = await startRenewalAttempt(file, state, opts, decision.end);
        if (outcome.ranCli) ownRenewalSettled = true;
      }
    }

    const end = state.lastGoodParsed !== undefined ? file.rule.endMs(state.lastGoodParsed) : null;
    const withinLead = end !== null && end - Date.now() <= file.rule.renew.leadSecs * 1000;
    if (!withinLead) break;
    if (ownRenewalSettled) break;
    if (opts.noNewRenewals?.aborted === true) break;
    if (Date.now() >= deadline) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
    await tickOne(file, state, opts);
  }
  await tickOne(file, state, opts);
}

/**
 * Start the keeper: run one tick now (the first tick, which waits out a
 * renewal when the login already needs one), then every `opts.intervalMs`
 * (default 250) until `stop()` is called. A tick never overlaps the
 * previous one -- a tick still running when the timer fires again is
 * skipped, not queued. Never rejects.
 */
export async function startLoginKeeper(opts: StartLoginKeeperOpts): Promise<LoginKeeper> {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const states = new Map<LoginKeeperFile, FileTickState>();
  for (const file of opts.files) {
    let lastGoodParsed: unknown;
    if (file.baselineBytes !== undefined) {
      try {
        lastGoodParsed = JSON.parse(file.baselineBytes);
      } catch (err) {
        await appendLogLine(opts.logPath, `${nowIso()} ${file.label} baseline not JSON: ${errorTag(err)}`);
      }
    }
    states.set(file, {
      lastSeen: file.baseline,
      lastLoggedStatErrorCode: undefined,
      lastLoggedBadReadKey: undefined,
      lastGoodParsed,
      renewalRunning: false,
      attemptsForEnd: undefined,
      lastAttemptStartMs: undefined,
      gaveUpLoggedForEnd: undefined,
      activeRenewalPromise: null,
      pendingStderrLines: [],
    });
  }

  let stopped = false;
  let tickRunning = false;

  for (const file of opts.files) {
    const state = states.get(file);
    if (state === undefined) continue;
    try {
      await runFirstTick(file, state, opts);
    } catch (err) {
      process.stderr.write(
        `[login-keeper] warning: ${file.label} first tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const runTick = async (): Promise<void> => {
    if (tickRunning || stopped) return;
    tickRunning = true;
    try {
      for (const file of opts.files) {
        const state = states.get(file);
        if (state === undefined) continue;
        try {
          await tickOne(file, state, opts);
        } catch (err) {
          // tickOne handles its own errors; this is the never-throws-out-of-
          // the-timer backstop (handled and logged with its cause).
          process.stderr.write(
            `[login-keeper] warning: ${file.label} tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        if (file.renewCliPath !== undefined) {
          try {
            await maybeStartRenewal(file, state, opts);
          } catch (err) {
            process.stderr.write(
              `[login-keeper] warning: ${file.label} renewal decision failed: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
      }
    } finally {
      tickRunning = false;
    }
  };

  let timer: NodeJS.Timeout | null = stopped
    ? null
    : setInterval(() => {
        void runTick();
      }, intervalMs);
  timer?.unref?.();

  let stopPromise: Promise<void> | null = null;
  return {
    stop(): Promise<void> {
      if (stopPromise === null) {
        stopPromise = (async (): Promise<void> => {
          stopped = true;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          // Let an in-flight tick finish before resolving, so a caller that
          // awaits stop() never races a rewrite that started just before it.
          while (tickRunning) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
          }
          // Never ends a renewal, never starts one -- waits out any already
          // running for each file.
          for (const file of opts.files) {
            const state = states.get(file);
            if (state?.activeRenewalPromise) {
              await state.activeRenewalPromise.catch(() => undefined);
            }
          }
          // Only now append a failed/timed-out renewal's held stderr tail:
          // login-keeper.log is in the run dir, which the jail binds
          // read-only, so a line written while the worker runs is a line the
          // worker could read.
          for (const file of opts.files) {
            const state = states.get(file);
            if (state === undefined) continue;
            for (const line of state.pendingStderrLines) {
              await appendLogLine(opts.logPath, line);
            }
            state.pendingStderrLines = [];
          }
        })();
      }
      return stopPromise;
    },
  };
}
