/**
 * The orchestrator judges a code-review finding by one rule that lives in one place, the
 * orchestrator role file; INSTRUCTIONS points at that rule and holds none of its phrases. Every
 * reviewer-facing text asks for a failing case or the broken rule quoted with its doc.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { INSTRUCTIONS } from '../packages/dispatch-mcp/src/create-server.js';
import { parseHandoffContent } from '../packages/dispatch-core/src/ho.js';
import { assemblePrompt } from '../packages/dispatch-core/src/assemble.js';

const repoRoot = path.resolve(__dirname, '..');
const orchestratorPath = path.join(repoRoot, 'contract/roles/orchestrator.md');
const guidelinesPath = path.join(repoRoot, 'contract/engineering_guidelines.md');
const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
const guidelinesText = fs.readFileSync(guidelinesPath, 'utf-8');

// The MCP client delivers only the first 2,048 characters of the server instructions.
const DELIVERED_CHARS = 2048;

// The pointer every other text now uses instead of copying the rule.
const JUDGMENT_POINTER = 'the judgment rule in the orchestrator role';

// One key phrase per point of the rule, from the strictest evidence to scope, held once here and
// checked against the role file; INSTRUCTIONS must hold none of them.
const ROLE_RULE_PHRASES = [
  // First: a failing case or a quoted rule on the reading list gets `fix`, unless a read refutes it.
  'states a failing case (input or call, wrong result)',
  'quotes a rule from a doc on the review\'s reading list and the file breaking it',
  'your read of the code refutes it, in which case it is `dismiss`, that read as the reason',
  // Then: any other finding is checked in the code; a confirmed defect gets `fix`, an unconfirmed
  // one gets `dismiss` and stays visible in the report and the work item's Notes; a confirmed
  // broken rule counts whatever doc holds it.
  'Any other finding is checked against the code: a defect you confirm gets `fix`; one you cannot confirm gets `dismiss`',
  'it goes into both your report and the work item\'s Notes, so a real but unproven defect stays visible',
  'A rule you confirm broken counts as a confirmed defect, whatever doc holds it, on the reading list or not',
  // Then: scope, for a `fix` only — `defer` when every fix would change the spec, a path outside
  // write_scope among the reasons; a fix-up's own-row write_scope keeps a multi-row fix as `fix`;
  // an item-didn't-introduce-it defect is judged the same way; `defer` is used for nothing else.
  'the `fix` becomes `defer`, its reason naming the work item that takes it or saying a new work item is needed',
  'A fix that needs a path outside the work item\'s `write_scope` changes its scope the same way',
  'A fix-up carries only the `write_scope` of the slice row it names, so a fix inside the work item\'s `write_scope` that spans several rows is still `fix`, sent as one fix-up per row',
  'A defect the work item did not introduce is judged the same way: inside the scope it gets `fix`',
  '`defer` is used for nothing else',
  // Last: unclear scope goes to the resolve skill (interactive) or ends the run as an escalation
  // (headless); a design choice inside the scope still falls to the general "design decision is open" stop.
  'settle it with the resolve skill before you ask the operator',
  'a headless orchestrator, which that skill excludes, ends its run with the scope question as an escalation',
  'the scope step comes first, so a fix outside the scope is deferred, never stopped',
];

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function hoContent(mode: string): string {
  return `---
id: HO-0002
title: Sample handoff
mode: ${mode}
write_scope: ["src/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: sample acceptance"
validation: ["echo ok"]
status: draft
---

## Context
Sample context.
`;
}

describe('finding-judgment rule texts', () => {
  // Why: the rule now lives in one place, the role file; INSTRUCTIONS must point at it instead of
  // restating it, or the two drift apart the moment either one changes.
  it('holds the rule in the role file, and only the pointer, within the first 2,048 characters, in INSTRUCTIONS', () => {
    expect(INSTRUCTIONS.slice(0, DELIVERED_CHARS)).toContain(JUDGMENT_POINTER);
    for (const phrase of ROLE_RULE_PHRASES) {
      expect(orchestratorText, phrase).toContain(phrase);
      expect(INSTRUCTIONS, phrase).not.toContain(phrase);
    }
  });

  // Why: a finding with no concrete failing case and no quoted rule must never collect a `fix`
  // by accident, so the failing-case clause must survive wording changes as a checkable phrase.
  it('pins the failing-case clause in the role file', () => {
    expect(orchestratorText).toContain('states a failing case (input or call, wrong result)');
  });

  // Why: a rule finding gets `fix` only when it quotes the rule, names a doc on the review's
  // reading list, and names the file that breaks it — the clause must say all three.
  it('pins the rule clause in the role file', () => {
    expect(orchestratorText).toContain(
      "quotes a rule from a doc on the review's reading list and the file breaking it",
    );
  });

  // Why: dismissing a failing-case or rule finding is only valid when the reason says what the
  // orchestrator's own read found — "refutes" and "reason" must sit in the same clause.
  it('pins the dismiss clause holding both "refutes" and "reason" in the role file', () => {
    expect(orchestratorText).toContain(
      'your read of the code refutes it, in which case it is `dismiss`, that read as the reason',
    );
  });

  // Why: a defect the orchestrator cannot confirm still needs a visible trail — the report and the
  // work item's Notes — so a real but unproven defect is not silently lost.
  it('pins the checked-in-code clause and its visibility requirement in the role file', () => {
    expect(orchestratorText).toContain(
      'Any other finding is checked against the code: a defect you confirm gets `fix`; one you cannot confirm gets `dismiss`',
    );
    expect(orchestratorText).toContain(
      "it goes into both your report and the work item's Notes, so a real but unproven defect stays visible",
    );
  });

  // Why: a confirmed broken rule is a confirmed defect regardless of which doc holds it — the
  // reading list bounds what a reviewer must check, not what counts as a defect.
  it('pins the confirmed-rule clause, whatever doc holds it, in the role file', () => {
    expect(orchestratorText).toContain(
      'A rule you confirm broken counts as a confirmed defect, whatever doc holds it, on the reading list or not',
    );
  });

  // Why: `defer` is reserved for the scope step alone — a fix that would change the work item's
  // own objective, scope or acceptance criteria, never a way to shelve a plain unconfirmed finding.
  it('pins the scope clause reserving defer to a fix that would change the spec, naming the work item or a new one', () => {
    expect(orchestratorText).toContain(
      "the `fix` becomes `defer`, its reason naming the work item that takes it or saying a new work item is needed",
    );
    expect(orchestratorText).toContain('`defer` is used for nothing else');
  });

  // Why: a path outside write_scope changes scope the same way a spec change does, so the rule
  // must say so explicitly instead of leaving it to be inferred.
  it('pins the write_scope clause as a scope change in the role file', () => {
    expect(orchestratorText).toContain("A fix that needs a path outside the work item's `write_scope` changes its scope the same way");
  });

  // Why: a fix-up only ever carries its own slice row's write_scope, so a fix spanning several
  // rows must stay `fix`, sent once per row, never pushed to `defer` for a scope reason that
  // does not apply to it.
  it('pins the multi-row fix-up clause in the role file', () => {
    expect(orchestratorText).toContain(
      "A fix-up carries only the `write_scope` of the slice row it names, so a fix inside the work item's `write_scope` that spans several rows is still `fix`, sent as one fix-up per row",
    );
  });

  // Why: a defect the work item did not introduce is judged by the same scope test as any other,
  // not given its own carve-out to advice or to a stop.
  it('pins the not-introduced-by-this-item clause in the role file', () => {
    expect(orchestratorText).toContain(
      'A defect the work item did not introduce is judged the same way: inside the scope it gets `fix`',
    );
  });

  // Why: unclear scope goes through the resolve skill before the operator, for an interactive
  // orchestrator, and ends a headless run as an escalation instead — the role must say both, and
  // say the skill by name, with no path (a consuming repository has the synced skill, not `contract/`).
  it('pins the unclear-scope clause for an interactive and a headless orchestrator in the role file', () => {
    expect(orchestratorText).toContain('settle it with the resolve skill before you ask the operator');
    expect(orchestratorText).toContain(
      'a headless orchestrator, which that skill excludes, ends its run with the scope question as an escalation',
    );
    expect(orchestratorText).not.toContain('contract/skills/resolve');
  });

  // Why: the scope step runs before the general "a design decision is open" stop, so a fix outside
  // the scope is always deferred, never stopped; and that general stop itself must still be there.
  it('keeps the scope step ahead of the general design-decision stop in the role file', () => {
    expect(orchestratorText).toContain('the scope step comes first, so a fix outside the scope is deferred, never stopped');
    expect(orchestratorText).toContain('a design decision is open');
  });

  // Why: the rule's removed escape hatches must actually be gone from the role file, not merely
  // replaced alongside dead leftover text.
  it('no longer holds the removed stop-on-spec-change sentence or "Do not defer the finding"', () => {
    expect(orchestratorText).not.toContain(
      'quote the line of the Objective, the Scope or the Acceptance criteria that the fix would change',
    );
    expect(orchestratorText).not.toContain('Do not defer the finding');
  });

  // Why: naming a specific doc file in the rule itself would freeze the rule to today's doc set;
  // the rule must stay doc-set-agnostic.
  it('holds no file name that ends in .md in any phrase of the rule', () => {
    for (const phrase of ROLE_RULE_PHRASES) {
      expect(phrase).not.toContain('.md');
    }
  });

  // Why: the old one-line judgment sentence must be fully retired from INSTRUCTIONS, not left
  // alongside the new pointer as dead duplicate text.
  it('INSTRUCTIONS no longer holds the old judgment sentence', () => {
    expect(INSTRUCTIONS).not.toContain('Judge every finding: `fix`, `dismiss` or `defer`, with a reason for either.');
  });

  // Why: "worth a fix-up handoff" named a decision the rule itself now makes mechanically; the
  // role file must not still claim it as the orchestrator's own separate judgment call.
  it('the role file no longer says "worth a fix-up handoff"', () => {
    expect(orchestratorText).not.toContain('worth a fix-up handoff');
  });

  // Why: the rule's reading-list clause names where the review's reading list actually lives; without
  // read_first, the work-item record and write_scope named together, a session could not locate it.
  it("states where the reading list is: the review's read_first minus the work-item record and write_scope entries", () => {
    expect(orchestratorText).toContain('`read_first`');
    expect(orchestratorText).toContain('work-item record');
    expect(orchestratorText).toContain('`write_scope`');
  });

  // Why: guideline 34 is the reviewer-facing form of the failing-case and rule clauses; it must ask for the same two
  // alternatives the rule allows.
  it('guideline 34 ends asking for a failing case or the rule quoted with its doc', () => {
    expect(guidelinesText).toContain(
      'no finding without a concrete failing case, or the rule it breaks quoted with its doc.',
    );
  });
});


describe('finding-judgment rule texts — assembled prompt', () => {
  // Why: the worker-facing prompt must carry the same reviewer-facing wording as the docs, must
  // point the reviewer at its own reading list rather than a fixed rules file (so a doc added to
  // or dropped from read_first changes what the reviewer checks without a text edit here), and
  // this framing must be code_review-specific, not leak into another mode's prompt.
  it('code_review prompt asks for a failing case or the rule quoted with its doc and checks the reading list rules, naming no fixed rules file; another mode carries none of it', async () => {
    const repoDir = await createTempDir('kb-finding-judgment-');
    try {
      await mkdir(join(repoDir, 'wiki', 'handoffs'), { recursive: true });
      await writeFile(join(repoDir, 'README.md'), 'sample\n', 'utf8');

      const reviewContent = hoContent('code_review');
      await writeFile(join(repoDir, 'wiki', 'handoffs', 'HO-0002.md'), reviewContent, 'utf8');
      const parsedReview = parseHandoffContent(reviewContent, 'HO-0002.md');
      expect(parsedReview.ok).toBe(true);
      if (!parsedReview.ok) return;
      const reviewResult = await assemblePrompt(parsedReview.data, repoDir);
      expect(reviewResult.ok).toBe(true);
      if (!reviewResult.ok) return;

      expect(reviewResult.data.text).toContain('a concrete failing case, or the rule it breaks quoted with its doc');
      expect(reviewResult.data.text).toContain('rules written in the docs of');
      expect(reviewResult.data.text).not.toContain('docs/engineering_guidelines.md');
      expect(reviewResult.data.text).not.toContain('AGENTS.md');

      const implementContent = hoContent('implement');
      await writeFile(join(repoDir, 'wiki', 'handoffs', 'HO-0002.md'), implementContent, 'utf8');
      const parsedImplement = parseHandoffContent(implementContent, 'HO-0002.md');
      expect(parsedImplement.ok).toBe(true);
      if (!parsedImplement.ok) return;
      const implementResult = await assemblePrompt(parsedImplement.data, repoDir);
      expect(implementResult.ok).toBe(true);
      if (!implementResult.ok) return;

      expect(implementResult.data.text).not.toContain('rules written in the docs of');
      expect(implementResult.data.text).not.toContain('or the rule it breaks quoted with its doc');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
