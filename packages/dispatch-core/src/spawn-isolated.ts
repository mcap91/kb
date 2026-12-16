/**
 * Direct bwrap spawn wrapper (D6; PLN-0004
 * `wiki/plans/PLN-0004/execution/mid_project_review_rulings.md` ruling 7,
 * components 5-8). Mirrors agent-chassis's `spawnIsolated`
 * (`launch-isolation-spawn.mjs:250-255`: `spawn(resolved, plan.bwrapArgs,
 * { stdio, env, detached, signal })`) plus its two-clock timeout and bounded
 * capture (`workspace-agent-launch-core.mjs`). ELv2 — design mirrored only;
 * this TypeScript is written from scratch, no chassis source copied.
 *
 * Replaces `execViaWsl2` (wsl2.ts) for the native-Linux transport: no script
 * file, no wsl.exe, no shell — `spawn('bwrap', plan.bwrapArgs, ...)` directly
 * against the frozen `BwrapPlan` (jail.ts's `buildBwrapPlan`). Result
 * convention mirrors wsl2.ts's `execViaWsl2`: always `ok(...)` for a bwrap
 * process that actually ran to completion, whatever its exit code — callers
 * decide what a given exit/signal means. Only a failure to spawn bwrap at
 * all (missing binary, OS-level spawn error, abort before start) is a
 * `DispatchResult` failure.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

import type { BwrapPlan } from './jail.js';
import { buildWorkerEnv } from './env-policy.js';
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { attachStreamErrorHandlers } from './stream-utils.js';
import { createSecretScrubber, type SecretValue } from './secret-scrub.js';

// chassis: workspace-agent-launch-core.mjs:159 (DEFAULT_MAX_CAPTURE_BYTES, 1 MiB).
const DEFAULT_MAX_CAPTURE_BYTES = 1_048_576;
// chassis: workspace-agent-launch-core.mjs:161 (DEFAULT_MAX_STDERR_DETAIL_BYTES, 4 KiB).
const DEFAULT_MAX_STDERR_BYTES = 4_096;
// chassis: workspace-agent-launch-core.mjs:163 (DEFAULT_STREAM_DRAIN_TIMEOUT_MS).
const DEFAULT_STREAM_DRAIN_MS = 2_000;
// kb's own default (chassis leaves killTimeoutMs null/caller-set) — 30 min
// worker budget. The pipeline always passes its own effective watchdog bound
// (repo-config.ts's limits.json resolution), so this default only applies to
// a caller that invokes spawnIsolated directly (tests, or a future
// non-pipeline caller).
const DEFAULT_TIMEOUT_MS = 1_800_000;
// fd 0-2 are the child's own stdio; injected files start at fd 3 (jail.ts's buildBwrapPlan numbers them the same way).
const INJECTED_FILE_BASE_FD = 3;

export interface SpawnIsolatedOpts {
  /** Kill timer — SIGTERM the child after this many ms (chassis: workspace-agent-launch-core.mjs:638-658). Default 1_800_000 (30 min). 0 disables. */
  timeoutMs?: number;
  /** Stream-drain grace period after exit, before force-closing lingering stdout/stderr (chassis's SECOND clock — armStreamDrainTimer inside recordExit, workspace-agent-launch-core.mjs:478-560/522-541). Default 2_000. */
  streamDrainMs?: number;
  /** Bound on retained stdout bytes (head-capped: stop retaining past the cap, keep counting so `truncated` is accurate). Default 1_048_576 (1 MiB). */
  maxCaptureBytes?: number;
  /** When set, every stdout chunk is also streamed unbounded to this file as it arrives — the run's PRIMARY capture (the bounded in-memory `stdout` above is the FALLBACK), so long/compaction-heavy runs don't lose tail events like agent_end past the 1 MiB head cap. */
  stdoutLogPath?: string;
  /** Bound on retained stderr bytes (tail-capped: keeps the MOST RECENT bytes — the diagnostically useful end of a crash, not the start). Default 4_096 (4 KiB). */
  maxStderrBytes?: number;
  /**
   * Resolved credential values to scrub from every stdout/stderr byte before
   * it reaches capture or the stdout log. One scrubber per stream; each is
   * flushed on every finish path. Omitted means no rewriting at all.
   */
  secretValues?: ReadonlyArray<SecretValue>;
  /**
   * Stop signal. No longer
   * handed to Node's `spawn` — an abort there kills only the direct child,
   * with no group sweep and no observed exit. Instead, aborting while the
   * child runs starts the same kill-timer teardown a timeout uses, with
   * reason `stop` in place of `timeout`: with `groupTeardown` set, SIGTERM
   * to the group, SIGKILL after the grace, wait for the real exit; without
   * it, SIGTERM to the child and resolve at once. The result carries
   * `stopped: true` and `timedOut: false`. Whichever reason (timeout or
   * stop) starts the teardown first wins; the other is a no-op, so a result
   * is never both `timedOut` and `stopped`. A signal already aborted at the
   * call resolves at once with `stopped: true` and spawns nothing.
   */
  signal?: AbortSignal;
  /**
   * Ad-hoc content check for bwrap `--file` injection. The AUTHORITATIVE
   * source is `plan.injectedFiles` — `buildBwrapPlan` already baked the
   * matching `--file <fd> <dest>` tokens into `plan.bwrapArgs`, so this
   * wrapper wires pipes from the plan, not from here. If provided, it must
   * match `plan.injectedFiles` exactly (same dest, same order): a caller
   * that thinks it's injecting something the plan doesn't already encode is
   * a bug, not a runtime condition to silently paper over.
   */
  injectedFiles?: ReadonlyArray<{ content: string; dest: string }>;
  /** Which end of stdout to retain under `maxCaptureBytes`: `head` (default — the worker event stream's start) or `tail` (the end, where a test runner prints its verdict). */
  stdoutCapture?: 'head' | 'tail';
  /**
   * Group teardown (WK-0294, DEC-0047 A4.6). When set, the kill timer sends
   * SIGTERM to the child's whole process group (it is spawned `detached`, so
   * its pgid is its pid), waits up to `killGraceMs` for exit, then sends
   * SIGKILL to the group and waits up to `killGraceMs` again before
   * resolving. Unset keeps the original behavior: SIGTERM the child and
   * resolve at once.
   */
  groupTeardown?: { killGraceMs: number };
}

