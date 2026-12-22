/**
 * `buildReadingList` (packages/dispatch-core/src/reading-list.ts) -- kb's default
 * standing doc, the repository's standing docs for a kind (wiki/.dispatch/reading.json), and a
 * work item's `docs` frontmatter entries, minus `already`, each path once at its first place.
 * `base_ref: null` resolves every entry against the working tree (no git repo needed here; the
 * chained-base_ref case is covered by tests/create-handoff-slice.test.ts and
 * tests/derive-review.test.ts, which exercise `buildReadingList` through `createHandoff` and
 * `deriveReview` against a real `dispatch/<id>` branch).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootstrap } from '@kb/wiki-core';

import { buildReadingList, readingList } from '../packages/dispatch-core/src/reading-list.js';
import { loadReadingConfig } from '../packages/dispatch-core/src/repo-config.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = path.resolve(__dirname, '..');

// dispatch-cli isn't a tsconfig.tests.json project reference (only test-file
// subjects are) -- loaded by file-URL dynamic import, same as dispatch-surface.test.ts.
async function loadDispatchCliRun(): Promise<(args: string[]) => Promise<number>> {
  const modulePath = resolve(process.cwd(), 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  return mod.run;
}

describe('buildReadingList', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-reading-list-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeRepoFile(rel: string, content = 'x\n'): Promise<void> {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf-8');
  }

  async function writeReadingJson(content: unknown): Promise<void> {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(dir, 'wiki', '.dispatch', 'reading.json'), JSON.stringify(content), 'utf-8');
  }

  async function writeWorkItem(id: string, frontmatterExtra: string): Promise<void> {
    await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(dir, 'wiki', 'issues', `${id}.md`),
      ['---', `id: "${id}"`, 'title: "Fixture"', 'type: feature', 'status: todo', frontmatterExtra, '---', '', `# ${id}`, ''].join('\n'),
      'utf-8',
    );
  }

  it('returns kb\'s default, the repository\'s standing docs for the kind, then the work item\'s docs, in order, each once', async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    await writeRepoFile('docs/standing.md');
    await writeRepoFile('docs/picked.md');
    await writeReadingJson({ schema_version: 1, standing: { implement: ['docs/standing.md'] } });
    await writeWorkItem('WK-0001', 'docs: [docs/picked.md]');

    const result = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual(['docs/engineering_guidelines.md', 'docs/standing.md', 'docs/picked.md']);
    expect(result.data.dropped).toEqual([]);
  });

  it('leaves kb\'s default out, with no refusal, when it does not exist at the base', async () => {
    const result = await buildReadingList({ dir, kind: 'implement', base_ref: null, already: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual([]);
    expect(result.data.dropped).toEqual([]);
  });

  it('no docs field, docs: [], no reading.json, and an empty standing/menu table each add nothing and refuse nothing', async () => {
    await writeWorkItem('WK-0001', '');
    const noDocsField = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    expect(noDocsField.ok).toBe(true);
    if (noDocsField.ok) expect(noDocsField.data.entries).toEqual([]);

    await writeWorkItem('WK-0002', 'docs: []');
    const emptyDocsField = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0002', base_ref: null, already: [] });
    expect(emptyDocsField.ok).toBe(true);
    if (emptyDocsField.ok) expect(emptyDocsField.data.entries).toEqual([]);

    await writeReadingJson({ schema_version: 1, standing: {}, menu: [] });
    const emptyTables = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    expect(emptyTables.ok).toBe(true);
    if (emptyTables.ok) expect(emptyTables.data.entries).toEqual([]);
  });

  it('a docs value that is not a list reads as absent', async () => {
    await writeWorkItem('WK-0001', 'docs: not-a-list.md');
    const result = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual([]);
  });

  it('the inline and the block form of docs give the same list', async () => {
    await writeRepoFile('docs/a.md');
    await writeRepoFile('docs/b.md');
    await writeWorkItem('WK-0001', 'docs: [docs/a.md, docs/b.md]');
    await writeWorkItem('WK-0002', 'docs:\n  - docs/a.md\n  - docs/b.md');

    const inline = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    const block = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0002', base_ref: null, already: [] });
    expect(inline.ok).toBe(true);
    expect(block.ok).toBe(true);
    if (!inline.ok || !block.ok) return;
    expect(inline.data.entries).toEqual(['docs/a.md', 'docs/b.md']);
    expect(block.data.entries).toEqual(['docs/a.md', 'docs/b.md']);
  });

  it('already and the result compare after removing a leading "./" and a trailing "/" on both sides', async () => {
    await writeRepoFile('docs/a.md');
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeReadingJson({ schema_version: 1, standing: { implement: ['docs/a.md', 'src/'] } });

    const result = await buildReadingList({
      dir,
      kind: 'implement',
      base_ref: null,
      already: ['./docs/a.md', 'src'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual([]);
  });

  it('an entry already in `already` is not checked again and never duplicated, even when also listed as a docs entry', async () => {
    await writeRepoFile('src/existing.ts');
    await writeWorkItem('WK-0001', 'docs: [src/existing.ts]');
    const result = await buildReadingList({
      dir,
      kind: 'implement',
      work_item: 'WK-0001',
      base_ref: null,
      already: ['src/existing.ts', 'wiki/issues/WK-0001.md'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual([]);
  });

  it('refuses MISSING_READ_FIRST on a missing standing entry, naming the entry, the source, and the base (default mode)', async () => {
    await writeReadingJson({ schema_version: 1, standing: { implement: ['docs/missing.md'] } });
    const result = await buildReadingList({ dir, kind: 'implement', base_ref: null, already: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_READ_FIRST');
    expect(result.message).toContain('docs/missing.md');
    expect(result.message).toContain('wiki/.dispatch/reading.json standing.implement');
    expect(result.message).toContain('HEAD');
  });

  it('refuses MISSING_READ_FIRST on a missing docs entry, naming the entry, the work item, and the base', async () => {
    await writeWorkItem('WK-0001', 'docs: [docs/missing.md]');
    const result = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_READ_FIRST');
    expect(result.message).toContain('docs/missing.md');
    expect(result.message).toContain("WK-0001's docs");
    expect(result.message).toContain('HEAD');
  });

  it('report mode leaves a missing standing/docs entry out and reports it in dropped, without refusing; kb\'s default missing is left out and never reported', async () => {
    await writeReadingJson({ schema_version: 1, standing: { implement: ['docs/missing-standing.md'] } });
    await writeWorkItem('WK-0001', 'docs: [docs/missing-docs.md]');
    const result = await buildReadingList({
      dir,
      kind: 'implement',
      work_item: 'WK-0001',
      base_ref: null,
      already: [],
      onMissing: 'report',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual([]);
    expect(result.data.dropped).toEqual(['docs/missing-standing.md', 'docs/missing-docs.md']);
  });
});

describe('loadReadingConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-reading-config-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeReadingJsonRaw(text: string): Promise<void> {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(dir, 'wiki', '.dispatch', 'reading.json'), text, 'utf-8');
  }

  it('an absent file is valid-empty', async () => {
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ standing: {}, menu: [] });
  });

  it('refuses BAD_RECORD on malformed JSON, naming the file', async () => {
    await writeReadingJsonRaw('{not json');
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('reading.json');
  });

  it('refuses BAD_RECORD on an unknown top-level key', async () => {
    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, bogus: true }));
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('reading.json');
  });

  it('refuses BAD_RECORD on an unknown standing kind', async () => {
    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, standing: { bogus_kind: ['docs/a.md'] } }));
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });

  it('refuses BAD_RECORD on a menu entry missing "use_when" or "path"', async () => {
    const missingUseWhen = await (async () => {
      await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, menu: [{ path: 'docs/a.md' }] }));
      return loadReadingConfig(dir);
    })();
    expect(missingUseWhen.ok).toBe(false);
    if (!missingUseWhen.ok) expect(missingUseWhen.error).toBe('BAD_RECORD');

    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, menu: [{ use_when: 'when needed' }] }));
    const missingPath = await loadReadingConfig(dir);
    expect(missingPath.ok).toBe(false);
    if (!missingPath.ok) expect(missingPath.error).toBe('BAD_RECORD');
  });

  it('refuses BAD_RECORD on a host path in standing or in a menu path', async () => {
    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, standing: { implement: ['/etc/passwd'] } }));
    const inStanding = await loadReadingConfig(dir);
    expect(inStanding.ok).toBe(false);
    if (!inStanding.ok) expect(inStanding.error).toBe('BAD_RECORD');

    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, menu: [{ path: '/etc/passwd', use_when: 'never' }] }));
    const inMenu = await loadReadingConfig(dir);
    expect(inMenu.ok).toBe(false);
    if (!inMenu.ok) expect(inMenu.error).toBe('BAD_RECORD');
  });

  it('refuses BAD_RECORD on a ".." path segment (both "/" and "\\\\") in standing and in a menu path; "a..b" does not refuse', async () => {
    for (const bad of ['a/../b', 'a\\..\\b']) {
      await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, standing: { implement: [bad] } }));
      const inStanding = await loadReadingConfig(dir);
      expect(inStanding.ok).toBe(false);
      if (!inStanding.ok) expect(inStanding.error).toBe('BAD_RECORD');

      await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, menu: [{ path: bad, use_when: 'sometimes' }] }));
      const inMenu = await loadReadingConfig(dir);
      expect(inMenu.ok).toBe(false);
      if (!inMenu.ok) expect(inMenu.error).toBe('BAD_RECORD');
    }

    await writeReadingJsonRaw(JSON.stringify({ schema_version: 1, standing: { implement: ['a..b'] } }));
    const notDotDot = await loadReadingConfig(dir);
    expect(notDotDot.ok).toBe(true);
  });

  it('does not scan "use_when" text for ".." or a host path', async () => {
    await writeReadingJsonRaw(
      JSON.stringify({
        schema_version: 1,
        menu: [{ path: 'docs/a.md', use_when: 'when editing a/../b or /etc/passwd-looking prose' }],
      }),
    );
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.menu).toEqual([{ path: 'docs/a.md', use_when: 'when editing a/../b or /etc/passwd-looking prose' }]);
  });

  it('loads a valid standing table and menu', async () => {
    await writeReadingJsonRaw(
      JSON.stringify({
        schema_version: 1,
        standing: { implement: ['docs/a.md'], code_review: ['docs/b.md'] },
        menu: [{ path: 'docs/c.md', use_when: 'when touching c' }],
      }),
    );
    const result = await loadReadingConfig(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.standing).toEqual({ implement: ['docs/a.md'], code_review: ['docs/b.md'] });
    expect(result.data.menu).toEqual([{ path: 'docs/c.md', use_when: 'when touching c' }]);
  });
});

describe('readingList (the read-only, seat-facing call)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-seat-reading-list-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeRepoFile(rel: string, content = 'x\n'): Promise<void> {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf-8');
  }

  async function writeReadingJson(content: unknown): Promise<void> {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(dir, 'wiki', '.dispatch', 'reading.json'), JSON.stringify(content), 'utf-8');
  }

  async function writeWorkItem(id: string, frontmatterExtra: string): Promise<void> {
    await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(dir, 'wiki', 'issues', `${id}.md`),
      ['---', `id: "${id}"`, 'title: "Fixture"', 'type: feature', 'status: todo', frontmatterExtra, '---', '', `# ${id}`, ''].join('\n'),
      'utf-8',
    );
  }

  it("equals buildReadingList's result for the same kind and work item with already: [], and returns the menu as written", async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    await writeRepoFile('docs/standing.md');
    await writeRepoFile('docs/picked.md');
    await writeReadingJson({
      schema_version: 1,
      standing: { implement: ['docs/standing.md'] },
      menu: [{ path: 'docs/picked.md', use_when: 'when touching the picked thing' }],
    });
    await writeWorkItem('WK-0001', 'docs: [docs/picked.md]');

    const built = await buildReadingList({ dir, kind: 'implement', work_item: 'WK-0001', base_ref: null, already: [] });
    const seat = await readingList({ dir, kind: 'implement', work_item: 'WK-0001' });
    expect(built.ok).toBe(true);
    expect(seat.ok).toBe(true);
    if (!built.ok || !seat.ok) return;
    expect(seat.data.entries).toEqual(built.data.entries);
    expect(seat.data.dropped).toEqual(built.data.dropped);
    expect(seat.data.menu).toEqual([{ path: 'docs/picked.md', use_when: 'when touching the picked thing' }]);
  });

  it('with no work_item given, equals buildReadingList with no work_item', async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    const built = await buildReadingList({ dir, kind: 'overseer', base_ref: null, already: [] });
    const seat = await readingList({ dir, kind: 'overseer' });
    expect(built.ok).toBe(true);
    expect(seat.ok).toBe(true);
    if (!built.ok || !seat.ok) return;
    expect(seat.data.entries).toEqual(built.data.entries);
    expect(seat.data.menu).toEqual([]);
  });

  it("with no reading.json, returns kb's default (when present) and an empty menu, with no refusal", async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    const result = await readingList({ dir, kind: 'planner' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.entries).toEqual(['docs/engineering_guidelines.md']);
    expect(result.data.dropped).toEqual([]);
    expect(result.data.menu).toEqual([]);
  });

  it('refuses MISSING_READ_FIRST naming a missing standing entry, the same as a slice, a fix-up or a job', async () => {
    await writeReadingJson({ schema_version: 1, standing: { orchestrator: ['docs/missing.md'] } });
    const result = await readingList({ dir, kind: 'orchestrator' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_READ_FIRST');
    expect(result.message).toContain('docs/missing.md');
  });

  it('refuses BAD_RECORD on a malformed reading.json', async () => {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(join(dir, 'wiki', '.dispatch', 'reading.json'), '{not json', 'utf-8');
    const result = await readingList({ dir, kind: 'implement' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });

  it("a written slice handoff's read_first equals its row files and work item, followed by the call's list minus those entries", async () => {
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);

    const WK_ID = 'WK-9301';
    await writeReadingJson({
      schema_version: 1,
      standing: { implement: ['docs/standing.md'] },
    });
    await writeRepoFile('docs/standing.md');
    await writeRepoFile('docs/picked.md');
    await writeRepoFile('src/existing.ts', 'export {};\n');
    await writeWorkItem(WK_ID, 'docs: [docs/picked.md]');
    await writeFile(
      join(dir, 'wiki', 'issues', `${WK_ID}.md`),
      [
        '---',
        `id: "${WK_ID}"`,
        'title: "Fixture"',
        'type: feature',
        'status: todo',
        'docs: [docs/picked.md]',
        '---',
        '',
        `# ${WK_ID}`,
        '',
        '## Objective',
        '',
        'Build the thing.',
        '',
        '## Acceptance criteria',
        '',
        '- [ ] The thing is built',
        '',
        '## Notes',
        '',
        '## Slices',
        '',
        '| id | title | write_scope | depends_on | validation | status |',
        '|----|-------|-------------|------------|------------|--------|',
        '| s1 | First slice | src/existing.ts | | npm test | todo |',
        '',
        '### Slice s1',
        '',
        'Build the S1 part.',
        '',
        '#### Acceptance',
        '',
        '- [ ] S1 is built',
        '',
      ].join('\n'),
      'utf-8',
    );

    for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
      execFileSync('git', args, { cwd: dir });
    }

    const created = await createHandoff({ dir, work_item: WK_ID, slice: 's1' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parsed = await parseHandoff(created.data.handoffPath);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const seat = await readingList({ dir, kind: 'implement', work_item: WK_ID });
    expect(seat.ok).toBe(true);
    if (!seat.ok) return;

    const rowFilesAndWorkItem = ['src/existing.ts', `wiki/issues/${WK_ID}.md`];
    const expectedReadFirst = [...rowFilesAndWorkItem, ...seat.data.entries.filter((entry) => !rowFilesAndWorkItem.includes(entry))];
    expect(parsed.data.read_first).toEqual(expectedReadFirst);
  });
});

describe('the reading-list MCP tool and CLI command', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-reading-list-surface-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeRepoFile(rel: string, content = 'x\n'): Promise<void> {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf-8');
  }

  it('is registered as "reading-list" with dir, kind and an optional work_item', () => {
    const tool = tools.find((t) => t.name === 'reading-list');
    expect(tool).toBeTruthy();
    const shape = (tool!.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect(Object.keys(shape).sort()).toEqual(['dir', 'kind', 'work_item'].sort());
  });

  it("the MCP tool's handler returns the same result as the direct call", async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    const tool = tools.find((t) => t.name === 'reading-list')!;
    const viaTool = await tool.handler({ dir, kind: 'implement' });
    const direct = await readingList({ dir, kind: 'implement' });
    expect(viaTool).toEqual(direct);
  });

  it('the CLI command prints the same list for the same input', async () => {
    await writeRepoFile('docs/engineering_guidelines.md');
    await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(dir, 'wiki', '.dispatch', 'reading.json'),
      JSON.stringify({ schema_version: 1, menu: [{ path: 'docs/a.md', use_when: 'sometimes' }] }),
      'utf-8',
    );

    const direct = await readingList({ dir, kind: 'implement' });
    expect(direct.ok).toBe(true);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      const exitCode = await runDispatchCli(['reading-list', '--dir', dir, '--kind', 'implement']);
      expect(exitCode).toBe(0);
      const printed = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
      expect(printed).toEqual(direct.ok ? direct.data : undefined);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('the CLI command refuses an unknown --kind with a non-zero exit, no run started', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const runDispatchCli = await loadDispatchCliRun();
      const exitCode = await runDispatchCli(['reading-list', '--dir', dir, '--kind', 'bogus']);
      expect(exitCode).not.toBe(0);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe('the role texts name the reading-list call and the menu', () => {
  const plannerText = fs.readFileSync(path.join(repoRoot, 'contract/roles/planner.md'), 'utf-8');
  const orchestratorText = fs.readFileSync(path.join(repoRoot, 'contract/roles/orchestrator.md'), 'utf-8');
  const overseerText = fs.readFileSync(path.join(repoRoot, 'contract/roles/overseer.md'), 'utf-8');

  it('the orchestrator and overseer texts name the call and their own kind', () => {
    expect(orchestratorText).toContain('reading-list');
    expect(orchestratorText).toContain('kind `orchestrator`');
    expect(overseerText).toContain('reading-list');
    expect(overseerText).toContain('kind `overseer`');
  });

  it('the planner text names the call with its kind and the no-tool case (standing.planner, and the docs field)', () => {
    expect(plannerText).toContain('reading-list');
    expect(plannerText).toContain('kind `planner`');
    expect(plannerText).toContain('standing.planner');
    expect(plannerText).toContain('wiki/.dispatch/reading.json');
    expect(plannerText).toContain("work item's `docs` field");
  });

  it('the planner and orchestrator texts name the menu, the docs field and "present at the work item\'s base"', () => {
    for (const text of [plannerText, orchestratorText]) {
      expect(text).toContain('menu');
      expect(text).toContain("work item's `docs` field");
      expect(text).toContain("present at the work item's base");
    }
  });

  it('contract/roles/orchestrator.md no longer names docs/engineering_guidelines.md', () => {
    expect(orchestratorText).not.toContain('docs/engineering_guidelines.md');
  });
});

describe('the reading-list exports hold no wiki record id or slice reference', () => {
  const recordIdPattern = new RegExp('\\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\\d{4}\\b');
  const sliceRefPattern = new RegExp('\\b[Ss]lices?\\s+s\\d\\b');

  function readingListExportBlock(): string {
    const indexPath = path.join(repoRoot, 'packages/dispatch-core/src/index.ts');
    const lines = fs.readFileSync(indexPath, 'utf-8').split('\n');
    const startIdx = lines.findIndex((line) => /^\/\/ Reading list\b/.test(line));
    expect(startIdx).toBeGreaterThanOrEqual(0);
    let endIdx = -1;
    for (let i = startIdx; i < lines.length; i += 1) {
      if (/export .* from '\.\/reading-list\.js';/.test(lines[i])) endIdx = i;
    }
    expect(endIdx).toBeGreaterThanOrEqual(startIdx);
    return lines.slice(startIdx, endIdx + 1).join('\n');
  }

  it('reading-list.ts holds no wiki record id and no slice reference', () => {
    const text = fs.readFileSync(path.join(repoRoot, 'packages/dispatch-core/src/reading-list.ts'), 'utf-8');
    expect(text).not.toMatch(recordIdPattern);
    expect(text).not.toMatch(sliceRefPattern);
  });

  it("index.ts's reading-list export block holds no wiki record id and no slice reference", () => {
    const block = readingListExportBlock();
    expect(block).not.toMatch(recordIdPattern);
    expect(block).not.toMatch(sliceRefPattern);
  });
});
