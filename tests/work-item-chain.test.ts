import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SliceRow } from '@kb/wiki-core';

import { findActiveWorkItemRun, findWorkItemChainHead, mergedSliceDeliveries, sliceChainState, undeliveredSlices, walkChain, type SliceDeliveryMember } from '../packages/dispatch-core/src/work-item-chain.js';

function row(overrides: Partial<SliceRow> & { id: string }): SliceRow {
  return { title: 'Fixture row', write_scope: [], depends_on: [], validation: 'npm test', status: 'todo', ...overrides };
}

function member(hoId: string, workItem: string, slice: string, fixupContext?: string): SliceDeliveryMember {
  return { hoId, handoff: { work_item: workItem, slice, fixup_context: fixupContext } };
}

const WK = 'WK-0001';

describe('sliceChainState', () => {
  it('a row with a non-fix-up member is delivered', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [member('HO-0001', WK, 's1')], WK, new Map());
    expect(state.deliveredBy.get('s1')).toBe('HO-0001');
    expect(state.undelivered).toEqual([]);
  });

  it('a fix-up member alone does not deliver its row', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [member('HO-0001', WK, 's1', 'F1: fix it')], WK, new Map());
    expect(state.deliveredBy.has('s1')).toBe(false);
    expect(state.undelivered).toEqual(['s1']);
  });

  it('a member of another work item does not deliver a row', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [member('HO-0001', 'WK-0002', 's1')], WK, new Map());
    expect(state.deliveredBy.has('s1')).toBe(false);
    expect(state.undelivered).toEqual(['s1']);
  });

  // Why: this pins the rule this slice ends — a `done` cell with no delivery is undelivered, never delivered.
  it('a row whose cell is done and that has no delivery is undelivered, and its projection node is not done', () => {
    const rows = [row({ id: 's1', status: 'done' })];
    const state = sliceChainState(rows, [], WK, new Map());
    expect(state.undelivered).toEqual(['s1']);
    expect(state.notRequired).toEqual([]);
    const node = state.projection.nodes.find((n) => n.id === 's1')!;
    expect(node.status).not.toBe('done');
  });

  it('a row with a closed status is not required and is not delivered', () => {
    const rows = [row({ id: 's1', status: 'cancelled' })];
    const state = sliceChainState(rows, [], WK, new Map());
    expect(state.undelivered).toEqual([]);
    expect(state.notRequired).toEqual([{ id: 's1', status: 'cancelled' }]);
  });

  it('a row in the merged map is delivered and its projection node is done', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [], WK, new Map([['s1', 'HO-0099']]));
    expect(state.deliveredBy.has('s1')).toBe(false);
    expect(state.undelivered).toEqual([]);
    expect(state.notRequired).toEqual([]);
    const node = state.projection.nodes.find((n) => n.id === 's1')!;
    expect(node.status).toBe('done');
  });

  it('a row with a closed status blocks a dependent row with reason terminal_predecessor', () => {
    const rows = [row({ id: 's1', status: 'cancelled' }), row({ id: 's2', depends_on: ['s1'] })];
    const state = sliceChainState(rows, [], WK, new Map());
    const node = state.projection.nodes.find((n) => n.id === 's2')!;
    expect(node.state).toBe('blocked');
    expect(node.blocked_by).toEqual([{ id: 's1', reason: 'terminal_predecessor' }]);
  });

  it('undelivered keeps table order', () => {
    const rows = [row({ id: 's3' }), row({ id: 's1' }), row({ id: 's2' })];
    const state = sliceChainState(rows, [], WK, new Map());
    expect(state.undelivered).toEqual(['s3', 's1', 's2']);
  });

  it('the projection blocks a row whose depends_on row is undelivered and readies it once that row is delivered', () => {
    const rows = [row({ id: 's1' }), row({ id: 's2', depends_on: ['s1'] })];
    const blocked = sliceChainState(rows, [], WK, new Map());
    const blockedNode = blocked.projection.nodes.find((n) => n.id === 's2')!;
    expect(blockedNode.state).toBe('blocked');
    expect(blockedNode.blocked_by).toEqual([{ id: 's1', reason: 'unsatisfied' }]);

    const ready = sliceChainState(rows, [member('HO-0001', WK, 's1')], WK, new Map());
    const readyNode = ready.projection.nodes.find((n) => n.id === 's2')!;
    expect(readyNode.state).toBe('ready');
  });
});