export interface SpawnResult {
  stdout: string;
  /** Echoes `opts.stdoutLogPath` when set — the file holds the full unbounded stdout capture; `stdout` above may be head-truncated. */
  stdoutLogPath?: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  truncated: boolean;
  timedOut: boolean;
  streamDrainTimedOut: boolean;
  /**
   * Set to `true` only when group teardown's own fallback timer
   * fired with no `exit` event ever observed (no SIGKILL reaped the process
   * within `groupTeardown.killGraceMs` of the second grace period) — the
   * worker's own exit was never confirmed, only bwrap's. Absent (never
   * `false`) everywhere else, including when this same fallback timer fires
   * after `exit` WAS seen but the stdout/stderr streams had not yet closed
   * (a confirmed exit, just a slow stream) — absence means the exit was
   * observed.
   */
  teardownExhausted?: boolean;
  /**
   * Set to `true` when `opts.signal` aborted — either before the child ever
   * spawned (nothing ran) or while it was running, via the same kill-timer
   * teardown a timeout uses, with reason `stop`. Absent (never `false`)
   * everywhere else, including a timeout kill, so `timedOut` and `stopped`
   * are never both true on the same result.
   */
  stopped?: boolean;
}

/** Bounded streaming accumulator — HEAD-capped: stop retaining once `cap` bytes are collected; `truncated` flags that more arrived. Mirrors chassis's createBoundedCapture (workspace-agent-launch-core.mjs:334-378), used there for both stdout and stderr. */
function boundedHeadCapture(cap: number) {
  const chunks: string[] = [];
  let retained = 0;
  let truncated = false;
  return {
    push(chunk: Buffer | string): void {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (str.length === 0) return;
      if (retained >= cap) {
        truncated = true;
        return;
      }
      const bytes = Buffer.from(str, 'utf8');
      const room = cap - retained;
      if (bytes.length > room) {
        // The chunk crosses the cap: keep only its first `room` bytes, ending on a UTF-8 character boundary.
        let end = room;
        while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
        chunks.push(bytes.subarray(0, end).toString('utf8'));
        retained = cap; // closed: nothing after the cut may be appended, even if a boundary step left room
        truncated = true;
        return;
      }
      chunks.push(str);
      retained += bytes.length;
      if (retained >= cap) truncated = true;
    },
    text: (): string => chunks.join(''),
    get truncated(): boolean {
      return truncated;
    },
  };
}

