/**
 * `buildReadingList` (packages/dispatch-core/src/reading-list.ts) -- kb's default
 * standing doc, the repository's standing docs for a kind (wiki/.dispatch/reading.json), and a
 * work item's `docs` frontmatter entries, minus `already`, each path once at its first place.
 * `base_ref: null` resolves every entry against the working tree (no git repo needed here; the
 * chained-base_ref case is covered by tests/create-handoff-slice.test.ts and
 * tests/derive-review.test.ts, which exercise `buildReadingList` through `createHandoff` and
 * `deriveReview` against a real `dispatch/<id>` branch).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildReadingList } from '../packages/dispatch-core/src/reading-list.js';
import { loadReadingConfig } from '../packages/dispatch-core/src/repo-config.js';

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
