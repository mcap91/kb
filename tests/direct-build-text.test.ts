/**
 * The direct build (`dispatch` with `wk`, no prior `create-handoff` call, for a one-row work
 * item) is pinned in every text an agent or a person reads, so a session that never read the
 * code map still finds it.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { INSTRUCTIONS, REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';

const repoRoot = path.resolve(__dirname, '..');

function collapsed(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8').replace(/\s+/g, ' ');
}

const DISPATCH_BLOCK_SENTENCE =
  '`dispatch` also takes `wk` (+ optional `slice`) in place of `handoff`: for a work item whose `## Slices` ' +
  'table has one row, it writes the handoff from that row and starts the run in the same call — a direct ' +
  'build, through the same gates as a slice chain. On a table with several rows and no `slice` it refuses ' +
  '`MISSING_FIELD` and lists the rows; a refusal after the write removes the handoff file.';

const PROTOCOL_SENTENCE =
  '`dispatch` (CLI and MCP) takes `wk` (+ optional `slice`) in place of `handoff`: exactly one of `handoff` ' +
  'and `wk` is given.';

const MCP_TOOLS_SENTENCE =
  'Exactly one of `handoff` and `wk` is given: `wk` writes the handoff from the work item\'s `## Slices` row ' +
  'first — the table\'s one row when `slice` is omitted, a direct build in one call';

describe('the direct build in the texts agents and people read', () => {
  // Why: INSTRUCTIONS is the only text a client-capped agent ever sees; it must name the one call.
  it('names the one call in INSTRUCTIONS, loop step 1', () => {
    expect(INSTRUCTIONS).toContain('`dispatch` with `wk` for a one-row work item');
  });

  // Why: REFERENCE is the full recipe; it must say the direct build passes every gate a slice chain passes.
  it('names the one call in REFERENCE and says every gate still applies', () => {
    expect(REFERENCE).toContain('`dispatch` with `wk` alone');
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

  // Why: a planner must know one row with no slice section is the normal shape, so it is not split by habit.
  it('says one row is the normal shape and several rows are the planner\'s choice, in planner.md and orchestrator.md', () => {
    const plannerText = fs.readFileSync(path.join(repoRoot, 'contract/roles/planner.md'), 'utf-8');
    const orchestratorText = fs.readFileSync(path.join(repoRoot, 'contract/roles/orchestrator.md'), 'utf-8');
    expect(plannerText).toContain('One row with no `### Slice` section is the normal shape for work that one worker builds');
    expect(plannerText).toContain("Several rows are the planner's choice, made only when the work needs more than one chained step.");
    expect(orchestratorText).toContain('One row with no slice section is the normal shape for work one worker builds');
    expect(orchestratorText).toContain("several rows are the planner's choice to split a work item that needs more than one chained step");
  });

  // Why: the issue template is where a planner first meets the Slices section; it must carry the same fact.
  it('says one row is the normal shape in the issue template', () => {
    const templateText = fs.readFileSync(path.join(repoRoot, 'contract/templates/issue.md'), 'utf-8');
    expect(templateText).toContain('One row with no slice section is the normal shape for work one worker builds');
    expect(templateText).toContain("several rows are the planner's choice to split a work item that needs more than one chained step");
  });

  // Why: wiki record ids and slice references belong in the wiki, never in code, comments, docs or tests.
  it('contains no wiki record id in its own source', () => {
    const selfSource = fs.readFileSync(__filename, 'utf-8');
    expect(selfSource).not.toMatch(/\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d{4}\b/);
  });
});
