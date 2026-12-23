import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  INSTRUCTIONS,
  REFERENCE,
  REFERENCE_URI,
  createServer,
} from '../packages/dispatch-mcp/src/create-server.js';
import { HEADLESS_WATCH, tools } from '../packages/dispatch-mcp/src/tools.js';
import { V2_REFUSAL_CODES } from '@kb/dispatch-core';

const repoRoot = path.resolve(__dirname, '..');
const orchestratorPath = path.join(repoRoot, 'agents/orchestrator/prompt.md');
const dispatchBlockPath = path.join(repoRoot, 'install/agents-md/dispatch.md');

// The MCP client delivers only the first 2,048 characters of the server instructions.
const DELIVERED_CHARS = 2048;
const HEAD_LAST_SENTENCE =
  'Return to the operator only for: the completion report, a chain past three fix-ups, a refusal or run outcome that needs operator action, a dead credential, or a new design decision.';

const MOVED_HEADINGS = [
  '## Tools',
  '## Dispatch modes',
  '## Refusal codes',
  '## Parallel work',
  '## Available models',
  '## Credentials',
  '## Orchestration recipe',
];

describe('kb-dispatch MCP instructions', () => {
  // Why: an orchestrator that never receives the loop sends fix-up after fix-up and asks the operator to approve each.
  it('delivers the complete orchestration loop inside the first 2,048 characters', () => {
    const delivered = INSTRUCTIONS.slice(0, DELIVERED_CHARS);
    for (const phrase of [
      'merge-delivery',
      '`fix`',
      'Do not ask the operator to approve a fix-up',
      'Never run tests yourself',
      'Each fix adds a test that fails before the fix and passes after it.',
      '`dispatch` with `mode: code_review` then reviews only the fix-up',
      'with your `judgments` for every finding of every review on the chain',
      'Return to the operator only for',
      HEAD_LAST_SENTENCE,
    ]) {
      expect(delivered, phrase).toContain(phrase);
    }
  });

  // Why: the loop is all an orchestrator receives, so it must carry the fix-up budget and the judgment entry shape itself.
  it('states the fix-up budget and the judgment entry shape inside the first 2,048 characters', () => {
    const delivered = INSTRUCTIONS.slice(0, DELIVERED_CHARS);
    for (const phrase of [
      'At most three fix-ups on one chain; past that, stop and report to the operator: the slice or the spec is wrong.',
      'Finding ids come from the review response; each entry is `{finding, judgment, reason}` (plus `review` with several reviews)',
      'while the chain has no finished review',
    ]) {
      expect(delivered, phrase).toContain(phrase);
    }
  });

  // Why: a conflict with HEAD is resolved on the chain (resolve_conflicts: true), never abandoned
  // and never sent to the operator -- the operator list must not name a merge conflict, and the
  // full reference must name the resolution.
  it('no longer sends a merge conflict to the operator; REFERENCE names resolve_conflicts', () => {
    const operatorList = INSTRUCTIONS.slice(
      INSTRUCTIONS.indexOf('Return to the operator only for'),
      INSTRUCTIONS.indexOf('\n\n', INSTRUCTIONS.indexOf('Return to the operator only for')),
    );
    expect(operatorList).not.toContain('merge conflict');
    expect(REFERENCE).toContain('resolve_conflicts');
  });

  // Why: the later recipe must agree with the loop on the budget and on what a slice-generated fix-up carries.
  it('keeps one fix-up budget for the chain and tells how a slice fix-up gets its write scope', () => {
    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('≤2 fix-up dispatches per implement');
    }
    expect(REFERENCE).toContain('at most three fix-ups on one chain, review-driven or not');
    expect(REFERENCE).toContain("carries the slice row's write scope");
  });

  // Why: the whole instruction string must fit a budget tighter than the client cap (to leave
  // room for a later work item's longer judgment sentence), and the pointer to the rest must
  // survive it.
  it('fits the whole instruction string in the 2,048-character budget and names the reference resource', () => {
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(DELIVERED_CHARS);
    expect(INSTRUCTIONS.startsWith('## kb-dispatch: the loop')).toBe(true);
    expect(INSTRUCTIONS).toContain('kb-dispatch');
    expect(INSTRUCTIONS).toContain(REFERENCE_URI);
    expect(INSTRUCTIONS).toContain('as close to mechanical as possible');
  });

  // Why: the full instructions must stay small enough to read; the later recipe must agree with the loop.
  it('no longer says a fix-up needs no review', () => {
    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('unless you judge the change large enough');
    }
    expect(REFERENCE).toContain('a later `mode: code_review` call covers only the commits it did not see');
  });

  // Why: the loop must order the slices as one chain and one review after the last slice, not a review per slice.
  it('orders chained slices and one review after the last slice', () => {
    expect(INSTRUCTIONS).toContain('code chains each later slice on the last delivery');
    expect(REFERENCE).toContain('it finds `base_ref` for a slice or a fix-up on its own, never passed');
    expect(INSTRUCTIONS).toContain('Chain the next slice only on green.');
    expect(INSTRUCTIONS).toContain('After the last slice: `dispatch` with `work_item` and `mode: code_review`');
    expect(INSTRUCTIONS).toContain('no review before that');
    expect(INSTRUCTIONS).not.toContain('3. `derive-review`, then `dispatch` the review HO.');
    expect(REFERENCE).toContain('No slice is reviewed on its own before the last one delivers.');
    expect(REFERENCE).toContain(
      'Write each `### Slice` section as close to mechanical as possible: the functions to change and their exact new behavior, one test per acceptance item, every file the worker must read.',
    );
    expect(REFERENCE).not.toContain('independently reviewable');
  });

  // Why: merge-delivery refuses a slice delivered after the governing review, so the reference must say only a fix-up may follow it.
  it('says only a fix-up may follow the review', () => {
    expect(REFERENCE).toContain('Only a fix-up may follow the review');
    expect(REFERENCE).toContain('follows the review,');
  });

  // Why: the mode: code_review form and merge-delivery both refuse while a slice row of the work item has no delivery in the chain.
  it('names the refusal for an undelivered slice', () => {
    expect(REFERENCE).toContain(
      'It refuses `SLICES_UNDELIVERED` while a slice of the work item has no delivery in the chain.',
    );
    expect(REFERENCE).toContain('while a slice row of the work item has no delivery in the chain');
  });

  // Why: the slice gates must read delivered-ness from git, never from the record's status cell.
  it("says a row's status cell never counts as delivered", () => {
    expect(REFERENCE).toContain('its status cell never does');
    expect(REFERENCE).toContain('`merge-delivery` then writes `done` into each slice row the chain delivered');
    expect(REFERENCE).not.toContain('set each slice row to `done` after that merge');
  });

  // Why: the review advises; the merge gate is test evidence plus judgments, never the review outcome.
  it('never claims a review outcome blocks the merge', () => {
    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('On review pass');
      expect(text).not.toContain('passed_no_blocking_or_medium_findings');
      expect(text).not.toContain('gates on review evidence');
    }
  });

  // Why: three sessions added a redteam of built code to a build chain because the shipped text said a redteam
  // breaks "the implementation"; the rule must ship in both the server instructions and the orchestrator role.
  it("says a redteam is for a plan or spec before the build, or the operator's order, and not a build-chain step", () => {
    const newRedteamRow =
      "| redteam | A plan or spec before the build, or on the operator's order | Adversarial findings against the named target; writes no code |";
    const buildChainSentence =
      "A work item's build chain is implement, code_review, merge; a redteam runs on a plan or spec before the build, or on the operator's order, never as a step you add to a build chain.";

    expect(REFERENCE).toContain(newRedteamRow);
    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('Actively tries to break the implementation');
    }

    const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
    expect(orchestratorText).toContain(buildChainSentence);
  });

  // Why: the client cap hides everything past 2,048 characters, so every moved fact must be reachable
  // through a real client reading the resource the delivered instructions name.
  it('serves the instructions and the full reference to a connected MCP client', async () => {
    const server = createServer();
    const client = new Client({ name: 'kb-dispatch-instructions-test', version: '0.0.1' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      expect(client.getInstructions()).toBe(INSTRUCTIONS);

      const resources = await client.listResources();
      const listed = (resources.resources ?? []).find((resource) => resource.uri === REFERENCE_URI);
      expect(listed).toBeTruthy();
      expect(listed?.mimeType).toBe('text/markdown');

      const read = await client.readResource({ uri: REFERENCE_URI });
      expect(read.contents).toHaveLength(1);
      const content = read.contents[0]!;
      expect(content.mimeType).toBe('text/markdown');
      const text = 'text' in content ? content.text : '';
      expect(text).toBe(REFERENCE);

      for (const heading of MOVED_HEADINGS) {
        expect(text, heading).toContain(heading);
      }
      for (const code of V2_REFUSAL_CODES) {
        expect(text, code).toContain(code);
      }
      for (const paragraph of [
        '**`BASE_DRIFT` refusal:**',
        '**`REVIEWED_SHA_MISMATCH` refusal:**',
        '**`NO_VALIDATION_REGISTRY` refusal:**',
        '**Session hygiene:**',
        '**SaaS backends (codex/claude):**',
      ]) {
        expect(text, paragraph).toContain(paragraph);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  // Why: a work item now has one chain end and a fix-up budget enforced in code; the
  // reference, the tool and the managed block must all name the new refusal code and the new tool.
  it('names the one-chain-end rule, the fix-up limit and abandon-delivery in REFERENCE and the managed dispatch block', () => {
    for (const phrase of ['`FIXUP_LIMIT`', 'abandon-delivery', '`not_on_chain_end`', '`conflicts_with_head`', 'One implement run per work item at a time (`ACTIVE_RUN_EXISTS`)']) {
      expect(REFERENCE, phrase).toContain(phrase);
    }
    const blockText = fs.readFileSync(dispatchBlockPath, 'utf-8').replace(/\s+/g, ' ');
    expect(blockText).toContain('One implement run per work item at a time (`ACTIVE_RUN_EXISTS`)');
    expect(blockText).toContain('`conflicts_with_head`');
    expect(blockText).toContain('Only five things block');
  });

  // Why: a client that drops server instructions (Codex) must be pointed at the reference resource from the
  // managed block every repo receives, or it never finds the tools, modes or refusal codes.
  it('points the managed dispatch block at the reference resource for a client that shows no instructions', () => {
    const text = fs.readFileSync(dispatchBlockPath, 'utf-8').replace(/\s+/g, ' ');
    expect(text).toContain(REFERENCE_URI);
    expect(text).toContain('Codex');
    expect(text).not.toContain('instructions carry the full orchestration recipe');
  });

  function foregroundWatchSentences(text: string): string[] {
    const collapsedHeadless = HEADLESS_WATCH.replace(/\s+/g, ' ');
    const collapsed = text.replace(/\s+/g, ' ').split(collapsedHeadless).join('');
    const pieces = collapsed.split(/(?<=[.!?])\s+/);
    return pieces.filter(
      (piece) => (/\bforeground\b/i.test(piece) && /\bwatch\b|wait-for-run/i.test(piece))
        || /run_in_background\W*false/i.test(piece),
    );
  }

  // Why: a headless seat (a subagent, or any session whose run ends when it ends its turn) cannot be woken by
  // a background notification, so it needs the foreground watch form placed right after the background form.
  it('gives a headless seat the foreground watch form beside the background form', () => {
    expect(HEADLESS_WATCH.startsWith('A headless seat (')).toBe(true);
    expect(HEADLESS_WATCH).toContain('in the foreground');
    expect(HEADLESS_WATCH).toContain('it never waits with `sleep`');

    const dispatchTool = tools.find((tool) => tool.name === 'dispatch');
    expect(dispatchTool).toBeTruthy();
    expect(dispatchTool?.description).toContain(
      'to be notified when the run reaches terminal status. ' + HEADLESS_WATCH + ' Use status for a point-in-time check.',
    );

    expect(REFERENCE).toContain('it exits at terminal status. ' + HEADLESS_WATCH + " The watch's own timeout");
    const dispatchAndWatchIdx = REFERENCE.indexOf('2. Dispatch and watch:');
    const backgroundFormIdx = REFERENCE.indexOf(
      'Run it as a background Bash command (`run_in_background: true`); it exits at terminal status.',
    );
    const headlessIdx = REFERENCE.indexOf(HEADLESS_WATCH);
    const readResultIdx = REFERENCE.indexOf('3. Read result:');
    expect(dispatchAndWatchIdx).toBeGreaterThanOrEqual(0);
    expect(backgroundFormIdx).toBeGreaterThan(dispatchAndWatchIdx);
    expect(headlessIdx).toBeGreaterThan(backgroundFormIdx);
    expect(readResultIdx).toBeGreaterThan(headlessIdx);

    expect(INSTRUCTIONS).toContain('run its `watch` command in the background (headless: see `dispatch`).');
    expect(INSTRUCTIONS).not.toContain('foreground');

    const docsText = fs.readFileSync(path.join(repoRoot, 'docs/mcp-tools.md'), 'utf-8').replace(/\s+/g, ' ');
    const backgroundSentence =
      'run that command as a background Bash call (`run_in_background: true`) to be notified when the run reaches terminal status.';
    expect(docsText).toContain(backgroundSentence);
    expect(docsText.indexOf(HEADLESS_WATCH.replace(/\s+/g, ' '))).toBeGreaterThan(docsText.indexOf(backgroundSentence));
  });

  // Why: the delivery-step limit is now a repo setting (delivery_step_timeout_seconds in
  // wiki/.dispatch/limits.json, 900s by default), not a hardcoded "its own 900s limit" — the
  // reference must name the setting, not just the number, so the reference stays accurate once a
  // repo raises it.
  it('says a delivery step may run up to its limit (delivery_step_timeout_seconds, 900s by default), not the stale 370s worst case', () => {
    expect(REFERENCE).toContain(
      'a delivery step may run up to its limit (`delivery_step_timeout_seconds` in `wiki/.dispatch/limits.json`, 900s by default)',
    );
    expect(REFERENCE).not.toContain('about 370s');
  });

  // Why: an interactive session must never be told to run `watch` in the foreground; only a headless seat gets that form.
  it('tells no interactive session to run watch in the foreground', () => {
    const agentsRoot = path.join(repoRoot, 'agents');
    const skillsRoot = path.join(repoRoot, 'skills');
    const agentInstructionsDir = path.join(repoRoot, 'install', 'agents-md');
    const docsDir = path.join(repoRoot, 'docs');

    function listMarkdown(dir: string, recursive: boolean): string[] {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (recursive) out.push(...listMarkdown(full, recursive));
          continue;
        }
        if (entry.name.endsWith('.md')) out.push(full);
      }
      return out;
    }

    const files: string[] = [
      // A headless seat's rules are the one place that gets the foreground form.
      ...listMarkdown(agentsRoot, true).filter((file) => path.basename(file) !== 'headless.md'),
      ...listMarkdown(skillsRoot, true),
      ...listMarkdown(agentInstructionsDir, false),
      path.join(repoRoot, 'AGENTS.md'),
      path.join(repoRoot, 'CLAUDE.md'),
      ...listMarkdown(docsDir, false),
    ];

    // The exclusion covers exactly the headless seats' rules, so a new file of that name elsewhere is scanned.
    const excluded = listMarkdown(agentsRoot, true)
      .filter((file) => path.basename(file) === 'headless.md')
      .map((file) => path.relative(repoRoot, file))
      .sort();
    expect(excluded).toEqual(['agents/orchestrator/references/headless.md', 'agents/planner/references/headless.md']);

    expect(files).toContain(path.join(repoRoot, 'agents/orchestrator/prompt.md'));
    expect(files).toContain(path.join(repoRoot, 'install/agents-md/dispatch.md'));
    expect(files).toContain(path.join(repoRoot, 'docs/mcp-tools.md'));

    const texts: Array<{ name: string; text: string }> = [
      { name: 'INSTRUCTIONS', text: INSTRUCTIONS },
      { name: 'REFERENCE', text: REFERENCE },
      ...tools.map((tool) => ({ name: `tools[${tool.name}].description`, text: tool.description })),
      ...files.map((file) => ({ name: file, text: fs.readFileSync(file, 'utf-8') })),
    ];

    for (const { name, text: fileText } of texts) {
      expect(foregroundWatchSentences(fileText), name).toEqual([]);
    }
  });

  // Why: s1 built a one-call direct build (dispatch with work_item, no prior build-then-dispatch step); the
  // texts an agent reads must name that call and say the direct build passes every gate a slice chain passes.
  it('names the direct build: dispatch with work_item, through every gate a slice chain passes', () => {
    expect(INSTRUCTIONS).toContain('`dispatch` with `work_item` (+ `slice`)');
    expect(REFERENCE).toContain('`dispatch` with `work_item` alone');
    expect(REFERENCE).toContain('every gate a slice chain passes still applies');
  });

  // Why: the guard must actually catch a planted foreground-watch sentence, not just pass on text that never has one.
  it('the foreground-watch check fails on a planted sentence', () => {
    expect(foregroundWatchSentences('Run the `watch` command in the foreground.')).toHaveLength(1);
    expect(foregroundWatchSentences('Call `watch` with `run_in_background: false`.')).toHaveLength(1);
    expect(foregroundWatchSentences(HEADLESS_WATCH)).toEqual([]);
    expect(foregroundWatchSentences('Run its `watch` command in the background.')).toEqual([]);
  });

  function collapsed(relPath: string): string {
    return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8').replace(/\s+/g, ' ');
  }

  // Why: a failed test and a timed-out step send a build seat down different paths (a fix-up vs
  // calling the gate again); the loop text must tell them apart within the 2,048-character cap,
  // in as few characters as the 2,048 budget allows.
  it('tells a failed test from a timed-out step within the 2,048-character cap, and the next-slice recipe step says the same', () => {
    const delivered = INSTRUCTIONS.slice(0, DELIVERED_CHARS);
    expect(delivered).toContain('A red test gets a fix-up or a report; a timed-out step gets the gate called again.');
    expect(INSTRUCTIONS).not.toContain('A failed test gets a fix-up or a report');
    expect(REFERENCE).toContain('a stored result whose failed steps all timed out is run again once instead, and refused as timed out, never as a fix-up, if it stays red');
  });

  // Why: a human reader of the protocol doc needs the same distinction: the response line, that
  // no second run starts when every failed step timed out, and the next step to call.
  it('states the timeout case in docs/dispatch-protocol.md: the response line, no base-commit run, and the next step', () => {
    const protocolCollapsed = collapsed('docs/dispatch-protocol.md');
    expect(protocolCollapsed).toContain('Host validation: fail (pytest: timed out at 900 s).');
    expect(protocolCollapsed).toContain('Host validation: fail (lint; pytest: timed out at 900 s).');
    expect(protocolCollapsed).toContain(
      "says a timeout is not a test failure and needs no fix-up, names the gate calls that run the validation again",
    );
    expect(protocolCollapsed).toContain(
      'in which case the baseline does not run at all: a timeout says nothing about the code',
    );
    expect(protocolCollapsed).toContain('A timed-out step gets the gate called again, never a fix-up');
    expect(protocolCollapsed).toContain('A red result whose failed steps all timed out names them as timed out');
    expect(protocolCollapsed).toContain(
      'is run again once, the same way as when no stored result exists, and the new result decides the call',
    );
  });

  // Why: removing create-handoff, derive-review and restamp as calls means the cut sentences
  // (the opening line, "Findings advise only.", the old step 6, "skip only if trivial") must be
  // gone, not merely replaced, and no removed call or its base_ref machinery may survive in either
  // text — so no sentence or token can leave the loop without this test saying so.
  it('cuts the five named sentences from the loop and names no removed call anywhere in INSTRUCTIONS or REFERENCE', () => {
    for (const cut of [
      'One slice is one handoff (HO); one review covers the work item; code runs the gates.',
      'Findings advise only.',
      '6. Update the work item.',
      'skip only if trivial',
    ]) {
      expect(INSTRUCTIONS, cut).not.toContain(cut);
    }

    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('create-handoff');
      expect(text).not.toContain('derive-review');
      expect(text).not.toContain('restamp');
      expect(text).not.toContain('base_ref:');
      expect(text).not.toContain('re-dispatch (same base_ref)');
    }
  });

  // Why: step 1 names the one call and reads the response doc, not a hard-coded response path.
  it('step 1 says dispatch with work_item (+ slice) and reads its response doc, not a hard-coded path', () => {
    expect(INSTRUCTIONS).toContain('1. `dispatch` with `work_item` (+ `slice`)');
    expect(INSTRUCTIONS).toContain('Read its response doc.');
    expect(INSTRUCTIONS).not.toContain('wiki/handoffs/HO-XXXX.response.md');
  });

  // Why: a fix-up and the review that follows it are both the one `dispatch` call now; the loop
  // must say so instead of naming the removed `derive-review` tool.
  it('a fix-up is dispatch with work_item, slice and fixup_context, then the same review call', () => {
    expect(INSTRUCTIONS).toContain(
      'Any `fix`: step 1\'s call plus `fixup_context` = the findings to fix.',
    );
    expect(INSTRUCTIONS).toContain('`dispatch` with `mode: code_review` then reviews only the fix-up.');
  });

  // Why: the reference resource reads the resource pointer against the one remaining start call.
  it('points at the reference before the first dispatch, not the removed create-handoff', () => {
    expect(INSTRUCTIONS).toContain(`before your first \`dispatch\`: tools, modes, refusal codes, credentials, full recipe.`);
  });

  // Why: a failed run, a watchdog kill or stop-run all resume with the same `dispatch` call, never
  // a caller-supplied handoff path, a passed base_ref, or a restamp.
  it('the REFERENCE recovery recipe re-dispatches the same call, never a handoff, base_ref or restamp', () => {
    expect(REFERENCE).toContain(
      'then run the same `dispatch` call again (same `work_item`, `slice`, and `fixup_context` for a fix-up)',
    );
    expect(REFERENCE).toContain("the clone it cuts is already at the work item's branch tip");
    expect(REFERENCE).not.toContain('re-dispatch the same handoff');
  });

  // Why: the dispatch tool's own description still keeps conflicts_with_head, the chain-position refusal.
  it('the dispatch description keeps conflicts_with_head', () => {
    const dispatchTool = tools.find((tool) => tool.name === 'dispatch')!;
    expect(dispatchTool.description).toContain('conflicts_with_head');
  });

  // Why: the orchestrator must read every acceptance item after each run and resume an unmet one, never
  // routing it through the old partial_progress/resource_limit fix-up table.
  it('REFERENCE carries the Resume or fix-up block and drops the old fix-up routing table', () => {
    const resumeOrFixupLines = [
      "**Resume or fix-up** (after each implement run, before the next slice): read the delivered diff against every acceptance item of the slice; an item that is missing or wrong is unmet, even when the tests pass. The worker's report, and the `kind` in its `kb-dispatch-recovery.v1` block, is diagnosis that helps this reading, never the decision.",
      "- an unmet acceptance item → dispatch the same slice again: with `resume: true` when the work item's branch ends in a delivery of that slice; without it when the branch ends in that slice's kept work or the run committed nothing; never a fix-up",
      "- `scope_insufficient` → restore or widen the row's write_scope/data_mounts/export_mounts, then dispatch the same slice again the same way",
      '- `dependency_missing` → stop, report to operator (system-level)',
      '- `spec_unclear` → escalate to operator (needs human input)',
      '- a review finding, or a red test in a slice whose items are met → a fix-up (`fixup_context`)',
      '- at most three fix-ups on one chain, review-driven or not, then stop and report to the operator',
    ];
    for (const line of resumeOrFixupLines) {
      expect(REFERENCE, line).toContain(line);
    }
    expect(REFERENCE).toContain(
      'Before the next slice, read the delivered diff against every acceptance item of the slice (**Resume or fix-up**, below).',
    );
    expect(REFERENCE).not.toContain('Fix-up routing');
    expect(REFERENCE).not.toContain('partial_progress');
    expect(REFERENCE).not.toContain('resource_limit');

    const protocolCollapsed = collapsed('docs/dispatch-protocol.md');
    const S1 =
      "After each implement run, before the next slice, read the delivered diff against every acceptance item of the slice: an item that is missing or wrong is unmet, even when the tests pass. The worker's report is diagnosis that helps this reading, never the decision.";
    const S2 =
      "A slice with an unmet item is resumed, never repaired by a fix-up: dispatch the same `work_item` and `slice` again (with `fixup_context` when the chain end is a fix-up), with `resume: true` when the work item's branch ends in a delivery of that slice, and without it when the branch ends in that slice's kept work (`unfinished:` commits) or the run committed nothing. A fix-up repairs a review finding, or a red test in a slice whose items are met. After a resume of a delivery that a finished review covered, the chain takes a new review: the replaced review no longer counts for the chain, so its findings need no judgment.";
    expect(protocolCollapsed).toContain(S1);
    expect(protocolCollapsed).toContain(S2);
  });

  // Why: the reference, both tool descriptions and both docs must all name the acceptance-evidence gate
  // and its refusal reason so an orchestrator, the dispatch tool and an operator reading the docs agree.
  it('REFERENCE, the dispatch and merge-delivery tools, and the docs all name the acceptance-evidence gate', () => {
    const r1 =
      "- `SLICE_NOT_READY` `evidence_unmet` → a named test (an acceptance item ending `Check: test ...`) is missing or failing: dispatch the chain end's slice again with `resume: true`, as the refusal's next step says; when that step names the operator (no readable test report), report to the operator";
    expect(REFERENCE).toContain(r1);
    const r2 = "The response doc's `Acceptance evidence:` line lists each named test that is missing or failing.";
    expect(REFERENCE).toContain(r2);
    const step3Idx = REFERENCE.indexOf('3. Read result:');
    const step4Idx = REFERENCE.indexOf('4. Review, once per work item:');
    const r2Idx = REFERENCE.indexOf(r2);
    expect(step3Idx).toBeGreaterThanOrEqual(0);
    expect(step4Idx).toBeGreaterThan(step3Idx);
    expect(r2Idx).toBeGreaterThan(step3Idx);
    expect(r2Idx).toBeLessThan(step4Idx);

    const dispatchTool = tools.find((tool) => tool.name === 'dispatch')!;
    const d1 =
      ' The next slice and mode: code_review are refused SLICE_NOT_READY (detail.reason evidence_unmet) while a named test of the chain end\'s slice (an acceptance item ending Check: test `<path>` "<name>") is missing or failing in its host validation evidence; the next step is resume: true on the chain end\'s slice.';
    expect(dispatchTool.description).toContain(d1);

    const mergeDeliveryTool = tools.find((tool) => tool.name === 'merge-delivery')!;
    const m1 =
      " It refuses SLICE_NOT_READY (detail.reason evidence_unmet) while a named test of any slice of the chain is missing or failing; override_reason and override_actor merge past that too, on an operator's instruction, and the override record names the tests.";
    expect(mergeDeliveryTool.description).toContain(m1);

    const protocolCollapsed2 = collapsed('docs/dispatch-protocol.md');
    for (const phrase of ['{junit_report}', 'acceptance_evidence', 'Acceptance evidence:', 'evidence_unmet']) {
      expect(protocolCollapsed2, phrase).toContain(phrase);
    }
    const toolsDocCollapsed = collapsed('docs/mcp-tools.md');
    expect(toolsDocCollapsed).toContain('evidence_unmet');
  });
});
