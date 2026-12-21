import { describe, it, expect, afterEach } from 'vitest';
import { lint } from '../packages/wiki-core/src/index.js';
import { createBootstrappedRepo, writeRecord, type TmpRepo } from './helpers/tmp-repo.js';

const repos: TmpRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()?.cleanup();
});

async function repo(): Promise<TmpRepo> {
  const r = await createBootstrappedRepo('me/proj');
  repos.push(r);
  return r;
}

function initiative(dir: string): void {
  writeRecord(dir, 'wiki/initiatives/IN-0001.md', {
    id: 'IN-0001',
    title: 'One',
    status: 'in_progress',
    type: 'initiative',
    priority: 'medium',
    owner: 'test',
    created: '2026-12-01',
    updated: '2026-12-01',
  });
}

/** Builds one "## Hardening" row for a given `check` value. */
function row(num: number, check: string, notes = ''): string {
  const verdict = check === 'override' ? 'n/a' : 'pass';
  return `| ${num} | 2026-12-01 | ${check} | tester | ${verdict} | ${notes} |`;
}

/** Writes a fixture WK whose "## Hardening" table holds exactly `rows`. */
function wk(dir: string, id: string, rows: string[], status = 'todo'): void {
  const table = [
    '| # | date | check | by | verdict | notes |',
    '|---|------|-------|----|---------|-------|',
    ...rows,
  ].join('\n');
  const closedStatuses = ['done', 'cancelled', 'deprecated', 'duplicate', 'superseded', 'wont_do'];
  const box = closedStatuses.includes(status) ? '[x]' : '[ ]';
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
      initiative: 'IN-0001',
    },
    `## Objective\n\n## Acceptance criteria\n\n- ${box} do it\n\n## Hardening\n\n${table}\n`,
  );
}

async function diagnosticsFor(dir: string, id: string) {
  const result = await lint({ dir });
  expect(result.ok).toBe(true);
  if (!result.ok) return { warnings: [] as string[], errorCount: 0 };
  const file = `wiki/issues/${id}.md`;
  return {
    warnings: result.data.diagnostics
      .filter(d => d.code === 'HARDENING_EXTRA_ROUND' && d.file === file)
      .map(d => d.message),
    errorCount: result.data.diagnostics.filter(d => d.severity === 'error').length,
  };
}

describe('HARDENING_EXTRA_ROUND', () => {
  it('two spec-redteam and two spec-check rows is the normal pass: no warning', async () => {
    // Why: two rounds of each kind is within the allowed count, so nothing is unlicensed.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-redteam'),
      row(2, 'spec-redteam'),
      row(3, 'spec-check'),
      row(4, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings).toEqual([]);
    expect(errorCount).toBe(0);
  });

  it('a third spec-check with no override row warns, naming the row and the ordinal', async () => {
    // Why: a third round of one kind past the allowed count needs a licensing override row.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-check'),
      row(2, 'spec-check'),
      row(3, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('row "3"');
    expect(warnings[0]).toContain('spec-check 3');
    expect(errorCount).toBe(0);
  });

  it('an override row placed after the second round licenses the third: no warning', async () => {
    // Why: an override row sitting after the previous round of the same kind licenses the next one.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-check'),
      row(2, 'spec-check'),
      row(3, 'override', 'operator allows a third spec-check'),
      row(4, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings).toEqual([]);
    expect(errorCount).toBe(0);
  });

  it('an override row placed before the second round does not license the third', async () => {
    // Why: matching is positional — an override must sit after the round it licenses past, not before it.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-check'),
      row(2, 'override', 'operator allows a later spec-check'),
      row(3, 'spec-check'),
      row(4, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('row "4"');
    expect(warnings[0]).toContain('spec-check 3');
    expect(errorCount).toBe(0);
  });

  it('one override row licenses exactly one round, even when two kinds both need one', async () => {
    // Why: an override is consumed by the first eligible round that needs it, in table order, regardless of kind.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-redteam'),
      row(2, 'spec-redteam'),
      row(3, 'spec-check'),
      row(4, 'spec-check'),
      row(5, 'override', 'operator allows one more round'),
      row(6, 'spec-redteam'),
      row(7, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('spec-check 3');
    expect(errorCount).toBe(0);
  });

  it('an override row whose notes start with "stopped:" licenses nothing', async () => {
    // Why: a stopped-check row records a check that never returned; it uses no round and allows none.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'spec-check'),
      row(2, 'spec-check'),
      row(3, 'override', 'stopped: started before the second redteam'),
      row(4, 'spec-check'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('spec-check 3');
    expect(errorCount).toBe(0);
  });

  it('code-redteam rows neither count nor license: three of them warn nothing', async () => {
    // Why: code-redteam is a different check entirely and is excluded from the round count.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [
      row(1, 'code-redteam'),
      row(2, 'code-redteam'),
      row(3, 'code-redteam'),
    ]);
    const { warnings, errorCount } = await diagnosticsFor(r.dir, 'WK-0001');
    expect(warnings).toEqual([]);
    expect(errorCount).toBe(0);
  });

  it('a third spec-check on an inbox or done record warns nothing: the rule is status-scoped', async () => {
    // Why: the warning only runs on open work, not on inbox (not yet triaged) or done (closed) records.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [row(1, 'spec-check'), row(2, 'spec-check'), row(3, 'spec-check')], 'inbox');
    wk(r.dir, 'WK-0002', [row(1, 'spec-check'), row(2, 'spec-check'), row(3, 'spec-check')], 'done');
    const result = await lint({ dir: r.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const warnings = result.data.diagnostics.filter(
      d => d.code === 'HARDENING_EXTRA_ROUND' && (d.file === 'wiki/issues/WK-0001.md' || d.file === 'wiki/issues/WK-0002.md'),
    );
    expect(warnings).toEqual([]);
    const errorCount = result.data.diagnostics.filter(d => d.severity === 'error').length;
    expect(errorCount).toBe(0);
  });

  it('a third spec-check warns on in_progress, blocked and review records, one each', async () => {
    // Why: todo, in_progress, blocked and review are all open statuses the warning covers.
    const r = await repo();
    initiative(r.dir);
    wk(r.dir, 'WK-0001', [row(1, 'spec-check'), row(2, 'spec-check'), row(3, 'spec-check')], 'in_progress');
    wk(r.dir, 'WK-0002', [row(1, 'spec-check'), row(2, 'spec-check'), row(3, 'spec-check')], 'blocked');
    wk(r.dir, 'WK-0003', [row(1, 'spec-check'), row(2, 'spec-check'), row(3, 'spec-check')], 'review');
    const result = await lint({ dir: r.dir });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const id of ['WK-0001', 'WK-0002', 'WK-0003']) {
      const warnings = result.data.diagnostics.filter(
        d => d.code === 'HARDENING_EXTRA_ROUND' && d.file === `wiki/issues/${id}.md`,
      );
      expect(warnings.length).toBe(1);
    }
    const errorCount = result.data.diagnostics.filter(d => d.severity === 'error').length;
    expect(errorCount).toBe(0);
  });
});
