/**
 * A work item's chain end that no longer merges with `HEAD` is refused, before any paid step runs,
 * at four places: a later slice and a fix-up in create-handoff, derive-review, and dispatch
 * admission. `trialMerge` (work-item-chain.ts) runs `git merge-tree --write-tree` to find out;
 * `refuseConflictsWithHead` turns a conflict into the one refusal message every caller below shares.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { bootstrap } from '@kb/wiki-core';

import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { parseHandoff, type Handoff } from '../packages/dispatch-core/src/ho.js';
import type { CreateHandoffInput } from '../packages/dispatch-core/src/types.js';
import { trialMerge } from '../packages/dispatch-core/src/work-item-chain.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

async function writeTextFile(root: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content, 'utf-8');
}

// ---------------------------------------------------------------------------
// trialMerge
// ---------------------------------------------------------------------------

describe('trialMerge', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-trial-merge-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 'T');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function commitFile(rel: string, content: string, message: string): Promise<void> {
    await writeTextFile(repo, rel, content);
    git(repo, 'add', rel);
    git(repo, 'commit', '-q', '-m', message);
  }

  // Why: a clean merge must read as exit 0 — the tree id and no conflicts, never a refusal.
  it('a clean merge returns the tree id and no conflicts', async () => {
    await commitFile('base.txt', 'base\n', 'init');
    git(repo, 'checkout', '-q', '-b', 'feature');
    await commitFile('feature.txt', 'feature\n', 'feature change');
    git(repo, 'checkout', '-q', '-');

    const result = await trialMerge(repo, 'HEAD', 'feature');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.conflicts).toEqual([]);
    expect(result.data.tree).toMatch(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
  });

  // Why: a content conflict must list every conflicted path, in git's own order, never fewer or more.
  it('a content conflict returns the tree id and the conflicted paths', async () => {
    await commitFile('conflict.txt', 'base\n', 'init');
    git(repo, 'checkout', '-q', '-b', 'feature');
    await commitFile('conflict.txt', 'feature change\n', 'feature edits conflict.txt');
    git(repo, 'checkout', '-q', '-');
    await commitFile('conflict.txt', 'main change\n', 'main edits conflict.txt');

    const result = await trialMerge(repo, 'HEAD', 'feature');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.conflicts).toEqual(['conflict.txt']);
    expect(result.data.tree).toMatch(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
  });

  // Why: exit 1 with no tree record (an unknown ref) must never be misread as a conflict.
  it('an unknown ref refuses LOOKUP_FAILED, never a conflict', async () => {
    await commitFile('base.txt', 'base\n', 'init');

    const result = await trialMerge(repo, 'HEAD', 'nonexistent-ref');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('LOOKUP_FAILED');
    expect(result.message).toContain('HEAD');
    expect(result.message).toContain('nonexistent-ref');
    expect(result.message).toContain('git 2.38');
  });

  // Why: the command writes objects to the object store only — it must move no ref and touch
  // neither the index nor the working tree, even when it finds a conflict.
  it('a conflict run leaves for-each-ref, rev-parse HEAD and status --porcelain unchanged', async () => {
    await commitFile('conflict.txt', 'base\n', 'init');
    git(repo, 'checkout', '-q', '-b', 'feature');
    await commitFile('conflict.txt', 'feature change\n', 'feature edits conflict.txt');
    git(repo, 'checkout', '-q', '-');
    await commitFile('conflict.txt', 'main change\n', 'main edits conflict.txt');

    const beforeRefs = git(repo, 'for-each-ref');
    const beforeHead = git(repo, 'rev-parse', 'HEAD');
    const beforeStatus = git(repo, 'status', '--porcelain');

    const result = await trialMerge(repo, 'HEAD', 'feature');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.conflicts).toEqual(['conflict.txt']);

    expect(git(repo, 'for-each-ref')).toBe(beforeRefs);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(git(repo, 'status', '--porcelain')).toBe(beforeStatus);
  });
});

// ---------------------------------------------------------------------------
// create-handoff: a later slice and a fix-up
// ---------------------------------------------------------------------------

const WK = 'WK-9001';

const CHAIN_SLICES = [
  '## Slices',
  '',
  '| id | title | write_scope | depends_on | validation | status |',
  '|----|-------|-------------|------------|------------|--------|',
  '| s1 | First slice | src/one.ts | | npm test | todo |',
  '| s2 | Second slice | src/two.ts | s1 | npm test | todo |',
  '',
  '### Slice s1',
  '',
  'Build the first slice.',
  '',
  '#### Acceptance',
  '',
  '- [ ] The first slice is done',
  '',
  '### Slice s2',
  '',
  'Build the second slice.',
  '',
  '#### Acceptance',
  '',
  '- [ ] The second slice is done',
  '',
].join('\n');

/** A one-row Slices table: no slice of WK is left undelivered once s1's chain head is cut. */
const ONE_SLICE = [
  '## Slices',
  '',
  '| id | title | write_scope | depends_on | validation | status |',
  '|----|-------|-------------|------------|------------|--------|',
  '| s1 | First slice | src/one.ts | | npm test | todo |',
  '',
  '### Slice s1',
  '',
  'Build the first slice.',
  '',
  '#### Acceptance',
  '',
  '- [ ] The first slice is done',
  '',
].join('\n');

