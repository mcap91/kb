import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const repoRoot = path.resolve(__dirname, '..');
const templateText = fs.readFileSync(path.join(repoRoot, 'install/wiki/templates/issue.md'), 'utf-8');
const plannerText = fs.readFileSync(path.join(repoRoot, 'agents/planner/prompt.md'), 'utf-8');
const orchestratorText = fs.readFileSync(path.join(repoRoot, 'agents/orchestrator/prompt.md'), 'utf-8');

const RESUME_READ_EVERY_ITEM_SENTENCE =
  "After each implement run, before the next slice, read the delivered diff against every acceptance item of " +
  "the slice: an item that is missing or wrong is unmet, even when the tests pass. The worker's report is " +
  'diagnosis that helps this reading, never the decision.';
const RESUME_NEVER_FIXUP_SENTENCE =
  'A slice with an unmet item is resumed, never repaired by a fix-up: dispatch the same `work_item` and `slice` ' +
  "again (with `fixup_context` when the chain end is a fix-up), with `resume: true` when the work item's branch " +
  "ends in a delivery of that slice, and without it when the branch ends in that slice's kept work " +
  '(`unfinished:` commits) or the run committed nothing.';
const ACCEPTANCE_EVIDENCE_SENTENCE =
  'Code also checks every acceptance item that ends with ``Check: test `<path>` "<name>"``: while a named test ' +
  "of the chain end's slice is missing or failing, `dispatch` refuses the next slice and the review " +
  '`SLICE_NOT_READY` (`evidence_unmet`), and `merge-delivery` refuses while a named test of any slice of the ' +
  "chain is; answer it as its next step says, with `resume: true` on the chain end's slice, never with a " +
  "fix-up. A named test of an earlier slice that a later slice changed on purpose needs the operator's " +
  'override at the merge. Items whose check is in words stay yours to read after each run.';
const FIXUP_AFTER_RESUME_SENTENCE =
  'A fix-up repairs a review finding, or a red test in a ' +
  'slice whose items are met. After a resume of a delivery that a finished review covered, the chain takes a ' +
  'new review: the replaced review no longer counts for the chain, so its findings need no judgment.';
const SLICE_ADD_OR_SPLIT_SENTENCE =
  'When a work item is too large to build as it is sliced, you may add or split slice rows and their sections ' +
  'in the work item record you build; you never send a work item back to planning.';
const KEPT_WORK_NO_SPLIT_SENTENCE =
  "While a slice has kept work (the work item's branch ends in `unfinished:` commits of it), you do not split, " +
  "merge or repartition that slice's row: you dispatch the same slice again, after raising " +
  "`worker_timeout_seconds` when the watchdog killed the run; restoring the row's `write_scope` to cover the " +
  'kept work stays allowed.';

const SLICES_RULE_PHRASE =
  'in a repo where dispatch is set up, every work item that will be built declares it, one row included; in a wiki-only repo it is optional';
const SLICE_STATUS_SENTENCE =
  '`status` reuses the WK status enum; `merge-delivery` writes `done` into each row the chain delivered when it ' +
  'merges. No dispatch gate reads `done` from this cell: a row is delivered only by its delivery. A closed status, ' +
  'set on the operator\'s ruling, drops the row.';
const PLANNER_SLICE_SIZE_SENTENCE =
  'Keep each work item small enough that one code review covers all its slices thoroughly; split a work item that is not into several work items.';
