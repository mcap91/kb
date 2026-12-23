/**
 * abandonDelivery: the operator's way out of kept work stuck on a work item's branch. By
 * default drops only its unfinished tail, moving the branch back to its newest delivery and
 * keeping the dropped commits reachable as `abandoned/<work item>/<sha>`; `whole_branch: true`
 * gives up the whole branch instead, delivered slices included. Real temporary git repositories
 * throughout (no personal/absolute paths).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getClonePathForRun } from '../packages/dispatch-core/src/clone.js';
import { abandonDelivery } from '../packages/dispatch-core/src/abandon-delivery.js';
import { findWorkItemChainHead } from '../packages/dispatch-core/src/work-item-chain.js';
import { SLICE_ID } from './helpers/slice-fixture.js';
import { makeDeliveredHead as makeDeliveredHandoffBranch, type DeliveredHead, type DeliveredHeadOpts } from './helpers/delivered-head.js';

const WK = 'WK-9410';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

async function initRepo(dir: string): Promise<void> {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  await writeFile(join(dir, 'README.md'), '# fixture\n', 'utf-8');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

function branchSha(dir: string, branch: string): string | null {
  try {
    return git(dir, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  } catch {
    return null;
  }
}

/**
 * `makeDeliveredHead` cuts `dispatch/<hoId>`; this repo has one branch per work item, so each
 * call folds that commit onto `dispatch/<workItem>` instead (creating it the first time,
 * fast-forwarding it on every later call whose `fromRef` names the previous call's `.branch`)
 * and returns the same shape with `branch` renamed.
 */
async function makeDeliveredHead(opts: DeliveredHeadOpts): Promise<DeliveredHead> {
  const head = await makeDeliveredHandoffBranch(opts);
  const workBranch = `dispatch/${opts.workItem}`;
  const exists = branchSha(opts.dir, workBranch) !== null;
  if (exists) {
    git(opts.dir, 'update-ref', `refs/heads/${workBranch}`, head.branch);
  } else {
    git(opts.dir, 'branch', workBranch, head.branch);
  }
  git(opts.dir, 'branch', '-D', head.branch);
  return { ...head, branch: workBranch };
}

