/**
 * WK-0144 — `stopRun` tests.
 *
 * Covers: successful kill, already-terminated run, already-dead recorded
 * process (ESRCH), and an unresolvable run-id. Also covers the v1/v2
 * dual-layout write-back, since a naive write of v1's fixed state shape over
 * a v2 run's root `state.json` would downgrade it to `schema_version: 1` and
 * drop fields (`handoff_id`/`model`/`outcome`/...) that `status()`/
 * `cleanup()`/`wait()` key off `schema_version === 2` to read correctly.
 *
 * Real child processes throughout, no `vi.mock`/`vi.spyOn` on `process.kill`
 * — matches this repo's evidence convention (DEC-0009, see
 * `spawn-isolated.test.ts`'s header comment): a hand-rolled fake of
 * process/signal behavior would invent the shape of something real, and a
 * real subprocess is cheap and deterministic enough not to need one. The
 * "already dead" fixture spawns a trivial process and awaits its real exit
 * before reusing its pid, so the ESRCH path is exercised for real rather
 * than simulated.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stopRun, STOP_RUN_WAIT_MS } from '../packages/dispatch-core/src/stop-run.js';

let repoRoot: string;
const liveChildren: ChildProcess[] = [];

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), 'kb-dispatch-stop-run-'));
});

afterEach(async () => {
  // Best-effort cleanup for any child a failing assertion left alive.
  for (const child of liveChildren.splice(0)) {
    try {
      if (child.pid) process.kill(child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await rm(repoRoot, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): Promise<void> {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
}

async function writeV2State(runDir: string, overrides: Record<string, unknown>): Promise<void> {
  await mkdir(runDir, { recursive: true });
  await writeJson(join(runDir, 'state.json'), {
    schema_version: 2,
    run_id: 'RUN-placeholder',
    handoff_id: 'HO-placeholder',
    model: 'deepseek',
    status: 'running',
    pid: 0,
    pgid: 0,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date().toISOString(),
    completed_at: null,
    outcome: null,
    delivery_status: null,
    branch: null,
    error: null,
    ...overrides,
  });
}

async function writeV1State(runDir: string, overrides: Record<string, unknown>): Promise<void> {
  await mkdir(join(runDir, 'metadata'), { recursive: true });
  await writeJson(join(runDir, 'metadata', 'state.json'), {
    schema_version: 1,
    run_id: 'RUN-placeholder',
    status: 'running',
    pid: 0,
    pgid: 0,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat_at: new Date().toISOString(),
    ...overrides,
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('process did not exit within timeout')), timeoutMs);
    child.on('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

/** A trivial process, spawned and reaped so its pid is confirmed dead — a real ESRCH fixture. */
async function spawnDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const pid = child.pid;
  if (!pid) throw new Error('failed to spawn fixture process');
  await waitForExit(child, 5000);
  return pid;
}

/** A live process that stays up until signaled — its own process group leader (detached). */
function spawnLongRunning(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
  liveChildren.push(child);
  return child;
}

describe('stopRun — invalid/missing run-id', () => {
  it('returns RUN_NOT_FOUND when no run directory matches', async () => {
    const result = await stopRun(repoRoot, 'RUN-does-not-exist');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('RUN_NOT_FOUND');
  });

  it('returns RUN_NOT_FOUND when .agent-runs/runs does not exist at all', async () => {
    const result = await stopRun(repoRoot, 'RUN-anything');
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('RUN_NOT_FOUND');
  });
});

describe('stopRun — already-terminated run', () => {
  it('returns ok with alreadyTerminal, sends no signal, and leaves state.json untouched', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0700', 'RUN-terminal');
    await writeV2State(runDir, {
      run_id: 'RUN-terminal',
      handoff_id: 'HO-0700',
      status: 'delivered',
      // A real, currently-alive pid: if stopRun signaled it, this test process
      // itself would be dead. Proves "no signal sent" by the test surviving,
      // and the state-unchanged assertion below proves it more directly.
      pid: process.pid,
      pgid: process.pid,
      completed_at: new Date().toISOString(),
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-0700',
    });

    const result = await stopRun(repoRoot, 'RUN-terminal');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.alreadyTerminal).toBe(true);
    expect(result.data.previousStatus).toBe('delivered');
    expect(result.data.handoffId).toBe('HO-0700');
    expect(result.data.note).toBeDefined();

    const stateAfter = await readJson(join(runDir, 'state.json'));
    expect(stateAfter.status).toBe('delivered');
    expect(stateAfter.pid).toBe(process.pid);
  });
});

