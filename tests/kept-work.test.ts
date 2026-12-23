/**
 * The work item's one branch can carry a stopped run's own kept work: an `unfinished:` commit,
 * not yet a delivery. These tests cover the gates that read it — a fresh slice, a fix-up, a
 * review and a merge all wait on an unfinished tail that does not match what they are for, and
 * admission re-applies the same rule — plus a resumed chain reviewing and merging once its kept
 * work is finished off by a delivery.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { bootstrap } from '@kb/wiki-core';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import { runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import { dispatch, type DispatchCallOpts } from '../packages/dispatch-core/src/dispatch-background.js';
import { reopenChainEnd } from '../packages/dispatch-core/src/reopen-delivery.js';
import { walkChain } from '../packages/dispatch-core/src/work-item-chain.js';
import { acquireLock, releaseLockIfOwned } from '../packages/dispatch-core/src/file-lock.js';
import { ok as dispatchOk } from '../packages/dispatch-core/src/errors.js';
import { getClonePathForRun } from '../packages/dispatch-core/src/clone.js';
import { abandonDelivery } from '../packages/dispatch-core/src/abandon-delivery.js';
import type { CreateHandoffInput } from '../packages/dispatch-core/src/types.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const execFile = promisify(execFileCallback);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

// ---------------------------------------------------------------------------
// Section A/B fixture: a work item with a real "## Slices" table, so createHandoff and
// checkAdmission run the real slice-resolution and scope paths.
// ---------------------------------------------------------------------------

const WK_ID = 'WK-9301';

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
    '| s2 | Second slice | src/s2.ts | | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the S1 part.',
    '',
    '#### Acceptance',
    '',
    '- [ ] S1 works',
    '',
    '### Slice s2',
    '',
    'Build the S2 part.',
    '',
    '#### Acceptance',
    '',
    '- [ ] S2 works',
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
  await writeFile(join(dir, 'src', 's2.ts'), 'export const s2 = 1;\n');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

/** Hand-builds and commits `wiki/handoffs/<hoId>.md` on the mother's current branch, as a delivery's own handoff is authored. */
async function authorHandoff(dir: string, hoId: string, fields: { slice: string; fixupContext?: string }): Promise<void> {
  const path = join(dir, 'wiki', 'handoffs', `${hoId}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: ${hoId}`,
      `title: "Kept work fixture ${hoId}"`,
      'mode: implement',
      'write_scope: []',
      'base_ref: null',
      'web: false',
      'credentials: []',
      'read_first: []',
      `work_item: ${WK_ID}`,
      `slice: ${fields.slice}`,
      'acceptance:',
      '  - "AC-1: placeholder"',
      'validation: ["true"]',
      'status: draft',
      ...(fields.fixupContext !== undefined ? [`fixup_context: ${JSON.stringify(fields.fixupContext)}`] : []),
      '---',
      '',
      `# ${hoId}`,
      '',
    ].join('\n'),
    'utf-8',
  );
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `author ${hoId}`);
}

/** Commits `subject` onto `dispatch/<WK_ID>` (creating it the first time), with the given file writes/removals, then returns to the branch checked out before. */
function commitOnWorkItemBranch(
  dir: string,
  subject: string,
  changes: { write?: Record<string, string>; remove?: string[] } = {},
): string {
  const branch = `dispatch/${WK_ID}`;
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    git(dir, 'checkout', '-q', branch);
  } else {
    git(dir, 'checkout', '-q', '-b', branch);
  }
  for (const [rel, text] of Object.entries(changes.write ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  for (const rel of changes.remove ?? []) {
    rmSync(join(dir, rel));
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', subject);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

/**
 * Lands a plumbing commit directly on `dispatch/<workItem>`'s current tip, carrying EXACTLY the
 * tip's own tree (an empty commit, content-wise) under `subject` -- the pinned delivery identity,
 * same four values `delivery.ts`'s `DELIVERY_IDENTITY_ENV` carries. Used to hand-build a round's
 * "dispatch:" delivery on top of a reopen's own kept commit, or a kept commit that itself changes
 * nothing, without needing a real worker.
 */
function landPlumbingCommit(dir: string, workItem: string, subject: string): string {
  const branch = `dispatch/${workItem}`;
  const tip = git(dir, 'rev-parse', branch);
  const tree = git(dir, 'rev-parse', `${tip}^{tree}`);
  const newSha = execFileSync('git', ['commit-tree', tree, '-p', tip, '-m', subject], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_COMMITTER_NAME: 'kb-dispatch',
      GIT_COMMITTER_EMAIL: 'dispatch@kb.local',
      GIT_AUTHOR_NAME: 'kb-dispatch',
      GIT_AUTHOR_EMAIL: 'dispatch@kb.local',
    },
  }).toString().trim();
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, newSha], { cwd: dir });
  return newSha;
}

