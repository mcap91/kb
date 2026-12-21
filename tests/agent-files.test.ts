/**
 * The implement worker's framing lives in one file, `contract/agents/implement/prompt.md`,
 * loaded by `loadAgentFile` (packages/dispatch-core/src/agent-files.ts) and used by
 * `assemblePrompt` in the implement mode only.
 *
 * Covers: the two golden implement prompts (pi, no fix-up; claude, with fix-up) built with
 * today's code; `loadAgentFile`'s success path and every failure case; that a changed file
 * changes both `body` and `sha256`; that the framing text lives in exactly one file under
 * `packages/*\/src/` (and nowhere else); that `AGENTS.md` lists `contract/agents/`; and that
 * `sync-contract` does not ship `contract/agents/` into a consuming repo.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { assemblePrompt, loadAgentFile, parseHandoffContent } from '../packages/dispatch-core/src/index.js';
import { bootstrap, initPlanning, sync } from '../packages/wiki-core/src/index.js';
import { createTmpDir, type TmpRepo } from './helpers/tmp-repo.js';

const KB_ROOT = path.resolve(__dirname, '..');
const PROMPT_MD_REL = path.join('contract', 'agents', 'implement', 'prompt.md');
const PROMPT_MD_ABS = path.join(KB_ROOT, PROMPT_MD_REL);
const GOLDEN_DIR = path.join(__dirname, 'fixtures', 'agent-prompt-golden');

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function trackedTempDir(prefix: string): Promise<string> {
  const dir = await createTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// Golden implement prompts (pi / claude+fix-up) — step 1
// ---------------------------------------------------------------------------

const PI_HO = `---
id: HO-GOLDEN-PI
title: "Golden fixture: implement, pi family, no fix-up"
mode: implement
write_scope: ["src/widgets/"]
base_ref: null
web: false
credentials: []
data_mounts: []
export_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: Widgets render without throwing"
validation:
  - "npm test -- widgets"
status: draft
---

Build the widget renderer described in the design doc.
`;

const CLAUDE_FIXUP_HO = `---
id: HO-GOLDEN-CLAUDE-FIXUP
title: "Golden fixture: implement, claude family, with fix-up"
mode: implement
write_scope: ["src/gadgets/"]
base_ref: null
web: false
credentials: []
data_mounts: []
export_mounts: []
read_first: ["README.md"]
fixup_context: "Prior review flagged a missing null-check in the gadget parser."
acceptance:
  - "AC-1: Gadgets parse without throwing on empty input"
validation:
  - "npm test -- gadgets"
status: draft
---

Build the gadget parser described in the design doc.
`;

async function buildPrompt(id: string, content: string, family: 'pi' | 'claude'): Promise<string> {
  const repoRoot = await trackedTempDir('kb-golden-prompt-');
  await mkdir(path.join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(path.join(repoRoot, 'wiki', 'handoffs', `${id}.md`), content, 'utf8');
  const parsed = parseHandoffContent(content, `${id}.md`);
  if (!parsed.ok) throw new Error(`fixture HO markdown failed to parse: ${parsed.message}`);
  const result = await assemblePrompt(parsed.data, repoRoot, { family });
  if (!result.ok) throw new Error(`assemblePrompt failed: ${result.message}`);
  return result.data.text;
}

describe('assemblePrompt — golden implement prompts', () => {
  it('matches the pi, no-fix-up golden byte for byte', async () => {
    const text = await buildPrompt('HO-GOLDEN-PI', PI_HO, 'pi');
    const golden = await readFile(path.join(GOLDEN_DIR, 'implement-pi.txt'), 'utf8');
    expect(text).toBe(golden);
  });

  it('matches the claude, with-fix-up golden byte for byte', async () => {
    const text = await buildPrompt('HO-GOLDEN-CLAUDE-FIXUP', CLAUDE_FIXUP_HO, 'claude');
    const golden = await readFile(path.join(GOLDEN_DIR, 'implement-claude-fixup.txt'), 'utf8');
    expect(text).toBe(golden);
  });

  it("sets assemblePrompt's agentFile to prompt.md's path and sha256, implement mode only", async () => {
    const repoRoot = await trackedTempDir('kb-golden-agentfile-');
    await mkdir(path.join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(path.join(repoRoot, 'wiki', 'handoffs', 'HO-GOLDEN-PI.md'), PI_HO, 'utf8');
    const parsed = parseHandoffContent(PI_HO, 'HO-GOLDEN-PI.md');
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await assemblePrompt(parsed.data, repoRoot, { family: 'pi' });
    if (!result.ok) throw new Error(result.message);

    const raw = await readFile(PROMPT_MD_ABS);
    const expectedSha = createHash('sha256').update(raw).digest('hex');
    expect(result.data.agentFile).toEqual({ path: PROMPT_MD_REL, sha256: expectedSha });
  });
});

// ---------------------------------------------------------------------------
// loadAgentFile — success path and every failure case (step 3). Each case runs
// against a fresh copy of agent-files.ts + its two dependencies (paths.ts,
// errors.ts) under a temp root, because `getKbRoot()` resolves kb's root from
// paths.ts's own module location — the only way to point `loadAgentFile` at a
// fixture tree is to copy the module alongside that tree and import the copy.
// ---------------------------------------------------------------------------

async function freshAgentFilesModule(kbRoot: string): Promise<typeof import('../packages/dispatch-core/src/agent-files.js')> {
  const srcDir = path.join(kbRoot, 'packages', 'dispatch-core', 'src');
  await mkdir(srcDir, { recursive: true });
  for (const file of ['agent-files.ts', 'paths.ts', 'errors.ts']) {
    await cp(path.join(KB_ROOT, 'packages', 'dispatch-core', 'src', file), path.join(srcDir, file));
  }
  return import(path.join(srcDir, 'agent-files.ts'));
}

async function loadFromFixture(prompt: string | undefined): Promise<ReturnType<typeof loadAgentFile>> {
  const kbRoot = await trackedTempDir('kb-agent-file-');
  if (prompt !== undefined) {
    const contractDir = path.join(kbRoot, 'contract', 'agents', 'implement');
    await mkdir(contractDir, { recursive: true });
    await writeFile(path.join(contractDir, 'prompt.md'), prompt, 'utf8');
  }
  const mod = await freshAgentFilesModule(kbRoot);
  return mod.loadAgentFile('implement');
}

describe('loadAgentFile', () => {
  it("loads contract/agents/implement/prompt.md's own path, sha256, and body", async () => {
    const raw = await readFile(PROMPT_MD_ABS);
    const expectedSha = createHash('sha256').update(raw).digest('hex');
    const text = raw.toString('utf8');
    const closing = text.indexOf('\n---\n', 4);
    const expectedBody = text.slice(closing + 5).replace(/\n$/, '');

    const result = await loadAgentFile('implement');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.path).toBe(PROMPT_MD_REL);
    expect(result.data.sha256).toBe(expectedSha);
    expect(result.data.body).toBe(expectedBody);
  });

  it('loads a well-formed fixture copy the same way', async () => {
    const fixture = '---\nname: implement\ndescription: Fixture framing.\n---\nFixture body line one.\n\nLine two.\n';
    const result = await loadFromFixture(fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.body).toBe('Fixture body line one.\n\nLine two.');
    expect(result.data.sha256).toBe(createHash('sha256').update(fixture, 'utf8').digest('hex'));
  });

  it('fails with AGENT_FILE_MISSING, naming the path, when the file is absent', async () => {
    const result = await loadFromFixture(undefined);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_MISSING');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, when the opening "---" is missing', async () => {
    const result = await loadFromFixture('name: implement\ndescription: x\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, when the closing "---" is missing', async () => {
    const result = await loadFromFixture('---\nname: implement\ndescription: x\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, when a CR byte appears anywhere in the file', async () => {
    const result = await loadFromFixture('---\r\nname: implement\ndescription: x\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, when "name" is missing', async () => {
    const result = await loadFromFixture('---\ndescription: x\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, when "name" differs from the requested name', async () => {
    const result = await loadFromFixture('---\nname: other\ndescription: x\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, on a duplicate key', async () => {
    const result = await loadFromFixture('---\nname: implement\ndescription: x\nname: implement\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('fails with AGENT_FILE_INVALID, naming the path, on any key other than name/description', async () => {
    const result = await loadFromFixture('---\nname: implement\ndescription: x\nextra: y\n---\nbody\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AGENT_FILE_INVALID');
    expect(result.message).toContain(PROMPT_MD_REL);
  });

  it('changes both body and sha256 when the fixture file changes by one word', async () => {
    const before = '---\nname: implement\ndescription: Fixture framing.\n---\nFixture body line one.\n';
    const after = '---\nname: implement\ndescription: Fixture framing.\n---\nFixture body line ONE.\n';

    const beforeResult = await loadFromFixture(before);
    const afterResult = await loadFromFixture(after);
    expect(beforeResult.ok).toBe(true);
    expect(afterResult.ok).toBe(true);
    if (!beforeResult.ok || !afterResult.ok) return;

    expect(beforeResult.data.body).not.toBe(afterResult.data.body);
    expect(beforeResult.data.sha256).not.toBe(afterResult.data.sha256);
  });
});

// ---------------------------------------------------------------------------
// One-home test (guideline 28): the framing's text lives only in
// contract/agents/implement/prompt.md — never inside packages/*/src/.
// ---------------------------------------------------------------------------

