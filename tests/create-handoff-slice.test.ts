/**
 * createHandoff with `wk` + `slice`: the handoff is generated from a work
 * item's `## Slices` row and body instead of retyped options. The explicit
 * options path is covered by create-handoff-validation.test.ts and the
 * stamping tests, which stay unedited.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { bootstrap } from '@kb/wiki-core';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { FIXUP_FINDINGS_HEADING } from '../packages/dispatch-core/src/assemble.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import type { CreateHandoffInput } from '../packages/dispatch-core/src/types.js';
import { readValidationEvidence, validationEvidencePath, type ValidationEvidence } from '../packages/dispatch-core/src/host-validation.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';
import { makeDeliveredHead } from './helpers/delivered-head.js';
import { MAX_FIXUPS_PER_CHAIN } from '../packages/dispatch-core/src/work-item-chain.js';

const ROOT = resolve(process.cwd());
const TSX = resolve(ROOT, 'node_modules/.bin/tsx');
const CLI = resolve(ROOT, 'packages/dispatch-cli/src/index.ts');

function probeBwrapFunctional(): boolean {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Live validation is produced by a registered command, which needs a working bwrap. */
const BWRAP_FUNCTIONAL = probeBwrapFunctional();
if (!BWRAP_FUNCTIONAL) {
  console.warn('SKIPPED: live validation slice-chaining tests require a working bwrap (`bwrap --ro-bind / / true` failed).');
}

const WK_ID = 'WK-9213';

interface WkParts {
  /** Objective section body lines; null omits the heading. */
  objective?: string[] | null;
  /** Acceptance section body lines; null omits the heading. */
  acceptance?: string[] | null;
}

function wkText(slicesSection: string, parts: WkParts = {}): string {
  const objective = parts.objective === undefined ? ['Make the fixture do the thing.'] : parts.objective;
  const acceptance = parts.acceptance === undefined
    ? ['- [ ] The thing is done', '- [x] The thing is tested']
    : parts.acceptance;
  return [
    '---',
    `id: "${WK_ID}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${WK_ID}: Fixture work item`,
    '',
    ...(objective === null ? [] : ['## Objective', '', ...objective, '']),
    ...(acceptance === null ? [] : ['## Acceptance criteria', '', ...acceptance, '']),
    '## Notes',
    '',
    'Free text.',
    '',
    slicesSection,
  ].join('\n');
}

const TWO_SLICE_TABLE = [
  '## Slices',
  '',
  '| id | title | write_scope | depends_on | validation | status |',
  '|----|-------|-------------|------------|------------|--------|',
  '| s1 | First slice | src/existing.ts, src/brand-new.ts | | npm test | todo |',
  '| s2 | Second slice | src/other.ts | | npm run typecheck | todo |',
  '',
].join('\n');

/** One `### Slice <id>` section; a null acceptance omits the `#### Acceptance` heading. */
function sliceSection(id: string, task: string, acceptance: string[] | null): string {
  return [`### Slice ${id}`, '', task, '', ...(acceptance === null ? [] : ['#### Acceptance', '', ...acceptance, '']), ''].join('\n');
}

const S1_TASK = 'Build the S1 part: the parser.\n\nIt reads `input` (UTF-8): nothing else.';
const S1_ITEMS = ['S1 parses `input` (UTF-8): done', 'S1 is tested'];
const S2_TASK = 'Build the S2 part: the writer.';
const S2_ITEMS = ['S2 writes the output', 'S2 is tested'];

const TWO_SLICES = TWO_SLICE_TABLE
  + sliceSection('s1', S1_TASK, S1_ITEMS.map((item) => `- [ ] ${item}`))
  + sliceSection('s2', S2_TASK, S2_ITEMS.map((item) => `- [ ] ${item}`));

const ONE_ROW_TABLE = TWO_SLICE_TABLE.split('\n').filter((line) => !line.startsWith('| s2')).join('\n');

async function objectiveOf(handoffPath: string): Promise<string> {
  const text = await readFile(handoffPath, 'utf8');
  return /\n## Objective\n([^]*?)\n\n## Constraints/.exec(text)?.[1] ?? '';
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd });
}