/** A stub `dispatch()` launch that starts nothing and reports success, recording every call. */
function makeMockLaunch(): { launch: DispatchCallOpts['launch']; calls: unknown[] } {
  const calls: unknown[] = [];
  const launch = (async (opts: unknown) => {
    calls.push(opts);
    return dispatchOk({
      runId: 'RUN-mock',
      handoffId: 'HO-mock',
      model: 'claude-sonnet-5',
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

describe('createHandoff resumes or waits on kept work', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-create-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function input(overrides: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
    return { dir: repo, work_item: WK_ID, slice: 's1', ...overrides };
  }

  it('an unfinished tail of s1 refuses a dispatch of s2, naming s1, the kind and the kept commit, writing no handoff', async () => {
    await authorHandoff(repo, 'HO-9101', { slice: 's1' });
    const kept = commitOnWorkItemBranch(repo, 'unfinished: HO-9101', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const result = await createHandoff(input({ slice: 's2' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_work');
    expect((result.detail as { slice: string }).slice).toBe('s1');
    expect((result.detail as { kind: string }).kind).toBe('slice');
    expect(result.message).toContain('s1');
    expect(result.message).toContain(kept);

    const after = await readdir(join(repo, 'wiki', 'handoffs'));
    expect(after).toEqual(before);
  });

  it('an unfinished tail of s1 (slice) refuses a fix-up of s1 (the other kind), naming the kind', async () => {
    // A clean delivery first, so the branch's chain head carries a delivery (fixupHead resolves);
    // the kept work on top is slice s1, kind "slice" — the fix-up being dispatched is the other kind.
    await authorHandoff(repo, 'HO-9150', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9150', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await authorHandoff(repo, 'HO-9102', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9102', { write: { 'src/s1.ts': 'export const s1 = 3;\n' } });

    const result = await createHandoff(input({ slice: 's1', fixup_context: 'fix the thing' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_work');
    expect((result.detail as { kind: string }).kind).toBe('slice');
  });

  it('a dispatch of the matching slice writes its handoff on the branch and is not refused already_delivered', async () => {
    await authorHandoff(repo, 'HO-9103', { slice: 's1' });
    const keptSha = commitOnWorkItemBranch(repo, 'unfinished: HO-9103', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const result = await createHandoff(input({ slice: 's1' }));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got ${result.error}: ${result.message}`);
    expect(result.data.resumedFrom).toEqual([keptSha]);

    const parsed = await parseHandoff(result.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(`dispatch/${WK_ID}`);
  });

  it('two unfinished commits of s1 are named newest first; a slice with no kept work names none', async () => {
    await authorHandoff(repo, 'HO-9105', { slice: 's1' });
    const older = commitOnWorkItemBranch(repo, 'unfinished: HO-9105', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await authorHandoff(repo, 'HO-9106', { slice: 's1' });
    const newer = commitOnWorkItemBranch(repo, 'unfinished: HO-9106', { write: { 'src/s1.ts': 'export const s1 = 3;\n' } });

    const resumed = await createHandoff(input({ slice: 's1' }));
    if (!resumed.ok) throw new Error(`expected ok, got ${resumed.error}: ${resumed.message}`);
    expect(resumed.data.resumedFrom).toEqual([newer, older]);
  });

  it('a first dispatch of a slice, on no branch, carries no resumedFrom', async () => {
    const first = await createHandoff(input({ slice: 's1' }));
    if (!first.ok) throw new Error(`expected ok, got ${first.error}: ${first.message}`);
    expect(first.data.resumedFrom).toBeUndefined();
  });

  it('a branch of only unfinished: commits of s1 lets a dispatch of s1 through with no head-evidence check', async () => {
    await authorHandoff(repo, 'HO-9104', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9104', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    // No delivered run or evidence exists anywhere — a head-evidence check would refuse
    // no_head_evidence. It does not run.
    const result = await createHandoff(input({ slice: 's1' }));
    expect(result.ok).toBe(true);
  });

  it('a branch of only unfinished: commits refuses a fix-up as for a work item with no unmerged delivery', async () => {
    await authorHandoff(repo, 'HO-9105', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9105', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const result = await createHandoff(input({ slice: 's1', fixup_context: 'fix the thing' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('INVALID_HANDOFF');
    expect(result.message).toContain('has none');
  });

  it('a resume whose kept work changes a path outside the current write_scope is refused unfinished_out_of_scope, naming the path', async () => {
    await authorHandoff(repo, 'HO-9106', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9106', { write: { 'src/other.ts': 'export const other = 1;\n' } });

    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const result = await createHandoff(input({ slice: 's1' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_out_of_scope');
    expect((result.detail as { paths: string[] }).paths).toContain('src/other.ts');
    expect(result.message).toContain('src/other.ts');

    const after = await readdir(join(repo, 'wiki', 'handoffs'));
    expect(after).toEqual(before);
  });

  it('a resume whose kept work deletes an exact-file write_scope entry is refused unfinished_out_of_scope, naming the entry', async () => {
    await authorHandoff(repo, 'HO-9107', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9107', { remove: ['src/s1.ts'] });

    const result = await createHandoff(input({ slice: 's1' }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_out_of_scope');
    expect((result.detail as { paths: string[] }).paths).toContain('src/s1.ts');
  });

  it('already_delivered at the chain end names resume: true; an earlier member\'s own delivery keeps the fix-up-only text', async () => {
    await authorHandoff(repo, 'HO-9108', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9108', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await authorHandoff(repo, 'HO-9109', { slice: 's2' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9109', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    // s2 (HO-9109) is the chain end's own delivery.
    const chainEnd = await createHandoff(input({ slice: 's2' }));
    expect(chainEnd.ok).toBe(false);
    if (chainEnd.ok) return;
    expect(chainEnd.error).toBe('SLICE_NOT_READY');
    expect((chainEnd.detail as { reason: string }).reason).toBe('already_delivered');
    expect(chainEnd.message).toContain('resume: true');
    expect(chainEnd.message).toContain('fix-up');

    // s1 (HO-9108) was delivered by an earlier member, not the chain end.
    const earlier = await createHandoff(input({ slice: 's1' }));
    expect(earlier.ok).toBe(false);
    if (earlier.ok) return;
    expect(earlier.error).toBe('SLICE_NOT_READY');
    expect((earlier.detail as { reason: string }).reason).toBe('already_delivered');
    expect(earlier.message).not.toContain('resume: true');
    expect(earlier.message).toContain('fix-up');
  });
});

describe('createHandoff enforces the resume limit (max_resumes_per_slice)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-resume-limit-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function input(overrides: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
    return { dir: repo, work_item: WK_ID, slice: 's1', ...overrides };
  }

  // The counting is by commit, never by diff content -- a stop that lands an "effectively
  // empty" commit (landKeptWork's own no-delta/out-of-scope/secret cases) still adds one
  // `unfinished:` commit to the tail and counts once toward the limit, the same as any other.
  it('with no max_resumes_per_slice key, a slice resumes after three stopped runs and is refused resume_limit after four', async () => {
    await authorHandoff(repo, 'HO-9210', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9210', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await authorHandoff(repo, 'HO-9211', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9211', { write: { 'src/s1.ts': 'export const s1 = 3;\n' } });
    await authorHandoff(repo, 'HO-9212', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9212', { write: { 'src/s1.ts': 'export const s1 = 4;\n' } });

    const third = await createHandoff(input({ slice: 's1' }));
    expect(third.ok).toBe(true);

    await authorHandoff(repo, 'HO-9213', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9213', { write: { 'src/s1.ts': 'export const s1 = 5;\n' } });

    const fourth = await createHandoff(input({ slice: 's1' }));
    expect(fourth.ok).toBe(false);
    if (fourth.ok) return;
    expect(fourth.error).toBe('SLICE_NOT_READY');
    expect((fourth.detail as { reason: string }).reason).toBe('resume_limit');
    expect((fourth.detail as { count: number }).count).toBe(4);
    expect((fourth.detail as { limit: number }).limit).toBe(3);
    expect(fourth.message).toContain('max_resumes_per_slice');
  });

  it('a max_resumes_per_slice of 1 refuses after two', async () => {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_resumes_per_slice: 1 }),
    );

    await authorHandoff(repo, 'HO-9220', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9220', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const first = await createHandoff(input({ slice: 's1' }));
    expect(first.ok).toBe(true);

    await authorHandoff(repo, 'HO-9221', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9221', { write: { 'src/s1.ts': 'export const s1 = 3;\n' } });

    const second = await createHandoff(input({ slice: 's1' }));
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe('SLICE_NOT_READY');
    expect((second.detail as { reason: string }).reason).toBe('resume_limit');
    expect((second.detail as { limit: number }).limit).toBe(1);
  });
});

describe('dispatch resume: true reopens the chain end', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('leaves one unfinished: commit carrying T\'s tree and parent, pinned identity; writes a handoff with base_ref, and returns reopened + resumedFrom', async () => {
    await authorHandoff(repo, 'HO-9801', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9801', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await writeDeliveredRun(repo, 'HO-9801');
    await writeEvidence(repo, 'HO-9801');
    await authorHandoff(repo, 'HO-9802', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9802', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(result.data.reopened).toEqual({ handoff: 'HO-9802', sha: tSha });
    expect(result.data.resumedFrom).toHaveLength(1);
    const keptSha = result.data.resumedFrom![0]!;

    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(keptSha);
    expect(git(repo, 'log', '-1', '--format=%s', keptSha)).toBe('unfinished: HO-9802');
    expect(git(repo, 'rev-parse', `${keptSha}^{tree}`)).toBe(git(repo, 'rev-parse', `${tSha}^{tree}`));
    expect(git(repo, 'rev-parse', `${keptSha}^`)).toBe(git(repo, 'rev-parse', `${tSha}^`));
    expect(git(repo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', keptSha)).toBe(
      'kb-dispatch <dispatch@kb.local>|kb-dispatch <dispatch@kb.local>',
    );

    const launchedOpts = calls[0] as { handoff: string };
    const parsed = await parseHandoff(join(repo, launchedOpts.handoff));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(`dispatch/${WK_ID}`);
  });

  it('refuses nothing_to_resume with no unmerged branch, and calls no launch', async () => {
    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's1', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('nothing_to_resume');
    expect(calls).toHaveLength(0);
    expect(() => git(repo, 'rev-parse', `refs/heads/dispatch/${WK_ID}`)).toThrow();
  });

  it('refuses nothing_to_resume when the branch already ends in unfinished work, branch unchanged', async () => {
    await authorHandoff(repo, 'HO-9803', { slice: 's1' });
    const kept = commitOnWorkItemBranch(repo, 'unfinished: HO-9803', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's1', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('nothing_to_resume');
    expect(calls).toHaveLength(0);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(kept);
  });

  it('refuses nothing_to_resume when the chain end delivers another slice, naming it; branch unchanged', async () => {
    await authorHandoff(repo, 'HO-9804', { slice: 's1' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9804', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('nothing_to_resume');
    expect((result.detail as { handoff: string }).handoff).toBe('HO-9804');
    expect((result.detail as { slice: string }).slice).toBe('s1');
    expect(calls).toHaveLength(0);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(tSha);
  });

  it('refuses ACTIVE_RUN_EXISTS while the start lock is held; branch unchanged', async () => {
    await authorHandoff(repo, 'HO-9805', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9805', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    await mkdir(join(repo, '.agent-runs', 'locks'), { recursive: true });
    const lockPath = join(repo, '.agent-runs', 'locks', `start-${WK_ID}.lock`);
    const held = await acquireLock(lockPath, 30_000, 'another-handoff');
    expect(held.acquired).toBe(true);
    try {
      const { launch, calls } = makeMockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ACTIVE_RUN_EXISTS');
      expect(calls).toHaveLength(0);
      expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(tSha);
    } finally {
      if (held.acquired) await releaseLockIfOwned(lockPath, held.token);
    }
  });

  it('refuses ACTIVE_RUN_EXISTS while an implement run of the work item is active; branch unchanged', async () => {
    await authorHandoff(repo, 'HO-9806', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9806', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const activeRunDir = join(repo, '.agent-runs', 'runs', 'HO-9850', 'RUN-00000000-0000-4000-8000-00000000a901');
    await mkdir(activeRunDir, { recursive: true });
    await writeFile(
      join(activeRunDir, 'state.json'),
      JSON.stringify({
        schema_version: 2, work_item: WK_ID, mode: 'implement', status: 'running',
        pid: process.pid, heartbeat_at: new Date().toISOString(),
      }),
      'utf8',
    );

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect((result.detail as { handoffId: string }).handoffId).toBe('HO-9850');
    expect(calls).toHaveLength(0);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(tSha);
  });
});

describe('dispatch resume: true undoes the reopen on a refusal before launch, and stays after', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-undo-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('a resume_limit refusal from createHandoff undoes the reopen: "was undone", detail.reopen.undone true, branch back at T', async () => {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'limits.json'),
      JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_resumes_per_slice: 1 }),
    );
    // A stopped run's own kept commit of s2, then a delivery directly on top of it: walkChain
    // absorbs the kept commit into the delivery, so T is the chain end with an empty tail today.
    // Reopening T exposes that absorbed kept commit again (U's parent is T's own parent), so the
    // tail becomes two commits long against a limit of one.
    await authorHandoff(repo, 'HO-9809', { slice: 's2' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9809', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    await authorHandoff(repo, 'HO-9810', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9810', { write: { 'src/s2.ts': 'export const s2 = 3;\n' } });

    const { launch, calls } = makeMockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('resume_limit');
    expect(result.message).toContain('was undone');
    const reopenDetail = (result.detail as { reopen: { handoff: string; sha: string; kept: string; undone: boolean } }).reopen;
    expect(reopenDetail.handoff).toBe('HO-9810');
    expect(reopenDetail.sha).toBe(tSha);
    expect(reopenDetail.undone).toBe(true);
    expect(calls).toHaveLength(0);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(tSha);
  });

  it('a launch refusal before a controller is spawned undoes the reopen: "was undone", branch back at T', async () => {
    await authorHandoff(repo, 'HO-9811', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9811', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const calls: unknown[] = [];
    const launch = (async (opts: unknown) => {
      calls.push(opts);
      return { ok: false as const, error: 'MODEL_NOT_FOUND' as const, message: 'no such model', detail: {} };
    }) as DispatchCallOpts['launch'];

    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(result.message).toContain('no such model');
    expect(result.message).toContain('was undone');
    expect((result.detail as { reopen: { undone: boolean } }).reopen.undone).toBe(true);
    expect(calls).toHaveLength(1);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(tSha);
  });

  it('a launch refusal after a controller was spawned does not undo the reopen: "stays", detail.reopen.undone false, branch stays at U', async () => {
    await authorHandoff(repo, 'HO-9812', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9812', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const launch = (async () => ({
      ok: false as const,
      error: 'BACKGROUND_LAUNCH_FAILED' as const,
      message: 'Controller process exited before start gate was satisfied.',
      detail: { runId: 'RUN-spawned-0001', controllerPid: 54321, controllerSpawned: true },
    })) as DispatchCallOpts['launch'];

    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
    expect(result.message).toContain('stays');
    expect((result.detail as { reopen: { undone: boolean } }).reopen.undone).toBe(false);

    const afterSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
    expect(afterSha).not.toBe(tSha);
    expect(git(repo, 'log', '-1', '--format=%s', afterSha)).toBe('unfinished: HO-9812');
  });

  it('a held lock at the undo leaves the reopen in place: "stays", detail.reopen.undone false', async () => {
    await authorHandoff(repo, 'HO-9813', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9813', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const lockPath = join(repo, '.agent-runs', 'locks', `start-${WK_ID}.lock`);
    const launch = (async () => {
      await mkdir(join(repo, '.agent-runs', 'locks'), { recursive: true });
      const held = await acquireLock(lockPath, 30_000, 'external-holder');
      if (!held.acquired) throw new Error('test setup: could not hold the lock');
      return { ok: false as const, error: 'MODEL_NOT_FOUND' as const, message: 'no such model', detail: {} };
    }) as DispatchCallOpts['launch'];

    try {
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('stays');
      expect((result.detail as { reopen: { undone: boolean } }).reopen.undone).toBe(false);

      const afterSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
      expect(afterSha).not.toBe(tSha);
      expect(git(repo, 'log', '-1', '--format=%s', afterSha)).toBe('unfinished: HO-9813');
    } finally {
      await rm(lockPath, { force: true });
    }
  });

  it('a thrown error after the reopen returns BACKGROUND_LAUNCH_FAILED with the "stays" sentence, undone false, branch stays at U', async () => {
    await authorHandoff(repo, 'HO-9814', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9814', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const launch = (async () => {
      throw new Error('boom');
    }) as DispatchCallOpts['launch'];

    const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BACKGROUND_LAUNCH_FAILED');
    expect(result.message).toContain('unexpected error');
    expect(result.message).toContain('boom');
    expect(result.message).toContain('stays');
    expect((result.detail as { cause: string }).cause).toBe('boom');
    expect((result.detail as { reopen: { undone: boolean } }).reopen.undone).toBe(false);

    const afterSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
    expect(afterSha).not.toBe(tSha);
    expect(git(repo, 'log', '-1', '--format=%s', afterSha)).toBe('unfinished: HO-9814');
  });
});

describe('the resume limit counts reopens (max_resumes_per_slice)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-limit-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('with no max_resumes_per_slice key, three reopen-and-deliver rounds pass and the fourth refuses resume_limit, branch back at the last delivery, undone true', async () => {
    await authorHandoff(repo, 'HO-9900', { slice: 's2' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9900', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    let lastDeliverySha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);

    for (let round = 1; round <= 3; round += 1) {
      const { launch } = makeMockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const writtenHandoff = await parseHandoff(join(repo, result.data.handoffRelativePath));
      if (!writtenHandoff.ok) throw new Error(writtenHandoff.message);
      lastDeliverySha = landPlumbingCommit(repo, WK_ID, `dispatch: ${writtenHandoff.data.id}`);
    }

    const { launch: launch4 } = makeMockLaunch();
    const fourth = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch: launch4 });
    expect(fourth.ok).toBe(false);
    if (fourth.ok) return;
    expect(fourth.error).toBe('SLICE_NOT_READY');
    expect((fourth.detail as { reason: string }).reason).toBe('resume_limit');
    expect((fourth.detail as { reopen: { undone: boolean } }).reopen.undone).toBe(true);
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(lastDeliverySha);
  });
});

describe('a reopen keeps the chain\'s fix-up count; a reopened fix-up delivery still counts once', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-fixup-count-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function countFixups(): Promise<number> {
    const chain = await walkChain(repo, `dispatch/${WK_ID}`);
    if (!chain.ok) throw new Error(chain.message);
    return chain.data.membersNewestFirst.filter((m) => (m.handoff.fixup_context ?? '').trim() !== '').length;
  }

  it('the fix-up count is unchanged by two reopen rounds of a plain slice, and a reopened fix-up still counts once', async () => {
    // (a) A fix-up earlier in the chain (s1), then a plain delivery of s2: the fix-up count is 1
    // before any reopen of s2, and still 1 after two reopen-and-deliver rounds of s2 -- neither
    // round is itself a fix-up, so reopening s2 never touches the count a fix-up elsewhere set.
    await authorHandoff(repo, 'HO-9960', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9960', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    await authorHandoff(repo, 'HO-9961', { slice: 's1', fixupContext: 'fix s1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9961', { write: { 'src/s1.ts': 'export const s1 = 3;\n' } });
    await writeDeliveredRun(repo, 'HO-9961');
    await writeEvidence(repo, 'HO-9961');
    await authorHandoff(repo, 'HO-9962', { slice: 's2' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9962', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    expect(await countFixups()).toBe(1);

    for (let round = 1; round <= 2; round += 1) {
      const { launch } = makeMockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', resume: true, launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const writtenHandoff = await parseHandoff(join(repo, result.data.handoffRelativePath));
      if (!writtenHandoff.ok) throw new Error(writtenHandoff.message);
      landPlumbingCommit(repo, WK_ID, `dispatch: ${writtenHandoff.data.id}`);
      expect(await countFixups()).toBe(1);
    }

    // (b) A chain whose end is itself a fix-up delivery: resuming it with resume: true and the
    // same fixup_context reopens it, the handoff dispatch writes carries that fixup_context, and
    // after a hand-made delivery of that handoff the chain's fix-up count is exactly one higher
    // than before the original fix-up (never two -- the reopened T never counts, only its
    // replacement does).
    const beforeOriginalFixup = await countFixups();
    await authorHandoff(repo, 'HO-9980', { slice: 's2', fixupContext: 'fix s2 round 1' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9980', { write: { 'src/s2.ts': 'export const s2 = 3;\n' } });
    expect(await countFixups()).toBe(beforeOriginalFixup + 1);

    const { launch, calls } = makeMockLaunch();
    const reopenResult = await dispatch({
      dir: repo, work_item: WK_ID, slice: 's2', fixup_context: 'fix s2 round 1', resume: true, launch,
    });
    expect(reopenResult.ok).toBe(true);
    if (!reopenResult.ok) return;
    expect(reopenResult.data.reopened).toEqual({ handoff: 'HO-9980', sha: tSha });
    expect(calls).toHaveLength(1);

    const resumedHandoff = await parseHandoff(join(repo, reopenResult.data.handoffRelativePath));
    if (!resumedHandoff.ok) throw new Error(resumedHandoff.message);
    expect(resumedHandoff.data.fixup_context).toBe('fix s2 round 1');

    landPlumbingCommit(repo, WK_ID, `dispatch: ${resumedHandoff.data.id}`);
    expect(await countFixups()).toBe(beforeOriginalFixup + 1);
  });
});

describe('checkAdmission re-applies the unfinished-work gate', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-admission-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses unfinished_work when a kept commit of another slice lands after the handoff was written', async () => {
    // HO-9201 is a fix-up of s1, built on a clean delivery (no tail at authoring time).
    await authorHandoff(repo, 'HO-9200', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'dispatch: HO-9200', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const written = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1', fixup_context: 'fix the thing' });
    expect(written.ok).toBe(true);
    if (!written.ok) throw new Error(`expected ok, got ${written.error}: ${written.message}`);

    // A different run of the work item ends and lands its own kept work — slice s2, not s1 — before this run's admission.
    await authorHandoff(repo, 'HO-9202', { slice: 's2' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9202', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });

    const parsed = await parseHandoff(written.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await checkAdmission(parsed.data, repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_work');
    expect((result.detail as { slice: string }).slice).toBe('s2');
  });

  it('refuses unfinished_out_of_scope when a later kept commit of the same slice lands out of scope before admission', async () => {
    // The branch holds only unfinished work for s1 — no delivery, no head-evidence check.
    await authorHandoff(repo, 'HO-9203', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9203', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    const written = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(written.ok).toBe(true);
    if (!written.ok) throw new Error(`expected ok, got ${written.error}: ${written.message}`);

    // A different run of the same slice lands more kept work, now touching a path outside scope.
    await authorHandoff(repo, 'HO-9230', { slice: 's1' });
    commitOnWorkItemBranch(repo, 'unfinished: HO-9230', { write: { 'src/other.ts': 'export const other = 1;\n' } });

    const parsed = await parseHandoff(written.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await checkAdmission(parsed.data, repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_out_of_scope');
    expect((result.detail as { paths: string[] }).paths).toContain('src/other.ts');
  });
});

// ---------------------------------------------------------------------------
// Section C/D fixture: no "## Slices" table at all (undeliveredSlices then requires nothing,
// exactly as the rest of the merge-delivery suite relies on) — deriveReview and mergeDelivery,
// and a resumed chain through both.
// ---------------------------------------------------------------------------

async function initMergeRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  await writeFile(join(dir, '.gitignore'), '.agent-runs/\n');
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 }] }),
  );
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

async function workItemOf(dir: string, handoffId: string): Promise<string> {
  const content = await readFile(join(dir, 'wiki', 'handoffs', `${handoffId}.md`), 'utf8');
  const match = content.match(/^work_item:\s*"?([^"\n]+)"?\s*$/m);
  if (!match) throw new Error(`${handoffId}.md has no work_item field`);
  return match[1]!;
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
}

function makeImplementHO(id: string, title: string, workItem: string, fixupContext?: string, slice?: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: implement',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    'base_ref:',
    ...(slice !== undefined ? [`slice: "${slice}"`] : []),
    ...(fixupContext !== undefined ? [`fixup_context: ${JSON.stringify(fixupContext)}`] : []),
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

const REVIEWED_RUN = 'RUN-00000000-0000-4000-8000-000000000001';
const REVIEWED_SHA_STAMP = '__REVIEWED_SHA__';

function makeReviewHO(id: string, title: string, baseRef: string, workItem: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: code_review',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    `base_ref: ${baseRef}`,
    `reviewed_run: "${REVIEWED_RUN}"`,
    `reviewed_sha: "${REVIEWED_SHA_STAMP}"`,
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

function makeReviewResponse(subject: string): string {
  const payload = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'reviewer',
    reported_subject: subject,
    reported_outcome: 'no_findings',
    summary: 'Review complete',
    findings: [],
    finding_counts: { total: 0, blocking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    reviewed_controls: [],
    kind: null,
  };
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    'recovery_outcome: no_findings',
    'recovery_valid: true',
    'worker_report_chars: 500',
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    'Some review narration text.',
    '',
    '```kb-dispatch-recovery.v1',
    JSON.stringify(payload, null, 2),
    '```',
    '',
    '## Recovery Signal',
    '',
    '**Reported outcome:** no_findings',
    '',
    'Review complete',
    '',
  ].join('\n');
}

async function writeDeliveredRun(dir: string, handoffId: string): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const stateDir = join(dir, '.agent-runs', 'runs', handoffId, REVIEWED_RUN);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ schema_version: 2, outcome: 'delivered', branch: `dispatch/${workItem}`, completed_at: '2026-11-09T00:00:01.000Z' }),
  );
}

function passingTestStepResult(): Record<string, unknown> {
  return {
    name: 'test',
    argv: ['bash', '-c', 'exit 0'],
    network: false,
    exit_code: 0,
    signal: null,
    timed_out: false,
    duration_ms: 1,
    stdout_tail: '',
    stderr_tail: '',
    output_truncated: false,
    result: 'pass',
  };
}

async function writeEvidence(dir: string, handoffId: string): Promise<void> {
  const { loadValidationRegistry, validationRegistryFingerprint } = await import('../packages/dispatch-core/src/repo-config.js');
  const workItem = await workItemOf(dir, handoffId);
  const { stdout } = await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: dir });
  const path = join(dir, '.agent-runs', 'runs', handoffId, REVIEWED_RUN, 'validation-evidence.json');
  await mkdir(join(path, '..'), { recursive: true });
  const loaded = await loadValidationRegistry(dir);
  const registryFingerprint = validationRegistryFingerprint(loaded.ok ? loaded.data : null);
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      handoff_id: handoffId,
      run_id: REVIEWED_RUN,
      delivery_branch: `dispatch/${workItem}`,
      delivery_sha: stdout.trim(),
      registry_fingerprint: registryFingerprint,
      started_at: '2026-11-09T00:00:00.000Z',
      completed_at: '2026-11-09T00:00:01.000Z',
      setup: null,
      commands: [passingTestStepResult()],
      outcome: 'pass',
    }),
  );
}

/**
 * Lands `handoffId`'s delivery commit (subject `dispatch: <handoffId>`) on `dispatch/<work item>`,
 * stamps any review HO whose `base_ref` marks it as reviewing this handoff with the real delivery
 * sha, and writes a delivered run + passing evidence for it — as `createDeliveryBranch` does in
 * the rest of this suite's sibling file, trimmed to what this file's fixtures need.
 */
async function deliverChainCommit(
  dir: string,
  handoffId: string,
  files: Record<string, string>,
): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const branchName = `dispatch/${workItem}`;
  const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  const baseBranch = stdout.trim();
  let exists = true;
  try {
    await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: dir });
  } catch {
    exists = false;
  }
  if (exists) {
    await execFile('git', ['checkout', branchName], { cwd: dir });
  } else {
    await execFile('git', ['checkout', '-b', branchName], { cwd: dir });
  }
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', `dispatch: ${handoffId}`], { cwd: dir });
  const deliverySha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await execFile('git', ['checkout', baseBranch], { cwd: dir });

  const handoffsDir = join(dir, 'wiki', 'handoffs');
  const reviewMarker = `dispatch/${handoffId}`;
  for (const file of await readdir(handoffsDir)) {
    const content = await readFile(join(handoffsDir, file), 'utf8');
    if (content.includes(`base_ref: ${reviewMarker}\n`) && content.includes(REVIEWED_SHA_STAMP)) {
      await writeFile(join(handoffsDir, file), content.replace(REVIEWED_SHA_STAMP, deliverySha));
    }
  }
  if ((await execFile('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim() !== '') {
    await execFile('git', ['commit', '-a', '-m', `derive-review stamps for ${handoffId}`], { cwd: dir });
  }
  await writeDeliveredRun(dir, handoffId);
  await writeEvidence(dir, handoffId);
}

/** Lands a kept commit (subject `unfinished: <handoffId>`) on `dispatch/<work item>` — never delivered, never reviewed. */
async function keepChainCommit(dir: string, handoffId: string, files: Record<string, string>): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const branchName = `dispatch/${workItem}`;
  const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  const baseBranch = stdout.trim();
  let exists = true;
  try {
    await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: dir });
  } catch {
    exists = false;
  }
  if (exists) {
    await execFile('git', ['checkout', branchName], { cwd: dir });
  } else {
    await execFile('git', ['checkout', '-b', branchName], { cwd: dir });
  }
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', `unfinished: ${handoffId}`], { cwd: dir });
  await execFile('git', ['checkout', baseBranch], { cwd: dir });
}

describe('deriveReview and mergeDelivery wait on kept work', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'kb-kept-work-review-'));
    await initMergeRepo(repoDir);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('dispatch with mode: code_review refuses unfinished_work while the branch has an unfinished tail', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-9302', undefined, 's1') }, 'add implement HO');
    await deliverChainCommit(repoDir, 'HO-0001', { 's1.ts': 'export const s1 = 1;\n' });
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Fix thing', 'WK-9302', undefined, 's2') }, 'add implement HO');
    await keepChainCommit(repoDir, 'HO-0002', { 's2-kept.ts': 'export const kept = 1;\n' });

    const result = await deriveReview({ dir: repoDir, work_item: 'WK-9302' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_work');
  });

  it('mergeDelivery refuses unfinished_work while the branch has an unfinished tail', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0003.md': makeImplementHO('HO-0003', 'Implement thing', 'WK-9303', undefined, 's1') }, 'add implement HO');
    await deliverChainCommit(repoDir, 'HO-0003', { 's1.ts': 'export const s1 = 1;\n' });
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0004.md': makeImplementHO('HO-0004', 'Fix thing', 'WK-9303', undefined, 's2') }, 'add implement HO');
    await keepChainCommit(repoDir, 'HO-0004', { 's2-kept.ts': 'export const kept = 1;\n' });

    const beforeHead = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: 'WK-9303' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('unfinished_work');
    expect(await headSha(repoDir)).toBe(beforeHead);
  });
});

