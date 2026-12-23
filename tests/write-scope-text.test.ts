import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';

const repoRoot = path.resolve(__dirname, '..');
const dispatchBlockPath = path.join(repoRoot, 'install/agents-md/dispatch.md');
const protocolPath = path.join(repoRoot, 'docs/dispatch-protocol.md');
const plannerPath = path.join(repoRoot, 'agents/planner/prompt.md');
const orchestratorPath = path.join(repoRoot, 'agents/orchestrator/prompt.md');
const issueTemplatePath = path.join(repoRoot, 'install/wiki/templates/issue.md');

const REFERENCE_PARAGRAPH =
  'An entry that ends with `/` is a directory: the worker may create, edit, delete, rename and move ' +
  'files under it. Any other entry is one file, edited in place only: it is bound as one file under a ' +
  'read-only parent, so the worker cannot delete, rename or move it. A file entry may name a new file: ' +
  'it is created empty before the worker starts, and left out of the delivery if the worker never ' +
  'writes it. A directory written without `/`, or ' +
  'a file written with one, refuses `STALE_WRITE_SCOPE`. A slice that deletes, renames or moves a file ' +
  'lists the narrowest directory that holds it, with the `/`, and does not list the file again as an ' +
  'entry of its own (that binds the file alone again); both ends of a rename or move sit under directory ' +
  'entries. A directory entry widens what the worker may change, what delivery accepts, and what the ' +
  'dirty-repo and base-drift checks cover. A file at the repo root cannot be covered, because the root ' +
  'cannot be an entry: delete or move it as a host step in the work item, outside dispatch. A directory a ' +
  'slice empties still exists in the jail as an empty mount point, so a validation command checks tracked ' +
  'files (`git ls-files`), never that a directory is gone.';

const NEW_FILE_ENTRY_SENTENCE =
  'A file entry may name a new file: it is created empty before the worker starts, and left out of the ' +
  'delivery if the worker never writes it.';

const PLANNER_TEST_SCOPE_PARAGRAPH =
  "A slice's `write_scope` names each test file and fixture it creates or edits: the tests of the code " +
  'it changes, and every existing test that pins a text or a behavior it changes, found by search ' +
  'before the build. A file entry may name a file that does not exist yet: it is created empty before ' +
  'the worker starts, and the worker writes it in place. A test directory is an entry only when the ' +
  'slice deletes, renames or moves a file under it, or edits the hits of a search the worker runs and ' +
  "the slice section names; the section says which. The work item's own `write_scope` field follows " +
  "the same rule.";

const TEMPLATE_WRITE_SCOPE_SENTENCE =
  '`write_scope` names each file the slice creates or edits, its test files included; a test directory ' +
  '(with `/`) only when the slice deletes, renames or moves a file under it, or edits the hits of a ' +
  "search its section names.";

const overseerPath = path.join(repoRoot, 'agents/overseer/prompt.md');

const OVERSEER_DEFECT_SENTENCE =
  "When you confirm a defect, take the orchestrator's path: if it lies inside the scope of an open " +
  'work item, it goes to that work item, as a finding for its orchestrator or an edit to its record; ' +
  'if not, settle with the resolve skill whether the work needs to exist, and when it does, file a ' +
  'work item for it with the kb-wiki `create` tool, with the evidence, and name it in your report; ' +
  'filing it needs no operator ruling.';

const OVERSEER_EDIT_SENTENCE =
  'You write and run no code, dispatch nothing and author no handoffs; you may edit wiki records.';

const OVERSEER_RULING_SHAPE =
  'what to update in the wiki (the orchestrator executes an update to its own running work item; you ' +
  'make every other update)';

const ORCHESTRATOR_WIDENING_SENTENCE_1 =
  "When the host's run of a delivery is red on a test file outside its slice row, add that file to the " +
  "row's `write_scope` and, in the same edit, to the work item's own `write_scope` field, with a Notes " +
  'entry that names the file and the failing test, then send the fix-up; this is not a change outside ' +
  'the write scope.';

const ORCHESTRATOR_WIDENING_SENTENCE_2 =
  'This widening is the one exception to the condition that the scope does not change.';

