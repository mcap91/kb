/**
 * Host validation at delivery: a real runDispatch() with only `spawnIsolated`
 * mocked (worker and validation steps alike). The worker mock writes a file
 * into the clone so the run really delivers; the validation mock answers for
 * the registered command. Proves the pipeline runs the suite once per
 * implement delivery, that a red or impossible validation never changes the
 * delivered outcome, and that the response doc and run result carry the
 * outcome.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Settled by the second cold checks (row 3): the test injects the load average and the CPU
// count via a mock of os, so the figures asserted in the response line are fixed, never read
// from the test host. `tmpdir` (used by this file's own fixtures) passes through unchanged.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, loadavg: () => [3.42, 2.1, 1.5], cpus: () => Array.from({ length: 8 }, () => ({})) };
});

import { runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { VALIDATION_EVIDENCE_FILE } from '../packages/dispatch-core/src/host-validation.js';
import { slicesSection } from './helpers/slice-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const SUITE_COMMAND = 'check-suite';
const LINT_COMMAND = 'check-lint';
const TIMEOUT_COMMAND = 'check-timeout-suite';
const SETUP_TIMEOUT_COMMAND = 'check-setup-timeout';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

/** A committed temp repo: one HO of the given mode, claude backend tables, and an optional validation registry. */
async function setupRepo(opts: { mode: 'implement' | 'code_review'; registry?: string | null }): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'kb-delivery-validation-'));
  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  const writeScope = opts.mode === 'implement' ? ['src/'] : [];
  const ho = `---
id: HO-V0001
title: Delivery validation fixture
mode: ${opts.mode}
write_scope: ${JSON.stringify(writeScope)}
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
vars: []
work_item: WK-9005
slice: s1
acceptance:
  - "AC-1: placeholder"
validation: ["node --test test/"]
status: draft
---

## Task
Fixture body.
`;
  await mkdir(join(repo, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(repo, 'wiki', 'handoffs', 'HO-V0001.md'), ho, 'utf8');
  await writeFile(join(repo, 'README.md'), 'fixture\n', 'utf8');
  await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
  await writeFile(
    join(repo, 'wiki', 'issues', 'WK-9005.md'),
    `---\nid: "WK-9005"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9005\n---\n\n# WK-9005: Fixture\n\n${slicesSection()}`,
    'utf8',
  );
  await mkdir(join(repo, 'wiki', 'initiatives'), { recursive: true });
  await writeFile(
    join(repo, 'wiki', 'initiatives', 'IN-9005.md'),
    '---\nid: "IN-9005"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9005: Fixture\n',
    'utf8',
  );
  const dispatchDir = join(repo, 'wiki', '.dispatch');
  await mkdir(dispatchDir, { recursive: true });
  await writeFile(
    join(dispatchDir, 'models.json'),
    JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }),
    'utf8',
  );
  await writeFile(
    join(dispatchDir, 'backends.json'),
    JSON.stringify({ 'claude-saas': { family: 'claude', base_url: null, api_key_env: null } }),
    'utf8',
  );
  await writeFile(join(dispatchDir, 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  await writeHostConfig({ backends: { 'claude-saas': null } });
  if (opts.registry !== undefined && opts.registry !== null) {
    await writeFile(join(dispatchDir, 'validation.json'), opts.registry, 'utf8');
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial commit');
  const head = git(repo, 'rev-parse', 'HEAD');
  const hoPath = join(repo, 'wiki', 'handoffs', 'HO-V0001.md');
  await writeFile(hoPath, (await readFile(hoPath, 'utf8')).replace('base_ref: null\n', `base_ref: null\nbase_sha: "${head}"\n`), 'utf8');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'stamp');
  return repo;
}

const REGISTRY = JSON.stringify({ schema_version: 1, commands: [{ name: 'unit', argv: [SUITE_COMMAND], timeout_ms: 30_000 }] });
const TIMEOUT_REGISTRY = JSON.stringify({ schema_version: 1, commands: [{ name: 'pytest', argv: [TIMEOUT_COMMAND], timeout_ms: 900_000 }] });
const MIXED_REGISTRY = JSON.stringify({
  schema_version: 1,
  commands: [
    { name: 'lint', argv: [LINT_COMMAND], timeout_ms: 30_000 },
    { name: 'pytest', argv: [TIMEOUT_COMMAND], timeout_ms: 900_000 },
  ],
});
const SETUP_TIMEOUT_REGISTRY = JSON.stringify({
  schema_version: 1,
  setup: { argv: [SETUP_TIMEOUT_COMMAND], timeout_ms: 5_000 },
  commands: [{ name: 'unit', argv: [SUITE_COMMAND], timeout_ms: 30_000 }],
});

/**
 * Mock spawnIsolated. The worker call (it has a stdout log path) writes
 * `src/feature.ts` into the clone, so delivery lands a commit; a call whose
 * command is the registered suite gets `suite`'s answer.
 */
function mockSpawns(suite: 'pass' | 'fail' | 'fail_then_pass' | 'spawn_error'): { suiteCalls: () => number } {
  let suiteCalls = 0;
  const fixture = readFileSync(join(__dirname, 'fixtures', 'claude-p-output.txt'), 'utf8');
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
    const base = { stdout: '', stderr: '', signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false };
    if (plan.command[0] === SUITE_COMMAND) {
      suiteCalls += 1;
      if (suite === 'spawn_error') return { ok: false, error: 'PIPELINE_FAILED', message: 'bwrap could not start' } as never;
      return { ok: true, data: { ...base, exitCode: suite === 'pass' || (suite === 'fail_then_pass' && suiteCalls > 1) ? 0 : 1 } };
    }
    if (opts?.stdoutLogPath) {
      await writeFile(opts.stdoutLogPath, fixture, 'utf8');
      const clone = plan.bwrapArgs.find((a) => /\.kb-dispatch\/clones\/[^/]+$/.test(a));
      if (clone !== undefined) {
        await mkdir(join(clone, 'src'), { recursive: true });
        await writeFile(join(clone, 'src', 'feature.ts'), 'export const x = 1;\n', 'utf8');
      }
    }
    return { ok: true, data: { ...base, exitCode: 0 } };
  });
  return { suiteCalls: () => suiteCalls };
}

