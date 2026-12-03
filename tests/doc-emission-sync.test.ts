/**
 * The planning layer's `docs/engineering_guidelines.md` copy, synced and
 * bootstrapped through the same managed-copy pass as the skill and role copies:
 * written byte-identical when the planning layer is active, skipped once unchanged,
 * overwritten on drift, absent in a wiki-only repo, and removed (or kept with a
 * warning) when the planning layer is dropped.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { bootstrap, sync, initPlanning } from '../packages/wiki-core/src/index.js';
import { createTmpDir, type TmpRepo } from './helpers/tmp-repo.js';

const KB_ROOT = path.resolve(__dirname, '..');
const DOC_SRC = path.join(KB_ROOT, 'contract/engineering_guidelines.md');
const DOC_DEST_REL = 'docs/engineering_guidelines.md';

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

  it('(a) a planning-layer sync writes the doc byte-identical to its contract source and lists it in synced', async () => {
    tmp = await planningRepo('test/doc-a');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.readFileSync(destPath).equals(fs.readFileSync(DOC_SRC))).toBe(true);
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

  it('(c) a hand-edited doc is overwritten back to the contract bytes on the next planning-layer sync', async () => {
    tmp = await planningRepo('test/doc-c');
    expect((await sync({ dir: tmp.dir })).ok).toBe(true);

    const destPath = path.join(tmp.dir, DOC_DEST_REL);
    fs.writeFileSync(destPath, 'HAND EDITED\n', 'utf-8');

    const result = await sync({ dir: tmp.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fs.readFileSync(destPath).equals(fs.readFileSync(DOC_SRC))).toBe(true);
    expect(result.data.synced).toContain(DOC_DEST_REL);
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
});
