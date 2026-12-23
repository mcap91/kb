/**
 * One check over `packages/*\/src`, `contract/` and the top-level `docs/*.md` pages (not
 * `docs/scratch_space/` or `docs/superpowers/`): no per-handoff dispatch branch spelling, no
 * per-handoff abandoned-branch spelling, no `two_chain_heads` text, and no salvage branch
 * spelling remains — every delivery now lands on `dispatch/<work item>`, one branch per work
 * item; `abandon-delivery` drops a work item's kept work there (by default its unfinished tail,
 * or the whole branch, renamed to `abandoned/<work item>/<sha>`); and a stopped run's kept work
 * is a commit on that same branch, never a `salvage/` branch (`salvage` alone still names the
 * act of saving a stopped run's work, so it stays unbanned). `docs/upgrade-consuming-repo.md`'s
 * own migration section names both the old per-handoff shape and the old salvage branches on
 * purpose, to tell an operator what to clean up before updating kb; it is the one place this
 * scan never reads.
 */
import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const KB_ROOT = path.resolve(__dirname, '..');

/**
 * Exact substrings; any spelling of a per-handoff dispatch/abandoned branch, the removed
 * `two_chain_heads` reason, or a salvage branch -- `salvage` alone still names the act of saving
 * a stopped run's work, so only `salvage/` (a ref name) and `salvage branch` (the phrase) are banned.
 */
const BANNED_PATTERNS = [
  'dispatch/HO-',
  'dispatch/<handoff',
  'dispatch/<id>',
  'dispatch/<implement',
  'dispatch/<head',
  'dispatch/<that head',
  'abandoned/<id>',
  'abandoned/HO-',
  'two_chain_heads',
  'salvage/',
  'salvage branch',
] as const;

interface Hit {
  file: string;
  line: number;
  pattern: string;
}

async function collectFiles(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(full, out);
    } else {
      out.push(full);
    }
  }
}

/** The scanned file set: every file under `packages/*\/src` and `contract/`, plus the top-level `docs/*.md` pages. */
async function listScannedFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  const packagesDir = path.join(root, 'packages');
  let pkgNames: string[] = [];
  try {
    pkgNames = await readdir(packagesDir);
  } catch {
    pkgNames = [];
  }
  for (const pkg of pkgNames) {
    await collectFiles(path.join(packagesDir, pkg, 'src'), files);
  }

  await collectFiles(path.join(root, 'contract'), files);
  await collectFiles(path.join(root, 'agents'), files);
  await collectFiles(path.join(root, 'skills'), files);
  await collectFiles(path.join(root, 'install'), files);

  const docsDir = path.join(root, 'docs');
  let docEntries: string[] = [];
  try {
    docEntries = await readdir(docsDir);
  } catch {
    docEntries = [];
  }
  for (const name of docEntries) {
    if (name.endsWith('.md')) files.push(path.join(docsDir, name));
  }

  return files;
}

const UPGRADE_PAGE_REL = path.join('docs', 'upgrade-consuming-repo.md');
const MIGRATION_SECTION_START = '<!-- one-branch-text: migration section starts -->';
const MIGRATION_SECTION_END = '<!-- one-branch-text: migration section ends -->';

/** Blanks out the upgrade page's own migration section, keeping every other line's
 * number stable, so the scan below never reads the per-handoff shape it names on purpose. */
function stripMigrationSection(relPath: string, text: string): string {
  if (relPath !== UPGRADE_PAGE_REL) return text;
  const start = text.indexOf(MIGRATION_SECTION_START);
  const end = text.indexOf(MIGRATION_SECTION_END);
  if (start === -1 || end === -1) return text;
  const removedEnd = end + MIGRATION_SECTION_END.length;
  const blanked = text.slice(start, removedEnd).replace(/[^\n]/g, ' ');
  return text.slice(0, start) + blanked + text.slice(removedEnd);
}

async function scan(root: string): Promise<Hit[]> {
  const files = await listScannedFiles(root);
  const hits: Hit[] = [];
  for (const file of files) {
    const relPath = path.relative(root, file);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    text = stripMigrationSection(relPath, text);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of BANNED_PATTERNS) {
        if (lines[i]!.includes(pattern)) hits.push({ file: relPath, line: i + 1, pattern });
      }
    }
  }
  return hits;
}

function formatHits(hits: Hit[]): string {
  return hits.map((h) => `${h.file}:${h.line} (${h.pattern})`).join('\n');
}

describe('one-branch-text: no per-handoff dispatch/abandoned branch spelling or two_chain_heads text remains', () => {
  it('passes on the real tree outside the upgrade page\'s own migration section', async () => {
    const hits = await scan(KB_ROOT);
    expect(hits, formatHits(hits)).toEqual([]);
  });

  it('excludes docs/scratch_space/ and docs/superpowers/ from the scanned doc set', async () => {
    const files = await listScannedFiles(KB_ROOT);
    const relPaths = files.map((f) => path.relative(KB_ROOT, f));
    for (const relPath of relPaths) {
      expect(relPath.startsWith(path.join('docs', 'scratch_space'))).toBe(false);
      expect(relPath.startsWith(path.join('docs', 'superpowers'))).toBe(false);
    }
  });

  it('the upgrade page names the per-handoff shape in its migration section, which this scan never reads', async () => {
    const text = await readFile(path.join(KB_ROOT, UPGRADE_PAGE_REL), 'utf8');
    expect(text).toContain(MIGRATION_SECTION_START);
    expect(text).toContain('dispatch/HO-NNNN');
    const hits = await scan(KB_ROOT);
    expect(hits.some((h) => h.file === UPGRADE_PAGE_REL)).toBe(false);
  });

  it('the check fails, naming file and line, on a planted per-handoff branch sentence (proves it bites)', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'kb-one-branch-text-'));
    try {
      const srcDir = path.join(tempRoot, 'packages', 'dispatch-core', 'src');
      await mkdir(srcDir, { recursive: true });
      const plantedPath = path.join(srcDir, 'planted.ts');
      await writeFile(plantedPath, 'line one\n// a stray dispatch/HO-0001 reference\nline three\n', 'utf8');

      const hits = await scan(tempRoot);

      expect(hits).toEqual([
        { file: path.join('packages', 'dispatch-core', 'src', 'planted.ts'), line: 2, pattern: 'dispatch/HO-' },
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  for (const pattern of BANNED_PATTERNS) {
    it(`detects a planted ${JSON.stringify(pattern)} occurrence under contract/`, async () => {
      const tempRoot = await mkdtemp(path.join(tmpdir(), 'kb-one-branch-text-'));
      try {
        const contractDir = path.join(tempRoot, 'contract');
        await mkdir(contractDir, { recursive: true });
        const plantedPath = path.join(contractDir, 'planted.md');
        await writeFile(plantedPath, `a planted ${pattern} occurrence\n`, 'utf8');

        const hits = await scan(tempRoot);

        expect(hits).toEqual([{ file: path.join('contract', 'planted.md'), line: 1, pattern }]);
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  }
});
