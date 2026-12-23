/**
 * Every shipped agent is rendered by one path: `agents/<name>/prompt.md` as
 * `SKILL.md`, with its `references/` beside it, into `.claude/skills/<name>/` and
 * `.agents/skills/<name>/`. A seat that older versions wrote as a Claude command is
 * removed where kb wrote it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { bootstrap } from '../packages/wiki-core/src/bootstrap.js';
import { sync } from '../packages/wiki-core/src/sync.js';
import type { SyncResult } from '../packages/wiki-core/src/types.js';

const KB_ROOT = path.resolve(__dirname, '..');
const temps: string[] = [];

afterEach(() => {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function repoWith(dispatch: boolean): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agent-delivery-'));
  temps.push(dir);
  if (dispatch) fs.mkdirSync(path.join(dir, 'wiki', '.dispatch'), { recursive: true });
  expect((await bootstrap({ dir, repo: 'test/repo' })).ok).toBe(true);
  return dir;
}

async function syncOk(dir: string): Promise<SyncResult> {
  const result = await sync({ dir });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

const OLD_COMMAND = '---\nname: planner\ndescription: An older text.\n---\nOlder planner text.\n';

describe('retired seat commands', () => {
  it('removes an old .claude/commands/planner.md whose frontmatter name is planner, whatever its body, and lists it under removed', async () => {
    const dir = await repoWith(true);
    const old = path.join(dir, '.claude/commands/planner.md');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, OLD_COMMAND);

    const result = await syncOk(dir);
    expect(result.removed).toContain('.claude/commands/planner.md');
    expect(fs.existsSync(old)).toBe(false);
    const rendered = fs.readFileSync(path.join(dir, '.claude/skills/planner/SKILL.md'));
    expect(rendered.equals(fs.readFileSync(path.join(KB_ROOT, 'agents/planner/prompt.md')))).toBe(true);
  });

  it('keeps a .claude/commands/planner.md that has no name: planner line, unchanged', async () => {
    const dir = await repoWith(true);
    const own = path.join(dir, '.claude/commands/planner.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    const text = '# My own planner command\n\nname: planner is not a frontmatter line here.\n';
    fs.writeFileSync(own, text);

    const result = await syncOk(dir);
    expect(result.removed ?? []).not.toContain('.claude/commands/planner.md');
    expect(fs.readFileSync(own, 'utf8')).toBe(text);
  });

  it('keeps a command of a seat whose layer is not active (the repository owns it)', async () => {
    const dir = await repoWith(false);
    const own = path.join(dir, '.claude/commands/orchestrator.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '---\nname: orchestrator\ndescription: Hand written.\n---\nMine.\n');

    await syncOk(dir);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(path.join(dir, '.claude/skills/orchestrator'))).toBe(false);
  });
});

describe('one rendering path', () => {
  it('the manifest has agentLayers and skillLayers and no roleLayers, and no source names roleLayers', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(KB_ROOT, 'contract/manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest.agentLayers).toEqual({
      orchestrator: 'dispatch',
      overseer: 'dispatch',
      planner: 'planning',
    });
    expect(manifest.skillLayers).toEqual({
      resolve: 'planning',
      'spec-check': 'planning',
    });
    expect(manifest).not.toHaveProperty('roleLayers');

    const srcRoot = path.join(KB_ROOT, 'packages');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'dist') continue;
          walk(abs);
        } else if (/\.(ts|mjs|js)$/.test(entry.name)) {
          const text = fs.readFileSync(abs, 'utf8');
          if (/\broleLayers\b/.test(text)) hits.push(path.relative(KB_ROOT, abs));
        }
      }
    };
    walk(srcRoot);
    expect(hits).toEqual([]);
  });

  it('a dispatch repository gets each seat, resolve and the spec check as a skill folder in both harnesses, byte-identical to its source file', async () => {
    const dir = await repoWith(true);
    await syncOk(dir);
    for (const name of ['planner', 'orchestrator', 'overseer', 'resolve', 'spec-check']) {
      const isSkill = name === 'resolve' || name === 'spec-check';
      const src = fs.readFileSync(
        isSkill ? path.join(KB_ROOT, 'skills', name, 'SKILL.md') : path.join(KB_ROOT, 'agents', name, 'prompt.md'),
      );
      for (const base of ['.claude/skills', '.agents/skills']) {
        expect(fs.readFileSync(path.join(dir, base, name, 'SKILL.md')).equals(src), `${base}/${name}`).toBe(true);
      }
      expect(fs.existsSync(path.join(dir, '.claude/commands', `${name}.md`))).toBe(false);
    }
  });
});

describe('the spec check', () => {
  it('ships to a repository with dispatch and to none without it', async () => {
    const withDispatch = await repoWith(true);
    await syncOk(withDispatch);
    for (const base of ['.claude/skills', '.agents/skills']) {
      expect(fs.existsSync(path.join(withDispatch, base, 'spec-check/SKILL.md')), base).toBe(true);
    }

    const wikiOnly = await repoWith(false);
    await syncOk(wikiOnly);
    for (const base of ['.claude/skills', '.agents/skills']) {
      expect(fs.existsSync(path.join(wikiOnly, base, 'spec-check')), base).toBe(false);
    }
  });

  it("the planner's Exit section names the redteam and spec-check agents, and the planner names no kb path", () => {
    const text = fs.readFileSync(path.join(KB_ROOT, 'agents/planner/prompt.md'), 'utf8');
    const exit = text.slice(text.indexOf('## Exit'), text.indexOf('## Enforced elsewhere'));
    expect(exit).toContain('`redteam` agent');
    expect(exit).toContain('`spec-check` agent');
    expect(text).not.toContain('contract/');
  });
});

describe('the planner variants and the headless rules', () => {
  const planner = path.join(KB_ROOT, 'agents/planner');

  it('agents/planner holds the three reference files, and prompt.md has a Depth section naming both variants', () => {
    for (const file of ['outcome.md', 'detailed.md', 'headless.md']) {
      expect(fs.existsSync(path.join(planner, 'references', file)), file).toBe(true);
    }
    const text = fs.readFileSync(path.join(planner, 'prompt.md'), 'utf8');
    const depth = text.slice(text.indexOf('## Depth'), text.indexOf('## Author acceptance'));
    expect(depth).toContain('references/outcome.md');
    expect(depth).toContain('references/detailed.md');
    expect(depth).toMatch(/outcome depth or names none/);
  });

  it('the orchestrator folder holds a headless reference that its prompt points to', () => {
    const dir = path.join(KB_ROOT, 'agents/orchestrator');
    expect(fs.existsSync(path.join(dir, 'references/headless.md'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8')).toContain('read `references/headless.md` first');
  });

  it('no paragraph is in two of the planner\'s four files', () => {
    const files = ['prompt.md', 'references/outcome.md', 'references/detailed.md', 'references/headless.md'];
    const seen = new Map<string, string>();
    for (const file of files) {
      const body = fs.readFileSync(path.join(planner, file), 'utf8');
      for (const paragraph of body.split(/\n\s*\n/)) {
        // The whole paragraph, not its first 30 characters: the two variant files open with the same
        // lead words ("Use this depth when the launch") and differ after them.
        const key = paragraph.trim().replace(/\s+/g, ' ');
        if (key.length < 30) continue;
        const earlier = seen.get(key);
        expect(earlier === undefined || earlier === file, `${key.slice(0, 40)} in ${earlier} and ${file}`).toBe(true);
        seen.set(key, file);
      }
    }
  });

  it('a synced dispatch repository holds the reference files beside each rendered SKILL.md, byte-identical', async () => {
    const dir = await repoWith(true);
    await syncOk(dir);
    const expected: Array<[string, string[]]> = [
      ['planner', ['outcome.md', 'detailed.md', 'headless.md']],
      ['orchestrator', ['headless.md']],
    ];
    for (const [agent, refs] of expected) {
      for (const base of ['.claude/skills', '.agents/skills']) {
        const refDir = path.join(dir, base, agent, 'references');
        expect(fs.readdirSync(refDir).sort(), `${base}/${agent}`).toEqual([...refs].sort());
        for (const ref of refs) {
          const src = fs.readFileSync(path.join(KB_ROOT, 'agents', agent, 'references', ref));
          expect(fs.readFileSync(path.join(refDir, ref)).equals(src), `${base}/${agent}/${ref}`).toBe(true);
        }
      }
    }
  });
});
