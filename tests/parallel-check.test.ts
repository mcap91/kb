import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { overlaps, parallelCheck, type ParallelCheckFinding } from '../packages/dispatch-core/src/parallel-check.js';
import { createServer, REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';
import { tools as dispatchTools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Fixture plumbing: plain temp dirs for work-item-only checks, git repos for
// branch checks. No read of kb's own wiki.
// ---------------------------------------------------------------------------

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

function initGitRepo(dir: string): void {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
}

async function commitAll(dir: string, message: string): Promise<void> {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function buildWorkItemText(id: string, frontmatterLines: string[], bodyLines: string[] = []): string {
  return [
    '---',
    `id: "${id}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    ...frontmatterLines,
    '---',
    '',
    `# ${id}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Fixture.',
    '',
    ...bodyLines,
  ].join('\n');
}

async function writeWorkItem(dir: string, id: string, frontmatterLines: string[], bodyLines: string[] = []): Promise<void> {
  const target = join(dir, 'wiki', 'issues', `${id}.md`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, buildWorkItemText(id, frontmatterLines, bodyLines), 'utf-8');
}

interface SliceRowSpec {
  id: string;
  writeScope: string[];
  dependsOn?: string[];
  validation?: string;
  status?: string;
}

function sliceTable(rows: SliceRowSpec[]): string[] {
  return [
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    ...rows.map(
      (row) =>
        `| ${row.id} | Fixture row | ${row.writeScope.join(', ')} | ${(row.dependsOn ?? []).join(', ')} | ${row.validation ?? 'npm test'} | ${row.status ?? 'todo'} |`,
    ),
    '',
  ];
}

/** An inline frontmatter list line, e.g. `write_scope: [a.ts, b.ts]`. */
function inlineField(key: string, values: string[]): string {
  return `${key}: [${values.join(', ')}]`;
}

/** A two-space block frontmatter list, e.g. `write_scope:\n  - a.ts`. */
function blockField(key: string, values: string[]): string[] {
  return [`${key}:`, ...values.map((v) => `  - ${v}`)];
}

const ID_A = 'WK-9001';
const ID_B = 'WK-9002';

function findingsFor(checks: ParallelCheckFinding[], check: ParallelCheckFinding['check']): ParallelCheckFinding[] {
  return checks.filter((c) => c.check === check);
}

function failedChecks(checks: ParallelCheckFinding[]): string[] {
  return checks.filter((c) => !c.pass).map((c) => c.check);
}

// ---------------------------------------------------------------------------
// overlaps()
// ---------------------------------------------------------------------------

describe('overlaps', () => {
  it('matches equal paths, a path under a directory entry, and never a shared name prefix', () => {
    expect(overlaps('src/a.ts', 'src/a.ts')).toBe(true);
    expect(overlaps('src/', 'src/x.ts')).toBe(true);
    expect(overlaps('./src/a/', 'src/a/b.ts')).toBe(true);
    expect(overlaps('src/a', 'src/ab')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parallelCheck: per-pair work-item checks
// ---------------------------------------------------------------------------

describe('parallelCheck pair checks', () => {
  it('passes every check for two items with disjoint write scopes and no link', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(true);
    expect(failedChecks(result.data.checks)).toEqual([]);
    expect(result.data.checks).toHaveLength(4);
  });

  it('reports the scoped check, without failing it, when a work item has no write scope', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', [])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(true);
    expect(failedChecks(result.data.checks)).toEqual([]);
    expect(findingsFor(result.data.checks, 'scoped')[0]?.pass).toBe(true);
    expect(findingsFor(result.data.checks, 'scoped')[0]?.detail).toContain(ID_A);
  });

  it('fails the dependency check on a depends_on link in either direction', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts']), inlineField('depends_on', [ID_B])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(failedChecks(result.data.checks)).toEqual(['dependency']);
  });

  it('fails the dependency check on a blocks link named by the other item', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts']), inlineField('blocks', [ID_A])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(failedChecks(result.data.checks)).toEqual(['dependency']);
  });

  it('reports the shared-write check, without failing it, when a path sits under the other item\'s directory entry', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/x.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(true);
    expect(failedChecks(result.data.checks)).toEqual([]);
    expect(findingsFor(result.data.checks, 'shared-write')[0]?.pass).toBe(true);
    expect(findingsFor(result.data.checks, 'shared-write')[0]?.detail).toContain('src/');
  });

  it('passes the shared-write check for a shared name prefix that is not a real overlap', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/ab'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(failedChecks(result.data.checks)).toEqual([]);
  });

  it('reports the stale-plan check, without failing it, when one item writes a path the other\'s repo_paths reads', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/x.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['docs/note.md']), inlineField('repo_paths', ['src'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(true);
    expect(failedChecks(result.data.checks)).toEqual([]);
    expect(findingsFor(result.data.checks, 'stale-plan')[0]?.pass).toBe(true);
    const detail = findingsFor(result.data.checks, 'stale-plan')[0]?.detail ?? '';
    expect(detail).toContain(ID_A);
    expect(detail).toContain(ID_B);
  });
});

// ---------------------------------------------------------------------------
// parallelCheck: frontmatter list forms (inline, two-space block, empty)
// ---------------------------------------------------------------------------

describe('parallelCheck reads every list field form the same way', () => {
  it('an inline write_scope and a two-space block write_scope name the same overlap', async () => {
    const inlineDir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(inlineDir, ID_A, [inlineField('write_scope', ['src/shared.ts'])]);
    await writeWorkItem(inlineDir, ID_B, [inlineField('write_scope', ['src/shared.ts'])]);
    const inlineResult = await parallelCheck({ dir: inlineDir, workItems: [ID_A, ID_B] });
    expect(inlineResult.ok).toBe(true);
    if (!inlineResult.ok) return;
    expect(failedChecks(inlineResult.data.checks)).toEqual([]);
    expect(findingsFor(inlineResult.data.checks, 'shared-write')[0]?.detail).toContain('src/shared.ts');

    const blockDir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(blockDir, ID_A, blockField('write_scope', ['src/shared.ts']));
    await writeWorkItem(blockDir, ID_B, blockField('write_scope', ['src/shared.ts']));
    const blockResult = await parallelCheck({ dir: blockDir, workItems: [ID_A, ID_B] });
    expect(blockResult.ok).toBe(true);
    if (!blockResult.ok) return;
    expect(failedChecks(blockResult.data.checks)).toEqual([]);
    expect(findingsFor(blockResult.data.checks, 'shared-write')[0]?.detail).toContain('src/shared.ts');
  });

  it('an empty inline list ([]) reads as no entries, not a parse failure', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts']), inlineField('depends_on', [])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts']), inlineField('blocks', [])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(failedChecks(result.data.checks)).toEqual([]);
  });

  it('a slice row\'s write_scope joins the frontmatter write_scope, deduplicated', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(
      dir,
      ID_A,
      [inlineField('write_scope', ['src/a.ts'])],
      sliceTable([{ id: 's1', writeScope: ['src/a.ts', 'src/extra.ts'] }]),
    );
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const itemA = result.data.items.find((i) => i.id === ID_A);
    expect(itemA?.writes.sort()).toEqual(['src/a.ts', 'src/extra.ts']);
  });

  it('a slice row\'s write_scope is skipped when its status is terminal, and counted otherwise', async () => {
    const sharedPath = 'src/shared.ts';

    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(
      dir,
      ID_A,
      [inlineField('write_scope', ['src/a.ts'])],
      sliceTable([
        { id: 's1', writeScope: [sharedPath], status: 'superseded' },
        { id: 's2', writeScope: ['src/extra.ts'], status: 'done' },
      ]),
    );
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', [sharedPath])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(failedChecks(result.data.checks)).toEqual([]);
    const itemA = result.data.items.find((i) => i.id === ID_A);
    expect(itemA?.writes).not.toContain(sharedPath);

    const todoDir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(
      todoDir,
      ID_A,
      [inlineField('write_scope', ['src/a.ts'])],
      sliceTable([
        { id: 's1', writeScope: [sharedPath], status: 'todo' },
        { id: 's2', writeScope: ['src/extra.ts'], status: 'done' },
      ]),
    );
    await writeWorkItem(todoDir, ID_B, [inlineField('write_scope', [sharedPath])]);

    const todoResult = await parallelCheck({ dir: todoDir, workItems: [ID_A, ID_B] });
    expect(todoResult.ok).toBe(true);
    if (!todoResult.ok) return;
    expect(failedChecks(todoResult.data.checks)).toEqual([]);
    expect(findingsFor(todoResult.data.checks, 'shared-write')[0]?.pass).toBe(true);
    expect(findingsFor(todoResult.data.checks, 'shared-write')[0]?.detail).toContain(sharedPath);
  });
});

