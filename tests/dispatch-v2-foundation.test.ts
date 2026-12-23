/**
 * PLN-0004 S0 Wave 1 — foundation module tests.
 *
 * Covers the five new dispatch v2 skeleton modules (ho.ts, admission.ts,
 * model-registry.ts, assemble.ts, adapters/pi.ts). These modules live alongside
 * the v1 dispatch-core files and are not yet wired into src/index.ts or the CLI —
 * that integration is wave 3. No personal/absolute paths appear in fixtures
 * (WK-0043 rule); all filesystem tests use temp dirs.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseHandoff, parseHandoffContent, type Handoff } from '../packages/dispatch-core/src/ho.js';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { getDefaultRegistry, resolveModel } from '../packages/dispatch-core/src/model-registry.js';
import { assemblePrompt } from '../packages/dispatch-core/src/assemble.js';
import { buildInvocation, buildModelsJson, parsePiOutput } from '../packages/dispatch-core/src/adapters/pi.js';
import { SLICE_ID, slicesSection } from './helpers/slice-fixture.js';
import { extractRecoveryBlock, validateRecoveryPayload } from '../packages/dispatch-core/src/recovery-block.js';

// ---------------------------------------------------------------------------
// Frozen HO drafts — verbatim from wiki/plans/PLN-0004/execution/s0-rulings.md
// ---------------------------------------------------------------------------

const HO_0002_CONTENT = `---
id: HO-0002
title: Add a slugify utility with node:test coverage
mode: implement
write_scope: ["src/", "test/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: slugify('Hello, World!') returns 'hello-world'"
  - "AC-2: consecutive non-alphanumerics collapse to one hyphen; leading/trailing hyphens stripped"
  - "AC-3: \`node --test test/\` passes, covering AC-1, AC-2, empty string, and unicode input"
validation: ["node --test test/"]
status: draft
---

## Context
test_kb is a minimal knowledge-base repo with no build system. You are adding its
first utility module. Node 22 is available; there is no package.json and you must
not create one — use ES modules and the built-in node:test runner only.

## Relevant files
- README.md — repo purpose (read only)

## Task
1. Create \`src/slugify.mjs\` exporting \`slugify(input)\`: lowercase the input,
   strip diacritics (NFD normalize, drop combining marks), replace every run of
   non-alphanumeric characters with a single hyphen, trim leading/trailing hyphens.
   Non-string input throws TypeError.
2. Create \`test/slugify.test.mjs\` using node:test + node:assert covering the
   acceptance criteria above.
3. Run \`node --test test/\` until green.

## Constraints
- Touch only \`src/\` and \`test/\`. No package.json, no dependencies, no config files.
- Decision space: none granted (rev-5 framing) — implement exactly the specified behavior;
  a missing decision is a \`blocked\` exit naming what you need, not a judgment call.
`;

const HO_0003_CONTENT = `---
id: HO-0003
title: Add a formatBytes utility with node:test coverage
mode: implement
write_scope: ["src/", "test/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: formatBytes(0) returns '0 B'"
  - "AC-2: formatBytes(1536) returns '1.5 KB' — binary units (1 KB = 1024 B), one decimal, trailing .0 dropped"
  - "AC-3: units scale B → KB → MB → GB → TB; negative or non-finite input throws RangeError"
  - "AC-4: \`node --test test/\` passes covering AC-1..AC-3"
validation: ["node --test test/"]
status: draft
---

## Context
test_kb is a minimal knowledge-base repo with no build system. Node 22 is available;
there is no package.json and you must not create one — use ES modules and the built-in
node:test runner only. A sibling module src/slugify.mjs may or may not exist on your
base; do not touch it.

## Relevant files
- README.md — repo purpose (read only)

## Task
1. Create \`src/format-bytes.mjs\` exporting \`formatBytes(n)\`: binary-unit formatting
   (1 KB = 1024 B), one decimal place with trailing \`.0\` dropped, units B/KB/MB/GB/TB,
   "0 B" for zero. Throw RangeError for negative or non-finite numbers; TypeError for
   non-number input.
2. Create \`test/format-bytes.test.mjs\` using node:test + node:assert covering the
   acceptance criteria above.
3. Run \`node --test test/\` until green.

## Constraints
- Touch only \`src/\` and \`test/\`. No package.json, no dependencies, no config files.
- Decision space: none granted (rev-5 framing) — implement exactly the specified behavior;
  a missing decision is a \`blocked\` exit naming what you need, not a judgment call.
`;

function makeHandoff(overrides: Partial<Handoff> = {}): Handoff {
  return {
    id: 'HO-0002',
    title: 'Add a slugify utility with node:test coverage',
    mode: 'implement',
    write_scope: ['src/', 'test/'],
    base_ref: null,
    web: false,
    credentials: [],
    data_mounts: [],
    export_mounts: [],
    runtime_envs: [],
    read_first: ['README.md'],
    vars: [],
    acceptance: ['AC-1: example'],
    validation: ['node --test test/'],
    status: 'draft',
    // WK-0116: resolves via the wiki/issues + wiki/initiatives fixtures written in beforeEach.
    work_item: 'WK-9001',
    slice: SLICE_ID,
    ...overrides,
  };
}

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// ho.ts
// ---------------------------------------------------------------------------

describe('ho.ts — §5 HO frontmatter parsing', () => {
  it('parses valid HO-0002 frontmatter', () => {
    const result = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.id).toBe('HO-0002');
    expect(result.data.title).toBe('Add a slugify utility with node:test coverage');
    expect(result.data.mode).toBe('implement');
    expect(result.data.write_scope).toEqual(['src/', 'test/']);
    expect(result.data.base_ref).toBeNull();
    expect(result.data.web).toBe(false);
    expect(result.data.credentials).toEqual([]);
    expect(result.data.data_mounts).toEqual([]);
    expect(result.data.read_first).toEqual(['README.md']);
    expect(result.data.acceptance).toEqual([
      "AC-1: slugify('Hello, World!') returns 'hello-world'",
      'AC-2: consecutive non-alphanumerics collapse to one hyphen; leading/trailing hyphens stripped',
      'AC-3: `node --test test/` passes, covering AC-1, AC-2, empty string, and unicode input',
    ]);
    expect(result.data.validation).toEqual(['node --test test/']);
    expect(result.data.status).toBe('draft');
  });

  it('parses valid HO-0003 frontmatter', () => {
    const result = parseHandoffContent(HO_0003_CONTENT, 'HO-0003.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.id).toBe('HO-0003');
    expect(result.data.title).toBe('Add a formatBytes utility with node:test coverage');
    expect(result.data.mode).toBe('implement');
    expect(result.data.acceptance).toHaveLength(4);
    expect(result.data.acceptance[1]).toBe(
      "AC-2: formatBytes(1536) returns '1.5 KB' — binary units (1 KB = 1024 B), one decimal, trailing .0 dropped",
    );
    expect(result.data.validation).toEqual(['node --test test/']);
  });

  it('rejects a handoff missing a required field (no title)', () => {
    const content = HO_0002_CONTENT.replace(/^title:.*$/m, '');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('title');
  });

  it('parses mode: redteam (ho.ts validates schema only; mode-execution support is gated in admission/pipeline as of S4)', () => {
    const content = HO_0002_CONTENT.replace('mode: implement', 'mode: redteam');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.mode).toBe('redteam');
  });

  // Why: WK-0270 Specification 3 — a derived review's initiative/area/work_item come from
  // the head implement HO; deriveReview can only copy area/initiative once ho.ts parses them.
  it('parses area and initiative as optional strings', () => {
    const content = HO_0002_CONTENT.replace('base_ref: null', 'base_ref: null\narea: dispatch\ninitiative: IN-0007');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.area).toBe('dispatch');
    expect(result.data.initiative).toBe('IN-0007');
  });

  it('leaves area and initiative undefined when absent', () => {
    const result = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.area).toBeUndefined();
    expect(result.data.initiative).toBeUndefined();
  });

  it('rejects an id/filename mismatch', () => {
    const result = parseHandoffContent(HO_0002_CONTENT, 'HO-0003.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('HO-0002');
    expect(result.message).toContain('HO-0003');
  });

  it('reads and parses a handoff file from disk via parseHandoff', async () => {
    const dir = await createTempDir('kb-ho-parse-');
    try {
      const filePath = join(dir, 'HO-0002.md');
      await writeFile(filePath, HO_0002_CONTENT, 'utf8');

      const result = await parseHandoff(filePath);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.id).toBe('HO-0002');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// admission.ts
// ---------------------------------------------------------------------------

describe('admission.ts — S0 admission checks', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await createTempDir('kb-admission-');
    execFileSync('git', ['init'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });
    await writeFile(join(repoRoot, 'README.md'), 'test repo\n', 'utf8');
    // WK-0116: makeHandoff()'s default work_item must resolve to a real initiative
    // for the full-admission-success test below to reach baseSha resolution.
    await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'issues', 'WK-9001.md'),
      `---\nid: "WK-9001"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9001\n---\n\n# WK-9001: Fixture\n\n${slicesSection()}`,
      'utf8',
    );
    await mkdir(join(repoRoot, 'wiki', 'initiatives'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'initiatives', 'IN-9001.md'),
      '---\nid: "IN-9001"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9001: Fixture\n',
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoRoot });
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('admits a clean repo and resolves baseSha to current HEAD', async () => {
    const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();

    const result = await checkAdmission(makeHandoff({ base_sha: expectedSha }), repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.repoRoot).toBe(repoRoot);
    expect(result.data.baseSha).toBe(expectedSha);
    expect(result.data.handoff.id).toBe('HO-0002');
  });

  it('refuses a dirty repo with DIRTY_REPO, listing the offending paths', async () => {
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    const dirtyFile = join(repoRoot, 'src', 'dummy.txt');
    await writeFile(dirtyFile, 'committed\n', 'utf8');
    execFileSync('git', ['add', 'src/dummy.txt'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add src/dummy.txt'], { cwd: repoRoot });
    await writeFile(dirtyFile, 'modified without committing\n', 'utf8');

    const result = await checkAdmission(makeHandoff(), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: expect.arrayContaining([expect.stringContaining('src/dummy.txt')]) });
    expect(result.message).toContain('src/dummy.txt');
    expect(result.message).toContain('write_scope');
    expect(result.message).toContain('Uncommitted files outside write_scope do not block a dispatch.');
  });

  // Why: the dirty scan covers the handoff's own write_scope only; a session's edits elsewhere must not block it.
  it('admits an implement handoff when the only dirty file is OUTSIDE its write_scope', async () => {
    await mkdir(join(repoRoot, 'docs'), { recursive: true });
    const dirtyFile = join(repoRoot, 'docs', 'elsewhere.txt');
    await writeFile(dirtyFile, 'committed\n', 'utf8');
    execFileSync('git', ['add', 'docs/elsewhere.txt'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add docs/elsewhere.txt'], { cwd: repoRoot });
    const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    await writeFile(dirtyFile, 'modified without committing\n', 'utf8');

    const result = await checkAdmission(makeHandoff({ base_sha: expectedSha }), repoRoot);
    expect(result.ok).toBe(true);
  });

  it('refuses an implement handoff with an empty write_scope', async () => {
    const result = await checkAdmission(makeHandoff({ write_scope: [] }), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_WRITE_SCOPE');
  });

  it('admits an advisory handoff (empty write_scope) with a dirty file OUTSIDE any declared path — WK-0272: the scan must not widen to the whole repo', async () => {
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    const dirtyFile = join(repoRoot, 'src', 'unrelated.txt');
    await writeFile(dirtyFile, 'committed\n', 'utf8');
    execFileSync('git', ['add', 'src/unrelated.txt'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add src/unrelated.txt'], { cwd: repoRoot });
    const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    await writeFile(dirtyFile, 'modified without committing\n', 'utf8');

    const result = await checkAdmission(
      makeHandoff({ mode: 'code_review', write_scope: [], validation: ['review only'], base_sha: expectedSha }),
      repoRoot,
    );
    expect(result.ok).toBe(true);
  });

  it('admits a chained HO whose read_first file exists only on the base branch — WK-0258: the check must use the base_ref tree', async () => {
    const defaultBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot }).toString().trim();
    execFileSync('git', ['checkout', '-b', 'dispatch/HO-0001'], { cwd: repoRoot });
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    await writeFile(join(repoRoot, 'src', 'branch-only.ts'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'branch-only file'], { cwd: repoRoot });
    const branchSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    execFileSync('git', ['checkout', defaultBranch], { cwd: repoRoot });

    const result = await checkAdmission(
      makeHandoff({
        mode: 'code_review',
        write_scope: [],
        validation: ['review only'],
        base_ref: 'dispatch/HO-0001',
        base_sha: branchSha,
        read_first: ['src/branch-only.ts'],
      }),
      repoRoot,
    );
    expect(result.ok).toBe(true);
  });

  it('refuses a chained HO whose read_first file exists only on main (absent from the base_ref tree), naming the evidence channel — WK-0258 / DEC-0047 A3.4', async () => {
    execFileSync('git', ['branch', 'dispatch/HO-0001'], { cwd: repoRoot });
    const branchSha = execFileSync('git', ['rev-parse', 'dispatch/HO-0001'], { cwd: repoRoot }).toString().trim();
    await writeFile(join(repoRoot, 'main-only.md'), 'committed to main after the branch was cut\n', 'utf8');
    execFileSync('git', ['add', 'main-only.md'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'main-only file'], { cwd: repoRoot });

    const result = await checkAdmission(
      makeHandoff({
        mode: 'code_review',
        write_scope: [],
        validation: ['review only'],
        base_ref: 'dispatch/HO-0001',
        base_sha: branchSha,
        read_first: ['main-only.md'],
      }),
      repoRoot,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MISSING_READ_FIRST');
    expect(result.message).toContain('base_ref tree');
    expect(result.message).toContain('evidence channel');
  });

  it('still refuses an implement handoff whose dirty file is inside write_scope', async () => {
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    const dirtyFile = join(repoRoot, 'src', 'in-scope.txt');
    await writeFile(dirtyFile, 'committed\n', 'utf8');
    execFileSync('git', ['add', 'src/in-scope.txt'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add src/in-scope.txt'], { cwd: repoRoot });
    await writeFile(dirtyFile, 'modified without committing\n', 'utf8');

    const result = await checkAdmission(makeHandoff(), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DIRTY_REPO');
  });
});

// ---------------------------------------------------------------------------
// model-registry.ts
// ---------------------------------------------------------------------------

describe('model-registry.ts — S0 seed registry', () => {
  it('ships exactly two entries by default', () => {
    const registry = getDefaultRegistry();
    expect(Object.keys(registry.models)).toHaveLength(2);
    expect(Object.keys(registry.models).sort()).toEqual(['deepseek', 'qwen3:8b']);
  });

  it('resolves the deepseek (OpenRouter) entry', () => {
    const result = resolveModel(getDefaultRegistry(), 'deepseek');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.provider).toBe('openrouter');
    expect(result.data.modelId).toBe('deepseek/deepseek-v4-flash-0731');
    expect(result.data.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(result.data.api).toBe('openai-completions');
    expect(result.data.apiKeyEnv).toBe('OPENROUTER_API_KEY');
    expect(result.data.contextWindow).toBe(131072);
    expect(result.data.maxTokens).toBe(8192);
    expect(result.data.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('resolves the qwen3:8b (Ollama) entry with local-model compat flags', () => {
    const result = resolveModel(getDefaultRegistry(), 'qwen3:8b');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.provider).toBe('ollama');
    expect(result.data.baseUrl).toBe('http://localhost:11434/v1');
    expect(result.data.apiKeyEnv).toBeNull();
    expect(result.data.compat).toEqual({ supportsDeveloperRole: false, supportsReasoningEffort: false });
  });

  it('fails to resolve an unknown alias with MODEL_NOT_FOUND', () => {
    const result = resolveModel(getDefaultRegistry(), 'nonexistent');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(result.message).toContain('nonexistent');
  });
});

// ---------------------------------------------------------------------------
// assemble.ts
// ---------------------------------------------------------------------------

describe('assemble.ts — mechanical prompt assembly', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await createTempDir('kb-assemble-');
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), HO_0002_CONTENT, 'utf8');
    await writeFile(join(repoRoot, 'README.md'), 'test_kb is a minimal knowledge-base repo.\n', 'utf8');
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('assembles a prompt containing the title, ACs, validation, read_first pointer, and framing — no inlined file content (DEC-0039)', async () => {
    const parsed = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { text } = result.data;
    expect(text).toContain('You are a coding agent executing a handoff task.');
    expect(text).toContain('NO unratified decisions to make outside the decision space granted');
    expect(text).toContain('## Task: Add a slugify utility with node:test coverage');
    expect(text).toContain('### Write Scope');
    expect(text).toContain('You may ONLY create, modify or delete files under these paths:');
    expect(text).toContain(
      'An entry that ends with `/` is a directory: under it you may create, edit, delete, rename and ' +
        'move files. Delete and move with plain `rm` and `mv`, never `git rm` or `git mv` (`.git` is ' +
        'read-only). Any other entry is one file: edit it in place; you cannot delete, rename or move it. ' +
        'If your task needs a file deleted, renamed or moved that no directory entry covers, stop at once, ' +
        'change nothing more, and report `scope_insufficient`, naming the file.',
    );
    expect(text).toContain('- src/');
    expect(text).toContain('- test/');
    expect(text).toContain("- AC-1: slugify('Hello, World!') returns 'hello-world'");
    expect(text).toContain('- node --test test/');
    expect(text).toContain('- README.md');
    expect(text).not.toContain('<file path=');
    expect(text).not.toContain('test_kb is a minimal knowledge-base repo.');
    expect(text).toContain('If you stop unfinished, end your final message naming the missing or contradictory fact of the assignment that stopped you.');
    expect(result.data.tokenEstimate).toBeGreaterThan(0);
  });

  it('emits a read_first pointer for a nonexistent file rather than reading its content (DEC-0039)', async () => {
    const parsed = parseHandoffContent(
      HO_0002_CONTENT.replace('read_first: ["README.md"]', 'read_first: ["MISSING.md"]'),
      'HO-0002.md',
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).toContain('- MISSING.md');
    expect(result.data.text).not.toContain('<file path=');
  });

  it('never emits the <file path= content-block marker in any assembled prompt (structural guarantee, DEC-0039)', async () => {
    const parsed = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).not.toContain('<file path=');
  });

  it('fails with ASSEMBLE_FAILED when the HO markdown itself cannot be read', async () => {
    const parsed = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const emptyRoot = await createTempDir('kb-assemble-missing-');
    try {
      const result = await assemblePrompt(parsed.data, emptyRoot);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ASSEMBLE_FAILED');
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  });

  // Why: WK-0270 Specification 6 — the code_review framing is fixed text pointing at the
  // Objective's `Range under review:` line, with the single-commit diff as the default when
  // an HO (derived or hand-authored) names no such line; this HO's body carries no such line.
  it('code_review framing names the Range under review line, with git diff HEAD~1 HEAD as the default', async () => {
    const content = HO_0002_CONTENT.replace('mode: implement', 'mode: code_review').replace(
      'base_ref: null',
      'base_ref: dispatch/HO-9000',
    );
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), content, 'utf8');
    const parsed = parseHandoffContent(content, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).toContain('`dispatch/HO-9000`');
    expect(result.data.text).toContain("Objective's `Range under review:` line");
    expect(result.data.text).toContain('the default is `git diff HEAD~1 HEAD`');
  });

  // Why: the rule set moved to the reviewer's reading list, so a code_review HO (derived or
  // hand-authored) is told to check the acceptance criteria and the rules written in the docs of
  // that list, naming no fixed rules file, and to name the rule in each finding that cites one.
  it("code_review framing tells the reviewer to check the acceptance criteria and the rules of its reading list, naming the rule in each finding, and names no fixed rules file", async () => {
    const content = HO_0002_CONTENT.replace('mode: implement', 'mode: code_review');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), content, 'utf8');
    const parsed = parseHandoffContent(content, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).toContain('the acceptance criteria below and the rules written in the docs of');
    expect(result.data.text).toContain('your reading list');
    expect(result.data.text).toContain('name the specific rule in each finding');
    expect(result.data.text).not.toContain('docs/engineering_guidelines.md');
    expect(result.data.text).not.toContain('AGENTS.md');
  });

  // Why: WK-0270 Specification 6 scopes the range/rules framing to code_review only — no other
  // mode's assembled prompt gains either line.
  it('does not add the Range under review or reading-list rules line to other modes', async () => {
    const parsed = parseHandoffContent(HO_0002_CONTENT, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).not.toContain('Range under review');
    expect(result.data.text).not.toContain('rules written in the docs of');
  });

  // Why: HO-0258 F1 — `assemblePrompt` renders `## Framing` (sections[1]) before `### Context`
  // (sections[3], which embeds the Objective), so the Range line sits below the framing, never
  // above it. The framing must not claim a direction that contradicts that section order.
  it('code_review framing does not claim the Range under review line is above the framing (HO-0258 F1)', async () => {
    const content = HO_0002_CONTENT.replace('mode: implement', 'mode: code_review');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), content, 'utf8');
    const parsed = parseHandoffContent(content, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).not.toContain('line above');
    expect(result.data.text).toContain("Objective's `Range under review:` line");
  });

  // Why: code_review mode excludes the Write Scope section entirely, so its delete/move guidance never appears.
  it('code_review prompt does not contain the write-scope delete/move guidance', async () => {
    const content = HO_0002_CONTENT.replace('mode: implement', 'mode: code_review');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), content, 'utf8');
    const parsed = parseHandoffContent(content, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await assemblePrompt(parsed.data, repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.text).not.toContain('never `git rm` or `git mv`');
  });
});

// ---------------------------------------------------------------------------
// adapters/pi.ts
// ---------------------------------------------------------------------------

describe('adapters/pi.ts — facts-only Pi adapter', () => {
  it('buildInvocation produces the documented argv/env/cwd shape', () => {
    const model = {
      provider: 'openrouter',
      modelId: 'deepseek/deepseek-v4-flash-0731',
      displayName: 'DeepSeek V4 Flash (OpenRouter)',
      baseUrl: 'https://openrouter.ai/api/v1',
      api: 'openai-completions',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      contextWindow: 131072,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const invocation = buildInvocation('/tmp/run/prompt.txt', model, '/tmp/run/clone', '/tmp/run/worker-dir');

    expect(invocation.cmd).toBe('pi');
    expect(invocation.args).toEqual([
      '-p',
      '--mode',
      'json',
      '--model',
      'openrouter/deepseek/deepseek-v4-flash-0731',
      '--no-session',
      '--approve',
      '--',
      '@/tmp/run/prompt.txt',
    ]);
    expect(invocation.env).toEqual({
      PI_CODING_AGENT_DIR: '/tmp/run/worker-dir',
      PI_OFFLINE: '1',
      OPENROUTER_API_KEY: '$OPENROUTER_API_KEY',
    });
    expect(invocation.cwd).toBe('/tmp/run/clone');
    expect(JSON.parse(invocation.modelsJsonContent)).toEqual(buildModelsJson(model));
  });

  it('buildInvocation omits the api-key env var for keyless (Ollama) models', () => {
    const model = {
      provider: 'ollama',
      modelId: 'qwen3:8b',
      displayName: 'Qwen3 8B (Ollama)',
      baseUrl: 'http://{{WIN_HOST}}:11434/v1',
      api: 'openai-completions',
      apiKeyEnv: null,
      contextWindow: 32768,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    };

    const invocation = buildInvocation('/tmp/run/prompt.txt', model, '/tmp/run/clone', '/tmp/run/worker-dir');
    expect(invocation.env).toEqual({ PI_CODING_AGENT_DIR: '/tmp/run/worker-dir', PI_OFFLINE: '1' });
    expect(invocation.args).toContain('ollama/qwen3:8b');
  });

  it('buildModelsJson produces the Pi provider/model config shape', () => {
    const registry = getDefaultRegistry();
    const deepseek = registry.models.deepseek!;
    const qwen = registry.models['qwen3:8b']!;

    expect(buildModelsJson(deepseek)).toEqual({
      providers: {
        openrouter: {
          baseUrl: 'https://openrouter.ai/api/v1',
          api: 'openai-completions',
          apiKey: '$OPENROUTER_API_KEY',
          models: [
            {
              id: 'deepseek/deepseek-v4-flash-0731',
              contextWindow: 131072,
              maxTokens: 8192,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    });

    expect(buildModelsJson(qwen)).toEqual({
      providers: {
        ollama: {
          baseUrl: 'http://localhost:11434/v1',
          api: 'openai-completions',
          apiKey: 'placeholder',
          models: [
            {
              id: 'qwen3:8b',
              contextWindow: 32768,
              maxTokens: 8192,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
          compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        },
      },
    });
  });

  it('buildModelsJson includes samplingParams when requestParams is provided', () => {
    const registry = getDefaultRegistry();
    const deepseek = registry.models.deepseek!;
    const requestParams = { provider: { only: ['DeepInfra'], data_collection: 'deny' } };

    const result = buildModelsJson(deepseek, requestParams);
    expect(result.providers.openrouter.models[0].samplingParams).toEqual(requestParams);
  });

  it('buildModelsJson omits samplingParams when requestParams is absent', () => {
    const registry = getDefaultRegistry();
    const deepseek = registry.models.deepseek!;

    const result = buildModelsJson(deepseek);
    expect(result.providers.openrouter.models[0]).not.toHaveProperty('samplingParams');
  });

  it('parsePiOutput sums usage across message_end events and defaults to completed', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', usage: { totalTokens: 50, cost: { total: 0.0005 } } },
      }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', usage: { totalTokens: 75, cost: { total: 0.0007 } } },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('completed');
    expect(result.data.usage.totalTokens).toBe(125);
    // parsePiOutput no longer sums the stream's own usage.cost — Pi's one
    // billed-cost source is the forwarder's provider-usage tap (pipeline.ts).
    expect(result.data.usage).not.toHaveProperty('costUsd');
  });

  it('parsePiOutput detects a stopReason:"error" event and reports outcome error', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', usage: { totalTokens: 10, cost: { total: 0.0001 } } },
      }),
      JSON.stringify({ type: 'turn_end', stopReason: 'error' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('error');
    expect(result.data.stopReason).toBe('error');
  });

  it('parsePiOutput returns failed/all_attempts_errored when every retry exhausts with an error', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({ type: 'message_end', stopReason: 'error', errorMessage: 'Connection error.' }),
      JSON.stringify({ type: 'auto_retry_start', attempt: 1, delay: 2000 }),
      JSON.stringify({ type: 'message_end', stopReason: 'error', errorMessage: 'Connection error.' }),
      JSON.stringify({ type: 'auto_retry_start', attempt: 2, delay: 2000 }),
      JSON.stringify({ type: 'message_end', stopReason: 'error', errorMessage: 'Connection error.' }),
      JSON.stringify({ type: 'auto_retry_start', attempt: 3, delay: 2000 }),
      JSON.stringify({ type: 'message_end', stopReason: 'error', errorMessage: 'Connection error.' }),
      JSON.stringify({ type: 'auto_retry_end', success: false, attempt: 3, finalError: 'Connection error.' }),
      JSON.stringify({ type: 'agent_settled' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('all_attempts_errored');
    expect(result.data.usage.totalTokens).toBe(0);
    expect(result.data.hasAgentEnd).toBe(false);
  });

  it('tolerates stray non-JSON lines but fails when nothing parses at all', () => {
    const tolerant = parsePiOutput('not json\n{"type":"agent_end"}\n');
    expect(tolerant.ok).toBe(true);

    const failing = parsePiOutput('this is not json at all\nneither is this');
    expect(failing.ok).toBe(false);
    if (!failing.ok) {
      expect(failing.error).toBe('ADAPTER_FAILED');
    }
  });

  it('parsePiOutput returns failed/empty_stream on empty input', () => {
    const result = parsePiOutput('');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('empty_stream');
    expect(result.data.hasAgentEnd).toBe(false);
    expect(result.data.usage.totalTokens).toBe(0);
  });

  it('parsePiOutput returns failed/truncated_stream when no agent_end is present', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', usage: { totalTokens: 30, cost: { total: 0.0003 } } },
      }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('truncated_stream');
    expect(result.data.hasAgentEnd).toBe(false);
  });

  // -------------------------------------------------------------------------
  // parsePiOutput — accumulatedText / lastAssistantText (WK-0092/WK-0093:
  // text rides on assistant `message_end.message.content` blocks — Pi never
  // emits a top-level `text_delta` event, so the prior delta/buffer
  // implementation these tests exercised was dead code since S0. Event
  // shapes below (role, content array, block `type`s) are the real shape
  // verified against a captured pi-output.log — see the golden fixture
  // describe block further down for the real-capture proof, and
  // tests/dispatch-v2-s6a.test.ts's own extraction-mechanics coverage. S6a
  // W4 moved review-verdict parsing off these fields entirely, onto the
  // terminal `kb-dispatch-recovery.v1` fenced JSON block (recovery-block.ts's
  // extraction/validation, read directly by pipeline.ts) — accumulatedText
  // remains for whole-transcript narrative/debugging; lastAssistantText is
  // DEC-0010's diagnosis-channel source, embedded verbatim as the response
  // doc's `## Worker Report` section (capture.ts).
  // -------------------------------------------------------------------------

  it('parsePiOutput isolates lastAssistantText to only the final assistant message, while accumulatedText spans both turns and excludes thinking/toolCall/toolResult content', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      // Turn 1: thinking + narration text + a tool call, in one message_end.
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me plan my approach.' },
            { type: 'text', text: 'Let me look at the diff first.\n' },
            { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'git diff' } },
          ],
          usage: { totalTokens: 40, cost: { total: 0.0004 } },
        },
      }),
      JSON.stringify({ type: 'turn_end', stopReason: 'tool_calls' }),
      // The tool result message_end — must not contaminate either field.
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'diff --git a/foo b/foo' }],
          isError: false,
        },
      }),
      // Turn 2: the final reply — the only text lastAssistantText should carry.
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '---\noutcome: pass\n---\nLooks good.' }],
          usage: { totalTokens: 15, cost: { total: 0.0001 } },
        },
      }),
      JSON.stringify({ type: 'turn_end', stopReason: 'end_turn' }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.accumulatedText).toBe('Let me look at the diff first.\n---\noutcome: pass\n---\nLooks good.');
    expect(result.data.lastAssistantText).toBe('---\noutcome: pass\n---\nLooks good.');
    expect(result.data.usage.totalTokens).toBe(55);
  });

  it('parsePiOutput lastAssistantText equals accumulatedText when the stream carries only one assistant message_end', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'All done, nothing needed.' }],
          usage: { totalTokens: 5, cost: { total: 0.00005 } },
        },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.lastAssistantText).toBe('All done, nothing needed.');
    expect(result.data.lastAssistantText).toBe(result.data.accumulatedText);
  });

  it('parsePiOutput does not recover partial text from a truncated stream (WK-0092 accepted trade-off: no message_end for the final message means no text, not a stray thinking/message_update fragment)', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'First message, complete.' }],
          usage: { totalTokens: 10, cost: { total: 0.0001 } },
        },
      }),
      // Second message starts streaming (real Pi shape: deltas nest under
      // message_update.assistantMessageEvent) but the connection drops
      // before its own message_end — this adapter does not read
      // message_update at all, so nothing from the in-flight second message
      // is recovered.
      JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Second message, cut off mid' },
      }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.lastAssistantText).toBe('First message, complete.');
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('truncated_stream');
  });

  it('parsePiOutput returns lastAssistantText: "" on empty input, alongside the existing empty_stream fields', () => {
    const result = parsePiOutput('');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.lastAssistantText).toBe('');
  });

  it('parsePiOutput defensively returns "" text for an assistant message_end whose message has no content array', () => {
    const lines = [
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', usage: { totalTokens: 50, cost: { total: 0.0005 } } },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(lines);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.accumulatedText).toBe('');
    expect(result.data.lastAssistantText).toBe('');
    expect(result.data.usage.totalTokens).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// adapters/pi.ts — golden fixture (WK-0092/WK-0093, DEC-0009): a real,
// unedited capture (9 verbatim events selected from a 1770-line pi-output.log
// — HO-0008 RUN-ddccbe46, a multi-turn deepseek code_review dispatch) proves
// the parser against Pi's actual event shape, not an invented one. See
// tests/fixtures/pi-output-code-review.jsonl.
// ---------------------------------------------------------------------------

describe('adapters/pi.ts — golden fixture (real captured pi-output.log)', () => {
  const fixturePath = join(process.cwd(), 'tests', 'fixtures', 'pi-output-code-review.jsonl');
  const fixtureContent = readFileSync(fixturePath, 'utf8');

  it("extracts a non-empty lastAssistantText containing the final message's structured review header, and excludes thinking/toolCall content", () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.lastAssistantText.length).toBeGreaterThan(0);
    expect(result.data.lastAssistantText).toContain('## Review:');
    expect(result.data.lastAssistantText).toContain('outcome: changes-requested');
    // The final message_end's own thinking block (same message, different
    // content-block type) must not leak into the extracted text.
    expect(result.data.lastAssistantText).not.toContain('Confirmed: `node:test` does NOT export');
    // Extraction, not raw passthrough — the raw JSON event wrapper never
    // appears in the extracted prose.
    expect(result.data.lastAssistantText).not.toContain('"type":"message_end"');
  });

  it('accumulatedText contains text from all assistant message_end events and excludes user/toolResult content', () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.accumulatedText.length).toBeGreaterThan(0);
    // This fixture's only text-bearing assistant message_end is the final
    // one (the earlier assistant message_end in the fixture carries
    // thinking + toolCall blocks only, no text block — the real capture's
    // actual shape) — so accumulatedText and lastAssistantText coincide
    // here; both must still exclude the user prompt and the toolResult
    // command output that sit between them in the stream.
    expect(result.data.accumulatedText).toBe(result.data.lastAssistantText);
    expect(result.data.accumulatedText).not.toContain('You are a code reviewer checking this change');
    expect(result.data.accumulatedText).not.toContain('---DIFFSTAT---');
  });

  it("reports outcome completed with usage summed across the fixture's assistant message_end events", () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.hasAgentEnd).toBe(true);
    expect(result.data.outcome).toBe('completed');
    expect(result.data.usage.totalTokens).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// adapters/pi.ts — golden fixture (WK-0183 Tier 4, DEC-0009): real capture
// from HO-0082 RUN-7993e2a7 (deepseek via openrouter-oss/CoreWeave,
// explore_code mode), with the home directory path redacted (see
// tests/fixtures/README.md). Proves parsePiOutput + recovery-block extraction
// against the real explore_code stream shape.
// ---------------------------------------------------------------------------

describe('adapters/pi.ts — explore_code golden fixture (WK-0183 Tier 4)', () => {
  const fixturePath = join(process.cwd(), 'tests', 'fixtures', 'pi-output-explore-code.jsonl');
  const fixtureContent = readFileSync(fixturePath, 'utf8');

  it('parses successfully with outcome completed and non-zero usage', () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.hasAgentEnd).toBe(true);
    expect(result.data.outcome).toBe('completed');
    expect(result.data.usage.totalTokens).toBeGreaterThan(0);
  });

  it('accumulatedText is non-empty (the transcript is the product for explore_code)', () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.accumulatedText.length).toBeGreaterThan(0);
  });

  it('lastAssistantText contains a valid explorer recovery block', () => {
    const result = parsePiOutput(fixtureContent);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const evidence = extractRecoveryBlock(result.data.lastAssistantText);
    expect(evidence.diagnostics).toEqual([]);
    expect(evidence.valid).toBe(true);
    expect(evidence.result?.reported_role).toBe('explorer');
    expect(evidence.result?.reported_outcome).toBe('passed_no_blocking_or_medium_findings');
  });

  it('every /home/<name> path reconstructed from stream deltas redacts to /home/user', () => {
    const streams = new Map<string, string>();
    for (const line of fixtureContent.split('\n')) {
      if (line.trim() === '') continue;
      const parsed = JSON.parse(line);
      const event = parsed.assistantMessageEvent;
      if (event && typeof event.delta === 'string') {
        const key = `${event.type}:${event.contentIndex}`;
        streams.set(key, (streams.get(key) ?? '') + event.delta);
      }
    }

    let matchCount = 0;
    for (const stream of streams.values()) {
      for (const match of stream.matchAll(/\/home\/([A-Za-z0-9._-]*)/g)) {
        matchCount += 1;
        expect(match[1]).toBe('user');
      }
    }
    expect(matchCount).toBeGreaterThan(0);
  });
});
