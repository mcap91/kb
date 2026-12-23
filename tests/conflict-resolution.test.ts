/**
 * dispatch with resolve_conflicts: true -- the run that merges HEAD into a work item's chain in
 * the jail and lands the resolution. Fake-tier pipeline idiom shared with work-item-branch.test.ts
 * and kept-work.test.ts: every clone/stage/land step below is the real production code, only the
 * worker process itself is faked.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootstrap } from '@kb/wiki-core';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { createHandoff, createResolutionHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { dispatch, type DispatchCallOpts } from '../packages/dispatch-core/src/dispatch-background.js';
import { trialMerge } from '../packages/dispatch-core/src/work-item-chain.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { runDispatch, landKeptWork } from '../packages/dispatch-core/src/pipeline.js';
import { readValidationEvidence, validationEvidencePath } from '../packages/dispatch-core/src/host-validation.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { ok as dispatchOk } from '../packages/dispatch-core/src/errors.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';

const MODEL = 'claude-sonnet-5';
const BACKEND = 'claude-saas';
const FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });
const WK_ID = 'WK-9601';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

function branchSha(repoRoot: string, branch: string): string | null {
  try {
    return git(repoRoot, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  } catch {
    return null;
  }
}

function commitParents(repoRoot: string, ref: string): string[] {
  const out = git(repoRoot, 'log', '-1', '--format=%P', ref);
  return out.length === 0 ? [] : out.split(' ').filter((p) => p.length > 0);
}

function freshRunId(): string {
  return `RUN-${randomUUID()}`;
}

/** A work item whose `## Slices` table has one row, write_scope two files (one for each conflict shape this suite needs). */
function wkText(workItem: string): string {
  return [
    '---',
    `id: "${workItem}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${workItem}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    '| s1 | First slice | src/one.ts,src/three.ts | | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the first part.',
    '',
    '#### Acceptance',
    '',
    '- S1 is done',
    '',
  ].join('\n');
}

async function bootstrapRepo(repoRoot: string): Promise<void> {
  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir: repoRoot, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);

  await writeFile(join(repoRoot, 'README.md'), '# Fixture repo\n', 'utf8');
  await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'issues', `${WK_ID}.md`), wkText(WK_ID), 'utf8');

  // src/three.ts exists at the repo's own base commit -- the pre-existing file a later
  // modify/delete conflict needs (the chain modifies it, main deletes it).
  await mkdir(join(repoRoot, 'src'), { recursive: true });
  await writeFile(join(repoRoot, 'src', 'three.ts'), "export const three = 'original';\n", 'utf8');

  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify({ [BACKEND]: { family: 'claude', base_url: null, api_key_env: null } }, null, 2),
    'utf8',
  );
  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ [MODEL]: { available_on: [BACKEND], model_id: MODEL } }, null, 2),
    'utf8',
  );
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['true'], timeout_ms: 30_000 }] }),
    'utf8',
  );
  await writeHostConfig({ backends: { [BACKEND]: null } });

  git(repoRoot, 'init');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Test User');
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'initial commit');
}

/** Installs the one `spawnIsolated` mock most tests in this file use: writes `writes()`'s current files into the clone, then a FAKE_CLAUDE_JSON worker log, exit 0. */
function installFakeAgent(writes: () => Record<string, string>): void {
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
    for (const [relPath, content] of Object.entries(writes())) {
      const fullPath = join(plan.cwd, relPath);
      await mkdir(join(fullPath, '..'), { recursive: true });
      await writeFile(fullPath, content, 'utf8');
    }
    if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
    return dispatchOk({
      stdout: '',
      stderr: '',
      exitCode: 0,
      signal: null,
      truncated: false,
      timedOut: false,
      streamDrainTimedOut: false,
    });
  });
}

/** Stamps `.agent-runs/runs/<hoId>/<runId>/state.json` as `latestDeliveredRun` (work-item-chain.ts) reads it. */
async function stampDeliveredRun(repoRoot: string, hoId: string, branch: string): Promise<void> {
  const { readdir } = await import('node:fs/promises');
  const runsDir = join(repoRoot, '.agent-runs', 'runs', hoId);
  const [runId] = await readdir(runsDir);
  if (!runId) throw new Error(`no run dir found under ${runsDir}`);
  await writeFile(
    join(runsDir, runId, 'state.json'),
    `${JSON.stringify({ schema_version: 2, run_id: runId, handoff_id: hoId, outcome: 'delivered', branch, completed_at: new Date().toISOString() }, null, 2)}\n`,
    'utf-8',
  );
}

let savedHome: string | undefined;
let testHome: string | undefined;

beforeEach(async () => {
  vi.restoreAllMocks();
  savedHome = process.env.HOME;
  testHome = await mkdtemp(join(tmpdir(), 'kb-resolve-home-'));
  await mkdir(join(testHome, '.claude'), { recursive: true });
  await writeFile(
    join(testHome, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
    'utf8',
  );
  process.env.HOME = testHome;
  stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (testHome) await rm(testHome, { recursive: true, force: true });
  testHome = undefined;
});

/**
 * Delivers slice s1 (adds src/one.ts and modifies src/three.ts), then commits a conflicting
 * change directly on main (HEAD): a new, differently-worded src/one.ts (content conflict) and
 * a deletion of src/three.ts (modify/delete conflict -- the chain modified it, main deleted it).
 * Returns the chain end's own sha/hoId and the main commit (the handoff's future merge_head).
 */
async function setupConflictedChain(repoRoot: string): Promise<{ s1HandoffId: string; chainEndSha: string; mergeHeadSha: string }> {
  await bootstrapRepo(repoRoot);

  let writes: Record<string, string> = {
    'src/one.ts': "export const one = 'chain';\n",
    'src/three.ts': "export const three = 'chain-modified';\n",
  };
  installFakeAgent(() => writes);

  const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
  if (!s1.ok) throw new Error(s1.message);
  const r1 = await runDispatch({
    dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
  });
  if (!r1.ok) throw new Error(String(r1.message));
  if (r1.data.delivery.status !== 'delivered') throw new Error(`expected delivered, got ${r1.data.delivery.status}`);
  await stampDeliveredRun(repoRoot, s1.data.handoffId, `dispatch/${WK_ID}`);
  const chainEndSha = branchSha(repoRoot, `dispatch/${WK_ID}`);
  if (!chainEndSha) throw new Error('expected dispatch branch to exist after delivery');

  await writeFile(join(repoRoot, 'src', 'one.ts'), "export const one = 'main';\n", 'utf8');
  await rm(join(repoRoot, 'src', 'three.ts'));
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-m', 'record: main changes conflicting with the chain');
  const mergeHeadSha = git(repoRoot, 'rev-parse', 'HEAD');

  vi.restoreAllMocks();
  stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

  return { s1HandoffId: s1.data.handoffId, chainEndSha, mergeHeadSha };
}

// ---------------------------------------------------------------------------
// Authoring (createResolutionHandoff)
// ---------------------------------------------------------------------------

describe('createResolutionHandoff authoring', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-author-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('builds write_scope exactly the conflicted paths, merge_head the HEAD sha, and base_ref the chain end', async () => {
    const { chainEndSha, mergeHeadSha } = await setupConflictedChain(repoRoot);

    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect([...resolution.data.writeScope].sort()).toEqual(['src/one.ts', 'src/three.ts']);

    const parsed = await parseHandoff(resolution.data.handoffPath);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.merge_head).toBe(mergeHeadSha);
    expect(parsed.data.base_ref).toBe(`dispatch/${WK_ID}`);
    expect(parsed.data.mode).toBe('implement');
    expect(parsed.data.slice).toBeUndefined();
    expect(parsed.data.work_item).toBe(WK_ID);
    expect(parsed.data.validation).toEqual(['npm test']);
    expect([...parsed.data.write_scope].sort()).toEqual(['src/one.ts', 'src/three.ts']);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);
  });

  it('refuses INVALID_HANDOFF when the work item has no unmerged delivery', async () => {
    await bootstrapRepo(repoRoot);

    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toBe('INVALID_HANDOFF');
    expect(resolution.message).toContain('no unmerged delivery');
  });

  it('refuses INVALID_HANDOFF when the chain end merges clean with HEAD, writing no handoff', async () => {
    await bootstrapRepo(repoRoot);
    let writes: Record<string, string> = {
      'src/one.ts': "export const one = 'chain';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
    };
    installFakeAgent(() => writes);
    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);
    const r1 = await runDispatch({
      dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    if (!r1.ok) throw new Error(String(r1.message));
    expect(r1.data.delivery.status).toBe('delivered');
    // HEAD never moved -- the chain end trivially merges clean with it.

    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toBe('INVALID_HANDOFF');
    expect(resolution.message).toContain('merges clean with HEAD');
  });

  it('refuses the unfinished-work gate (SLICE_NOT_READY, unfinished_work) when the branch holds a kept tail, writing no handoff', async () => {
    const { s1HandoffId } = await setupConflictedChain(repoRoot);

    // A kept commit (subject "unfinished: <s1's own id>") at the tip -- the existing tail gate
    // blocks every other action on the chain, including a resolution.
    git(repoRoot, 'checkout', `dispatch/${WK_ID}`);
    await writeFile(join(repoRoot, 'src', 'one.ts'), "export const one = 'kept-tail';\n", 'utf8');
    git(repoRoot, 'add', '-A');
    git(repoRoot, 'commit', '-m', `unfinished: ${s1HandoffId}`);
    git(repoRoot, 'checkout', 'master');
    const tailSha = branchSha(repoRoot, `dispatch/${WK_ID}`);

    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.error).toBe('SLICE_NOT_READY');
    expect(resolution.detail).toMatchObject({ reason: 'unfinished_work' });
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(tailSha);
  });
});

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

describe('admission admits an authored resolution handoff', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-admission-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('passes checkAdmission: no "no slice" refusal, no conflicts_with_head refusal', async () => {
    await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    const parsed = await parseHandoff(resolution.data.handoffPath);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const admission = await checkAdmission(parsed.data, repoRoot);
    expect(admission.ok).toBe(true);
    if (!admission.ok) {
      throw new Error(`expected admission to pass, got ${admission.error}: ${admission.message}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Full pipeline (fake-tier)
// ---------------------------------------------------------------------------

describe('the resolution run (fake-tier pipeline)', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-pipeline-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('lands one commit with parents (chain end, merge_head); the worker sees conflict blocks and the kept file; a "=======" line of its own is accepted; the chain end then merges clean with merge_head; host validation evidence is for that commit', async () => {
    const { chainEndSha, mergeHeadSha } = await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    let seenOne: string | undefined;
    let seenThree: string | undefined;
    // spawnIsolated is also the jailed-exec primitive host-validation.ts uses to run the
    // registered command against the landed commit (a SEPARATE clone, checked out AFTER the
    // worker's own run lands) -- this mock must act as the worker only on its first call and
    // leave every later call (host validation's own clone) untouched.
    let workerCallSeen = false;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (!workerCallSeen) {
        workerCallSeen = true;
        seenOne = await readFile(join(plan.cwd, 'src', 'one.ts'), 'utf8').catch(() => undefined);
        seenThree = await readFile(join(plan.cwd, 'src', 'three.ts'), 'utf8').catch(() => undefined);
        // Resolves the content conflict, deliberately including a legitimate "=======" line of
        // its own (a comment divider) alongside the resolved code -- never a real conflict marker pair.
        await writeFile(
          join(plan.cwd, 'src', 'one.ts'),
          '// =======\nexport const one = \'resolved\';\n',
          'utf8',
        );
        // Keeps and edits the modify/delete survivor in place.
        await writeFile(join(plan.cwd, 'src', 'three.ts'), "export const three = 'chain-modified'; // resolved\n", 'utf8');
      }
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false,
      });
    });

    const runId = freshRunId();
    const result = await runDispatch({
      dir: repoRoot, handoff: resolution.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(seenOne).toContain('<<<<<<<');
    expect(seenOne).toContain('>>>>>>>');
    expect(seenThree).toBe("export const three = 'chain-modified';\n");

    if (result.data.delivery.status !== 'delivered') {
      throw new Error(`expected delivered, got ${JSON.stringify(result.data.delivery)}`);
    }
    const landedSha = result.data.delivery.commitSha;
    expect(commitParents(repoRoot, landedSha)).toEqual([chainEndSha, mergeHeadSha]);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(landedSha);

    const afterMerge = await trialMerge(repoRoot, landedSha, mergeHeadSha);
    expect(afterMerge.ok).toBe(true);
    if (afterMerge.ok) expect(afterMerge.data.conflicts).toEqual([]);

    expect(result.data.hostValidation?.status).toBe('pass');
    const evidencePath = validationEvidencePath(repoRoot, resolution.data.handoffId, runId);
    expect(evidencePath.ok).toBe(true);
    if (!evidencePath.ok) return;
    const evidence = await readValidationEvidence(evidencePath.data);
    expect(evidence.ok).toBe(true);
    if (!evidence.ok) return;
    expect(evidence.data?.delivery_sha).toBe(landedSha);
  });

  it('a worker that also edits a non-conflicted path is refused out of scope; nothing lands', async () => {
    const { chainEndSha } = await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    installFakeAgent(() => ({
      'src/one.ts': "export const one = 'resolved';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
      'src/extra.ts': "export const extra = 1;\n",
    }));

    const result = await runDispatch({
      dir: repoRoot, handoff: resolution.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.data.delivery.status !== 'refused_out_of_scope') {
      throw new Error(`expected refused_out_of_scope, got ${JSON.stringify(result.data.delivery)}`);
    }
    expect(result.data.delivery.offendingPaths).toContain('src/extra.ts');
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);
  });

  it('a worker that leaves a conflict block in one of the conflicted paths is refused, naming it; nothing lands', async () => {
    const { chainEndSha } = await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    // Resolves the modify/delete survivor only; leaves src/one.ts exactly as checked out
    // (still carrying the raw conflict block git wrote).
    installFakeAgent(() => ({
      'src/three.ts': "export const three = 'chain-modified'; // resolved\n",
    }));

    const result = await runDispatch({
      dir: repoRoot, handoff: resolution.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    if (result.data.delivery.status !== 'refused_out_of_scope') {
      throw new Error(`expected refused_out_of_scope, got ${JSON.stringify(result.data.delivery)}`);
    }
    expect(result.data.delivery.offendingPaths).toEqual(['src/one.ts']);
    expect(result.data.delivery.cause).toBe('conflict_markers');
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);

    // Resume note, point 5: the refusal text must name its own cause -- a conflicted path is
    // IN write_scope, so the plain out-of-scope wording is false and misleading here.
    const responseText = await readFile(result.data.responsePath, 'utf8');
    expect(responseText).toContain('src/one.ts');
    expect(responseText).toContain('conflict block');
    expect(responseText).not.toContain('outside the declared write_scope');
  });

  it('a worker process failure (non-zero exit) leaves the branch unchanged and lands nothing', async () => {
    const { chainEndSha } = await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await writeFile(join(plan.cwd, 'src', 'one.ts'), "export const one = 'resolved';\n", 'utf8');
      await writeFile(join(plan.cwd, 'src', 'three.ts'), "export const three = 'chain-modified';\n", 'utf8');
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '', stderr: 'boom\n', exitCode: 1, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false,
      });
    });

    const result = await runDispatch({
      dir: repoRoot, handoff: resolution.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toMatchObject({ salvage_status: 'skipped_advisory', kept_commit: null });
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);
  });

  it('a run stopped mid-run leaves the branch unchanged and lands nothing', async () => {
    const { chainEndSha } = await setupConflictedChain(repoRoot);
    const resolution = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;

    let capturedClonePath: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      await writeFile(join(plan.cwd, 'src', 'one.ts'), "export const one = 'partial';\n", 'utf8');
      capturedClonePath = plan.cwd;
      const signal = spawnOpts?.signal;
      const stoppedResult = () => dispatchOk({
        stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM' as const, truncated: false, timedOut: false,
        streamDrainTimedOut: false, stopped: true as const,
      });
      if (!signal || signal.aborted) return stoppedResult();
      return await new Promise((resolvePromise) => {
        signal.addEventListener('abort', () => resolvePromise(stoppedResult()), { once: true });
      });
    });

    let capturedHandle: { latch: () => string; cleanup: () => Promise<Record<string, unknown>> } | undefined;
    const resultPromise = runDispatch({
      dir: repoRoot, handoff: resolution.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false,
      runId: freshRunId(),
      registerCancelCleanup: (handle) => {
        capturedHandle = handle as unknown as { latch: () => string; cleanup: () => Promise<Record<string, unknown>> };
      },
    });

    await vi.waitFor(() => expect(capturedClonePath).toBeDefined());
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

    const phase = capturedHandle!.latch();
    expect(phase).toBe('running');
    const report = await capturedHandle!.cleanup();
    expect(report).toMatchObject({ salvage_status: 'skipped_advisory', kept_commit: null });

    const result = await resultPromise;
    expect(result.ok).toBe(false);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);
  });
});