type StepOutcome = 'pass' | 'fail' | 'timeout';

/**
 * Mock spawnIsolated for a registry with one or more named commands (Scope points 1-5): each
 * registered command's own argv[0] answers with its own outcome, apart from the worker call
 * (handled the same way `mockSpawns` does above).
 */
function mockValidationSpawns(outcomes: Record<string, StepOutcome>): { callsFor: (command: string) => number } {
  const calls: Record<string, number> = {};
  const fixture = readFileSync(join(__dirname, 'fixtures', 'claude-p-output.txt'), 'utf8');
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
    const base = { stdout: '', stderr: '', signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false };
    const command = plan.command[0];
    if (command !== undefined && command in outcomes) {
      calls[command] = (calls[command] ?? 0) + 1;
      const outcome = outcomes[command];
      if (outcome === 'pass') return { ok: true, data: { ...base, exitCode: 0 } };
      if (outcome === 'fail') return { ok: true, data: { ...base, exitCode: 1 } };
      return { ok: true, data: { ...base, exitCode: null, signal: null, timedOut: true } };
    }
    if (opts?.stdoutLogPath) {
      await writeFile(opts.stdoutLogPath, fixture, 'utf8');
      const clone = plan.bwrapArgs.find((a) => /\.kb-dispatch\/clones\/[^/]+$/.test(a));
      if (clone !== undefined) {
        await mkdir(join(clone, 'src'), { recursive: true });
        await writeFile(join(clone, 'src', 'feature.ts'), 'export const x = 1;\n', 'utf8');
      }
    }
    return { ok: true, data: { ...base, exitCode: 0 } };
  });
  return { callsFor: (command: string) => calls[command] ?? 0 };
}

async function dispatchFixture(repo: string) {
  return runDispatch({
    dir: repo,
    handoff: 'wiki/handoffs/HO-V0001.md',
    model: 'claude-sonnet-5',
    backend: 'claude-saas',
    preflight: false,
  });
}

async function evidenceFile(result: { runDir: string }): Promise<string> {
  return join(result.runDir, VALIDATION_EVIDENCE_FILE);
}

