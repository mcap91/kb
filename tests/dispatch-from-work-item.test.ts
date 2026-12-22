/**
 * `dispatch`: the one function `work_item` or a job `mode` drives. With `work_item` and no
 * `fixup_context` it writes the handoff `createHandoff` would write for a work item's
 * `## Slices` row, then starts the run the same way `launchDispatchBackground` does for a
 * written handoff path. With `work_item` and `fixup_context` it is a fix-up of the work item's
 * last unmerged delivery instead. With `work_item` and `mode: code_review` it finds the work
 * item's own chain end, derives the review handoff `deriveReview` would write for it, and starts
 * that run instead.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import { dispatch, type DispatchBackgroundOpts, type DispatchBackgroundResult } from '../packages/dispatch-core/src/dispatch-background.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { MAX_FIXUPS_PER_CHAIN } from '../packages/dispatch-core/src/work-item-chain.js';
import type { DispatchResult } from '../packages/dispatch-core/src/errors.js';
import { writeSliceWorkItem } from './helpers/slice-fixture.js';
import { makeDeliveredHead as makeDeliveredHandoffBranch, type DeliveredHead, type DeliveredHeadOpts } from './helpers/delivered-head.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const WK_ID = 'WK-9440';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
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
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${workBranch}`], { cwd: opts.dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    execFileSync('git', ['update-ref', `refs/heads/${workBranch}`, head.branch], { cwd: opts.dir });
  } else {
    execFileSync('git', ['branch', workBranch, head.branch], { cwd: opts.dir });
  }
  execFileSync('git', ['branch', '-D', head.branch], { cwd: opts.dir });
  return { ...head, branch: workBranch };
}

async function bootstrapRepo(repo: string): Promise<void> {
  await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
}

async function commitAll(repo: string, message = 'init'): Promise<void> {
  git(repo, 'init');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', message);
}

async function listHandoffFiles(repo: string): Promise<string[]> {
  try {
    return (await readdir(join(repo, 'wiki', 'handoffs'))).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
}

async function registerModel(repo: string): Promise<void> {
  await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
  await writeFile(
    join(repo, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }, null, 2),
  );
  await writeFile(
    join(repo, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } }, null, 2),
  );
}

/** What a delivered implement run leaves behind for `deriveReview` to find it delivered. */
async function writeResponseDoc(repo: string, handoffId: string): Promise<void> {
  await writeFile(
    join(repo, 'wiki', 'handoffs', `${handoffId}.response.md`),
    '---\nhandoff_id: ' + handoffId + '\noutcome: delivered\n---\n\n# Response\n',
    'utf-8',
  );
}

/** The response doc a finished review leaves (capture.ts's own stamp), so a later fix-up derives `kind: 'fixup'`. */
async function finishReview(repo: string, reviewId: string): Promise<void> {
  await writeFile(
    join(repo, 'wiki', 'handoffs', `${reviewId}.response.md`),
    [
      '---',
      `handoff_id: ${reviewId}`,
      'outcome: delivered',
      'recovery_outcome: no_findings',
      'recovery_valid: true',
      'worker_report_chars: 500',
      '---',
      '',
      '# Response: Code review',
      '',
    ].join('\n'),
    'utf-8',
  );
}

/** A work item whose `## Slices` table has one row per `rows` entry (id + title), for the SLICES_UNDELIVERED fixtures. */
async function writeTwoRowWorkItem(repo: string, workItem: string, rows: { id: string; title: string }[]): Promise<void> {
  const text = [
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
    ...rows.map((row) => `| ${row.id} | ${row.title} | src/${row.id}.ts | | npm test | todo |`),
    '',
  ].join('\n');
  await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
  await writeFile(join(repo, 'wiki', 'issues', `${workItem}.md`), text);
}

/** Matches a review's own `handoffRelativePath` (e.g. `wiki/handoffs/HO-0003.md`) and captures its id. */
function reviewIdFromRelativePath(relativePath: string): string {
  const match = /HO-\d+/.exec(relativePath);
  if (!match) throw new Error(`not a handoff path: ${relativePath}`);
  return match[0];
}