describe('createHandoff from a slice row', () => {
  let repo: string;

  async function writeRepoFile(rel: string, content: string): Promise<void> {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), content);
  }

  async function setup(wk: string): Promise<void> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await writeRepoFile(`wiki/issues/${WK_ID}.md`, wk);
    await writeRepoFile('src/existing.ts', 'export {};\n');
    await writeRepoFile('src/other.ts', 'export {};\n');
    for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
      git(repo, ...args);
    }
  }

  function input(overrides: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
    return { dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1', ...overrides };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-slice-handoff-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('writes a handoff whose fields equal the slice row and work item text', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's2' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parsed = await parseHandoff(created.data.handoffPath);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data).toMatchObject({
      title: 'Second slice',
      mode: 'implement',
      work_item: WK_ID,
      slice: 's2',
      write_scope: ['src/other.ts'],
      read_first: ['src/other.ts', `wiki/issues/${WK_ID}.md`],
      validation: ['npm run typecheck'],
      acceptance: S2_ITEMS,
    });
    const content = await readFile(created.data.handoffPath, 'utf8');
    expect(content).toContain('Make the fixture do the thing.');
    expect(content).toContain(S2_TASK);
  });

  // Why: the worker of s1 built every function of the work item, so s2 had nothing left; the slice section is the task.
  it('writes the slice task, then the work item objective as context, and never another slice\'s task', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    const [lead, ...rest] = (await objectiveOf(created.data.handoffPath)).split('\n\n');
    expect(lead).toContain('s1');
    expect(lead).toContain('First slice');
    expect(lead).toContain(WK_ID);
    expect(lead).toContain('this slice only');
    expect(lead).toMatch(/out of scope[^]*s2 \(Second slice\)/);
    expect(lead).not.toMatch(/out of scope[^]*s1/);
    expect(rest.join('\n\n')).toBe(`${S1_TASK}\n\nWork item objective, for context only:\nMake the fixture do the thing.`);
    expect(await readFile(created.data.handoffPath, 'utf8')).not.toContain(S2_TASK);
  });

  // Why: the worker had to guess which work item criteria belonged to its slice.
  it('writes exactly the slice\'s own acceptance items, none of the work item\'s or another slice\'s', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual(S1_ITEMS);
  });

  // Why: a row holds no task text; with several rows nothing says which part of the work item the slice builds.
  it('refuses a slice with no section when the table has several rows, naming the file and the heading to write', async () => {
    await setup(wkText(TWO_SLICE_TABLE + sliceSection('s1', S1_TASK, ['- one'])));
    const created = await createHandoff(input({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain(`wiki/issues/${WK_ID}.md`);
    expect(created.message).toContain('### Slice s2');
    expect(created.message).toContain('#### Acceptance');
  });

  it('refuses a slice section with no Acceptance heading, an empty list, or empty task text', async () => {
    const cases: [string, string][] = [
      [sliceSection('s1', S1_TASK, null), '#### Acceptance'],
      [sliceSection('s1', S1_TASK, []), '#### Acceptance'],
      [sliceSection('s1', '', ['- one']), 'task text'],
    ];
    for (const [section, mention] of cases) {
      await rm(repo, { recursive: true, force: true });
      repo = await mkdtemp(join(tmpdir(), 'kb-slice-handoff-'));
      await setup(wkText(TWO_SLICE_TABLE + section + sliceSection('s2', S2_TASK, ['- two'])));
      const created = await createHandoff(input());
      expect(created.ok).toBe(false);
      if (created.ok) continue;
      expect(created.error).toBe('MISSING_FIELD');
      expect(created.message).toContain(`wiki/issues/${WK_ID}.md`);
      expect(created.message).toContain('### Slice s1');
      expect(created.message).toContain(mention);
    }
  });

  it('takes objective and acceptance from the work item when the table has one row and no section', async () => {
    await setup(wkText(ONE_ROW_TABLE));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    expect(await objectiveOf(created.data.handoffPath)).toBe('Make the fixture do the thing.');
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual(['The thing is done', 'The thing is tested']);
  });

  it('prefers the slice section over the work item when the table has one row', async () => {
    await setup(wkText(ONE_ROW_TABLE + sliceSection('s1', S1_TASK, S1_ITEMS.map((item) => `- ${item}`))));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    expect(await objectiveOf(created.data.handoffPath)).toContain(S1_TASK);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual(S1_ITEMS);
  });

  it('finds a slice section that sits after the Slices section, under another heading', async () => {
    const section = sliceSection('s1', S1_TASK, ['- one']) + sliceSection('s2', S2_TASK, ['- two']);
    await setup(wkText(`${TWO_SLICE_TABLE}## Design\n\nProse.\n\n${section}`));
    const created = await createHandoff(input({ slice: 's2' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual(['two']);
  });

  // Why: a slice title with YAML-significant characters must not break the frontmatter.
  it('round-trips a multi-paragraph objective and criteria with backticks, colons and parentheses', async () => {
    await setup(wkText(TWO_SLICES.replace('First slice', 'countWords `with` tests: (a, b)')));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.title).toBe('countWords `with` tests: (a, b)');
    expect(parsed.data.acceptance).toEqual(S1_ITEMS);
    const objective = await objectiveOf(created.data.handoffPath);
    expect(objective).toContain('countWords `with` tests: (a, b)');
    expect(objective).toContain('It reads `input` (UTF-8): nothing else.');
  });

  it('writes timeout_secs on the slice path and on the explicit path, and refuses a bad value', async () => {
    await setup(wkText(TWO_SLICES));
    const sliced = await createHandoff(input({ timeout_secs: 3600 }));
    if (!sliced.ok) throw new Error(sliced.message);
    expect(await readFile(sliced.data.handoffPath, 'utf8')).toContain('timeout_secs: 3600\n');
    const parsedSlice = await parseHandoff(sliced.data.handoffPath);
    if (!parsedSlice.ok) throw new Error(parsedSlice.message);
    expect(parsedSlice.data.timeout_secs).toBe(3600);

    const explicit = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], title: 'T', mode: 'code_review',
      acceptance: ['a'], validation: ['v'], timeout_secs: 90,
    });
    if (!explicit.ok) throw new Error(explicit.message);
    const parsedExplicit = await parseHandoff(explicit.data.handoffPath);
    if (!parsedExplicit.ok) throw new Error(parsedExplicit.message);
    expect(parsedExplicit.data.timeout_secs).toBe(90);

    for (const bad of [0, -5, 1.5, Number.NaN]) {
      const refused = await createHandoff(input({ timeout_secs: bad }));
      expect(refused.ok).toBe(false);
      if (refused.ok) continue;
      expect(refused.error).toBe('INVALID_HANDOFF');
      expect(refused.message).toContain('timeout_secs');
    }
  });

  it('writes no timeout_secs line when it is omitted', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input());
    if (!created.ok) throw new Error(created.message);
    expect(await readFile(created.data.handoffPath, 'utf8')).not.toContain('timeout_secs');
  });

  it('the CLI --timeout-secs flag writes it and refuses a bad value', async () => {
    await setup(wkText(TWO_SLICES));
    const base = [CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude', '--wk', WK_ID, '--slice', 's1'];
    execFileSync(TSX, [...base, '--timeout-secs', '600'], { cwd: ROOT, stdio: 'pipe' });
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0001.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.timeout_secs).toBe(600);
    expect(() => execFileSync(TSX, [...base, '--timeout-secs', '0'], { cwd: ROOT, stdio: 'pipe' })).toThrow();
    expect(() => execFileSync(TSX, [...base, '--timeout-secs', 'abc'], { cwd: ROOT, stdio: 'pipe' })).toThrow();
  });

  it('picks the requested row when the table has several', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's1' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.write_scope).toEqual(['src/existing.ts', 'src/brand-new.ts']);
    expect(parsed.data.validation).toEqual(['npm test']);
  });

  it('keeps only row files that exist in read_first, and still writes new files to write_scope', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.read_first).toEqual(['src/existing.ts', `wiki/issues/${WK_ID}.md`]);
    expect(parsed.data.write_scope).toContain('src/brand-new.ts');
  });

  it('records slice in frontmatter and admission accepts the key', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's2' }));
    if (!created.ok) throw new Error(created.message);
    expect(await readFile(created.data.handoffPath, 'utf8')).toContain('slice: "s2"');
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.slice).toBe('s2');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'handoff');
    const admitted = await checkAdmission(parsed.data, repo);
    // Any other gate may refuse this bare fixture; none may refuse the slice key.
    expect(admitted.ok).toBe(true);
  });

  it('refuses a slice id the table does not have, naming the ids it does have', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ slice: 's9' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain('s9');
    expect(created.message).toContain('s1, s2');
  });

  it('refuses a work item with no Slices table', async () => {
    await setup(wkText(''));
    const created = await createHandoff(input());
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain('no "## Slices" table');
  });

  it('refuses a work item file that does not exist', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ wk: 'WK-9999' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('FILE_NOT_FOUND');
  });

  it('refuses wk without slice and slice without wk', async () => {
    await setup(wkText(TWO_SLICES));
    for (const partial of [{ slice: undefined }, { wk: undefined }]) {
      const created = await createHandoff(input(partial));
      expect(created.ok).toBe(false);
      if (created.ok) continue;
      expect(created.error).toBe('MISSING_FIELD');
    }
  });

  it('refuses explicit fields the slice derives instead of merging them', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ write_scope: ['src/elsewhere.ts'] }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('INVALID_HANDOFF');
    expect(created.message).toContain('write_scope');
  });

  it('refuses the explicit path when title, mode, acceptance or validation is missing', async () => {
    await setup(wkText(''));
    const created = await createHandoff({ dir: repo, subject: 's', allowed_agents: ['claude'] });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
  });

  async function acceptanceOf(lines: string[]) {
    await setup(wkText(TWO_SLICE_TABLE + sliceSection('s1', S1_TASK, ['- one']) + sliceSection('s2', S2_TASK, lines)));
    return createHandoff(input({ slice: 's2' }));
  }

  async function writtenAcceptance(lines: string[]): Promise<string[]> {
    const created = await acceptanceOf(lines);
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    return parsed.data.acceptance;
  }

  // Why: real work items wrap long criteria; a truncated criterion is a weaker spec for the worker.
  it('keeps the continuation lines of a wrapped acceptance item', async () => {
    expect(await writtenAcceptance([
      '- [ ] The stale test is corrected, and',
      '  the new test pins it',
      '- [ ] Second',
    ])).toEqual(['The stale test is corrected, and the new test pins it', 'Second']);
  });

  // Why: a sub-bullet is detail of its criterion, not a separate criterion.
  it('folds sub-bullets into their item, joined with a space', async () => {
    expect(await writtenAcceptance([
      '- [ ] Parent criterion',
      '  - child one',
      '  * child two',
      '- Next',
    ])).toEqual(['Parent criterion child one child two', 'Next']);
  });

  // Why: numbered lists are common in work items and used to yield no criteria at all.
  it('reads a numbered list, with either `.` or `)` markers', async () => {
    expect(await writtenAcceptance(['1. First', '2) Second', '10. [x] Third'])).toEqual(['First', 'Second', 'Third']);
  });

  // Why: bullet-looking lines inside a code block are example text, not criteria.
  it('keeps a fenced block inside an item as that item\'s text and never reads its bullets as items', async () => {
    expect(await writtenAcceptance([
      '- [ ] Output looks like:',
      '  ```',
      '- not an item',
      '  ```',
      '- [ ] Second',
    ])).toEqual(['Output looks like: ``` - not an item ```', 'Second']);
  });

  // Why: text that is neither an item nor a continuation cannot be parsed without guessing.
  it('refuses acceptance text that is not a list item or a continuation, naming the line', async () => {
    const created = await acceptanceOf(['- [ ] First', 'Stray paragraph.', '- [ ] Second']);
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain('Stray paragraph.');
    expect(created.message).toContain(`wiki/issues/${WK_ID}.md`);
    expect(created.message).toContain('### Slice s2');
  });

  // Why: an empty objective would hand the worker a handoff with no statement of the job.
  it('refuses a work item with a missing or empty Objective, naming the file and heading', async () => {
    for (const objective of [null, ['']]) {
      await rm(repo, { recursive: true, force: true });
      repo = await mkdtemp(join(tmpdir(), 'kb-slice-handoff-'));
      await setup(wkText(TWO_SLICES, { objective }));
      const created = await createHandoff(input());
      expect(created.ok).toBe(false);
      if (created.ok) continue;
      expect(created.error).toBe('MISSING_FIELD');
      expect(created.message).toContain(`wiki/issues/${WK_ID}.md`);
      expect(created.message).toContain('## Objective');
    }
  });

  // Why: wk decides the record written; a different work_item would be dropped without a word.
  it('refuses work_item that differs from wk, and accepts an equal one', async () => {
    await setup(wkText(TWO_SLICES));
    const differs = await createHandoff(input({ work_item: 'WK-0001' }));
    expect(differs.ok).toBe(false);
    if (!differs.ok) {
      expect(differs.error).toBe('INVALID_HANDOFF');
      expect(differs.message).toContain('WK-0001');
      expect(differs.message).toContain(WK_ID);
    }
    const same = await createHandoff(input({ work_item: WK_ID }));
    expect(same.ok).toBe(true);
  });

  it('refuses a work item with no Acceptance criteria section', async () => {
    await setup(wkText(ONE_ROW_TABLE, { acceptance: null }));
    const created = await createHandoff(input());
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain('## Acceptance criteria');
  });

  it('refuses a slice row with an empty validation cell', async () => {
    await setup(wkText(TWO_SLICES.replace('| npm test |', '| |')));
    const created = await createHandoff(input());
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(created.message).toContain('empty validation cell');
  });

  it('refuses a malformed Slices table as PARSE_ERROR naming the work item file', async () => {
    await setup(wkText(TWO_SLICES.replace('| id | title |', '| id | name |')));
    const created = await createHandoff(input());
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('PARSE_ERROR');
    expect(created.message).toContain(`wiki/issues/${WK_ID}.md`);
  });

  it('refuses a wk that is not WK-NNNN', async () => {
    await setup(wkText(TWO_SLICES));
    for (const wk of ['WK-12', 'wk-0001', '../WK-9213']) {
      const created = await createHandoff(input({ wk }));
      expect(created.ok).toBe(false);
      if (created.ok) continue;
      expect(created.error).toBe('MISSING_FIELD');
      expect(created.message).toContain(wk);
    }
  });

  it('honours title and mode overrides over the row title and the implement default', async () => {
    await setup(wkText(TWO_SLICES));
    const created = await createHandoff(input({ title: 'Custom title', mode: 'code_review' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({ title: 'Custom title', mode: 'code_review', write_scope: ['src/existing.ts', 'src/brand-new.ts'] });
  });

  it('carries a directory write_scope entry through and still refuses a root-aliasing row', async () => {
    await setup(wkText(TWO_SLICES.replace('src/other.ts |', 'src/ |')));
    const dirRow = await createHandoff(input({ slice: 's2' }));
    if (!dirRow.ok) throw new Error(dirRow.message);
    const parsed = await parseHandoff(dirRow.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.write_scope).toEqual(['src/']);
    expect(parsed.data.read_first).toEqual(['src/', `wiki/issues/${WK_ID}.md`]);

    await rm(repo, { recursive: true, force: true });
    repo = await mkdtemp(join(tmpdir(), 'kb-slice-handoff-'));
    await setup(wkText(TWO_SLICES.replace('src/other.ts |', './ |')));
    const rootRow = await createHandoff(input({ slice: 's2' }));
    expect(rootRow.ok).toBe(false);
    if (rootRow.ok) return;
    expect(rootRow.error).toBe('STALE_WRITE_SCOPE');
  });

  it('refuses a slice row whose write_scope names an existing directory without its slash, writing no handoff file', async () => {
    await setup(wkText(TWO_SLICES.replace('src/other.ts |', 'src |')));
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(input({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('STALE_WRITE_SCOPE');

    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('the CLI --wk and --slice flags write the handoff generated from the row', async () => {
    await setup(wkText(TWO_SLICES));
    execFileSync(TSX, [CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude', '--wk', WK_ID, '--slice', 's2'], { cwd: ROOT, stdio: 'pipe' });
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0001.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      title: 'Second slice',
      work_item: WK_ID,
      slice: 's2',
      write_scope: ['src/other.ts'],
      validation: ['npm run typecheck'],
      acceptance: S2_ITEMS,
    });
  });

  it('the MCP create-handoff tool takes wk and slice and writes the handoff generated from the row', async () => {
    await setup(wkText(TWO_SLICES));
    const tool = tools.find((t) => t.name === 'create-handoff')!;
    const result = (await tool.handler({ dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's2' })) as { ok: boolean };
    expect(result.ok).toBe(true);
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0001.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({ work_item: WK_ID, slice: 's2', write_scope: ['src/other.ts'] });
  });

  // Why: a hand-specified implement handoff is the shape the slice rule removes; the CLI must refuse it, not write it.
  it('the CLI refuses an explicit implement handoff, naming the slice rule, and writes nothing', async () => {
    await setup(wkText(TWO_SLICES));
    const run = () => execFileSync(
      TSX,
      [CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude', '--title', 'T', '--mode', 'implement', '--work-item', WK_ID, '--acceptance', 'a', '--validation', 'v'],
      { cwd: ROOT, stdio: 'pipe' },
    );
    expect(run).toThrow(/generated from a slice/);
    await expect(readFile(join(repo, 'wiki', 'handoffs', 'HO-0001.md'), 'utf8')).rejects.toThrow();
  });

  it('the CLI still writes an explicit redteam, research and explore_code handoff', async () => {
    await setup(wkText(TWO_SLICES));
    for (const [index, mode] of (['redteam', 'research', 'explore_code'] as const).entries()) {
      execFileSync(
        TSX,
        [CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude', '--title', 'T', '--mode', mode, '--acceptance', 'a', '--validation', 'v'],
        { cwd: ROOT, stdio: 'pipe' },
      );
      const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', `HO-000${index + 1}.md`));
      if (!parsed.ok) throw new Error(parsed.message);
      expect(parsed.data.mode).toBe(mode);
    }
  });

  it('the MCP create-handoff tool refuses an explicit implement handoff and still takes the advisory modes', async () => {
    await setup(wkText(TWO_SLICES));
    const tool = tools.find((t) => t.name === 'create-handoff')!;
    const explicit = { dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], title: 'T', acceptance: ['a'], validation: ['v'] };
    const refused = (await tool.handler({ ...explicit, mode: 'implement', work_item: WK_ID })) as { ok: boolean; error?: string; message?: string };
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe('MISSING_FIELD');
    expect(refused.message).toContain('generated from a slice');
    for (const mode of ['redteam', 'research', 'explore_code']) {
      const written = (await tool.handler({ ...explicit, mode })) as { ok: boolean };
      expect(written.ok, mode).toBe(true);
    }
  });

  // Why: a chained clone is cut from base_ref, so a row file only on main is invisible to the worker.
  // A slice chains on the work item's last unmerged delivery; code sets base_ref, the
  // caller no longer passes it, so HO-0001 must be a real delivered head (not a bare branch ref).
  it('leaves a row file that exists only on main out of read_first of a chained slice handoff', async () => {
    await setup(wkText(TWO_SLICES));
    await makeDeliveredHead({
      dir: repo,
      hoId: 'HO-0001',
      workItem: WK_ID,
      slice: 's1',
      files: { 'src/on-branch.ts': 'export {};\n' },
    });
    await writeRepoFile('src/main-only.ts', 'export {};\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'main file');
    await writeRepoFile(`wiki/issues/${WK_ID}.md`, wkText(TWO_SLICES.replace('src/other.ts |', 'src/other.ts, src/main-only.ts, src/on-branch.ts |')));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'row');
    const created = await createHandoff(input({ slice: 's2' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe('dispatch/HO-0001');
    expect(parsed.data.read_first).toEqual(['src/other.ts', 'src/on-branch.ts', `wiki/issues/${WK_ID}.md`]);
  });
});

describe('createHandoff from a slice row — fix-up and drift', () => {
  let repo: string;

  /** Authors and commits the original handoff a fix-up's base_ref names (the first call in a fresh repo claims HO-0001). */
  async function authorOriginalHandoff(overrides: Partial<CreateHandoffInput> = {}): Promise<string> {
    const created = await createHandoff({ dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1', ...overrides });
    if (!created.ok) throw new Error(created.message);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'original handoff');
    return created.data.handoffId;
  }

  /**
   * A fix-up is built only on a REAL unmerged chain head — a bare `git branch`
   * cut at HEAD carries no delivery commit of its own, so it is merged into HEAD by
   * construction and is not a chain head at all. Cuts `dispatch/<hoId>` with its own
   * `dispatch: <hoId>` commit ahead of the current branch, then returns to it.
   */
  function cutUnmergedDeliveryBranch(hoId: string): void {
    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo }).toString().trim();
    git(repo, 'checkout', '-b', `dispatch/${hoId}`);
    execFileSync('bash', ['-c', `echo delivered > ${JSON.stringify(`${hoId}.delivered`)}`], { cwd: repo });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', `dispatch: ${hoId}`);
    git(repo, 'checkout', originalBranch);
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-slice-fixup-'));
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${WK_ID}.md`), wkText(TWO_SLICES));
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'existing.ts'), 'export {};\n');
    for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
      git(repo, ...args);
    }
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('takes base_ref and fixup_context alongside wk and slice', async () => {
    await authorOriginalHandoff();
    cutUnmergedDeliveryBranch('HO-0001');
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: 'dispatch/HO-0001', fixup_context: 'Finding 1:\n- "x" fails',
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      base_ref: 'dispatch/HO-0001',
      fixup_context: 'Finding 1:\n- "x" fails',
      slice: 's1',
      write_scope: ['src/existing.ts', 'src/brand-new.ts'],
    });
  });

  it('accepts a five-digit base_ref (past HO-9999); a three-digit one is still refused', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-10006', workItem: WK_ID, slice: 's1' });

    const tooShort = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: 'dispatch/HO-006', fixup_context: 'Finding 1:\n- "x" fails',
    });
    expect(tooShort.ok).toBe(false);
    if (tooShort.ok) return;
    expect(tooShort.error).toBe('INVALID_HANDOFF');

    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: head.branch, fixup_context: 'Finding 1:\n- "x" fails',
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(head.branch);
  });

  // Why: a fix-up told "Build this slice only" under a findings section labelled context delivered nothing.
  it('writes a fix-up objective whose task is the findings, with the slice text as the standing spec', async () => {
    await authorOriginalHandoff();
    cutUnmergedDeliveryBranch('HO-0001');
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: 'dispatch/HO-0001', fixup_context: 'F1: the parser drops digits',
    });
    if (!created.ok) throw new Error(created.message);
    const objective = await objectiveOf(created.data.handoffPath);
    const [lead, ...rest] = objective.split('\n\n');
    expect(lead).toContain('fix-up');
    expect(lead).toContain('s1');
    expect(lead).toContain('First slice');
    expect(lead).toContain(WK_ID);
    expect(lead).toContain('`dispatch/HO-0001`');
    expect(lead).toContain(
      `Your task is to fix what this handoff's \`fixup_context\` lists, shown to you under "${FIXUP_FINDINGS_HEADING}".`,
    );
    expect(lead).toContain('fails before the fix and passes after it');
    expect(objective).not.toContain('Build this slice only');
    expect(rest.join('\n\n')).toBe(
      `Slice text, the standing spec and not a to-do list:\n${S1_TASK}\n\nWork item objective, for context only:\nMake the fixture do the thing.`,
    );
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual([
      ...S1_ITEMS,
      'Each finding in the findings section is fixed, with a test that fails before the fix and passes after it',
    ]);
  });

  // A bare `dispatch/HO-0001` branch with no handoff file is no longer a valid
  // base_ref for a non-fixup slice call; drop base_ref so both calls build the first slice fresh.
  it('writes the same objective and acceptance as a first build when fixup_context is blank', async () => {
    const base = { dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1' };
    const plain = await createHandoff(base);
    const blank = await createHandoff({ ...base, fixup_context: ' \n ' });
    if (!plain.ok || !blank.ok) throw new Error('create failed');
    expect(await objectiveOf(blank.data.handoffPath)).toBe(await objectiveOf(plain.data.handoffPath));
    expect(await objectiveOf(plain.data.handoffPath)).toContain('Build this slice only');
    const parsed = await parseHandoff(blank.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.acceptance).toEqual(S1_ITEMS);
  });

  it('copies all seven grants from the original when the fix-up gives none', async () => {
    const originalId = await authorOriginalHandoff({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
    cutUnmergedDeliveryBranch(originalId);
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: `dispatch/${originalId}`, fixup_context: 'F1: fix it',
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
  });

  it('writes an explicit vars value whole, and still copies the other six grants', async () => {
    const originalId = await authorOriginalHandoff({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
    cutUnmergedDeliveryBranch(originalId);
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: `dispatch/${originalId}`, fixup_context: 'F1: fix it',
      vars: ['OTHER=1'],
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: ['envs/python'],
      vars: ['OTHER=1'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
  });

  // Why: an explicit [] must stay [], never fall back to the original's non-empty value.
  it('writes an explicit empty runtime_envs whole, and still copies the other six grants', async () => {
    const originalId = await authorOriginalHandoff({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
    cutUnmergedDeliveryBranch(originalId);
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: `dispatch/${originalId}`, fixup_context: 'F1: fix it',
      runtime_envs: [],
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: [],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
  });

  it('authors cleanly when the original has no grants; empty stays empty', async () => {
    const originalId = await authorOriginalHandoff();
    cutUnmergedDeliveryBranch(originalId);
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: `dispatch/${originalId}`, fixup_context: 'F1: fix it',
    });
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: [],
      vars: [],
      data_mounts: [],
      export_mounts: [],
      credentials: [],
      web: false,
    });
    expect(parsed.data.timeout_secs).toBeUndefined();
  });

  it('refuses a fix-up base_ref that is not dispatch/HO-NNNN, writing no HO file', async () => {
    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: 'not-a-dispatch-ref', fixup_context: 'F1: fix it',
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('INVALID_HANDOFF');
    expect(created.message).toContain('base_ref');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('refuses a fix-up base_ref naming a handoff whose file does not exist, writing no HO file', async () => {
    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1',
      base_ref: 'dispatch/HO-9999', fixup_context: 'F1: fix it',
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('BAD_RECORD');
    expect(created.message).toContain('HO-9999');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  // Why: a fix-up repairs an earlier delivery; with no base_ref it would rebuild the slice from HEAD.
  it('refuses fixup_context without base_ref', async () => {
    const created = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1', fixup_context: 'F1: the parser drops digits',
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('INVALID_HANDOFF');
    expect(created.message).toContain('base_ref');
  });

  it('admission refuses BASE_DRIFT when the slice row changes after the handoff was generated', async () => {
    const created = await createHandoff({ dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: WK_ID, slice: 's1' });
    if (!created.ok) throw new Error(created.message);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'handoff');
    const wkPath = join(repo, 'wiki', 'issues', `${WK_ID}.md`);
    await writeFile(wkPath, (await readFile(wkPath, 'utf8')).replace('| npm test |', '| npm run typecheck |'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'edit slice row');
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    const admitted = await checkAdmission(parsed.data, repo);
    expect(admitted.ok).toBe(false);
    if (admitted.ok) return;
    expect(admitted.error).toBe('BASE_DRIFT');
  });

  it('the CLI copies all seven grants from the original on a fix-up with no grant flags', async () => {
    const originalId = await authorOriginalHandoff({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
    cutUnmergedDeliveryBranch(originalId);
    execFileSync(TSX, [
      CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude',
      '--wk', WK_ID, '--slice', 's1', '--base-ref', `dispatch/${originalId}`, '--fixup-context', 'F1: fix it',
    ], { cwd: ROOT, stdio: 'pipe' });
    // The original claims HO-0001, so this fix-up gets HO-0002.
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0002.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
  });

  it('the CLI writes empty grants for a fresh slice handoff with no grant flags', async () => {
    execFileSync(TSX, [
      CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude',
      '--wk', WK_ID, '--slice', 's1',
    ], { cwd: ROOT, stdio: 'pipe' });
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0001.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: [],
      vars: [],
      data_mounts: [],
      export_mounts: [],
      credentials: [],
      web: false,
    });
  });

  it('the CLI writes an explicit --vars flag whole on a fix-up, and still copies the other six grants', async () => {
    const originalId = await authorOriginalHandoff({
      runtime_envs: ['envs/python'],
      vars: ['KEY=value'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
    cutUnmergedDeliveryBranch(originalId);
    execFileSync(TSX, [
      CLI, 'create-handoff', '--dir', repo, '--subject', 'kb:dispatch', '--allowed-agents', 'claude',
      '--wk', WK_ID, '--slice', 's1', '--base-ref', `dispatch/${originalId}`, '--fixup-context', 'F1: fix it',
      '--vars', 'A=1',
    ], { cwd: ROOT, stdio: 'pipe' });
    // The original claims HO-0001, so this fix-up gets HO-0002.
    const parsed = await parseHandoff(join(repo, 'wiki', 'handoffs', 'HO-0002.md'));
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data).toMatchObject({
      runtime_envs: ['envs/python'],
      vars: ['A=1'],
      data_mounts: ['data/one'],
      export_mounts: ['export/one'],
      credentials: ['cred-a'],
      web: true,
      timeout_secs: 900,
    });
  });
});

describe('createHandoff chains a slice on the work item\'s last delivery', () => {
  let repo: string;

  const CHAIN_WK = 'WK-9301';
  const CHAIN_SLICES = [
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    '| s1 | First slice | src/one.ts | | npm test | todo |',
    '| s2 | Second slice | src/two.ts | s1 | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the first slice.',
    '',
    '#### Acceptance',
    '',
    '- [ ] The first slice is done',
    '',
    '### Slice s2',
    '',
    'Build the second slice.',
    '',
    '#### Acceptance',
    '',
    '- [ ] The second slice is done',
    '',
  ].join('\n');

  /** `CHAIN_SLICES` with s1's status cell replaced. */
  function chainSlicesWithS1Status(status: string): string {
    return CHAIN_SLICES.replace(
      '| s1 | First slice | src/one.ts | | npm test | todo |',
      `| s1 | First slice | src/one.ts | | npm test | ${status} |`,
    );
  }

  const CYCLE_WK = 'WK-9302';
  const CYCLE_SLICES = [
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    '| s1 | First slice | src/one.ts | s2 | npm test | todo |',
    '| s2 | Second slice | src/two.ts | s1 | npm test | todo |',
    '',
    '### Slice s1',
    '',
    'Build the first slice.',
    '',
    '#### Acceptance',
    '',
    '- [ ] The first slice is done',
    '',
    '### Slice s2',
    '',
    'Build the second slice.',
    '',
    '#### Acceptance',
    '',
    '- [ ] The second slice is done',
    '',
  ].join('\n');

  function chainWkText(id: string, slicesSection: string): string {
    return [
      '---',
      `id: "${id}"`,
      'title: "Chain fixture work item"',
      'type: feature',
      'status: todo',
      '---',
      '',
      `# ${id}: Chain fixture work item`,
      '',
      '## Objective',
      '',
      'Make the fixture do the thing.',
      '',
      '## Acceptance criteria',
      '',
      '- [ ] The thing is done',
      '',
      slicesSection,
    ].join('\n');
  }

  async function setupChainRepo(id: string, slicesSection: string): Promise<void> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${id}.md`), chainWkText(id, slicesSection));
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'one.ts'), 'export {};\n');
    await writeFile(join(repo, 'src', 'two.ts'), 'export {};\n');
    for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
      git(repo, ...args);
    }
  }

  async function registerValidationCommand(token: string): Promise<void> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({
        schema_version: 1,
        setup: null,
        commands: [{ name: 'check', argv: ['sh', '-c', `echo ${token}`], timeout_ms: 30_000 }],
      }),
    );
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-slice-chain-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function chainInput(overrides: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
    return { dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1', ...overrides };
  }

  it('the first slice gets no base_ref', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const created = await createHandoff(chainInput({ slice: 's1' }));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBeNull();
  });

  it('a later slice gets dispatch/<head> with no base_ref passed, a passed base_ref equal to that value is accepted, and a different one refuses INVALID_HANDOFF naming it', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });

    const chained = await createHandoff(chainInput({ slice: 's2' }));
    if (!chained.ok) throw new Error(chained.message);
    const parsedChained = await parseHandoff(chained.data.handoffPath);
    if (!parsedChained.ok) throw new Error(parsedChained.message);
    expect(parsedChained.data.base_ref).toBe(head.branch);

    const equal = await createHandoff(chainInput({ slice: 's2', base_ref: head.branch }));
    expect(equal.ok).toBe(true);

    const different = await createHandoff(chainInput({ slice: 's2', base_ref: 'dispatch/HO-9999' }));
    expect(different.ok).toBe(false);
    if (different.ok) return;
    expect(different.error).toBe('INVALID_HANDOFF');
    expect(different.message).toContain(head.branch);
  });

  it('a slice whose depends_on row is undelivered refuses SLICE_NOT_READY and names the row', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect(created.message).toContain('s1');
  });

  it('a depends_on cycle refuses SLICE_NOT_READY', async () => {
    await setupChainRepo(CYCLE_WK, CYCLE_SLICES);
    const created = await createHandoff({ dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CYCLE_WK, slice: 's1' });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
  });

  it('a slice whose depends_on row has the cell done but no delivery refuses SLICE_NOT_READY naming that row', async () => {
    await setupChainRepo(CHAIN_WK, chainSlicesWithS1Status('done'));
    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect(created.message).toContain('s1');
  });

  it('a slice whose depends_on row has a closed status refuses with a message that names an operator decision and not "build"', async () => {
    await setupChainRepo(CHAIN_WK, chainSlicesWithS1Status('cancelled'));
    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect(created.message).toContain('operator decision');
    expect(created.message).not.toContain('build');
  });

  it('a slice whose depends_on row was merged into HEAD earlier (its branch deleted) is created with no base_ref', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    git(repo, 'merge', '--ff-only', head.branch);
    git(repo, 'branch', '-d', head.branch);

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBeNull();
  });

  it('a requested row a chain member already delivers refuses SLICE_NOT_READY with reason already_delivered naming the handoff, with its own next step, and writes no handoff file', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(chainInput({ slice: 's1' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('already_delivered');
    expect(created.detail).toMatchObject({ handoff: 'HO-0001' });
    expect(created.message).toContain('HO-0001');
    expect(created.message).toContain('fix-up');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('a requested row whose delivery is merged into HEAD refuses SLICE_NOT_READY with reason already_delivered naming the handoff, with its own next step, and writes no handoff file', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    git(repo, 'merge', '--ff-only', head.branch);
    git(repo, 'branch', '-d', head.branch);
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(chainInput({ slice: 's1' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('already_delivered');
    expect(created.detail).toMatchObject({ handoff: 'HO-0001' });
    expect(created.message).toContain('HO-0001');
    expect(created.message).toContain('operator decision');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('a head whose stored evidence says fail refuses SLICE_NOT_READY with reason head_not_green and no handoff file is written', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'fail' });
    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('head_not_green');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('a head with no delivered run refuses SLICE_NOT_READY with reason no_head_evidence', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', hasDeliveredRun: false, storedEvidence: 'none' });
    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('no_head_evidence');
  });

  it('a fix-up call on a red head is created as before', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'fail' });
    const fixup = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1',
      base_ref: head.branch, fixup_context: 'F1: fix the red test',
    });
    expect(fixup.ok).toBe(true);
    if (!fixup.ok) return;
    const parsed = await parseHandoff(fixup.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(head.branch);
    expect(parsed.data.fixup_context).toBe('F1: fix the red test');
  });

  // A fix-up is built only on the chain end; naming an older member refuses INVALID_HANDOFF.
  it('a fix-up whose base_ref names an older chain member refuses INVALID_HANDOFF and the message gives the chain end', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const first = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    const second = await makeDeliveredHead({
      dir: repo, hoId: 'HO-0002', workItem: CHAIN_WK, slice: 's1', fromRef: first.branch,
      handoffExtra: { fixup_context: 'F1: fix it' },
    });
    const fixup = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1',
      base_ref: first.branch, fixup_context: 'F2: fix it again',
    });
    expect(fixup.ok).toBe(false);
    if (fixup.ok) return;
    expect(fixup.error).toBe('INVALID_HANDOFF');
    expect(fixup.message).toContain(second.branch);
    expect(fixup.message).toContain(first.branch);
  });

  // A fix-up repairs the last unmerged delivery; with none, it is an operator decision.
  it('a fix-up when the work item has no unmerged delivery refuses INVALID_HANDOFF', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const original = await createHandoff({ dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1' });
    if (!original.ok) throw new Error(original.message);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'original handoff, no delivery branch');

    const fixup = await createHandoff({
      dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1',
      base_ref: `dispatch/${original.data.handoffId}`, fixup_context: 'F1: fix it',
    });
    expect(fixup.ok).toBe(false);
    if (fixup.ok) return;
    expect(fixup.error).toBe('INVALID_HANDOFF');
    expect(fixup.message).toContain('operator decision');
  });

  // The limit lives in MAX_FIXUPS_PER_CHAIN; these tests build from the constant, never a literal.
  describe('the fix-up limit (MAX_FIXUPS_PER_CHAIN)', () => {
    /** Builds a chain of one slice delivery plus `fixupCount` fix-ups, newest head last. */
    async function buildChainWithFixups(fixupCount: number): Promise<{ branch: string; hoId: string }> {
      let head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
      for (let i = 0; i < fixupCount; i++) {
        const hoId = `HO-000${i + 2}`;
        head = await makeDeliveredHead({
          dir: repo, hoId, workItem: CHAIN_WK, slice: 's1', fromRef: head.branch,
          handoffExtra: { fixup_context: `F${i + 1}: fix it` },
        });
      }
      return { branch: head.branch, hoId: head.hoId };
    }

    it('a chain with one fewer fix-up than the limit accepts one more', async () => {
      await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
      const head = await buildChainWithFixups(MAX_FIXUPS_PER_CHAIN - 1);
      const fixup = await createHandoff({
        dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1',
        base_ref: head.branch, fixup_context: 'F-last: fix it',
      });
      expect(fixup.ok).toBe(true);
    });

    it('a chain at the limit refuses FIXUP_LIMIT, names each fix-up and the limit, and writes no handoff file', async () => {
      await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
      const head = await buildChainWithFixups(MAX_FIXUPS_PER_CHAIN);
      const before = await readdir(join(repo, 'wiki', 'handoffs'));

      const fixup = await createHandoff({
        dir: repo, subject: 'kb:dispatch', allowed_agents: ['claude'], wk: CHAIN_WK, slice: 's1',
        base_ref: head.branch, fixup_context: 'F-over: fix it',
      });
      expect(fixup.ok).toBe(false);
      if (fixup.ok) return;
      expect(fixup.error).toBe('FIXUP_LIMIT');
      for (let i = 0; i < MAX_FIXUPS_PER_CHAIN; i++) {
        expect(fixup.message).toContain(`HO-000${i + 2}`);
      }
      expect(fixup.message).toContain(String(MAX_FIXUPS_PER_CHAIN));
      expect((fixup.detail as { limit: number }).limit).toBe(MAX_FIXUPS_PER_CHAIN);
      expect((fixup.detail as { fixups: string[] }).fixups).toHaveLength(MAX_FIXUPS_PER_CHAIN);
      expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
    });
  });

  it('a call outside a git repository still refuses LOOKUP_FAILED', async () => {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${CHAIN_WK}.md`), chainWkText(CHAIN_WK, CHAIN_SLICES));
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'one.ts'), 'export {};\n');
    const created = await createHandoff(chainInput({ slice: 's1' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('LOOKUP_FAILED');
  });

  it('two delivered implement branches of the work item that do not contain each other refuse SLICE_NOT_READY with reason two_chain_heads, naming both, and write no handoff file', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    const first = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1' });
    const second = await makeDeliveredHead({ dir: repo, hoId: 'HO-0002', workItem: CHAIN_WK, slice: 's1' });
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('two_chain_heads');
    expect(created.message).toContain(first.branch);
    expect(created.message).toContain(second.branch);
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  it('refuses a record-shape problem (MISSING_FIELD) before any chain check, even with an undelivered depends_on row chained on a red head', async () => {
    const NO_ACCEPTANCE_SLICES = [
      '## Slices',
      '',
      '| id | title | write_scope | depends_on | validation | status |',
      '|----|-------|-------------|------------|------------|--------|',
      '| s1 | First slice | src/one.ts | | npm test | todo |',
      '| s2 | Second slice | src/two.ts | s1 | npm test | todo |',
      '',
      '### Slice s1',
      '',
      'Build the first slice.',
      '',
      '#### Acceptance',
      '',
      '- [ ] The first slice is done',
      '',
      '### Slice s2',
      '',
      'Build the second slice, with no Acceptance heading.',
      '',
    ].join('\n');
    await setupChainRepo(CHAIN_WK, NO_ACCEPTANCE_SLICES);
    await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'fail' });
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('MISSING_FIELD');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  // The following three tests pin when a validation command runs: a stored result for the
  // head commit is read and never run again (pass or fail), and a head with no stored result
  // is validated once. The command runs inside the host jail, so its output is only visible
  // through the committed evidence file, read back with readValidationEvidence.
  const TOKEN = 'KB_SLICE_CHAIN_VALIDATION_TOKEN';

  it('a stored passing evidence for the head is read, never re-run: the evidence file is byte-identical and the slice is created', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await registerValidationCommand(TOKEN);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'pass' });
    const evidencePath = validationEvidencePath(repo, head.hoId, head.runId);
    if (!evidencePath.ok) throw new Error(evidencePath.message);
    const before = await readFile(evidencePath.data, 'utf-8');
    expect(before).not.toContain(TOKEN);

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(true);

    const after = await readFile(evidencePath.data, 'utf-8');
    expect(after).toBe(before);
  }, 30_000);

  it('a stored failing evidence for the head is read, never re-run: the call refuses head_not_green and the evidence file is byte-identical', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await registerValidationCommand(TOKEN);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'fail' });
    const evidencePath = validationEvidencePath(repo, head.hoId, head.runId);
    if (!evidencePath.ok) throw new Error(evidencePath.message);
    const before = await readFile(evidencePath.data, 'utf-8');
    expect(before).not.toContain(TOKEN);

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('head_not_green');

    const after = await readFile(evidencePath.data, 'utf-8');
    expect(after).toBe(before);
  }, 30_000);

  it.skipIf(!BWRAP_FUNCTIONAL)('no stored evidence for the head produces it once: the file holds the token and the slice is created', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await registerValidationCommand(TOKEN);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'none' });

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(true);

    const evidencePath = validationEvidencePath(repo, head.hoId, head.runId);
    if (!evidencePath.ok) throw new Error(evidencePath.message);
    const evidence = await readValidationEvidence(evidencePath.data);
    if (!evidence.ok) throw new Error(evidence.message);
    if (evidence.data === null) throw new Error('expected evidence to be produced');
    expect(evidence.data.commands[0]?.stdout_tail).toContain(TOKEN);
  }, 30_000);

  /** A stored red evidence file for the head whose only failed step timed out. */
  async function writeTimedOutEvidence(hoId: string, runId: string, branch: string, sha: string): Promise<void> {
    const pathResult = validationEvidencePath(repo, hoId, runId);
    if (!pathResult.ok) throw new Error(pathResult.message);
    const evidence: ValidationEvidence = {
      schema_version: 1,
      handoff_id: hoId,
      run_id: runId,
      delivery_branch: branch,
      delivery_sha: sha,
      registry_fingerprint: 'sha256:fixture',
      started_at: '2026-12-21T00:00:00.000Z',
      completed_at: '2026-12-21T00:00:01.000Z',
      setup: null,
      commands: [
        {
          name: 'check',
          argv: ['sh', '-c', 'sleep 5'],
          network: false,
          exit_code: null,
          signal: null,
          timed_out: true,
          timeout_ms: 1_000,
          duration_ms: 1_000,
          stdout_tail: '',
          stderr_tail: '',
          output_truncated: false,
          result: 'fail',
          load_avg_1m: 0.5,
          cpu_count: 4,
        },
      ],
      outcome: 'fail',
    };
    await mkdir(dirname(pathResult.data), { recursive: true });
    await writeFile(pathResult.data, `${JSON.stringify(evidence, null, 2)}\n`, 'utf-8');
  }

  // A stored red result for the chain
  // head whose only failed step timed out is run again once by create-handoff, the evidence file
  // is rewritten, and the slice is created when the new result passes.
  it.skipIf(!BWRAP_FUNCTIONAL)('a stored red result for the head that only timed out is run again once: the evidence file is rewritten and the slice is created', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await registerValidationCommand(TOKEN);
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'none' });
    await writeTimedOutEvidence(head.hoId, head.runId, head.branch, head.sha);

    const evidencePath = validationEvidencePath(repo, head.hoId, head.runId);
    if (!evidencePath.ok) throw new Error(evidencePath.message);
    const before = await readFile(evidencePath.data, 'utf-8');
    expect(before).toContain('"timed_out": true');

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(true);

    const after = await readFile(evidencePath.data, 'utf-8');
    expect(after).not.toBe(before);
    const evidence = await readValidationEvidence(evidencePath.data);
    if (!evidence.ok) throw new Error(evidence.message);
    if (evidence.data === null) throw new Error('expected evidence to be produced');
    expect(evidence.data.outcome).toBe('pass');
    expect(evidence.data.commands[0]?.stdout_tail).toContain(TOKEN);
  }, 30_000);

  // A stored red result for the head that still only times out on rerun refuses, naming the
  // timeout — never a fix-up.
  it.skipIf(!BWRAP_FUNCTIONAL)('a stored red result for the head that times out again refuses SLICE_NOT_READY naming the timeout, never a fix-up', async () => {
    await setupChainRepo(CHAIN_WK, CHAIN_SLICES);
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', '.dispatch', 'validation.json'),
      JSON.stringify({ schema_version: 1, setup: null, commands: [{ name: 'check', argv: ['bash', '-c', 'sleep 5'], timeout_ms: 1_000 }] }),
    );
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: CHAIN_WK, slice: 's1', storedEvidence: 'none' });
    await writeTimedOutEvidence(head.hoId, head.runId, head.branch, head.sha);

    const created = await createHandoff(chainInput({ slice: 's2' }));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('head_not_green');
    expect(created.message).toContain('timed out');
    expect(created.message).not.toContain('fix-up');
  }, 30_000);
});
