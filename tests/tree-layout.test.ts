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
    for (const name of ['implement', 'planner', 'orchestrator', 'overseer', 'resolve']) {
      expect(fs.existsSync(path.join(AGENTS, name, 'prompt.md')), name).toBe(true);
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

  it('AGENTS.md has an agents/ line outside the managed block', () => {
    const text = outsideManagedBlock(fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8'));
    expect(text).toMatch(/^ {2}agents\/ /m);
  });
});

describe('seat and skill delivery from agents/', () => {
  const tmps: string[] = [];
  afterEach(() => {
    for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('resolve lands in both skill folders byte-identical to its prompt.md; implement and resolve get no seat copy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-layout-'));
    tmps.push(dir);
    fs.mkdirSync(path.join(dir, 'wiki', '.dispatch'), { recursive: true });
    expect((await bootstrap({ dir, repo: 'test/repo' })).ok).toBe(true);
    expect((await sync({ dir })).ok).toBe(true);

    const src = fs.readFileSync(path.join(AGENTS, 'resolve', 'prompt.md'));
    expect(fs.readFileSync(path.join(dir, '.claude/skills/resolve/SKILL.md')).equals(src)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.agents/skills/resolve/SKILL.md')).equals(src)).toBe(true);
    expect(fs.existsSync(path.join(dir, '.claude/commands/implement.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.claude/commands/resolve.md'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.agents/skills/implement'))).toBe(false);
  });
});
