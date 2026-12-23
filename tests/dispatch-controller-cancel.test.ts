/**
 * SIGTERM cancel handler — unit tests for `installCancelHandler`
 * (dispatch-controller-entry.ts).
 *
 * No real signal is sent, and `main()` never runs: `recordingDeps` builds a
 * real `createCancelHandleSlot()` holding a recording `CancelHandle` whose
 * `latch()` returns whatever phase the test chooses — the handler is
 * exercised purely through `CancelHandlerDeps`. `vi.useFakeTimers` bounds
 * the "never resolves" cases. The handler is pure orchestration — latch,
 * (conditionally) signal the own group, mark cancelled, stop the heartbeat,
 * flush writes, run the bounded cleanup (by phase: either bounded at
 * `CANCEL_CLEANUP_TIMEOUT_MS` or behind a bounded `pipelineSettled` at
 * `CANCEL_SALVAGE_TIMEOUT_MS`), write the cancelled state, flush again, exit
 * 143 — so these tests pin the order per phase and the failure paths (a
 * throwing latch, a never-resolving/rejecting cleanup, a repeated call).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CANCEL_CLEANUP_TIMEOUT_MS,
  CANCEL_SALVAGE_TIMEOUT_MS,
  createCancelHandleSlot,
  installCancelHandler,
  resolveCancelledKeptClone,
  signalOwnGroup,
  type CancelHandlerDeps,
  type CancelHandleSlot,
} from '../packages/dispatch-core/src/dispatch-controller-entry.js';
import { FORWARDER_EXIT_TIMEOUT_MS, SALVAGE_BUDGET_MS, type CancelCleanupReport, type CancelHandle, type CancelPhase } from '../packages/dispatch-core/src/pipeline.js';

interface Recorder {
  order: string[];
  exitCode: number | undefined;
  logs: string[];
  writeCancelledReports: Array<CancelCleanupReport | undefined>;
}

function makeRecordingHandle(
  record: Recorder,
  opts: {
    phase: CancelPhase;
    cleanup?: () => Promise<CancelCleanupReport>;
    latchThrows?: boolean;
  },
): CancelHandle {
  return {
    latch(): CancelPhase {
      record.order.push('latch');
      if (opts.latchThrows) throw new Error('latch exploded');
      return opts.phase;
    },
    cleanup(): Promise<CancelCleanupReport> {
      record.order.push('cleanup');
      return (opts.cleanup ?? (async () => ({})))();
    },
  };
}

function recordingDeps(
  overrides: {
    phase?: CancelPhase;
    hasHandleAtStart?: boolean;
    cleanup?: () => Promise<CancelCleanupReport>;
    latchThrows?: boolean;
    signalOwnGroupThrows?: boolean;
    pipelineSettled?: () => Promise<void>;
    flushWrites?: () => Promise<void>;
  } = {},
): { deps: CancelHandlerDeps; record: Recorder; slot: CancelHandleSlot } {
  const record: Recorder = { order: [], exitCode: undefined, logs: [], writeCancelledReports: [] };
  const slot = createCancelHandleSlot();
  if (overrides.hasHandleAtStart !== false) {
    slot.register(
      makeRecordingHandle(record, {
        phase: overrides.phase ?? 'done',
        cleanup: overrides.cleanup,
        latchThrows: overrides.latchThrows,
      }),
    );
  }
  const deps: CancelHandlerDeps = {
    handles: slot,
    signalOwnGroup: () => {
      record.order.push('signalOwnGroup');
      if (overrides.signalOwnGroupThrows) throw new Error('signal exploded');
    },
    stopHeartbeat: () => record.order.push('stopHeartbeat'),
    markCancelled: () => record.order.push('markCancelled'),
    flushWrites:
      overrides.flushWrites ??
      (async () => {
        record.order.push('flushWrites');
      }),
    pipelineSettled:
      overrides.pipelineSettled ??
      (async () => {
        record.order.push('pipelineSettled');
      }),
    writeCancelled: (report) => {
      record.order.push('writeCancelled');
      record.writeCancelledReports.push(report);
    },
    exit: (code) => {
      record.order.push('exit');
      record.exitCode = code;
    },
    log: (line) => record.logs.push(line),
  };
  return { deps, record, slot };
}

describe('installCancelHandler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('phase running: runs the deps in step order, exits 143, and writeCancelled receives the cleanup report', async () => {
    const report: CancelCleanupReport = { salvage_status: 'saved', kept_commit: 'deadbeef0201' };
    const { deps, record } = recordingDeps({ phase: 'running', cleanup: async () => report });
    await installCancelHandler(deps)();
    expect(record.order).toEqual([
      'latch',
      'signalOwnGroup',
      'markCancelled',
      'stopHeartbeat',
      'flushWrites',
      'pipelineSettled',
      'cleanup',
      'writeCancelled',
      'flushWrites',
      'exit',
    ]);
    expect(record.exitCode).toBe(143);
    expect(record.writeCancelledReports).toEqual([report]);
  });

  it('phase done: runs the deps in step order, exits 143, and never calls pipelineSettled', async () => {
    const { deps, record } = recordingDeps({ phase: 'done' });
    await installCancelHandler(deps)();
    expect(record.order).toEqual([
      'latch',
      'signalOwnGroup',
      'markCancelled',
      'stopHeartbeat',
      'flushWrites',
      'cleanup',
      'writeCancelled',
      'flushWrites',
      'exit',
    ]);
    expect(record.order).not.toContain('pipelineSettled');
    expect(record.exitCode).toBe(143);
  });

  it('phase salvaging: no signalOwnGroup, and pipelineSettled runs before cleanup', async () => {
    const { deps, record } = recordingDeps({ phase: 'salvaging' });
    await installCancelHandler(deps)();
    expect(record.order).not.toContain('signalOwnGroup');
    expect(record.order.indexOf('pipelineSettled')).toBeLessThan(record.order.indexOf('cleanup'));
    expect(record.exitCode).toBe(143);
  });

  it('bounds the plain cleanup at two forwarder waits plus five seconds, and the salvage bound on top of that', () => {
    expect(CANCEL_CLEANUP_TIMEOUT_MS).toBe(2 * FORWARDER_EXIT_TIMEOUT_MS + 5_000);
    expect(CANCEL_CLEANUP_TIMEOUT_MS).toBe(15_000);
    // Derived from the default DELIVERY_STEP_TIMEOUT_SECONDS (900s), never a
    // raised delivery_step_timeout_seconds: worker teardown (two
    // WORKER_KILL_GRACE_MS waits, 10s) + three delivery steps at the default
    // limit (a kept-work land runs up to three: stage, quarantine diff, land
    // — 2,700s) + the same 50s removeClone margin as before = 2,760s.
    expect(SALVAGE_BUDGET_MS).toBe(2_760_000);
    expect(CANCEL_SALVAGE_TIMEOUT_MS).toBe(CANCEL_CLEANUP_TIMEOUT_MS + SALVAGE_BUDGET_MS);
  });

  it('phase done: a cleanup that never resolves still exits 143 once CANCEL_CLEANUP_TIMEOUT_MS has passed', async () => {
    vi.useFakeTimers();
    const { deps, record } = recordingDeps({
      phase: 'done',
      cleanup: () => new Promise<CancelCleanupReport>(() => undefined),
    });
    const handler = installCancelHandler(deps)();
    await vi.advanceTimersByTimeAsync(CANCEL_CLEANUP_TIMEOUT_MS);
    await handler;
    expect(record.order).toContain('writeCancelled');
    expect(record.order).toContain('exit');
    expect(record.exitCode).toBe(143);
  });

  it('phase running: a pipelineSettled that never resolves has not exited at CANCEL_CLEANUP_TIMEOUT_MS, and exits 143 with writeCancelled(undefined) at CANCEL_SALVAGE_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const { deps, record } = recordingDeps({
      phase: 'running',
      pipelineSettled: () => new Promise<void>(() => undefined),
    });
    const handler = installCancelHandler(deps)();
    await vi.advanceTimersByTimeAsync(CANCEL_CLEANUP_TIMEOUT_MS);
    expect(record.exitCode).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CANCEL_SALVAGE_TIMEOUT_MS - CANCEL_CLEANUP_TIMEOUT_MS);
    await handler;
    expect(record.exitCode).toBe(143);
    expect(record.writeCancelledReports).toEqual([undefined]);
  });

  it('a flushWrites that never resolves: latch and signalOwnGroup have still run', async () => {
    const { deps, record } = recordingDeps({
      phase: 'running',
      flushWrites: () => new Promise<void>(() => undefined),
    });
    void installCancelHandler(deps)();
    await Promise.resolve();
    await Promise.resolve();
    expect(record.order).toContain('latch');
    expect(record.order).toContain('signalOwnGroup');
  });

  it('no handle at handler entry: the handler awaits pipelineSettled, and a handle registered on the slot afterward is latched at registration', async () => {
    let resolvePipelineSettled: () => void = () => {};
    const pipelineSettledPromise = new Promise<void>((resolvePromise) => {
      resolvePipelineSettled = resolvePromise;
    });
    const { deps, record, slot } = recordingDeps({
      hasHandleAtStart: false,
      pipelineSettled: () => {
        record.order.push('pipelineSettled');
        return pipelineSettledPromise;
      },
    });
    const handlerPromise = installCancelHandler(deps)();
    await Promise.resolve();
    await Promise.resolve();
    expect(record.order).not.toContain('latch');
    expect(record.order).toContain('pipelineSettled');

    const lateReport: CancelCleanupReport = { salvage_status: 'saved', kept_commit: 'deadbeef0202' };
    slot.register(makeRecordingHandle(record, { phase: 'running', cleanup: async () => lateReport }));
    expect(record.order).toContain('latch');

    resolvePipelineSettled();
    await handlerPromise;
    expect(record.order).toContain('cleanup');
    expect(record.writeCancelledReports).toEqual([lateReport]);
  });

  it('a handle registered on a slot whose start() never ran is not latched', () => {
    const slot = createCancelHandleSlot();
    let latched = false;
    slot.register({
      latch: () => {
        latched = true;
        return 'done';
      },
      cleanup: async () => ({}),
    });
    expect(latched).toBe(false);
    expect(slot.get()).toBeDefined();
  });

  it('a rejecting cleanup in phase done still writes cancelled and exits 143, and the rejection is logged', async () => {
    const { deps, record } = recordingDeps({
      phase: 'done',
      cleanup: async () => {
        throw new Error('cleanup exploded');
      },
    });
    await installCancelHandler(deps)();
    expect(record.logs.join('\n')).toContain('cleanup exploded');
    expect(record.order).toContain('writeCancelled');
    expect(record.writeCancelledReports).toEqual([undefined]);
    expect(record.exitCode).toBe(143);
  });

  it('a rejecting cleanup in phase running still writes cancelled and exits 143, and the rejection is logged', async () => {
    const { deps, record } = recordingDeps({
      phase: 'running',
      cleanup: async () => {
        throw new Error('cleanup exploded');
      },
    });
    await installCancelHandler(deps)();
    expect(record.logs.join('\n')).toContain('cleanup exploded');
    expect(record.order).toContain('writeCancelled');
    expect(record.writeCancelledReports).toEqual([undefined]);
    expect(record.exitCode).toBe(143);
  });

  it('a latch() that throws: the error is logged, and markCancelled, writeCancelled and exit(143) still run', async () => {
    const { deps, record } = recordingDeps({ phase: 'running', latchThrows: true });
    await installCancelHandler(deps)();
    expect(record.logs.join('\n')).toContain('latch exploded');
    expect(record.order).toContain('markCancelled');
    expect(record.order).toContain('writeCancelled');
    expect(record.exitCode).toBe(143);
  });

  it('a second handler call while the first runs returns the same promise, logs one line, and does not re-run latch, signalOwnGroup or the cleanup', async () => {
    let resolvePipelineSettled: () => void = () => {};
    const pipelineSettledPromise = new Promise<void>((resolvePromise) => {
      resolvePipelineSettled = resolvePromise;
    });
    const { deps, record } = recordingDeps({
      phase: 'running',
      pipelineSettled: () => pipelineSettledPromise,
    });
    const handler = installCancelHandler(deps);
    const first = handler();
    const second = handler();
    expect(second).toBe(first);
    expect(record.order.filter((entry) => entry === 'latch')).toHaveLength(1);
    expect(record.order.filter((entry) => entry === 'signalOwnGroup')).toHaveLength(1);

    resolvePipelineSettled();
    await first;
    await second;
    expect(record.order.filter((entry) => entry === 'cleanup')).toHaveLength(1);
    expect(record.logs.some((line) => line.includes('already running'))).toBe(true);
  });
});

describe('resolveCancelledKeptClone', () => {
  it("a report's own kept_clone wins outright, whether or not the clone directory exists", () => {
    expect(resolveCancelledKeptClone({ kept_clone: '/clones/RUN-x' }, '/clones/RUN-x', true)).toBe('/clones/RUN-x');
    expect(resolveCancelledKeptClone({ kept_clone: '/clones/RUN-x' }, '/clones/RUN-x', false)).toBe('/clones/RUN-x');
  });

  it('no kept_clone on the report: the run clone directory, only when it still exists', () => {
    expect(resolveCancelledKeptClone({}, '/clones/RUN-y', true)).toBe('/clones/RUN-y');
    expect(resolveCancelledKeptClone({}, '/clones/RUN-y', false)).toBeUndefined();
  });

  it('an undefined report (no handle ever registered): same existence rule as an empty report', () => {
    expect(resolveCancelledKeptClone(undefined, '/clones/RUN-z', true)).toBe('/clones/RUN-z');
    expect(resolveCancelledKeptClone(undefined, '/clones/RUN-z', false)).toBeUndefined();
  });
});

describe('signalOwnGroup', () => {
  it('logs one line naming ESRCH and does not throw', () => {
    const logs: string[] = [];
    const kill = () => {
      const err = new Error('No such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    };
    expect(() => signalOwnGroup((line) => logs.push(line), kill)).not.toThrow();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('ESRCH');
  });

  it('with a recording kill, signals -process.pid with SIGTERM', () => {
    const calls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    signalOwnGroup(
      () => undefined,
      (pid, signal) => calls.push({ pid, signal }),
    );
    expect(calls).toEqual([{ pid: -process.pid, signal: 'SIGTERM' }]);
  });
});