const FRAGMENTS = ['pre-existing bug inside write_scope', 'conda, mamba, venv, virtualenv', 'dispatch captures and commits'];

async function listSrcFiles(root: string): Promise<string[]> {
  const packagesDir = path.join(root, 'packages');
  const packageNames = await readdir(packagesDir);
  const files: string[] = [];
  for (const pkg of packageNames) {
    const srcDir = path.join(packagesDir, pkg, 'src');
    await collectFiles(srcDir, files);
  }
  return files;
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

async function findFragmentHits(root: string): Promise<string[]> {
  const files = await listSrcFiles(root);
  const hits: string[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    if (FRAGMENTS.some((fragment) => text.includes(fragment))) {
      hits.push(file);
    }
  }
  return hits;
}

describe("prompt.md's framing text lives in exactly one home (guideline 28)", () => {
  for (const fragment of FRAGMENTS) {
    it(`fragment ${JSON.stringify(fragment)} is under 40 chars`, () => {
      expect(fragment.length).toBeLessThan(40);
    });
  }

  it('each fragment appears in contract/agents/implement/prompt.md', async () => {
    const promptText = await readFile(PROMPT_MD_ABS, 'utf8');
    for (const fragment of FRAGMENTS) {
      expect(promptText).toContain(fragment);
    }
  });

  it('no fragment is found anywhere under packages/*/src/ today', async () => {
    const hits = await findFragmentHits(KB_ROOT);
    expect(hits).toEqual([]);
  });

  it('the same check finds a fragment planted into a temp copy of assemble.ts (proves the check bites)', async () => {
    const tempRoot = await trackedTempDir('kb-one-home-');
    await cp(path.join(KB_ROOT, 'packages'), path.join(tempRoot, 'packages'), { recursive: true });

    const assemblePath = path.join(tempRoot, 'packages', 'dispatch-core', 'src', 'assemble.ts');
    const original = await readFile(assemblePath, 'utf8');
    await writeFile(assemblePath, `${original}\n// planted: ${FRAGMENTS[0]}\n`, 'utf8');

    const hits = await findFragmentHits(tempRoot);
    expect(hits).toEqual([assemblePath]);
  });
});

// ---------------------------------------------------------------------------
// AGENTS.md lists contract/agents/
// ---------------------------------------------------------------------------

describe('AGENTS.md', () => {
  it('lists contract/agents/ in the monorepo layout', async () => {
    const text = await readFile(path.join(KB_ROOT, 'AGENTS.md'), 'utf8');
    expect(text).toContain('contract/agents/');
  });
});

// ---------------------------------------------------------------------------
// sync-contract does not ship contract/agents/ into a consuming repo
// ---------------------------------------------------------------------------

async function planningRepo(repo: string): Promise<TmpRepo> {
  const tmp = createTmpDir();
  const bootstrapped = await bootstrap({ dir: tmp.dir, repo });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.message}`);
  const init = initPlanning({ dir: tmp.dir });
  if (!init.ok) throw new Error(`initPlanning failed: ${init.message}`);
  return tmp;
}

async function findDirsNamed(root: string, name: string): Promise<string[]> {
  const hits: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === name) hits.push(full);
      await walk(full);
    }
  }
  await walk(root);
  return hits;
}

async function listAllFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  await collectFiles(root, files);
  return files;
}

describe('sync-contract does not ship contract/agents/', () => {
  it('leaves the target with no "agents" folder and no file matching prompt.md\'s sha256', async () => {
    const tmp = await planningRepo('test/agent-files-sync');
    try {
      const result = await sync({ dir: tmp.dir });
      expect(result.ok).toBe(true);

      const agentsDirs = await findDirsNamed(tmp.dir, 'agents');
      expect(agentsDirs).toEqual([]);

      const promptSha = createHash('sha256').update(await readFile(PROMPT_MD_ABS)).digest('hex');
      const files = await listAllFiles(tmp.dir);
      for (const file of files) {
        const sha = createHash('sha256').update(await readFile(file)).digest('hex');
        expect(sha).not.toBe(promptSha);
      }
    } finally {
      tmp.cleanup();
    }
  });
});

describe('no wiki record id or slice reference in these test files', () => {
  it('finds no record id in tests/agent-files.test.ts, nor in a tests/dispatch.test.ts line mentioning agent_file/agent file/agent framing', async () => {
    const idPattern = /\b(?:WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d{4}\b/;
    const agentFilePattern = /agent_file|agent file|agent framing/i;

    const selfPath = path.join(__dirname, 'agent-files.test.ts');
    const dispatchPath = path.join(__dirname, 'dispatch.test.ts');

    const selfLines = (await readFile(selfPath, 'utf8')).split('\n');
    const dispatchLines = (await readFile(dispatchPath, 'utf8')).split('\n');

    const offenders: string[] = [];
    selfLines.forEach((line, i) => {
      if (idPattern.test(line)) offenders.push(`agent-files.test.ts:${i + 1}: ${line}`);
    });
    dispatchLines.forEach((line, i) => {
      if (agentFilePattern.test(line) && idPattern.test(line)) {
        offenders.push(`dispatch.test.ts:${i + 1}: ${line}`);
      }
    });

    expect(offenders).toEqual([]);
  });
});
