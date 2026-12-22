/**
 * abandonDelivery: moves a work item's unmerged dispatch branch out of its
 * chain by renaming it to `abandoned/<work item>/<sha>`, never deleting a commit.
 * Real temporary git repositories throughout (no personal/absolute paths).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

  it('renames the branch to abandoned/<work item>/<sha>, which holds the old sha', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ work_item: WK, from: head.branch, to: `abandoned/${WK}/${head.sha}`, sha: head.sha });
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
    // HO-0002 only needs its handoff file (for findActiveWorkItemRun to read work_item from),
    // never a delivery branch of its own — the raw helper writes it, then its own
    // dispatch/HO-0002 branch is deleted without touching the work item's branch.
    const other = await makeDeliveredHandoffBranch({ dir: repo, hoId: 'HO-0002', workItem: WK, slice: SLICE_ID, hasDeliveredRun: false, storedEvidence: 'none' });
    git(repo, 'branch', '-D', other.branch);
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0002');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('refuses its own branch\'s active run too (findActiveWorkItemRun excludes no handoff here)', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    await writeRunState(repo, 'HO-0001', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await abandonDelivery({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0001');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('after abandoning, the work item has no unmerged chain head', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const before = await findWorkItemChainHead(repo, WK);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.data).toEqual({ hoId: 'HO-0001', branch: head.branch, sha: head.sha });

    const abandoned = await abandonDelivery({ dir: repo, work_item: WK });
    expect(abandoned.ok).toBe(true);

    const after = await findWorkItemChainHead(repo, WK);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.data).toBeNull();
  });

  it('a second abandon of the same work item after a new delivery succeeds under a second name', async () => {
    const firstDelivery = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const firstAbandon = await abandonDelivery({ dir: repo, work_item: WK });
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

    const secondAbandon = await abandonDelivery({ dir: repo, work_item: WK });
    expect(secondAbandon.ok).toBe(true);
    if (!secondAbandon.ok) return;
    expect(secondAbandon.data.to).toBe(`abandoned/${WK}/${secondSha}`);
    expect(secondAbandon.data.to).not.toBe(firstAbandon.data.to);
    expect(branchSha(repo, `abandoned/${WK}/${firstDelivery.sha}`)).toBe(firstDelivery.sha);
    expect(branchSha(repo, `abandoned/${WK}/${secondSha}`)).toBe(secondSha);
  });
});
