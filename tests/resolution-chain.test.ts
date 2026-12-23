/**
 * A chain can carry a resolution commit (main merged in), and every chain step
 * reads it: `walkChain` accepts the one two-parent shape a resolution takes and refuses every
 * other merge commit; a later handoff chains on a resolution end without hitting the fix-up
 * limit or `conflicts_with_head`; `deriveReview` states a range whose diff excludes paths only
 * main changed; `mergeDelivery` merges a chain that carries a resolution (fast-forward, or a
 * validated merge commit when main moved on) and refuses a resolution delivered after the
 * governing review.
 *
 * This file carries its own fixtures (temp repos, hand-authored handoff files, resolution
 * commits built with `git commit-tree <tree> -p <chain end> -p <main sha>`), mirroring the two
 * styles already in this suite: the raw-git hand-rolled handoffs of `tests/merge-delivery.test.ts`
 * (copied below, not imported — that file's fixtures are not exported) for the resolution- and
 * merge-delivery-focused tests, and a lighter bare git repo for the pure `walkChain` checks.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import { loadValidationRegistry, validationRegistryFingerprint } from '../packages/dispatch-core/src/repo-config.js';
import { walkChain } from '../packages/dispatch-core/src/work-item-chain.js';
import { writeSliceWorkItem, SLICE_ID } from './helpers/slice-fixture.js';

const execFile = promisify(execFileCallback);

function probeBwrapFunctional(): boolean {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** The merge-result validation run (a real merge commit, not a fast-forward) needs a working bwrap. */
const BWRAP_FUNCTIONAL = probeBwrapFunctional();
if (!BWRAP_FUNCTIONAL) {
  console.warn('SKIPPED: a validated merge commit over a moved main needs a working bwrap (`bwrap --ro-bind / / true` failed).');
}

// --- shared git/file helpers (copied from tests/merge-delivery.test.ts's fixtures; that file's
// own fixtures are not exported, per this slice's "Evidence the tests must give") -----------------

/** The minimal `.id-state.json` `allocate()` needs (HO's id strategy is `allocated`); no bootstrap otherwise. */
async function writeIdState(dir: string): Promise<void> {
  // Starts well past every hand-rolled HO-000N id these fixtures write by hand, so `allocate()`
  // (createHandoff, deriveReview) never mints an id that collides with one of them.
  await writeFile(join(dir, 'wiki', '.id-state.json'), JSON.stringify({ HO: { next: 100, allocated: [] } }), 'utf-8');
}

async function initRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  await writeFile(join(dir, '.gitignore'), '.agent-runs/\n');
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 }] }),
  );
  await writeIdState(dir);
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

/** Bare init with no validation registry at all: for the fixtures that never exercise host validation. */
async function initBareRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  await writeFile(join(dir, '.gitignore'), '.agent-runs/\n');
  await writeIdState(dir);
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

async function workItemOf(dir: string, handoffId: string): Promise<string> {
  const content = await readFile(join(dir, 'wiki', 'handoffs', `${handoffId}.md`), 'utf8');
  const match = content.match(/^work_item:\s*"?([^"\n]+)"?\s*$/m);
  if (!match) throw new Error(`${handoffId}.md has no work_item field`);
  return match[1]!;
}

/** Writes files to disk without committing them -- fine for any handoff/response doc, read live
 * from the working tree regardless of git state; used where committing would itself advance
 * `HEAD` in a way a test needs to avoid (a literal fast-forward test). */
async function writeUncommitted(dir: string, files: Record<string, string>): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
}

