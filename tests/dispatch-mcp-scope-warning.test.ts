/**
 * `dispatch` warns, in its result's `warnings` array, when a written handoff's write scope
 * overlaps one of the source directories a kb-dispatch MCP server fingerprinted at start.
 *
 * Drives the real server built by `createServer` through an MCP client over the SDK's
 * in-memory transport, as tests/dispatch-mcp-stale-server.test.ts does, with a fixture
 * repo (bootstrapped wiki, a git commit, a work item with a `## Slices` row) that
 * `createHandoff` accepts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { bootstrap } from '@kb/wiki-core';
import type { DispatchBackgroundOpts, DispatchBackgroundResult, DispatchResult } from '@kb/dispatch-core';

import { createServer } from '../packages/dispatch-mcp/src/create-server.js';
import { scopeOverlapWarnings } from '../packages/dispatch-mcp/src/code-freshness.js';
import { SLICE_ID, writeSliceWorkItem } from './helpers/slice-fixture.js';

const WK_ID = 'WK-9901';

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
}

/** The three source dirs a kb-dispatch server fingerprints, each holding one file, rooted under `root`. */
async function makeServerSrcDirs(root: string): Promise<string[]> {
  const dirs = [
    join(root, 'packages', 'dispatch-mcp', 'src'),
    join(root, 'packages', 'dispatch-core', 'src'),
    join(root, 'packages', 'wiki-core', 'src'),
  ];
  await mkdir(dirs[0]!, { recursive: true });
  await mkdir(dirs[1]!, { recursive: true });
  await mkdir(dirs[2]!, { recursive: true });
  await writeFile(join(dirs[0]!, 'one.ts'), 'export const one = 1;\n', 'utf8');
  await writeFile(join(dirs[1]!, 'two.ts'), 'export const two = 2;\n', 'utf8');
  await writeFile(join(dirs[2]!, 'three.ts'), 'export const three = 3;\n', 'utf8');
  return dirs;
}

/** A fixture repo createHandoff accepts, plus the server's source dirs (default: inside the repo). */
async function setupRepo(opts: { writeScope: string[]; srcDirsRoot?: string }): Promise<{ dir: string; srcDirs: string[] }> {
  const dir = await makeTempDir('kb-scope-warn-repo-');
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await writeSliceWorkItem(dir, WK_ID, { write_scope: opts.writeScope });
  const srcDirs = await makeServerSrcDirs(opts.srcDirsRoot ?? dir);
  git(dir, 'init');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
  return { dir, srcDirs };
}