const MANAGED_BLOCK_SENTENCES =
  'An entry that ends with `/` is a directory; any other entry is one file, which a worker can edit in ' +
  'place but cannot delete, rename or move. To delete, rename or move a file, list the narrowest ' +
  'directory that holds it, with the `/`; a file at the repo root is a host step.';

const PLANNER_PARAGRAPH =
  'In such a repo a `write_scope` entry that ends with `/` is a directory and any other entry is one ' +
  'file, which a worker can edit in place but cannot delete, rename or move. A slice that deletes, ' +
  'renames or moves a file lists the narrowest directory that holds it, with the `/`; a file at the ' +
  'repository root is deleted or moved by a host step the work item names.';

describe('the write_scope deletion rule in the texts a worker, an orchestrator and a planner read', () => {
  // Why: REFERENCE is what an orchestrator (or a client with no server instructions) reads for the full rule.
  it('states the deletion rule in REFERENCE, directly after the STALE_WRITE_SCOPE paragraph', () => {
    expect(REFERENCE).toContain(REFERENCE_PARAGRAPH);
  });

  // Why: the managed dispatch block is what a repo's own AGENTS.md/CLAUDE.md ships to every agent session.
  it('states the deletion rule in the managed dispatch block', () => {
    const blockText = fs.readFileSync(dispatchBlockPath, 'utf-8').replace(/\s+/g, ' ');
    expect(blockText).toContain(MANAGED_BLOCK_SENTENCES);
  });

  // Why: the protocol doc's Wall 1 bullet is the deep-dive a reader follows from the managed block.
  it('states the deletion rule in the protocol doc, and keeps the empty-directory validation note', () => {
    const protocolText = fs.readFileSync(protocolPath, 'utf-8').replace(/\s+/g, ' ');
    expect(protocolText).toContain('never that a directory is gone');
    expect(protocolText).toContain("a directory without `/`, a file with one");
  });

  // Why: a planner that never states the rule hands off a slice a worker cannot build.
  it('states the deletion rule in the planner role, in Author acceptance', () => {
    const plannerText = fs.readFileSync(plannerPath, 'utf-8');
    expect(plannerText).toContain(PLANNER_PARAGRAPH);
  });

  // Why: REFERENCE is what an orchestrator (or a client with no server instructions) reads for the full rule,
  // and must say a new write_scope file entry is created empty and dropped if the worker never writes it.
  it('states the new-file-entry sentence in REFERENCE', () => {
    expect(REFERENCE).toContain(NEW_FILE_ENTRY_SENTENCE);
  });

  // Why: the protocol doc's Wall 1 bullet is the deep-dive a reader follows from the managed block.
  it('states the new-file-entry sentence in the protocol doc', () => {
    const protocolText = fs.readFileSync(protocolPath, 'utf-8').replace(/\s+/g, ' ');
    expect(protocolText).toContain(NEW_FILE_ENTRY_SENTENCE);
  });
});