describe('a resumed chain reviews and merges', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'kb-kept-work-merge-'));
    await initMergeRepo(repoDir);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('absorbs a kept commit into the delivery that finishes it, and merges a later kept-then-fixed-up commit', async () => {
    const workItem = 'WK-9304';
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Slice one', workItem, undefined, 's1'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Slice two', workItem, undefined, 's2'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review', 'dispatch/HO-0002', workItem),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('HO-0002'),
        'wiki/handoffs/HO-0004.md': makeImplementHO('HO-0004', 'Fix slice two', workItem, 'fix the thing', 's2'),
      },
      'add handoffs',
    );

    await deliverChainCommit(repoDir, 'HO-0001', { 's1.ts': 'export const s1 = 1;\n' });
    await keepChainCommit(repoDir, 'HO-0002', { 's2-kept.ts': 'export const kept = 1;\n' });
    await deliverChainCommit(repoDir, 'HO-0002', { 's2.ts': 'export const s2 = 1;\n' });
    // A kept commit landing after the governing review (HO-0003, reviewed_sha = HO-0002's
    // delivery) is allowed once a fix-up delivery (HO-0004) follows it.
    await keepChainCommit(repoDir, 'HO-0004', { 's2-fix-kept.ts': 'export const fixKept = 1;\n' });
    await deliverChainCommit(repoDir, 'HO-0004', { 's2-fix.ts': 'export const fix = 1;\n' });

    const result = await mergeDelivery({ dir: repoDir, work_item: workItem });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.reviewId).toBe('HO-0003');
    // Three deliveries (HO-0001, HO-0002, HO-0004) — the same count as a chain with no kept
    // commits at all: a kept commit is never a member, so it never inflates this count.
    expect(result.data.implementDeliveries).toBe(3);
    await execFile('git', ['cat-file', '-e', 'HEAD:s2-fix.ts'], { cwd: repoDir });
  });
});