async function connect(
  srcDirs: string[],
  launch?: (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>>,
): Promise<{ server: ReturnType<typeof createServer>; client: Client }> {
  const server = createServer({ srcDirs, launch });
  const client = new Client({ name: 'kb-scope-warning-test', version: '0.0.1' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

/** A launch stub that never spawns a real controller: returns a fixed running result. */
function mockLaunch(): (opts: DispatchBackgroundOpts) => Promise<DispatchResult<DispatchBackgroundResult>> {
  return async (opts) => ({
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
  });
}

function parseBody(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

function callArgs(dir: string, slice: string = SLICE_ID): Record<string, unknown> {
  return { dir, subject: 'scope-warning-test', allowed_agents: ['claude'], work_item: WK_ID, slice };
}

const OVERLAPPING_SCOPE = ['packages/dispatch-core/src/feature.ts', 'docs/note.md'];

describe('dispatch write-scope overlap warnings (T1-T8, work_item form)', () => {
  // T1: an overlapping entry warns, names the entry and the source dir it overlaps, says
  // SERVER_STALE and reconnect, and never names a non-overlapping entry. The handoff still
  // gets written: nothing is refused.
  it('T1: warns on an overlapping entry, naming it and the overlapped dir, not the clean entry', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(dir) }));
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('packages/dispatch-core/src/feature.ts');
      expect(warnings[0]).toContain('packages/dispatch-core/src');
      expect(warnings[0]).toContain('SERVER_STALE');
      expect(warnings[0]).toContain('reconnect');
      expect(warnings[0]).not.toContain('docs/note.md');
      const data = body.data as { handoffRelativePath: string };
      expect(existsSync(join(dir, data.handoffRelativePath))).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T2: a write_scope entry that is an ancestor of all three source dirs overlaps every one
  // of them, and the warning names each.
  it('T2: a write_scope entry that is an ancestor of every source dir names all three', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: ['packages/'] });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(dir) }));
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('packages/');
      expect(warnings[0]).toContain('packages/dispatch-mcp/src');
      expect(warnings[0]).toContain('packages/dispatch-core/src');
      expect(warnings[0]).toContain('packages/wiki-core/src');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T3: a write_scope with no overlap at all carries no warnings key; the field written
  // into the handoff is reported back unchanged.
  it('T3: a write_scope with no overlap carries no warnings key', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: ['docs/note.md'] });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(dir) }));
      expect(body.ok).toBe(true);
      expect(body.warnings).toBeUndefined();
      expect((body.data as { writeScope: string[] }).writeScope).toEqual(['docs/note.md']);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T4: a repo that is not the server's own checkout (its source dirs live in an unrelated
  // tree) never overlaps, however the write scope reads.
  it('T4: a repo that is not the server\'s checkout never warns', async () => {
    const outsideRoot = await makeTempDir('kb-scope-warn-outside-');
    const { dir } = await setupRepo({ writeScope: OVERLAPPING_SCOPE, srcDirsRoot: outsideRoot });
    const srcDirs = await makeServerSrcDirs(outsideRoot);
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(dir) }));
      expect(body.ok).toBe(true);
      expect(body.warnings).toBeUndefined();
      expect((body.data as { writeScope: string[] }).writeScope).toEqual(OVERLAPPING_SCOPE);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T5: a symlinked `dir` names the same repo once resolved, so the warning is identical.
  it('T5: a symlinked dir produces the same warning as the real path', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const link = join(tmpdir(), `kb-scope-warn-link-${process.pid}-${Date.now()}`);
    await symlink(dir, link);
    cleanups.push(link);
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(link) }));
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('packages/dispatch-core/src/feature.ts');
      expect(warnings[0]).toContain('packages/dispatch-core/src');
      expect(warnings[0]).toContain('SERVER_STALE');
      expect(warnings[0]).toContain('reconnect');
      expect(warnings[0]).not.toContain('docs/note.md');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T6: a failed call (an unknown slice id) is unaffected: the error body is unchanged and
  // carries no warnings key, on the base commit and after this change alike.
  it('T6: a failed call carries no warnings key', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(dir, 'no-such-slice') }));
      expect(body.ok).toBe(false);
      expect(body.warnings).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // T7: a source directory that cannot be realpath'd fails the check itself, not the write
  // scope rule; the function reports that and never throws.
  it('T7: scopeOverlapWarnings never throws on a source dir that does not exist', async () => {
    const dir = await makeTempDir('kb-scope-warn-t7-');
    const missing = join(dir, 'does-not-exist');
    const warnings = scopeOverlapWarnings(dir, ['src/x.ts'], [missing]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(missing);
  });

  // T8: `dir` given relative to the test process's cwd resolves to the same repo as the
  // absolute path, so the warning is identical.
  it('T8: a dir relative to the process cwd produces the same warning as the absolute path', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const relativeDir = relative(process.cwd(), dir);
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: callArgs(relativeDir) }));
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('packages/dispatch-core/src/feature.ts');
      expect(warnings[0]).toContain('packages/dispatch-core/src');
      expect(warnings[0]).toContain('SERVER_STALE');
      expect(warnings[0]).toContain('reconnect');
      expect(warnings[0]).not.toContain('docs/note.md');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe('dispatch write-scope overlap warnings', () => {
  // The MCP dispatch tool's work_item-driven form writes a handoff the same way create-handoff does
  // and carries the same writeScope field; the server warns on it the same way, under the same
  // key. The real background launcher is replaced with a mock (connect's launch seam) so no
  // controller process is spawned.
  it('a successful dispatch with work_item whose row write scope overlaps returns warnings', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: { dir, work_item: WK_ID, slice: SLICE_ID } }));
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('packages/dispatch-core/src/feature.ts');
      expect(warnings[0]).not.toContain('docs/note.md');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('a successful dispatch with no overlap carries no warnings key', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: ['docs/note.md'] });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: { dir, work_item: WK_ID, slice: SLICE_ID } }));
      expect(body.ok).toBe(true);
      expect(body.warnings).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('a refused dispatch carries no warnings key', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({ name: 'dispatch', arguments: { dir, work_item: 'WK-0000' } }));
      expect(body.ok).toBe(false);
      expect(body.warnings).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe('dispatch no longer takes a handoff path', () => {
  // The MCP input schema drops the unknown `handoff` key (as for every kb tool), so a call
  // naming neither `work_item` nor a job `mode` is refused MISSING_FIELD, the same as a call with
  // no input at all.
  it('a call with only dir and a stray handoff is refused MISSING_FIELD', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: OVERLAPPING_SCOPE });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({
        name: 'dispatch',
        arguments: { dir, handoff: 'wiki/handoffs/HO-9999.md' },
      }));
      expect(body.ok).toBe(false);
      expect(body.error).toBe('MISSING_FIELD');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // A stray `handoff` key given alongside `work_item` is dropped, not refused by name: the call runs
  // the `work_item` form, which writes its own new handoff and starts that — never the given path.
  it('a call with work_item and a stray handoff writes a new handoff for the row, not the given path', async () => {
    const { dir, srcDirs } = await setupRepo({ writeScope: ['docs/note.md'] });
    const { server, client } = await connect(srcDirs, mockLaunch());
    try {
      const body = parseBody(await client.callTool({
        name: 'dispatch',
        arguments: { dir, work_item: WK_ID, slice: SLICE_ID, handoff: 'wiki/handoffs/HO-9999.md' },
      }));
      expect(body.ok).toBe(true);
      const data = body.data as { handoffRelativePath: string };
      expect(data.handoffRelativePath).not.toBe('wiki/handoffs/HO-9999.md');
      expect(existsSync(join(dir, data.handoffRelativePath))).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
