import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const repoRoot = path.resolve(__dirname, '..');
const templateText = fs.readFileSync(path.join(repoRoot, 'contract/templates/issue.md'), 'utf-8');
const plannerText = fs.readFileSync(path.join(repoRoot, 'contract/roles/planner.md'), 'utf-8');
const orchestratorText = fs.readFileSync(path.join(repoRoot, 'contract/roles/orchestrator.md'), 'utf-8');

const SLICES_RULE_PHRASE =
  'in a repo where dispatch is set up, every work item that will be built declares it, one row included; in a wiki-only repo it is optional';
const SLICE_STATUS_SENTENCE =
  '`status` reuses the WK status enum; `merge-delivery` writes `done` into each row the chain delivered when it ' +
  'merges. No dispatch gate reads `done` from this cell: a row is delivered only by its delivery. A closed status, ' +
  'set on the operator\'s ruling, drops the row.';
const PLANNER_SLICE_SIZE_SENTENCE =
  'Keep each work item small enough that one code review covers all its slices thoroughly; split a work item that is not into several work items.';
const ORCHESTRATOR_SLICE_SIZE_SENTENCE =
  'A work item is small enough for one code review to cover all its slices thoroughly; a work item that is not goes back to planning, it is not split by you.';

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('slices contract text', () => {
  // Why: the template named a merge-delivery write and an only-if-it-splits condition that no code enforces.
  it('drops the merge-delivery slice-status claim and the naturally-splits condition', () => {
    expect(templateText).not.toContain('written by merge-delivery');
    expect(templateText).not.toContain('naturally splits');
  });

  // Why: the rule must be pinned in both the body-sections list and the commented example, so a wording edit in either is caught.
  it('states the Slices rule phrase in both the body-sections list and the commented example', () => {
    expect(countOccurrences(templateText, SLICES_RULE_PHRASE)).toBeGreaterThanOrEqual(2);
  });

  // Why: no dispatch gate reads a slice row's status cell, so the template must say merge-delivery writes it as a copy.
  it('says merge-delivery writes a row\'s done status and no gate reads it', () => {
    expect(templateText).toContain(SLICE_STATUS_SENTENCE);
  });

  // Why: the planner must state the slice-size rule so a slice too big for one review is split before handoff.
  it('carries the slice-size rule in the planner role', () => {
    expect(plannerText).toContain(PLANNER_SLICE_SIZE_SENTENCE);
    expect(plannerText).not.toContain('Keep each slice small enough that one code review covers it thoroughly; split a slice that is not.');
  });

  // Why: the orchestrator must send an over-large slice back to planning rather than split it itself.
  it('carries the slice-size rule in the orchestrator role', () => {
    expect(orchestratorText).toContain(ORCHESTRATOR_SLICE_SIZE_SENTENCE);
    expect(orchestratorText).not.toContain('A slice is small enough for one code review to cover thoroughly; a slice that is not goes back to planning, it is not split by you.');
  });

  // Why: the slices are one build chain with one review, so the template must not call a slice a merge unit.
  it('no longer calls a slice a merge unit', () => {
    expect(templateText).not.toContain('merge units');
  });
});