function wkText(id: string, slicesSection: string): string {
  return [
    '---',
    `id: "${id}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${id}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] The thing is done',
    '',
    slicesSection,
  ].join('\n');
}

/** A bootstrapped repo with `slicesSection`'s work item (default: two slices, s2 depends_on s1) and a conflict.txt base. */
async function setupRepo(slicesSection: string = CHAIN_SLICES): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'kb-chain-conflict-'));
  await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await writeTextFile(repo, `wiki/issues/${WK}.md`, wkText(WK, slicesSection));
  await writeTextFile(repo, 'src/one.ts', 'export {};\n');
  await writeTextFile(repo, 'src/two.ts', 'export {};\n');
  await writeTextFile(repo, 'conflict.txt', 'base\n');
  for (const args of [['init'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['add', '-A'], ['commit', '-m', 'init']]) {
    git(repo, ...args);
  }
  return repo;
}

/** Cuts `dispatch/<work item>` one commit ahead of `fromRef` (extending it when it already
 * exists), carrying a handoff, a delivered run and (unless `storedEvidence: 'none'`) a passing
 * stored evidence file — hand-rolled rather than tests/helpers/delivered-head.ts's
 * `makeDeliveredHead`, so the delivery commit can also change `conflict.txt`, which that
 * helper's fixed marker-file shape does not allow. */
async function deliverHead(
  repo: string,
  hoId: string,
  slice: string,
  opts: { fromRef?: string; branchConflictContent?: string; storedEvidence?: 'pass' | 'none' } = {},
): Promise<string> {
  await writeTextFile(
    repo,
    `wiki/handoffs/${hoId}.md`,
    [
      '---',
      `id: ${hoId}`,
      `title: "Fixture ${hoId}"`,
      'mode: implement',
      'write_scope: []',
      'base_ref: null',
      'web: false',
      'credentials: []',
      'read_first: []',
      `work_item: ${WK}`,
      `slice: ${slice}`,
      'acceptance:',
      '  - "AC-1: placeholder"',
      'validation: ["true"]',
      'status: draft',
      '---',
      '',
      `# ${hoId}`,
      '',
    ].join('\n'),
  );
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `author ${hoId}`);

  const current = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const branch = `dispatch/${WK}`;
  const branchExists = (() => {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();
  if (branchExists) {
    git(repo, 'checkout', '-q', branch);
  } else {
    git(repo, 'checkout', '-q', '-b', branch, opts.fromRef ?? 'HEAD');
  }
  if (opts.branchConflictContent !== undefined) {
    await writeTextFile(repo, 'conflict.txt', opts.branchConflictContent);
    git(repo, 'add', 'conflict.txt');
  } else {
    await writeTextFile(repo, `${hoId}.delivered`, 'delivered\n');
    git(repo, 'add', `${hoId}.delivered`);
  }
  git(repo, 'commit', '-q', '-m', `dispatch: ${hoId}`);
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', current);

  const runId = `RUN-${hoId.replace(/\D/g, '').padStart(8, '0')}-0000-4000-8000-000000000000`;
  const runDir = join(repo, '.agent-runs', 'runs', hoId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    `${JSON.stringify(
      { schema_version: 2, run_id: runId, handoff_id: hoId, status: 'delivered', outcome: 'delivered', branch, completed_at: new Date().toISOString() },
      null,
      2,
    )}\n`,
    'utf-8',
  );

  if (opts.storedEvidence !== 'none') {
    const evidenceDir = join(repo, '.agent-runs', 'runs', hoId, runId);
    await writeFile(
      join(evidenceDir, 'validation-evidence.json'),
      `${JSON.stringify(
        {
          schema_version: 1,
          handoff_id: hoId,
          run_id: runId,
          delivery_branch: branch,
          delivery_sha: sha,
          registry_fingerprint: 'sha256:fixture',
          started_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
          setup: null,
          commands: [],
          outcome: 'pass',
        },
        null,
        2,
      )}\n`,
      'utf-8',
    );
  }

  return branch;
}

/** Commits a change to `conflict.txt` on the current branch, so it no longer merges with a branch
 * whose own delivery commit changed the same file a different way (`deliverHead`'s `branchConflictContent`). */
async function conflictHeadWithMain(repo: string): Promise<void> {
  await writeTextFile(repo, 'conflict.txt', 'main change\n');
  git(repo, 'add', 'conflict.txt');
  git(repo, 'commit', '-q', '-m', 'main edits the conflicted file');
}

function chainInput(repo: string, overrides: Partial<CreateHandoffInput> = {}): CreateHandoffInput {
  return { dir: repo, work_item: WK, slice: 's2', ...overrides };
}

describe('create-handoff: a later slice', () => {
  let repo: string;

  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  it('a chain head that merges clean is built as before (base_ref set)', async () => {
    repo = await setupRepo();
    const branch = await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });

    const created = await createHandoff(chainInput(repo));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(branch);
  });

  it('a chain head that conflicts with HEAD refuses SLICE_NOT_READY with reason conflicts_with_head, names the conflicted path, and writes no handoff file', async () => {
    repo = await setupRepo();
    await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });
    await conflictHeadWithMain(repo);
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const created = await createHandoff(chainInput(repo));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('conflicts_with_head');
    expect((created.detail as { conflicts: string[] }).conflicts).toEqual(['conflict.txt']);
    expect((created.detail as { base_ref: string }).base_ref).toBe(`dispatch/${WK}`);
    expect(created.message).toContain('conflict.txt');
    expect(created.message).toContain('resolve_conflicts');
    expect(created.message).not.toContain('abandon-delivery');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  // Why: point 3's order — a conflict is read before this machine's own evidence (or lack of it)
  // for the head, so a conflicting chain head with no delivered run still refuses conflicts_with_head.
  it('order: a conflicting chain head with no delivered run refuses conflicts_with_head, not no_head_evidence', async () => {
    repo = await setupRepo();
    await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n', storedEvidence: 'none' });
    await conflictHeadWithMain(repo);

    const created = await createHandoff(chainInput(repo));
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBe('SLICE_NOT_READY');
    expect((created.detail as { reason: string }).reason).toBe('conflicts_with_head');
  });
});

