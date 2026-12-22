/**
 * The direct build (`dispatch` with `wk`, no prior `create-handoff` call, for a one-row work
 * item) is pinned in every text an agent or a person reads, so a session that never read the
 * code map still finds it.
 */
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { INSTRUCTIONS, REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = path.resolve(__dirname, '..');

function collapsed(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8').replace(/\s+/g, ' ');
}

// dispatch-cli isn't a tsconfig.tests.json project reference — loaded by file-URL dynamic import,
// the same way tests/dispatch-surface.test.ts loads it.
async function dispatchCliHelpText(): Promise<string> {
  const modulePath = path.resolve(repoRoot, 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await mod.run(['--help']);
    return logSpy.mock.calls.map((call) => String(call[0])).join('\n');
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

const DISPATCH_BLOCK_SENTENCE =
  '`dispatch` also takes `work_item` (+ optional `slice`): for a work item whose `## Slices` ' +
  'table has one row, it writes the handoff from that row and starts the run in the same call — a direct ' +
  'build, through the same gates as a slice chain. On a table with several rows and no `slice` it refuses ' +
  '`MISSING_FIELD` and lists the rows; a refusal after the write, before a controller spawns, removes the ' +
  'handoff file — once a controller has spawned, the file stays as that run\'s own record instead, whatever ' +
  'the start gate says, naming the run and saying it may still be live (`status`, `stop-run`).';

const PROTOCOL_SENTENCE =
  '`dispatch` (CLI and MCP) takes one of four forms: `work_item` alone for a slice; `work_item` with ' +
  '`fixup_context` for a fix-up; `work_item` with `mode: code_review` for a review; or a job `mode` (`redteam`, ' +
  '`research` or `explore_code`) with `title`, `acceptance` and `validation` for a job with no work item of ' +
  'its own.';

const MCP_TOOLS_SENTENCE =
  '`dispatch` takes one of four forms: `work_item` alone for a slice; `work_item` with `fixup_context` for a ' +
  'fix-up; `work_item` with `mode: code_review` for a review; or a job `mode` (`redteam`, `research` or ' +
  '`explore_code`) with `title`, `acceptance` and `validation` for a job with no work item of its own. ' +
  '`work_item` alone writes the handoff from the work item\'s `## Slices` row first — the table\'s one row when ' +
  '`slice` is omitted, a direct build in one call';

const EXACTLY_ONE_SENTENCE = 'exactly one of `handoff` and `wk`';

describe('the direct build in the texts agents and people read', () => {
  // Why: INSTRUCTIONS is the only text a client-capped agent ever sees; it must name the one call.
  // This slice's tighter character budget moved the "for a one-row work item" framing out of
  // INSTRUCTIONS (it stays in REFERENCE, checked below); INSTRUCTIONS keeps the compact `work_item (+
  // slice)` form, which names the same one call for both shapes.
  it('names the one call in INSTRUCTIONS, loop step 1', () => {
    expect(INSTRUCTIONS).toContain('`dispatch` with `work_item` (+ `slice`)');
  });

  // Why: REFERENCE is the full recipe; it must say the direct build passes every gate a slice chain passes.
  it('names the one call in REFERENCE and says every gate still applies', () => {
    expect(REFERENCE).toContain('`dispatch` with `work_item` alone');
    expect(REFERENCE).toContain('every gate a slice chain passes still applies');
  });

  // Why: the managed dispatch block is what a repo's own AGENTS.md/CLAUDE.md ships to every agent session.
  it('states the one call and its refusal in the managed dispatch block', () => {
    expect(collapsed('contract/agent-instructions/dispatch.md')).toContain(DISPATCH_BLOCK_SENTENCE);
  });

  // Why: the protocol doc is the deep-dive a reader follows from the managed block.
  it('states the one call, its gates and its refusals in docs/dispatch-protocol.md', () => {
    const text = collapsed('docs/dispatch-protocol.md');
    expect(text).toContain(PROTOCOL_SENTENCE);
    expect(text).toContain('through the same gates a slice chain passes');
    expect(text).toContain('`MISSING_FIELD` when the table has several rows and no');
  });

  // Why: docs/mcp-tools.md is the one-page tool contract; its dispatch row must carry wk and the refusal.
  it('states the one call and its refusal in the dispatch row of docs/mcp-tools.md', () => {
    expect(collapsed('docs/mcp-tools.md')).toContain(MCP_TOOLS_SENTENCE);
  });

  // Why: a job with no work item gives neither handoff nor wk, so the old two-form sentence is false;
  // every text an agent or a person reads must name the job form instead.
  it('no longer says exactly one of handoff and wk, in any of the texts above', async () => {
    const dispatchTool = tools.find((t) => t.name === 'dispatch')!;
    const texts = [
      dispatchTool.description,
      collapsed('docs/mcp-tools.md'),
      collapsed('docs/dispatch-protocol.md'),
      (await dispatchCliHelpText()).replace(/\s+/g, ' '),
    ];
    for (const text of texts) {
      expect(text).not.toContain(EXACTLY_ONE_SENTENCE);
    }
  });

  // Why: a planner must know one row with no slice section is the normal shape, so it is not split by habit.
  it('says one row is the normal shape in planner.md and orchestrator.md; planner.md also names the planner\'s choice, orchestrator.md no longer does', () => {
    const plannerText = fs.readFileSync(path.join(repoRoot, 'contract/roles/planner.md'), 'utf-8');
    const orchestratorText = fs.readFileSync(path.join(repoRoot, 'contract/roles/orchestrator.md'), 'utf-8');
    expect(plannerText).toContain('One row with no `### Slice` section is the normal shape for work that one worker builds');
    expect(plannerText).toContain("Several rows are the planner's choice, made only when the work needs more than one chained step.");
    expect(orchestratorText).toContain('One row with no slice section is the normal shape for work one worker builds');
    expect(orchestratorText).not.toContain("the planner's choice to split");
  });

  // Why: the issue template is where a planner first meets the Slices section; it must carry the same fact.
  it('says one row is the normal shape in the issue template', () => {
    const templateText = fs.readFileSync(path.join(repoRoot, 'contract/templates/issue.md'), 'utf-8');
    expect(templateText).toContain('One row with no slice section is the normal shape for work one worker builds');
    expect(templateText).toContain("several rows are the planner's choice to split a work item that needs more than one chained step");
  });
});
