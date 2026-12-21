/**
 * abandonDelivery: moves an unmerged implement delivery branch out of its
 * work item's chain by renaming it to `abandoned/<id>/<sha>`, never deleting a commit.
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
import { makeDeliveredHead } from './helpers/delivered-head.js';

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

  it('refuses a handoff_id that is not HO-NNNN', async () => {
    const result = await abandonDelivery({ dir: repo, handoff_id: 'not-an-id' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
  });

  it('refuses a handoff that does not exist', async () => {
    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });

  it('refuses a missing dispatch/ branch, naming it', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    git(repo, 'branch', '-D', head.branch);

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(head.branch);
  });

  it('renames the branch to abandoned/<id>/<sha>, which holds the old sha', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ handoff_id: 'HO-0001', from: head.branch, to: `abandoned/HO-0001/${head.sha}`, sha: head.sha });
    expect(branchSha(repo, head.branch)).toBeNull();
    expect(branchSha(repo, `abandoned/HO-0001/${head.sha}`)).toBe(head.sha);
  });

  it('accepts a five-digit handoff id (past HO-9999) and its branch; a three-digit id is still refused', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-10006', workItem: WK, slice: SLICE_ID });

    const tooShort = await abandonDelivery({ dir: repo, handoff_id: 'HO-006' });
    expect(tooShort.ok).toBe(false);
    if (tooShort.ok) return;
    expect(tooShort.error).toBe('MISSING_FIELD');

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-10006' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ handoff_id: 'HO-10006', from: head.branch, to: `abandoned/HO-10006/${head.sha}`, sha: head.sha });
    expect(branchSha(repo, head.branch)).toBeNull();
    expect(branchSha(repo, `abandoned/HO-10006/${head.sha}`)).toBe(head.sha);
  });

  it('refuses a branch already merged into HEAD: nothing to abandon', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    git(repo, 'merge', '--ff-only', head.branch);

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('merged');
  });

  it('refuses a branch inside a chain, naming the chain end that contains it', async () => {
    const first = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const second = await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: WK, slice: SLICE_ID, fromRef: first.branch });

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(second.branch);
    expect(branchSha(repo, first.branch)).toBe(first.sha);
  });

  it('refuses an active implement run of the same work item, naming the run', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: WK, slice: SLICE_ID, fromRef: 'HEAD', hasDeliveredRun: false, storedEvidence: 'none' });
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0002');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('refuses its own active run too (findActiveWorkItemRun excludes no handoff here)', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    await writeRunState(repo, 'HO-0001', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0001');
    expect(branchSha(repo, head.branch)).toBe(head.sha);
  });

  it('after abandoning one of two chain ends, findWorkItemChainHead returns the other', async () => {
    const first = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const second = await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: WK, slice: SLICE_ID });

    const twoEnds = await findWorkItemChainHead(repo, WK);
    expect(twoEnds.ok).toBe(false);
    if (twoEnds.ok) return;
    expect(twoEnds.error).toBe('SLICE_NOT_READY');

    const abandoned = await abandonDelivery({ dir: repo, handoff_id: first.hoId });
    expect(abandoned.ok).toBe(true);

    const resolved = await findWorkItemChainHead(repo, WK);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.data).toEqual({ hoId: second.hoId, branch: second.branch, sha: second.sha });
  });

  it('a second abandon of the same handoff after a new delivery succeeds under a second name', async () => {
    const firstDelivery = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const firstAbandon = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(firstAbandon.ok).toBe(true);
    if (!firstAbandon.ok) return;
    expect(firstAbandon.data.to).toBe(`abandoned/HO-0001/${firstDelivery.sha}`);

    // A retry of the same handoff: the handoff file (wiki/handoffs/HO-0001.md) is unchanged,
    // only its dispatch/ branch is cut again, with a new delivery commit (so a new sha).
    const currentBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'dispatch/HO-0001');
    await writeFile(join(repo, 'HO-0001.delivered-again'), 'delivered again\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'dispatch: HO-0001');
    const secondSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', currentBranch);
    expect(secondSha).not.toBe(firstDelivery.sha);

    const secondAbandon = await abandonDelivery({ dir: repo, handoff_id: 'HO-0001' });
    expect(secondAbandon.ok).toBe(true);
    if (!secondAbandon.ok) return;
    expect(secondAbandon.data.to).toBe(`abandoned/HO-0001/${secondSha}`);
    expect(secondAbandon.data.to).not.toBe(firstAbandon.data.to);
    expect(branchSha(repo, `abandoned/HO-0001/${firstDelivery.sha}`)).toBe(firstDelivery.sha);
    expect(branchSha(repo, `abandoned/HO-0001/${secondSha}`)).toBe(secondSha);
  });
});
