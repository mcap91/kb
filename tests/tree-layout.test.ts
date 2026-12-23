/**
 * The shape of kb's own tree: where each kind of file lives.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { bootstrap } from '../packages/wiki-core/src/bootstrap.js';
import { sync } from '../packages/wiki-core/src/sync.js';

const ROOT = path.resolve(__dirname, '..');
const AGENTS = path.join(ROOT, 'agents');
const SKILLS = path.join(ROOT, 'skills');

function headerName(file: string): string | undefined {
  const m = fs.readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---\n/);
  return m?.[1].match(/^name:\s*(.+?)\s*$/m)?.[1];
}

function outsideManagedBlock(text: string): string {
  const begin = text.indexOf('<!-- BEGIN kb-managed -->');
  const end = text.indexOf('<!-- END kb-managed -->');
  if (begin === -1 || end === -1) return text;
  return text.slice(0, begin) + text.slice(end);
}

describe('agents/ layout', () => {
  it('the three old agent folders are gone', () => {
    for (const old of ['agents', 'roles', 'skills']) {
      expect(fs.existsSync(path.join(ROOT, 'contract', old))).toBe(false);
    }
  });

  it('holds the five agent folders, each with a prompt.md', () => {
    for (const name of ['implement', 'planner', 'orchestrator', 'overseer']) {
      expect(fs.existsSync(path.join(AGENTS, name, 'prompt.md')), name).toBe(true);
    }
  });

  it('holds no skill: resolve and spec-check live under skills/ as SKILL.md', () => {
    for (const name of ['resolve', 'spec-check']) {
      expect(fs.existsSync(path.join(AGENTS, name)), name).toBe(false);
      expect(fs.existsSync(path.join(SKILLS, name, 'SKILL.md')), name).toBe(true);
    }
  });

  it("every agent folder's header name equals its folder name", () => {
    const folders = fs
      .readdirSync(AGENTS, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_'));
    expect(folders.length).toBeGreaterThan(0);
    for (const folder of folders) {
      expect(headerName(path.join(AGENTS, folder.name, 'prompt.md')), folder.name).toBe(folder.name);
    }
  });

  it("every skill folder's header name equals its folder name", () => {
    const folders = fs.readdirSync(SKILLS, { withFileTypes: true }).filter((e) => e.isDirectory());
    expect(folders.length).toBeGreaterThan(0);
    for (const folder of folders) {
      expect(headerName(path.join(SKILLS, folder.name, 'SKILL.md')), folder.name).toBe(folder.name);
    }
  });

  it('AGENTS.md has an agents/ line outside the managed block', () => {
    const text = outsideManagedBlock(fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8'));
    expect(text).toMatch(/^ {2}agents\/ /m);
  });
});

describe('contract/ and install/ layout', () => {
  it('contract/ holds exactly the three files code reads and the reference docs', () => {
    const expected = [
      'conventions.md',
      'kb-dispatch-recovery.v1.schema.json',
      'lint.md',
      'manifest.json',
      'pln-authoring-guide.md',
      'query.md',
      'retrieval.md',
      'schema.md',
      'taxonomy.md',
      'token-rates.json',
    ];
    expect(fs.readdirSync(path.join(ROOT, 'contract')).sort()).toEqual(expected);
  });

  it('install/ holds the shipped text, by the path it lands under', () => {
    expect(fs.readdirSync(path.join(ROOT, 'install')).sort()).toEqual(['agents-md', 'docs', 'wiki']);
    expect(fs.readdirSync(path.join(ROOT, 'install/docs')).sort()).toEqual([
      'engineering_guidelines.md',
      'parallel_tests.md',
      'run_metrics.md',
    ]);
    expect(fs.existsSync(path.join(ROOT, 'install/wiki/templates/issue.md'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'install/wiki/schema.md'))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'install/agents-md/dispatch.md'))).toBe(true);
  });

  it('AGENTS.md has install/ and contract/ lines outside the managed block', () => {
    const text = outsideManagedBlock(fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8'));
    expect(text).toMatch(/^ {2}install\/ /m);
    expect(text).toMatch(/^ {2}contract\/ /m);
  });
});

describe('seat and skill delivery from agents/ and skills/', () => {
  const tmps: string[] = [];
  afterEach(() => {
    for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('a sync renders resolve from skills/ and a seat from agents/ byte-identical into both skill folders; implement gets no copy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-layout-'));
    tmps.push(dir);
    fs.mkdirSync(path.join(dir, 'wiki', '.dispatch'), { recursive: true });
    expect((await bootstrap({ dir, repo: 'test/repo' })).ok).toBe(true);
    expect((await sync({ dir })).ok).toBe(true);

    const sources: Array<[string, string]> = [
      ['resolve', path.join(SKILLS, 'resolve', 'SKILL.md')],
      ['planner', path.join(AGENTS, 'planner', 'prompt.md')],
    ];
    for (const [name, srcPath] of sources) {
      const src = fs.readFileSync(srcPath);
      for (const base of ['.claude/skills', '.agents/skills']) {
        expect(fs.readFileSync(path.join(dir, base, name, 'SKILL.md')).equals(src), `${base}/${name}`).toBe(true);
      }
    }
    expect(fs.existsSync(path.join(dir, '.claude/commands/implement.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.claude/commands/resolve.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.agents/skills/implement'))).toBe(false);
  });
});