// ---------------------------------------------------------------------------
// Real pipeline: a stopped run's kept commit on dispatch/<work item>, read
// back by the next dispatch of the same slice. mockLaunch/mocked
// spawnIsolated throughout -- no real worker, no real controller process.
// ---------------------------------------------------------------------------

/** Adds the backend/model tables and host config a real `runDispatch()` call needs, on top of `setupWkRepo`'s own bootstrap + slices table. */
async function addPipelineConfig(dir: string): Promise<void> {
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify({ 'claude-saas': { family: 'claude', base_url: null, api_key_env: null } }, null, 2),
    'utf8',
  );
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }, null, 2),
    'utf8',
  );
  await writeFile(join(dir, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  await writeHostConfig({ backends: { 'claude-saas': null } });
}

/** Minimal valid claude result event, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
const FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });

describe('a stopped run resumes on the work item branch (real pipeline)', () => {
  let repo: string;
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-pipeline-'));
    await setupWkRepo(repo);
    await addPipelineConfig(repo);
    savedHome = process.env.HOME;
    testHome = await mkdtemp(join(tmpdir(), 'kb-kept-work-home-'));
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
    await rm(repo, { recursive: true, force: true });
  });

  it('a record commit on main that touches none of its files, then the same slice resumes, delivers, and names the kept commit on the result and the response doc', async () => {
    const first = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await writeFile(join(plan.cwd, 'src', 's1.ts'), 'export const s1 = 2;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: 'boom\n', exitCode: 1, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });
    const run1 = await runDispatch({
      dir: repo,
      handoff: first.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: 'RUN-00000000-0000-4000-8000-00000000f001',
    });
    expect(run1.ok).toBe(false);
    if (run1.ok) return;
    const keptCommit = (run1.detail as { kept_commit: string }).kept_commit;
    expect(keptCommit).toEqual(expect.any(String));
    expect(git(repo, 'rev-parse', `dispatch/${WK_ID}`)).toBe(keptCommit);
    expect(git(repo, 'log', '-1', '--format=%s', keptCommit)).toBe(`unfinished: ${first.data.handoffId}`);

    // A record commit on main, touching none of the slice's own files --
    // the chain's own base moves, but the kept work still carries forward.
    await writeFile(join(repo, 'NOTES.md'), 'unrelated record entry\n', 'utf8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'record: unrelated note');

    const second = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.handoffId).not.toBe(first.data.handoffId);

    vi.restoreAllMocks();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    let sawKeptContent: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      sawKeptContent = await readFile(join(plan.cwd, 'src', 's1.ts'), 'utf8').catch(() => undefined);
      // The worker finishes the task on top of what it already finds kept in its tree.
      await writeFile(join(plan.cwd, 'src', 's1.ts'), 'export const s1 = 2;\nexport const s1Done = true;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });
    const run2 = await runDispatch({
      dir: repo,
      handoff: second.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: 'RUN-00000000-0000-4000-8000-00000000f002',
    });
    expect(run2.ok).toBe(true);
    if (!run2.ok) return;
    expect(run2.data.delivery.status).toBe('delivered');
    expect(run2.data.resumedFrom).toEqual([keptCommit]);
    // The clone the worker saw already carried the kept content -- checked out from base, never restored.
    expect(sawKeptContent).toBe('export const s1 = 2;\n');
    const responseContent = await readFile(run2.data.responsePath, 'utf8');
    expect(responseContent).toContain(`resumed_from: [${JSON.stringify(keptCommit)}]`);
    expect(git(repo, 'show', `dispatch/${WK_ID}:src/s1.ts`)).toBe('export const s1 = 2;\nexport const s1Done = true;');
  });
});


// ---------------------------------------------------------------------------
// A reopened delivery's resumed run, through the real pipeline: the staged
// report, the Claude Read rule, and the three endings of a resumed run whose
// stage has no delta. mockLaunch/mocked spawnIsolated throughout.
// ---------------------------------------------------------------------------

describe('a reopened delivery resumes through the real pipeline', () => {
  let repo: string;
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-pipeline-'));
    await setupWkRepo(repo);
    await addPipelineConfig(repo);
    savedHome = process.env.HOME;
    testHome = await mkdtemp(join(tmpdir(), 'kb-kept-work-reopen-home-'));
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
    await rm(repo, { recursive: true, force: true });
  });

  const T_RESPONSE_CONTENT = '# Response: HO-9701\n\nThe earlier run\'s own diagnosis.\n';

  it('a resumed worker that changes nothing and completes delivers; its prompt names the staged report by absolute path, never wiki/handoffs/, and a Claude worker gets an exact Read rule for it', async () => {
    await authorHandoff(repo, 'HO-9701', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9701', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9701.response.md'), T_RESPONSE_CONTENT, 'utf8');

    const reopened = await reopenChainEnd({ dir: repo, work_item: WK_ID, slice: 's2', fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.data.sha).toBe(tSha);

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's2' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    let capturedPlan: { injectedFiles?: ReadonlyArray<{ dest: string; content: string }> } | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      capturedPlan = plan;
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const runId = 'RUN-00000000-0000-4000-8000-00000000f101';
    const run = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId,
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.data.delivery.status).toBe('delivered');
    if (run.data.delivery.status === 'delivered') {
      expect(run.data.delivery.changedFiles).toContain('src/s2.ts');
    }

    const runDir = join(repo, '.agent-runs', 'runs', created.data.handoffId, runId);
    const resumedCopyPath = join(runDir, 'resumed', 'HO-9701.response.md');
    expect(await readFile(resumedCopyPath, 'utf8')).toBe(T_RESPONSE_CONTENT);

    const promptText = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(promptText).toContain(resumedCopyPath);
    expect(promptText).not.toContain('wiki/handoffs/HO-9701.response.md');

    const settingsInjection = capturedPlan?.injectedFiles?.find((f) => f.dest === '/tmp/.claude-settings/settings.json');
    expect(settingsInjection).toBeDefined();
    const allow: string[] = JSON.parse(settingsInjection?.content ?? '{}').permissions.allow;
    expect(allow).toContain(`Read(//${resumedCopyPath.replace(/^\/+/, '')})`);

    const tipSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
    expect(git(repo, 'log', '-1', '--format=%s', tipSha)).toBe(`dispatch: ${created.data.handoffId}`);
    expect(git(repo, 'rev-parse', `${tipSha}^{tree}`)).toBe(git(repo, 'rev-parse', `${tSha}^{tree}`));
    expect(git(repo, 'rev-parse', `${tipSha}^`)).toBe(reopened.data.kept);
    expect(git(repo, 'rev-list', '--count', `${reopened.data.kept}..${tipSha}`)).toBe('1');

    const responseContent = await readFile(run.data.responsePath, 'utf8');
    expect(responseContent).toContain('src/s2.ts');
  });

  it('a harness outcome of error ends no_deliverable with one more unfinished: commit (the tail is two commits long)', async () => {
    await authorHandoff(repo, 'HO-9702', { slice: 's2' });
    const tSha = commitOnWorkItemBranch(repo, 'dispatch: HO-9702', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9702.response.md'), T_RESPONSE_CONTENT, 'utf8');

    const reopened = await reopenChainEnd({ dir: repo, work_item: WK_ID, slice: 's2', fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    const keptSha = reopened.data.kept;

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's2' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const erroredClaudeJson = JSON.stringify({ type: 'result', result: 'boom', is_error: true, num_turns: 1 });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, erroredClaudeJson, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const run = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: 'RUN-00000000-0000-4000-8000-00000000f102',
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.data.outcome).toBe('failed');
    expect(run.data.reason).toBe('no_deliverable');
    expect(run.data.salvage?.status).toBe('no_delta');

    const tipSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
    expect(tipSha).not.toBe(tSha);
    expect(tipSha).not.toBe(keptSha);
    expect(git(repo, 'log', '-1', '--format=%s', tipSha)).toBe(`unfinished: ${created.data.handoffId}`);
    const tail = git(repo, 'rev-list', '--count', `HEAD..dispatch/${WK_ID}`);
    expect(tail).toBe('2');
  });

  it('a stopped run\'s own kept commit that changes nothing, resumed by a worker that also changes nothing and completes, ends no_deliverable with one more unfinished: commit', async () => {
    await authorHandoff(repo, 'HO-9704', { slice: 's2' });
    // An empty kept commit, straight off the branch's own base -- the stopped run's tree equals
    // its parent's: it is the first (and only) commit of s2 so far, and it changed nothing.
    const branchName = `dispatch/${WK_ID}`;
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    const baseTree = git(repo, 'rev-parse', `${baseSha}^{tree}`);
    const keptSha = execFileSync(
      'git',
      ['commit-tree', baseTree, '-p', baseSha, '-m', 'unfinished: HO-9704'],
      { cwd: repo, env: { ...process.env, GIT_COMMITTER_NAME: 'kb-dispatch', GIT_COMMITTER_EMAIL: 'dispatch@kb.local', GIT_AUTHOR_NAME: 'kb-dispatch', GIT_AUTHOR_EMAIL: 'dispatch@kb.local' } },
    ).toString().trim();
    execFileSync('git', ['update-ref', `refs/heads/${branchName}`, keptSha], { cwd: repo });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9704.response.md'), T_RESPONSE_CONTENT, 'utf8');

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's2' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.resumedFrom).toEqual([keptSha]);

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const run = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: 'RUN-00000000-0000-4000-8000-00000000f103',
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.data.outcome).toBe('failed');
    expect(run.data.reason).toBe('no_deliverable');

    const tipSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
    expect(tipSha).not.toBe(keptSha);
    expect(git(repo, 'log', '-1', '--format=%s', tipSha)).toBe(`unfinished: ${created.data.handoffId}`);
    const tail = git(repo, 'rev-list', '--count', `HEAD..dispatch/${WK_ID}`);
    expect(tail).toBe('2');
  });
});

// ---------------------------------------------------------------------------
// The head-evidence check reads the newest delivery's own commit, never a
// kept tip above it.
// ---------------------------------------------------------------------------

/**
 * A minimal "## Slices" table for a work item whose fixtures otherwise use `initMergeRepo`
 * (which creates none) -- `createHandoff`'s own slice path needs one. `rows` map each slice id to
 * the exact-file write_scope entry its fixture's own commits write.
 */
function sliceTableText(workItem: string, rows: { id: string; writeScope: string }[]): string {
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
    ...rows.map((r) => `| ${r.id} | Slice ${r.id} | ${r.writeScope} | | npm test | todo |`),
    '',
    ...rows.flatMap((r) => ['### Slice ' + r.id, '', `Build the ${r.id} part.`, '', '#### Acceptance', '', `- [ ] ${r.id} works`, '']),
  ].join('\n');
}