// ---------------------------------------------------------------------------
// landKeptWork direct unit coverage (Cold Redteam amendments, Hardening row 2)
// ---------------------------------------------------------------------------

describe('landKeptWork skips a resolution run outright', () => {
  it('returns skipped_advisory with no commit when mergeHead is set, even for mode: implement', async () => {
    const result = await landKeptWork({
      dir: '/nonexistent',
      clonePath: '/nonexistent/clone',
      baseSha: '0'.repeat(40),
      attrSha: '0'.repeat(40),
      writeScope: ['src/one.ts'],
      skeletonPaths: [],
      secretValues: [],
      runDir: '/nonexistent/run',
      handoffId: 'HO-0001',
      workItem: 'WK-0001',
      runId: freshRunId(),
      mode: 'implement',
      mergeHead: '1'.repeat(40),
    });
    expect(result).toEqual({ status: 'skipped_advisory', commit: null });
  });
});

// ---------------------------------------------------------------------------
// dispatch() call-level form (mock launch -- no real pipeline run)
// ---------------------------------------------------------------------------

function makeMockLaunch(): { launch: DispatchCallOpts['launch']; calls: unknown[] } {
  const calls: unknown[] = [];
  const launch = (async (opts: unknown) => {
    calls.push(opts);
    return dispatchOk({
      runId: 'RUN-mock',
      handoffId: 'HO-mock',
      model: MODEL,
      status: 'running' as const,
      runDir: '/mock/run-dir',
      statePath: '/mock/run-dir/state.json',
      logPath: '/mock/run-dir/worker-output.log',
      responsePath: '/mock/HO-mock.response.md',
      pid: 4242,
      watch: 'npx tsx mock-watch --run-id RUN-mock',
    });
  }) as DispatchCallOpts['launch'];
  return { launch, calls };
}

