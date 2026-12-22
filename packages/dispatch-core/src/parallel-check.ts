/**
 * Can these work items (and, optionally, these branches) be built at the same time? For each
 * pair of work items it checks: both have a write scope to compare, no dependency between them,
 * no path both write, and no path one writes that the other's plan reads. For each branch named,
 * a trial merge with `HEAD`; for each pair of branches, a trial merge of one into the other.
 * Writes nothing; every trial merge runs through `work-item-chain.ts`'s `trialMerge`, which
 * itself writes objects to the store only and moves no ref.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseFrontmatter, readSlices, TERMINAL_PREDECESSOR_STATUSES } from '@kb/wiki-core';

import { ok, fail, type DispatchResult } from './errors.js';
import { trialMerge } from './work-item-chain.js';

export type ParallelCheckKind = 'scoped' | 'dependency' | 'shared-write' | 'stale-plan' | 'merge-head' | 'merge-branches';

export interface ParallelCheckFinding {
  check: ParallelCheckKind;
  subjects: string[];
  pass: boolean;
  detail: string;
}

export interface ParallelCheckResult {
  passed: boolean;
  checks: ParallelCheckFinding[];
  /** Each checked work item's id and resolved write scope — what an MCP caller warns on against its own loaded source trees. */
  items: { id: string; writes: string[] }[];
}

export interface ParallelCheckOpts {
  dir: string;
  workItems: string[];
  branches?: string[];
}

interface Item {
  id: string;
  dependsOn: string[];
  blocks: string[];
  writes: string[];
  reads: string[];
}

const WK_ID_PATTERN = /^WK-\d{4}$/;

/** Strip a leading `./` and a trailing `/`. */
function trim(p: string): string {
  return p.replace(/^\.\//, '').replace(/\/+$/, '');
}

/** True when one path is the other or lies under it; a shared name prefix (`src/a` vs `src/ab`) never overlaps. */
export function overlaps(a: string, b: string): boolean {
  const [x, y] = [trim(a), trim(b)];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

function hits(as: readonly string[], bs: readonly string[]): string[] {
  return as.filter((a) => bs.some((b) => overlaps(a, b)));
}

/** A frontmatter value that is not an array reads as an empty list. */
function listField(data: Record<string, unknown>, key: string): string[] {
  const value = data[key];
  return Array.isArray(value) ? value.map((v) => String(v)) : [];
}

async function readItem(dir: string, id: string): Promise<DispatchResult<Item>> {
  const relativePath = `wiki/issues/${id}.md`;
  let text: string;
  try {
    text = await readFile(join(dir, relativePath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${relativePath} not found in ${dir}.`, err);
  }

  const slices = readSlices(text);
  if (!slices.ok) return fail('PARSE_ERROR', `${relativePath}: ${slices.message}`, slices);

  const parsed = parseFrontmatter(text);
  const data = parsed?.data ?? {};
  const openRows = slices.data.filter((row) => !TERMINAL_PREDECESSOR_STATUSES.has(row.status));
  const writes = [...listField(data, 'write_scope'), ...openRows.flatMap((row) => row.write_scope)];
  return ok({
    id,
    dependsOn: listField(data, 'depends_on'),
    blocks: listField(data, 'blocks'),
    writes: [...new Set(writes)],
    reads: listField(data, 'repo_paths'),
  });
}

/** The four pair checks, with the same meaning as the script's own `checkPair`. */
function checkPair(a: Item, b: Item): ParallelCheckFinding[] {
  const subjects = [a.id, b.id];
  const linked =
    a.dependsOn.includes(b.id) || a.blocks.includes(b.id) || b.dependsOn.includes(a.id) || b.blocks.includes(a.id);
  const shared = hits(a.writes, b.writes);
  const stale = [
    ...hits(a.writes, b.reads).map((p) => `${a.id} writes ${p}, read by ${b.id}`),
    ...hits(b.writes, a.reads).map((p) => `${b.id} writes ${p}, read by ${a.id}`),
  ];
  const unscoped = [a, b].filter((x) => x.writes.length === 0).map((x) => x.id);
  return [
    {
      check: 'scoped',
      subjects,
      pass: unscoped.length === 0,
      detail: unscoped.length > 0 ? `no write scope to compare: ${unscoped.join(', ')}` : 'both',
    },
    {
      check: 'dependency',
      subjects,
      pass: !linked,
      detail: linked ? `${a.id} and ${b.id} are linked by depends_on or blocks` : 'none',
    },
    { check: 'shared-write', subjects, pass: shared.length === 0, detail: shared.join(', ') || 'none' },
    { check: 'stale-plan', subjects, pass: stale.length === 0, detail: stale.join('; ') || 'none' },
  ];
}

/**
 * `workItems` + `branches` together must name at least two subjects; fewer refuses
 * `MISSING_FIELD`, as does a work item id not shaped `/^WK-\d{4}$/`. A missing work-item record
 * refuses `FILE_NOT_FOUND`; a `## Slices` table that does not parse refuses `PARSE_ERROR`,
 * naming the record; a branch ref git cannot resolve refuses `LOOKUP_FAILED` (from `trialMerge`
 * itself). A failed check is never a refusal: the result is `ok` with that check marked failed.
 */
export async function parallelCheck(opts: ParallelCheckOpts): Promise<DispatchResult<ParallelCheckResult>> {
  const { dir, workItems } = opts;
  const branches = opts.branches ?? [];

  if (workItems.length + branches.length < 2) {
    return fail('MISSING_FIELD', 'parallel-check needs at least two subjects in all, from work items and branches together.');
  }

  const badIds = workItems.filter((id) => !WK_ID_PATTERN.test(id));
  if (badIds.length > 0) {
    return fail('MISSING_FIELD', `Each work item id must match /^WK-\\d{4}$/; got: ${badIds.join(', ')}.`);
  }

  const items: Item[] = [];
  for (const id of workItems) {
    const read = await readItem(dir, id);
    if (!read.ok) return read;
    items.push(read.data);
  }

  const checks: ParallelCheckFinding[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      checks.push(...checkPair(items[i]!, items[j]!));
    }
  }

  for (const branch of branches) {
    const trial = await trialMerge(dir, 'HEAD', branch);
    if (!trial.ok) return trial;
    checks.push({
      check: 'merge-head',
      subjects: [branch],
      pass: trial.data.conflicts.length === 0,
      detail: trial.data.conflicts.join(', ') || 'none',
    });
  }

  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const a = branches[i]!;
      const b = branches[j]!;
      const trial = await trialMerge(dir, a, b);
      if (!trial.ok) return trial;
      checks.push({
        check: 'merge-branches',
        subjects: [a, b],
        pass: trial.data.conflicts.length === 0,
        detail: trial.data.conflicts.join(', ') || 'none',
      });
    }
  }

  return ok({
    passed: checks.every((check) => check.pass),
    checks,
    items: items.map((item) => ({ id: item.id, writes: item.writes })),
  });
}
