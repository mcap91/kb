/**
 * What does building these work items (and, optionally, these branches) at the same time touch?
 * For each pair of work items it reports: whether both have a write scope to compare, any
 * `depends_on`/`blocks` link between them, any path both write, and any path one writes that the
 * other's plan reads. For each branch named, a trial merge with `HEAD`; for each pair of branches,
 * a trial merge of one into the other. A shared or stale path is reported, never a failure: the
 * result's `passed` is false only on a dependency link or a trial merge conflict. Writes nothing;
 * every trial merge runs through `work-item-chain.ts`'s `trialMerge`, which itself writes objects
 * to the store only and moves no ref.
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

/**
 * The four pair checks, with the same meaning as the script's own `checkPair`. `scoped`,
 * `shared-write` and `stale-plan` only ever report what they find — a shared or stale path never
 * holds a build back, so each carries `pass: true` regardless of what it names; only `dependency`
 * can fail a pair.
 */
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
      pass: true,
      detail: unscoped.length > 0 ? `no write scope to compare: ${unscoped.join(', ')}` : 'both',
    },
    {
      check: 'dependency',
      subjects,
      pass: !linked,
      detail: linked ? `${a.id} and ${b.id} are linked by depends_on or blocks` : 'none',
    },
    { check: 'shared-write', subjects, pass: true, detail: shared.join(', ') || 'none' },
    { check: 'stale-plan', subjects, pass: true, detail: stale.join('; ') || 'none' },
  ];
}

/**
 * `workItems` + `branches` together must name at least two subjects; fewer refuses
 * `MISSING_FIELD`, as does a work item id not shaped `/^WK-\d{4}$/`. A missing work-item record
 * refuses `FILE_NOT_FOUND`; a `## Slices` table that does not parse refuses `PARSE_ERROR`,
 * naming the record; a branch ref git cannot resolve refuses `LOOKUP_FAILED` (from `trialMerge`
 * itself). None of this is a refusal: the result is always `ok`. `passed` is false only when a
 * `dependency` check finds a link, or a `merge-head`/`merge-branches` trial merge conflicts —
 * `scoped`, `shared-write` and `stale-plan` always report `pass: true`, whatever they name.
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
    // Only `dependency`, `merge-head` and `merge-branches` can carry `pass: false` (checkPair
    // always reports `scoped`/`shared-write`/`stale-plan` as `pass: true`), so this is exactly
    // "no dependency link and no trial-merge conflict" — never "no shared or stale path".
    passed: checks.every((check) => check.pass),
    checks,
    items: items.map((item) => ({ id: item.id, writes: item.writes })),
  });
}