describe('dispatch({ resolve_conflicts: true }) call-level form', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-call-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('refuses INVALID_HANDOFF naming both fields with slice, fixup_context, resume or mode; writes no handoff', async () => {
    await setupConflictedChain(repoRoot);
    const { launch, calls } = makeMockLaunch();

    const withSlice = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, slice: 's1', launch });
    expect(withSlice.ok).toBe(false);
    if (!withSlice.ok) {
      expect(withSlice.error).toBe('INVALID_HANDOFF');
      expect(withSlice.message).toContain('slice');
    }

    const withFixup = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, fixup_context: 'F1: x', launch });
    expect(withFixup.ok).toBe(false);
    if (!withFixup.ok) {
      expect(withFixup.error).toBe('INVALID_HANDOFF');
      expect(withFixup.message).toContain('fixup_context');
    }

    const withResume = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, resume: true, launch });
    expect(withResume.ok).toBe(false);
    if (!withResume.ok) {
      expect(withResume.error).toBe('INVALID_HANDOFF');
      expect(withResume.message).toContain('resume');
    }

    const withMode = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, mode: 'code_review', launch });
    expect(withMode.ok).toBe(false);
    if (!withMode.ok) {
      expect(withMode.error).toBe('INVALID_HANDOFF');
      expect(withMode.message).toContain('mode');
    }

    expect(calls.length).toBe(0);
  });

  it('refuses MISSING_FIELD with no work_item', async () => {
    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repoRoot, resolve_conflicts: true, launch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('MISSING_FIELD');
    }
    expect(calls.length).toBe(0);
  });

  it('on a clean chain refuses INVALID_HANDOFF, writing no handoff', async () => {
    await bootstrapRepo(repoRoot);
    let writes: Record<string, string> = {
      'src/one.ts': "export const one = 'chain';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
    };
    installFakeAgent(() => writes);
    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);
    const r1 = await runDispatch({
      dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    if (!r1.ok) throw new Error(String(r1.message));
    expect(r1.data.delivery.status).toBe('delivered');
    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, launch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('INVALID_HANDOFF');
      expect(result.message).toContain('merges clean with HEAD');
    }
    expect(calls.length).toBe(0);
  });

  it('on an unfinished tail refuses SLICE_NOT_READY (unfinished_work), branch unchanged, writing no handoff', async () => {
    const { s1HandoffId } = await setupConflictedChain(repoRoot);
    git(repoRoot, 'checkout', `dispatch/${WK_ID}`);
    await writeFile(join(repoRoot, 'src', 'one.ts'), "export const one = 'kept-tail';\n", 'utf8');
    git(repoRoot, 'add', '-A');
    git(repoRoot, 'commit', '-m', `unfinished: ${s1HandoffId}`);
    git(repoRoot, 'checkout', 'master');
    const tailSha = branchSha(repoRoot, `dispatch/${WK_ID}`);

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repoRoot, work_item: WK_ID, resolve_conflicts: true, launch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('SLICE_NOT_READY');
      expect(result.detail).toMatchObject({ reason: 'unfinished_work' });
    }
    expect(calls.length).toBe(0);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(tailSha);
  });
});