const WORK_ITEM_STANDARD = [
  'A work item is one atomic unit of build work, not an initiative or a plan, and it leaves planning only when it meets this standard. Its acceptance criteria are focused, and each one names its check: a command, a test or a live proof, and the result it expects. It has at most four slices; work that needs more becomes several work items. A `## Success, failure, stop` section, directly after `## Objective`, states before anything runs what success, failure and stop mean for this work item, and the record\'s `type` field picks the definitions:',
  '',
  '- Build (`bug`, `feature`, `task`, `chore`, `docs`, `infra`, `migration`). Success: every acceptance criterion passes, each shown by the check it names; it does not restate the objective. Failure: evidence, named before the build, that shows the approach does not work, such as a live proof that still shows the bug after the merge. Stop: a fix-up limit, a budget or a time limit is reached, a change is needed outside the write scope, or a design decision is open. A work item whose acceptance criteria fix its result before it runs is a build, even when it carries a live proof.',
  '- Investigation (`investigation`: work whose result is unknown until it runs, such as exploratory, undefined, live-capture or optimization work). Success: the question is answered with evidence, whichever way the answer goes. Failure: the method cannot answer the question. Stop: a budget written up front in numbers, such as runs, slices, hours or dollars. An investigation closes with an `## Outcome` section that says what it found and what follows; at its budget the agent writes that section and halts.',
  '',
  'A Stop is a pause, never a verdict. A red test, a review finding, a fix-up, a refused run or a reached limit is never a Failure: the work item halts, and the operator rules one of three things: continue, re-plan, or record a failure. An agent never turns a Stop into a Failure. When the Failure condition holds, shown by the evidence it names, the work item ends there: what follows is a new work item, or a change of direction that the operator rules, never more slices or more fix-ups on the failed work item.',
].join('\n');
const TEMPLATE_GUIDE_LINE =
  '  Success, failure, stop — written before anything runs; the type field picks the definitions. Build (every type but investigation; work whose acceptance criteria fix its result before it runs stays a build, even with a live proof): Success, every acceptance criterion passes, each shown by the check it names; Failure, evidence named before the build that shows the approach does not work; Stop, a fix-up limit, budget or time limit is reached, a change is needed outside the write scope, or a design decision is open. Investigation (a result unknown until it runs): Success, the question is answered with evidence; Failure, the method cannot answer it; Stop, a budget written up front in numbers (runs, slices, hours or dollars), at which the agent writes what it found in an "## Outcome" section and halts. A Stop is a pause for the operator\'s ruling (continue, re-plan or record a failure), never a Failure. A failed work item ends in a new work item or a change of direction, never in more slices or fix-ups.';
const TEMPLATE_SLICE_LIMIT_SENTENCE =
  'A work item has at most four slices; work that needs more is several work items.';
const TEMPLATE_ACCEPTANCE_LINE =
  '  Acceptance  — testable criteria that define "done"; each names its check (a command, a test or a live proof) and the result it expects.';
