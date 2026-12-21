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
const orchestratorPath = path.join(repoRoot, 'contract/roles/orchestrator.md');
const dispatchBlockPath = path.join(repoRoot, 'contract/agent-instructions/dispatch.md');

// The MCP client delivers only the first 2,048 characters of the server instructions.
const DELIVERED_CHARS = 2048;
const HEAD_LAST_SENTENCE =
  'Return to the operator only for: the completion report, a chain past three fix-ups, a merge conflict, a refusal or run outcome that needs operator action, a dead credential, or a new design decision.';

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
      'derive-review',
      'merge-delivery',
      '`fix`',
      '`dismiss`',
      '`defer`',
      'Do not ask the operator to approve a fix-up',
      'Never run tests yourself',
      'Each fix adds a test that fails before the fix and passes after it.',
      '`derive-review` on the fix-up HO then reviews only the fix-up',
      'with your `judgments` for every finding of every review on the chain',
      'Return to the operator only for',
      HEAD_LAST_SENTENCE,
    ]) {
      expect(delivered, phrase).toContain(phrase);
    }
  });

  // Why: the loop is all an orchestrator receives, so it must carry the fix-up budget, the conflict exit and the judgment entry shape itself.
  it('states the fix-up budget, the merge-conflict exit and the judgment entry shape inside the first 2,048 characters', () => {
    const delivered = INSTRUCTIONS.slice(0, DELIVERED_CHARS);
    for (const phrase of [
      'At most three fix-ups on one chain; past that, stop and report to the operator: the slice or the spec is wrong.',
      'a merge conflict',
      'Finding ids come from the review response; each entry is `{finding, judgment, reason}` (plus `review` with several reviews)',
      'while the chain has no finished review',
    ]) {
      expect(delivered, phrase).toContain(phrase);
    }
  });

  // Why: the later recipe must agree with the loop on the budget and on what a slice-generated fix-up carries.
  it('keeps one fix-up budget for the chain and tells how a slice fix-up gets its write scope', () => {
    for (const text of [INSTRUCTIONS, REFERENCE]) {
      expect(text).not.toContain('≤2 fix-up dispatches per implement');
    }
    expect(REFERENCE).toContain('at most three fix-ups on one chain, review-driven or not');
    expect(REFERENCE).toContain("carries the slice row's write scope");
  });

  // Why: the whole instruction string must fit the smallest client cap, and the pointer to the rest must survive it.
  it('fits the whole instruction string in the 2,048-character client cap and names the reference resource', () => {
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
    expect(REFERENCE).toContain('`derive-review` covers only the commits it did not see');
  });

  // Why: the loop must order the slices as one chain and one review after the last slice, not a review per slice.
  it('orders chained slices and one review after the last slice', () => {
    expect(INSTRUCTIONS).toContain('code chains each later slice on the last delivery');
    expect(REFERENCE).toContain('do not pass `base_ref` for a slice (only a fix-up names one)');
    expect(INSTRUCTIONS).toContain('Chain the next slice only on green.');
    expect(INSTRUCTIONS).toContain('After the last slice: `derive-review` on the last HO');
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

  // Why: derive-review and merge-delivery both refuse while a slice row of the work item has no delivery in the chain.
  it('names the refusal for an undelivered slice', () => {
    expect(REFERENCE).toContain(
      '`derive-review` refuses `SLICES_UNDELIVERED` while a slice of the work item has no delivery in the chain.',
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
    for (const phrase of ['`FIXUP_LIMIT`', 'abandon-delivery', '`not_on_chain_end`', '`conflicts_with_head`', 'or of two implement handoffs of one work item (`ACTIVE_RUN_EXISTS`)']) {
      expect(REFERENCE, phrase).toContain(phrase);
    }
    const blockText = fs.readFileSync(dispatchBlockPath, 'utf-8').replace(/\s+/g, ' ');
    expect(blockText).toContain('or of two implement handoffs of one work item (`ACTIVE_RUN_EXISTS`)');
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

  // Why: wiki record ids and slice references belong in the wiki, never in code, comments, docs or tests.
  it('contains no wiki record id and no slice reference in its own source', () => {
    const selfSource = fs.readFileSync(__filename, 'utf-8');
    expect(selfSource).not.toMatch(/\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d{4}\b|\bslice s\d/);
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

  // Why: the watch's headroom no longer bounds a delivery step at ~370s worst case; a delivery step may run up to its own 900s limit, so the reference must say so and drop the stale number.
  it('says a delivery step may run up to its own 900s limit, not the stale 370s worst case', () => {
    expect(REFERENCE).toContain('a delivery step may run up to its own 900s limit');
    expect(REFERENCE).not.toContain('about 370s');
  });

  // Why: an interactive session must never be told to run `watch` in the foreground; only a headless seat gets that form.
  it('tells no interactive session to run watch in the foreground', () => {
    const contractRoot = path.join(repoRoot, 'contract');
    const rolesDir = path.join(contractRoot, 'roles');
    const skillsDir = path.join(contractRoot, 'skills');
    const agentInstructionsDir = path.join(contractRoot, 'agent-instructions');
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
      ...listMarkdown(rolesDir, false),
      ...listMarkdown(skillsDir, true),
      ...listMarkdown(agentInstructionsDir, false),
      path.join(repoRoot, 'AGENTS.md'),
      path.join(repoRoot, 'CLAUDE.md'),
      ...listMarkdown(docsDir, false),
    ];

    expect(files).toContain(path.join(repoRoot, 'contract/roles/orchestrator.md'));
    expect(files).toContain(path.join(repoRoot, 'contract/agent-instructions/dispatch.md'));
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

  // Why: s1 built a one-call direct build (dispatch with wk, no create-handoff); the texts an agent reads
  // must name that call and say the direct build passes every gate a slice chain passes.
  it('names the direct build: dispatch with wk, through every gate a slice chain passes', () => {
    expect(INSTRUCTIONS).toContain('`dispatch` with `wk` for a one-row work item');
    expect(REFERENCE).toContain('`dispatch` with `wk` alone');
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
  // calling the gate again); the loop text must tell them apart within the 2,048-character cap.
  it('tells a failed test from a timed-out step within the 2,048-character cap, and the next-slice recipe step says the same', () => {
    const delivered = INSTRUCTIONS.slice(0, DELIVERED_CHARS);
    expect(delivered).toContain('A failed test gets a fix-up or a report; a timed-out step gets the gate called again.');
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

  // Why: provenance lives in git history and the wiki records, never in code, comments, docs or tests
  // (AGENTS.md, "No wiki language outside the wiki").
  it('contains no planning-record reference in the timeout-handling files', () => {
    const scannedFiles = [
      'packages/dispatch-core/src/host-validation.ts',
      'packages/dispatch-core/src/capture.ts',
      'packages/dispatch-core/src/merge-delivery.ts',
      'packages/dispatch-core/src/create-handoff.ts',
      'packages/dispatch-core/src/recovery-block.ts',
      'packages/dispatch-mcp/src/create-server.ts',
      'docs/dispatch-protocol.md',
      'tests/dispatch-delivery-validation.test.ts',
      'tests/host-validation.test.ts',
      'tests/merge-delivery.test.ts',
      'tests/create-handoff-slice.test.ts',
      'tests/dispatch-v2-s6a.test.ts',
    ];
    const forbiddenPatterns = [
      /Resolutions? rows? [0-9]/,
      /Scope points? [0-9]/,
      /Hardening rows? [0-9]/,
      /Rulings? rows? [0-9]/,
      /cold checks?/,
      /Acceptance \(Slice/,
      /Point [0-9]+ \//,
    ];
    for (const relPath of scannedFiles) {
      const fullPath = path.join(repoRoot, relPath);
      const lines = fs.readFileSync(fullPath, 'utf-8').split('\n');
      lines.forEach((line, index) => {
        for (const pattern of forbiddenPatterns) {
          expect(line, `${relPath}:${index + 1} matches ${pattern}`).not.toMatch(pattern);
        }
      });
    }
  });
});
