import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SliceRow } from '@kb/wiki-core';

import { findWorkItemChainHead, sliceChainState, undeliveredSlices, type SliceDeliveryMember } from '../packages/dispatch-core/src/work-item-chain.js';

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
    const state = sliceChainState(rows, [member('HO-0001', WK, 's1')], WK);
    expect(state.deliveredBy.get('s1')).toBe('HO-0001');
    expect(state.undelivered).toEqual([]);
  });

  it('a fix-up member alone does not deliver its row', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [member('HO-0001', WK, 's1', 'F1: fix it')], WK);
    expect(state.deliveredBy.has('s1')).toBe(false);
    expect(state.undelivered).toEqual(['s1']);
  });

  it('a member of another work item does not deliver a row', () => {
    const rows = [row({ id: 's1' })];
    const state = sliceChainState(rows, [member('HO-0001', 'WK-0002', 's1')], WK);
    expect(state.deliveredBy.has('s1')).toBe(false);
    expect(state.undelivered).toEqual(['s1']);
  });

  it('a row with status done is delivered and not required', () => {
    const rows = [row({ id: 's1', status: 'done' })];
    const state = sliceChainState(rows, [], WK);
    expect(state.undelivered).toEqual([]);
    expect(state.notRequired).toEqual([{ id: 's1', status: 'done' }]);
    const node = state.projection.nodes.find((n) => n.id === 's1')!;
    expect(node.status).toBe('done');
  });

  it('a row with a closed status is not required and is not delivered', () => {
    const rows = [row({ id: 's1', status: 'cancelled' })];
    const state = sliceChainState(rows, [], WK);
    expect(state.undelivered).toEqual([]);
    expect(state.notRequired).toEqual([{ id: 's1', status: 'cancelled' }]);
  });

  it('undelivered keeps table order', () => {
    const rows = [row({ id: 's3' }), row({ id: 's1' }), row({ id: 's2' })];
    const state = sliceChainState(rows, [], WK);
    expect(state.undelivered).toEqual(['s3', 's1', 's2']);
  });

  it('the projection blocks a row whose depends_on row is undelivered and readies it once that row is delivered', () => {
    const rows = [row({ id: 's1' }), row({ id: 's2', depends_on: ['s1'] })];
    const blocked = sliceChainState(rows, [], WK);
    const blockedNode = blocked.projection.nodes.find((n) => n.id === 's2')!;
    expect(blockedNode.state).toBe('blocked');
    expect(blockedNode.blocked_by).toEqual([{ id: 's1', reason: 'unsatisfied' }]);

    const ready = sliceChainState(rows, [member('HO-0001', WK, 's1')], WK);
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
    expect(result.data).toEqual([{ work_item: WK, undelivered: [], notRequired: [] }]);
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
    await writeWorkItem(dir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await writeWorkItem(dir, 'WK-0002', [{ id: 's1' }, { id: 's2' }]);
    const members = [member('HO-0002', 'WK-0002', 's2'), member('HO-0001', 'WK-0001', 's1')];
    const result = await undeliveredSlices(dir, members);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([
      { work_item: 'WK-0001', undelivered: ['s2'], notRequired: [] },
      { work_item: 'WK-0002', undelivered: ['s1'], notRequired: [] },
    ]);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

async function writeHandoff(dir: string, hoId: string, fields: { mode?: string; workItem?: string }): Promise<void> {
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
      expect((result.detail as { reason: string }).reason).toBe('two_chain_heads');
    } finally {
      await teardown();
    }
  });
});
