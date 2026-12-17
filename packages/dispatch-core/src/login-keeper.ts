/**
 * The login keeper: rewrites a run's jail-visible login copy
 * within a second of each change to the host login file it mirrors. A host
 * session renewing a claude/codex login revokes the worker's old access
 * token; both CLIs re-read their login file after a 401 and continue with a
 * newer token when the file holds one -- this module is what keeps that
 * file current while the run is live.
 *
 * `startLoginKeeper` runs one tick immediately (so the copy is already
 * current when the worker starts), then starts a timer; `stop()` clears the
 * timer and waits out any tick already in flight. Neither ever rejects or
 * throws: every per-file error is caught, logged (label + error code/name
 * only, never a credential value) and otherwise swallowed, so a bad host
 * read never takes down the run.
 */
import { randomUUID } from 'node:crypto';
import { appendFile, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { LoginFileRule } from './credentials.js';
import { buildSecretValueList, type SecretValue } from './secret-scrub.js';

const DEFAULT_INTERVAL_MS = 250;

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
  /** The family's login-file rule -- how to read its end time and build the jail copy. */
  rule: LoginFileRule;
  /** The stat pipeline.ts took right before it first read `hostPath` (step 3d-ii), before this keeper's own first tick. */
  baseline: LoginFileStat;
}

export interface StartLoginKeeperOpts {
  files: Array<LoginKeeperFile>;
  /** The run's one secret-value list -- appended to in place, never replaced. */
  secretValues: SecretValue[];
  /** `<runDir>/login-keeper.log` -- one line per rewrite or per distinct error; never a credential value. */
  logPath: string;
  /** Default 250. */
  intervalMs?: number;
}

export interface LoginKeeper {
  /** Stop the timer and wait out any tick already in flight. Idempotent -- a second call resolves at once. */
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

/** Per-file tick state: what the keeper last copied, and what it has already logged -- so a repeated failure logs once, not once per tick. */
interface FileTickState {
  lastSeen: LoginFileStat;
  lastLoggedStatErrorCode: string | undefined;
  lastLoggedBadReadKey: string | undefined;
}

/**
 * One file's tick. Stats the host file; on a stat failure, logs once per
 * distinct error code (reset once a stat succeeds again) and returns. On a
 * stat that matches `state.lastSeen`, there is nothing to do. Otherwise
 * reads the file: a read or JSON-parse failure keeps the last copy, leaves
 * `state.lastSeen` alone (so the next tick retries), and logs once per
 * distinct stat. A clean read appends any new secret values to
 * `opts.secretValues` (in list order, before the copy is written), writes
 * the new copy, then logs the rewrite -- in that order, so a value the
 * worker could newly read is already scrubbable before it can reach it.
 */
async function tickOne(file: LoginKeeperFile, state: FileTickState, opts: StartLoginKeeperOpts): Promise<void> {
  let st;
  try {
    st = await stat(file.hostPath);
  } catch (err) {
    const code = errorTag(err);
    if (state.lastLoggedStatErrorCode !== code) {
      state.lastLoggedStatErrorCode = code;
      await appendLogLine(opts.logPath, `${new Date().toISOString()} ${file.label} stat failed: ${code}`);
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
      await appendLogLine(opts.logPath, `${new Date().toISOString()} ${file.label} read failed: ${errorTag(err)}`);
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
    await appendLogLine(opts.logPath, `${new Date().toISOString()} ${file.label} copy write failed: ${errorTag(err)}`);
    return;
  }

  state.lastSeen = current;
  state.lastLoggedBadReadKey = undefined;
  const endMs = file.rule.endMs(parsed);
  const endText = endMs === null ? 'unknown' : new Date(endMs).toISOString();
  await appendLogLine(opts.logPath, `${new Date().toISOString()} ${file.label} copy rewritten; login ends ${endText}`);
}

/**
 * Start the keeper: run one tick now, then every `opts.intervalMs` (default
 * 250) until `stop()` is called. A tick never overlaps the previous one --
 * a tick still running when the timer fires again is skipped, not queued.
 * Never rejects.
 */
export async function startLoginKeeper(opts: StartLoginKeeperOpts): Promise<LoginKeeper> {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const states = new Map<LoginKeeperFile, FileTickState>();
  for (const file of opts.files) {
    states.set(file, { lastSeen: file.baseline, lastLoggedStatErrorCode: undefined, lastLoggedBadReadKey: undefined });
  }

  let stopped = false;
  let tickRunning = false;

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
          // the-timer backstop (guideline 24: handled and logged with its cause).
          process.stderr.write(
            `[login-keeper] warning: ${file.label} tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    } finally {
      tickRunning = false;
    }
  };

  await runTick();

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
        })();
      }
      return stopPromise;
    },
  };
}