describe('stopRun — already-dead recorded process (ESRCH)', () => {
  it('v2 layout: marks cancelled with a note, preserving schema_version 2 and other fields', async () => {
    const deadPid = await spawnDeadPid();
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0701', 'RUN-dead');
    await writeV2State(runDir, {
      run_id: 'RUN-dead',
      handoff_id: 'HO-0701',
      model: 'qwen3:8b',
      status: 'running',
      pid: deadPid,
      pgid: deadPid,
    });

    const result = await stopRun(repoRoot, 'RUN-dead');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.alreadyTerminal).toBe(false);
    expect(result.data.previousStatus).toBe('running');
    expect(result.data.note).toBeDefined();

    const stateAfter = await readJson(join(runDir, 'state.json'));
    expect(stateAfter.status).toBe('cancelled');
    expect(stateAfter.schema_version).toBe(2);
    expect(stateAfter.handoff_id).toBe('HO-0701');
    expect(stateAfter.model).toBe('qwen3:8b');
    expect(stateAfter.completed_at).toEqual(expect.any(String));
  });

  it('v1 layout: marks cancelled via writeStateMetadata, no root state.json created', async () => {
    const deadPid = await spawnDeadPid();
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0702', 'RUN-v1dead');
    await writeV1State(runDir, {
      run_id: 'RUN-v1dead',
      status: 'running',
      pid: deadPid,
      pgid: deadPid,
    });

    const result = await stopRun(repoRoot, 'RUN-v1dead');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.alreadyTerminal).toBe(false);
    expect(result.data.previousStatus).toBe('running');

    const stateAfter = await readJson(join(runDir, 'metadata', 'state.json'));
    expect(stateAfter.status).toBe('cancelled');
    expect(stateAfter.schema_version).toBe(1);

    // The v1 branch must write back under metadata/, not create a v2-shaped root file.
    await expect(readFile(join(runDir, 'state.json'), 'utf-8')).rejects.toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('stopRun — successful kill (real live process)', () => {
  it('signals the process group, the process actually exits, and state.json is marked cancelled', async () => {
    const child = spawnLongRunning();
    const pid = child.pid!;
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-0703', 'RUN-live');
    await writeV2State(runDir, {
      run_id: 'RUN-live',
      handoff_id: 'HO-0703',
      model: 'deepseek',
      status: 'running',
      pid,
      pgid: pid, // detached spawn => pid is also the process group leader
    });

    const exited = waitForExit(child, 5000);
    const result = await stopRun(repoRoot, 'RUN-live');
    await exited; // proves SIGTERM was actually delivered and killed the real process

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.alreadyTerminal).toBe(false);
    expect(result.data.previousStatus).toBe('running');
    expect(result.data.note).toBeUndefined();

    const stateAfter = await readJson(join(runDir, 'state.json'));
    expect(stateAfter.status).toBe('cancelled');
    expect(stateAfter.schema_version).toBe(2);
    expect(stateAfter.handoff_id).toBe('HO-0703');
    expect(stateAfter.model).toBe('deepseek');
    expect(stateAfter.completed_at).toEqual(expect.any(String));
  });
});

// ---------------------------------------------------------------------------
// stopRun waits (bounded) for the result instead of writing
// `cancelled` at once, signals a v2 run's recorded pid only (never its
// group), and copies salvage fields off the final state when present.
// ---------------------------------------------------------------------------

function quoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Waits for `child` to write a line containing "ready" to its stdout. */
function waitForReady(child: ChildProcess): Promise<void> {
  return new Promise((resolvePromise) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf-8').includes('ready')) resolvePromise();
    });
  });
}