describe('a slice names the test files it writes', () => {
  // Why: a slice whose write_scope omits its own tests lets two work items that write different tests
  // collide on a shared tests/ directory entry (parallel-check's reason for existing).
  it('states the test-write-scope paragraph in the planner role, directly after the deletion-rule paragraph', () => {
    const plannerText = fs.readFileSync(plannerPath, 'utf-8');
    expect(plannerText).toContain(PLANNER_PARAGRAPH + '\n\n' + PLANNER_TEST_SCOPE_PARAGRAPH);
  });

  // Why: a template that does not say write_scope covers test files leaves a slice author guessing.
  it('states the write_scope sentence in the issue template Slices guide, and names a test file in both example rows', () => {
    const templateText = fs.readFileSync(issueTemplatePath, 'utf-8');
    expect(templateText).toContain(TEMPLATE_WRITE_SCOPE_SENTENCE);
    expect(templateText).toContain('| s1 | _first slice_ | path/to/file.ts, path/to/file.test.ts |');
    expect(templateText).toContain('| s2 | _second slice_ | path/to/other.ts, path/to/other.test.ts | s1 |');
  });

  // Why: this older judgment-call sentence stays gone regardless of what replaces it.
  it('states no lingering judgment-call sentence in the orchestrator role', () => {
    const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
    expect(orchestratorText).not.toContain('Decide which work items can be dispatched in parallel');
  });

  // Why: the overseer recommends what builds side by side and files the work a defect needs, so its
  // role names the check it runs first and the path a defect takes.
  it('states the defect path, the wiki-edit sentence and the ruling shape in the overseer role', () => {
    const overseerText = fs.readFileSync(overseerPath, 'utf-8');
    expect(overseerText).toContain(OVERSEER_DEFECT_SENTENCE);
    expect(overseerText).toContain(OVERSEER_EDIT_SENTENCE);
    expect(overseerText).toContain(OVERSEER_RULING_SHAPE);
    expect(overseerText).toContain('dispatch nothing');
    expect(overseerText).not.toContain('never edit WK or IN records');
    expect(overseerText).not.toContain('never edits WK or IN records');
  });

  // Why: each widening sentence is its own pin, so a planted removal of just one fails only that pin.
  it('states the first widening sentence (widen the row and the work item write_scope together) in the orchestrator role', () => {
    const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
    expect(orchestratorText).toContain(ORCHESTRATOR_WIDENING_SENTENCE_1);
  });

  it('states the second widening sentence (the one exception to "the scope does not change") in the orchestrator role', () => {
    const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
    expect(orchestratorText).toContain(ORCHESTRATOR_WIDENING_SENTENCE_2);
  });
});

// Why (2026-12-22 ruling): a shared path never holds a build back; limits on building at once live in
// code (parallel-check's own dependency and trial-merge checks), never in a sentence any role text or
// REFERENCE carries. The five sentences this slice removes, plus the generic patterns a future edit
// might reintroduce them under, are checked here so a planted replacement sentence is caught too.
const REMOVED_PARALLEL_GATE_SENTENCES = [
  'Two work items build at once only when `parallel-check` passes for them;',
  "Before that fix-up, run `parallel-check` for the work item against every other work item whose build " +
    'chain has not merged; when it fails, the two build one at a time: dispatch nothing more for this work ' +
    'item until the other has merged, and when the other already waits on this one, stop and report to ' +
    'the operator.',
  'Before you recommend that two work items build at once, run `parallel-check` for them, and ' +
    'recommend it only when the check passes.',
  '`parallel-check` compares these entries: a test directory in one work item conflicts ' +
    'with every other work item that writes a test, so the two do not build at once.',
  'Before two work items build at once, call `parallel-check` with both; build them side by side only when it passes.',
];

const PARALLEL_GATE_PATTERNS = ['only when `parallel-check` passes', 'only when it passes'];

function gatesBuildOnParallelCheck(text: string): boolean {
  return (
    REMOVED_PARALLEL_GATE_SENTENCES.some((sentence) => text.includes(sentence)) ||
    PARALLEL_GATE_PATTERNS.some((pattern) => text.includes(pattern))
  );
}

describe('building at once never depends on parallel-check passing', () => {
  // Why: shows the check bites — it must catch the old, removed sentence before it catches nothing.
  it('flags a planted sentence that gates building at once on parallel-check passing', () => {
    const planted =
      'Two work items build at once only when `parallel-check` passes for them; the slices of one ' +
      'work item are always sequential.';
    expect(gatesBuildOnParallelCheck(planted)).toBe(true);
    expect(gatesBuildOnParallelCheck('build them side by side only when it passes.')).toBe(true);
  });

  it('finds none of the removed sentences, and no generic gate pattern, in the orchestrator, overseer, planner roles or REFERENCE', () => {
    const orchestratorText = fs.readFileSync(orchestratorPath, 'utf-8');
    const overseerText = fs.readFileSync(overseerPath, 'utf-8');
    const plannerText = fs.readFileSync(plannerPath, 'utf-8');

    expect(gatesBuildOnParallelCheck(orchestratorText)).toBe(false);
    expect(gatesBuildOnParallelCheck(overseerText)).toBe(false);
    expect(gatesBuildOnParallelCheck(plannerText)).toBe(false);
    expect(gatesBuildOnParallelCheck(REFERENCE)).toBe(false);
  });
});