// ---------------------------------------------------------------------------
// parallelCheck: refusals
// ---------------------------------------------------------------------------

describe('parallelCheck refusals', () => {
  it('refuses MISSING_FIELD with fewer than two subjects in all', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
  });

  it('refuses MISSING_FIELD naming a work item id not shaped WK-####', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    const badId = 'WK-1';
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [badId, ID_B] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain(badId);
  });

  it('refuses FILE_NOT_FOUND naming a missing work-item record', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);
    const missingId = 'WK-9099';

    const result = await parallelCheck({ dir, workItems: [ID_A, missingId] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('FILE_NOT_FOUND');
    expect(result.message).toContain(`wiki/issues/${missingId}.md`);
  });

  it('refuses PARSE_ERROR naming the record when its Slices table does not parse', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    await writeWorkItem(
      dir,
      ID_A,
      [inlineField('write_scope', ['src/a.ts'])],
      [
        '## Slices',
        '',
        '| id | title | write_scope | depends_on | validation | status |',
        '|----|-------|-------------|------------|------------|--------|',
        '| s1 | Fixture row | src/a.ts | todo |',
        '',
      ],
    );
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const result = await parallelCheck({ dir, workItems: [ID_A, ID_B] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('PARSE_ERROR');
    expect(result.message).toContain(`wiki/issues/${ID_A}.md`);
  });

  it('refuses LOOKUP_FAILED naming an unknown branch ref', async () => {
    const dir = await makeTempDir('kb-parallel-check-');
    initGitRepo(dir);
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);
    await commitAll(dir, 'init');

    const result = await parallelCheck({ dir, workItems: [ID_A], branches: ['no-such-branch'] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('LOOKUP_FAILED');
    expect(result.message).toContain('no-such-branch');
  });
});