const TEMPLATE_SECTION = [
  '## Objective',
  '',
  '## Success, failure, stop',
  '',
  '- Success: _build: every acceptance criterion passes, each shown by its check; investigation: the question is answered with evidence_',
  '- Failure: _the evidence, named before the work runs, that shows the approach does not work; a reached limit is a Stop, never a Failure_',
  '- Stop: _where work halts for the operator\'s ruling; an investigation names its budget up front, in numbers_',
  '',
  '## Scope',
].join('\n') + '\n';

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

  // Why: the orchestrator never sends a work item back to planning; it adds slices itself instead.
  it('never sends a work item back to planning', () => {
    expect(orchestratorText).not.toContain('goes back to planning');
    expect(orchestratorText).not.toContain('not split by you');
    expect(orchestratorText).toContain('you never send a work item back to planning');
  });

  // Why: the four conditions on a slice edit, the two reads before writing a slice, and the slice-limit stop must all be stated.
  it('states the four slicing conditions, the two reads before writing a slice, and the slice-limit stop', () => {
    const normalized = orchestratorText.replace(/\s+/g, ' ');
    expect(normalized).toContain('the objective, the scope and the acceptance criteria do not change');
    expect(normalized).toContain('the work item has at most four slices after the edit');
    expect(normalized).toContain('each slice you write has its section, an acceptance list and a validation command');
    expect(normalized).toContain('a Notes entry says what you changed and why');
    expect(normalized).toContain('read the Slices guide of `wiki/templates/issue.md`');
    expect(orchestratorText).not.toContain('docs/engineering_guidelines.md');
    expect(normalized).toContain('a work item needs more than four slices');
  });

  // Why: the slices are one build chain with one review, so the template must not call a slice a merge unit.
  it('no longer calls a slice a merge unit', () => {
    expect(templateText).not.toContain('merge units');
  });

  // Why: every stop-list case must reach the operator through the escalation statement, through the overseer
  // when one is present, and the operator alone decides whether a stopped work item is planned again.
  it('routes every stop-list case to the operator through the escalation statement, and the operator decides whether the work item is planned again', () => {
    const normalized = orchestratorText.replace(/\s+/g, ' ');
    expect(normalized).toContain('wiki/templates/escalation.md');
    expect(normalized).toContain('through the overseer when one is present');
    expect(normalized).toContain('The operator, not you, decides whether the work item is planned again.');
  });

  // Why: the planner must state the work-item standard once, after the slice-size sentence, directly before "## Each decision".
  it('carries the work-item standard once, after the slice-size sentence, directly before "## Each decision"', () => {
    expect(countOccurrences(plannerText, WORK_ITEM_STANDARD)).toBe(1);
    expect(plannerText.indexOf(WORK_ITEM_STANDARD)).toBeGreaterThan(plannerText.indexOf(PLANNER_SLICE_SIZE_SENTENCE));
    expect(countOccurrences(plannerText, WORK_ITEM_STANDARD + '\n\n## Each decision')).toBe(1);
  });

  // Why: the template body must carry the Success, failure, stop section exactly once, between Objective and Scope.
  it('carries the Success, failure, stop section exactly once', () => {
    expect(countOccurrences(templateText, TEMPLATE_SECTION)).toBe(1);
  });

  // Why: the authoring guide must describe the new section and the slice/acceptance changes so an author reads them before filling in the template.
  it('describes the Success, failure, stop section and the slice/acceptance changes in the authoring guide', () => {
    expect(templateText).toContain(
      '  Objective   — 1-2 sentences: what this work accomplishes and why.\n' + TEMPLATE_GUIDE_LINE + '\n',
    );
    expect(countOccurrences(templateText, TEMPLATE_SLICE_LIMIT_SENTENCE + ' See the commented example below Notes.')).toBe(1);
    expect(countOccurrences(templateText, TEMPLATE_ACCEPTANCE_LINE + '\n')).toBe(1);
  });

  // Why: the orchestrator must read every acceptance item after each run, resume an unmet one instead of
  // repairing it as a fix-up, and never split a slice row that still holds kept work.
  it('reads every acceptance item, resumes an unmet one, and never splits a slice with kept work', () => {
    const normalized = orchestratorText.replace(/\s+/g, ' ');
    const collapse = (s: string) => s.replace(/\s+/g, ' ');
    expect(countOccurrences(normalized, collapse(RESUME_READ_EVERY_ITEM_SENTENCE))).toBe(1);
    expect(countOccurrences(normalized, collapse(RESUME_NEVER_FIXUP_SENTENCE))).toBe(1);
    expect(countOccurrences(normalized, collapse(ACCEPTANCE_EVIDENCE_SENTENCE))).toBe(1);
    expect(countOccurrences(normalized, collapse(FIXUP_AFTER_RESUME_SENTENCE))).toBe(1);
    expect(normalized.indexOf(collapse(ACCEPTANCE_EVIDENCE_SENTENCE))).toBeGreaterThan(
      normalized.indexOf(collapse(RESUME_NEVER_FIXUP_SENTENCE)),
    );
    expect(countOccurrences(normalized, collapse(SLICE_ADD_OR_SPLIT_SENTENCE))).toBe(1);
    expect(countOccurrences(normalized, collapse(KEPT_WORK_NO_SPLIT_SENTENCE))).toBe(1);
    expect(normalized.indexOf(collapse(KEPT_WORK_NO_SPLIT_SENTENCE))).toBeGreaterThan(
      normalized.indexOf(collapse(SLICE_ADD_OR_SPLIT_SENTENCE)),
    );
    expect(orchestratorText).not.toContain('a slice comes back unfinished');
  });

  // Why: the template, the planner and the orchestrator must all state the acceptance-evidence form a test can show.
  it('states the acceptance-evidence form in the template, the planner role and the orchestrator role', () => {
    const acceptanceLine = '  Acceptance  — testable criteria that define "done"; each names its check (a command, a test or a live proof) and the result it expects.';
    const t1 = '                An item that a test shows ends with Check: test `<path>` "<name>": the test file and the name, a plain string, of the test the worker writes; an item that no test can show names its check in words.';
    expect(countOccurrences(templateText, acceptanceLine + '\n' + t1 + '\n')).toBe(1);
    const t2 = '- _what the test must show, and the wrong behavior it rejects_. Check: test `path/to/file.test.ts` "rejects an empty name"';
    expect(templateText).toContain(t2);

    const p1 =
      'An acceptance item that a test can show states what the test must demonstrate and which wrong behavior it must reject, and ends with ``Check: test `<path>` "<name>"`` (several tests: entries joined by `; `): `<path>` is the test file from the repository root, and `<name>` is the name of the test, a plain string with no quote, backtick or backslash, that the test\'s file holds literally: a title built at run time by `it.each`, a template string or concatenation cannot be named. The worker writes that test, with that name, in that file, and chooses its data, assertions and structure; you write no test code. After each delivery, code checks that each named test of the chain is in the delivered file and passed in the registered test command\'s JUnit report, and holds back the work item\'s next step while one is missing or failing. An item that no test can show, such as a doc sentence or a live proof, names its check in words, and the orchestrator reads it. The form is the same at every planning depth; in a repository whose registered test command writes no JUnit report, every check stays in words.';
    const plannerNormalized = plannerText.replace(/\s+/g, ' ');
    expect(plannerNormalized).toContain(p1.replace(/\s+/g, ' '));

    const orchestratorNormalized = orchestratorText.replace(/\s+/g, ' ');
    expect(orchestratorNormalized).toContain(ACCEPTANCE_EVIDENCE_SENTENCE.replace(/\s+/g, ' '));
  });
});