/**
 * Bounded streaming accumulator — TAIL-capped: keeps the LAST
 * `min(total, cap)` bytes of everything pushed, across chunk boundaries —
 * dropping whole chunks from the front only when the chunks behind them still
 * hold at least `cap` bytes, and otherwise cutting excess bytes off the start
 * of the oldest chunk, on a UTF-8 character boundary.
 * kb collapses chassis's two-stage stderr handling (full 1 MiB
 * capture + a separate 4 KiB tail slice via buildBoundedStderrDetail,
 * workspace-agent-launch-core.mjs:380-408, tail slicing at :393-397) into
 * one rolling buffer, since kb's `SpawnResult` surfaces a single bounded
 * `stderr` string rather than chassis's full-capture/detail-tail pair. Tail,
 * not head, because the useful part of a crash is usually at the end — a
 * deliberate divergence from `boundedHeadCapture`, flagged here rather than
 * blended in silently (kb standing rule: surface conflicting patterns,
 * don't average them).
 */
function boundedTailCapture(cap: number) {
  const chunks: string[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk: Buffer | string): void {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (str.length === 0) return;
      chunks.push(str);
      bytes += Buffer.byteLength(str, 'utf8');
      while (bytes > cap && chunks.length > 0) {
        truncated = true;
        // Bytes held by the chunks AFTER the oldest one. Enough to cover the cap
        // on their own: drop the oldest chunk whole. Otherwise cut the excess
        // bytes from the start of the oldest chunk (the single-chunk case is
        // this same cut with no chunk after it), moving the cut forward to the
        // next UTF-8 character boundary.
        let afterOldest = 0;
        for (let i = 1; i < chunks.length; i += 1) afterOldest += Buffer.byteLength(chunks[i] ?? '', 'utf8');
        if (afterOldest >= cap) {
          const dropped = chunks.shift();
          if (dropped !== undefined) bytes -= Buffer.byteLength(dropped, 'utf8');
          continue;
        }
        const oldest = Buffer.from(chunks[0] ?? '', 'utf8');
        // Keep enough of the oldest chunk to bring the total down to cap.
        let start = Math.max(0, oldest.length - (cap - afterOldest));
        while (start < oldest.length && ((oldest[start] ?? 0) & 0xc0) === 0x80) start += 1;
        chunks[0] = oldest.subarray(start).toString('utf8');
        bytes -= start;
      }
    },
    text: (): string => chunks.join(''),
    get truncated(): boolean {
      return truncated;
    },
  };
}

/**
 * Spawn a frozen `BwrapPlan` directly (no script, no shell) and collect its
 * output under bounded capture and a two-clock timeout. Never throws — spawn
 * failures (bwrap missing, OS-level spawn error, pre-start abort) return
 * `fail('BWRAP_SPAWN_FAILED', ...)`; everything else (any exit code, any
 * signal, a timeout) is a completed run and returns `ok(...)` — callers
 * interpret `exitCode`/`signal` themselves (chassis's
 * `deriveTerminalStatus`: `code === 0 && !signal` → succeeded,
 * `workspace-agent-launch-adapter-contract.mjs:896-899` — native Linux's
 * `.signal` field is authoritative, no `classifySignalExit`-style guessing
 * needed here).
 */
