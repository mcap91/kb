import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SliceRow } from '@kb/wiki-core';

import { findActiveWorkItemRun, findWorkItemChainHead, mergedSliceDeliveries, sliceChainState, undeliveredSlices, type SliceDeliveryMember } from '../packages/dispatch-core/src/work-item-chain.js';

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

  it('a two-member chain gives the newer handoff', async () => {
    await setup();
    try {
      await writeHandoff(repo, 'HO-0001', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0001');
      cutDeliveryBranch(repo, 'HO-0001', 'HEAD');

      await writeHandoff(repo, 'HO-0002', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0002');
      const sha2 = cutDeliveryBranch(repo, 'HO-0002', 'dispatch/HO-0001');

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ hoId: 'HO-0002', branch: 'dispatch/HO-0002', sha: sha2 });
    } finally {
      await teardown();
    }
  });

  it('a branch of another work item, a branch whose handoff is code_review, and a branch with no handoff file are skipped', async () => {
    await setup();
    try {
      await writeHandoff(repo, 'HO-0001', { workItem: 'WK-9999' });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0001');
      cutDeliveryBranch(repo, 'HO-0001', 'HEAD');

      await writeHandoff(repo, 'HO-0002', { workItem: WK, mode: 'code_review' });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0002');
      cutDeliveryBranch(repo, 'HO-0002', 'HEAD');

      cutDeliveryBranch(repo, 'HO-0003', 'HEAD');

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toBeNull();
    } finally {
      await teardown();
    }
  });

  it('two branches of the same work item that do not contain each other refuse SLICE_NOT_READY and the message names both', async () => {
    await setup();
    try {
      await writeHandoff(repo, 'HO-0001', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0001');
      cutDeliveryBranch(repo, 'HO-0001', 'HEAD');

      await writeHandoff(repo, 'HO-0002', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0002');
      cutDeliveryBranch(repo, 'HO-0002', 'HEAD');

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('SLICE_NOT_READY');
      expect(result.message).toContain('dispatch/HO-0001');
      expect(result.message).toContain('dispatch/HO-0002');
      expect(result.message).toContain('abandon-delivery');
      expect(result.message).not.toContain('git branch -D');
      expect((result.detail as { reason: string }).reason).toBe('two_chain_heads');
    } finally {
      await teardown();
    }
  });

  it('excludeHoId skips that branch as if it did not exist, turning two ends into one', async () => {
    await setup();
    try {
      await writeHandoff(repo, 'HO-0001', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0001');
      cutDeliveryBranch(repo, 'HO-0001', 'HEAD');

      await writeHandoff(repo, 'HO-0002', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-0002');
      const sha2 = cutDeliveryBranch(repo, 'HO-0002', 'HEAD');

      const excluded = await findWorkItemChainHead(repo, WK, 'HO-0001');
      expect(excluded.ok).toBe(true);
      if (!excluded.ok) return;
      expect(excluded.data).toEqual({ hoId: 'HO-0002', branch: 'dispatch/HO-0002', sha: sha2 });
    } finally {
      await teardown();
    }
  });

  it('a branch whose handoff id has five digits (past HO-9999) is found as the chain head; a three-digit id is skipped', async () => {
    await setup();
    try {
      cutDeliveryBranch(repo, 'HO-006', 'HEAD');

      await writeHandoff(repo, 'HO-10006', { workItem: WK });
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'author HO-10006');
      const sha = cutDeliveryBranch(repo, 'HO-10006', 'HEAD');

      const result = await findWorkItemChainHead(repo, WK);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ hoId: 'HO-10006', branch: 'dispatch/HO-10006', sha });
    } finally {
      await teardown();
    }
  });
});

/** Writes `.agent-runs/runs/<hoId>/<runId>/state.json` for `findActiveWorkItemRun` fixtures. */
async function writeRunState(
  dir: string,
  hoId: string,
  runId: string,
  state: { status: string; heartbeat_at?: string; pid?: number },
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

  it('finds a running implement handoff of the work item with a fresh heartbeat', async () => {
    await writeHandoff(repo, 'HO-0002', { workItem: WK });
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ hoId: 'HO-0002', runId: 'RUN-0001' });
  });

  it('a running handoff of another work item is not found', async () => {
    await writeHandoff(repo, 'HO-0002', { workItem: 'WK-0002' });
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('a running state with an old heartbeat and a dead pid is not active', async () => {
    await writeHandoff(repo, 'HO-0002', { workItem: WK });
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: '2000-01-01T00:00:00.000Z', pid: 999999999 });

    const result = await findActiveWorkItemRun(repo, WK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });

  it('the excluded handoff is not found, even with a fresh heartbeat', async () => {
    await writeHandoff(repo, 'HO-0002', { workItem: WK });
    await writeRunState(repo, 'HO-0002', 'RUN-0001', { status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 });

    const result = await findActiveWorkItemRun(repo, WK, 'HO-0002');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toBeNull();
  });
});