// ---------------------------------------------------------------------------
// The resolution limit (wiki/.dispatch/limits.json max_conflict_resolutions_per_chain)
// ---------------------------------------------------------------------------

describe('the conflict-resolution limit (max_conflict_resolutions_per_chain)', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-limit-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('with the limit set to 1, a second resolution refuses resolution_limit, naming the first', async () => {
    await setupConflictedChain(repoRoot);
    await writeFile(
      join(repoRoot, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_conflict_resolutions_per_chain: 1 }),
      'utf8',
    );

    const resolution1 = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution1.ok).toBe(true);
    if (!resolution1.ok) return;
    installFakeAgent(() => ({
      'src/one.ts': "export const one = 'resolved';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
    }));
    const run1 = await runDispatch({
      dir: repoRoot, handoff: resolution1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    if (!run1.ok || run1.data.delivery.status !== 'delivered') {
      throw new Error(`expected the first resolution to deliver, got ${JSON.stringify(run1)}`);
    }
    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    // A second, fresh conflict on the newly-landed chain end.
    await writeFile(join(repoRoot, 'src', 'three.ts'), "export const three = 'main-v2';\n", 'utf8');
    git(repoRoot, 'add', '-A');
    git(repoRoot, 'commit', '-m', 'record: a second conflicting main change');

    const resolution2 = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution2.ok).toBe(false);
    if (resolution2.ok) return;
    expect(resolution2.error).toBe('SLICE_NOT_READY');
    expect(resolution2.detail).toMatchObject({ reason: 'resolution_limit', limit: 1, resolutions: [resolution1.data.handoffId] });
  });

  it('a resolution already on the chain does not count toward max_fixups_per_chain', async () => {
    await setupConflictedChain(repoRoot);
    await writeFile(
      join(repoRoot, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_fixups_per_chain: 1 }),
      'utf8',
    );

    const resolution1 = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution1.ok).toBe(true);
    if (!resolution1.ok) return;
    installFakeAgent(() => ({
      'src/one.ts': "export const one = 'resolved';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
    }));
    const run1 = await runDispatch({
      dir: repoRoot, handoff: resolution1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    if (!run1.ok || run1.data.delivery.status !== 'delivered') {
      throw new Error(`expected the resolution to deliver, got ${JSON.stringify(run1)}`);
    }
    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    // With exactly one resolution already on the chain and max_fixups_per_chain: 1, a fix-up
    // of s1 must still be authored -- a resolution never counts as a fix-up.
    const fixup = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1', fixup_context: 'F1: tighten it up' });
    expect(fixup.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Kept-clone recovery never lands a resolution's clone (Cold Redteam amendments,
// Hardening row 2, part of point 7): a stopped/failed resolution run's handoff carries
// merge_head and no slice, so a later dispatch's own kept-clone recovery -- which lands
// a candidate only when its handoff's `slice` field equals the sliceId being dispatched
// (`matchesSliceKind`, dispatch-background.ts) -- can never match it. The invariant is
// structural: a resolution handoff never has a `slice` field to match against.
// ---------------------------------------------------------------------------

describe('kept-clone recovery never lands a resolution run as a single-parent commit', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-keptclone-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it("a stopped resolution's kept clone never matches a later dispatch's slice/fix-up kind; the branch sha is unaffected", async () => {
    const { chainEndSha, mergeHeadSha } = await setupConflictedChain(repoRoot);

    // Manufactures a prior resolution run left behind exactly the way a watchdog kill or an
    // unconfirmed exit leaves one (landKeptWork's own mergeHead short-circuit never marks such a
    // clone kept for recovery to find in practice -- this fixture stands in for that edge so the
    // match-time guard is exercised directly, not merely inferred).
    const fakeResolutionHoId = 'HO-9701';
    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', `${fakeResolutionHoId}.md`),
      [
        '---',
        `id: ${fakeResolutionHoId}`,
        'title: Resolve a conflict fixture',
        'mode: implement',
        'write_scope: ["src/one.ts", "src/three.ts"]',
        `base_ref: dispatch/${WK_ID}`,
        `merge_head: ${mergeHeadSha}`,
        'web: false',
        'credentials: []',
        'data_mounts: []',
        'read_first: []',
        `work_item: ${WK_ID}`,
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["npm test"]',
        'status: draft',
        '---',
        '',
        '## Task',
        'Candidate fixture; never dispatched directly.',
        '',
      ].join('\n'),
      'utf8',
    );

    const fakeRunId = freshRunId();
    const runDir = join(repoRoot, '.agent-runs', 'runs', fakeResolutionHoId, fakeRunId);
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, 'state.json'),
      `${JSON.stringify({
        schema_version: 2, run_id: fakeRunId, handoff_id: fakeResolutionHoId, work_item: WK_ID,
        mode: 'implement', model: MODEL, status: 'failed', pid: 999999999, pgid: 999999999,
        started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z',
        completed_at: '2026-01-01T00:00:05.000Z', outcome: 'failed', delivery_status: null, branch: null,
        error: 'PIPELINE_FAILED: fixture stands in for a kept resolution clone.',
      }, null, 2)}\n`,
      'utf8',
    );
    const { getClonePathForRun } = await import('../packages/dispatch-core/src/clone.js');
    const clonePath = getClonePathForRun(fakeRunId);
    await mkdir(clonePath, { recursive: true });
    try {
      const { listKeptCloneCandidates } = await import('../packages/dispatch-core/src/dispatch-background.js');
      const candidates = await listKeptCloneCandidates(repoRoot, WK_ID, 's1', true);
      const candidate = candidates.find((c) => c.runId === fakeRunId);
      expect(candidate).toBeDefined();
      expect(candidate?.matchesSliceKind).toBe(false);

      // The real call-level path: a plain dispatch of s1 runs kept-clone recovery before
      // anything else, but never lands this candidate (matchesSliceKind is false), so the
      // chain's branch sha is exactly what it was before the call, whatever the call's own
      // outcome (the chain still conflicts with HEAD here, so admission refuses it for an
      // unrelated reason -- s4's own refusal, out of this slice's scope).
      const { launch } = makeMockLaunch();
      await dispatch({ dir: repoRoot, work_item: WK_ID, slice: 's1', launch });
      expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(chainEndSha);
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// resume: true on a chain whose end is a resolution (Cold Redteam amendments)
// ---------------------------------------------------------------------------

describe('resume: true on a chain whose end is a resolution', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-resume-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('refuses nothing_to_resume rather than reopening the resolution; branch unchanged', async () => {
    await setupConflictedChain(repoRoot);
    const resolution1 = await createResolutionHandoff({ dir: repoRoot, work_item: WK_ID });
    expect(resolution1.ok).toBe(true);
    if (!resolution1.ok) return;
    installFakeAgent(() => ({
      'src/one.ts': "export const one = 'resolved';\n",
      'src/three.ts': "export const three = 'chain-modified';\n",
    }));
    const run1 = await runDispatch({
      dir: repoRoot, handoff: resolution1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false, runId: freshRunId(),
    });
    if (!run1.ok || run1.data.delivery.status !== 'delivered') {
      throw new Error(`expected the resolution to deliver, got ${JSON.stringify(run1)}`);
    }
    const resolvedSha = run1.data.delivery.commitSha;
    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repoRoot, work_item: WK_ID, slice: 's1', resume: true, launch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('SLICE_NOT_READY');
      expect(result.detail).toMatchObject({ reason: 'nothing_to_resume' });
    }
    expect(calls.length).toBe(0);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(resolvedSha);
  });
});

// ---------------------------------------------------------------------------
// CLI --resolve-conflicts
// ---------------------------------------------------------------------------

async function loadDispatchCliRun(): Promise<(args: string[]) => Promise<number>> {
  const modulePath = join(process.cwd(), 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  return mod.run;
}

describe('the CLI --resolve-conflicts flag', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-resolve-cli-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('reaches the core and is accepted: a fresh work item with no unmerged delivery gets the core\'s own INVALID_HANDOFF refusal, not a flag-parsing failure', async () => {
    await bootstrapRepo(repoRoot);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      const exitCode = await runDispatchCli([
        'dispatch', '--dir', repoRoot, '--work-item', WK_ID, '--resolve-conflicts', '--json',
      ]);
      expect(exitCode).toBe(1);
      const logged = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).find((line) => line.startsWith('{')) ?? '{}');
      expect(logged.ok).toBe(false);
      expect(logged.error).toBe('INVALID_HANDOFF');
      expect(logged.message).toContain('no unmerged delivery');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