/** Raw frontmatter scalar/array readers, for fields `parseHandoff` (ho.ts) does not read into its typed result. */
function frontmatterScalar(content: string, field: string): string | null {
  return new RegExp(`^${field}: "((?:[^"\\\\]|\\\\.)*)"$`, 'm').exec(content)?.[1]?.replace(/\\"/g, '"') ?? null;
}

function frontmatterList(content: string, field: string): string[] {
  const inline = new RegExp(`^${field}:\\s*\\[(.*)\\]$`, 'm').exec(content);
  if (inline) {
    return inline[1].split(',').map((s) => s.trim()).filter(Boolean);
  }
  const blockMatch = new RegExp(`^${field}:\\n((?:  - .*\\n?)*)`, 'm').exec(content);
  if (!blockMatch) return [];
  return blockMatch[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim());
}

/** Strips authoring-time-only lines (id/created/updated/base_sha) that legitimately differ between two otherwise-equal createHandoff calls. */
function normalizeHandoff(content: string): string {
  return content
    .split('\n')
    .filter((line) => !/^(id|created|updated|base_sha):/.test(line))
    .map((line) => line.replace(/^# HO-\d{4}:/, '# HO-####:'))
    .join('\n');
}

/** A launch stub that never spawns a real controller: records the opts it was given and returns a fixed running result. */
function mockLaunch(): {
  launch: (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>>;
  calls: DispatchBackgroundOpts[];
} {
  const calls: DispatchBackgroundOpts[] = [];
  const launch = async (opts: DispatchBackgroundOpts): Promise<DispatchResult<DispatchBackgroundResult>> => {
    calls.push(opts);
    return {
      ok: true,
      data: {
        runId: 'RUN-mock',
        handoffId: 'HO-mock',
        model: opts.model ?? 'deepseek',
        status: 'running',
        runDir: '/mock/run-dir',
        statePath: '/mock/run-dir/state.json',
        logPath: '/mock/run-dir/worker-output.log',
        responsePath: '/mock/HO-mock.response.md',
        pid: 4242,
        watch: 'npx tsx mock-watch --run-id RUN-mock',
      },
    };
  };
  return { launch, calls };
}

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'kb-dispatch-from-work-item-'));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('dispatch (work_item form)', () => {
  it('writes the same handoff createHandoff would write for the row, starts the (mocked) run, and the reply holds the handoff id and watch command', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const { launch, calls } = mockLaunch();

    const result = await dispatch({ dir: repo, work_item: WK_ID, model: 'claude-sonnet-5', launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.handoffId).toBe('HO-mock');
    expect(result.data.watch).toBe('npx tsx mock-watch --run-id RUN-mock');
    expect(result.data.handoffRelativePath).toBe('wiki/handoffs/HO-0001.md');
    expect(result.data.writeScope).toEqual(['src/a.ts']);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.handoff).toBe('wiki/handoffs/HO-0001.md');
    expect(calls[0]?.model).toBe('claude-sonnet-5');

    const files = await listHandoffFiles(repo);
    expect(files).toEqual(['HO-0001.md']);

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0001.md'), 'utf-8');

    // Equal to what createHandoff itself writes for the row.
    const direct = await createHandoff({
      dir: repo,
      work_item: WK_ID,
      slice: 's1',
    });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const directContent = await readFile(direct.data.handoffPath, 'utf-8');
    expect(normalizeHandoff(written)).toBe(normalizeHandoff(directContent));
  });

  it('the written handoff has no subject, allowed_agents, depends_on, area or initiative key', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, model: 'claude-sonnet-5', launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0001.md'), 'utf-8');
    for (const field of ['subject', 'allowed_agents', 'depends_on', 'area', 'initiative']) {
      expect(new RegExp(`^${field}:`, 'm').test(written)).toBe(false);
    }
  });

  it('the slice form with vars writes them into the handoff', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const { launch } = mockLaunch();

    const result = await dispatch({ dir: repo, work_item: WK_ID, vars: ['FOO=bar'], launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0001.md'), 'utf-8');
    expect(frontmatterList(written, 'vars')).toEqual(['FOO=bar']);
  });

  it('no slice given on a table with several rows is refused MISSING_FIELD and lists the rows', async () => {
    await bootstrapRepo(repo);
    const twoRowWk = [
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
      '| s1 | First slice | src/a.ts | | npm test | todo |',
      '| s2 | Second slice | src/b.ts | | npm test | todo |',
      '',
    ].join('\n');
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${WK_ID}.md`), twoRowWk);
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('s1');
    expect(result.message).toContain('s2');

    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('a call on a row already delivered is refused SLICE_NOT_READY', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    const beforeCall = await listHandoffFiles(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');

    expect(await listHandoffFiles(repo)).toEqual(beforeCall);
  });

  describe('a refusal after the handoff is written removes it (real launchDispatchBackground, no mock)', () => {
    it('an unknown model leaves wiki/handoffs/ with no new file', async () => {
      await bootstrapRepo(repo);
      await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
      await commitAll(repo);

      const result = await dispatch({
        dir: repo, work_item: WK_ID, model: 'no-such-model', backend: 'no-such-backend',
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('MODEL_NOT_FOUND');
      expect(await listHandoffFiles(repo)).toEqual([]);
    });

    it('an active run of the work item leaves wiki/handoffs/ with no new file', async () => {
      await bootstrapRepo(repo);
      await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
      await registerModel(repo);
      await writeHostConfig({ backends: { openrouter: null } });
      await commitAll(repo);

      // WK-0461 s3: findActiveWorkItemRun reads work_item/mode from the run's own state.json,
      // never a handoff file — a run dir named for the id the next createHandoff call will
      // allocate (HO-0001, fresh repo, first allocation) stands in for "another implement run
      // of this work item is active" without needing a real second handoff on disk.
      const runDir = join(repo, '.agent-runs', 'runs', 'HO-0001', 'RUN-active');
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, 'state.json'),
        `${JSON.stringify({ schema_version: 2, status: 'running', pid: process.pid, heartbeat_at: new Date().toISOString(), work_item: WK_ID, mode: 'implement' }, null, 2)}\n`,
      );

      const result = await dispatch({ dir: repo, work_item: WK_ID, model: 'deepseek', backend: 'openrouter' });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ACTIVE_RUN_EXISTS');
      expect(await listHandoffFiles(repo)).toEqual([]);
    });

    it('an admission refusal (worker timeout above the operator cap) leaves wiki/handoffs/ with no new file', async () => {
      await bootstrapRepo(repo);
      await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
      await commitAll(repo);

      const result = await dispatch({ dir: repo, work_item: WK_ID, worker_timeout_seconds: 999_999 });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORKER_TIMEOUT_EXCEEDS_CAP');
      expect(await listHandoffFiles(repo)).toEqual([]);
    });
  });
});

describe('dispatch (work_item + fixup_context form)', () => {
  it('on a chain of one delivered slice, writes a handoff whose base_ref is the chain end, starts one run, and returns handoffRelativePath and writeScope', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });

    const { launch, calls } = mockLaunch();

    const result = await dispatch({
      dir: repo, work_item: WK_ID, fixup_context: 'F1: fix it', model: 'claude-sonnet-5', launch,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(result.data.handoffRelativePath).toBe('wiki/handoffs/HO-0002.md');
    expect(result.data.writeScope).toEqual(['src/a.ts']);

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0002.md'), 'utf-8');
    expect(frontmatterScalar(written, 'base_ref')).toBe(head.branch);

    const direct = await createHandoff({
      dir: repo,
      work_item: WK_ID,
      slice: 's1',
      fixup_context: 'F1: fix it',
    });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const directContent = await readFile(direct.data.handoffPath, 'utf-8');
    expect(normalizeHandoff(written)).toBe(normalizeHandoff(directContent));
  });

  /** Authors the chain end a fix-up repairs, with the given grants, and cuts the work item's unmerged dispatch/ branch. */
  async function authorChainEnd(grants: {
    credentials?: string[];
    vars?: string[];
    data_mounts?: string[];
    worker_timeout_seconds?: number;
  }): Promise<string> {
    const original = await createHandoff({ dir: repo, work_item: WK_ID, slice: 's1', ...grants });
    if (!original.ok) throw new Error(original.message);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'original handoff');
    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).toString().trim();
    const hoId = original.data.handoffId;
    git(repo, 'checkout', '-b', `dispatch/${WK_ID}`);
    await writeFile(join(repo, `${hoId}.delivered`), 'delivered\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', `dispatch: ${hoId}`);
    git(repo, 'checkout', originalBranch);
    return hoId;
  }

  it("with no grant given, copies credentials, vars, data_mounts and worker_timeout_seconds from the chain end's handoff", async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    await authorChainEnd({
      credentials: ['cred-a'], vars: ['KEY=value'], data_mounts: ['data/one'], worker_timeout_seconds: 900,
    });

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: 'F1: fix it', launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = await parseHandoff(join(repo, result.data.handoffRelativePath));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      credentials: ['cred-a'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      worker_timeout_seconds: 900,
    });
  });

  it("with credentials: [] given, its credentials is empty", async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    await authorChainEnd({ credentials: ['cred-a'] });

    const { launch } = mockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: 'F1: fix it', credentials: [], launch });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = await parseHandoff(join(repo, result.data.handoffRelativePath));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.credentials).toEqual([]);
  });

  it('a chain that already holds three fix-ups is refused FIXUP_LIMIT, and wiki/handoffs/ holds no new file', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    let head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    for (let i = 0; i < MAX_FIXUPS_PER_CHAIN; i++) {
      head = await makeDeliveredHead({
        dir: repo, hoId: `HO-000${i + 2}`, workItem: WK_ID, slice: 's1', fromRef: head.branch,
        handoffExtra: { fixup_context: `F${i + 1}: fix it` },
      });
    }
    const before = await listHandoffFiles(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: 'F-over: fix it' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('FIXUP_LIMIT');
    expect(await listHandoffFiles(repo)).toEqual(before);
  });

  it('a work item with no unmerged delivery is refused INVALID_HANDOFF and writes no file', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: 'F1: fix it' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('INVALID_HANDOFF');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('a table with several rows, fixup_context and no slice is refused MISSING_FIELD, and the message lists the rows', async () => {
    await bootstrapRepo(repo);
    const twoRowWk = [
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
      '| s1 | First slice | src/a.ts | | npm test | todo |',
      '| s2 | Second slice | src/b.ts | | npm test | todo |',
      '',
    ].join('\n');
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${WK_ID}.md`), twoRowWk);
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: 'F1: fix it' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('s1');
    expect(result.message).toContain('s2');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('a blank fixup_context is refused MISSING_FIELD', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, fixup_context: '   ' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('fixup_context');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });
});

