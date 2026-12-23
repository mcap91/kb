/**
 * The worker prose lives in files under agents/, and the assembler follows them:
 * a word changed in a file reaches the prompt of a mode that reads it; the example
 * blocks in the response files validate against the recovery schema; a bad file fails
 * the assembly with a typed result naming it; the redteam file is harness-neutral.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { validateRecoveryPayload } from '../packages/dispatch-core/src/recovery-block.js';
import { assemblePrompt, parseHandoffContent } from '../packages/dispatch-core/src/index.js';
import { CASES, assembleCase } from './helpers/assemble-cases.js';

const KB_ROOT = path.resolve(__dirname, '..');
const AGENTS = path.join(KB_ROOT, 'agents');

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function copyKb(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agent-text-'));
  temps.push(root);
  fs.cpSync(AGENTS, path.join(root, 'agents'), { recursive: true });
  return root;
}

/** Replace the first word of a file's body (after its header, if it has one) with a marker. */
function changeFirstWord(file: string, marker: string): void {
  const text = fs.readFileSync(file, 'utf8');
  const header = text.startsWith('---\n') ? text.indexOf('\n---\n', 4) + 5 : 0;
  const rest = text.slice(header);
  const m = rest.match(/^\s*\S+/);
  if (!m) throw new Error(`no word in ${file}`);
  const lead = m[0].match(/^\s*/)![0];
  fs.writeFileSync(file, text.slice(0, header) + lead + marker + rest.slice(m[0].length));
}

describe('the assembled prompt follows the agent files', () => {
  for (const c of CASES) {
    it(`${c.name}: a word changed in each file it reads reaches the prompt`, async () => {
      const files = (await assembleCase(c)).agentFiles.map((f) => f.path);
      expect(files.length).toBeGreaterThan(2);
      for (const rel of files) {
        const root = copyKb();
        changeFirstWord(path.join(root, rel), 'CHANGEDWORD');
        const { text } = await assembleCase(c, root);
        expect(text, rel).toContain('CHANGEDWORD');
      }
    });
  }

  it('every file under agents/ that is not a seat, a skill or a spec check is read by some mode', async () => {
    const read = new Set<string>();
    for (const c of CASES) for (const f of (await assembleCase(c)).agentFiles) read.add(f.path);
    const workers = ['implement', 'code-review', 'redteam', 'research', 'explore-code', '_shared'];
    for (const dir of workers) {
      for (const file of fs.readdirSync(path.join(AGENTS, dir))) {
        expect(read.has(`agents/${dir}/${file}`), `agents/${dir}/${file}`).toBe(true);
      }
    }
  });
});

function exampleBlock(text: string): unknown {
  const m = text.match(/```kb-dispatch-recovery\.v1\n([\s\S]*?)\n```/);
  if (!m) throw new Error('no example block');
  return JSON.parse(m[1]);
}

describe('example blocks in the response files', () => {
  it('the pi and constrained implement blocks validate', () => {
    for (const file of ['response-example.md', 'response-constrained.md']) {
      const evidence = validateRecoveryPayload(exampleBlock(fs.readFileSync(path.join(AGENTS, 'implement', file), 'utf8')));
      expect(evidence.diagnostics, file).toEqual([]);
      expect(evidence.valid, file).toBe(true);
    }
  });

  it('the reviewer block validates with each of the four role values', () => {
    const text = fs.readFileSync(path.join(AGENTS, '_shared', 'reviewer-response.md'), 'utf8');
    for (const role of ['reviewer', 'redteam', 'researcher', 'explorer']) {
      const evidence = validateRecoveryPayload(exampleBlock(text.replaceAll('{{role}}', role)));
      expect(evidence.diagnostics, role).toEqual([]);
      expect(evidence.valid, role).toBe(true);
    }
  });
});

describe('a bad agent file fails the assembly with a typed result naming the file', () => {
  const implementCase = CASES[0];

  async function assembleWith(rel: string, mutate: (text: string) => string | null): Promise<{ error?: string; message?: string }> {
    const root = copyKb();
    const abs = path.join(root, rel);
    const next = mutate(fs.readFileSync(abs, 'utf8'));
    if (next === null) fs.rmSync(abs);
    else fs.writeFileSync(abs, next);
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agent-text-repo-'));
    temps.push(repo);
    fs.mkdirSync(path.join(repo, 'wiki', 'handoffs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'wiki', 'handoffs', `${implementCase.id}.md`), implementCase.content);
    const parsed = parseHandoffContent(implementCase.content, `${implementCase.id}.md`);
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await assemblePrompt(parsed.data, repo, { ...implementCase.opts, kbRoot: root });
    if (result.ok) return {};
    return { error: result.error, message: result.message };
  }

  it('a placeholder other than the two', async () => {
    const r = await assembleWith('agents/implement/stop-line.md', (t) => `${t}{{other}}\n`);
    expect(r.error).toBe('AGENT_FILE_INVALID');
    expect(r.message).toContain('agents/implement/stop-line.md');
  });

  it('a missing file', async () => {
    const r = await assembleWith('agents/implement/response.md', () => null);
    expect(r.error).toBe('AGENT_FILE_MISSING');
    expect(r.message).toContain('agents/implement/response.md');
  });

  it('a bad prompt.md header', async () => {
    const r = await assembleWith('agents/implement/prompt.md', (t) => t.replace('name: implement', 'name: other'));
    expect(r.error).toBe('AGENT_FILE_INVALID');
    expect(r.message).toContain('agents/implement/prompt.md');
  });
});

describe('agents/redteam/prompt.md', () => {
  it('holds the intro line and framing, and names neither bwrap nor the jail', () => {
    const text = fs.readFileSync(path.join(AGENTS, 'redteam', 'prompt.md'), 'utf8');
    expect(text).toContain('You are an adversarial reviewer.');
    expect(text).toContain('Your deliverable is adversarial findings. Do not modify any files.');
    expect(text.toLowerCase()).not.toContain('bwrap');
    expect(text.toLowerCase()).not.toContain('jail');
  });
});
