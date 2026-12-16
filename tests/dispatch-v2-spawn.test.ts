/**
 * PLN-0004 D6 Phase 3 — spawnIsolated unit tests (spawn-isolated.ts).
 *
 * `spawn('bwrap', ...)`'s binary name is hardcoded, so there is no dependency
 * injection seam to swap it out. Rather than `vi.mock('node:child_process')`
 * — a hand-rolled EventEmitter/stream fake would invent the shape of a real
 * ChildProcess (event ordering, the writable-stream semantics of stdio slots
 * above fd 2, real pipe-close timing) that this repo's evidence rule (DEC-0009)
 * says not to guess at — every test below runs a REAL child process against a
 * fake `bwrap` script placed first on `PATH` via `plan.env` (mirrors
 * dispatch-spawn.test.ts's real-executable pattern). Confirmed against the
 * real implementation before writing assertions: dash/bash both defer trap
 * execution while blocked in a foreground `sleep`, so the kill-timer test
 * uses `exec sleep N` (process-image replacement, default SIGTERM
 * disposition) instead of a trap handler.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { spawnIsolated } from '../packages/dispatch-core/src/spawn-isolated.js';
import { buildBwrapPlan, type BwrapPlan } from '../packages/dispatch-core/src/jail.js';

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'spawn-isolated-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

/** Writes a fake `bwrap` executable into `workDir`, standing in for the real binary. */
async function installFakeBwrap(scriptBody: string): Promise<void> {
  const bwrapPath = join(workDir, 'bwrap');
  await writeFile(bwrapPath, scriptBody, 'utf8');
  await chmod(bwrapPath, 0o755);
}

/** `workDir` first so `spawn('bwrap', ...)` resolves to the fake; real coreutils after, for the script bodies that shell out to `sleep`/`head`/`tr`. */
function pathWithFakeBwrapFirst(): string {
  return `${workDir}:/usr/bin:/bin`;
}

