/**
 * Pins the worker's new test cadence in every text a planner, a worker and an orchestrator
 * read: the worker runs the focused tests for the code it changes while it edits, and the
 * repository's full test command once, on its final diff, before it delivers, even when its
 * task names only focused tests. The host still runs the registered validation on every
 * delivery. The page, the planner role, the templates, the implement framing, the managed
 * guides and the dispatch reference all agree.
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

describe("contract/parallel_tests.md and its docs/ copy: the worker's full-suite-once cadence", () => {
  // Why: the two old cadence sentences named by the task must be gone from both copies.
  it('drops "Run the full suite once, on the final diff, before you deliver" and "Keep the full run on every slice"', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).not.toContain('Run the full suite once, on the final diff, before you deliver');
      expect(text).not.toContain('Keep the full run on every slice');
    }
  });

  // Why: the opening paragraph must now say the worker runs the full suite once before it
  // delivers, alongside the host's and CI's own runs of the same suite.
  it('states in the opening paragraph that the worker runs the full suite once before it delivers', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).toContain(
        'Test time dominates a dispatch run: the worker runs the full suite once before it delivers, the host runs the registered validation on every delivery, and CI, where the repo has it, runs the same suite.',
      );
    }
  });

  // Why: "Worker cadence" must state the path-back rule: focused tests while editing, the full
  // test command once on the final diff even when the task names only focused tests, a failure
  // repaired inside the worker's own run, and the host still validating every delivery.
  it('states the new "Worker cadence": focused tests while editing, the full test command once on the final diff, host validates every delivery', () => {
    expect(parallelTestsCollapsed).toContain('While it edits, the worker runs the focused tests for the code it changes.');
    expect(parallelTestsCollapsed).toContain(
      "Before it delivers, it runs the full test command once, on its final diff, not after every edit, even when its task's Validation section names only focused tests.",
    );
    expect(parallelTestsCollapsed).toContain(
      "A failure this run catches is repaired inside the worker's own run and costs no fix-up.",
    );
    expect(parallelTestsCollapsed).toContain('The host runs the registered validation on every delivery.');
  });

  // Why: the table's first row must now be "Worker's run", naming the focused tests it runs while
  // it edits and the full test command it runs once on its final diff, and what only that run
  // catches (a failure the host validation would otherwise have to).
  it('states the table\'s first row as "Worker\'s run": focused tests then the full test command, catching what the host validation would otherwise have to', () => {
    expect(parallelTestsCollapsed).toContain(
      "| Worker's run | The worker | The worker jail | Focused tests while it edits; the full test command once, on its final diff, before every implement delivery and fix-up | Nothing the host validation misses; a failure it catches is repaired inside the worker's own run and costs no fix-up |",
    );
  });

  // Why: the table must name who starts each run, where, when, and what only it catches, for every
  // other run of a suite in a build chain, including the two red-result reruns and the merge/CI/
  // review facts; this task changes none of these cells.
  it('carries the rest of the table of every run of a suite in a build chain, naming who, where, when and what only it catches', () => {
    for (const phrase of [
      'Who starts it',
      'Where it runs',
      'What only it catches',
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

  // Why (fix-up finding F1, part a): the "One setting" section must name the worker's full run
  // before it delivers among the runners of the full suite, and still tie a value in the suite
  // config to every one of them, and a value anywhere else to one.
  it('ties the suite config to every runner of the full suite, naming the worker\'s full run before it delivers among them', () => {
    for (const text of [parallelTestsCollapsed, collapsed('docs/parallel_tests.md')]) {
      expect(text).toContain(
        "the worker's full run before it delivers, the host's registered validation, the merge-result run, the hand run after a merge, and CI where the repository has it all run the same suite, so a value in the suite config reaches every runner of the full suite and a value anywhere else reaches one.",
      );
    }
  });

  // Why (fix-up finding F1, part b): the "vitest and jest" section must cap the worker count by the
  // lane rule, not by the old "two suites share the host" reason. This task changes nothing here.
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

describe("contract/roles/planner.md states what a slice's validation cell holds", () => {
  // Why: the planner must say a slice's validation cell names focused tests, then the full test
  // command the worker runs once on its final diff, and a typecheck only where it can run.
  it('says a slice\'s validation cell names focused tests, then the full test command the worker runs once on its final diff, and a typecheck only where it can run', () => {
    expect(plannerCollapsed).toContain(
      "A slice's `validation` cell names the focused tests of the code the slice changes, then the repository's full test command, which the worker runs once on its final diff before it delivers; it names a typecheck only where one runs in the worker's environment, and no step that cannot run there. The host runs the repository's registered validation on every delivery.",
    );
  });
});

describe("the templates' validation examples name focused tests then the full test command", () => {
  // Why: the issue template's Slices comment must state the same new rule as the planner role, in one sentence.
  it('states the new validation-cell rule once in the issue template\'s Slices comment', () => {
    expect(issueTemplateCollapsed).toContain(
      "A slice's `validation` cell names the focused tests for that slice, then the repository's full test command, which the worker runs once on its final diff before it delivers; the host runs the repository's registered validation on every delivery.",
    );
  });

  // Why: the issue template's two example rows must each run their slice's focused test file, then `npm test`.
  it('names focused tests then `npm test` in the issue template\'s two example rows', () => {
    expect(issueTemplateCollapsed).toContain('npm test -- path/to/file.test.ts; npm test');
    expect(issueTemplateCollapsed).toContain('npm test -- path/to/other.test.ts; npm test');
  });

  // Why: the handoff template's example `validation` value must run the focused test file, then `npm test`.
  it('names focused tests then `npm test` in the handoff template\'s validation field', () => {
    expect(handoffTemplateCollapsed).toContain('validation: ["npm test -- path/to/file.test.ts; npm test"]');
  });
});

describe("the implement worker's framing names the new cadence", () => {
  // Why: every implement worker reads this file; it must say to run focused tests while it edits,
  // the full test command once on its final diff even when its task names only focused tests
  // (naming where to find that command when its task names none), and that the host also
  // validates its delivery.
  it('tells the worker to run focused tests while it edits, the full test command once on its final diff, and that the host also validates the delivery', () => {
    expect(implementPromptCollapsed).toContain('While you edit, run the focused tests for the code you change.');
    expect(implementPromptCollapsed).toContain(
      "Before you deliver, run the repository's full test command once, on your final diff, even when your task names only focused tests: the full test command your task names or, when it names none, the test command of the repository's registered validation (`wiki/.dispatch/validation.json`).",
    );
    expect(implementPromptCollapsed).toContain('The host also runs the registered validation on your delivery.');
  });
});

describe('contract/agent-instructions/dispatch.md points at the fuller page', () => {
  // Why: the pointer sentence to docs/parallel_tests.md must also say the page holds every run of
  // a build chain and how many suites fit a host at once. This task does not change this file.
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

describe("AGENTS.md and CLAUDE.md keep the session command and name the worker's new cadence", () => {
  // Why: both files must still carry the session-level validation command.
  it('keeps the validation command for a session in both files', () => {
    expect(agentsCollapsed).toContain('npm run check:lockfile && npm run typecheck && npm test');
    expect(claudeCollapsed).toContain('npm run check:lockfile && npm run typecheck && npm test');
  });

  // Why: both files must now say a dispatch worker runs its focused tests and `npm test` once on
  // its final diff, not the whole gate, because `check:lockfile` and `typecheck` cannot run in its
  // jail, while the host still runs this whole gate on every delivery.
  it('says a dispatch worker runs its focused tests and `npm test` once on its final diff, not the whole gate, because two steps cannot run in its jail', () => {
    expect(agentsCollapsed).toContain(
      "A dispatch worker runs the focused tests its handoff names while it edits and `npm test` once on its final diff before it delivers, not this whole command: `check:lockfile` and `typecheck` cannot run in its jail, and the host runs this gate on every delivery.",
    );
    expect(claudeCollapsed).toContain(
      "A dispatch worker runs `npm test` once on its final diff instead, because `check:lockfile` and `typecheck` cannot run in its jail; the host runs this whole gate on every delivery.",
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

describe('a fix-up of a red host validation names the failing steps, test names and command', () => {
  // Why: the REFERENCE text (the orchestrator's full recipe) must say where to read the failing
  // test names and command from, since the response doc's own line names only the failed steps.
  // This task does not change this text.
  it('states in REFERENCE where a red-validation fix-up gets its failing steps, test names and command', () => {
    expect(referenceCollapsed).toContain(
      "its `fixup_context` names the failing steps, the failing test names and the command that runs those tests",
    );
    expect(referenceCollapsed).toContain(
      "Read them from the delivery's `validation-evidence.json` in the run directory (`.agent-runs/runs/<handoff>/<run>/`), in each failed step's `stdout_tail` and `stderr_tail`",
    );
    expect(referenceCollapsed).toContain("the response doc's `Host validation:` line names the failed steps only");
  });

  // Why: docs/dispatch-protocol.md's "Red tests" paragraph must state the same fact for a human
  // reader. This task does not change this text.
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

describe('the old focused-only cadence is gone from every shipped text this task writes', () => {
  // Why: the acceptance criterion's own repo-wide grep for these five phrases must print nothing;
  // this test pins the same five phrases' absence from the files this task writes, so a regression
  // on any of them is caught in `npm test`, not just at merge time.
  it('contains none of the five old focused-only phrases in the files this task writes', () => {
    const banned = [
      'only when your task names it',
      'only when its task names the full suite',
      'a worker whose task names the full suite',
      'runs the commands its handoff names instead',
      "never the repository's registered validation",
    ];
    const texts = [
      implementPromptCollapsed,
      collapsed('tests/fixtures/agent-prompt-golden/implement-claude-fixup.txt'),
      collapsed('tests/fixtures/agent-prompt-golden/implement-pi.txt'),
      parallelTestsCollapsed,
      collapsed('docs/parallel_tests.md'),
      plannerCollapsed,
      issueTemplateCollapsed,
      handoffTemplateCollapsed,
      agentsCollapsed,
      claudeCollapsed,
    ];
    for (const text of texts) {
      for (const phrase of banned) {
        expect(text).not.toContain(phrase);
      }
    }
  });
});

describe('the worker framing and the planner role agree on the new cadence', () => {
  // Why: the worker-facing framing and the planner-facing role text must state the same rule, so a
  // planner's validation cell and a worker's actual behavior never diverge.
  it('both name the full test command run once on the final diff', () => {
    expect(implementPromptCollapsed).toContain("run the repository's full test command once, on your final diff");
    expect(plannerCollapsed).toContain(
      "the repository's full test command, which the worker runs once on its final diff before it delivers",
    );
  });
});