async function writeRunState(dir: string, hoId: string, runId: string, state: Record<string, unknown>): Promise<void> {
  const runDir = join(dir, '.agent-runs', 'runs', hoId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

/** Hand-authors `wiki/handoffs/<hoId>.md` (mode: implement) on the current branch -- what a kept commit's own handoff must parse as. */
async function authorHandoff(dir: string, hoId: string, workItem: string, slice: string): Promise<void> {
  const path = join(dir, 'wiki', 'handoffs', `${hoId}.md`);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: ${hoId}`,
      `title: "Abandon fixture ${hoId}"`,
      'mode: implement',
      'write_scope: []',
      'base_ref: null',
      'web: false',
      'credentials: []',
      'read_first: []',
      `work_item: ${workItem}`,
      `slice: ${slice}`,
      'acceptance:',
      '  - "AC-1: placeholder"',
      'validation: ["true"]',
      'status: draft',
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

/** Commits `unfinished: <hoId>` onto `dispatch/<workItem>` (creating it from the current branch the first time), then returns to the branch checked out before. Returns the new commit's sha. */
function commitUnfinished(dir: string, workItem: string, hoId: string, fileName: string): string {
  const branch = `dispatch/${workItem}`;
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const exists = branchSha(dir, branch) !== null;
  if (exists) {
    git(dir, 'checkout', '-q', branch);
  } else {
    git(dir, 'checkout', '-q', '-b', branch);
  }
  execFileSync('bash', ['-c', `printf 'x' > ${JSON.stringify(fileName)}`], { cwd: dir });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `unfinished: ${hoId}`);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

describe('abandonDelivery', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-abandon-delivery-'));
    await initRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses a work_item that is not WK-NNNN', async () => {
    const result = await abandonDelivery({ dir: repo, work_item: 'not-an-id' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
  });

  it('refuses a work item with no dispatch/ branch, naming it', async () => {
    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(`dispatch/${WK}`);
  });

  it('a branch that ends in a delivery refuses BAD_RECORD, naming the delivered slice and whole_branch: true as next step', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(SLICE_ID);
    expect(result.message).toContain('whole_branch: true');
    expect((result.detail as { reason: string }).reason).toBe('nothing_unfinished');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('whole_branch: true renames the branch to abandoned/<work item>/<sha>, which holds the old sha', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const result = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      work_item: WK,
      from: head.branch,
      to: `abandoned/${WK}/${head.sha}`,
      sha: head.sha,
      wholeBranchGivenUp: true,
      keptClonesDropped: [],
    });
    expect(branchSha(repo, head.branch)).toBeNull();
    expect(branchSha(repo, `abandoned/${WK}/${head.sha}`)).toBe(head.sha);
  });

  it('refuses a branch already merged into HEAD: nothing to abandon', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    git(repo, 'merge', '--ff-only', head.branch);

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('merged');
  });

  it('refuses an active implement run of the same work item, naming the run', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    // WK-0461 s3: findActiveWorkItemRun reads work_item/mode from the run's own state.json,
    // never a handoff file -- HO-0002 has no handoff file on disk at all here.
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0002');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('refuses its own branch\'s active run too (abandonDelivery excludes no run here)', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    await writeRunState(repo, 'HO-0001', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0001');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('after whole_branch: true, the work item has no unmerged chain head', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const before = await findWorkItemChainHead(repo, WK);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.data).toEqual({ hoId: 'HO-0001', branch: head.branch, sha: head.sha, deliverySha: head.sha });

    const abandoned = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(abandoned.ok).toBe(true);

    const after = await findWorkItemChainHead(repo, WK);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.data).toBeNull();
  });

  it('a second whole_branch: true abandon of the same work item after a new delivery succeeds under a second name', async () => {
    const firstDelivery = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const firstAbandon = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(firstAbandon.ok).toBe(true);
    if (!firstAbandon.ok) return;
    expect(firstAbandon.data.to).toBe(`abandoned/${WK}/${firstDelivery.sha}`);

    // A retry: the work item delivers again, cutting a fresh dispatch/<work item> branch
    // with a new delivery commit (so a new sha).
    const currentBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${WK}`);
    await writeFile(join(repo, 'HO-0001.delivered-again'), 'delivered again\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'dispatch: HO-0001');
    const secondSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', currentBranch);
    expect(secondSha).not.toBe(firstDelivery.sha);

    const secondAbandon = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(secondAbandon.ok).toBe(true);
    if (!secondAbandon.ok) return;
    expect(secondAbandon.data.to).toBe(`abandoned/${WK}/${secondSha}`);
    expect(secondAbandon.data.to).not.toBe(firstAbandon.data.to);
    expect(branchSha(repo, `abandoned/${WK}/${firstDelivery.sha}`)).toBe(firstDelivery.sha);
    expect(branchSha(repo, `abandoned/${WK}/${secondSha}`)).toBe(secondSha);
  });

  it('drops only the unfinished tail: two deliveries then two unfinished commits -- the branch moves back to the second delivery, and the dropped commits stay reachable under abandoned/', async () => {
    const s1 = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: 's1' });
    const s2 = await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: WK, slice: 's2', fromRef: s1.branch });

    await authorHandoff(repo, 'HO-0003', WK, 's2');
    commitUnfinished(repo, WK, 'HO-0003', 'kept-one.txt');
    await authorHandoff(repo, 'HO-0004', WK, 's2');
    const tipSha = commitUnfinished(repo, WK, 'HO-0004', 'kept-two.txt');

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      work_item: WK,
      from: `dispatch/${WK}`,
      to: `abandoned/${WK}/${tipSha}`,
      sha: tipSha,
      wholeBranchGivenUp: false,
      keptClonesDropped: [],
    });
    expect(branchSha(repo, `dispatch/${WK}`)).toBe(s2.sha);
    expect(branchSha(repo, `abandoned/${WK}/${tipSha}`)).toBe(tipSha);

    // A second call now finds nothing unfinished to drop: the branch ends in s2's delivery.
    const second = await abandonDelivery({ dir: repo, work_item: WK });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe('BAD_RECORD');
    expect(second.message).toContain('s2');
    expect(second.message).toContain('whole_branch: true');

    const wholeBranch = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(wholeBranch.ok).toBe(true);
    if (!wholeBranch.ok) return;
    expect(wholeBranch.data.wholeBranchGivenUp).toBe(true);
    expect(branchSha(repo, `dispatch/${WK}`)).toBeNull();
    expect(branchSha(repo, `abandoned/${WK}/${s2.sha}`)).toBe(s2.sha);
  });

  it('a branch whose only commits are unfinished work is renamed whole, with no delivery to move back to', async () => {
    await authorHandoff(repo, 'HO-0001', WK, 's1');
    const tipSha = commitUnfinished(repo, WK, 'HO-0001', 'kept-only.txt');

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      work_item: WK,
      from: `dispatch/${WK}`,
      to: `abandoned/${WK}/${tipSha}`,
      sha: tipSha,
      wholeBranchGivenUp: true,
      keptClonesDropped: [],
    });
    expect(branchSha(repo, `dispatch/${WK}`)).toBeNull();
    expect(branchSha(repo, `abandoned/${WK}/${tipSha}`)).toBe(tipSha);

    const chainHead = await findWorkItemChainHead(repo, WK);
    expect(chainHead.ok).toBe(true);
    if (!chainHead.ok) return;
    expect(chainHead.data).toBeNull();
  });

  it('marks every kept clone of the work item kept_clone_abandoned, deletes nothing, and names the clone paths in keptClonesDropped', async () => {
    const s1 = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: 's1' });
    await authorHandoff(repo, 'HO-0002', WK, 's1');
    commitUnfinished(repo, WK, 'HO-0002', 'kept.txt');

    const clonePath = getClonePathForRun('RUN-00000000-0000-4000-8000-00000000ab12');
    await mkdir(clonePath, { recursive: true });
    const runDir = join(repo, '.agent-runs', 'runs', 'HO-0003', 'RUN-00000000-0000-4000-8000-00000000ab12');
    await mkdir(runDir, { recursive: true });
    const state = {
      schema_version: 2,
      run_id: 'RUN-00000000-0000-4000-8000-00000000ab12',
      handoff_id: 'HO-0003',
      work_item: WK,
      slice: 's1',
      mode: 'implement',
      status: 'failed',
      pid: 999999999,
      pgid: 999999999,
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      outcome: 'failed',
    };
    await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
    await authorHandoff(repo, 'HO-0003', WK, 's1');

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.keptClonesDropped).toEqual([clonePath]);

    const stateAfter = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf-8')) as Record<string, unknown>;
    expect(stateAfter.kept_clone_abandoned).toBe(result.data.to);
    // Deletes nothing: the clone directory still exists.
    expect(existsSync(clonePath)).toBe(true);

    await rm(clonePath, { recursive: true, force: true });
  });

  it('a held start lock refuses ACTIVE_RUN_EXISTS, naming the holder\'s label, before the branch moves', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const { acquireLock } = await import('../packages/dispatch-core/src/file-lock.js');
    const locksDir = join(repo, '.agent-runs', 'locks');
    await mkdir(locksDir, { recursive: true });
    const lockPath = join(locksDir, `start-${WK}.lock`);
    const held = await acquireLock(lockPath, 30_000, 'HO-9999');
    expect(held.acquired).toBe(true);

    const result = await abandonDelivery({ dir: repo, work_item: WK, whole_branch: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-9999');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });
});
