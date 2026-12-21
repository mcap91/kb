import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lint } from '../packages/wiki-core/src/index.js';
import { createBootstrappedRepo, writeRecord, type TmpRepo } from './helpers/tmp-repo.js';

const repos: TmpRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()?.cleanup();
});

async function repo(dispatch = false): Promise<TmpRepo> {
  const r = await createBootstrappedRepo('me/proj');
  repos.push(r);
  if (dispatch) fs.mkdirSync(path.join(r.dir, 'wiki', '.dispatch'), { recursive: true });
  return r;
}

/** Writes a fixture WK whose "## Resolutions" table holds exactly one row with the given cold check and choice. */
function wk(dir: string, id: string, coldCheck: string, status = 'todo', choice = 'chosen it'): void {
  const table = [
    '| # | date | seat | question | searched | evidence | options | choice | reason | cold check |',
    '|---|---|---|---|---|---|---|---|---|---|',
    `| 1 | 2026-12-01 | tester | a question | nowhere | none | a, b | ${choice} | reason | ${coldCheck} |`,
  ].join('\n');
  writeRecord(
    dir,
    `wiki/issues/${id}.md`,
    {
      id,
      title: `Title ${id}`,
      type: 'task',
      status,
      priority: 'medium',
      owner: 'test',
      created: '2026-12-01',
      updated: '2026-12-01',
    },
    `## Objective\n\n## Acceptance criteria\n\n- [ ] do it\n\n## Resolutions\n\n${table}\n`,
  );
}

async function diagnosticsFor(dir: string, id: string) {
  const result = await lint({ dir });
  expect(result.ok).toBe(true);
  if (!result.ok) return [] as { code: string; severity: string; message: string }[];
  const file = `wiki/issues/${id}.md`;
  return result.data.diagnostics.filter(d => d.file === file && d.code.startsWith('RESOLUTIONS_'));
}

describe('RESOLUTIONS_COLD_CHECK_PENDING and pending\'s interaction with RESOLUTIONS_INVALID_VALUE', () => {
  it('a pending row on an inbox WK in the dispatch layer draws no RESOLUTIONS_* diagnostic', async () => {
    const r = await repo(true);
    wk(r.dir, 'WK-0001', 'pending', 'inbox');
    const diags = await diagnosticsFor(r.dir, 'WK-0001');
    expect(diags).toEqual([]);
  });

  it('a pending row on a todo, in_progress, blocked or review WK in the dispatch layer warns once each', async () => {
    const r = await repo(true);
    const statuses = ['todo', 'in_progress', 'blocked', 'review'];
    let n = 1;
    for (const status of statuses) {
      const id = `WK-000${n}`;
      wk(r.dir, id, 'pending', status);
      n += 1;
    }
    for (const id of ['WK-0001', 'WK-0002', 'WK-0003', 'WK-0004']) {
      const diags = await diagnosticsFor(r.dir, id);
      expect(diags.length).toBe(1);
      expect(diags[0].code).toBe('RESOLUTIONS_COLD_CHECK_PENDING');
      expect(diags[0].severity).toBe('warning');
      expect(diags[0].message).toContain('row "1"');
    }
  });

  it('a pass row on a todo WK in the dispatch layer draws no RESOLUTIONS_* diagnostic', async () => {
    const r = await repo(true);
    wk(r.dir, 'WK-0001', 'pass', 'todo');
    const diags = await diagnosticsFor(r.dir, 'WK-0001');
    expect(diags).toEqual([]);
  });

  it('a pending row on a todo WK outside the dispatch layer draws no RESOLUTIONS_* diagnostic', async () => {
    const r = await repo(false);
    wk(r.dir, 'WK-0001', 'pending', 'todo');
    const diags = await diagnosticsFor(r.dir, 'WK-0001');
    expect(diags).toEqual([]);
  });

  it('contract/lint.md\'s Resolutions Rules section names every RESOLUTIONS_* code lint.ts emits', () => {
    const lintMd = fs.readFileSync(path.join(__dirname, '..', 'contract', 'lint.md'), 'utf8');
    const start = lintMd.indexOf('## Resolutions Rules');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = lintMd.slice(start + '## Resolutions Rules'.length);
    const nextHeadingMatch = rest.match(/^## /m);
    const section = nextHeadingMatch
      ? rest.slice(0, nextHeadingMatch.index)
      : rest;

    const lintTs = fs.readFileSync(
      path.join(__dirname, '..', 'packages', 'wiki-core', 'src', 'lint.ts'),
      'utf8',
    );
    const codes = new Set<string>();
    for (const m of lintTs.matchAll(/'(RESOLUTIONS_[A-Z_]+)'/g)) {
      codes.add(m[1]);
    }
    expect(codes.size).toBeGreaterThanOrEqual(4);

    for (const code of codes) {
      expect(section).toContain(code);
    }
    expect(section).not.toContain('These two rules');
    expect(section).not.toContain('exactly one `choice` value');
  });

  it('a pending row whose choice is unresolved is an error, not a warning, and runs with or without the dispatch layer', async () => {
    const withDispatch = await repo(true);
    wk(withDispatch.dir, 'WK-0001', 'pending', 'todo', 'unresolved');
    const diagsWith = await diagnosticsFor(withDispatch.dir, 'WK-0001');
    expect(diagsWith.length).toBe(1);
    expect(diagsWith[0].code).toBe('RESOLUTIONS_INVALID_VALUE');
    expect(diagsWith[0].severity).toBe('error');

    const withoutDispatch = await repo(false);
    wk(withoutDispatch.dir, 'WK-0001', 'pending', 'todo', 'unresolved');
    const diagsWithout = await diagnosticsFor(withoutDispatch.dir, 'WK-0001');
    expect(diagsWithout.length).toBe(1);
    expect(diagsWithout[0].code).toBe('RESOLUTIONS_INVALID_VALUE');
    expect(diagsWithout[0].severity).toBe('error');
  });
});
