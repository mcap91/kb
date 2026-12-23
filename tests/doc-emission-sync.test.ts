/**
 * The planning layer's `docs/engineering_guidelines.md` copy: kb owns only the
 * marked block inside the file (the `<!-- BEGIN kb-managed -->` /
 * `<!-- END kb-managed -->` markers), the repo owns everything outside it.
 * Covers the managed-block shape on first sync, migration of an old verbatim
 * copy, region-only replacement on drift, unmarked/malformed files left
 * unchanged with a warning, bootstrap parity, and layer-removal behavior
 * (delete an all-kb file, empty the block when repo text survives outside
 * it). `docs/parallel_tests.md` stays a verbatim copy and is covered
 * separately below.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { bootstrap, sync, initPlanning } from '../packages/wiki-core/src/index.js';
import { locateManagedBlock, EMPTY_MANAGED_BLOCK } from '../packages/wiki-core/src/agent-instructions.js';
import { initDispatch } from '../packages/dispatch-core/src/init-dispatch.js';
import { createTmpDir, type TmpRepo } from './helpers/tmp-repo.js';

const KB_ROOT = path.resolve(__dirname, '..');
const DOC_SRC = path.join(KB_ROOT, 'install/docs/engineering_guidelines.md');
const DOC_DEST_REL = 'docs/engineering_guidelines.md';
const PARALLEL_TESTS_SRC = path.join(KB_ROOT, 'install/docs/parallel_tests.md');
const PARALLEL_TESTS_DEST_REL = 'docs/parallel_tests.md';

const BEGIN_MARKER = '<!-- BEGIN kb-managed -->';
const END_MARKER = '<!-- END kb-managed -->';

function countOccurrences(text: string, marker: string): number {
  let count = 0;
  let idx = text.indexOf(marker);
  while (idx !== -1) {
    count++;
    idx = text.indexOf(marker, idx + marker.length);
  }
  return count;
}

async function planningRepo(repo: string): Promise<TmpRepo> {
  const tmp = createTmpDir();
  const bootstrapped = await bootstrap({ dir: tmp.dir, repo });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.message}`);
  const init = initPlanning({ dir: tmp.dir });
  if (!init.ok) throw new Error(`initPlanning failed: ${init.message}`);
  return tmp;
}

describe('docs/engineering_guidelines.md sync', () => {
  let tmp: TmpRepo;

  afterEach(() => {
    tmp?.cleanup();
  });

  it('(T1) a planning-layer sync writes the doc in the marked shape, holding the source text, and lists it in synced', async () => {
    tmp = await planningRepo('test/doc-t1');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    const content = fs.readFileSync(destPath, 'utf-8');
    const srcText = fs.readFileSync(DOC_SRC, 'utf-8').replace(/\n$/, '');

    expect(content.startsWith(BEGIN_MARKER)).toBe(true);
    expect(content.endsWith('\n')).toBe(true);
    expect(content.endsWith(END_MARKER + '\n')).toBe(true);
    expect(countOccurrences(content, BEGIN_MARKER)).toBe(1);
    expect(countOccurrences(content, END_MARKER)).toBe(1);

    const located = locateManagedBlock(content);
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;
    expect(content.slice(located.start, located.end)).toContain(srcText);
    expect(result.data.synced).toContain(DOC_DEST_REL);
  });

  it('(T2) sync replaces only the block, leaving planted repo text — including non-ASCII — on both sides untouched', async () => {
    tmp = await planningRepo('test/doc-t2');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    const original = fs.readFileSync(destPath);
    const located = locateManagedBlock(original.toString('latin1'));
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;

    const regionText = original
      .subarray(located.start, located.end)
      .toString('utf-8')
      .replace('Managed by kb', 'MODIFIED by kb');
    const beforeText = 'Our intro.\n\n';
    const afterText = '\n## Our own rules\n\n1. Custom rule — café ✓.\n';
    fs.writeFileSync(destPath, Buffer.from(beforeText + regionText + afterText, 'utf-8'));

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const updated = fs.readFileSync(destPath);
    const locatedAfter = locateManagedBlock(updated.toString('latin1'));
    expect(typeof locatedAfter).toBe('object');
    if (typeof locatedAfter !== 'object') return;

    expect(updated.subarray(0, locatedAfter.start).equals(Buffer.from(beforeText, 'utf-8'))).toBe(true);
    expect(updated.subarray(locatedAfter.end).equals(Buffer.from(afterText, 'utf-8'))).toBe(true);

    const srcText = fs.readFileSync(DOC_SRC, 'utf-8').replace(/\n$/, '');
    expect(updated.subarray(locatedAfter.start, locatedAfter.end).toString('utf-8')).toContain(srcText);
    expect(result.data.synced).toContain(DOC_DEST_REL);
  });

  it('(T3) an existing verbatim copy (the pre-change shape) migrates to the marked shape on sync', async () => {
    tmp = await planningRepo('test/doc-t3');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.writeFileSync(destPath, fs.readFileSync(DOC_SRC));

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const content = fs.readFileSync(destPath, 'utf-8');
    expect(content.startsWith(BEGIN_MARKER)).toBe(true);
    expect(content.endsWith('\n')).toBe(true);
    expect(countOccurrences(content, BEGIN_MARKER)).toBe(1);
    expect(countOccurrences(content, END_MARKER)).toBe(1);

    const located = locateManagedBlock(content);
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;
    expect(content.slice(0, located.start)).toBe('');
    expect(content.slice(located.end)).toBe('\n');

    const srcText = fs.readFileSync(DOC_SRC, 'utf-8').replace(/\n$/, '');
    expect(content.slice(located.start, located.end)).toContain(srcText);
    expect(result.data.synced).toContain(DOC_DEST_REL);
  });

  it('(b) a second sync with no change lists the doc in skipped, not synced', async () => {
    tmp = await planningRepo('test/doc-b');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const second = await sync({ dir: tmp.dir });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.skipped).toContain(DOC_DEST_REL);
    expect(second.data.synced).not.toContain(DOC_DEST_REL);
  });

  it('(T4) an unmarked hand-edited doc is left unchanged and named in a warning', async () => {
    tmp = await planningRepo('test/doc-t4');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.writeFileSync(destPath, 'HAND EDITED\n', 'utf-8');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.readFileSync(destPath, 'utf-8')).toBe('HAND EDITED\n');
    expect(result.data.synced).not.toContain(DOC_DEST_REL);
    expect(
      result.data.warnings.some(w => w.includes(DOC_DEST_REL) && w.includes('has no kb-managed markers')),
    ).toBe(true);
  });

  it('(d) a wiki-only repo gets no doc after sync and after bootstrap', async () => {
    tmp = createTmpDir();
    const bootstrapped = await bootstrap({ dir: tmp.dir, repo: 'test/doc-d' });
    expect(bootstrapped.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(false);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(false);
    expect(result.data.synced).not.toContain(DOC_DEST_REL);
    expect(result.data.skipped).not.toContain(DOC_DEST_REL);
  });

  it('(e) removing the planning layer deletes an unchanged doc, lists it in removed, and leaves the repo\'s own docs/ folders alone', async () => {
    tmp = await planningRepo('test/doc-e');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(true);

    // docs/ belongs to the repo: an empty folder of its own must survive the delete pass.
    fs.mkdirSync(path.join(tmp.dir, 'docs', 'notes'), { recursive: true });

    const removeInit = initPlanning({ dir: tmp.dir, remove: true });
    expect(removeInit.ok).toBe(true);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.removed).toContain(DOC_DEST_REL);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(false);
    expect(fs.existsSync(path.join(tmp.dir, 'docs', 'notes'))).toBe(true);
  });

  it('(f) removing the planning layer keeps a hand-edited doc and warns by name', async () => {
    tmp = await planningRepo('test/doc-f');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.writeFileSync(destPath, 'OUR OWN NOTES\n', 'utf-8');

    const removeInit = initPlanning({ dir: tmp.dir, remove: true });
    expect(removeInit.ok).toBe(true);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.readFileSync(destPath, 'utf-8')).toBe('OUR OWN NOTES\n');
    expect(
      result.data.warnings.some(
        w => w.includes(DOC_DEST_REL) && w.includes('no longer shipped by your active install layer'),
      ),
    ).toBe(true);
  });

  it('(T5) a file with an unmatched begin marker is malformed, left unchanged, and named in a warning', async () => {
    tmp = await planningRepo('test/doc-t5');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    const malformed = `${BEGIN_MARKER}\nhalf a block\n`;
    fs.writeFileSync(destPath, malformed, 'utf-8');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.readFileSync(destPath, 'utf-8')).toBe(malformed);
    expect(
      result.data.warnings.some(
        w => w.includes(DOC_DEST_REL) && w.includes('unmatched or repeated kb-managed markers'),
      ),
    ).toBe(true);
  });

  it('(T6) bootstrap after init-planning writes the doc in the marked shape and lists it in created', async () => {
    tmp = createTmpDir();
    const first = await bootstrap({ dir: tmp.dir, repo: 'test/doc-t6' });
    expect(first.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(false);

    const init = initPlanning({ dir: tmp.dir });
    expect(init.ok).toBe(true);

    const second = await bootstrap({ dir: tmp.dir, repo: 'test/doc-t6' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.created).toContain(DOC_DEST_REL);

    const content = fs.readFileSync(path.join(tmp.dir, DOC_DEST_REL), 'utf-8');
    expect(content.startsWith(BEGIN_MARKER)).toBe(true);
    expect(content.endsWith('\n')).toBe(true);
    expect(content.endsWith(END_MARKER + '\n')).toBe(true);
    expect(countOccurrences(content, BEGIN_MARKER)).toBe(1);
    expect(countOccurrences(content, END_MARKER)).toBe(1);
  });

  it('(T6b) bootstrap never rewrites an existing doc', async () => {
    tmp = createTmpDir();
    expect((await bootstrap({ dir: tmp.dir, repo: 'test/doc-t6b' })).ok).toBe(true);
    expect(initPlanning({ dir: tmp.dir }).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, 'OUR DOC\n', 'utf-8');

    const result = await bootstrap({ dir: tmp.dir, repo: 'test/doc-t6b' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.readFileSync(destPath, 'utf-8')).toBe('OUR DOC\n');
    expect(result.data.skipped).toContain(DOC_DEST_REL);
  });

  it('(T7) removing the planning layer empties kb\'s block but keeps repo text outside it, warning once', async () => {
    tmp = await planningRepo('test/doc-t7');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    const original = fs.readFileSync(destPath);
    const originalLocated = locateManagedBlock(original.toString('latin1'));
    expect(typeof originalLocated).toBe('object');
    if (typeof originalLocated !== 'object') return;
    const afterText = '\n## Our own rules\n\nKeep these.\n';
    fs.writeFileSync(
      destPath,
      Buffer.concat([original.subarray(0, originalLocated.end), Buffer.from(afterText, 'utf-8')]),
    );

    expect(initPlanning({ dir: tmp.dir, remove: true }).ok).toBe(true);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.existsSync(destPath)).toBe(true);
    const updated = fs.readFileSync(destPath);
    const located = locateManagedBlock(updated.toString('latin1'));
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;

    expect(updated.subarray(located.start, located.end).toString('utf-8')).toBe(EMPTY_MANAGED_BLOCK);
    expect(updated.subarray(located.end).toString('utf-8')).toBe(afterText);
    expect(
      result.data.warnings.some(w => w.includes(DOC_DEST_REL) && w.includes("kb's block was emptied")),
    ).toBe(true);

    const second = await sync({ dir: tmp.dir });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(fs.readFileSync(destPath).equals(updated)).toBe(true);
    expect(
      second.data.warnings.some(w => w.includes(DOC_DEST_REL) && w.includes("kb's block was emptied")),
    ).toBe(false);
  });

  it('(T7b) removing the planning layer deletes an all-kb file even with an edited block', async () => {
    tmp = await planningRepo('test/doc-t7b');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    const original = fs.readFileSync(destPath, 'utf-8');
    fs.writeFileSync(destPath, original.replace('# Engineering guidelines', '# MODIFIED Engineering guidelines'), 'utf-8');

    expect(initPlanning({ dir: tmp.dir, remove: true }).ok).toBe(true);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.removed).toContain(DOC_DEST_REL);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('(T8) --check mode reports the unmarked-doc warning without writing', async () => {
    tmp = await planningRepo('test/doc-t8');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.writeFileSync(destPath, 'HAND EDITED\n', 'utf-8');

    const result = await sync({ dir: tmp.dir, check: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.readFileSync(destPath, 'utf-8')).toBe('HAND EDITED\n');
    expect(result.data.synced).not.toContain(DOC_DEST_REL);
    expect(
      result.data.warnings.some(w => w.includes(DOC_DEST_REL) && w.includes('has no kb-managed markers')),
    ).toBe(true);
  });

  it('(T9) the contract source carries no kb-managed markers of its own', () => {
    const srcText = fs.readFileSync(DOC_SRC, 'utf-8');
    expect(srcText).not.toContain(BEGIN_MARKER);
    expect(srcText).not.toContain(END_MARKER);
  });

  it('docs/upgrade-consuming-repo.md warns the reader not to quote the marker lines', () => {
    const upgradeDocPath = path.join(KB_ROOT, 'docs/upgrade-consuming-repo.md');
    const upgradeDocText = fs.readFileSync(upgradeDocPath, 'utf-8');
    expect(upgradeDocText.toLowerCase()).toContain('not quote the marker lines');
  });
});

async function dispatchRepo(repo: string): Promise<TmpRepo> {
  const tmp = createTmpDir();
  const bootstrapped = await bootstrap({ dir: tmp.dir, repo });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.message}`);
  const init = await initDispatch({ dir: tmp.dir });
  if (!init.ok) throw new Error(`initDispatch failed: ${init.message}`);
  return tmp;
}

async function planningAndDispatchRepo(repo: string): Promise<TmpRepo> {
  const tmp = createTmpDir();
  const bootstrapped = await bootstrap({ dir: tmp.dir, repo });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.message}`);
  const planningInit = initPlanning({ dir: tmp.dir });
  if (!planningInit.ok) throw new Error(`initPlanning failed: ${planningInit.message}`);
  const dispatchInit = await initDispatch({ dir: tmp.dir });
  if (!dispatchInit.ok) throw new Error(`initDispatch failed: ${dispatchInit.message}`);
  return tmp;
}

function dropDispatchLayer(dir: string): void {
  fs.renameSync(path.join(dir, 'wiki/.dispatch'), path.join(dir, 'dispatch-config-aside'));
}

describe('docs/parallel_tests.md sync', () => {
  let tmp: TmpRepo;

  afterEach(() => {
    tmp?.cleanup();
  });

  it('(g) on a dispatch repo, the first sync after initDispatch writes the doc byte-identical to its contract source and lists it in synced', async () => {
    tmp = await dispatchRepo('test/parallel-g');
    expect(fs.existsSync(path.join(tmp.dir, PARALLEL_TESTS_DEST_REL))).toBe(false);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const destPath = path.join(tmp.dir, PARALLEL_TESTS_DEST_REL);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.readFileSync(destPath).equals(fs.readFileSync(PARALLEL_TESTS_SRC))).toBe(true);
    expect(result.data.synced).toContain(PARALLEL_TESTS_DEST_REL);
  });

  it('(h) a planning-only repo gets no doc after sync, neither synced nor skipped', async () => {
    tmp = await planningRepo('test/parallel-h');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.existsSync(path.join(tmp.dir, PARALLEL_TESTS_DEST_REL))).toBe(false);
    expect(result.data.synced).not.toContain(PARALLEL_TESTS_DEST_REL);
    expect(result.data.skipped).not.toContain(PARALLEL_TESTS_DEST_REL);
  });

  it('(i) dropping the dispatch layer removes the unchanged doc and leaves docs/engineering_guidelines.md in place', async () => {
    tmp = await planningAndDispatchRepo('test/parallel-i');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);
    expect(fs.existsSync(path.join(tmp.dir, PARALLEL_TESTS_DEST_REL))).toBe(true);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(true);

    dropDispatchLayer(tmp.dir);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.removed).toContain(PARALLEL_TESTS_DEST_REL);
    expect(fs.existsSync(path.join(tmp.dir, PARALLEL_TESTS_DEST_REL))).toBe(false);
    expect(fs.existsSync(path.join(tmp.dir, DOC_DEST_REL))).toBe(true);
  });

  it('(j) dropping the dispatch layer keeps a hand-edited doc and warns by name', async () => {
    tmp = await planningAndDispatchRepo('test/parallel-j');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, PARALLEL_TESTS_DEST_REL);
    fs.writeFileSync(destPath, 'OUR OWN NOTES\n', 'utf-8');

    dropDispatchLayer(tmp.dir);

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.readFileSync(destPath, 'utf-8')).toBe('OUR OWN NOTES\n');
    expect(
      result.data.warnings.some(
        w => w.includes(PARALLEL_TESTS_DEST_REL) && w.includes('no longer shipped by your active install layer'),
      ),
    ).toBe(true);
  });
});

describe('docs/run_metrics.md sync', () => {
  const METRICS_SRC = path.join(KB_ROOT, 'install/docs/run_metrics.md');
  const METRICS_DEST_REL = 'docs/run_metrics.md';
  let tmp: TmpRepo;

  afterEach(() => {
    tmp?.cleanup();
  });

  it('a planning-layer sync writes the doc in the marked shape, holding the source text', async () => {
    tmp = await planningRepo('test/metrics-a');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const content = fs.readFileSync(path.join(tmp.dir, METRICS_DEST_REL), 'utf-8');
    const srcText = fs.readFileSync(METRICS_SRC, 'utf-8').replace(/\n$/, '');

    expect(content.startsWith(BEGIN_MARKER)).toBe(true);
    expect(content.endsWith(END_MARKER + '\n')).toBe(true);
    const located = locateManagedBlock(content);
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;
    expect(content.slice(located.start, located.end)).toContain(srcText);
    expect(result.data.synced).toContain(METRICS_DEST_REL);
  });

  it('sync replaces only the block and keeps the repo text after it', async () => {
    tmp = await planningRepo('test/metrics-b');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, METRICS_DEST_REL);
    const original = fs.readFileSync(destPath, 'utf-8');
    const located = locateManagedBlock(original);
    expect(typeof located).toBe('object');
    if (typeof located !== 'object') return;

    const repoText = '\n## What this repo also records\n\n- A measure only this repo keeps.\n';
    const drifted = original.slice(0, located.end).replace('Managed by kb', 'MODIFIED by kb') + repoText;
    fs.writeFileSync(destPath, drifted, 'utf-8');

    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const updated = fs.readFileSync(destPath, 'utf-8');
    const after = locateManagedBlock(updated);
    expect(typeof after).toBe('object');
    if (typeof after !== 'object') return;
    expect(updated.slice(after.end)).toBe(repoText);
    expect(updated).not.toContain('MODIFIED by kb');
  });
});
