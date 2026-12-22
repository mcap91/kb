/**
 * One branch per work item, proved end to end against the real `runDispatch()`
 * (mocked `spawnIsolated` -- the "fake tier" idiom shared with
 * dispatch-v2-e2e.test.ts and dispatch.test.ts: every clone/stage/land step
 * below is the real production code, only the worker process itself is
 * faked). Lighter-weight behaviors (admission refusal, merge, abandon) call
 * their production functions directly against hand-built fixtures instead of
 * re-running the pipeline, the same way the other dispatch-core suites do.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import { abandonDelivery } from '../packages/dispatch-core/src/abandon-delivery.js';
import { findWorkItemChainHead } from '../packages/dispatch-core/src/work-item-chain.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { ok as dispatchOk } from '../packages/dispatch-core/src/errors.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';

const MODEL = 'claude-sonnet-5';
const BACKEND = 'claude-saas';
const FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });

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

/** Every `dispatch/`/`abandoned/`/`salvage/` branch -- a stray `salvage/` branch would mean a kept-work regression (no code path creates one any more). */
function dispatchBranches(repoRoot: string): string[] {
  return git(repoRoot, 'branch', '--list', 'dispatch/*', 'abandoned/*', 'salvage/*')
    .split('\n')
    .map((line) => line.replace(/^\*?\s*/, '').trim())
    .filter((line) => line.length > 0);
}

/** Every `dispatch/` branch only. */
function workItemBranches(repoRoot: string): string[] {
  return git(repoRoot, 'branch', '--list', 'dispatch/*')
    .split('\n')
    .map((line) => line.replace(/^\*?\s*/, '').trim())
    .filter((line) => line.length > 0);
}

function commitSubjects(repoRoot: string, ref: string): string[] {
  const out = git(repoRoot, 'log', '--format=%s', ref);
  return out.length === 0 ? [] : out.split('\n');
}

/**
 * Stamps `.agent-runs/runs/<hoId>/<runId>/state.json` as `latestDeliveredRun`
 * (work-item-chain.ts) reads it: `runDispatch()` called standalone (not
 * through the background controller) never writes this file itself --
 * `dispatch-controller-entry.ts`'s `main()` does, after a real run. Finds
 * the one run dir `runDispatch` already created for `hoId` and fills in just
 * the fields that check reads.
 */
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

/** A work item whose `## Slices` table has two rows, each with its own `### Slice` section. */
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
    '| s1 | First slice | src/one.ts | | npm test | todo |',
    '| s2 | Second slice | src/two.ts | | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the first part.',
    '',
    '#### Acceptance',
    '',
    '- S1 is done',
    '',
    '### Slice s2',
    '',
    'Build the second part.',
    '',
    '#### Acceptance',
    '',
    '- S2 is done',
    '',
  ].join('\n');
}

/** A work item whose `## Slices` table has one row -- a work item builds a whole review after it. */
function wkTextOneSlice(workItem: string): string {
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
    '| s1 | First slice | src/one.ts | | npm test | todo |',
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

async function bootstrapRepo(repoRoot: string, workItem: string, wkContent: string = wkText(workItem)): Promise<void> {
  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir: repoRoot, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);

  await writeFile(join(repoRoot, 'README.md'), '# Fixture repo\n', 'utf8');
  await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'issues', `${workItem}.md`), wkContent, 'utf8');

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

/** Installs the one `spawnIsolated` mock every test in this file uses: writes `writes()`'s current files into the clone, then a FAKE_CLAUDE_JSON worker log. */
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

let savedHome: string | undefined;
let testHome: string | undefined;

