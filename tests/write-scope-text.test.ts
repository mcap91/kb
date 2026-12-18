import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';

const repoRoot = path.resolve(__dirname, '..');
const dispatchBlockPath = path.join(repoRoot, 'contract/agent-instructions/dispatch.md');
const protocolPath = path.join(repoRoot, 'docs/dispatch-protocol.md');
const plannerPath = path.join(repoRoot, 'contract/roles/planner.md');

const REFERENCE_PARAGRAPH =
  'An entry that ends with `/` is a directory: the worker may create, edit, delete, rename and move ' +
  'files under it. Any other entry is one file, edited in place only: it is bound as one file under a ' +
  'read-only parent, so the worker cannot delete, rename or move it. A directory written without `/`, or ' +
  'a file written with one, refuses `STALE_WRITE_SCOPE`. A slice that deletes, renames or moves a file ' +
  'lists the narrowest directory that holds it, with the `/`, and does not list the file again as an ' +
  'entry of its own (that binds the file alone again); both ends of a rename or move sit under directory ' +
  'entries. A directory entry widens what the worker may change, what delivery accepts, and what the ' +
  'dirty-repo and base-drift checks cover. A file at the repo root cannot be covered, because the root ' +
  'cannot be an entry: delete or move it as a host step in the work item, outside dispatch. A directory a ' +
  'slice empties still exists in the jail as an empty mount point, so a validation command checks tracked ' +
  'files (`git ls-files`), never that a directory is gone.';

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

  // Why: wiki record ids and slice references belong in the wiki, never in code, comments, docs or tests.
  it('contains no wiki record id in its own source', () => {
    const selfSource = fs.readFileSync(__filename, 'utf-8');
    expect(selfSource).not.toMatch(/\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d{4}\b/);
  });
});
