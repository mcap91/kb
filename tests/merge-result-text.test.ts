/**
 * The merge-result gate (`merge-delivery` validates a non-fast-forward merge before main moves) is
 * pinned in every text an orchestrator or an operator reads, so a session that never read the code
 * still finds the refusal's next step and the limit on registered commands.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = path.resolve(__dirname, '..');

function collapsed(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8').replace(/\s+/g, ' ');
}

describe('the merge-result gate in the texts an orchestrator and an operator read', () => {
  // Why: an orchestrator that only ever sees REFERENCE must still learn the refusal exists and its next step.
  it('names the merge-result refusal in REFERENCE', () => {
    expect(REFERENCE).toContain('**Merge-result refusal:**');
  });

  // Why: REFERENCE's loop-spine merge step must say the merge can also be refused on the merge result, not only on the delivery.
  it('says the merge can refuse on the merge result, not only the last delivery, in REFERENCE', () => {
    expect(REFERENCE).toContain('or the merge result is not green');
  });

  // Why: the merge-delivery tool description is what a caller reads before calling the tool; it must say the gate runs on a real merge.
  it('says the tool also validates the merge result before main moves', () => {
    const mergeDelivery = tools.find((t) => t.name === 'merge-delivery');
    expect(mergeDelivery).toBeDefined();
    expect(mergeDelivery!.description).toContain('it also validates the merge result before main moves');
  });

  // Why: the protocol doc names the evidence file a reader greps for when a merge-result run is due.
  it('names the merge-result evidence file in docs/dispatch-protocol.md', () => {
    expect(collapsed('docs/dispatch-protocol.md')).toContain('`merge-validation-evidence.json`');
  });

  // Why: the protocol doc names the commit-message line that carries the validated tree, so a reader can find it in git log.
  it('names the Validated tree commit-message line in docs/dispatch-protocol.md', () => {
    expect(collapsed('docs/dispatch-protocol.md')).toContain('`Validated tree: <tree>`');
  });

  // Why: a repository owner learns the limit on registered commands — they must not read under wiki/ — only from this text.
  it('states the limit on what a registered command may read in docs/dispatch-protocol.md', () => {
    expect(collapsed('docs/dispatch-protocol.md')).toContain('must not read, discover or glob files under `wiki/`');
  });

  // Why: wiki record ids and slice references belong in the wiki, never in code, comments, docs or tests.
  it('contains no wiki record id in its own source', () => {
    const selfSource = fs.readFileSync(__filename, 'utf-8');
    expect(selfSource).not.toMatch(/\b(WK|IN|DEC|SRC|PLN|VAL|AREA|HO)-\d{4}\b/);
  });
});