describe('host validation at delivery (mocked spawnIsolated)', () => {
  const repos: string[] = [];
  // A claude dispatch reads ~/.claude/.credentials.json once at launch; the
  // suite must run on a host that has none, so plant one in a throwaway HOME.
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await mkdtemp(join(tmpdir(), 'kb-delivery-home-'));
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const r of repos.splice(0)) await rm(r, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  it('writes passing evidence into the run dir and shows one pass line in the response doc', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: REGISTRY });
    repos.push(repo);
    const spawns = mockSpawns('pass');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    expect(spawns.suiteCalls()).toBe(1);
    const evidence = JSON.parse(await readFile(await evidenceFile(result.data), 'utf8'));
    expect(evidence).toMatchObject({
      handoff_id: 'HO-V0001',
      run_id: result.data.runId,
      delivery_branch: 'dispatch/HO-V0001',
      outcome: 'pass',
    });
    expect(evidence.delivery_sha).toBe(git(repo, 'rev-parse', 'dispatch/HO-V0001'));
    expect(result.data.hostValidation).toEqual({ status: 'pass', commandCount: 1 });
    expect(await readFile(result.data.responsePath, 'utf8')).toContain('\nHost validation: pass.\n');
  });

  it('a red suite leaves the run delivered, records the failure and the base-commit result, and names the failed command', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: REGISTRY });
    repos.push(repo);
    const spawns = mockSpawns('fail');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    // One run on the delivery, one on the base commit.
    expect(spawns.suiteCalls()).toBe(2);
    expect(result.data.hostValidation).toEqual({
      status: 'fail',
      failedCommands: ['unit'],
      baseline: { status: 'ran', alsoFailing: ['unit'] },
    });
    const evidence = JSON.parse(await readFile(await evidenceFile(result.data), 'utf8'));
    expect(evidence.outcome).toBe('fail');
    expect(evidence.baseline.status).toBe('ran');
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain('outcome: delivered');
    expect(doc).toContain('\nHost validation: fail (unit). Also failing on the base commit: unit.\n');
  });

  it('a red suite that passes on the base commit says the base passes the same commands, not "none"', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: REGISTRY });
    repos.push(repo);
    mockSpawns('fail_then_pass');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.hostValidation).toEqual({ status: 'fail', failedCommands: ['unit'], baseline: { status: 'ran', alsoFailing: [] } });
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain('\nHost validation: fail (unit). The base commit passes the same commands, so this delivery introduced the failure.\n');
    expect(doc).not.toContain('Also failing on the base commit');
  });

  it('a jail failure leaves the run delivered, writes no evidence, and records why', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: REGISTRY });
    repos.push(repo);
    mockSpawns('spawn_error');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    expect(result.data.hostValidation).toMatchObject({ status: 'not_run', reason: expect.stringContaining('bwrap could not start') });
    await expect(stat(await evidenceFile(result.data))).rejects.toThrow();
    expect(await readFile(result.data.responsePath, 'utf8')).toContain('\nHost validation: not run (bwrap could not start');
  });

  it('an unreadable registry leaves the run delivered and records the cause', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: '{ not json' });
    repos.push(repo);
    const spawns = mockSpawns('pass');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    expect(spawns.suiteCalls()).toBe(0);
    expect(result.data.hostValidation?.status).toBe('not_run');
    expect(await readFile(result.data.responsePath, 'utf8')).toMatch(/\nHost validation: not run \(.+\)\.\n/);
  });

  it('a repo with no registry records passing evidence and says no command ran, naming the NO_VALIDATION_REGISTRY refusal', async () => {
    const repo = await setupRepo({ mode: 'implement' });
    repos.push(repo);
    const spawns = mockSpawns('pass');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(spawns.suiteCalls()).toBe(0);
    expect(result.data.hostValidation).toEqual({ status: 'pass', commandCount: 0 });
    expect(JSON.parse(await readFile(await evidenceFile(result.data), 'utf8'))).toMatchObject({ outcome: 'pass', commands: [] });
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain(
      'Host validation: no command ran (none registered in wiki/.dispatch/validation.json); merge-delivery refuses NO_VALIDATION_REGISTRY unless an operator overrides.',
    );
    const hostValidationLine = doc.split('\n').find((line) => line.startsWith('Host validation:'));
    expect(hostValidationLine).not.toContain('pass');
  });

  it('does not validate a code_review run', async () => {
    const repo = await setupRepo({ mode: 'code_review', registry: REGISTRY });
    repos.push(repo);
    const spawns = mockSpawns('pass');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(spawns.suiteCalls()).toBe(0);
    expect(result.data.hostValidation).toBeUndefined();
    await expect(stat(await evidenceFile(result.data))).rejects.toThrow();
    expect(await readFile(result.data.responsePath, 'utf8')).not.toContain('Host validation');
    expect(dirname(result.data.responsePath)).toBe(result.data.runDir);
  });

  // Acceptance (Slice s1, item 1 & 2): a step stopped at its limit names the timeout apart from a
  // failed one, with the limit in seconds, the host's load and CPU count, that it is not a test
  // failure and needs no fix-up, the gate calls that re-run it, and where the limit lives; the
  // suite runs once (no base-commit run), and the doc says neither "introduced the failure" nor
  // "on the base commit".
  it('a step stopped at its limit names the timeout, the limit, the host load and CPU count, says it needs no fix-up, names the gates, and runs no base-commit comparison', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: TIMEOUT_REGISTRY });
    repos.push(repo);
    const spawns = mockValidationSpawns({ [TIMEOUT_COMMAND]: 'timeout' });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    expect(spawns.callsFor(TIMEOUT_COMMAND)).toBe(1);
    expect(result.data.hostValidation).toMatchObject({
      status: 'fail',
      failedCommands: [],
      timedOutCommands: [{ name: 'pytest', limitSeconds: 900, loadAvg1m: 3.42, cpuCount: 8 }],
    });
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain('Host validation: fail (pytest: timed out at 900 s).');
    expect(doc).toContain("pytest's host load average (1 min) was 3.42 across 8 CPUs when it ended.");
    expect(doc).toContain('A timeout is not a test failure and needs no fix-up.');
    expect(doc).toContain('derive-review');
    expect(doc).toContain('merge-delivery');
    expect(doc).toContain('create-handoff');
    expect(doc).toContain('timeout_ms in wiki/.dispatch/validation.json');
    expect(doc).not.toContain('introduced the failure');
    expect(doc).not.toContain('on the base commit');
  });

  // Acceptance (Slice s1, item 3): a run with one failed step and one timed-out step names them
  // apart; the base-commit run starts; its facts and sentences cover only the failed step.
  it('a run with one failed step and one timed-out step names them apart, runs the base commit, and its facts cover only the failed step', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: MIXED_REGISTRY });
    repos.push(repo);
    const spawns = mockValidationSpawns({ [LINT_COMMAND]: 'fail', [TIMEOUT_COMMAND]: 'timeout' });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    // One delivery run, one base-commit run — the base-commit run covers the whole registry
    // (Settled by the second cold checks, row 1), so both commands run a second time.
    expect(spawns.callsFor(LINT_COMMAND)).toBe(2);
    expect(spawns.callsFor(TIMEOUT_COMMAND)).toBe(2);
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain('Host validation: fail (lint; pytest: timed out at 900 s).');
    expect(doc).toContain('Also failing on the base commit: lint.');
  });

  // Acceptance (Slice s1, item 4): a timed-out setup step reads as timed out, and no registered
  // command runs; the one failed step timed out, so no base-commit run starts either.
  it('a timed-out setup step runs no registered command and no base-commit comparison', async () => {
    const repo = await setupRepo({ mode: 'implement', registry: SETUP_TIMEOUT_REGISTRY });
    repos.push(repo);
    const spawns = mockValidationSpawns({ [SETUP_TIMEOUT_COMMAND]: 'timeout' });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const result = await dispatchFixture(repo);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');
    expect(spawns.callsFor(SUITE_COMMAND)).toBe(0);
    expect(spawns.callsFor(SETUP_TIMEOUT_COMMAND)).toBe(1);
    const doc = await readFile(result.data.responsePath, 'utf8');
    expect(doc).toContain('Host validation: fail (setup: timed out at 5 s).');
    expect(doc).not.toContain('on the base commit');
  });
});