describe('the head-evidence check reads the delivery, not a kept tip', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'kb-kept-work-head-evidence-'));
    await initMergeRepo(repoDir);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('a dispatch of s2, resuming a kept commit above a delivered s1, writes its handoff, runs no host validation, and leaves s1\'s evidence file byte for byte unchanged', async () => {
    const workItem = 'WK-9305';
    await mkdir(join(repoDir, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repoDir, 'wiki', '.id-state.json'), JSON.stringify({ HO: { next: 1, allocated: [] } }));
    await writeAndCommit(
      repoDir,
      { [`wiki/issues/${workItem}.md`]: sliceTableText(workItem, [{ id: 's1', writeScope: 's1.ts' }, { id: 's2', writeScope: 's2-kept.ts' }]) },
      'add slices table',
    );
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Slice one', workItem, undefined, 's1') }, 'add implement HO');
    await deliverChainCommit(repoDir, 'HO-0001', { 's1.ts': 'export const s1 = 1;\n' });
    const evidencePath = join(repoDir, '.agent-runs', 'runs', 'HO-0001', REVIEWED_RUN, 'validation-evidence.json');
    const evidenceBefore = await readFile(evidencePath, 'utf8');

    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Slice two', workItem, undefined, 's2') }, 'add implement HO');
    await keepChainCommit(repoDir, 'HO-0002', { 's2-kept.ts': 'export const kept = 1;\n' });

    const before = await readdir(join(repoDir, 'wiki', 'handoffs'));
    const created = await createHandoff({ dir: repoDir, work_item: workItem, slice: 's2' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const evidenceAfter = await readFile(evidencePath, 'utf8');
    expect(evidenceAfter).toBe(evidenceBefore);

    // No NEW evidence file was written anywhere else in HO-0001's run dir, and no other run
    // directory was created for HO-0002 by this call (createHandoff never runs a pipeline).
    const ho0001RunFiles = await readdir(join(repoDir, '.agent-runs', 'runs', 'HO-0001', REVIEWED_RUN));
    expect(ho0001RunFiles.sort()).toEqual(['state.json', 'validation-evidence.json'].sort());

    const after = await readdir(join(repoDir, 'wiki', 'handoffs'));
    expect(after.sort()).toEqual([...before, created.data.handoffId.concat('.md')].sort());
  });
});

