/**
 * Pins the one-full-suite-per-delivery cadence in every text a planner, a worker and an
 * orchestrator read: the old "run the full suite before you deliver" cadence is gone, and the
 * page, the planner role, the templates, the implement framing, the managed guides and the
 * dispatch reference all agree that the host's run of the registered validation is the one full
 * run, while a worker runs only the commands its own task names.
 *
 * In the style of tests/slices-contract-text.test.ts: files are read from the repository root and
 * whitespace is collapsed before each match.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';

const repoRoot = path.resolve(__dirname, '..');

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
}

function collapsed(relPath: string): string {
  return readFile(relPath).replace(/\s+/g, ' ');
}

const parallelTestsCollapsed = collapsed('contract/parallel_tests.md');
const plannerCollapsed = collapsed('contract/roles/planner.md');
const issueTemplateCollapsed = collapsed('contract/templates/issue.md');
const handoffTemplateCollapsed = collapsed('contract/templates/handoff.md');
const implementPromptCollapsed = collapsed('contract/agents/implement/prompt.md');
const dispatchBlockCollapsed = collapsed('contract/agent-instructions/dispatch.md');
const agentsCollapsed = collapsed('AGENTS.md');
const claudeCollapsed = collapsed('CLAUDE.md');
const protocolCollapsed = collapsed('docs/dispatch-protocol.md');
const referenceCollapsed = REFERENCE.replace(/\s+/g, ' ');

describe('point 1: contract/parallel_tests.md and its docs/ copy', () => {
  // Why: the two old cadence sentences named by the task must be gone from both copies.
  it('drops "Run the full suite once, on the final diff, before you deliver" and "Keep the full run on every slice"', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).not.toContain('Run the full suite once, on the final diff, before you deliver');
      expect(text).not.toContain('Keep the full run on every slice');
    }
  });

  // Why: "Worker cadence" must state the new rule: focused commands while editing, full suite only
  // when the task names it, and the host runs the registered validation on every delivery.
  it('states the new "Worker cadence": focused commands while editing, full suite only when named, host validates every delivery', () => {
    expect(parallelTestsCollapsed).toContain(
      "The worker runs the commands its task's Validation section names, while it edits and before it delivers.",
    );
    expect(parallelTestsCollapsed).toContain('It runs the full suite only when its task names the full suite.');
    expect(parallelTestsCollapsed).toContain('The host runs the registered validation on every delivery.');
  });

  // Why: the table must name who starts each run, where, when, and what only it catches, for every
  // run of a suite in a build chain, including the two red-result reruns and the merge/CI/review facts.
  it('carries one table of every run of a suite in a build chain, naming who, where, when and what only it catches', () => {
    for (const phrase of [
      'Who starts it',
      'Where it runs',
      'What only it catches',
      'The worker jail',
      'A failure in the code the worker changed, repaired inside its own run',
      'The validation jail',
      'A red delivery, which is never merged',
      "the same steps also run on the delivery's base commit",
      'to tell whether the delivery introduced the failure',
      'Only when the merge is not a fast-forward and the target branch changed more than wiki record files since the branch was cut',
      'Two branches green alone and red together',
      'The host, no jail',
      'Green in the jail and red on the host',
      'A code review runs no suite.',
    ]) {
      expect(parallelTestsCollapsed).toContain(phrase);
    }
  });

  // Why: the lane rule must be stated as arithmetic, with both examples from the ruling.
  it('states the lane rule as arithmetic, with the 8/4/2 and 16/4/4 examples', () => {
    expect(parallelTestsCollapsed).toContain(
      'The full suites running at once, times the worker cap of one suite, stay at or under the host\'s vCPUs',
    );
    expect(parallelTestsCollapsed).toContain('on 8 vCPUs with a cap of 4, two suites run at once');
    expect(parallelTestsCollapsed).toContain('on 16 vCPUs with a cap of 4, four suites run at once');
    expect(parallelTestsCollapsed).toContain('a session runs no full suite of its own while builds fill the host');
  });

  // Why: the pytest recipe's cap line must take its value from the lane rule alone, and the old
  // "two suites share the host" reason and the "half the host's vCPUs" rule must both be gone.
  it('ties the pytest cap to the lane rule alone and drops the old two-suite reason and "half the host" rule from that line', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).toContain(
        'The cap: the lane rule above sets it, the host\'s vCPUs divided by the number of full suites that run at once (4 on 8 vCPUs with two suites at once, 4 on 16 vCPUs with four).',
      );
      expect(text).not.toContain(
        "Two suites often share the host at once, the host's registered validation and a session's or worker's own run",
      );
      expect(text.toLowerCase()).not.toContain('half the host');
    }
  });

  // Why: the opening paragraph must no longer claim the worker runs the suite before it delivers.
  it('no longer claims in the opening paragraph that the worker runs the suite before it delivers', () => {
    expect(parallelTestsCollapsed).not.toContain('the worker runs the suite while it edits and before it delivers');
  });

  // Why (fix-up finding F1, part a): the "One setting" section must no longer claim the worker runs
  // the full suite; it must still say a value in the suite config reaches every runner of the full
  // suite and a value anywhere else reaches one, naming the runners of the full suite instead.
  it('drops "the worker, the host validation and CI run the same suite" and still ties the suite config to every runner of the full suite', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).not.toContain('the worker, the host validation and CI run the same suite');
      expect(text).toContain(
        "the host's registered validation, the merge-result run, the hand run after a merge, CI where the repository has it, and a worker whose task names the full suite all run the same suite, so a value in the suite config reaches every runner of the full suite and a value anywhere else reaches one.",
      );
    }
  });

  // Why (fix-up finding F1, part b): the "vitest and jest" section must cap the worker count by the
  // lane rule, not by the old "two suites share the host" reason.
  it('caps the vitest/jest worker count by the lane rule, not by "two suites share the host"', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).not.toContain('two suites share the host');
      expect(text).toContain(
        "put the worker count in that runner's own config file, and cap it by the lane rule above.",
      );
    }
  });

  // Why: the acceptance criterion requires the two copies to be byte-identical, and the test-visible
  // proxy for that (plus the explicit "gone" phrase) is checked here too.
  it('keeps docs/parallel_tests.md byte-identical to contract/parallel_tests.md', () => {
    expect(readFile('docs/parallel_tests.md')).toBe(readFile('contract/parallel_tests.md'));
  });
});

describe('point 2: contract/roles/planner.md states what a slice\'s validation cell holds', () => {
  // Why: the planner must say a slice's validation cell holds focused commands, not the
  // repository's registered validation, right where it requires a validation command.
  it('says a slice\'s validation cell holds focused commands (tests and a typecheck where one runs), never the registered validation', () => {
    expect(plannerCollapsed).toContain(
      "A slice's `validation` cell holds the focused commands for that slice — the tests of the code it changes, and a typecheck where one runs in the worker's environment — never the repository's registered validation, which the host runs on every delivery.",
    );
  });
});

describe('point 3: the templates\' validation examples drop the full suite', () => {
  // Why: the issue template's Slices comment must state the same rule as point 2, in one sentence.
  it('states the validation-cell rule once in the issue template\'s Slices comment', () => {
    expect(issueTemplateCollapsed).toContain(
      "A slice's `validation` cell holds the focused commands for that slice, not the repository's registered validation, which the host runs on every delivery.",
    );
  });

  // Why: the issue template's two example rows must no longer show the full suite (`npm test`) alone.
  it('drops the bare `npm test` full-suite example from the issue template\'s two example rows', () => {
    expect(issueTemplateCollapsed).not.toContain('| | npm test | todo |');
    expect(issueTemplateCollapsed).not.toContain('s1 | s1 | npm test | todo');
  });

  // Why: the handoff template's example `validation` value must no longer show the full suite.
  it('drops the full-suite example from the handoff template\'s validation field', () => {
    expect(handoffTemplateCollapsed).not.toContain('npm run typecheck && npm test');
  });
});

describe('point 4: the implement worker\'s framing names the new cadence', () => {
  // Why: every implement worker reads this file; it must say to run its task's commands, run the
  // full suite only when named, and that the host validates its delivery.
  it('tells the worker to run its task\'s validation commands, the full suite only when named, host validates the delivery', () => {
    expect(implementPromptCollapsed).toContain(
      "Run the validation commands your task names; run the repository's full test suite only when your task names it.",
    );
    expect(implementPromptCollapsed).toContain('The host runs the registered validation on your delivery.');
  });
});

describe('point 5: contract/agent-instructions/dispatch.md points at the fuller page', () => {
  // Why: the pointer sentence to docs/parallel_tests.md must also say the page holds every run of
  // a build chain and how many suites fit a host at once.
  it('says the page holds every run of a build chain and how many suites fit a host at once', () => {
    expect(dispatchBlockCollapsed).toContain(
      "Setup, test rules, the slow-suite ladder, every run of a build chain and how many suites fit a host at once: `docs/parallel_tests.md`.",
    );
  });

  // Why: the merge/host-validation sentence must stay exactly as it was.
  it('keeps "After a merge, run this repo\'s validation command on the host and record the result in the WK" unchanged', () => {
    expect(dispatchBlockCollapsed).toContain(
      "After a merge, run this repo's validation command on the host and record the result in the WK.",
    );
  });
});

describe('point 6: AGENTS.md and CLAUDE.md keep the session command and exempt a dispatch worker', () => {
  // Why: both files must still carry the session-level validation command.
  it('keeps the validation command for a session in both files', () => {
    expect(agentsCollapsed).toContain('npm run check:lockfile && npm run typecheck && npm test');
    expect(claudeCollapsed).toContain('npm run check:lockfile && npm run typecheck && npm test');
  });

  // Why: both files must say a dispatch worker runs its handoff's own commands instead, because
  // the host runs this gate on the delivery.
  it('says a dispatch worker runs the commands its handoff names instead, because the host runs this gate on its delivery', () => {
    expect(agentsCollapsed).toContain(
      "A dispatch worker runs the commands its handoff names instead of this command, because the host runs this gate on every delivery.",
    );
    expect(claudeCollapsed).toContain(
      'A dispatch worker runs the commands its handoff names instead, because the host runs this gate on every delivery.',
    );
  });

  // Why: no line between the kb-managed markers of either file may change by this task.
  it('changes no line between the kb-managed markers of AGENTS.md or CLAUDE.md', () => {
    const BEGIN = '<!-- BEGIN kb-managed -->';
    const END = '<!-- END kb-managed -->';
    const claudeText = readFile('CLAUDE.md');
    const start = claudeText.indexOf(BEGIN);
    const end = claudeText.indexOf(END) + END.length;
    expect(start).toBeGreaterThanOrEqual(0);
    const managedBlock = claudeText.slice(start, end);
    expect(managedBlock).toBe(
      "<!-- BEGIN kb-managed -->\nManaged by kb — edits inside this block are overwritten by `kb bootstrap` / `kb sync-contract`; edit outside the markers.\n\n@AGENTS.md\n<!-- END kb-managed -->",
    );
  });
});

describe('point 7: a fix-up of a red host validation names the failing steps, test names and command', () => {
  // Why: the REFERENCE text (the orchestrator's full recipe) must say where to read the failing
  // test names and command from, since the response doc's own line names only the failed steps.
  it('states in REFERENCE where a red-validation fix-up gets its failing steps, test names and command', () => {
    expect(referenceCollapsed).toContain(
      "its `fixup_context` names the failing steps, the failing test names and the command that runs those tests",
    );
    expect(referenceCollapsed).toContain(
      "Read them from the delivery's `validation-evidence.json` in the run directory (`.agent-runs/runs/<handoff>/<run>/`), in each failed step's `stdout_tail` and `stderr_tail`",
    );
    expect(referenceCollapsed).toContain("the response doc's `Host validation:` line names the failed steps only");
  });

  // Why: docs/dispatch-protocol.md's "Red tests" paragraph must state the same fact for a human reader.
  it('states the same fact in the docs/dispatch-protocol.md paragraph that starts "Red tests: send a fix-up, or report"', () => {
    expect(protocolCollapsed).toContain(
      "Red tests: send a fix-up, or report. A fix-up's `fixup_context` names the failing steps, the failing test names and the command that runs those tests",
    );
    expect(protocolCollapsed).toContain(
      "read them from the delivery's `validation-evidence.json` in the run directory (`.agent-runs/runs/<handoff>/<run>/`), in each failed step's `stdout_tail` and `stderr_tail`",
    );
    expect(protocolCollapsed).toContain("the response doc's `Host validation:` line names the failed steps only");
  });
});