beforeEach(async () => {
  vi.restoreAllMocks();
  savedHome = process.env.HOME;
  testHome = await mkdtemp(join(tmpdir(), 'kb-wib-home-'));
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

describe('one branch per work item (fake-tier pipeline)', () => {
  const WK_ID = 'WK-9531';
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-wib-repo-'));
    await bootstrapRepo(repoRoot, WK_ID);
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('two slices and a fix-up land as three commits on dispatch/<work item>, each parented on the one before, and the runs create no other branch', async () => {
    let writes: Record<string, string> = {};
    installFakeAgent(() => writes);

    // Slice s1: no chain yet, base_ref null.
    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    writes = { 'src/one.ts': 'export const one = 1;\n' };
    const r1 = await runDispatch({
      dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    if (r1.data.delivery.status !== 'delivered') throw new Error(`expected delivered, got ${r1.data.delivery.status}`);
    expect(r1.data.delivery.branch).toBe(`dispatch/${WK_ID}`);
    await stampDeliveredRun(repoRoot, s1.data.handoffId, `dispatch/${WK_ID}`);

    // Slice s2: cut from s1's delivery, base_ref = dispatch/<work item>.
    const s2 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's2' });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const s2Parsed = await parseHandoff(s2.data.handoffPath);
    expect(s2Parsed.ok && s2Parsed.data.base_ref).toBe(`dispatch/${WK_ID}`);
    writes = { 'src/two.ts': 'export const two = 2;\n' };
    const r2 = await runDispatch({
      dir: repoRoot, handoff: s2.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    if (r2.data.delivery.status !== 'delivered') throw new Error(`expected delivered, got ${r2.data.delivery.status}`);
    expect(r2.data.delivery.branch).toBe(`dispatch/${WK_ID}`);
    await stampDeliveredRun(repoRoot, s2.data.handoffId, `dispatch/${WK_ID}`);

    // Fix-up of the work item's last unmerged delivery (s2's own grants: src/two.ts).
    const fixup = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's2', fixup_context: 'F1: tighten it up' });
    expect(fixup.ok).toBe(true);
    if (!fixup.ok) return;
    writes = { 'src/two.ts': 'export const two = 22;\n' };
    const r3 = await runDispatch({
      dir: repoRoot, handoff: fixup.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false,
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    if (r3.data.delivery.status !== 'delivered') throw new Error(`expected delivered, got ${r3.data.delivery.status}`);
    expect(r3.data.delivery.branch).toBe(`dispatch/${WK_ID}`);

    // Exactly one branch beyond main, carrying all three deliveries in order.
    expect(dispatchBranches(repoRoot)).toEqual([`dispatch/${WK_ID}`]);
    const subjects = commitSubjects(repoRoot, `HEAD..dispatch/${WK_ID}`);
    expect(subjects).toEqual([`dispatch: ${fixup.data.handoffId}`, `dispatch: ${s2.data.handoffId}`, `dispatch: ${s1.data.handoffId}`]);
    // Each commit parented on the one before (not a merge, not a sibling).
    const tip = branchSha(repoRoot, `dispatch/${WK_ID}`);
    expect(tip).not.toBeNull();
    const parents = git(repoRoot, 'log', '--format=%P', `dispatch/${WK_ID}`).split('\n');
    expect(parents.every((line) => line.trim().split(' ').length === 1)).toBe(true);
  });

  it('a later slice/fix-up carries base_ref: dispatch/<work item>; a handoff whose base_ref differs is refused SLICE_NOT_READY not_on_chain_end', async () => {
    let writes: Record<string, string> = { 'src/one.ts': 'export const one = 1;\n' };
    installFakeAgent(() => writes);

    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);
    const r1 = await runDispatch({ dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    if (!r1.ok) throw new Error(String(r1.message));
    expect(r1.data.delivery.status).toBe('delivered');

    // A hand-authored handoff of the same work item declaring the wrong base_ref (none, while a chain exists).
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const badContent = [
      '---',
      'schema_version: 1',
      'id: "HO-9531"',
      'title: "Bad base_ref"',
      'mode: implement',
      'write_scope:',
      '  - src/two.ts',
      `base_ref: null`,
      `base_sha: "${head}"`,
      'web: false',
      'credentials: []',
      'data_mounts: []',
      'read_first: []',
      `work_item: ${WK_ID}`,
      'slice: s2',
      'acceptance:',
      '  - placeholder',
      'validation:',
      '  - npm test',
      'status: draft',
      '---',
      '',
      '# HO-9531: Bad base_ref',
      '',
    ].join('\n');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-9531.md'), badContent, 'utf8');

    const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', 'HO-9531.md'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const admission = await checkAdmission(parsed.data, repoRoot);
    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.error).toBe('SLICE_NOT_READY');
    expect(admission.detail).toMatchObject({ reason: 'not_on_chain_end', chain_end: `dispatch/${WK_ID}` });
  });

  it('a run whose branch tip moved while it ran lands nothing and ends conflict; a branch fully merged into HEAD is replaced by the next land', async () => {
    let writes: Record<string, string> = { 'src/one.ts': 'export const one = 1;\n' };
    installFakeAgent(() => writes);

    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);

    // Race: while this run's worker is "thinking", another delivery lands on dispatch/<work item> first.
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
      const indexPath = join(repoRoot, '.git', 'tmp-race-index');
      const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
      execFileSync('git', ['read-tree', base], { cwd: repoRoot, env: indexEnv });
      const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: 'export const racer = 1;\n' })
        .toString().trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},src/racer.ts`], { cwd: repoRoot, env: indexEnv });
      const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: indexEnv }).toString().trim();
      const commitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'kb-dispatch-test', GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'kb-dispatch-test', GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      const racingCommit = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', 'dispatch: HO-RACE'], { cwd: repoRoot, env: commitEnv })
        .toString().trim();
      execFileSync('git', ['update-ref', `refs/heads/dispatch/${WK_ID}`, racingCommit], { cwd: repoRoot });

      await mkdir(join(plan.cwd, 'src'), { recursive: true });
      await writeFile(join(plan.cwd, 'src', 'one.ts'), writes['src/one.ts'] ?? '', 'utf8');
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const r1 = await runDispatch({ dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.data.delivery.status).toBe('conflict');
    // The racing delivery, not this run's, is what's on the branch.
    expect(git(repoRoot, 'log', '-1', '--format=%s', `dispatch/${WK_ID}`)).toBe('dispatch: HO-RACE');

    // Now that branch is fully merged into HEAD (fast-forward): the next run replaces it instead of refusing.
    // Mother HEAD moved too (the run's own auto-commit touching the HO/response
    // files), so the two branches diverge from a common ancestor; a real merge
    // still leaves the dispatch branch's commit reachable from HEAD -- "stale".
    git(repoRoot, 'merge', '--no-ff', '-m', 'test: fold the racing delivery into HEAD', `dispatch/${WK_ID}`);
    const headAfterMerge = await findWorkItemChainHead(repoRoot, WK_ID);
    expect(headAfterMerge.ok && headAfterMerge.data).toBeNull();

    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    writes = { 'src/two.ts': 'export const two = 2;\n' };
    installFakeAgent(() => writes);
    const s2 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's2' });
    if (!s2.ok) throw new Error(s2.message);
    expect(s2.data.handoffId).not.toBe('HO-RACE');
    const r2 = await runDispatch({ dir: repoRoot, handoff: s2.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.data.delivery.status).toBe('delivered');
    // Exactly one dispatch/ branch -- the stale one was replaced, not kept alongside a new one.
    // (r1's own conflict landed no kept-work commit either -- its base had already moved past
    // the racing delivery, so the land itself conflicted too; its clone was only kept on disk.)
    expect(workItemBranches(repoRoot)).toEqual([`dispatch/${WK_ID}`]);
    expect(git(repoRoot, 'log', '-1', '--format=%s', `dispatch/${WK_ID}`)).toBe(`dispatch: ${s2.data.handoffId}`);
  });

});

describe('dispatch with mode: code_review + merge-delivery (fake-tier pipeline)', () => {
  const WK_ID = 'WK-9533';
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-wib-review-'));
    await bootstrapRepo(repoRoot, WK_ID, wkTextOneSlice(WK_ID));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('dispatch with work_item and mode: code_review reviews HEAD..dispatch/<work item>; merge-delivery merges and deletes that branch', async () => {
    let writes: Record<string, string> = { 'src/one.ts': 'export const one = 1;\n' };
    installFakeAgent(() => writes);

    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);
    const r1 = await runDispatch({ dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    if (!r1.ok) throw new Error(String(r1.message));
    expect(r1.data.delivery.status).toBe('delivered');
    await stampDeliveredRun(repoRoot, s1.data.handoffId, `dispatch/${WK_ID}`);

    const derived = await deriveReview({ dir: repoRoot, work_item: WK_ID });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.data.implementId).toBe(s1.data.handoffId);

    writes = {}; // advisory: a review changes nothing in the tree.
    const branchBefore = branchSha(repoRoot, `dispatch/${WK_ID}`);
    const r2 = await runDispatch({ dir: repoRoot, handoff: derived.data.reviewRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.data.delivery.status).toBe('no_changes');
    // No new branch was created for the review itself.
    expect(dispatchBranches(repoRoot)).toEqual([`dispatch/${WK_ID}`]);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(branchBefore);

    const merged = await mergeDelivery({ dir: repoRoot, work_item: WK_ID });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.data.mergedBranch).toBe(`dispatch/${WK_ID}`);
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBeNull();
    const headAfterMerge = await findWorkItemChainHead(repoRoot, WK_ID);
    expect(headAfterMerge.ok && headAfterMerge.data).toBeNull();
  });
});

describe('abandon-delivery (fake-tier pipeline)', () => {
  const WK_ID = 'WK-9532';
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-wib-abandon-'));
    await bootstrapRepo(repoRoot, WK_ID);
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('renames the branch to abandoned/<work item>/<sha>, and refuses while an implement run of the work item is active', async () => {
    let writes: Record<string, string> = { 'src/one.ts': 'export const one = 1;\n' };
    installFakeAgent(() => writes);

    const s1 = await createHandoff({ dir: repoRoot, work_item: WK_ID, slice: 's1' });
    if (!s1.ok) throw new Error(s1.message);
    const r1 = await runDispatch({ dir: repoRoot, handoff: s1.data.handoffRelativePath, model: MODEL, backend: BACKEND, preflight: false });
    if (!r1.ok) throw new Error(String(r1.message));
    expect(r1.data.delivery.status).toBe('delivered');
    const sha = branchSha(repoRoot, `dispatch/${WK_ID}`);
    expect(sha).not.toBeNull();

    // An active implement run of the same work item (a second handoff, hand-stamped running).
    const runDir = join(repoRoot, '.agent-runs', 'runs', 'HO-9532-OTHER', 'RUN-0001');
    await mkdir(runDir, { recursive: true });
    await writeFile(
      join(runDir, 'state.json'),
      `${JSON.stringify(
        { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999, work_item: WK_ID, slice: 's2', mode: 'implement' },
        null,
        2,
      )}\n`,
      'utf-8',
    );
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', 'HO-9532-OTHER.md'),
      [
        '---', 'schema_version: 1', 'id: "HO-9532-OTHER"', 'title: "Other"', 'mode: implement',
        'write_scope:', '  - src/two.ts', 'base_ref: null', 'web: false', 'credentials: []', 'data_mounts: []',
        'read_first: []', `work_item: ${WK_ID}`, 'slice: s2', 'acceptance:', '  - placeholder', 'validation:', '  - npm test',
        'status: draft', '---', '', '# HO-9532-OTHER: Other', '',
      ].join('\n'),
      'utf-8',
    );

    const blocked = await abandonDelivery({ dir: repoRoot, work_item: WK_ID, whole_branch: true });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error).toBe('ACTIVE_RUN_EXISTS');
    expect(blocked.message).toContain('HO-9532-OTHER');
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBe(sha);

    await rm(join(repoRoot, '.agent-runs', 'runs', 'HO-9532-OTHER'), { recursive: true, force: true });

    // The branch ends in a real delivery (s1), nothing unfinished to drop --
    // whole_branch: true gives the whole branch up, as this test's own title names.
    const result = await abandonDelivery({ dir: repoRoot, work_item: WK_ID, whole_branch: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      work_item: WK_ID,
      from: `dispatch/${WK_ID}`,
      to: `abandoned/${WK_ID}/${sha}`,
      sha,
      wholeBranchGivenUp: true,
      keptClonesDropped: [],
    });
    expect(branchSha(repoRoot, `dispatch/${WK_ID}`)).toBeNull();
    expect(branchSha(repoRoot, `abandoned/${WK_ID}/${sha}`)).toBe(sha);
  });
});