async function createDeliveryBranch(
  dir: string,
  handoffId: string,
  files: Record<string, string> = { 'delivered-file.ts': 'export const x = 1;\n' },
  startPoint?: string,
): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const branchName = `dispatch/${workItem}`;
  const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  const baseBranch = stdout.trim();
  let branchExistsAlready = true;
  try {
    await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: dir });
  } catch {
    branchExistsAlready = false;
  }
  if (branchExistsAlready) {
    await execFile('git', ['checkout', branchName], { cwd: dir });
  } else {
    await execFile('git', ['checkout', '-b', branchName, ...(startPoint !== undefined ? [startPoint] : [])], { cwd: dir });
  }
  // Add only the delivery's own files, never `-A`: another handoff may still be uncommitted on
  // `baseBranch` at this point, and sweeping it into this branch's commit would make git delete
  // it from the working tree on the checkout back below (tracked here, absent from baseBranch's
  // tree) -- the gotcha tests/derive-review.test.ts's own deliverChainCommit notes.
  const relPaths = Object.keys(files);
  for (const relPath of relPaths) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), files[relPath]!);
  }
  await execFile('git', ['add', ...relPaths], { cwd: dir });
  await execFile('git', ['commit', '-m', `dispatch: ${handoffId}`], { cwd: dir });
  const deliverySha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await execFile('git', ['checkout', baseBranch], { cwd: dir });
  const handoffsDir = join(dir, 'wiki', 'handoffs');
  const reviewMarker = `dispatch/${handoffId}`;
  const stamped: string[] = [];
  for (const file of await readdir(handoffsDir)) {
    const filePath = join(handoffsDir, file);
    const content = await readFile(filePath, 'utf8');
    if (content.includes(`base_ref: ${reviewMarker}\n`) && content.includes(REVIEWED_SHA_STAMP)) {
      await writeFile(filePath, content.replace(REVIEWED_SHA_STAMP, deliverySha));
      stamped.push(filePath);
    }
  }
  // Add only the files this stamp pass actually touched: another handoff may still sit
  // uncommitted (untracked) in this same directory, and `git commit -a` stages no untracked file,
  // so it would fail outright with nothing of its own to commit.
  if (stamped.length > 0) {
    await execFile('git', ['add', ...stamped], { cwd: dir });
    await execFile('git', ['commit', '-m', `derive-review stamps for ${handoffId}`], { cwd: dir });
  }
}

const REVIEWED_RUN = 'RUN-00000000-0000-4000-8000-000000000001';
const REVIEWED_SHA_STAMP = '__REVIEWED_SHA__';

function evidencePath(dir: string, handoffId: string, runId = REVIEWED_RUN): string {
  return join(dir, '.agent-runs', 'runs', handoffId, runId, 'validation-evidence.json');
}

async function writeDeliveredRun(dir: string, handoffId: string, runId = REVIEWED_RUN): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const stateDir = join(dir, '.agent-runs', 'runs', handoffId, runId);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ schema_version: 2, outcome: 'delivered', branch: `dispatch/${workItem}`, completed_at: '2026-12-23T00:00:01.000Z' }),
  );
}

function passingTestStepResult(): Record<string, unknown> {
  return {
    name: 'test',
    argv: ['bash', '-c', 'exit 0'],
    network: false,
    exit_code: 0,
    signal: null,
    timed_out: false,
    duration_ms: 1,
    stdout_tail: '',
    stderr_tail: '',
    output_truncated: false,
    result: 'pass',
  };
}

async function writeEvidence(dir: string, handoffId: string, overrides: Record<string, unknown> = {}, runId = REVIEWED_RUN): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const { stdout } = await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: dir });
  const path = evidencePath(dir, handoffId, runId);
  await mkdir(join(path, '..'), { recursive: true });
  const loaded = await loadValidationRegistry(dir);
  const registryFingerprint = validationRegistryFingerprint(loaded.ok ? loaded.data : null);
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      handoff_id: handoffId,
      run_id: runId,
      delivery_branch: `dispatch/${workItem}`,
      delivery_sha: stdout.trim(),
      registry_fingerprint: registryFingerprint,
      started_at: '2026-12-23T00:00:00.000Z',
      completed_at: '2026-12-23T00:00:01.000Z',
      setup: null,
      commands: [passingTestStepResult()],
      outcome: 'pass',
      ...overrides,
    }),
  );
}

async function branchExists(dir: string, branchName: string): Promise<boolean> {
  const { stdout } = await execFile('git', ['branch', '--list', branchName], { cwd: dir });
  return stdout.trim() !== '';
}