// ---------------------------------------------------------------------------
// A review pinned to a delivery that resume: true later replaces no longer
// governs the chain -- no review/merge code changes; this test
// pins the property.
// ---------------------------------------------------------------------------

describe('a finished review no longer governs the chain once its reviewed delivery is resumed', () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'kb-kept-work-review-resumed-'));
    await initMergeRepo(repoDir);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('merge-delivery refuses for want of a finished review, and mode: code_review covers the whole chain again', async () => {
    const workItem = 'WK-9306';
    await mkdir(join(repoDir, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repoDir, 'wiki', '.id-state.json'), JSON.stringify({ HO: { next: 1, allocated: [] } }));
    await writeAndCommit(
      repoDir,
      { [`wiki/issues/${workItem}.md`]: sliceTableText(workItem, [{ id: 's1', writeScope: 's1.ts' }]) },
      'add slices table',
    );
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Slice one', workItem, undefined, 's1'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', workItem),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('HO-0001'),
      },
      'add handoffs',
    );
    const tSha = await (async () => {
      await deliverChainCommit(repoDir, 'HO-0001', { 's1.ts': 'export const s1 = 1;\n' });
      return git(repoDir, 'rev-parse', `dispatch/${workItem}`);
    })();

    const reopened = await reopenChainEnd({ dir: repoDir, work_item: workItem, slice: 's1', fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.data.sha).toBe(tSha);

    const created = await createHandoff({ dir: repoDir, work_item: workItem, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    landPlumbingCommit(repoDir, workItem, `dispatch: ${created.data.handoffId}`);
    await writeFile(join(repoDir, 'wiki', 'handoffs', `${created.data.handoffId}.response.md`), '# response\n');
    await writeDeliveredRun(repoDir, created.data.handoffId);

    const mergeAfter = await mergeDelivery({ dir: repoDir, work_item: workItem });
    expect(mergeAfter.ok).toBe(false);
    if (mergeAfter.ok) return;
    expect(mergeAfter.error).toBe('ADMISSION_FAILED');
    expect(mergeAfter.message).toContain('No code_review HO found');

    const derived = await deriveReview({ dir: repoDir, work_item: workItem });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.data.kind).toBe('whole_chain');
  });
});