describe('dispatch (work_item + mode: code_review form)', () => {
  it('on a chain of two delivered slices, writes a review handoff whose range ends at the second slice\'s delivery, and starts one run', async () => {
    await bootstrapRepo(repo);
    await writeTwoRowWorkItem(repo, WK_ID, [
      { id: 's1', title: 'First slice' },
      { id: 's2', title: 'Second slice' },
    ]);
    await commitAll(repo);

    const first = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, first.hoId);
    const second = await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: WK_ID, slice: 's2', fromRef: first.branch });
    await writeResponseDoc(repo, second.hoId);

    const { launch, calls } = mockLaunch();

    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.handoff).toBe(result.data.handoffRelativePath);
    expect(result.data.handoffRelativePath).toMatch(/^wiki\/handoffs\/HO-\d+\.md$/);
    expect(result.data.writeScope).toBeUndefined();
    expect(result.data.review?.kind).toBe('whole_chain');
    expect(result.data.review?.range.endsWith(`..${second.sha}`)).toBe(true);

    const reviewId = reviewIdFromRelativePath(result.data.handoffRelativePath);
    const written = await readFile(join(repo, 'wiki', 'handoffs', `${reviewId}.md`), 'utf-8');
    expect(written).toContain('mode: code_review');
  });

  it('on a chain of one delivered slice and one fix-up after it, with no review yet, the range ends at the fix-up\'s delivery', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, head.hoId);
    const fixup = await makeDeliveredHead({
      dir: repo, hoId: 'HO-0002', workItem: WK_ID, slice: 's1', fromRef: head.branch,
      handoffExtra: { fixup_context: 'F1: fix it' },
    });
    await writeResponseDoc(repo, fixup.hoId);

    const { launch, calls } = mockLaunch();
    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(result.data.review?.range.endsWith(`..${fixup.sha}`)).toBe(true);

    // One branch per work item means there is only ever one way to derive a review: by work_item,
    // always against the chain's current tip (the fix-up's delivery) — there is no longer a
    // separate "derive from the slice's own handoff id" path to compare against.
    const direct = await deriveReview({ dir: repo, work_item: WK_ID });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.data.range.endsWith(`..${fixup.sha}`)).toBe(true);
    expect(direct.data.range).toBe(result.data.review?.range);
  });

  it('after a finished review and one fix-up, writes a review of kind fixup', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, head.hoId);

    const firstReview = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', launch: mockLaunch().launch });
    expect(firstReview.ok).toBe(true);
    if (!firstReview.ok) return;
    expect(firstReview.data.review?.kind).toBe('whole_chain');
    const firstReviewId = reviewIdFromRelativePath(firstReview.data.handoffRelativePath);
    await finishReview(repo, firstReviewId);

    const fixup = await makeDeliveredHead({
      dir: repo, hoId: 'HO-0003', workItem: WK_ID, slice: 's1', fromRef: head.branch,
      handoffExtra: { fixup_context: 'F1: fix it' },
    });
    await writeResponseDoc(repo, fixup.hoId);

    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', launch: mockLaunch().launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.review?.kind).toBe('fixup');
    expect(result.data.review?.earlierReviewId).toBe(firstReviewId);
  });

  it('on a work item with one delivered slice and one slice with no delivery, the call is refused SLICES_UNDELIVERED and writes no file', async () => {
    await bootstrapRepo(repo);
    await writeTwoRowWorkItem(repo, WK_ID, [
      { id: 's1', title: 'First slice' },
      { id: 's2', title: 'Second slice' },
    ]);
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, head.hoId);
    const before = await listHandoffFiles(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICES_UNDELIVERED');
    expect(await listHandoffFiles(repo)).toEqual(before);
  });

  it('a work item with no unmerged delivery is refused BAD_RECORD and writes no file', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(WK_ID);
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('a launch refusal after the review handoff was written removes the file (real launchDispatchBackground, no mock)', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, head.hoId);
    const before = await listHandoffFiles(repo);

    const result = await dispatch({
      dir: repo, work_item: WK_ID, mode: 'code_review', model: 'no-such-model', backend: 'no-such-backend',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(await listHandoffFiles(repo)).toEqual(before);
  });

  it('the result holds review.hostValidation and review.evidenceRelativePath', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });
    await writeResponseDoc(repo, head.hoId);

    const result = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', launch: mockLaunch().launch });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.review?.hostValidation).toBeDefined();
    expect(result.data.review?.hostValidation.status).toBe('pass');
    expect(typeof result.data.review?.evidenceRelativePath).toBe('string');
    expect(result.data.review?.evidenceRelativePath.length).toBeGreaterThan(0);
  });

  it('mode: code_review with slice, with fixup_context, or with credentials is refused INVALID_HANDOFF naming the input; with no work_item, MISSING_FIELD naming work_item', async () => {
    const withSlice = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', slice: 's1' });
    expect(withSlice.ok).toBe(false);
    if (!withSlice.ok) {
      expect(withSlice.error).toBe('INVALID_HANDOFF');
      expect(withSlice.message).toContain('slice');
    }

    const withFixupContext = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', fixup_context: 'F1: fix it' });
    expect(withFixupContext.ok).toBe(false);
    if (!withFixupContext.ok) {
      expect(withFixupContext.error).toBe('INVALID_HANDOFF');
      expect(withFixupContext.message).toContain('fixup_context');
    }

    const withCredentials = await dispatch({ dir: repo, work_item: WK_ID, mode: 'code_review', credentials: ['prod'] });
    expect(withCredentials.ok).toBe(false);
    if (!withCredentials.ok) {
      expect(withCredentials.error).toBe('INVALID_HANDOFF');
      expect(withCredentials.message).toContain('credentials');
    }

    const withNoWorkItem = await dispatch({ dir: repo, mode: 'code_review' });
    expect(withNoWorkItem.ok).toBe(false);
    if (!withNoWorkItem.ok) {
      expect(withNoWorkItem.error).toBe('MISSING_FIELD');
      expect(withNoWorkItem.message).toContain('work_item');
    }
  });
});

