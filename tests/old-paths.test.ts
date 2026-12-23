/**
 * No file names a path that has moved. Each moved folder is written two ways:
 * `contract/<name>` and the quoted path segments `'contract', '<name>'`. The test
 * skips its own file, and a planted case shows each form is found.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const SELF = path.relative(ROOT, __filename).split(path.sep).join('/');

/** Names that used to sit directly under `contract/`. */
const MOVED = [
  'agents',
  'roles',
  'skills',
  'templates',
  'bootstrap',
  'agent-instructions',
  'engineering_guidelines.md',
  'run_metrics.md',
  'parallel_tests.md',
];

function patternsFor(names: string[]): Array<{ form: string; re: RegExp }> {
  const alt = names.map((n) => n.replace(/[.]/g, '\\.')).join('|');
  return [
    { form: 'slash', re: new RegExp(`contract/(${alt})(?![\\w.])`) },
    { form: 'segments', re: new RegExp(`['"]contract['"],\\s*['"](${alt})['"]`) },
  ];
}

function listFiles(dir: string, skip: (rel: string) => boolean, root: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (skip(rel)) continue;
    if (entry.isDirectory()) listFiles(abs, skip, root, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

function scanRoots(root: string): string[] {
  const skip = (rel: string): boolean =>
    rel === SELF || rel.startsWith('docs/scratch_space') || rel.split('/').includes('node_modules');
  const files: string[] = [];
  const pkgs = path.join(root, 'packages');
  if (fs.existsSync(pkgs)) {
    for (const pkg of fs.readdirSync(pkgs)) listFiles(path.join(pkgs, pkg, 'src'), skip, root, files);
  }
  for (const dir of ['tests', 'scripts', 'docs']) listFiles(path.join(root, dir), skip, root, files);
  for (const file of ['AGENTS.md', 'README.md']) {
    if (fs.existsSync(path.join(root, file))) files.push(path.join(root, file));
  }
  return files;
}

function findOldPaths(root: string, names: string[]): Array<{ file: string; form: string }> {
  const hits: Array<{ file: string; form: string }> = [];
  for (const file of scanRoots(root)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const { form, re } of patternsFor(names)) {
      if (re.test(text)) hits.push({ file: path.relative(root, file).split(path.sep).join('/'), form });
    }
  }
  return hits;
}

describe('old paths', () => {
  it('no file names a moved contract/ folder', () => {
    expect(findOldPaths(ROOT, MOVED)).toEqual([]);
  });

  it('finds each form when one is planted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-old-paths-'));
    try {
      fs.mkdirSync(path.join(tmp, 'docs'));
      fs.mkdirSync(path.join(tmp, 'tests'));
      for (const name of MOVED) {
        fs.writeFileSync(path.join(tmp, 'docs', `${name}-slash.md`), `see contract/${name}/x\n`);
        fs.writeFileSync(path.join(tmp, 'tests', `${name}-seg.ts`), `path.join('contract', '${name}')\n`);
      }
      const hits = findOldPaths(tmp, MOVED);
      for (const name of MOVED) {
        expect(hits).toContainEqual({ file: `docs/${name}-slash.md`, form: 'slash' });
        expect(hits).toContainEqual({ file: `tests/${name}-seg.ts`, form: 'segments' });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