// ---------------------------------------------------------------------------
// Kept-clone recovery, no branch yet: landable only when the clone's own
// base is an ancestor of HEAD; not an ancestor (a given-up line) is left in
// place and named.
// ---------------------------------------------------------------------------

describe('dispatch — kept-clone recovery with no work item branch yet', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-ancestor-'));
    await setupWkRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function mockLaunch(): { launch: DispatchCallOpts['launch']; calls: unknown[] } {
    const calls: unknown[] = [];
    const launch = (async (opts: unknown) => {
      calls.push(opts);
      return dispatchOk({
        runId: 'RUN-mock',
        handoffId: 'HO-mock',
        model: 'claude-sonnet-5',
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

  async function writeCandidateState(hoId: string, runId: string, state: Record<string, unknown>): Promise<string> {
    const runDir = join(repo, '.agent-runs', 'runs', hoId, runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return runDir;
  }

  async function readCandidateState(hoId: string, runId: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(repo, '.agent-runs', 'runs', hoId, runId, 'state.json'), 'utf8')) as Record<string, unknown>;
  }

  function baseState(hoId: string, runId: string): Record<string, unknown> {
    return {
      schema_version: 2, run_id: runId, handoff_id: hoId, work_item: WK_ID, slice: 's1', mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    };
  }

  it('a clone cut from a commit that is an ancestor of HEAD creates the branch, parented on that commit, subject naming the candidate\'s own handoff id; state.json carries recovered_at', async () => {
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    const clonePath = getClonePathForRun('RUN-00000000-0000-4000-8000-00000000a701');
    await rm(clonePath, { recursive: true, force: true });
    execFileSync('git', ['clone', repo, clonePath], { stdio: 'ignore' });
    execFileSync('git', ['checkout', baseSha], { cwd: clonePath, stdio: 'ignore' });
    await writeFile(join(clonePath, 'src', 's1.ts'), 'export const s1 = 2;\n', 'utf8');

    await authorHandoff(repo, 'HO-9608', { slice: 's1' });
    await writeCandidateState('HO-9608', 'RUN-00000000-0000-4000-8000-00000000a701', baseState('HO-9608', 'RUN-00000000-0000-4000-8000-00000000a701'));

    // HEAD moves forward on main -- base_sha stays an ancestor.
    await writeFile(join(repo, 'NOTES.md'), 'unrelated\n', 'utf8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'record: unrelated note');

    try {
      const { launch, calls } = mockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's1', launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(result.data.unlandedKeptClones).toBeUndefined();

      const branchSha = git(repo, 'rev-parse', `dispatch/${WK_ID}`);
      expect(git(repo, 'log', '-1', '--format=%s', branchSha)).toBe('unfinished: HO-9608');
      expect(result.data.resumedFrom).toEqual([branchSha]);
      expect(git(repo, 'rev-parse', `${branchSha}^`)).toBe(baseSha);
      expect(git(repo, 'show', `${branchSha}:src/s1.ts`)).toBe('export const s1 = 2;');

      const state = await readCandidateState('HO-9608', 'RUN-00000000-0000-4000-8000-00000000a701');
      expect(state.salvage_status).toBe('saved');
      expect(state.kept_commit).toBe(branchSha);
      expect(state.recovered_at).toEqual(expect.any(String));
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });

  it('a clone cut from a commit that is not an ancestor of HEAD (a given-up line) is not landed, and is named in the dispatch result', async () => {
    // A second, unrelated history line -- orphaned, then abandoned (the
    // branch pointing at it is deleted; only its sha survives, in the clone).
    // Its commit has no parent at all, so it is never an ancestor of master's
    // own HEAD, whatever master does next.
    git(repo, 'checkout', '-q', '--orphan', 'given-up-line');
    await writeFile(join(repo, 'GIVEN-UP.md'), 'this line was abandoned\n', 'utf8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'a line nobody kept building on');
    const givenUpSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'master');
    git(repo, 'branch', '-D', 'given-up-line');

    const clonePath = getClonePathForRun('RUN-00000000-0000-4000-8000-00000000a702');
    await rm(clonePath, { recursive: true, force: true });
    execFileSync('git', ['clone', repo, clonePath], { stdio: 'ignore' });
    execFileSync('git', ['checkout', givenUpSha], { cwd: clonePath, stdio: 'ignore' });
    await writeFile(join(clonePath, 'src', 's1.ts'), 'export const s1 = 2;\n', 'utf8');

    await authorHandoff(repo, 'HO-9609', { slice: 's1' });
    await writeCandidateState('HO-9609', 'RUN-00000000-0000-4000-8000-00000000a702', baseState('HO-9609', 'RUN-00000000-0000-4000-8000-00000000a702'));

    try {
      const { launch, calls } = mockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's1', launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(result.data.unlandedKeptClones).toEqual(['RUN-00000000-0000-4000-8000-00000000a702']);
      expect(result.data.resumedFrom).toBeUndefined();
      expect(() => execFileSync('git', ['rev-parse', '--verify', `refs/heads/dispatch/${WK_ID}`], { cwd: repo, stdio: 'ignore' })).toThrow();

      const state = await readCandidateState('HO-9609', 'RUN-00000000-0000-4000-8000-00000000a702');
      expect(state.salvage_status).toBeUndefined();
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });
});


// ---------------------------------------------------------------------------
// abandon-delivery marks a work item's kept clones kept_clone_abandoned; the
// kept-clone recovery a later dispatch runs before admission must skip them,
// never resurrecting dropped work, and the next run cuts from wherever
// abandon-delivery left the branch.
// ---------------------------------------------------------------------------

describe("abandon-delivery drops a kept clone: the next dispatch's recovery never resurrects it", () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-kept-work-abandon-'));
    await setupWkRepo(repo);
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 }] }),
    );
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function mockLaunch(): { launch: DispatchCallOpts['launch']; calls: unknown[] } {
    const calls: unknown[] = [];
    const launch = (async (opts: unknown) => {
      calls.push(opts);
      return dispatchOk({
        runId: 'RUN-mock',
        handoffId: 'HO-mock',
        model: 'claude-sonnet-5',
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

  async function writeCandidateState(hoId: string, runId: string, state: Record<string, unknown>): Promise<string> {
    const runDir = join(repo, '.agent-runs', 'runs', hoId, runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return runDir;
  }

  async function readCandidateState(hoId: string, runId: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(repo, '.agent-runs', 'runs', hoId, runId, 'state.json'), 'utf8')) as Record<string, unknown>;
  }

  function baseState(hoId: string, runId: string, slice: string): Record<string, unknown> {
    return {
      schema_version: 2, run_id: runId, handoff_id: hoId, work_item: WK_ID, slice, mode: 'implement',
      model: 'claude-sonnet-5', status: 'failed', pid: 999999999, pgid: 999999999,
      started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:05.000Z', completed_at: '2026-01-01T00:00:05.000Z',
      outcome: 'failed', delivery_status: null, branch: null, error: 'kept.',
    };
  }

  it('a kept clone cut from the branch\'s new tip is skipped after abandon-delivery drops the unfinished tail; the next dispatch cuts from that tip', async () => {
    // s1 is delivered for real (with a delivered run + passing evidence, needed for the
    // next dispatch's own head-evidence check); s2's unfinished tail is what gets dropped.
    await writeAndCommit(repo, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Slice one', WK_ID, undefined, 's1') }, 'add implement HO');
    await deliverChainCommit(repo, 'HO-0001', { 'src/s1-delivered.ts': 'export const delivered = 1;\n' });
    const deliverySha = (await execFile('git', ['rev-parse', `dispatch/${WK_ID}`], { cwd: repo })).stdout.trim();

    await writeAndCommit(repo, { 'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Slice two', WK_ID, undefined, 's2') }, 'add implement HO');
    await keepChainCommit(repo, 'HO-0002', { 'src/s2-kept.ts': 'export const kept = 1;\n' });

    // A kept clone of an EARLIER run (HO-0003) of slice s2, cut exactly from the delivery sha
    // the branch moves back to once abandon-delivery drops HO-0002's unfinished tail.
    const clonePath = getClonePathForRun('RUN-00000000-0000-4000-8000-00000000ab21');
    await execFile('git', ['clone', repo, clonePath]);
    await execFile('git', ['checkout', deliverySha], { cwd: clonePath });
    await writeFile(join(clonePath, 'src', 's2-recovered.ts'), 'export const recovered = 1;\n', 'utf8');
    await writeAndCommit(repo, { 'wiki/handoffs/HO-0003.md': makeImplementHO('HO-0003', 'Another attempt at slice two', WK_ID, undefined, 's2') }, 'add implement HO');
    await writeCandidateState('HO-0003', 'RUN-00000000-0000-4000-8000-00000000ab21', baseState('HO-0003', 'RUN-00000000-0000-4000-8000-00000000ab21', 's2'));

    const abandon = await abandonDelivery({ dir: repo, work_item: WK_ID });
    expect(abandon.ok).toBe(true);
    if (!abandon.ok) return;
    expect(abandon.data.keptClonesDropped).toEqual([clonePath]);
    expect((await execFile('git', ['rev-parse', `dispatch/${WK_ID}`], { cwd: repo })).stdout.trim()).toBe(deliverySha);

    try {
      const { launch, calls } = mockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's2', launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(result.data.unlandedKeptClones).toBeUndefined();

      expect(existsSync(clonePath)).toBe(true);
      const state = await readCandidateState('HO-0003', 'RUN-00000000-0000-4000-8000-00000000ab21');
      expect(state.kept_clone_abandoned).toBe(abandon.data.to);

      const launchedOpts = calls[0] as { handoff: string };
      const parsed = await parseHandoff(join(repo, launchedOpts.handoff));
      if (!parsed.ok) throw new Error(parsed.message);
      expect(parsed.data.base_ref).toBe(`dispatch/${WK_ID}`);
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });

  it('a kept clone cut from an ancestor of HEAD is skipped after abandon-delivery renames a branch of only unfinished work; the next dispatch cuts from HEAD', async () => {
    const baseSha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    await writeAndCommit(repo, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Slice one', WK_ID, undefined, 's1') }, 'add implement HO');
    await keepChainCommit(repo, 'HO-0001', { 'src/s1-kept.ts': 'export const kept = 1;\n' });

    const clonePath = getClonePathForRun('RUN-00000000-0000-4000-8000-00000000ab22');
    await execFile('git', ['clone', repo, clonePath]);
    await execFile('git', ['checkout', baseSha], { cwd: clonePath });
    await writeFile(join(clonePath, 'src', 's1-recovered.ts'), 'export const recovered = 1;\n', 'utf8');
    await writeAndCommit(repo, { 'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Another attempt at slice one', WK_ID, undefined, 's1') }, 'add implement HO');
    await writeCandidateState('HO-0002', 'RUN-00000000-0000-4000-8000-00000000ab22', baseState('HO-0002', 'RUN-00000000-0000-4000-8000-00000000ab22', 's1'));

    const abandon = await abandonDelivery({ dir: repo, work_item: WK_ID });
    expect(abandon.ok).toBe(true);
    if (!abandon.ok) return;
    expect(abandon.data.wholeBranchGivenUp).toBe(true);
    expect(abandon.data.keptClonesDropped).toEqual([clonePath]);
    await expect(execFile('git', ['rev-parse', '--verify', `refs/heads/dispatch/${WK_ID}`], { cwd: repo })).rejects.toBeTruthy();

    try {
      const { launch, calls } = mockLaunch();
      const result = await dispatch({ dir: repo, work_item: WK_ID, slice: 's1', launch });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(result.data.unlandedKeptClones).toBeUndefined();

      expect(existsSync(clonePath)).toBe(true);
      const state = await readCandidateState('HO-0002', 'RUN-00000000-0000-4000-8000-00000000ab22');
      expect(state.kept_clone_abandoned).toBe(abandon.data.to);

      const launchedOpts = calls[0] as { handoff: string };
      const parsed = await parseHandoff(join(repo, launchedOpts.handoff));
      if (!parsed.ok) throw new Error(parsed.message);
      expect(parsed.data.base_ref).toBeNull();
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });
});