// ---------------------------------------------------------------------------
// parallelCheck: branch trial merges
// ---------------------------------------------------------------------------

describe('parallelCheck branch trial merges', () => {
  async function writeFixtureFile(dir: string, rel: string, content: string): Promise<void> {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content, 'utf-8');
  }

  it('passes a branch that merges clean with HEAD, and a pair of branches that merge clean with each other', async () => {
    const dir = await makeTempDir('kb-parallel-check-branches-');
    initGitRepo(dir);
    await writeFixtureFile(dir, 'base.txt', 'base\n');
    await commitAll(dir, 'init');

    git(dir, 'checkout', '-q', '-b', 'feature-a');
    await writeFixtureFile(dir, 'a.txt', 'a\n');
    await commitAll(dir, 'feature a');
    git(dir, 'checkout', '-q', '-');

    git(dir, 'checkout', '-q', '-b', 'feature-b');
    await writeFixtureFile(dir, 'b.txt', 'b\n');
    await commitAll(dir, 'feature b');
    git(dir, 'checkout', '-q', '-');

    const beforeRefs = git(dir, 'for-each-ref');
    const beforeHead = git(dir, 'rev-parse', 'HEAD');
    const beforeStatus = git(dir, 'status', '--porcelain');

    const result = await parallelCheck({ dir, workItems: [], branches: ['feature-a', 'feature-b'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(true);
    expect(result.data.checks).toHaveLength(3);

    expect(git(dir, 'for-each-ref')).toBe(beforeRefs);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(git(dir, 'status', '--porcelain')).toBe(beforeStatus);
  });

  it('fails a branch that conflicts with HEAD, naming the conflicted path, and leaves refs and the working tree unchanged', async () => {
    const dir = await makeTempDir('kb-parallel-check-branches-');
    initGitRepo(dir);
    await writeFixtureFile(dir, 'conflict.txt', 'base\n');
    await commitAll(dir, 'init');

    git(dir, 'checkout', '-q', '-b', 'feature');
    await writeFixtureFile(dir, 'conflict.txt', 'feature change\n');
    await commitAll(dir, 'feature edits conflict.txt');
    git(dir, 'checkout', '-q', '-');
    await writeFixtureFile(dir, 'conflict.txt', 'main change\n');
    await commitAll(dir, 'main edits conflict.txt');

    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);

    const beforeRefs = git(dir, 'for-each-ref');
    const beforeHead = git(dir, 'rev-parse', 'HEAD');
    const beforeStatus = git(dir, 'status', '--porcelain');

    const result = await parallelCheck({ dir, workItems: [ID_A], branches: ['feature'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(false);
    const finding = findingsFor(result.data.checks, 'merge-head')[0];
    expect(finding?.pass).toBe(false);
    expect(finding?.detail).toContain('conflict.txt');

    expect(git(dir, 'for-each-ref')).toBe(beforeRefs);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(git(dir, 'status', '--porcelain')).toBe(beforeStatus);
  });

  it('fails a pair of branches that conflict with each other, naming the conflicted path', async () => {
    const dir = await makeTempDir('kb-parallel-check-branches-');
    initGitRepo(dir);
    await writeFixtureFile(dir, 'conflict.txt', 'base\n');
    await commitAll(dir, 'init');
    const baseBranch = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');

    git(dir, 'checkout', '-q', '-b', 'feature-a');
    await writeFixtureFile(dir, 'conflict.txt', 'a change\n');
    await commitAll(dir, 'a edits conflict.txt');
    git(dir, 'checkout', '-q', baseBranch);

    git(dir, 'checkout', '-q', '-b', 'feature-b');
    await writeFixtureFile(dir, 'conflict.txt', 'b change\n');
    await commitAll(dir, 'b edits conflict.txt');
    git(dir, 'checkout', '-q', baseBranch);

    const beforeRefs = git(dir, 'for-each-ref');
    const beforeHead = git(dir, 'rev-parse', 'HEAD');
    const beforeStatus = git(dir, 'status', '--porcelain');

    const result = await parallelCheck({ dir, workItems: [], branches: ['feature-a', 'feature-b'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.passed).toBe(false);
    const branchesFinding = findingsFor(result.data.checks, 'merge-branches')[0];
    expect(branchesFinding?.pass).toBe(false);
    expect(branchesFinding?.detail).toContain('conflict.txt');

    expect(git(dir, 'for-each-ref')).toBe(beforeRefs);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(git(dir, 'status', '--porcelain')).toBe(beforeStatus);
  });
});

// ---------------------------------------------------------------------------
// The MCP tool, through createServer
// ---------------------------------------------------------------------------

async function connectServer(srcDirs: string[]): Promise<{ server: ReturnType<typeof createServer>; client: Client }> {
  const server = createServer({ srcDirs });
  const client = new Client({ name: 'kb-parallel-check-test', version: '0.0.1' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

function parseBody(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

/** The three source dirs a kb-dispatch server fingerprints, each holding one file, rooted under `root`. */
async function makeServerSrcDirs(root: string): Promise<string[]> {
  const dirs = [
    join(root, 'packages', 'dispatch-mcp', 'src'),
    join(root, 'packages', 'dispatch-core', 'src'),
    join(root, 'packages', 'wiki-core', 'src'),
  ];
  for (const srcDir of dirs) await mkdir(srcDir, { recursive: true });
  await writeFile(join(dirs[0]!, 'one.ts'), 'export const one = 1;\n', 'utf8');
  await writeFile(join(dirs[1]!, 'two.ts'), 'export const two = 2;\n', 'utf8');
  await writeFile(join(dirs[2]!, 'three.ts'), 'export const three = 3;\n', 'utf8');
  return dirs;
}

describe('the parallel-check MCP tool', () => {
  it('is registered read-only, with dir/work_items/branches and no wk', async () => {
    const dir = await makeTempDir('kb-parallel-check-mcp-');
    const srcDirs = await makeServerSrcDirs(dir);
    const { server, client } = await connectServer(srcDirs);
    try {
      const listed = await client.listTools();
      const tool = listed.tools.find((t) => t.name === 'parallel-check');
      expect(tool).toBeTruthy();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      const schema = tool?.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['branches', 'dir', 'work_items'].sort());
      expect(schema.required).toContain('dir');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('warns, naming the overlapping item, when a work item writes under a srcDirs tree inside the repo', async () => {
    const dir = await makeTempDir('kb-parallel-check-mcp-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['packages/dispatch-core/src/feature.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['docs/note.md'])]);
    const srcDirs = await makeServerSrcDirs(dir);
    const { server, client } = await connectServer(srcDirs);
    try {
      const body = parseBody(
        await client.callTool({ name: 'parallel-check', arguments: { dir, work_items: [ID_A, ID_B] } }),
      );
      expect(body.ok).toBe(true);
      const warnings = body.warnings as string[];
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(ID_A);
      expect(warnings[0]).not.toContain(ID_B);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('carries no warnings key when the server\'s srcDirs sit outside the repo', async () => {
    const dir = await makeTempDir('kb-parallel-check-mcp-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['packages/dispatch-core/src/feature.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['docs/note.md'])]);
    const outsideRoot = await makeTempDir('kb-parallel-check-outside-');
    const srcDirs = await makeServerSrcDirs(outsideRoot);
    const { server, client } = await connectServer(srcDirs);
    try {
      const body = parseBody(
        await client.callTool({ name: 'parallel-check', arguments: { dir, work_items: [ID_A, ID_B] } }),
      );
      expect(body.ok).toBe(true);
      expect(body.warnings).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('carries no warnings key on a refused call', async () => {
    const dir = await makeTempDir('kb-parallel-check-mcp-');
    const srcDirs = await makeServerSrcDirs(dir);
    const { server, client } = await connectServer(srcDirs);
    try {
      const body = parseBody(await client.callTool({ name: 'parallel-check', arguments: { dir } }));
      expect(body.ok).toBe(false);
      expect(body.warnings).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

// ---------------------------------------------------------------------------
// The CLI command, through run()
// ---------------------------------------------------------------------------

async function loadDispatchCliRun(): Promise<(args: string[]) => Promise<number>> {
  const modulePath = resolve(process.cwd(), 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  return mod.run;
}

describe('the parallel-check CLI command', () => {
  it('prints one PASS or FAIL line per check and exits 0 when every check passes', async () => {
    const dir = await makeTempDir('kb-parallel-check-cli-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/b.ts'])]);

    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (msg?: unknown) => {
      logs.push(String(msg));
    };
    console.error = (msg?: unknown) => {
      errors.push(String(msg));
    };
    try {
      const run = await loadDispatchCliRun();
      const exitCode = await run(['parallel-check', '--dir', dir, '--work-items', `${ID_A},${ID_B}`]);
      expect(exitCode).toBe(0);
      expect(logs.some((line) => line.startsWith('PASS scoped'))).toBe(true);
      expect(logs.some((line) => line.startsWith('PASS dependency'))).toBe(true);
      expect(logs.some((line) => line.startsWith('PASS shared-write'))).toBe(true);
      expect(logs.some((line) => line.startsWith('PASS stale-plan'))).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it('prints no FAIL line and exits 0 for a shared path alone', async () => {
    const dir = await makeTempDir('kb-parallel-check-cli-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/shared.ts'])]);
    await writeWorkItem(dir, ID_B, [inlineField('write_scope', ['src/shared.ts'])]);

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg));
    };
    try {
      const run = await loadDispatchCliRun();
      const exitCode = await run(['parallel-check', '--dir', dir, '--work-items', `${ID_A},${ID_B}`]);
      expect(exitCode).toBe(0);
      expect(logs.some((line) => line.startsWith('PASS shared-write'))).toBe(true);
      expect(logs.some((line) => line.startsWith('FAIL'))).toBe(false);
    } finally {
      console.log = originalLog;
    }
  });

  it('exits 1 for a conflicting trial merge', async () => {
    const dir = await makeTempDir('kb-parallel-check-cli-');
    initGitRepo(dir);
    fs.writeFileSync(join(dir, 'conflict.txt'), 'base\n', 'utf-8');
    await commitAll(dir, 'init');

    git(dir, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(join(dir, 'conflict.txt'), 'feature change\n', 'utf-8');
    await commitAll(dir, 'feature edits conflict.txt');
    git(dir, 'checkout', '-q', '-');
    fs.writeFileSync(join(dir, 'conflict.txt'), 'main change\n', 'utf-8');
    await commitAll(dir, 'main edits conflict.txt');

    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg));
    };
    try {
      const run = await loadDispatchCliRun();
      const exitCode = await run([
        'parallel-check',
        '--dir',
        dir,
        '--work-items',
        ID_A,
        '--branches',
        'feature',
      ]);
      expect(exitCode).toBe(1);
      expect(logs.some((line) => line.startsWith('FAIL merge-head'))).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });

  it('prints [<code>] <message> and exits non-zero on a refusal', async () => {
    const dir = await makeTempDir('kb-parallel-check-cli-');
    await writeWorkItem(dir, ID_A, [inlineField('write_scope', ['src/a.ts'])]);

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (msg?: unknown) => {
      errors.push(String(msg));
    };
    try {
      const run = await loadDispatchCliRun();
      const exitCode = await run(['parallel-check', '--dir', dir, '--work-items', ID_A]);
      expect(exitCode).not.toBe(0);
      expect(errors.some((line) => line.startsWith('[MISSING_FIELD]'))).toBe(true);
    } finally {
      console.error = originalError;
    }
  });

  it('lists parallel-check in --help', async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg));
    };
    try {
      const run = await loadDispatchCliRun();
      await run(['--help']);
      expect(logs.join('\n')).toContain('parallel-check');
    } finally {
      console.log = originalLog;
    }
  });
});

// ---------------------------------------------------------------------------
// Docs and REFERENCE mentions
// ---------------------------------------------------------------------------

describe('docs and REFERENCE name parallel-check', () => {
  it('docs/mcp-tools.md names it and its heading count equals the registered tool count', () => {
    const text = fs.readFileSync(join(repoRoot, 'docs/mcp-tools.md'), 'utf-8');
    expect(text).toContain('`parallel-check`');
    const match = text.match(/## kb-dispatch \((\d+) tools\)/);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(dispatchTools.length);
  });

  it('docs/install-dispatch.md names it', () => {
    const text = fs.readFileSync(join(repoRoot, 'docs/install-dispatch.md'), 'utf-8');
    expect(text).toContain('`parallel-check`');
  });

  it('README.md names it in both of its dispatch-operation lists', () => {
    const text = fs.readFileSync(join(repoRoot, 'README.md'), 'utf-8');
    expect(text.match(/`parallel-check`/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('the server REFERENCE names it, and no longer gates building at once on it passing', () => {
    expect(REFERENCE).toContain('parallel-check');
    expect(REFERENCE).not.toContain('Before two work items build at once, call `parallel-check`');
  });

  it('docs/dispatch-protocol.md states the CLI carries no server-stale note, and names the MCP tool and the hand check', () => {
    const text = fs.readFileSync(join(repoRoot, 'docs/dispatch-protocol.md'), 'utf-8');
    expect(text).toContain('The CLI carries no server-stale note');
    expect(text).toContain("`parallel-check`'s CLI command is the same");
    expect(text).toContain("checks the work items' write scopes by hand");
  });
});

// ---------------------------------------------------------------------------
// The removed script and npm alias leave no trace
// ---------------------------------------------------------------------------

describe('the removed script and its npm alias are gone', () => {
  const removedScriptPath = join(repoRoot, 'scripts', 'parallel-check.ts');

  it('the removed script file does not exist', () => {
    expect(fs.existsSync(removedScriptPath)).toBe(false);
  });

  it('package.json has no parallel-check script', () => {
    const pkg = JSON.parse(fs.readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['parallel-check']).toBeUndefined();
  });

  // The two banned substrings are built here by concatenation so this file's own text
  // never contains either one literally, and so the check below can be shown to fail.
  const SCRIPT_PATH_BANNED = 'scripts' + '/parallel-check';
  const NPM_RUN_BANNED = 'npm run ' + 'parallel-check';

  function listScannedFiles(): string[] {
    const out = execFileSync(
      'git',
      ['ls-files', '--', 'packages', 'tests', 'scripts', 'docs', 'agents', 'install', 'contract', 'README.md', 'package.json'],
      { cwd: repoRoot, encoding: 'utf-8' },
    );
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((relPath) => fs.existsSync(join(repoRoot, relPath)));
  }

  const scanned = listScannedFiles();

  for (const relPath of scanned) {
    it(`${relPath} names neither the removed script path nor its npm alias`, () => {
      const content = fs.readFileSync(join(repoRoot, relPath), 'utf-8');
      expect(content.includes(SCRIPT_PATH_BANNED), relPath).toBe(false);
      expect(content.includes(NPM_RUN_BANNED), relPath).toBe(false);
    });
  }

  it('the check fails on a planted line carrying either banned string', () => {
    const planted = `See ${SCRIPT_PATH_BANNED}.ts, or run ${NPM_RUN_BANNED} directly.\n`;
    expect(planted.includes(SCRIPT_PATH_BANNED)).toBe(true);
    expect(planted.includes(NPM_RUN_BANNED)).toBe(true);
  });

});
