/**
 * The implement worker's prompt says when it may stop unfinished (naming a missing or
 * contradictory fact of the assignment, never remaining work) and carries a `### This run`
 * section stating facts the pipeline itself resolves or enforces: the watchdog bound and its
 * source, the model, the harness, the effort, the registered validation commands, and the
 * work item's fix-up limit. The worker's own recovery block never decides the delivery outcome.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import {
  assemblePrompt,
  createHandoff,
  loadValidationRegistry,
  ok as dispatchOk,
  parseHandoffContent,
  runDispatch,
} from '../packages/dispatch-core/src/index.js';
import { getRunDir } from '../packages/dispatch-core/src/paths.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const KB_ROOT = resolve(__dirname, '..');
const PROMPT_MD_ABS = join(KB_ROOT, 'contract', 'agents', 'implement', 'prompt.md');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

const tempDirs: string[] = [];

async function trackedTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The stop rule: prompt.md's own text, and what assemblePrompt builds from it.
// ---------------------------------------------------------------------------

const STOP_PARAGRAPH =
  'Finish the task. Stop unfinished only when a named fact of the assignment is missing or ' +
  'contradictory; name it with `scope_insufficient`, `dependency_missing` or `spec_unclear`. ' +
  'Remaining work, however large, is not a reason to stop.';

const NEW_STOP_LINE =
  'If you stop unfinished, end your final message naming the missing or contradictory fact of ' +
  'the assignment that stopped you.';

const IMPLEMENT_HO_ID = 'HO-9411';

function implementHoText(id: string): string {
  return [
    '---',
    `id: ${id}`,
    'title: "Fixture: implement stop rule"',
    'mode: implement',
    'write_scope: ["src/widgets/"]',
    'base_ref: null',
    'web: false',
    'credentials: []',
    'data_mounts: []',
    'export_mounts: []',
    'read_first: ["README.md"]',
    'acceptance:',
    '  - "AC-1: Widgets render without throwing"',
    'validation:',
    '  - "npm test -- widgets"',
    'status: draft',
    '---',
    '',
    'Build the widget renderer described in the design doc.',
    '',
  ].join('\n');
}

const REVIEW_HO_ID = 'HO-9412';

function reviewHoText(id: string): string {
  return [
    '---',
    `id: ${id}`,
    'title: "Fixture: code review stop line"',
    'mode: code_review',
    'write_scope: []',
    'base_ref: dispatch/WK-9412',
    'web: false',
    'credentials: []',
    'data_mounts: []',
    'read_first: []',
    'acceptance:',
    '  - "AC-1: Works"',
    'validation:',
    '  - "npm test"',
    'status: draft',
    '---',
    '',
    'The task body text.',
    '',
  ].join('\n');
}

async function buildPrompt(id: string, content: string, family?: 'pi' | 'claude'): Promise<string> {
  const repoRoot = await trackedTempDir('kb-stop-rule-');
  await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'handoffs', `${id}.md`), content, 'utf8');
  const parsed = parseHandoffContent(content, `${id}.md`);
  if (!parsed.ok) throw new Error(`fixture HO markdown failed to parse: ${parsed.message}`);
  const result = await assemblePrompt(parsed.data, repoRoot, family !== undefined ? { family } : {});
  if (!result.ok) throw new Error(`assemblePrompt failed: ${result.message}`);
  return result.data.text;
}

describe("the implement worker's prompt states its stop rule", () => {
  it('prompt.md holds the stop rule paragraph word for word', async () => {
    const text = await readFile(PROMPT_MD_ABS, 'utf8');
    expect(text).toContain(STOP_PARAGRAPH);
  });

  it.each(['pi', 'claude'] as const)(
    'the assembled implement prompt (%s family) states the new stop line and only the three kinds',
    async (family) => {
      const text = await buildPrompt(IMPLEMENT_HO_ID, implementHoText(IMPLEMENT_HO_ID), family);
      expect(text).toContain(NEW_STOP_LINE);
      expect(text).toContain('`scope_insufficient`');
      expect(text).toContain('`dependency_missing`');
      expect(text).toContain('`spec_unclear`');
      expect(text).not.toContain('partial_progress');
      expect(text).not.toContain('resource_limit');
      expect(text).not.toContain('If you cannot finish');
    },
  );

  it('the code_review prompt still holds its own "If you cannot finish" line', async () => {
    const text = await buildPrompt(REVIEW_HO_ID, reviewHoText(REVIEW_HO_ID));
    expect(text).toContain('If you cannot finish, end your final message stating exactly what you needed and why you stopped.');
  });
});

// ---------------------------------------------------------------------------
// The ### This run section against a real pipeline run (stubbed worker spawn
// only; the harness below mirrors tests/kept-work.test.ts's own real-pipeline
// fixture, copied rather than imported — that file exports nothing to import from).
// ---------------------------------------------------------------------------

const WK_ID = 'WK-9413';

function wkText(): string {
  return [
    '---',
    `id: "${WK_ID}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${WK_ID}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    '| s1 | First slice | src/s1.ts | | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the S1 part.',
    '',
    '#### Acceptance',
    '',
    '- [ ] S1 works',
    '',
  ].join('\n');
}

async function setupWkRepo(dir: string): Promise<void> {
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'wiki', 'issues', `${WK_ID}.md`), wkText());
  await writeFile(join(dir, 'src', 's1.ts'), 'export const s1 = 1;\n');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

/** Adds the backend/model/validation tables a real `runDispatch()` call needs, on top of `setupWkRepo`'s own bootstrap + slices table. */
async function addPipelineConfig(dir: string, opts: { limits?: Record<string, unknown>; validation?: boolean } = {}): Promise<void> {
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify(
      {
        'claude-saas': {
          family: 'claude',
          base_url: null,
          api_key_env: null,
          effort_mapping: { flag: '--effort', style: 'flag_value' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }, null, 2),
    'utf8',
  );
  await writeFile(join(dir, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  if (opts.validation !== false) {
    await writeFile(
      join(dir, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({ schema_version: 1, commands: [{ name: 'suite', argv: ['true'], timeout_ms: 5000 }] }, null, 2),
      'utf8',
    );
  }
  if (opts.limits) {
    await writeFile(
      join(dir, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, ...opts.limits }, null, 2),
      'utf8',
    );
  }
  await writeHostConfig({ backends: { 'claude-saas': null } });
}

/** One fenced `kb-dispatch-recovery.v1` block, embedded in a minimal claude result event. */
function claudeResultJson(hoId: string, outcome: 'completed' | 'partial', kind?: string): string {
  const payload: Record<string, unknown> = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'worker',
    reported_subject: hoId,
    reported_outcome: outcome,
    summary: 'fixture summary',
    findings: [],
    finding_counts: { total: 0, blocking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    reviewed_controls: [],
  };
  if (kind !== undefined) payload.kind = kind;
  const block = ['```kb-dispatch-recovery.v1', JSON.stringify(payload, null, 2), '```'].join('\n');
  return JSON.stringify({ type: 'result', result: `Done.\n\n${block}`, is_error: false, num_turns: 1 });
}

interface PipelineFixture {
  repo: string;
  testHome: string;
  savedHome: string | undefined;
}

async function setupPipelineFixture(configOpts: { limits?: Record<string, unknown>; validation?: boolean } = {}): Promise<PipelineFixture> {
  const repo = await trackedTempDir('kb-run-statement-');
  await setupWkRepo(repo);
  await addPipelineConfig(repo, configOpts);
  const savedHome = process.env.HOME;
  const testHome = await trackedTempDir('kb-run-statement-home-');
  await mkdir(join(testHome, '.claude'), { recursive: true });
  await writeFile(
    join(testHome, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
    'utf8',
  );
  process.env.HOME = testHome;
  stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
  return { repo, testHome, savedHome };
}

function teardownPipelineFixture(fixture: PipelineFixture): void {
  vi.restoreAllMocks();
  if (fixture.savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = fixture.savedHome;
}

interface SpawnCapture {
  callCount: number;
  firstCallAt?: number;
  firstTimeoutMs?: number;
}

/** Mocks `spawnIsolated` for every call this run makes: the worker's own spawn (first call,
 * captured) and every later call host validation's own registered commands make (answered
 * with exit 0, as the spec directs). */
function stubSpawn(capture: SpawnCapture, hoId: string, outcome: 'completed' | 'partial' = 'completed'): void {
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
    capture.callCount += 1;
    if (capture.callCount === 1) {
      capture.firstCallAt = Date.now();
      capture.firstTimeoutMs = spawnOpts?.timeoutMs;
      await writeFile(join(plan.cwd, 'src', 's1.ts'), 'export const s1 = 2;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, claudeResultJson(hoId, outcome), 'utf8');
      }
    }
    return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
  });
}

describe('the ### This run section states what the real pipeline enforces or records', () => {
  let fixture: PipelineFixture;

  afterEach(() => {
    teardownPipelineFixture(fixture);
  });

  it('states the built-in watchdog default, the model, the harness, no effort, the registered commands, and a fix-up limit of 3 with no max_fixups_per_chain key; arms the watchdog with that same limit', async () => {
    fixture = await setupPipelineFixture();
    const { repo } = fixture;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009413';
    const startedAt = new Date().toISOString();
    let workerLimitSeconds: number | undefined;
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
      onWorkerLimitResolved: (seconds) => {
        workerLimitSeconds = seconds;
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.delivery.status).toBe('delivered');

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    await writeFile(
      join(runDir, 'state.json'),
      JSON.stringify({ started_at: startedAt, worker_limit_seconds: workerLimitSeconds, model: result.data.model }, null, 2),
      'utf8',
    );
    const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8')) as {
      worker_limit_seconds: number;
      model: string;
    };
    expect(state.worker_limit_seconds).toBe(3600);

    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain(`Worker timeout: ${state.worker_limit_seconds}s, from built-in default.`);
    expect(prompt).toContain(`Model: \`${state.model}\`.`);
    expect(prompt).toContain('Harness: `claude`.');
    expect(prompt).toContain("Effort: none is set; the model's default applies.");
    expect(prompt).toContain('Host validation: after delivery the host runs these registered commands:');
    expect(prompt).toContain('- suite: `true`');
    expect(prompt).toContain("Fix-up limit: this work item's chain may hold 3 fix-up(s).");

    expect(capture.firstTimeoutMs).toBe(state.worker_limit_seconds * 1000);
    const deadlineMatch = prompt.match(/before (\S+) —/);
    expect(deadlineMatch).not.toBeNull();
    const deadline = new Date(deadlineMatch![1]!).getTime();
    expect(deadline).toBeGreaterThanOrEqual(new Date(startedAt).getTime() + state.worker_limit_seconds * 1000);
    expect(deadline).toBeLessThanOrEqual(capture.firstCallAt! + state.worker_limit_seconds * 1000);
  });

  it('with max_fixups_per_chain set to 5, states a fix-up limit of 5', async () => {
    fixture = await setupPipelineFixture({ limits: { max_fixups_per_chain: 5 } });
    const { repo } = fixture;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009414';
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain("Fix-up limit: this work item's chain may hold 5 fix-up(s).");
  });

  it('a handoff with worker_timeout_seconds 900 states 900 and names the handoff as the source', async () => {
    fixture = await setupPipelineFixture();
    const { repo } = fixture;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1', worker_timeout_seconds: 900 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009415';
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain('Worker timeout: 900s, from handoff worker_timeout_seconds.');
  });

  it('states the effort passed to the run', async () => {
    fixture = await setupPipelineFixture();
    const { repo } = fixture;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009416';
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
      effort: 'high',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain('Effort: `high`.');
  });

  it('with no validation.json registered, states that none is registered and the merge needs an operator override', async () => {
    fixture = await setupPipelineFixture({ validation: false });
    const { repo } = fixture;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009417';
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain(
      "Host validation: none is registered in `wiki/.dispatch/validation.json`; the merge then needs an operator's override.",
    );
  });

  it('with an unreadable validation.json, states the load error verbatim and that host validation is recorded as not run, never "none is registered"', async () => {
    fixture = await setupPipelineFixture({ validation: false });
    const { repo } = fixture;
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({ schema_version: 1, commands: [], unknown_key: true }, null, 2),
      'utf8',
    );
    const registryLoad = await loadValidationRegistry(repo);
    expect(registryLoad.ok).toBe(false);
    if (registryLoad.ok) return;
    const loadErrorMessage = registryLoad.message;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const capture: SpawnCapture = { callCount: 0 };
    stubSpawn(capture, created.data.handoffId);

    const runId = 'RUN-00000000-0000-4000-8000-000000009419';
    const result = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const runDir = getRunDir(repo, created.data.handoffId, runId);
    const prompt = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(prompt).toContain(loadErrorMessage);
    expect(prompt).toContain('`wiki/.dispatch/validation.json` could not be read');
    expect(prompt).toContain('The host therefore records host validation as not run for this delivery');
    expect(prompt).not.toContain('none is registered');
  });
});

// ---------------------------------------------------------------------------
// The worker's recovery block is diagnostic only: an implement run that ends
// `partial`/`partial_progress` delivers exactly as one that ends `completed`.
// ---------------------------------------------------------------------------

describe("the worker's recovery block never decides the delivery outcome", () => {
  it.each([
    { outcome: 'completed' as const, kind: undefined, label: 'completed' },
    { outcome: 'partial' as const, kind: 'partial_progress', label: 'partial/partial_progress' },
  ])('a worker ending $label delivers, with one dispatch: commit on the work item branch', async ({ outcome, kind }) => {
    const fixture = await setupPipelineFixture();
    try {
      const { repo } = fixture;
      const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
        await writeFile(join(plan.cwd, 'src', 's1.ts'), 'export const s1 = 2;\n', 'utf8');
        if (spawnOpts?.stdoutLogPath) {
          await writeFile(spawnOpts.stdoutLogPath, claudeResultJson(created.data.handoffId, outcome, kind), 'utf8');
        }
        return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
      });

      const runId = `RUN-00000000-0000-4000-8000-00000000941${outcome === 'completed' ? '8' : '9'}`;
      const result = await runDispatch({
        dir: repo,
        handoff: created.data.handoffRelativePath,
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');

      const log = git(repo, 'log', `dispatch/${WK_ID}`, '--format=%s');
      const dispatchCommits = log.split('\n').filter((line) => line.startsWith('dispatch: '));
      expect(dispatchCommits).toHaveLength(1);
    } finally {
      teardownPipelineFixture(fixture);
    }
  });
});