function makeImplementHO(id: string, title: string, workItem: string, fixupContext?: string, slice?: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: implement',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    'base_ref:',
    ...(slice !== undefined ? [`slice: "${slice}"`] : []),
    ...(fixupContext !== undefined ? [`fixup_context: ${JSON.stringify(fixupContext)}`] : []),
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

/** A resolution's own handoff: `implement`, carrying `merge_head`, never `slice` or `fixup_context`. */
function makeResolutionHO(id: string, title: string, workItem: string, mergeHead: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: implement',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    'base_ref:',
    `merge_head: "${mergeHead}"`,
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

function makeReviewHO(
  id: string,
  title: string,
  baseRef: string,
  workItem: string,
  reviewedRun: string | null = REVIEWED_RUN,
  reviewedSha: string | null = REVIEWED_SHA_STAMP,
): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: code_review',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    `base_ref: ${baseRef}`,
    ...(reviewedRun !== null ? [`reviewed_run: "${reviewedRun}"`] : []),
    ...(reviewedSha !== null ? [`reviewed_sha: "${reviewedSha}"`] : []),
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

function makeReviewResponse(outcome: string, subject: string, includeFinding: boolean): string {
  const findings = includeFinding
    ? [{ id: 'F1', title: 'Example finding', severity: 'high', blocking: true, affected_paths: [{ path: 'example.ts', line: 1 }], control_id: null }]
    : [];
  const finding_counts = { total: findings.length, blocking: findings.length, critical: 0, high: findings.length, medium: 0, low: 0, info: 0 };
  const payload = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'reviewer',
    reported_subject: subject,
    reported_outcome: outcome,
    summary: 'Review complete',
    findings,
    finding_counts,
    reviewed_controls: [],
    kind: null,
  };
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    `recovery_outcome: ${outcome}`,
    'recovery_valid: true',
    'worker_report_chars: 500',
    ...(findings.length > 0
      ? [`recovery_findings: ${JSON.stringify(findings.map(({ id, title, severity, blocking }) => ({ id, title, severity, blocking })))}`]
      : []),
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    'Some review narration text.',
    '',
    '```kb-dispatch-recovery.v1',
    JSON.stringify(payload, null, 2),
    '```',
    '',
    '## Recovery Signal',
    '',
    `**Reported outcome:** ${outcome}`,
    '',
    'Review complete',
    '',
  ].join('\n');
}

/** A response doc for the implement handoff itself (what `deriveReview` needs to see it as delivered). */
function makeImplementResponse(subject: string): string {
  return [`---`, `handoff_id: ${subject}`, `outcome: delivered`, `---`, '', '# Response', ''].join('\n');
}

/**
 * Builds a two-parent commit on `branch` -- `parent1` first, `parent2` second -- with the given
 * subject, and moves `branch` to it. The tree is `git merge-tree --write-tree`'s clean result of
 * the two parents (a fact checked at planning: a resolution's own tree resolves the conflict and
 * this write-tree is clean, including after main moves on). Never asserts anything about
 * `parent2`'s own shape or reachability -- callers that need an INVALID resolution build one with
 * this directly.
 */
async function buildTwoParentCommit(dir: string, branch: string, parent1: string, parent2: string, subject: string): Promise<string> {
  const { stdout: treeOut } = await execFile('git', ['merge-tree', '--write-tree', parent1, parent2], { cwd: dir });
  const tree = treeOut.trim().split('\n')[0]!;
  const { stdout: commitOut } = await execFile('git', ['commit-tree', tree, '-p', parent1, '-p', parent2, '-m', subject], { cwd: dir });
  const sha = commitOut.trim();
  await execFile('git', ['update-ref', `refs/heads/${branch}`, sha], { cwd: dir });
  return sha;
}

/**
 * Authors a valid resolution handoff (`merge_head` = the current HEAD, read before anything else
 * is committed) and lands the two-parent resolution commit on `dispatch/<workItem>`, moving the
 * branch to it. Returns the resolution's own commit sha and the main sha it merged.
 */
async function createResolutionDelivery(
  dir: string,
  workItem: string,
  handoffId: string,
  title: string,
): Promise<{ sha: string; mergeHead: string }> {
  const mergeHead = await headSha(dir);
  // The handoff is written but never committed here: parseHandoff reads it live from the working
  // tree regardless of git state (the wiki layer is never reconstructed from history), and leaving
  // it uncommitted means authoring it never itself advances `HEAD` -- the one thing a real
  // resolution's own merge_head (read once, at authoring, per the dispatch run that lands it) also
  // never does. A test
  // that needs HO-0001.md etc. committed does so itself via `writeAndCommit`, same as every other
  // chain member here.
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(dir, 'wiki', 'handoffs', `${handoffId}.md`), makeResolutionHO(handoffId, title, workItem, mergeHead), 'utf-8');
  const chainEnd = (await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: dir })).stdout.trim();
  const sha = await buildTwoParentCommit(dir, `dispatch/${workItem}`, chainEnd, mergeHead, `dispatch: ${handoffId}`);
  return { sha, mergeHead };
}

let repoDir: string;

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'kb-resolution-chain-'));
});

afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

// --- walkChain: the one two-parent shape the chain accepts ---------------------------------------