describe('dispatch (job form)', () => {
  it('writes the same handoff createHandoff would write for mode: research, a title, one acceptance and one validation item, and starts the (mocked) run', async () => {
    await bootstrapRepo(repo);
    await commitAll(repo);

    const { launch, calls } = mockLaunch();

    const result = await dispatch({
      dir: repo,
      mode: 'research',
      title: 'Investigate the flaky suite',
      acceptance: ['The root cause is named'],
      validation: ['npm test'],
      launch,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);

    const files = await listHandoffFiles(repo);
    expect(files).toEqual(['HO-0001.md']);

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0001.md'), 'utf-8');

    const direct = await createHandoff({
      dir: repo,
      mode: 'research',
      title: 'Investigate the flaky suite',
      acceptance: ['The root cause is named'],
      validation: ['npm test'],
    });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const directContent = await readFile(direct.data.handoffPath, 'utf-8');
    expect(normalizeHandoff(written)).toBe(normalizeHandoff(directContent));
  });

  it('mode: explore_code with web: true is refused ENVELOPE_EXCEEDS_MODE by the real launch, and wiki/handoffs/ holds no new file', async () => {
    await bootstrapRepo(repo);
    await commitAll(repo);

    const result = await dispatch({
      dir: repo,
      mode: 'explore_code',
      title: 'Explore the graph module',
      acceptance: ['Findings are written'],
      validation: ['npm test'],
      web: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ENVELOPE_EXCEEDS_MODE');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });

  it('mode: redteam with slice is refused INVALID_HANDOFF naming both; mode: research with no validation is refused MISSING_FIELD naming validation; title with work_item is refused INVALID_HANDOFF naming both', async () => {
    const withSlice = await dispatch({ dir: repo, mode: 'redteam', slice: 's1' });
    expect(withSlice.ok).toBe(false);
    if (!withSlice.ok) {
      expect(withSlice.error).toBe('INVALID_HANDOFF');
      expect(withSlice.message).toContain('slice');
    }

    const withNoValidation = await dispatch({
      dir: repo, mode: 'research', title: 'Investigate it', acceptance: ['Found it'],
    });
    expect(withNoValidation.ok).toBe(false);
    if (!withNoValidation.ok) {
      expect(withNoValidation.error).toBe('MISSING_FIELD');
      expect(withNoValidation.message).toContain('validation');
    }

    const withTitle = await dispatch({ dir: repo, work_item: WK_ID, title: 'Not a job' });
    expect(withTitle.ok).toBe(false);
    if (!withTitle.ok) {
      expect(withTitle.error).toBe('INVALID_HANDOFF');
      expect(withTitle.message).toContain('title');
      expect(withTitle.message).toContain('work_item');
    }
  });
});

describe('dispatch form selection', () => {
  it('neither work_item nor a job mode is refused MISSING_FIELD, naming work_item and the job modes, and not handoff', async () => {
    const result = await dispatch({ dir: repo });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('work_item');
    expect(result.message).toContain('redteam');
    expect(result.message).toContain('research');
    expect(result.message).toContain('explore_code');
    expect(result.message).not.toContain('handoff');
  });

  it('fixup_context without work_item is refused INVALID_HANDOFF naming both', async () => {
    const result = await dispatch({ dir: repo, fixup_context: 'F1: fix it' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('INVALID_HANDOFF');
    expect(result.message).toContain('fixup_context');
    expect(result.message).toContain('work_item');
  });
});