function planWithFakeBwrap(
  env: Record<string, string> = {},
  injectedFiles?: ReadonlyArray<{ content: string; dest: string }>,
): BwrapPlan {
  return buildBwrapPlan({
    clonePath: '/tmp/test-clone',
    command: ['worker'],
    env: { PATH: pathWithFakeBwrapFirst(), ...env },
    injectedFiles,
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start >= timeoutMs) return predicate();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return true;
}

describe.skipIf(process.platform === 'win32')('spawnIsolated (D6 Phase 3)', () => {
  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  describe('a worker that exits 0', () => {
    it('reports a fully clean result, so callers can trust ok() without extra checks', async () => {
      await installFakeBwrap('#!/bin/sh\nexit 0\n');
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Non-zero exit — still ok(), never a fail()
  // ---------------------------------------------------------------------------

  describe('a worker that exits non-zero', () => {
    it('is still ok() carrying the exit code — only a failure to spawn bwrap itself is a fail()', async () => {
      await installFakeBwrap('#!/bin/sh\nexit 7\n');
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.exitCode).toBe(7);
      expect(result.data.signal).toBeNull();
      expect(result.data.timedOut).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Kill-timer timeout
  // ---------------------------------------------------------------------------

  describe('a worker that outlives timeoutMs', () => {
    it('flags timedOut and actually delivers SIGTERM to the real process', async () => {
      // `exec` replaces the shell's own process image with `sleep`, so the PID
      // Node tracks IS `sleep` — its default SIGTERM disposition (terminate)
      // applies directly, with no shell/trap indirection in the way.
      await installFakeBwrap('#!/bin/sh\necho $$ > "$PIDFILE"\nexec sleep 10\n');
      const pidFile = join(workDir, 'pid');

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile }), { timeoutMs: 150 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The kill timer fires-and-forgets: it calls child.kill() and resolves
      // immediately rather than waiting for the real exit event, so exitCode
      // and signal are synthesized as null, not backfilled from the OS.
      expect(result.data.timedOut).toBe(true);
      expect(result.data.exitCode).toBeNull();
      expect(result.data.signal).toBeNull();

      const pidWritten = await waitUntil(() => existsSync(pidFile), 500);
      expect(pidWritten).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());

      const died = await waitUntil(() => !isProcessAlive(pid), 1000);
      expect(died).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Group teardown (WK-0294, DEC-0047 A4.6)
  // ---------------------------------------------------------------------------

  describe('groupTeardown on a timeout', () => {
    const planted: number[] = [];

    afterEach(() => {
      for (const pid of planted.splice(0)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already reaped
        }
      }
    });

    // Why: a jail whose leader and descendant both ignore SIGTERM must still be gone when the runner returns —
    // the default fire-and-forget SIGTERM leaves both alive.
    it('escalates to SIGKILL on the whole process group and waits for the real exit', async () => {
      const pidFile = join(workDir, 'pid');
      const childPidFile = join(workDir, 'child-pid');
      await installFakeBwrap(
        [
          '#!/bin/sh',
          "trap '' TERM",
          "( trap '' TERM; while :; do sleep 0.05; done ) &",
          'echo $! > "$CHILDPID"',
          'echo $$ > "$PIDFILE"',
          'while :; do sleep 0.05; done',
          '',
        ].join('\n'),
      );

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile, CHILDPID: childPidFile }), {
        timeoutMs: 300,
        groupTeardown: { killGraceMs: 300 },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      planted.push(pid, childPid);
      expect(result.data.timedOut).toBe(true);
      // Waited for the real exit: the leader died of the forced kill, not a synthesized null.
      expect(result.data.signal).toBe('SIGKILL');
      expect(isProcessAlive(pid)).toBe(false);
      // The orphaned descendant is reparented and reaped by init; allow that reap only a short window.
      expect(await waitUntil(() => !isProcessAlive(childPid), 300)).toBe(true);
    });

    // A confirmed real exit (the SIGKILL `exit` event, not the
    // inner teardown timer's fallback) must never carry teardownExhausted —
    // that field means "no exit event arrived at all", not "the kill escalated".
    it('a confirmed real-exit SIGKILL kill carries no teardownExhausted, and the stdout log holds the line printed before the kill', async () => {
      const pidFile = join(workDir, 'pid');
      const stdoutLogPath = join(workDir, 'stdout.log');
      await installFakeBwrap(
        [
          '#!/bin/sh',
          "trap '' TERM",
          'echo one-line-before-kill',
          'echo $$ > "$PIDFILE"',
          'while :; do sleep 0.05; done',
          '',
        ].join('\n'),
      );

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile }), {
        timeoutMs: 300,
        groupTeardown: { killGraceMs: 300 },
        stdoutLogPath,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      planted.push(pid);
      expect(result.data.timedOut).toBe(true);
      expect(result.data.teardownExhausted).toBeUndefined();
      expect(readFileSync(stdoutLogPath, 'utf8')).toContain('one-line-before-kill');
    });
  });

  // ---------------------------------------------------------------------------
  // Stop signal — an aborted signal runs the same kill-timer teardown a
  // watchdog timeout uses, with reason `stop` instead of `timeout`.
  // ---------------------------------------------------------------------------

  describe('stop signal', () => {
    const planted: number[] = [];

    afterEach(() => {
      for (const pid of planted.splice(0)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already reaped
        }
      }
    });

    it('stops a SIGTERM-ignoring worker via group teardown, reports stopped (not timedOut), and flushes the log', async () => {
      const pidFile = join(workDir, 'pid');
      const stdoutLogPath = join(workDir, 'stdout.log');
      await installFakeBwrap(
        [
          '#!/bin/sh',
          "trap '' TERM",
          'echo one-line-before-stop',
          'echo $$ > "$PIDFILE"',
          'while :; do sleep 0.05; done',
          '',
        ].join('\n'),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile }), {
        timeoutMs: 5000,
        groupTeardown: { killGraceMs: 300 },
        stdoutLogPath,
        signal: controller.signal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      planted.push(pid);
      expect(result.data.stopped).toBe(true);
      expect(result.data.timedOut).toBe(false);
      expect(isProcessAlive(pid)).toBe(false);
      expect(readFileSync(stdoutLogPath, 'utf8')).toContain('one-line-before-stop');
    });

    it('resolves stopped at once and never runs bwrap when the signal is already aborted at the call', async () => {
      const pidFile = join(workDir, 'pid');
      await installFakeBwrap('#!/bin/sh\necho $$ > "$PIDFILE"\nexec sleep 10\n');
      const controller = new AbortController();
      controller.abort();

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile }), {
        timeoutMs: 5000,
        signal: controller.signal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.stopped).toBe(true);
      expect(result.data.timedOut).toBe(false);
      expect(existsSync(pidFile)).toBe(false);
    });

    // Why: the post-exit group sweep must run for a stop, not only a timeout — a leader that
    // dies at once on SIGTERM still leaves behind a SIGTERM-ignoring group member otherwise.
    it('sweeps a background group member that outlives the leader on a stop, not only on a timeout', async () => {
      const pidFile = join(workDir, 'pid');
      const childPidFile = join(workDir, 'child-pid');
      await installFakeBwrap(
        [
          '#!/bin/sh',
          "sh -c 'trap \"\" TERM; exec sleep 30' >/dev/null 2>&1 &",
          'echo $! > "$CHILDPID"',
          'echo $$ > "$PIDFILE"',
          'while :; do sleep 0.05; done',
          '',
        ].join('\n'),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);

      const result = await spawnIsolated(planWithFakeBwrap({ PIDFILE: pidFile, CHILDPID: childPidFile }), {
        timeoutMs: 5000,
        groupTeardown: { killGraceMs: 300 },
        signal: controller.signal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      const childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      planted.push(pid, childPid);
      expect(result.data.stopped).toBe(true);
      expect(result.data.timedOut).toBe(false);
      expect(isProcessAlive(pid)).toBe(false);
      expect(await waitUntil(() => !isProcessAlive(childPid), 300)).toBe(true);
    });
  });

  describe('source comments', () => {
    it('the kill-timer teardown comment names no record id or spec cross-reference', () => {
      const source = readFileSync(
        join(__dirname, '..', 'packages', 'dispatch-core', 'src', 'spawn-isolated.ts'),
        'utf8',
      );
      const marker = 'const groupTeardown = opts.groupTeardown;';
      const markerIdx = source.indexOf(marker);
      expect(markerIdx).toBeGreaterThan(-1);
      const declIdx = source.indexOf("const startTeardown = (reason: 'timeout' | 'stop'): void => {");
      expect(declIdx).toBeGreaterThan(markerIdx);
      const comment = source.slice(markerIdx + marker.length, declIdx);
      expect(comment).not.toMatch(/\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d+|\bslice s\d|\brow \d+|\bruling/);
    });
  });

  // ---------------------------------------------------------------------------
  // Stream-drain timeout
  // ---------------------------------------------------------------------------

  describe('a worker whose grandchild keeps stdout/stderr open past exit', () => {
    it('flags streamDrainTimedOut once streamDrainMs elapses after the real exit event', async () => {
      // Double-fork: the backgrounded `sleep` is orphaned and reparented once
      // the immediate child exits, but it still holds a duplicate of the
      // stdout/stderr pipe fds — Node's streams see no 'close' until it does.
      await installFakeBwrap('#!/bin/sh\n( sleep 2 & )\nexit 0\n');
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000, streamDrainMs: 100 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.streamDrainTimedOut).toBe(true);
      expect(result.data.exitCode).toBe(0);
      expect(result.data.timedOut).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Bounded stdout capture — 1 MiB head-cap
  // ---------------------------------------------------------------------------

  describe('a worker whose stdout exceeds maxCaptureBytes', () => {
    it('retains the head and drops the tail, flagging truncated', async () => {
      const headMarker = 'HEAD_MARKER_STDOUT_BEGIN';
      const tailMarker = 'TAIL_MARKER_STDOUT_END';
      const fillerBytes = 1_600_000; // well past the 1 MiB cap and past pipe-buffer size, so the OS is forced to deliver it as many chunks (required for the cap's chunk-granular truncation to actually bite)
      await installFakeBwrap(`#!/bin/sh
printf '${headMarker}'
head -c ${fillerBytes} /dev/zero | tr '\\0' 'A'
printf '${tailMarker}'
`);
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000, maxCaptureBytes: 1_048_576 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.truncated).toBe(true);
      expect(result.data.stdout.startsWith(headMarker)).toBe(true);
      expect(result.data.stdout.includes(tailMarker)).toBe(false);
      const retainedBytes = Buffer.byteLength(result.data.stdout, 'utf8');
      expect(retainedBytes).toBeGreaterThanOrEqual(1_048_576);
      expect(retainedBytes).toBeLessThan(fillerBytes);
    });

    // Why: same class as review F2 — a head cap is a bound; one write larger than the cap must not slip through whole.
    it('bounds a single chunk larger than the cap to its first cap bytes (head mode)', async () => {
      const cap = 16_384;
      const headMarker = 'HEAD_MARKER_SINGLE_WRITE_BEGIN';
      // One 64 KiB write() — node reads a pipe in 64 KiB chunks, so the capture sees a chunk far larger than the cap.
      await installFakeBwrap(`#!${process.execPath}
process.stdout.write('${headMarker}' + 'A'.repeat(65_536 - ${headMarker.length}));
`);
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000, maxCaptureBytes: cap });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.truncated).toBe(true);
      expect(result.data.stdout.startsWith(headMarker)).toBe(true);
      expect(Buffer.byteLength(result.data.stdout, 'utf8')).toBe(cap);
    });
  });

  // ---------------------------------------------------------------------------
  // Bounded stderr capture — 4 KiB tail-cap
  // ---------------------------------------------------------------------------

  describe('a worker whose stderr exceeds maxStderrBytes', () => {
    it('retains the END and drops the start — the diagnostically useful part of a crash', async () => {
      const headMarker = 'HEAD_MARKER_STDERR_BEGIN';
      const tailMarker = 'TAIL_MARKER_STDERR_END';
      const fillerBytes = 400_000; // >> pipe-buffer size, forcing multiple chunks so the tail-cap actually evicts the earliest ones
      await installFakeBwrap(`#!/bin/sh
printf '${headMarker}' 1>&2
head -c ${fillerBytes} /dev/zero | tr '\\0' 'B' 1>&2
printf '${tailMarker}' 1>&2
`);
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000, maxStderrBytes: 4_096 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.truncated).toBe(true);
      expect(result.data.stderr.includes(headMarker)).toBe(false);
      expect(result.data.stderr.endsWith(tailMarker)).toBe(true);
      expect(Buffer.byteLength(result.data.stderr, 'utf8')).toBeLessThan(fillerBytes);
    });

    // Why: WK-0294 review F2 — a tail cap is a bound; one write larger than the cap must not slip through whole.
    it('bounds a single chunk larger than the cap to its last cap bytes (tail mode)', async () => {
      const cap = 16_384;
      const tailMarker = 'TAIL_MARKER_SINGLE_WRITE_END';
      // One 64 KiB write() — node reads a pipe in 64 KiB chunks, so the capture sees a chunk far larger than the cap.
      await installFakeBwrap(`#!${process.execPath}
process.stdout.write('A'.repeat(65_536 - ${tailMarker.length}) + '${tailMarker}');
`);
      const result = await spawnIsolated(planWithFakeBwrap(), { timeoutMs: 5000, maxCaptureBytes: cap, stdoutCapture: 'tail' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.truncated).toBe(true);
      expect(result.data.stdout.endsWith(tailMarker)).toBe(true);
      expect(Buffer.byteLength(result.data.stdout, 'utf8')).toBe(cap);
    });
  });

  // ---------------------------------------------------------------------------
  // Tail capture across chunks: a large write followed later by a short one
  // must still leave the last min(total, cap) bytes of the whole stream.
  // ---------------------------------------------------------------------------

  describe('a tail capture split across chunks keeps the last cap bytes', () => {
    it('keeps the last 16,384 bytes of a large write plus a later short line (stdout tail mode)', async () => {
      const fillerBytes = 20_000;
      // A marker line of exactly 220 ASCII bytes including its newline.
      const marker = 'TAIL_MARKER_STDOUT_CROSS_CHUNK'.padEnd(219, '-').concat('\n');
      // One 20,000-byte write, then a 500 ms gap so the pipe delivers the two writes apart.
      await installFakeBwrap(`#!${process.execPath}
process.stdout.write('A'.repeat(${fillerBytes}));
setTimeout(() => {
  process.stdout.write(${JSON.stringify(marker)});
  process.exit(0);
}, 500);
`);

      const result = await spawnIsolated(planWithFakeBwrap(), {
        timeoutMs: 5000,
        maxCaptureBytes: 16_384,
        stdoutCapture: 'tail',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Exactly the last cap bytes of the stream: whatever the writes were chunked into.
      expect(Buffer.byteLength(result.data.stdout, 'utf8')).toBe(16_384);
      expect(result.data.stdout.endsWith(marker)).toBe(true);
      expect(result.data.truncated).toBe(true);
    });

    it('ends on a UTF-8 character boundary when the cut falls inside a multi-byte character (stdout tail mode)', async () => {
      // '€' is a 3-byte character: 6,667 of them are 20,001 bytes.
      const marker = 'TAIL_MARKER_MULTIBYTE_CUT'.padEnd(220, '-').concat('\n'); // exactly 221 bytes with its newline
      await installFakeBwrap(`#!${process.execPath}
process.stdout.write('€'.repeat(6667));
setTimeout(() => {
  process.stdout.write(${JSON.stringify(marker)});
  process.exit(0);
}, 500);
`);

      const result = await spawnIsolated(planWithFakeBwrap(), {
        timeoutMs: 5000,
        maxCaptureBytes: 16_384,
        stdoutCapture: 'tail',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The cut lands inside a character (whether the two writes arrive apart or together),
      // so at most 3 bytes are lost to the boundary step: 16,382 to 16,384 bytes.
      const bytes = Buffer.from(result.data.stdout, 'utf8');
      expect(bytes.length).toBeLessThanOrEqual(16_384);
      expect(bytes.length).toBeGreaterThanOrEqual(16_382);
      expect(result.data.stdout.endsWith(marker)).toBe(true);
      // The first byte is never a continuation byte (0x80-0xBF).
      const first = bytes[0] ?? 0;
      expect(first < 0x80 || first >= 0xc0).toBe(true);
    });

    it('keeps the last 16,384 bytes of a large write plus a later short line (stderr)', async () => {
      const fillerBytes = 20_000;
      // A marker line of exactly 220 ASCII bytes including its newline.
      const marker = 'TAIL_MARKER_STDERR_CROSS_CHUNK'.padEnd(219, '-').concat('\n');
      // One 20,000-byte write, then a 500 ms gap so the pipe delivers the two writes apart.
      await installFakeBwrap(`#!${process.execPath}
process.stderr.write('B'.repeat(${fillerBytes}));
setTimeout(() => {
  process.stderr.write(${JSON.stringify(marker)});
  process.exit(0);
}, 500);
`);

      const result = await spawnIsolated(planWithFakeBwrap(), {
        timeoutMs: 5000,
        maxStderrBytes: 16_384,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Exactly the last cap bytes of the stream: whatever the writes were chunked into.
      expect(Buffer.byteLength(result.data.stderr, 'utf8')).toBe(16_384);
      expect(result.data.stderr.endsWith(marker)).toBe(true);
      expect(result.data.truncated).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // injectedFiles fd wiring
  // ---------------------------------------------------------------------------

  describe('a plan with injectedFiles', () => {
    it('pipes the content to the matching fd (3, matching buildBwrapPlan\'s numbering)', async () => {
      await installFakeBwrap('#!/bin/sh\ncat <&3\n');
      const plan = planWithFakeBwrap({}, [{ content: 'hello-from-fd3', dest: '/tmp/test-clone/models.json' }]);
      const result = await spawnIsolated(plan, { timeoutMs: 5000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.stdout).toBe('hello-from-fd3');
      expect(result.data.exitCode).toBe(0);
    });

    it('preserves declaration order across multiple files (fd 3, then fd 4)', async () => {
      await installFakeBwrap(`#!/bin/sh
cat <&3
printf '|'
cat <&4
`);
      const plan = planWithFakeBwrap({}, [
        { content: 'first', dest: '/tmp/test-clone/a.json' },
        { content: 'second', dest: '/tmp/test-clone/b.json' },
      ]);
      const result = await spawnIsolated(plan, { timeoutMs: 5000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.stdout).toBe('first|second');
    });

    it('fails fast with BWRAP_SPAWN_FAILED when opts.injectedFiles disagrees with the plan, instead of silently spawning with the wrong pipes', async () => {
      const plan = buildBwrapPlan({
        clonePath: '/tmp/test-clone',
        command: ['worker'],
        injectedFiles: [{ content: 'x', dest: '/tmp/test-clone/a.json' }],
      });

      const result = await spawnIsolated(plan, {
        injectedFiles: [{ content: 'x', dest: '/tmp/test-clone/WRONG.json' }],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BWRAP_SPAWN_FAILED');
    });
  });

  // ---------------------------------------------------------------------------
  // Missing bwrap binary
  // ---------------------------------------------------------------------------

  describe('bwrap missing from PATH', () => {
    it('returns fail(BWRAP_SPAWN_FAILED) instead of throwing', async () => {
      const emptyBinDir = join(workDir, 'no-bwrap-here');
      await mkdir(emptyBinDir);
      const plan = buildBwrapPlan({
        clonePath: '/tmp/test-clone',
        command: ['worker'],
        env: { PATH: emptyBinDir },
      });

      const result = await spawnIsolated(plan, { timeoutMs: 5000 });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BWRAP_SPAWN_FAILED');
      expect(result.message).toContain('bwrap');
    });
  });

  // ---------------------------------------------------------------------------
  // WK-0297 — env-policy enforcement at the spawn boundary. bwrap's default
  // env passthrough hands the spawn env to the jailed child, so whatever
  // reaches the fake bwrap here is what a real worker would see.
  // ---------------------------------------------------------------------------

  describe('host env filtering (WK-0297)', () => {
    it('drops secret-shaped host vars, keeps planned vars, and pins TMPDIR to /tmp', async () => {
      await installFakeBwrap('#!/bin/sh\nenv\n');
      process.env.KB_TEST_PLANTED_TOKEN = 'leaked-secret';
      process.env.KB_TEST_HARMLESS_VAR = 'harmless';
      try {
        const result = await spawnIsolated(
          planWithFakeBwrap({ PLANNED_VAR: 'planned-ok' }),
          { timeoutMs: 5000 },
        );

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const lines = result.data.stdout.split('\n');
        expect(lines).not.toContain('KB_TEST_PLANTED_TOKEN=leaked-secret');
        // WK-0298: an unlisted host var never reaches the jail, harmless or not.
        expect(lines).not.toContain('KB_TEST_HARMLESS_VAR=harmless');
        expect(lines).toContain('PLANNED_VAR=planned-ok');
        expect(lines).toContain('TMPDIR=/tmp');
      } finally {
        delete process.env.KB_TEST_PLANTED_TOKEN;
        delete process.env.KB_TEST_HARMLESS_VAR;
      }
    });

    it('mints the host layer from the allowlist: an unrecognized-name secret is absent, HOME survives, plan.env wins (WK-0298)', async () => {
      await installFakeBwrap('#!/bin/sh\nenv\n');
      const hostHome = process.env.HOME;
      expect(hostHome).toBeDefined();
      process.env.KB_TEST_DATABASE_URL = 'postgres://admin:hunter2@db.internal/prod';
      try {
        const result = await spawnIsolated(
          planWithFakeBwrap({ PLANNED_VAR: 'planned-ok' }),
          { timeoutMs: 5000 },
        );

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const lines = result.data.stdout.split('\n');
        expect(result.data.stdout).not.toContain('KB_TEST_DATABASE_URL');
        expect(result.data.stdout).not.toContain('hunter2');
        expect(lines).toContain(`HOME=${hostHome}`);
        // plan.env's PATH (fake bwrap first) overrides the minted host PATH.
        expect(lines).toContain(`PATH=${pathWithFakeBwrapFirst()}`);
        expect(lines).toContain('PLANNED_VAR=planned-ok');
        expect(lines).toContain('TMPDIR=/tmp');
      } finally {
        delete process.env.KB_TEST_DATABASE_URL;
      }
    });

    it('lets plan.env override the pinned TMPDIR, since plan.env is kb-built', async () => {
      await installFakeBwrap('#!/bin/sh\nenv\n');
      const result = await spawnIsolated(
        planWithFakeBwrap({ TMPDIR: '/tmp/custom' }),
        { timeoutMs: 5000 },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.stdout.split('\n')).toContain('TMPDIR=/tmp/custom');
    });
  });
});