describe('walkChain accepts a resolution commit and refuses every other merge commit', () => {
  beforeEach(async () => {
    await initBareRepo(repoDir);
  });

  it('lists a resolution as a chain member and does not list main\'s own commits', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });
    const sliceSha = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();

    // main moves on with its own commit before the resolution merges it.
    await writeAndCommit(repoDir, { 'main-only.txt': 'main only\n' }, 'main moves on');
    const mainSha = await headSha(repoDir);
    const { sha: resolutionSha } = await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0002', 'Resolve conflict with main');

    const result = await walkChain(repoDir, 'dispatch/WK-0001');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    const shas = result.data.membersNewestFirst.map((m) => m.commitSha);
    expect(shas).toEqual([resolutionSha, sliceSha]);
    expect(shas).not.toContain(mainSha);
    const resolutionMember = result.data.membersNewestFirst.find((m) => m.commitSha === resolutionSha)!;
    expect(resolutionMember.mergeHead).toBe(mainSha);
    const sliceMember = result.data.membersNewestFirst.find((m) => m.commitSha === sliceSha)!;
    expect(sliceMember.mergeHead).toBeUndefined();
  });

  it('refuses a two-parent commit whose handoff has no merge_head, naming its parents', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });
    const chainEnd = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();
    await writeAndCommit(repoDir, { 'main-only.txt': 'main only\n' }, 'main moves on');
    const mainSha = await headSha(repoDir);
    // HO-0002's handoff carries no merge_head at all -- an ordinary (invalid) merge commit.
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Not a resolution', 'WK-0001') }, 'author HO-0002');
    await buildTwoParentCommit(repoDir, 'dispatch/WK-0001', chainEnd, mainSha, 'dispatch: HO-0002');

    const result = await walkChain(repoDir, 'dispatch/WK-0001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('parents');
  });

  it('refuses a two-parent commit whose merge_head is not its second parent, naming its parents', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });
    const chainEnd = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();
    await writeAndCommit(repoDir, { 'main-a.txt': 'a\n' }, 'main commit A');
    const mainA = await headSha(repoDir);
    await writeAndCommit(repoDir, { 'main-b.txt': 'b\n' }, 'main commit B');
    const mainB = await headSha(repoDir);
    // merge_head names mainA, but the commit's actual second parent is mainB.
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.md': makeResolutionHO('HO-0002', 'Wrong merge_head', 'WK-0001', mainA) }, 'author HO-0002');
    await buildTwoParentCommit(repoDir, 'dispatch/WK-0001', chainEnd, mainB, 'dispatch: HO-0002');

    const result = await walkChain(repoDir, 'dispatch/WK-0001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('parents');
  });

  it('refuses a two-parent commit whose second parent is not reachable from HEAD, naming its parents', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });
    const chainEnd = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();

    // A commit built and never reachable from HEAD -- not main, however the merge_head stamp names it.
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-q', '-b', 'never-merged'], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'never-merged.txt': 'orphan\n' }, 'an orphan commit, never merged into HEAD');
    const orphanSha = await headSha(repoDir);
    await execFile('git', ['checkout', '-q', base], { cwd: repoDir });

    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.md': makeResolutionHO('HO-0002', 'Unreachable merge_head', 'WK-0001', orphanSha) }, 'author HO-0002');
    await buildTwoParentCommit(repoDir, 'dispatch/WK-0001', chainEnd, orphanSha, 'dispatch: HO-0002');

    const result = await walkChain(repoDir, 'dispatch/WK-0001');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('parents');
  });
});

// --- a later handoff chains on a resolution end -----------------------------------------------

