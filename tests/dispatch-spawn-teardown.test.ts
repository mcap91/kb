/**
 * `spawnIsolated`'s `teardownExhausted` field distinguishes "no `exit` event
 * ever arrived" from "`exit` arrived, something else is just slow about
 * tearing down". Proving the "never arrives" branch needs a child that
 * survives a real SIGKILL forever — no real OS process can do that, so this
 * file mocks `node:child_process` on purpose, the same way
 * tests/dispatch-forwarder-start.test.ts does for its own single spawn call.
 * tests/dispatch-v2-spawn.test.ts runs real child processes by design (its
 * own header explains why — against guessing at a hand-rolled ChildProcess's
 * event ordering); the one case that file structurally cannot build is the
 * "never exits" one, which is why it lives here instead, in a file whose
 * whole point is to be the exception.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

interface FakeStream extends EventEmitter {
  destroy: () => void;
}

interface FakeChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: FakeStream;
  stderr: FakeStream;
  kill: (signal?: NodeJS.Signals) => boolean;
}

const spawnControl = vi.hoisted(() => ({ lastChild: null as unknown }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (..._args: unknown[]) => {
      const makeStream = (): FakeStream => {
        const stream = new EventEmitter() as FakeStream;
        stream.destroy = () => stream.emit('close');
        return stream;
      };
      const child = new EventEmitter() as FakeChild;
      // pid: undefined — the group-teardown signal paths (`signalGroup` in
      // spawn-isolated.ts) check `child.pid === undefined` and no-op, so this
      // fake never needs to survive a real OS signal.
      child.pid = undefined;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = makeStream();
      child.stderr = makeStream();
      child.kill = () => true;
      spawnControl.lastChild = child;
      return child as unknown as ChildProcess;
    },
  };
});

import { spawnIsolated } from '../packages/dispatch-core/src/spawn-isolated.js';
import type { BwrapPlan } from '../packages/dispatch-core/src/jail.js';

function getLastChild(): FakeChild {
  const child = spawnControl.lastChild as FakeChild | null;
  if (child === null) throw new Error('spawn was not called yet');
  return child;
}

/** `spawnIsolated` only reads `bwrapArgs`/`injectedFiles`/`env` off the plan; the rest is provenance this file never inspects. */
const fakePlan: BwrapPlan = {
  bwrapArgs: ['--dummy'],
  mounts: [],
  injectedFiles: [],
  symlinks: [],
  env: {},
  cwd: '/tmp',
  command: ['worker'],
};

describe('spawnIsolated — teardownExhausted', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    spawnControl.lastChild = null;
  });

  it('a child whose exit event never fires resolves ok with timedOut and teardownExhausted both true', async () => {
    const result = await spawnIsolated(fakePlan, {
      timeoutMs: 20,
      groupTeardown: { killGraceMs: 20 },
    });
    // The fake child never emits 'exit' or 'close' on its own — only the
    // group-teardown fallback timer (SIGTERM wait + SIGKILL wait, each
    // killGraceMs) can settle this promise.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.timedOut).toBe(true);
    expect(result.data.teardownExhausted).toBe(true);
    expect(result.data.exitCode).toBeNull();
    expect(result.data.signal).toBeNull();
  });

  it('a child that emits exit (and closes its streams) after SIGTERM resolves without teardownExhausted', async () => {
    const resultPromise = spawnIsolated(fakePlan, {
      timeoutMs: 20,
      groupTeardown: { killGraceMs: 500 },
    });
    const child = getLastChild();
    setTimeout(() => {
      child.stdout.emit('close');
      child.stderr.emit('close');
      child.emit('exit', null, 'SIGTERM');
    }, 40);
    const result = await resultPromise;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.timedOut).toBe(true);
    expect(result.data.teardownExhausted).toBeUndefined();
    expect(result.data.signal).toBe('SIGTERM');
  });

  it('a child that emits exit but never closes its streams resolves through the group-teardown fallback without teardownExhausted', async () => {
    const resultPromise = spawnIsolated(fakePlan, {
      timeoutMs: 20,
      groupTeardown: { killGraceMs: 50 },
      streamDrainMs: 5000,
    });
    const child = getLastChild();
    // `exit` fires early (right as the SIGTERM phase starts) but the streams
    // never close. The group-teardown fallback (~2*killGraceMs out) reaches
    // this well before the much longer stream-drain timer would, so it is
    // the timer that calls finish() — exitInfo is already set by the time it
    // runs, so teardownExhausted stays unset (Read First: "the exit handler
    // does not clear it").
    setTimeout(() => {
      child.emit('exit', null, 'SIGTERM');
    }, 25);
    const result = await resultPromise;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.timedOut).toBe(true);
    expect(result.data.teardownExhausted).toBeUndefined();
    expect(result.data.signal).toBe('SIGTERM');
  });
});

describe('spawnIsolated — stop signal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    spawnControl.lastChild = null;
  });

  it('an aborted signal with no exit event resolves through the group-teardown fallback with stopped and teardownExhausted both true', async () => {
    const controller = new AbortController();
    const resultPromise = spawnIsolated(fakePlan, {
      timeoutMs: 0,
      groupTeardown: { killGraceMs: 50 },
      signal: controller.signal,
    });
    // The fake child never emits 'exit' or 'close' on its own, and there is
    // no kill timer (timeoutMs: 0) — only the aborted signal's own
    // group-teardown fallback (SIGTERM wait + SIGKILL wait, each
    // killGraceMs) can settle this promise.
    getLastChild();
    setTimeout(() => controller.abort(), 10);
    const result = await resultPromise;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.stopped).toBe(true);
    expect(result.data.timedOut).toBe(false);
    expect(result.data.teardownExhausted).toBe(true);
    expect(result.data.exitCode).toBeNull();
    expect(result.data.signal).toBeNull();
  });

  it('a kill timer that fires first wins over a signal aborted during its teardown: timedOut, not stopped', async () => {
    const controller = new AbortController();
    const resultPromise = spawnIsolated(fakePlan, {
      timeoutMs: 50,
      groupTeardown: { killGraceMs: 200 },
      signal: controller.signal,
    });
    getLastChild();
    // The kill timer's own teardown (reason 'timeout') starts first and wins;
    // the abort firing partway through it is a no-op — no second timer chain,
    // and the result is never both timedOut and stopped.
    setTimeout(() => controller.abort(), 100);
    const result = await resultPromise;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.timedOut).toBe(true);
    expect(result.data.stopped).toBeUndefined();
  });
});