export async function spawnIsolated(
  plan: BwrapPlan,
  opts: SpawnIsolatedOpts = {},
): Promise<DispatchResult<SpawnResult>> {
  // Already aborted before this call ever ran bwrap: resolve at once,
  // spawning nothing (no log file, no process) — see opts.signal's doc.
  if (opts.signal?.aborted === true) {
    return ok({
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: null,
      truncated: false,
      timedOut: false,
      streamDrainTimedOut: false,
      stopped: true,
    });
  }

  if (opts.injectedFiles !== undefined) {
    const expected = plan.injectedFiles;
    const mismatch =
      opts.injectedFiles.length !== expected.length ||
      opts.injectedFiles.some((f, i) => f.dest !== expected[i]?.dest);
    if (mismatch) {
      return fail(
        'BWRAP_SPAWN_FAILED',
        'spawnIsolated opts.injectedFiles does not match plan.injectedFiles (dest + order) — rebuild the plan with jail.ts\'s buildBwrapPlan instead of overriding injected files at spawn time.',
        { optsInjectedFiles: opts.injectedFiles, planInjectedFiles: expected },
      );
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const streamDrainMs = opts.streamDrainMs ?? DEFAULT_STREAM_DRAIN_MS;
  const maxCaptureBytes = opts.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
  const maxStderrBytes = opts.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

  // stdio index === fd number in the child. fd 0 ignored (workers never read
  // stdin here), 1/2 piped for capture, then one 'pipe' per injected file at
  // fd 3, 4, 5, ... matching the fds buildBwrapPlan already baked into
  // plan.bwrapArgs's `--file <fd> <dest>` tokens.
  const stdio: Array<'ignore' | 'pipe'> = ['ignore', 'pipe', 'pipe'];
  for (let i = 0; i < plan.injectedFiles.length; i += 1) stdio.push('pipe');

  // WK-0297/WK-0298: the inherited layer MUST pass env-policy — bwrap's
  // default env passthrough hands the spawn env to the jailed child, so a raw
  // `...process.env` here leaks host secrets into every worker jail even when
  // the caller filtered `plan.env` (empirical capture 2026-11-09, WK-0297).
  // `buildWorkerEnv` mints only allowlisted names (PATH/HOME/USER/SHELL/TERM/
  // LANG/LC_*) and runs the deny-list over them; TMPDIR is pinned to the
  // jail's tmpfs /tmp so a host value pointing outside the mount set cannot
  // leak through (DEC-0047 A1). plan.env stays last: kb-built vars win.
  const env = {
    ...buildWorkerEnv({}),
    TMPDIR: '/tmp',
    ...plan.env,
  } as Record<string, string>;

  let child;
  try {
    child = spawn('bwrap', [...plan.bwrapArgs], {
      stdio,
      env,
      detached: true,
    });
  } catch (err) {
    return fail(
      'BWRAP_SPAWN_FAILED',
      `bwrap failed to spawn: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }

  // Feed each injected file's content to its matching pipe and close it —
  // bwrap's --file reads until EOF (captured behavior, jail.ts's
  // BwrapInjectedFile doc). child.stdio[n]'s declared type is a Readable |
  // Writable union (Node can't know direction for fds beyond 2); it's
  // actually a net.Socket here (writable from the parent) because every
  // extra slot above was requested as 'pipe' — verified directly against a
  // real spawn (2026-09-16, DEC-0009 capture-before-code).
  for (let i = 0; i < plan.injectedFiles.length; i += 1) {
    const injected = plan.injectedFiles[i];
    const pipe = child.stdio[INJECTED_FILE_BASE_FD + i] as NodeJS.WritableStream | null | undefined;
    if (!pipe || injected === undefined) {
      return fail(
        'BWRAP_SPAWN_FAILED',
        `bwrap spawned without the expected fd ${INJECTED_FILE_BASE_FD + i} pipe for injected file ${String(injected?.dest)}.`,
        { index: i },
      );
    }
    attachStreamErrorHandlers(pipe);
    pipe.end(injected.content, 'utf8');
  }

  const stdoutCapture = opts.stdoutCapture === 'tail' ? boundedTailCapture(maxCaptureBytes) : boundedHeadCapture(maxCaptureBytes);
  const stderrCapture = boundedTailCapture(maxStderrBytes);
  // One scrubber per stream; null when no value list was supplied, so the
  // default path never even allocates one.
  const stdoutScrubber = opts.secretValues !== undefined ? createSecretScrubber(opts.secretValues) : null;
  const stderrScrubber = opts.secretValues !== undefined ? createSecretScrubber(opts.secretValues) : null;
  // Set the moment the result settles so post-finish chunks cannot reach the
  // scrubbers or the log stream (the child may emit briefly after SIGTERM).
  let finished = false;
  const stdoutLogStream = opts.stdoutLogPath !== undefined ? createWriteStream(opts.stdoutLogPath) : null;
  // WriteStream 'error' is otherwise uncaught-exception fatal — a full disk or
  // permissions problem writing the log must not take down an in-flight run.
  stdoutLogStream?.on('error', (err) => {
    process.stderr.write(`[spawn-isolated] warning: failed to write ${opts.stdoutLogPath}: ${err.message}\n`);
  });
  attachStreamErrorHandlers(child.stdout, child.stderr);
  child.stdout?.on('data', (chunk: Buffer) => {
    if (finished) return;
    const out = stdoutScrubber === null ? chunk : stdoutScrubber.push(chunk);
    if (out.length === 0) return;
    stdoutCapture.push(out);
    stdoutLogStream?.write(out);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (finished) return;
    const out = stderrScrubber === null ? chunk : stderrScrubber.push(chunk);
    if (out.length === 0) return;
    stderrCapture.push(out);
  });

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stopped = false;
    let streamDrainTimedOut = false;
    let teardownExhausted = false;
    let teardownStarted = false;
    let killTimer: NodeJS.Timeout | null = null;
    let drainTimer: NodeJS.Timeout | null = null;
    let teardownTimer: NodeJS.Timeout | null = null;
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let pendingStreams = 2; // stdout + stderr

    const clearKillTimer = (): void => {
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const clearDrainTimer = (): void => {
      if (drainTimer !== null) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      finished = true;
      clearKillTimer();
      clearDrainTimer();
      if (opts.signal !== undefined) opts.signal.removeEventListener('abort', onAbort);
      if (teardownTimer !== null) {
        clearTimeout(teardownTimer);
        teardownTimer = null;
      }
      // Flush every still-held byte through its scrubber BEFORE the result is
      // composed, so a value ending exactly on the last chunk is caught and
      // the in-memory capture and the log both see the rewritten tail.
      if (stdoutScrubber !== null) {
        const tail = stdoutScrubber.flush();
        if (tail.length > 0) {
          stdoutCapture.push(tail);
          stdoutLogStream?.write(tail);
        }
      }
      if (stderrScrubber !== null) {
        const tail = stderrScrubber.flush();
        if (tail.length > 0) stderrCapture.push(tail);
      }
      const result = {
        stdout: stdoutCapture.text(),
        stdoutLogPath: opts.stdoutLogPath,
        stderr: stderrCapture.text(),
        exitCode: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? null,
        truncated: stdoutCapture.truncated || stderrCapture.truncated,
        timedOut,
        streamDrainTimedOut,
        ...(teardownExhausted ? { teardownExhausted: true as const } : {}),
        ...(stopped ? { stopped: true as const } : {}),
      };
      // The log stream ends HERE, after the tail flush, never on the child's
      // stdout 'close'. Resolve once that end is on disk (finish or, on a
      // write error, close) so no caller reads a half-written log.
      if (stdoutLogStream === null) {
        resolve(ok(result));
        return;
      }
      let streamSettled = false;
      const settleStream = (): void => {
        if (streamSettled) return;
        streamSettled = true;
        resolve(ok(result));
      };
      stdoutLogStream.end(settleStream);
      stdoutLogStream.once('close', settleStream);
    };

    // Second clock: armed once the child has exited, gives open stdout/
    // stderr streams streamDrainMs to close naturally (e.g. a grandchild
    // still holding the pipe open) before forcing the issue. Chassis:
    // armStreamDrainTimer inside recordExit (workspace-agent-launch-core.mjs
    // :478-560, timer body at :522-541).
    const armDrainTimer = (): void => {
      if (drainTimer !== null || pendingStreams <= 0 || streamDrainMs <= 0) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        streamDrainTimedOut = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, streamDrainMs);
      drainTimer.unref?.();
    };

    const onStreamClose = (): void => {
      pendingStreams -= 1;
      if (pendingStreams <= 0) {
        clearDrainTimer();
        if (exitInfo !== null) finish();
      }
    };
    child.stdout?.once('close', onStreamClose);
    child.stderr?.once('close', onStreamClose);

    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      clearKillTimer();
      // Group teardown after a timeout OR a stop: sweep any group member that outlived the leader.
      if ((timedOut || stopped) && opts.groupTeardown !== undefined && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // group already gone
        }
      }
      if (pendingStreams <= 0) finish();
      else armDrainTimer();
    });

    child.once('error', (err) => {
      // Spawn never got the process running at all (e.g. ENOENT — bwrap
      // missing from PATH — or an abort before start). Distinct from a
      // process that ran and exited badly, which is still an `ok(...)`
      // result above (wsl2.ts's own convention: only "never ran" is a
      // DispatchResult failure).
      clearKillTimer();
      clearDrainTimer();
      if (opts.signal !== undefined) opts.signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      finished = true;
      stdoutLogStream?.end();
      resolve(fail('BWRAP_SPAWN_FAILED', `bwrap process error: ${err.message}`, { message: err.message }));
    });

    // First clock: kill timer (chassis: workspace-agent-launch-core.mjs
    // :638-658). On fire, this is a HARD timeout bound — send SIGTERM and
    // resolve immediately rather than also waiting out streamDrainMs on top
    // (mirrors chassis's kill-timer, which synthesizes a terminal result
    // in the same callback instead of waiting for the real exit event).
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // group already gone
      }
    };
    const groupTeardown = opts.groupTeardown;

    // The kill-timer teardown, shared by a watchdog timeout and a stop
    // signal: whichever reason gets here first wins — the second call is a
    // no-op, so a result is never both `timedOut` and `stopped`, and no
    // second timer chain starts.
    const startTeardown = (reason: 'timeout' | 'stop'): void => {
      if (teardownStarted) return;
      teardownStarted = true;
      clearKillTimer();
      if (reason === 'timeout') timedOut = true;
      else stopped = true;
      if (groupTeardown !== undefined) {
        // Group teardown: the normal exit/stream-close path above still
        // settles the result; these timers only bound how long that may take.
        signalGroup('SIGTERM');
        teardownTimer = setTimeout(() => {
          signalGroup('SIGKILL');
          teardownTimer = setTimeout(() => {
            teardownTimer = null;
            // No `exit` event ever arrived — the worker's own exit was never
            // confirmed, only bwrap's (see SpawnResult.teardownExhausted's
            // doc). When `exitInfo` is already set, `exit` WAS seen and this
            // fallback is only closing out slow streams — a confirmed exit.
            if (exitInfo === null) teardownExhausted = true;
            exitInfo = exitInfo ?? { code: null, signal: null };
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish();
          }, groupTeardown.killGraceMs);
          teardownTimer.unref?.();
        }, groupTeardown.killGraceMs);
        teardownTimer.unref?.();
      } else {
        try {
          child.kill('SIGTERM');
        } catch {
          // already dead
        }
        exitInfo = exitInfo ?? { code: null, signal: null };
        clearDrainTimer();
        finish();
      }
    };

    const onAbort = (): void => {
      startTeardown('stop');
    };
    if (opts.signal !== undefined) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        killTimer = null;
        startTeardown('timeout');
      }, timeoutMs);
      killTimer.unref?.();
    }
  });
}