/** Write `wiki/issues/<wk>.md` with a `## Slices` table of the given rows (id + optional status, default todo). */
async function writeWorkItem(dir: string, wk: string, rows: { id: string; status?: string }[]): Promise<void> {
  const path = join(dir, 'wiki', 'issues', `${wk}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: "${wk}"`,
      'title: "Fixture work item"',
      'type: feature',
      'status: todo',
      '---',
      '',
      `# ${wk}: Fixture work item`,
      '',
      '## Slices',
      '',
      '| id | title | write_scope | depends_on | validation | status |',
      '|----|-------|-------------|------------|------------|--------|',
      ...rows.map((r) => `| ${r.id} | Fixture row | | | npm test | ${r.status ?? 'todo'} |`),
      '',
    ].join('\n'),
    'utf-8',
  );
}

describe('undeliveredSlices', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-undelivered-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a work item whose file does not exist requires nothing', async () => {
    const result = await undeliveredSlices(dir, [member('HO-0001', WK, 's1')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([]);
  });

  it('a work item with no Slices table requires nothing', async () => {
    const path = join(dir, 'wiki', 'issues', `${WK}.md`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      ['---', `id: "${WK}"`, 'title: "Fixture work item"', 'type: feature', 'status: todo', '---', '', `# ${WK}: Fixture work item`, ''].join('\n'),
      'utf-8',
    );
    const result = await undeliveredSlices(dir, [member('HO-0001', WK, 's1')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([{ work_item: WK, undelivered: [], notRequired: [], statusWrites: [] }]);
  });

  it('a Slices table that does not parse is BAD_RECORD and the message names the file', async () => {
    const path = join(dir, 'wiki', 'issues', `${WK}.md`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      [
        '---',
        `id: "${WK}"`,
        'title: "Fixture work item"',
        'type: feature',
        'status: todo',
        '---',
        '',
        `# ${WK}: Fixture work item`,
        '',
        '## Slices',
        '',
        '| id | title |',
        '|----|-------|',
        '| s1 | broken |',
        '',
      ].join('\n'),
      'utf-8',
    );
    const result = await undeliveredSlices(dir, [member('HO-0001', WK, 's1')]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(`wiki/issues/${WK}.md`);
  });

  it('members of two work items give one entry per work item, each with its own undelivered rows', async () => {
    await initRepo(dir);
    await writeWorkItem(dir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await writeWorkItem(dir, 'WK-0002', [{ id: 's1' }, { id: 's2' }]);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add work items');
    const members = [member('HO-0002', 'WK-0002', 's2'), member('HO-0001', 'WK-0001', 's1')];
    const result = await undeliveredSlices(dir, members);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([
      { work_item: 'WK-0001', undelivered: ['s2'], notRequired: [], statusWrites: ['s1'] },
      { work_item: 'WK-0002', undelivered: ['s1'], notRequired: [], statusWrites: ['s2'] },
    ]);
  });

  it('a row merged into HEAD is not undelivered', async () => {
    await initRepo(dir);
    await writeWorkItem(dir, WK, [{ id: 's1' }]);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add work item');
    await writeHandoff(dir, 'HO-0001', { workItem: WK, slice: 's1' });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'author HO-0001');
    cutDeliveryBranch(dir, 'HO-0001', 'HEAD');
    git(dir, 'merge', '--ff-only', 'dispatch/HO-0001');
    git(dir, 'branch', '-d', 'dispatch/HO-0001');

    const result = await undeliveredSlices(dir, [member('HO-9999', WK, 'unrelated')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([{ work_item: WK, undelivered: [], notRequired: [], statusWrites: [] }]);
  });

  it('statusWrites lists a row a chain member delivers whose cell is todo, and not one whose cell is already done', async () => {
    await initRepo(dir);
    await writeWorkItem(dir, WK, [{ id: 's1' }, { id: 's2', status: 'done' }]);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add work item');

    const result = await undeliveredSlices(dir, [member('HO-0001', WK, 's1'), member('HO-0002', WK, 's2')]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([{ work_item: WK, undelivered: [], notRequired: [], statusWrites: ['s1'] }]);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

async function writeHandoff(
  dir: string,
  hoId: string,
  fields: { mode?: string; workItem?: string; slice?: string; fixupContext?: string },
): Promise<void> {
  const path = join(dir, 'wiki', 'handoffs', `${hoId}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: ${hoId}`,
      `title: "Fixture ${hoId}"`,
      `mode: ${fields.mode ?? 'implement'}`,
      'write_scope: []',
      'base_ref: null',
      'web: false',
      'credentials: []',
      'read_first: []',
      ...(fields.workItem !== undefined ? [`work_item: ${fields.workItem}`] : []),
      ...(fields.slice !== undefined ? [`slice: ${fields.slice}`] : []),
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
}

/** Commits a marker file on a new `dispatch/<hoId>` branch cut from `fromRef`, then returns to the branch checked out before. */
function cutDeliveryBranch(dir: string, hoId: string, fromRef: string): string {
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const branch = `dispatch/${hoId}`;
  git(dir, 'checkout', '-q', '-b', branch, fromRef);
  execFileSync('bash', ['-c', `echo delivered > ${JSON.stringify(`${hoId}.delivered`)}`], { cwd: dir });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `dispatch: ${hoId}`);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

async function initRepo(dir: string): Promise<void> {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  await writeFile(join(dir, 'README.md'), '# fixture\n', 'utf-8');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

describe('mergedSliceDeliveries', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-merged-slice-'));
    await initRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('a delivery merged into HEAD (its branch deleted) is found for its row', async () => {
    await writeHandoff(repo, 'HO-0001', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-0001');
    cutDeliveryBranch(repo, 'HO-0001', 'HEAD');
    git(repo, 'merge', '--ff-only', 'dispatch/HO-0001');
    git(repo, 'branch', '-d', 'dispatch/HO-0001');

    const result = await mergedSliceDeliveries(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.get('s1')).toBe('HO-0001');
  });

  it('a merged fix-up delivery is not found', async () => {
    await writeHandoff(repo, 'HO-0001', { workItem: WK, slice: 's1', fixupContext: 'F1: fix it' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-0001');
    cutDeliveryBranch(repo, 'HO-0001', 'HEAD');
    git(repo, 'merge', '--ff-only', 'dispatch/HO-0001');
    git(repo, 'branch', '-d', 'dispatch/HO-0001');

    const result = await mergedSliceDeliveries(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.has('s1')).toBe(false);
  });

  it('a merged delivery of another work item is not found', async () => {
    await writeHandoff(repo, 'HO-0001', { workItem: 'WK-0002', slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-0001');
    cutDeliveryBranch(repo, 'HO-0001', 'HEAD');
    git(repo, 'merge', '--ff-only', 'dispatch/HO-0001');
    git(repo, 'branch', '-d', 'dispatch/HO-0001');

    const result = await mergedSliceDeliveries(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.has('s1')).toBe(false);
  });

  it('a delivery on an unmerged branch is not found', async () => {
    await writeHandoff(repo, 'HO-0001', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-0001');
    cutDeliveryBranch(repo, 'HO-0001', 'HEAD');

    const result = await mergedSliceDeliveries(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.has('s1')).toBe(false);
  });

  it('a HEAD commit whose subject names a handoff with no file is skipped', async () => {
    await writeFile(join(repo, 'marker.txt'), 'x\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'dispatch: HO-9999');

    const result = await mergedSliceDeliveries(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.size).toBe(0);
  });
});

/** Commits a marker file onto `dispatch/<workItem>` (one branch per work item), creating it from `fromRef` the first time, or extending its current tip otherwise. Returns the new tip sha. */
function cutOntoWorkItemBranch(dir: string, workItem: string, hoId: string, fromRef: string): string {
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const branch = `dispatch/${workItem}`;
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    git(dir, 'checkout', '-q', branch);
  } else {
    git(dir, 'checkout', '-q', '-b', branch, fromRef);
  }
  execFileSync('bash', ['-c', `echo delivered > ${JSON.stringify(`${hoId}.delivered`)}`], { cwd: dir });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `dispatch: ${hoId}`);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

describe('findWorkItemChainHead', () => {
  let repo: string;

  async function setup(): Promise<void> {
    repo = await mkdtemp(join(tmpdir(), 'kb-chain-head-'));
    await initRepo(repo);
  }

  async function teardown(): Promise<void> {
    await rm(repo, { recursive: true, force: true });
  }

  it('no branch gives null', async () => {
    await setup();
    try {
      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toBeNull();
    } finally {
      await teardown();
    }
  });

  it('an unmerged branch gives its tip sha and the newest commit\'s handoff id', async () => {
    await setup();
    try {
      await writeHandoff(repo, 'HO-0001', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0001');
      cutOntoWorkItemBranch(repo, WK, 'HO-0001', 'HEAD');

      await writeHandoff(repo, 'HO-0002', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0002');
      const sha2 = cutOntoWorkItemBranch(repo, WK, 'HO-0002', `dispatch/${WK}`);

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ hoId: 'HO-0002', branch: `dispatch/${WK}`, sha: sha2, deliverySha: sha2 });
    } finally {
      await teardown();
    }
  });

  it('a branch whose handoff id has five digits (past HO-9999) is found as the tip', async () => {
    await setup();
    try {
      const sha = cutOntoWorkItemBranch(repo, WK, 'HO-10006', 'HEAD');

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ hoId: 'HO-10006', branch: `dispatch/${WK}`, sha, deliverySha: sha });
    } finally {
      await teardown();
    }
  });

  it('a branch whose commits are all reachable from HEAD counts as no branch', async () => {
    await setup();
    try {
      cutOntoWorkItemBranch(repo, WK, 'HO-0001', 'HEAD');
      git(repo, 'merge', '--ff-only', `dispatch/${WK}`);

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toBeNull();
    } finally {
      await teardown();
    }
  });

  it('a tip commit whose subject is not a dispatch delivery fails BAD_RECORD', async () => {
    await setup();
    try {
      const current = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
      git(repo, 'checkout', '-q', '-b', `dispatch/${WK}`);
      await writeFile(join(repo, 'marker.txt'), 'x\n', 'utf-8');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'not a delivery');
      git(repo, 'checkout', '-q', current);

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain(`dispatch/${WK}`);
    } finally {
      await teardown();
    }
  });
});

/**
 * Writes `.agent-runs/runs/<hoId>/<runId>/state.json` for `findActiveWorkItemRun` fixtures.
 * WK-0461 s3: `findActiveWorkItemRun` reads `work_item`/`mode` from the state itself — these
 * fixtures write NO handoff file at all, proving the match never comes from a parse of one.
 */
async function writeRunState(
  dir: string,
  hoId: string,
  runId: string,
  state: { status: string; heartbeat_at?: string; pid?: number; work_item?: string; mode?: string },
): Promise<void> {
  const runDir = join(dir, '.agent-runs', 'runs', hoId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
}

describe('findActiveWorkItemRun', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-active-run-'));
    await initRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('no runs directory gives null', async () => {
    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('finds a running implement run of the work item with a fresh heartbeat, with no handoff file on disk', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-0002', runId: 'RUN-0001' });
  });

  it('a running run recording another work_item is not found', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: 'WK-0002',
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('a running run recording a non-implement mode is not found, even with a matching work_item', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'code_review',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('a running state with an old heartbeat and a dead pid is not active', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: '2000-01-01T00:00:00.000Z',
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('excludeRunId leaves out that one run by run id, even with a fresh heartbeat', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK, 'RUN-0001');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('excludeRunId does not leave out a different run id under the same handoff id', async () => {
    await writeRunState(repo, 'HO-0002', 'RUN-0001', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });
    await writeRunState(repo, 'HO-0002', 'RUN-0002', {
      status: 'running',
      heartbeat_at: new Date().toISOString(),
      pid: 999999999,
      work_item: WK,
      mode: 'implement',
    });

    const result = await findActiveWorkItemRun(repo, WK, 'RUN-0001');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-0002', runId: 'RUN-0002' });
  });
});

/** Like `cutOntoWorkItemBranch`, but commits with subject `unfinished: <hoId>` — a stopped run's kept work, not a delivery. */
function cutUnfinishedOntoWorkItemBranch(dir: string, workItem: string, hoId: string, fromRef: string): string {
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const branch = `dispatch/${workItem}`;
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    git(dir, 'checkout', '-q', branch);
  } else {
    git(dir, 'checkout', '-q', '-b', branch, fromRef);
  }
  execFileSync('bash', ['-c', `echo kept > ${JSON.stringify(`${hoId}.kept`)}`], { cwd: dir });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `unfinished: ${hoId}`);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

describe('findWorkItemChainHead with a kept-work tip', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-chain-head-kept-'));
    await initRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('a branch of only unfinished: commits has no delivery: hoId is undefined', async () => {
    await writeHandoff(repo, 'HO-9001', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9001');
    const sha = cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9001', 'HEAD');

    const result = await findWorkItemChainHead(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: undefined, branch: `dispatch/${WK}`, sha });
  });

  it('a branch with a delivery, then kept work on top, reports the delivery as hoId and the tip sha', async () => {
    await writeHandoff(repo, 'HO-9002', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9002');
    const deliverySha = cutOntoWorkItemBranch(repo, WK, 'HO-9002', 'HEAD');

    await writeHandoff(repo, 'HO-9003', { workItem: WK, slice: 's2' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9003');
    const sha = cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9003', `dispatch/${WK}`);

    const result = await findWorkItemChainHead(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-9002', branch: `dispatch/${WK}`, sha, deliverySha });
  });

  it('a tip commit whose subject is neither dispatch: nor unfinished: still fails BAD_RECORD', async () => {
    const current = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${WK}`);
    await writeFile(join(repo, 'marker.txt'), 'x\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'salvage: HO-9004 RUN-abc');
    git(repo, 'checkout', '-q', current);

    const result = await findWorkItemChainHead(repo, WK);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('dispatch: HO-XXXX');
    expect(result.message).toContain('unfinished: HO-XXXX');
  });
});

describe('walkChain with kept work', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-walk-kept-'));
    await initRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('a range of only unfinished: commits returns no member, the tail newest-first, and rangeBase with no refusal', async () => {
    await writeHandoff(repo, 'HO-9010', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9010');
    const base = git(repo, 'rev-parse', 'HEAD');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9010', 'HEAD');

    await writeHandoff(repo, 'HO-9011', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9011');
    const tipSha = cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9011', `dispatch/${WK}`);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.membersNewestFirst).toEqual([]);
    expect(result.data.rangeBase).toBe(base);
    expect(result.data.unfinishedTail.map((t) => t.hoId)).toEqual(['HO-9011', 'HO-9010']);
    expect(result.data.unfinishedTail.every((t) => t.slice === 's1' && t.kind === 'slice')).toBe(true);
    expect(result.data.unfinishedTail[0]!.commitSha).toBe(tipSha);
  });

  it('a delivery with a kept commit after it returns the delivery as the one member and the kept commit as the tail', async () => {
    await writeHandoff(repo, 'HO-9012', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9012');
    cutOntoWorkItemBranch(repo, WK, 'HO-9012', 'HEAD');

    await writeHandoff(repo, 'HO-9013', { workItem: WK, slice: 's2' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9013');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9013', `dispatch/${WK}`);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.membersNewestFirst.map((m) => m.hoId)).toEqual(['HO-9012']);
    expect(result.data.unfinishedTail.map((t) => t.hoId)).toEqual(['HO-9013']);
  });

  it('a delivery that follows matching kept work of its own slice absorbs it: its range starts where the kept work starts', async () => {
    await writeHandoff(repo, 'HO-9014', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9014');
    cutOntoWorkItemBranch(repo, WK, 'HO-9014', 'HEAD');
    const afterS1 = git(repo, 'rev-parse', `dispatch/${WK}`);

    await writeHandoff(repo, 'HO-9015', { workItem: WK, slice: 's2' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9015');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9015', `dispatch/${WK}`);

    cutOntoWorkItemBranch(repo, WK, 'HO-9015', `dispatch/${WK}`);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.membersNewestFirst.map((m) => m.hoId)).toEqual(['HO-9015', 'HO-9014']);
    expect(result.data.unfinishedTail).toEqual([]);
    // HO-9015's delivery absorbs the kept commit below it: its range starts at HO-9014's delivery.
    expect(result.data.membersNewestFirst[0]!.parentSha).toBe(afterS1);
  });

  it('a kept commit below a delivery whose slice does not match that delivery fails BAD_RECORD', async () => {
    await writeHandoff(repo, 'HO-9016', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9016');
    cutOntoWorkItemBranch(repo, WK, 'HO-9016', 'HEAD');

    await writeHandoff(repo, 'HO-9017', { workItem: WK, slice: 's2' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9017');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9017', `dispatch/${WK}`);

    // HO-9018 delivers a different slice (s3) than the kept commit below it (s2) — mismatched.
    await writeHandoff(repo, 'HO-9018', { workItem: WK, slice: 's3' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9018');
    cutOntoWorkItemBranch(repo, WK, 'HO-9018', `dispatch/${WK}`);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('HO-9017');
  });

  it('a tail with no delivery below it is returned even when its kept commits mix slices — walkChain never judges tail uniformity', async () => {
    await writeHandoff(repo, 'HO-9019', { workItem: WK, slice: 's1' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9019');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9019', 'HEAD');

    await writeHandoff(repo, 'HO-9020', { workItem: WK, slice: 's2' });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'author HO-9020');
    cutUnfinishedOntoWorkItemBranch(repo, WK, 'HO-9020', `dispatch/${WK}`);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.membersNewestFirst).toEqual([]);
    expect(result.data.unfinishedTail.map((t) => t.slice)).toEqual(['s2', 's1']);
  });

  it('a kept commit whose handoff is missing fails BAD_RECORD, the same as a delivery', async () => {
    const current = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${WK}`);
    await writeFile(join(repo, 'marker.txt'), 'x\n', 'utf-8');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'unfinished: HO-9021');
    git(repo, 'checkout', '-q', current);

    const result = await walkChain(repo, `dispatch/${WK}`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('HO-9021');
  });
});