describe('a later handoff chains on a resolution end', () => {
  beforeEach(async () => {
    await initBareRepo(repoDir);
  });

  async function setupResolvedChain(): Promise<void> {
    await writeSliceWorkItem(repoDir, 'WK-0001', { write_scope: ['src/a.ts'] });
    await writeAndCommit(
      repoDir,
      { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001', undefined, SLICE_ID) },
      'add work item + implement HO',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });
    await writeAndCommit(repoDir, { 'main-only.txt': 'main only\n' }, 'main moves on');
    await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0002', 'Resolve conflict with main');
  }

  it('a fix-up chains on the resolution end: its base_ref is the branch, and it is not refused for a conflict with HEAD', async () => {
    await setupResolvedChain();

    const result = await createHandoff({ dir: repoDir, work_item: 'WK-0001', slice: SLICE_ID, fixup_context: 'fix the thing the review found' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);

    const parsed = await parseHandoff(result.data.handoffPath);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.base_ref).toBe('dispatch/WK-0001');
    expect(parsed.data.fixup_context).toBe('fix the thing the review found');
  });

  it('the fix-up limit, set lower than the default, is not reached by the resolution itself', async () => {
    await writeAndCommit(repoDir, { 'wiki/.dispatch/limits.json': JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_fixups_per_chain: 1 }) }, 'lower the fix-up limit');

    await setupResolvedChain();

    const first = await createHandoff({ dir: repoDir, work_item: 'WK-0001', slice: SLICE_ID, fixup_context: 'first fix' });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(`expected ok, got: ${first.error}: ${first.message}`);
    // createHandoff only writes the file; commit it on its own before createDeliveryBranch's
    // `git add -A` can otherwise sweep it onto the wrong branch and delete it from this one on
    // the checkout back (the same gotcha tests/derive-review.test.ts's deliverChainCommit notes).
    await execFile('git', ['add', first.data.handoffRelativePath], { cwd: repoDir });
    await execFile('git', ['commit', '-q', '-m', `author ${first.data.handoffId}`], { cwd: repoDir });
    await createDeliveryBranch(repoDir, first.data.handoffId, { 'fix-one.ts': 'export const fix1 = 1;\n' }, 'dispatch/WK-0001');

    // One fix-up is already on the chain (first), past the resolution; a second must hit the limit of 1 --
    // proving the resolution itself was never counted (it would otherwise already be at the limit).
    const second = await createHandoff({ dir: repoDir, work_item: 'WK-0001', slice: SLICE_ID, fixup_context: 'second fix' });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe('FIXUP_LIMIT');
  });
});

// --- deriveReview excludes paths only main changed when the chain carries a resolution ---------

describe('deriveReview on a chain carrying a resolution', () => {
  beforeEach(async () => {
    await initBareRepo(repoDir);
  });

  it('states a range whose diff holds the chain\'s own paths and no path only main changed', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/issues/WK-0001.md': '---\nid: "WK-0001"\ntitle: "Fixture work item"\n---\n\n# WK-0001: Fixture work item\n',
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
      },
      'add work item + implement HO',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', { 'chain-file.ts': 'export const chain = 1;\n' });

    // Main moves on with its own, unrelated file before the resolution merges it in.
    await writeAndCommit(repoDir, { 'main-only.txt': 'main only\n' }, 'main moves on');
    const mergeHeadSha = await headSha(repoDir);
    const { sha: resolutionSha } = await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0002', 'Resolve conflict with main');

    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0002.response.md': makeImplementResponse('HO-0002') }, 'deliver HO-0002');
    await writeDeliveredRun(repoDir, 'HO-0002');
    await writeEvidence(repoDir, 'HO-0002', {});

    const result = await deriveReview({ dir: repoDir, work_item: 'WK-0001' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.range).toBe(`${mergeHeadSha}..${resolutionSha}`);

    const { stdout } = await execFile('git', ['diff', '--name-only', result.data.range], { cwd: repoDir });
    const changedPaths = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    expect(changedPaths).not.toContain('main-only.txt');
    expect(changedPaths).toContain('chain-file.ts');

    const objective = (await readFile(result.data.reviewPath, 'utf8'));
    expect(objective).toContain(`Range under review: ${mergeHeadSha}..${resolutionSha}`);
    expect(objective).toContain('no path that only main changed');
  });
});

// --- mergeDelivery merges a chain carrying a resolution -----------------------------------------

