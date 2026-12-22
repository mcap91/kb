/**
 * The orchestrator judges a code-review finding by one rule, stated in the same words in
 * INSTRUCTIONS and the orchestrator role file; every reviewer-facing text asks for a failing
 * case or the broken rule quoted with its doc.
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

// The one rule sentence for the failing-case and rule clauses, held once here and checked against both texts it must
// appear in, word for word.
const JUDGMENT_SENTENCE =
  "A finding that states a failing case (input or call, wrong result) or quotes a rule from a " +
  "doc in the review's `read_first` and the file breaking it gets `fix`, or `dismiss` if your " +
  'read refutes it, that read as the reason; never `defer`. Other findings are advice: ' +
  '`dismiss` or `defer`, with a reason.';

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
  // Why: an orchestrator reading only INSTRUCTIONS (the client-capped text) must still receive
  // the full judgment rule, in the same words the role file carries, or the two drift apart.
  it('carries the judgment sentence, word for word, in INSTRUCTIONS within the first 2,048 characters and in the role file', () => {
    expect(INSTRUCTIONS.slice(0, DELIVERED_CHARS)).toContain(JUDGMENT_SENTENCE);
    expect(orchestratorText).toContain(JUDGMENT_SENTENCE);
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
      "quotes a rule from a doc in the review's `read_first` and the file breaking it",
    );
  });

  // Why: dismissing a failing-case or rule finding is only valid when the reason says what the
  // orchestrator's own read found — "refutes" and "reason" must sit in the same clause.
  it('pins the dismiss clause holding both "refutes" and "reason" in the role file', () => {
    expect(orchestratorText).toContain('if your read refutes it, that read as the reason');
  });

  // Why: a failing-case or rule finding is fixed or dismissed, never shelved — deferring one
  // would let a real defect slip past the merge gate unaddressed.
  it('pins the clause ruling out defer for those findings in the role file', () => {
    expect(orchestratorText).toContain('never `defer`');
  });

  // Why: every other finding stays advice the orchestrator can dismiss or defer with a reason —
  // the sentence must keep that escape valve for non-rule, non-failing-case findings.
  it('pins the advice clause in the role file', () => {
    expect(orchestratorText).toContain('Other findings are advice: `dismiss` or `defer`, with a reason.');
  });

  // Why: naming a specific doc file in the rule itself would freeze the rule to today's doc set;
  // the rule must stay doc-set-agnostic.
  it('holds no file name that ends in .md', () => {
    expect(orchestratorText).toContain(JUDGMENT_SENTENCE);
    expect(JUDGMENT_SENTENCE).not.toContain('.md');
  });

  // Why: the old one-line judgment sentence must be fully retired from INSTRUCTIONS, not left
  // alongside the new rule as dead duplicate text.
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

  // Why: the stop clause is the escape hatch for a fix that would change what the work item promises;
  // without the exact quoting instruction, a session could silently widen scope instead of stopping.
  it('states the stop: quote the line that the fix would change and report an open design decision', () => {
    expect(orchestratorText).toContain(
      'quote the line of the Objective, the Scope or the Acceptance criteria that the fix would change',
    );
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