describe('create-handoff: a fix-up', () => {
  let repo: string;

  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  function fixupInput(): CreateHandoffInput {
    return {
      dir: repo, work_item: WK, slice: 's1',
      fixup_context: 'F1: fix it',
    };
  }

  it('a chain end that merges clean accepts a fix-up (as before)', async () => {
    repo = await setupRepo();
    await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });

    const fixup = await createHandoff(fixupInput());
    expect(fixup.ok).toBe(true);
  });

  it('a chain end that conflicts with HEAD refuses a fix-up with SLICE_NOT_READY, reason conflicts_with_head, naming the conflicted path, and writes no handoff file', async () => {
    repo = await setupRepo();
    await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });
    await conflictHeadWithMain(repo);
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const fixup = await createHandoff(fixupInput());
    expect(fixup.ok).toBe(false);
    if (fixup.ok) return;
    expect(fixup.error).toBe('SLICE_NOT_READY');
    expect((fixup.detail as { reason: string }).reason).toBe('conflicts_with_head');
    expect((fixup.detail as { conflicts: string[] }).conflicts).toEqual(['conflict.txt']);
    expect(fixup.message).toContain('resolve_conflicts');
    expect(fixup.message).not.toContain('abandon-delivery');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// derive-review
// ---------------------------------------------------------------------------