describe('mergeDelivery over a chain carrying a resolution', () => {
  beforeEach(async () => {
    await initRepo(repoDir);
  });

  it('fast-forwards a reviewed chain whose resolution merged the current HEAD', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001');
    const sliceSha = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();

    const { sha: resolutionSha } = await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0002', 'Resolve conflict with main');

    // Written but never committed: a real HO-0003 commit would itself advance `HEAD` past
    // mergeHead, breaking the one scenario this test is for -- a literal fast-forward.
    await writeUncommitted(repoDir, {
      'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: resolve', 'dispatch/HO-0002', 'WK-0001', REVIEWED_RUN, resolutionSha),
      'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0002', false),
    });
    await writeDeliveredRun(repoDir, 'HO-0002');
    await writeEvidence(repoDir, 'HO-0002', {});

    const result = await mergeDelivery({ dir: repoDir, work_item: 'WK-0001' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergedSha).toBe(resolutionSha);

    const afterHead = await headSha(repoDir);
    expect(afterHead).toBe(resolutionSha);
    for (const sha of [sliceSha, resolutionSha]) {
      await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: repoDir });
    }
    expect(await branchExists(repoDir, 'dispatch/WK-0001')).toBe(false);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('builds a validated merge commit when main moved on cleanly after the resolution', async () => {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001') }, 'add implement HO');
    await createDeliveryBranch(repoDir, 'HO-0001');
    const sliceSha = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();

    const { sha: resolutionSha } = await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0002', 'Resolve conflict with main');

    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: resolve', 'dispatch/HO-0002', 'WK-0001', REVIEWED_RUN, resolutionSha),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0002', false),
      },
      'add review HO',
    );
    await writeDeliveredRun(repoDir, 'HO-0002');
    await writeEvidence(repoDir, 'HO-0002', {});

    // Main moves on again, cleanly (a file untouched by the branch), after the resolution and its review.
    await writeAndCommit(repoDir, { 'main-advance.txt': 'advance\n' }, 'main moves on again');

    const result = await mergeDelivery({ dir: repoDir, work_item: 'WK-0001' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergeTreeValidation).toBe('merge_evidence');

    for (const sha of [sliceSha, resolutionSha]) {
      await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: repoDir });
    }
    await execFile('git', ['cat-file', '-e', 'HEAD:main-advance.txt'], { cwd: repoDir });
    await execFile('git', ['cat-file', '-e', 'HEAD:delivered-file.ts'], { cwd: repoDir });
    expect(await branchExists(repoDir, 'dispatch/WK-0001')).toBe(false);
  });

  it('refuses a resolution delivered after the governing review, naming the review call', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: the delivery', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const sliceSha = (await execFile('git', ['rev-parse', 'dispatch/WK-0001'], { cwd: repoDir })).stdout.trim();

    // The resolution lands only after HO-0002's review was already derived for the slice delivery.
    const { sha: resolutionSha } = await createResolutionDelivery(repoDir, 'WK-0001', 'HO-0003', 'Resolve conflict with main');

    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: 'WK-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain(resolutionSha);
    expect(result.message).toContain('HO-0003');
    expect(result.message).toContain('a resolution needs a review that covers it');
    expect(result.message).toContain('dispatch with work_item and mode: code_review');

    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, 'dispatch/WK-0001')).toBe(true);
    await execFile('git', ['merge-base', '--is-ancestor', sliceSha, 'dispatch/WK-0001'], { cwd: repoDir });
  });
});

// --- cold redteam amendment: the evidence_unmet message names the resolution, not a blank slice ---

describe('createHandoff evidence_unmet naming when the chain end is a resolution', () => {
  beforeEach(async () => {
    await initRepo(repoDir);
  });

  /** A work item whose `## Slices` table carries two rows, `s1` (delivered) and `s2` (next). */
  function makeTwoSliceWorkItemText(id: string): string {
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
      '## Slices',
      '',
      '| id | title | write_scope | depends_on | validation | status |',
      '|----|-------|-------------|------------|------------|--------|',
      '| s1 | First slice | src/a.ts | | npm test | done |',
      '| s2 | Second slice | src/b.ts | | npm test | todo |',
      '',
      '### Slice s1',
      '',
      'Build the first slice.',
      '',
      '#### Acceptance',
      '',
      '- The thing is done',
      '',
      '### Slice s2',
      '',
      'Build the second slice.',
      '',
      '#### Acceptance',
      '',
      '- The other thing is done',
      '',
    ].join('\n');
  }

  it('names the resolution in place of an empty slice when the chain end is a resolution', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/issues/WK-0005.md': makeTwoSliceWorkItemText('WK-0005'),
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0005', undefined, 's1'),
      },
      'add work item + implement HO',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', { 'src/a.ts': 'export const a = 1;\n' });
    await writeAndCommit(repoDir, { 'main-only.txt': 'main only\n' }, 'main moves on');
    await createResolutionDelivery(repoDir, 'WK-0005', 'HO-0002', 'Resolve conflict with main');

    await writeDeliveredRun(repoDir, 'HO-0002');
    await writeEvidence(repoDir, 'HO-0002', {
      acceptance_evidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/fixture.ts', name: 'thing works', handoffs: ['HO-0002'], in_tree: true, result: 'failing' }],
      },
    });

    const result = await createHandoff({ dir: repoDir, work_item: 'WK-0005', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    // The chain end's own handoff carries no `slice` (a resolution has none); the refusal names
    // the resolution itself in that slot rather than leaving it blank.
    expect(result.message).toContain('dispatch slice HO-0002 of WK-0005 again with resume: true');
    expect(result.message).not.toMatch(/dispatch slice\s+of WK-0005/);
  });
});
