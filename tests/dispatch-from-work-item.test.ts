/**
 * `dispatch`: the one function `wk` (or `handoff`) drives. With `wk` and no `fixup_context` it
 * writes the handoff `createHandoff` would write for a work item's `## Slices` row, then starts
 * the run the same way `launchDispatchBackground` does for a caller-supplied handoff path. With
 * `wk` and `fixup_context` it is a fix-up of the work item's last unmerged delivery instead.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import { dispatch, type DispatchBackgroundOpts, type DispatchBackgroundResult } from '../packages/dispatch-core/src/dispatch-background.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { MAX_FIXUPS_PER_CHAIN } from '../packages/dispatch-core/src/work-item-chain.js';
import type { DispatchResult } from '../packages/dispatch-core/src/errors.js';
import { writeSliceWorkItem } from './helpers/slice-fixture.js';
import { makeDeliveredHead } from './helpers/delivered-head.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const WK_ID = 'WK-9440';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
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

/** Raw frontmatter scalar/array readers — `parseHandoff` (ho.ts) does not parse `subject`/`allowed_agents` at all (authoring-only fields). */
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
  repo = await mkdtemp(join(tmpdir(), 'kb-dispatch-from-wk-'));
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('dispatch (wk form)', () => {
  it('writes the same handoff createHandoff would write for the row, starts the (mocked) run, and the reply holds the handoff id and watch command', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const { launch, calls } = mockLaunch();

    const result = await dispatch({ dir: repo, wk: WK_ID, model: 'claude-sonnet-5', launch });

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
    expect(frontmatterScalar(written, 'subject')).toBe('One-row direct build');
    expect(frontmatterList(written, 'allowed_agents')).toEqual(['claude-sonnet-5']);

    // Equal to what createHandoff itself writes for the row with the same subject/allowed_agents.
    const direct = await createHandoff({
      dir: repo,
      wk: WK_ID,
      slice: 's1',
      subject: 'One-row direct build',
      allowed_agents: ['claude-sonnet-5'],
    });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const directContent = await readFile(direct.data.handoffPath, 'utf-8');
    expect(normalizeHandoff(written)).toBe(normalizeHandoff(directContent));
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

    const result = await dispatch({ dir: repo, wk: WK_ID });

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

    const result = await dispatch({ dir: repo, wk: WK_ID });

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
        dir: repo, wk: WK_ID, model: 'no-such-model', backend: 'no-such-backend',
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

      // The next createHandoff call allocates HO-0001 (fresh repo, first allocation).
      const runDir = join(repo, '.agent-runs', 'runs', 'HO-0001', 'RUN-active');
      await mkdir(runDir, { recursive: true });
      await writeFile(
        join(runDir, 'state.json'),
        `${JSON.stringify({ schema_version: 2, status: 'running', pid: process.pid, heartbeat_at: new Date().toISOString() }, null, 2)}\n`,
      );

      const result = await dispatch({ dir: repo, wk: WK_ID, model: 'deepseek', backend: 'openrouter' });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ACTIVE_RUN_EXISTS');
      expect(await listHandoffFiles(repo)).toEqual([]);
    });

    it('an admission refusal (worker timeout above the operator cap) leaves wiki/handoffs/ with no new file', async () => {
      await bootstrapRepo(repo);
      await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
      await commitAll(repo);

      const result = await dispatch({ dir: repo, wk: WK_ID, timeout_secs: 999_999 });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORKER_TIMEOUT_EXCEEDS_CAP');
      expect(await listHandoffFiles(repo)).toEqual([]);
    });
  });
});

describe('dispatch (wk + fixup_context form)', () => {
  it('on a chain of one delivered slice, writes the same handoff createHandoff would write with the chain end as base_ref, starts one run, and returns handoffRelativePath and writeScope', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK_ID, slice: 's1' });

    const { launch, calls } = mockLaunch();

    const result = await dispatch({
      dir: repo, wk: WK_ID, fixup_context: 'F1: fix it', model: 'claude-sonnet-5', launch,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(result.data.handoffRelativePath).toBe('wiki/handoffs/HO-0002.md');
    expect(result.data.writeScope).toEqual(['src/a.ts']);

    const written = await readFile(join(repo, 'wiki', 'handoffs', 'HO-0002.md'), 'utf-8');

    const direct = await createHandoff({
      dir: repo,
      wk: WK_ID,
      slice: 's1',
      subject: 'One-row direct build',
      allowed_agents: ['claude-sonnet-5'],
      base_ref: head.branch,
      fixup_context: 'F1: fix it',
    });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    const directContent = await readFile(direct.data.handoffPath, 'utf-8');
    expect(normalizeHandoff(written)).toBe(normalizeHandoff(directContent));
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

    const result = await dispatch({ dir: repo, wk: WK_ID, fixup_context: 'F-over: fix it' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('FIXUP_LIMIT');
    expect(await listHandoffFiles(repo)).toEqual(before);
  });

  it('a work item with no unmerged delivery is refused INVALID_HANDOFF and writes no file', async () => {
    await bootstrapRepo(repo);
    await writeSliceWorkItem(repo, WK_ID, { title: 'One-row direct build' });
    await commitAll(repo);

    const result = await dispatch({ dir: repo, wk: WK_ID, fixup_context: 'F1: fix it' });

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

    const result = await dispatch({ dir: repo, wk: WK_ID, fixup_context: 'F1: fix it' });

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

    const result = await dispatch({ dir: repo, wk: WK_ID, fixup_context: '   ' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('fixup_context');
    expect(await listHandoffFiles(repo)).toEqual([]);
  });
});

describe('dispatch form selection', () => {
  it('handoff runs that file; neither handoff nor wk is refused MISSING_FIELD', async () => {
    const result = await dispatch({ dir: repo });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
  });

  it('fixup_context with handoff and no wk is refused INVALID_HANDOFF naming both', async () => {
    const result = await dispatch({ dir: repo, handoff: 'wiki/handoffs/HO-0001.md', fixup_context: 'F1: fix it' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('INVALID_HANDOFF');
    expect(result.message).toContain('fixup_context');
    expect(result.message).toContain('wk');
  });

  it('handoff with credentials is refused INVALID_HANDOFF naming credentials', async () => {
    const result = await dispatch({ dir: repo, handoff: 'wiki/handoffs/HO-0001.md', credentials: ['prod'] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('INVALID_HANDOFF');
    expect(result.message).toContain('credentials');
  });
});