describe('derive-review', () => {
  let repo: string;

  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  async function writeImplementResponse(hoId: string): Promise<void> {
    await writeTextFile(repo, `wiki/handoffs/${hoId}.response.md`, `---\nhandoff_id: ${hoId}\noutcome: delivered\n---\n\n# Response\n`);
  }

  it('a chain end that merges clean derives a review (as before)', async () => {
    repo = await setupRepo(ONE_SLICE);
    const hoId = 'HO-0001';
    await deliverHead(repo, hoId, 's1', { branchConflictContent: 'branch change\n' });
    await writeImplementResponse(hoId);

    const result = await deriveReview({ dir: repo, work_item: WK });
    expect(result.ok).toBe(true);
  });

  it('a chain end that conflicts with HEAD refuses derive-review with SLICE_NOT_READY, reason conflicts_with_head, naming the conflicted path, and writes no review handoff file', async () => {
    repo = await setupRepo(ONE_SLICE);
    const hoId = 'HO-0001';
    await deliverHead(repo, hoId, 's1', { branchConflictContent: 'branch change\n' });
    await writeImplementResponse(hoId);
    await conflictHeadWithMain(repo);
    const before = await readdir(join(repo, 'wiki', 'handoffs'));

    const result = await deriveReview({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('conflicts_with_head');
    expect((result.detail as { conflicts: string[] }).conflicts).toEqual(['conflict.txt']);
    expect((result.detail as { base_ref: string }).base_ref).toBe(`dispatch/${WK}`);
    expect(result.message).toContain('resolve_conflicts');
    expect(result.message).not.toContain('abandon-delivery');
    expect(await readdir(join(repo, 'wiki', 'handoffs'))).toEqual(before);
  });

  // Why: point 5's order — a conflict is read before the work item's undelivered rows, so a
  // conflicting chain with an undelivered slice row still refuses conflicts_with_head, not SLICES_UNDELIVERED.
  it('order: a conflicting chain with an undelivered slice row refuses conflicts_with_head, not SLICES_UNDELIVERED', async () => {
    repo = await setupRepo();
    const hoId = 'HO-0001';
    // s1 alone delivers; s2 (depends_on s1) has no delivery in the chain — SLICES_UNDELIVERED
    // would fire without the conflict check running first.
    await deliverHead(repo, hoId, 's1', { branchConflictContent: 'branch change\n' });
    await writeImplementResponse(hoId);
    await conflictHeadWithMain(repo);

    const result = await deriveReview({ dir: repo, work_item: WK });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('conflicts_with_head');
  });
});

// ---------------------------------------------------------------------------
// dispatch admission
// ---------------------------------------------------------------------------

describe('dispatch admission: a handoff with a base_ref and a work_item', () => {
  let repo: string;

  afterEach(async () => {
    if (repo) await rm(repo, { recursive: true, force: true });
  });

  it('a chain end that merges clean admits an implement handoff built on it (as before)', async () => {
    repo = await setupRepo();
    const branch = await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });
    const created = await createHandoff(chainInput(repo));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.data.base_ref).toBe(branch);

    const result = await checkAdmission(parsed.data, repo);
    expect(result.ok).toBe(true);
  });

  it('a chain end that conflicts with HEAD refuses admission of an implement handoff built on it, with reason conflicts_with_head and the conflicted path', async () => {
    repo = await setupRepo();
    await deliverHead(repo, 'HO-0001', 's1', { branchConflictContent: 'branch change\n' });
    const created = await createHandoff(chainInput(repo));
    if (!created.ok) throw new Error(created.message);
    const parsed = await parseHandoff(created.data.handoffPath);
    if (!parsed.ok) throw new Error(parsed.message);
    // Main moves AFTER the handoff was authored clean — exactly the case this slice closes.
    await conflictHeadWithMain(repo);

    const result = await checkAdmission(parsed.data, repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('conflicts_with_head');
    expect((result.detail as { conflicts: string[] }).conflicts).toEqual(['conflict.txt']);
  });

  // Why: point 6 — a handoff with no work_item (a code_review handoff built on no chain) is not
  // a step of any work item's chain, and is not checked, even when its base_ref genuinely conflicts.
  it('a code_review handoff with no work_item, whose base_ref is an existing dispatch/ branch that conflicts with HEAD, is not refused conflicts_with_head', async () => {
    repo = await setupRepo();
    git(repo, 'checkout', '-q', '-b', 'dispatch/HO-9002');
    await writeTextFile(repo, 'conflict.txt', 'branch change\n');
    git(repo, 'add', 'conflict.txt');
    git(repo, 'commit', '-q', '-m', 'dispatch: HO-9002');
    git(repo, 'checkout', '-q', '-');
    await conflictHeadWithMain(repo);

    const handoff: Handoff = {
      id: 'HO-9003',
      title: 'Fixture review',
      mode: 'code_review',
      write_scope: [],
      base_ref: 'dispatch/HO-9002',
      web: false,
      credentials: [],
      data_mounts: [],
      export_mounts: [],
      runtime_envs: [],
      read_first: [],
      vars: [],
      acceptance: ['AC-1: placeholder'],
      validation: ['true'],
      status: 'draft',
    };

    const result = await checkAdmission(handoff, repo);
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Shipped text
// ---------------------------------------------------------------------------

describe('shipped text names conflicts_with_head', () => {
  const repoRoot = path.resolve(__dirname, '..');

  it('docs/dispatch-protocol.md and docs/mcp-tools.md contain conflicts_with_head', () => {
    for (const relPath of ['docs/dispatch-protocol.md', 'docs/mcp-tools.md']) {
      const text = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      expect(text, relPath).toContain('conflicts_with_head');
    }
  });

  it('the dispatch tool description contains conflicts_with_head; abandon-delivery no longer names it', () => {
    const dispatchTool = tools.find((candidate) => candidate.name === 'dispatch');
    expect(dispatchTool).toBeTruthy();
    expect(dispatchTool?.description).toContain('conflicts_with_head');

    const abandonTool = tools.find((candidate) => candidate.name === 'abandon-delivery');
    expect(abandonTool).toBeTruthy();
    expect(abandonTool?.description).not.toContain('conflicts_with_head');
  });
});