function isAliveForTest(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32')('stopRun — waits for the result', () => {
  it('a fake controller that writes a cancelled state with salvage fields on SIGTERM: stopRun does not overwrite it and returns the salvage fields', async () => {
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-CONTROLLER', 'RUN-controller');
    const statePath = join(runDir, 'state.json');
    const script = [
      "const fs = require('fs');",
      "process.on('SIGTERM', () => {",
      '  const path = process.argv[1];',
      "  const state = JSON.parse(fs.readFileSync(path, 'utf-8'));",
      '  const now = new Date().toISOString();',
      "  state.status = 'cancelled';",
      '  state.heartbeat_at = now;',
      '  state.completed_at = now;',
      "  state.salvage_status = 'saved';",
      "  state.salvage_branch = 'salvage/HO-CONTROLLER/RUN-controller';",
      "  fs.writeFileSync(path, JSON.stringify(state, null, 2) + '\\n');",
      '  process.exit(0);',
      '});',
      // Signal readiness (the handler above is registered) before the parent
      // may send SIGTERM — spawning a fresh node process is not instant, and
      // a SIGTERM that lands before the handler exists would fall back to
      // the default (terminate) disposition instead of exercising it.
      "process.stdout.write('ready\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=commonjs', '-e', script, statePath], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    liveChildren.push(child);
    const pid = child.pid!;
    await waitForReady(child);
    await writeV2State(runDir, {
      run_id: 'RUN-controller',
      handoff_id: 'HO-CONTROLLER',
      model: 'deepseek',
      status: 'running',
      pid,
      pgid: pid,
    });

    const exited = waitForExit(child, 5000);
    const result = await stopRun(repoRoot, 'RUN-controller');
    await exited;

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.salvageStatus).toBe('saved');
    expect(result.data.salvageBranch).toBe('salvage/HO-CONTROLLER/RUN-controller');

    const stateAfter = await readJson(statePath);
    expect(stateAfter.status).toBe('cancelled');
    expect(stateAfter.salvage_status).toBe('saved');
    expect(stateAfter.salvage_branch).toBe('salvage/HO-CONTROLLER/RUN-controller');
  });

  it('a process that ignores SIGTERM, called with { waitMs: 500 }: returns the still-running note and leaves state.json untouched', async () => {
    const child = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    liveChildren.push(child);
    const pid = child.pid!;
    await waitForReady(child);
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-IGNORES', 'RUN-ignores');
    await writeV2State(runDir, {
      run_id: 'RUN-ignores',
      handoff_id: 'HO-IGNORES',
      model: 'deepseek',
      status: 'running',
      pid,
      pgid: pid,
    });
    const before = await readJson(join(runDir, 'state.json'));

    const result = await stopRun(repoRoot, 'RUN-ignores', { waitMs: 500 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.alreadyTerminal).toBe(false);
    expect(result.data.note).toContain('state.json');

    const after = await readJson(join(runDir, 'state.json'));
    expect(after).toEqual(before);
    expect(after.status).toBe('running');
  });

  it('v2 signals the recorded pid only, never the process group: a background child in the same group survives', async () => {
    const childPidFile = join(repoRoot, 'child.pid');
    const leader = spawn('sh', ['-c', `sleep 30 & echo $! > ${quoteSingle(childPidFile)}; wait`], { detached: true });
    liveChildren.push(leader);
    const leaderPid = leader.pid!;

    let childPid = 0;
    for (let i = 0; i < 50; i++) {
      try {
        const content = (await readFile(childPidFile, 'utf-8')).trim();
        if (content.length > 0) {
          childPid = Number(content);
          break;
        }
      } catch {
        // not written yet
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
    expect(childPid).toBeGreaterThan(0);

    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-GROUP', 'RUN-group');
    await writeV2State(runDir, {
      run_id: 'RUN-group',
      handoff_id: 'HO-GROUP',
      model: 'deepseek',
      status: 'running',
      pid: leaderPid,
      pgid: leaderPid,
    });

    const result = await stopRun(repoRoot, 'RUN-group');
    expect(result.ok).toBe(true);

    await waitForExit(leader, 5000).catch(() => undefined);
    expect(isAliveForTest(leaderPid)).toBe(false);
    // With the old `-pgid` target the child would die too: that is the bite.
    expect(isAliveForTest(childPid)).toBe(true);

    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // already gone
    }
  }, 10_000);

  it('exports STOP_RUN_WAIT_MS as 60_000', () => {
    expect(STOP_RUN_WAIT_MS).toBe(60_000);
  });
});
