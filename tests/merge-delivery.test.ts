/**
 * WK-0132 Slice 3 — `mergeDelivery` tests.
 *
 * Covers the merge tool's ordered, fail-closed preconditions (review
 * evidence passes -> delivery branch exists -> working tree clean within the
 * merge's change set -> host validation evidence passes (WK-0294) -> merge
 * succeeds) plus the happy path
 * (fast-forward merge + branch delete). The shared fixtures model a derived
 * review: the review HO carries `reviewed_run`, and `createDeliveryBranch`
 * stamps the branch head into it as `reviewed_sha` (committed on the base,
 * so these merges are real merges, as in a tracked-wiki repo) and writes
 * passing host evidence for that head into the run's dir. Real
 * git repos in temp dirs — no personal/absolute paths in fixtures (WK-0043
 * rule).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFileSync } from 'node:child_process';

import { writeResponseDoc } from '../packages/dispatch-core/src/capture.js';
import type { DeliveryOutcome } from '../packages/dispatch-core/src/delivery.js';
import { mergeDelivery, selectLatestReview } from '../packages/dispatch-core/src/merge-delivery.js';
import { validateRecoveryPayload, type RecoveryBlockEvidence } from '../packages/dispatch-core/src/recovery-block.js';
import type { Handoff } from '../packages/dispatch-core/src/ho.js';
import { loadValidationRegistry, validationRegistryFingerprint } from '../packages/dispatch-core/src/repo-config.js';
import { JAIL_HERMETICITY_TEACHING_SENTENCE } from '../packages/dispatch-core/src/host-validation.js';
import { CANONICAL_CLONE_ROOT } from '../packages/dispatch-core/src/clone.js';

const execFile = promisify(execFileCallback);

function probeBwrapFunctional(): boolean {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Red host validation is produced live by a failing registered command, which needs a working bwrap. */
const BWRAP_FUNCTIONAL = probeBwrapFunctional();
if (!BWRAP_FUNCTIONAL) {
  console.warn('SKIPPED: red host validation merge tests require a working bwrap (`bwrap --ro-bind / / true` failed).');
}

async function initRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  // Run dirs are runtime state, never committed (as in every real dispatch repo).
  await writeFile(join(dir, '.gitignore'), '.agent-runs/\n');
  // Most merge tests gate on a registered, passing command: the
  // registry is empty only in the tests that explicitly remove this file.
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 }] }),
  );
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

/** `merge-delivery` takes `work_item`, not `handoff_id`; tests resolve the work item from the fixture's own handoff file. */
async function workItemOf(dir: string, handoffId: string): Promise<string> {
  const content = await readFile(join(dir, 'wiki', 'handoffs', `${handoffId}.md`), 'utf8');
  const match = content.match(/^work_item:\s*"?([^"\n]+)"?\s*$/m);
  if (!match) throw new Error(`${handoffId}.md has no work_item field`);
  return match[1]!;
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
}

/**
 * Branches off the current HEAD (captured as the base branch to return to),
 * adds the delivered file(s), commits them as the "worker" commit, then
 * checks back out — as `delivery.ts` lands worker commits in the real
 * pipeline. Then does derive-review's part: stamps the delivery sha into
 * every review HO for this branch (the `REVIEWED_SHA_STAMP` placeholder),
 * commits that on the base, and writes passing host evidence for the
 * delivery sha. `files` defaults to the single delivered file most tests use.
 */
async function createDeliveryBranch(
  dir: string,
  handoffId: string,
  files: Record<string, string> = { 'delivered-file.ts': 'export const x = 1;\n' },
  /** Branch the delivery starts from; a fix-up delivers on top of the delivery it fixes. Default: the current HEAD. */
  startPoint?: string,
): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const branchName = `dispatch/${workItem}`;
  const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  const baseBranch = stdout.trim();
  let branchExists = true;
  try {
    await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: dir });
  } catch {
    branchExists = false;
  }
  if (branchExists) {
    // Extends the work item's one branch from its current tip — the real CAS land never
    // honours a stale startPoint once the branch already exists.
    await execFile('git', ['checkout', branchName], { cwd: dir });
  } else {
    await execFile('git', ['checkout', '-b', branchName, ...(startPoint !== undefined ? [startPoint] : [])], { cwd: dir });
  }
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', `dispatch: ${handoffId}`], { cwd: dir });
  const deliverySha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await execFile('git', ['checkout', baseBranch], { cwd: dir });
  // Fixture-only marker: every review HO in this file is authored with `base_ref:
  // dispatch/<the handoff id it reviews>`, kept as the stamp-matching key even though the real
  // branch for every implement handoff of a work item is now dispatch/<work item> (`branchName`
  // above) — this is what lets several reviews of the same work item (one per delivery in a
  // fix-up chain) each get the right delivery sha, stamped at the right time.
  const handoffsDir = join(dir, 'wiki', 'handoffs');
  const reviewMarker = `dispatch/${handoffId}`;
  for (const file of await readdir(handoffsDir)) {
    const content = await readFile(join(handoffsDir, file), 'utf8');
    if (content.includes(`base_ref: ${reviewMarker}\n`) && content.includes(REVIEWED_SHA_STAMP)) {
      await writeFile(join(handoffsDir, file), content.replace(REVIEWED_SHA_STAMP, deliverySha));
    }
  }
  if ((await execFile('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim() !== '') {
    await execFile('git', ['commit', '-a', '-m', `derive-review stamps for ${handoffId}`], { cwd: dir });
  }
  await writeDeliveredRun(dir, handoffId);
  await writeEvidence(dir, handoffId, {});
}

/** The run state a delivered dispatch leaves; merge-delivery finds the head's evidence through it. */
async function writeDeliveredRun(dir: string, handoffId: string): Promise<void> {
  const workItem = await workItemOf(dir, handoffId);
  const stateDir = join(dir, '.agent-runs', 'runs', handoffId, REVIEWED_RUN);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ schema_version: 2, outcome: 'delivered', branch: `dispatch/${workItem}`, completed_at: '2026-11-09T00:00:01.000Z' }),
  );
}

/** Registers a command that fails on any delivery, so the head's evidence is red; merge-delivery produces it live. */
async function registerFailingCommand(dir: string): Promise<void> {
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  await writeAndCommit(
    dir,
    { 'wiki/.dispatch/validation.json': JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 1'], timeout_ms: 30_000 }] }) },
    'register a failing command',
  );
}

/** Registers a command that outlives its own limit on any delivery, so the head's evidence is a timeout; merge-delivery produces it live. */
async function registerTimingOutCommand(dir: string): Promise<void> {
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  await writeAndCommit(
    dir,
    { 'wiki/.dispatch/validation.json': JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'sleep 5'], timeout_ms: 1_000 }] }) },
    'register a command that times out',
  );
}

const REVIEWED_RUN = 'RUN-00000000-0000-4000-8000-000000000001';
/** Replaced with the delivery sha by `createDeliveryBranch`, which runs after the review HO is written. */
const REVIEWED_SHA_STAMP = '__REVIEWED_SHA__';

function evidencePath(dir: string, handoffId: string, runId = REVIEWED_RUN): string {
  return join(dir, '.agent-runs', 'runs', handoffId, runId, 'validation-evidence.json');
}

/** A passing `ValidationStepResult` for the registry's single `test` command, as the host would record it. */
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

/** Host validation evidence as derive-review writes it: passing, for the current branch head and registry. */
async function writeEvidence(dir: string, handoffId: string, overrides: Record<string, unknown>, runId = REVIEWED_RUN): Promise<void> {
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
      started_at: '2026-11-09T00:00:00.000Z',
      completed_at: '2026-11-09T00:00:01.000Z',
      setup: null,
      commands: [passingTestStepResult()],
      outcome: 'pass',
      ...overrides,
    }),
  );
}

/** Removes the registry committed by `initRepo`, leaving the registry empty (T1/T3/T4/T5 below). */
async function removeValidationRegistry(dir: string): Promise<void> {
  await execFile('git', ['rm', '-q', 'wiki/.dispatch/validation.json'], { cwd: dir });
  await execFile('git', ['commit', '-q', '-m', 'remove validation registry'], { cwd: dir });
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

/**
 * A passing ('no_findings') or blocking ('changes_requested') recovery
 * block, wrapped in the real response-doc shape the pipeline produces
 * (capture.ts's `writeResponseDoc`): the fenced block sits inside
 * `## Worker Report`, itself followed by a `## Recovery Signal` section —
 * NOT as the doc's own terminal content. The frontmatter carries the
 * `recovery_outcome`/`recovery_valid`/`worker_report_chars` fields
 * `checkReviewEvidence` actually reads (WK-0166); the body is realistic
 * evidence only, never re-parsed.
 *
 * `changes_requested` requires >=1 finding to be schema-valid
 * (recovery-block.ts's `validateOutcomeConsistency`), so `includeFinding`
 * must be true whenever `outcome` is `changes_requested` — otherwise the
 * block is invalid for the WRONG reason (malformed) rather than the reason
 * under test (a real, valid, blocking outcome).
 */
function makeReviewResponse(
  outcome: string,
  subject: string,
  includeFinding: boolean,
  findingIds: readonly string[] = ['F1'],
): string {
  const findings = includeFinding
    ? findingIds.map((id) => ({
        id,
        title: `Example finding ${id}`,
        severity: 'high',
        blocking: true,
        affected_paths: [{ path: 'packages/dispatch-core/src/example.ts', line: 10 }],
        control_id: null,
      }))
    : [];
  const finding_counts = {
    total: findings.length,
    blocking: findings.length,
    critical: 0,
    high: findings.length,
    medium: 0,
    low: 0,
    info: 0,
  };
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
    // As capture.ts stamps it: a valid block with findings only.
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

/**
 * A response doc whose `## Worker Report` section is real prose narration with
 * NO `kb-dispatch-recovery.v1` fenced block at all — DEC-0037's prose-fallback
 * shape for code_review/redteam (WK-0143 F2): the reviewer wrote a genuine
 * review and stopped, exactly the "2/3 miss rate" pattern diagnosed in WK-0143.
 */
function makeProseOnlyReviewResponse(subject: string): string {
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    'recovery_outcome: ',
    'recovery_valid: false',
    'worker_report_chars: 200',
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    'Reviewed the diff against the acceptance criteria. The change is correct, tests pass, ' +
      'and no blocking issues were found. This review has no structured recovery block.',
    '',
  ].join('\n');
}

/**
 * A response doc whose `## Worker Report` section is present but empty — no
 * prose, no recovery block. Distinguishes "no evidence a review ran at all"
 * (still fails) from "prose-only review" (advisory pass, above).
 */
function makeEmptyReviewResponse(subject: string): string {
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    'recovery_outcome: ',
    'recovery_valid: false',
    'worker_report_chars: 0',
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    '## Recovery Signal',
    '',
    '(none)',
    '',
  ].join('\n');
}

/**
 * A response doc predating frontmatter-based evidence (WK-0166): no
 * `recovery_outcome`/`recovery_valid`/`worker_report_chars` fields at all,
 * even though the body has a real, passing recovery block. Must refuse —
 * there is no legacy regex fallback.
 */
function makeLegacyReviewResponse(outcome: string, subject: string): string {
  const payload = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'reviewer',
    reported_subject: subject,
    reported_outcome: outcome,
    summary: 'Review complete',
    findings: [],
    finding_counts: { total: 0, blocking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    reviewed_controls: [],
    kind: null,
  };
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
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

/**
 * A structured-passing response doc whose worker report body starts with its
 * OWN `## ` heading (e.g. a reviewer's `## Review: WK-XXXX — ...`) — the
 * exact shape that broke the old `## Worker Report` regex (WK-0166: the
 * lazy `*?` stopped at this FIRST `\n## `, capturing only the blank line
 * between the section header and this heading). The frontmatter-based path
 * never looks at the body at all, so this must still merge as structured.
 */
function makeReviewResponseWithHeadingInBody(subject: string): string {
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    'recovery_outcome: passed_no_blocking_or_medium_findings',
    'recovery_valid: true',
    'worker_report_chars: 500',
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    `## Review: ${subject} — Example change`,
    '',
    'The change is correct, tests pass, and no blocking issues were found.',
    '',
    '```kb-dispatch-recovery.v1',
    JSON.stringify(
      {
        schema_version: 'kb-dispatch-recovery.v1',
        reported_role: 'reviewer',
        reported_subject: subject,
        reported_outcome: 'passed_no_blocking_or_medium_findings',
        summary: 'Review complete',
        findings: [],
        finding_counts: { total: 0, blocking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        reviewed_controls: [],
        kind: null,
      },
      null,
      2,
    ),
    '```',
    '',
  ].join('\n');
}

/** Minimal `Handoff` fixture for `selectLatestReview` unit tests — only `id` matters to selection. */
function makeHandoffFixture(id: string): Handoff {
  return {
    id,
    title: `Code review ${id}`,
    mode: 'code_review',
    write_scope: [],
    base_ref: 'dispatch/WK-0001',
    web: false,
    credentials: [],
    data_mounts: [],
    export_mounts: [],
    runtime_envs: [],
    read_first: [],
    vars: [],
    acceptance: [],
    validation: [],
    status: 'draft',
  };
}

let repoDir: string;

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'kb-merge-delivery-'));
  await initRepo(repoDir);
});

afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('mergeDelivery (WK-0132 Slice 3)', () => {
  it('merges a delivery branch and deletes it after a passing review', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');

    const beforeHead = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergedBranch).toBe(`dispatch/${await workItemOf(repoDir, 'HO-0001')}`);
    expect(result.data.reviewId).toBe('HO-0002');
    expect(result.data.reviewOutcome).toBe('no_findings');

    const afterHead = await headSha(repoDir);
    expect(afterHead).not.toBe(beforeHead);
    expect(result.data.mergeSha).toBe(afterHead);

    // HEAD must now contain the delivered file (merge actually landed it).
    await execFile('git', ['cat-file', '-e', 'HEAD:delivered-file.ts'], { cwd: repoDir });

    // The delivery branch must be gone.
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(false);
  });

  it('merges a delivery and finds its review when both handoff ids are five digits (past HO-9999)', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-10006.md': makeImplementHO('HO-10006', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-10007.md': makeReviewHO('HO-10007', 'Code review: Implement thing', 'dispatch/HO-10006', 'WK-0001'),
        'wiki/handoffs/HO-10007.response.md': makeReviewResponse('no_findings', 'HO-10006', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-10006');

    const beforeHead = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-10006') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergedBranch).toBe(`dispatch/${await workItemOf(repoDir, 'HO-10006')}`);
    expect(result.data.reviewId).toBe('HO-10007');
    expect(result.data.reviewOutcome).toBe('no_findings');

    const afterHead = await headSha(repoDir);
    expect(afterHead).not.toBe(beforeHead);
    expect(result.data.mergeSha).toBe(afterHead);

    await execFile('git', ['cat-file', '-e', 'HEAD:delivered-file.ts'], { cwd: repoDir });
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-10006')}`)).toBe(false);
  });

  // The derived review's stamps live in the wiki repo, so the code repo's base is still an ancestor of the delivery.
  it('fast-forwards a delivery in the nested-private wiki shape', async () => {
    await writeFile(join(repoDir, '.gitignore'), '.agent-runs/\nwiki/\n');
    // The outer repo must stop tracking the validation registry before the nested wiki repo
    // claims the path, or the outer repo ends up tracking a file inside the nested repo.
    await execFile('git', ['rm', '--cached', '-q', 'wiki/.dispatch/validation.json'], { cwd: repoDir });
    await execFile('git', ['commit', '-q', '-a', '-m', 'ignore nested wiki'], { cwd: repoDir });
    const wikiDir = join(repoDir, 'wiki');
    await execFile('git', ['init', '-q', wikiDir]);
    await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: wikiDir });
    await execFile('git', ['config', 'user.name', 'Test'], { cwd: wikiDir });
    await writeAndCommit(
      wikiDir,
      {
        'handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    const branchName = `dispatch/${await workItemOf(repoDir, 'HO-0001')}`;
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-q', '-b', branchName], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'delivered-file.ts': 'export const x = 1;\n' }, 'dispatch: HO-0001');
    const deliverySha = await headSha(repoDir);
    await execFile('git', ['checkout', '-q', base], { cwd: repoDir });
    const reviewPath = join(repoDir, 'wiki', 'handoffs', 'HO-0002.md');
    await writeFile(reviewPath, (await readFile(reviewPath, 'utf8')).replace(REVIEWED_SHA_STAMP, deliverySha));
    await execFile('git', ['commit', '-q', '-a', '-m', 'stamp'], { cwd: wikiDir });
    await writeDeliveredRun(repoDir, 'HO-0001');
    await writeEvidence(repoDir, 'HO-0001', {});

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergeSha).toBe(deliverySha);
    expect(await branchExists(repoDir, branchName)).toBe(false);
  });

  it('refuses to merge when no code_review HO exists for the branch', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0005.md': makeImplementHO('HO-0005', 'Implement lonely thing', 'WK-0003'),
      },
      'add implement HO only',
    );
    await createDeliveryBranch(repoDir, 'HO-0005');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0005') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0005')}`)).toBe(true);
  });

  it('refuses to merge when the delivery branch does not exist', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0006.md': makeImplementHO('HO-0006', 'Implement thing without a branch', 'WK-0004'),
        'wiki/handoffs/HO-0007.md': makeReviewHO(
          'HO-0007',
          'Code review: Implement thing without a branch',
          `dispatch/HO-0006`,
          'WK-0004',
          REVIEWED_RUN,
          'a'.repeat(40), // derived for a head whose branch is since gone
        ),
        'wiki/handoffs/HO-0007.response.md': makeReviewResponse('no_findings', 'HO-0006', false),
      },
      'add implement + review HOs (no delivery branch)',
    );
    // Deliberately no dispatch/HO-0006 branch.

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0006') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('BAD_RECORD');
  });

  // merge-delivery resolves the chain end itself from the work item
  // (findWorkItemChainHead, which lists only dispatch/ branches, never salvage/). A salvage branch
  // is therefore invisible to it: a work item with only a salvage branch and no dispatch/ branch
  // refuses BAD_RECORD naming the work item, the same as having nothing unmerged at all — there is
  // no handoff_id input left for a caller to point at a wrong branch, so the old salvage-specific
  // naming (reachable only through that input) no longer applies.
  it('refuses BAD_RECORD naming the work item when only a salvage branch exists for it', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0100.md': makeImplementHO('HO-0100', 'Implement thing that got watchdog-killed', 'WK-0004'),
      },
      'add implement HO (watchdog-killed, salvage only)',
    );
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-b', 'salvage/HO-0100/RUN-abc'], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'partial.ts': 'export const partial = 1;\n' }, 'salvage: HO-0100 RUN-abc');
    await execFile('git', ['checkout', base], { cwd: repoDir });

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0100') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('WK-0004');
    expect(result.message).toContain('has nothing unmerged to merge');
  });

  it('merges when the only dirty path is an unrelated untracked file', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0008.md': makeImplementHO('HO-0008', 'Implement thing', 'WK-0005'),
        'wiki/handoffs/HO-0009.md': makeReviewHO('HO-0009', 'Code review: Implement thing', 'dispatch/HO-0008', 'WK-0005'),
        'wiki/handoffs/HO-0009.response.md': makeReviewResponse('no_findings', 'HO-0008', false),
      },
      'add implement + review HOs (unrelated untracked)',
    );
    await createDeliveryBranch(repoDir, 'HO-0008');

    // An untracked file that is not part of the branch's change set.
    await writeFile(join(repoDir, 'untracked-scratch.txt'), 'scratch\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0008') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0008')}`)).toBe(false);
  });

  it('merges when the only dirty path is an unrelated unstaged edit to a tracked file', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0033.md': makeImplementHO('HO-0033', 'Implement thing', 'WK-0006'),
        'wiki/handoffs/HO-0034.md': makeReviewHO('HO-0034', 'Code review: Implement thing', 'dispatch/HO-0033', 'WK-0006'),
        'wiki/handoffs/HO-0034.response.md': makeReviewResponse('no_findings', 'HO-0033', false),
      },
      'add implement + review HOs (unrelated unstaged edit)',
    );
    await createDeliveryBranch(repoDir, 'HO-0033');

    // An unstaged edit to a tracked file the branch never touches.
    await writeFile(join(repoDir, 'dummy.txt'), 'edited locally\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0033') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0033')}`)).toBe(false);
  });

  it("refuses when a dirty path collides with the merge's change set, listing only the colliding paths", async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0035.md': makeImplementHO('HO-0035', 'Implement thing', 'WK-0007'),
        'wiki/handoffs/HO-0036.md': makeReviewHO('HO-0036', 'Code review: Implement thing', 'dispatch/HO-0035', 'WK-0007'),
        'wiki/handoffs/HO-0036.response.md': makeReviewResponse('no_findings', 'HO-0035', false),
      },
      'add implement + review HOs (colliding dirty path)',
    );
    // The branch changes the already-tracked dummy.txt, so it lands in the change set.
    await createDeliveryBranch(repoDir, 'HO-0035', { 'dummy.txt': 'changed on branch\n' });

    // Dirty dummy.txt locally (collides) and an unrelated file (does not).
    await writeFile(join(repoDir, 'dummy.txt'), 'edited locally\n');
    await writeFile(join(repoDir, 'scratch.txt'), 'scratch\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0035') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: ['dummy.txt'] });
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0035')}`)).toBe(true);
  });

  it('refuses when the branch renames a tracked file and the old path is dirty locally', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0045.md': makeImplementHO('HO-0045', 'Implement thing', 'WK-0012'),
        'wiki/handoffs/HO-0046.md': makeReviewHO('HO-0046', 'Code review: Implement thing', 'dispatch/HO-0045', 'WK-0012'),
        'wiki/handoffs/HO-0046.response.md': makeReviewResponse('no_findings', 'HO-0045', false),
      },
      'add implement + review HOs (rename collision)',
    );

    // The branch renames the already-tracked dummy.txt instead of adding a new file.
    const branchName = `dispatch/${await workItemOf(repoDir, 'HO-0045')}`;
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-b', branchName], { cwd: repoDir });
    await execFile('git', ['mv', 'dummy.txt', 'renamed.txt'], { cwd: repoDir });
    await execFile('git', ['commit', '-m', 'dispatch: HO-0045'], { cwd: repoDir });
    const deliverySha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', base], { cwd: repoDir });
    const reviewPath = join(repoDir, 'wiki', 'handoffs', 'HO-0046.md');
    await writeFile(reviewPath, (await readFile(reviewPath, 'utf8')).replace(REVIEWED_SHA_STAMP, deliverySha));
    await execFile('git', ['commit', '-a', '-m', 'derive-review stamps for HO-0045'], { cwd: repoDir });
    await writeEvidence(repoDir, 'HO-0045', {});

    // An unstaged edit at the OLD path the branch renamed away from.
    await writeFile(join(repoDir, 'dummy.txt'), 'edited locally\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0045') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: ['dummy.txt'] });
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0045')}`)).toBe(true);
  });

  it('refuses when an untracked file sits at a path the branch creates', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0037.md': makeImplementHO('HO-0037', 'Implement thing', 'WK-0008'),
        'wiki/handoffs/HO-0038.md': makeReviewHO('HO-0038', 'Code review: Implement thing', 'dispatch/HO-0037', 'WK-0008'),
        'wiki/handoffs/HO-0038.response.md': makeReviewResponse('no_findings', 'HO-0037', false),
      },
      'add implement + review HOs (untracked at created path)',
    );
    await createDeliveryBranch(repoDir, 'HO-0037');

    // Untracked locally at the exact path the branch would create.
    await writeFile(join(repoDir, 'delivered-file.ts'), 'local draft\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0037') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: ['delivered-file.ts'] });
  });

  it('refuses when an unrelated path is staged, listing the staged path', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0039.md': makeImplementHO('HO-0039', 'Implement thing', 'WK-0009'),
        'wiki/handoffs/HO-0040.md': makeReviewHO('HO-0040', 'Code review: Implement thing', 'dispatch/HO-0039', 'WK-0009'),
        'wiki/handoffs/HO-0040.response.md': makeReviewResponse('no_findings', 'HO-0039', false),
      },
      'add implement + review HOs (staged unrelated file)',
    );
    await createDeliveryBranch(repoDir, 'HO-0039');

    await writeFile(join(repoDir, 'staged-unrelated.txt'), 'staged\n');
    await execFile('git', ['add', 'staged-unrelated.txt'], { cwd: repoDir });

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0039') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: ['staged-unrelated.txt'] });
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0039')}`)).toBe(true);
  });

  it('refuses on a file/directory prefix clash between a dirty path and the change set', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0041.md': makeImplementHO('HO-0041', 'Implement thing', 'WK-0010'),
        'wiki/handoffs/HO-0042.md': makeReviewHO('HO-0042', 'Code review: Implement thing', 'dispatch/HO-0041', 'WK-0010'),
        'wiki/handoffs/HO-0042.response.md': makeReviewResponse('no_findings', 'HO-0041', false),
      },
      'add implement + review HOs (directory prefix clash)',
    );
    // The branch adds a file inside a directory; locally there's a plain file of the same name as the directory.
    await createDeliveryBranch(repoDir, 'HO-0041', { 'conflict/dir/file.ts': 'export const y = 1;\n' });
    await writeFile(join(repoDir, 'conflict'), 'a local file, not a directory\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0041') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.detail).toMatchObject({ dirtyPaths: ['conflict'] });
  });

  it('keeps unrelated dirty files out of the merge commit and leaves them unchanged afterward', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0043.md': makeImplementHO('HO-0043', 'Implement thing', 'WK-0011'),
        'wiki/handoffs/HO-0044.md': makeReviewHO('HO-0044', 'Code review: Implement thing', 'dispatch/HO-0043', 'WK-0011'),
        'wiki/handoffs/HO-0044.response.md': makeReviewResponse('no_findings', 'HO-0043', false),
      },
      'add implement + review HOs (survives merge)',
    );
    await createDeliveryBranch(repoDir, 'HO-0043');
    const preMergeHead = await headSha(repoDir);

    await writeFile(join(repoDir, 'untouched.txt'), 'before\n');
    await writeFile(join(repoDir, 'dummy.txt'), 'edited unstaged\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0043') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);

    // The merge commit's diff from the pre-merge HEAD is exactly the branch's own
    // diff (a clean merge's first-parent diff equals its merge-base-to-branch diff) —
    // the unrelated dirty files never entered it.
    const { stdout } = await execFile(
      'git',
      ['diff', '--name-only', '--no-renames', preMergeHead, result.data.mergeSha],
      { cwd: repoDir },
    );
    const changed = stdout.trim().split('\n').filter((l) => l.length > 0);
    expect(changed).toEqual(['delivered-file.ts']);

    // The dirty files survive, unchanged, in the working tree.
    expect(await readFile(join(repoDir, 'untouched.txt'), 'utf8')).toBe('before\n');
    expect(await readFile(join(repoDir, 'dummy.txt'), 'utf8')).toBe('edited unstaged\n');
  });

  it('merges a prose-only review (no recovery block) with an advisory verdict (DEC-0037, WK-0143)', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0010.md': makeImplementHO('HO-0010', 'Implement prose-reviewed thing', 'WK-0006'),
        'wiki/handoffs/HO-0011.md': makeReviewHO(
          'HO-0011',
          'Code review: Implement prose-reviewed thing',
          `dispatch/HO-0010`,
          'WK-0006',
        ),
        'wiki/handoffs/HO-0011.response.md': makeProseOnlyReviewResponse('HO-0010'),
      },
      'add implement + review HOs (prose-only review)',
    );
    await createDeliveryBranch(repoDir, 'HO-0010');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0010') });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.ok).toBe(true);
    expect(result.data.mergedBranch).toBe(`dispatch/${await workItemOf(repoDir, 'HO-0010')}`);
    expect(result.data.reviewId).toBe('HO-0011');
    expect(result.data.verdict).toBe('advisory');

    // The merge still landed and cleaned up despite the missing block.
    await execFile('git', ['cat-file', '-e', 'HEAD:delivered-file.ts'], { cwd: repoDir });
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0010')}`)).toBe(false);
  });

  it('refuses to merge when the review response has no recovery block AND no real review content', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0012.md': makeImplementHO('HO-0012', 'Implement empty-reviewed thing', 'WK-0007'),
        'wiki/handoffs/HO-0013.md': makeReviewHO(
          'HO-0013',
          'Code review: Implement empty-reviewed thing',
          `dispatch/HO-0012`,
          'WK-0007',
        ),
        'wiki/handoffs/HO-0013.response.md': makeEmptyReviewResponse('HO-0012'),
      },
      'add implement + review HOs (empty review response)',
    );
    await createDeliveryBranch(repoDir, 'HO-0012');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0012') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');

    // Refusal must not have touched the branch.
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0012')}`)).toBe(true);
  });

  it('structured passing review reports verdict: structured', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0014.md': makeImplementHO('HO-0014', 'Implement structured-reviewed thing', 'WK-0008'),
        'wiki/handoffs/HO-0015.md': makeReviewHO(
          'HO-0015',
          'Code review: Implement structured-reviewed thing',
          `dispatch/HO-0014`,
          'WK-0008',
        ),
        'wiki/handoffs/HO-0015.response.md': makeReviewResponse('no_findings', 'HO-0014', false),
      },
      'add implement + review HOs (structured verdict check)',
    );
    await createDeliveryBranch(repoDir, 'HO-0014');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0014') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.verdict).toBe('structured');
  });

  // -- WK-0166: frontmatter-based evidence (regex re-parse deleted) --------

  it('merges as structured when the worker report body has its own ## headings (WK-0166)', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0016.md': makeImplementHO('HO-0016', 'Implement heading-in-body thing', 'WK-0166'),
        'wiki/handoffs/HO-0017.md': makeReviewHO(
          'HO-0017',
          'Code review: Implement heading-in-body thing',
          `dispatch/HO-0016`,
          'WK-0166',
        ),
        'wiki/handoffs/HO-0017.response.md': makeReviewResponseWithHeadingInBody('HO-0016'),
      },
      'add implement + review HOs (heading-in-body worker report)',
    );
    await createDeliveryBranch(repoDir, 'HO-0016');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0016') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.reviewId).toBe('HO-0017');
    expect(result.data.verdict).toBe('structured');
    expect(result.data.reviewOutcome).toBe('passed_no_blocking_or_medium_findings');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0016')}`)).toBe(false);
  });

  it('merges as advisory when frontmatter reports recovery_valid: false with a non-empty worker report', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0018.md': makeImplementHO('HO-0018', 'Implement advisory-frontmatter thing', 'WK-0166'),
        'wiki/handoffs/HO-0019.md': makeReviewHO(
          'HO-0019',
          'Code review: Implement advisory-frontmatter thing',
          `dispatch/HO-0018`,
          'WK-0166',
        ),
        'wiki/handoffs/HO-0019.response.md': makeProseOnlyReviewResponse('HO-0018'),
      },
      'add implement + review HOs (advisory frontmatter)',
    );
    await createDeliveryBranch(repoDir, 'HO-0018');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0018') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.verdict).toBe('advisory');
  });

  it('fails closed when frontmatter reports worker_report_chars: 0', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0020.md': makeImplementHO('HO-0020', 'Implement empty-frontmatter thing', 'WK-0166'),
        'wiki/handoffs/HO-0021.md': makeReviewHO(
          'HO-0021',
          'Code review: Implement empty-frontmatter thing',
          `dispatch/HO-0020`,
          'WK-0166',
        ),
        'wiki/handoffs/HO-0021.response.md': makeEmptyReviewResponse('HO-0020'),
      },
      'add implement + review HOs (empty frontmatter)',
    );
    await createDeliveryBranch(repoDir, 'HO-0020');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0020') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0020')}`)).toBe(true);
  });

  it('does not treat a response doc with none of the evidence stamps as a finished review: refuses, naming it and its state', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0022.md': makeImplementHO('HO-0022', 'Implement legacy-doc thing', 'WK-0166'),
        'wiki/handoffs/HO-0023.md': makeReviewHO(
          'HO-0023',
          'Code review: Implement legacy-doc thing',
          `dispatch/HO-0022`,
          'WK-0166',
        ),
        'wiki/handoffs/HO-0023.response.md': makeLegacyReviewResponse('no_findings', 'HO-0022'),
      },
      'add implement + review HOs (legacy response doc)',
    );
    await createDeliveryBranch(repoDir, 'HO-0022');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0022') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('No finished code_review');
    expect(result.message).toContain('HO-0023 (no evidence stamps)');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0022')}`)).toBe(true);
  });

  it('ignores a review with no evidence stamps when a finished review exists', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0022.md': makeImplementHO('HO-0022', 'Implement thing', 'WK-0166'),
        'wiki/handoffs/HO-0023.md': makeReviewHO('HO-0023', 'Code review', 'dispatch/HO-0022', 'WK-0166'),
        'wiki/handoffs/HO-0023.response.md': makeReviewResponse('no_findings', 'HO-0022', false),
        'wiki/handoffs/HO-0024.md': makeReviewHO('HO-0024', 'Code review again', 'dispatch/HO-0022', 'WK-0166'),
        'wiki/handoffs/HO-0024.response.md': makeLegacyReviewResponse('no_findings', 'HO-0022'),
      },
      'add implement + a finished review + a newer review with no stamps',
    );
    await createDeliveryBranch(repoDir, 'HO-0022');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0022') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.data.reviewId).toBe('HO-0023');
  });

  // -- WK-0207: newest matching review wins, not the first readdir match --

  describe('selectLatestReview (WK-0207)', () => {
    const ids = ['HO-0012', 'HO-0105', 'HO-0003', 'HO-0098'];
    const expectedWinner = 'HO-0105';

    it('picks the highest numeric id when candidates are given in id order', () => {
      const sorted = [...ids].sort();
      const candidates = sorted.map(makeHandoffFixture);
      expect(selectLatestReview(candidates)?.id).toBe(expectedWinner);
    });

    it('picks the highest numeric id when candidates are given in reversed order', () => {
      const reversed = [...ids].sort().reverse();
      const candidates = reversed.map(makeHandoffFixture);
      expect(selectLatestReview(candidates)?.id).toBe(expectedWinner);
    });

    it('picks the highest numeric id when candidates are given in a fixed shuffled order', () => {
      const shuffled = ['HO-0098', 'HO-0003', 'HO-0105', 'HO-0012'];
      const candidates = shuffled.map(makeHandoffFixture);
      expect(selectLatestReview(candidates)?.id).toBe(expectedWinner);
    });
  });

  it('merges and reports the newer reviewId when an older review was changes_requested and a newer review passes (WK-0207)', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0024.md': makeImplementHO('HO-0024', 'Implement re-reviewed thing', 'WK-0207'),
        'wiki/handoffs/HO-0025.md': makeReviewHO('HO-0025', 'Code review: Implement re-reviewed thing', 'dispatch/HO-0024', 'WK-0207'),
        'wiki/handoffs/HO-0025.response.md': makeReviewResponse('changes_requested', 'HO-0024', true),
        'wiki/handoffs/HO-0026.md': makeReviewHO('HO-0026', 'Code review: Implement re-reviewed thing (re-review)', 'dispatch/HO-0024', 'WK-0207'),
        'wiki/handoffs/HO-0026.response.md': makeReviewResponse('no_findings', 'HO-0024', false),
      },
      'add implement HO + older failing review + newer passing re-review',
    );
    await createDeliveryBranch(repoDir, 'HO-0024');

    // The older review's finding still needs its judgment; the newer review governs.
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0024'),
      judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'fixed in the same delivery' }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.reviewId).toBe('HO-0026');
    expect(result.data.reviewOutcome).toBe('no_findings');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0024')}`)).toBe(false);
  });

  it('names the newer review id in the refusal when an older review passed and a newer review has an unjudged finding', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0027.md': makeImplementHO('HO-0027', 'Implement regressed thing', 'WK-0207'),
        'wiki/handoffs/HO-0028.md': makeReviewHO('HO-0028', 'Code review: Implement regressed thing', 'dispatch/HO-0027', 'WK-0207'),
        'wiki/handoffs/HO-0028.response.md': makeReviewResponse('no_findings', 'HO-0027', false),
        'wiki/handoffs/HO-0029.md': makeReviewHO('HO-0029', 'Code review: Implement regressed thing (re-review)', 'dispatch/HO-0027', 'WK-0207'),
        'wiki/handoffs/HO-0029.response.md': makeReviewResponse('changes_requested', 'HO-0027', true),
      },
      'add implement HO + older passing review + newer re-review with a finding',
    );
    await createDeliveryBranch(repoDir, 'HO-0027');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0027') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('HO-0029/F1');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0027')}`)).toBe(true);
  });

  // A review that was derived and never finished does not govern: the newest finished review does.
  it.each([
    ['has no response doc', undefined],
    ['has an empty report', makeEmptyReviewResponse('HO-0030')],
  ])('merges on the older finished review when a newer review %s', async (_name, newerResponse) => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0030.md': makeImplementHO('HO-0030', 'Implement unfinished-review thing', 'WK-0207'),
        'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: Implement unfinished-review thing', 'dispatch/HO-0030', 'WK-0207'),
        'wiki/handoffs/HO-0031.response.md': makeReviewResponse('no_findings', 'HO-0030', false),
        'wiki/handoffs/HO-0032.md': makeReviewHO('HO-0032', 'Code review: Implement unfinished-review thing (re-review)', 'dispatch/HO-0030', 'WK-0207'),
        ...(newerResponse !== undefined ? { 'wiki/handoffs/HO-0032.response.md': newerResponse } : {}),
      },
      'add implement HO + older finished review + newer unfinished review',
    );
    await createDeliveryBranch(repoDir, 'HO-0030');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0030') });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.reviewId).toBe('HO-0031');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0030')}`)).toBe(false);
  });

  it('refuses, naming each unfinished review with its state and the next step, when no review is finished', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0030.md': makeImplementHO('HO-0030', 'Implement unfinished-review thing', 'WK-0207'),
        'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: first', 'dispatch/HO-0030', 'WK-0207'),
        'wiki/handoffs/HO-0032.md': makeReviewHO('HO-0032', 'Code review: second', 'dispatch/HO-0030', 'WK-0207'),
        'wiki/handoffs/HO-0032.response.md': makeEmptyReviewResponse('HO-0030'),
      },
      'add implement HO + two unfinished reviews',
    );
    await createDeliveryBranch(repoDir, 'HO-0030');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0030') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('HO-0031 (no response doc)');
    expect(result.message).toContain('HO-0032 (empty report)');
    expect(result.message).toContain('run dispatch with work_item and mode: code_review to derive a review');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0030')}`)).toBe(true);
  });

  // An unfinished newer review must not hide the findings of a finished one.
  it('still needs a judgment for every finding of a finished review when a newer review is unfinished', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0030.md': makeImplementHO('HO-0030', 'Implement unfinished-review thing', 'WK-0207'),
        'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: first', 'dispatch/HO-0030', 'WK-0207'),
        'wiki/handoffs/HO-0031.response.md': makeReviewResponse('changes_requested', 'HO-0030', true),
        'wiki/handoffs/HO-0032.md': makeReviewHO('HO-0032', 'Code review: second', 'dispatch/HO-0030', 'WK-0207'),
      },
      'add implement HO + finished review with a finding + unfinished review',
    );
    await createDeliveryBranch(repoDir, 'HO-0030');
    expect(await refusal(repoDir, 'HO-0030')).toContain('HO-0031/F1');
  });
});

describe('mergeDelivery: work_item input and the active-run gate', () => {
  it('refuses MISSING_FIELD for a work_item of the wrong shape', async () => {
    const result = await mergeDelivery({ dir: repoDir, work_item: 'not-a-work-item' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('MISSING_FIELD');
    expect(result.message).toContain('not-a-work-item');
  });

  it('refuses ACTIVE_RUN_EXISTS naming the run and its handoff, before anything is committed', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');

    const activeRunId = 'RUN-00000000-0000-4000-8000-000000000099';
    const runDir = join(repoDir, '.agent-runs', 'runs', 'HO-0001', activeRunId);
    await mkdir(runDir, { recursive: true });
    // WK-0461 s3: findActiveWorkItemRun reads work_item/mode from the run's own state.json.
    await writeFile(
      join(runDir, 'state.json'),
      JSON.stringify({ status: 'running', pid: process.pid, work_item: 'WK-0001', mode: 'implement' }),
    );

    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: 'WK-0001' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-0001');
    expect(result.message).toContain(activeRunId);
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });
});

describe('mergeDelivery host validation gate (WK-0294, DEC-0047 A1.2 / A2 R6 R8 / A4.1 A4.5)', () => {
  async function setupReviewedDelivery(): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
  }

  // T6: a regression guard for the ordinary gated-evidence path — passes before and after this change.
  it('gates a passing merge on evidence and merges the evidence sha', async () => {
    await setupReviewedDelivery();
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ gate: 'evidence', mergedSha: branchSha, validationSteps: 1 });
    expect(result.data.overrideRecord).toBeUndefined();
  });

  // Why: the head's evidence is produced on demand; a head with no evidence on disk is validated, not refused.
  it.skipIf(!BWRAP_FUNCTIONAL)('produces host validation evidence for the head when none is on disk', async () => {
    await setupReviewedDelivery();
    await rm(evidencePath(repoDir, 'HO-0001'));
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ gate: 'evidence', mergedSha: branchSha });
    const written = JSON.parse(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8'));
    expect(written).toMatchObject({ delivery_sha: branchSha, outcome: 'pass' });
  });

  // Why: a damaged evidence file is stale, not fatal; the host produces it again and the merge goes on.
  it.skipIf(!BWRAP_FUNCTIONAL)('validates the head again over a malformed evidence file, rewrites it, and merges', async () => {
    await setupReviewedDelivery();
    await writeFile(evidencePath(repoDir, 'HO-0001'), '{ not valid json');
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ gate: 'evidence', mergedSha: branchSha });
    expect(JSON.parse(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8'))).toMatchObject({ delivery_sha: branchSha, outcome: 'pass' });
  });

  // T1: an absent registry refuses NO_VALIDATION_REGISTRY, names the file, how to
  // register a command, and the override; nothing is touched.
  it('refuses NO_VALIDATION_REGISTRY with no registry, naming the file, registration and the override', async () => {
    await setupReviewedDelivery();
    await removeValidationRegistry(repoDir);
    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('NO_VALIDATION_REGISTRY');
    expect(result.message).toContain('wiki/.dispatch/validation.json');
    expect(result.message).toContain('register a command');
    expect(result.message).toContain('override_reason');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
    await expect(
      execFile('git', ['cat-file', '-e', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir }),
    ).rejects.toBeTruthy();
  });

  // T2: a registry with a setup step but an empty commands list is the same empty
  // registry; no step runs, so the stored evidence file is byte-for-byte unchanged.
  it('refuses NO_VALIDATION_REGISTRY when the registry has a setup step but no commands, running nothing', async () => {
    await setupReviewedDelivery();
    const before = await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8');
    await mkdir(join(repoDir, 'wiki', '.dispatch'), { recursive: true });
    await writeAndCommit(
      repoDir,
      {
        'wiki/.dispatch/validation.json': JSON.stringify({
          schema_version: 1,
          setup: { argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 },
          commands: [],
        }),
      },
      'register a setup-only registry with no commands',
    );
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('NO_VALIDATION_REGISTRY');
    expect(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8')).toBe(before);
  });

  // T3: an override over an empty registry merges, records the empty-registry problem
  // and null evidence, and reports zero validation steps.
  it('merges under an override over an empty registry, recording the problem and null evidence', async () => {
    await setupReviewedDelivery();
    await removeValidationRegistry(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'no tests yet', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.gate).toBe('override');
    expect(result.data.validationSteps).toBe(0);
    expect(result.data.overrideRecord).toBe('wiki/handoffs/HO-0001.merge-override.json');
    const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
    expect(record.problems).toContain('no validation command is registered in wiki/.dispatch/validation.json');
    expect(record.evidence).toBeNull();
    expect(record.reason).toBe('no tests yet');
    expect(record.actor).toBe('operator');
  });

  // An override reason can quote a host path; the committed override record must not
  // carry it raw.
  it('redacts a home-folder path from an override reason in the committed override record', async () => {
    await setupReviewedDelivery();
    await removeValidationRegistry(repoDir);
    const notesPath = `${homedir()}/notes`;
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: `see ${notesPath} for context`, actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    const raw = (await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout;
    expect(() => JSON.parse(raw)).not.toThrow();
    expect(raw).toContain('~/notes');
    expect(raw).not.toContain(homedir());
  });

  // T4: a blank override reason over an empty registry still refuses BAD_RECORD.
  it('refuses BAD_RECORD for a blank override reason over an empty registry', async () => {
    await setupReviewedDelivery();
    await removeValidationRegistry(repoDir);
    const before = await headSha(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: '  ', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.error).toBe('BAD_RECORD');
    expect(await headSha(repoDir)).toBe(before);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('reports how many validation steps the evidence holds', async () => {
    await setupReviewedDelivery();
    await mkdir(join(repoDir, 'wiki', '.dispatch'), { recursive: true });
    await writeAndCommit(
      repoDir,
      {
        'wiki/.dispatch/validation.json': JSON.stringify({
          schema_version: 1,
          commands: [
            { name: 'one', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30_000 },
            { name: 'two', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30_000 },
          ],
        }),
      },
      'register two passing commands',
    );
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.validationSteps).toBe(2);
  });

  it('refuses a review with no reviewed_run stamp', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001', null),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('no reviewed_run stamp');
  });

  it('refuses evidence that belongs to a different run than the review reviewed', async () => {
    await setupReviewedDelivery();
    await writeEvidence(repoDir, 'HO-0001', { run_id: 'RUN-other' });
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('RUN-other');
    expect(result.message).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('refuses a failing command without an override, naming it and carrying the jail hermeticity teaching sentence', async () => {
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('host validation failed (test)');
    // WK-0306 Resolution 1: a registered command failed, so the refusal
    // teaches the loop — fix the host dependency or add a capability probe.
    expect(result.message).toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // The branch-head refusal for a result whose failed steps all timed out
  // names the timeout, the limit, the host's load and CPU count, says a timeout is not a test
  // failure, and names the gate call again — never "introduced the failure" or a fix-up.
  it.skipIf(!BWRAP_FUNCTIONAL)('refuses a timed-out command without an override, naming the timeout and calling merge-delivery again — never a fix-up', async () => {
    await setupReviewedDelivery();
    await registerTimingOutCommand(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('host validation timed out (test)');
    expect(result.message).toContain('test timed out at its 1 s limit');
    expect(result.message).toContain('A timeout is not a test failure.');
    expect(result.message).toContain('Next step: call merge-delivery again; it runs the validation again.');
    expect(result.message).toContain('raise timeout_ms in wiki/.dispatch/validation.json');
    expect(result.message).not.toContain('introduced the failure');
    expect(result.message).not.toContain('fix-up');
    expect(result.message).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
    expect(result.message.endsWith('An override needs an explicit operator instruction.')).toBe(true);
  }, 30_000);

  it.skipIf(!BWRAP_FUNCTIONAL)('a red result that passes on the base commit refuses with the fix-up next step and without the jail-only sentence', async () => {
    await setupReviewedDelivery();
    // Fails only where the delivery's file exists: the delivery introduced the failure.
    await mkdir(join(repoDir, 'wiki', '.dispatch'), { recursive: true });
    await writeAndCommit(
      repoDir,
      { 'wiki/.dispatch/validation.json': JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'test ! -f delivered-file.ts'], timeout_ms: 30_000 }] }) },
      'register a command the delivery breaks',
    );
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('this delivery introduced the failure');
    expect(result.message).toContain('dispatch with work_item, slice and fixup_context, then call merge-delivery with work_item');
    expect(result.message).toContain('An override needs an explicit operator instruction.');
    expect(result.message).not.toContain(JAIL_HERMETICITY_TEACHING_SENTENCE);
  });

  // Why: A4.1 — the reviewer can edit only its jail copy; the gate reads the host original.
  it.skipIf(!BWRAP_FUNCTIONAL)('ignores a tampered review-run copy of the evidence', async () => {
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const copy = join(repoDir, '.agent-runs', 'runs', 'HO-0002', 'RUN-review', 'validation-evidence.json');
    await mkdir(join(copy, '..'), { recursive: true });
    await writeFile(copy, JSON.stringify({ outcome: 'pass' }));
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('refuses an override without a reason', async () => {
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: '  ', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });

  // Why: A2 R8 — an override merge must leave committed provenance that a gated merge never has.
  it.skipIf(!BWRAP_FUNCTIONAL)('merges a failing delivery under an override and commits a provenance record first', async () => {
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'flaky upstream test, tracked in WK-9999', actor: 'operator', surface: 'mcp' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.gate).toBe('override');
    expect(result.data.overrideRecord).toBe('wiki/handoffs/HO-0001.merge-override.json');
    const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
    expect(record).toMatchObject({
      handoff_id: 'HO-0001',
      run_id: REVIEWED_RUN,
      reason: 'flaky upstream test, tracked in WK-9999',
      actor: 'operator',
      actor_authenticated: false,
      surface: 'mcp',
      evidence: { outcome: 'fail', results: [{ name: 'test', result: 'fail', exit_code: 1, timed_out: false }] },
    });
    const log = (await execFile('git', ['log', '--format=%an %s'], { cwd: repoDir })).stdout;
    expect(log).toContain('kb-dispatch chore: merge-delivery override for HO-0001');
    expect((await execFile('git', ['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
  });

  // Why: fail-closed — no committed provenance, no merge.
  it.skipIf(!BWRAP_FUNCTIONAL)('refuses the override merge when the provenance record cannot be committed', async () => {
    await writeFile(join(repoDir, '.gitignore'), '.agent-runs/\n*.merge-override.json\n');
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const before = await headSha(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'try anyway', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('fail-closed');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });

  // Why: A2 R6 — the reviewed commit must be what merges; a moved branch is never mergeable, even with an override.
  // findWorkItemChainHead reads the tip handoff id from the tip commit's own subject (there is no
  // handoff_id input to trust any more), so a hand-authored commit with a non-dispatch subject is
  // now caught there, as a corrupt chain, before merge-delivery's own commits-after-review check
  // ever runs — a different, earlier refusal than the old per-handoff model gave, but still a
  // refusal, still with no override.
  it('refuses a branch that moved after the review was derived, even with an override', async () => {
    await setupReviewedDelivery();
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'late.ts': 'export const late = 1;\n' }, 'unreviewed commit');
    await execFile('git', ['checkout', base], { cwd: repoDir });
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'please', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('the chain is corrupt');
  });

  // Why: review F1 — re-validating the same run for a new head overwrites its evidence; the review must stay bound to the head it saw.
  // As in the test above, findWorkItemChainHead now reads the tip handoff id from the tip commit's
  // own subject, so this hand-authored, non-dispatch commit on the branch is caught there as a
  // corrupt chain, before merge-delivery's own evidence-binding check (the one this test used to
  // reach) ever runs; the re-validated-evidence confusion it guarded is now unreachable through a
  // valid chain, since every chain member's evidence is read from that member's own, separate
  // `.agent-runs/runs/<its handoff id>/` directory, never the head's.
  it('refuses when the branch tip is a hand-authored commit, even with an override', async () => {
    await setupReviewedDelivery();
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'late.ts': 'export const late = 1;\n' }, 'unreviewed commit B');
    await execFile('git', ['checkout', base], { cwd: repoDir });
    const before = await headSha(repoDir);
    for (const override of [undefined, { reason: 'please', actor: 'operator', surface: 'api' as const }]) {
      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001'), ...(override ? { override } : {}) });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('the chain is corrupt');
    }
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });

  // Why: stored evidence for another sha proves nothing about the head; the head is validated again.
  it.skipIf(!BWRAP_FUNCTIONAL)('revalidates the head when the stored evidence is for another sha', async () => {
    await setupReviewedDelivery();
    await writeEvidence(repoDir, 'HO-0001', { delivery_sha: 'f'.repeat(40) });
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ gate: 'evidence', mergedSha: branchSha });
    expect(JSON.parse(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8')).delivery_sha).toBe(branchSha);
  });

  it('refuses a review with no reviewed_sha stamp', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001', REVIEWED_RUN, null),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    // A review with no reviewed_sha counts for no chain: the refusal is "no governing
    // review found" rather than a later stamp-specific message.
    expect(result.message).toContain(`No code_review HO found whose reviewed_sha is a commit of HEAD..dispatch/${await workItemOf(repoDir, 'HO-0001')}`);
  });

  // Why: HO-0220 F1 — a forged reviewed_run must never point the gate at another run's worker-writable dir.
  it.skipIf(!BWRAP_FUNCTIONAL)('refuses a traversal reviewed_run aimed at planted passing evidence, with no override record', async () => {
    const planted = '../HO-0003/RUN-00000000-0000-4000-8000-000000000002';
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001', planted),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    await registerFailingCommand(repoDir);
    // Lands in .agent-runs/runs/HO-0003/<run>/ — a run dir another HO's worker can write.
    await writeEvidence(repoDir, 'HO-0001', { run_id: planted }, planted);
    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });

  // Why: review F3 — the override record must name the head run even when its evidence is unusable.
  it('records the head run in an override over evidence that cannot be produced', async () => {
    await setupReviewedDelivery();
    await mkdir(join(repoDir, 'wiki', '.dispatch'), { recursive: true });
    await writeAndCommit(
      repoDir,
      {
        'wiki/.dispatch/validation.json': JSON.stringify({
          schema_version: 1,
          commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30_000 }],
          runtime_paths: ['/nonexistent-runtime-root'],
        }),
      },
      'register a command with a runtime path that does not exist',
    );
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'the registered runtime root is gone', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.gate).toBe('override');
    const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
    expect(record).toMatchObject({ run_id: REVIEWED_RUN, evidence: null });
  });

  // Why: A4.5 — evidence from a different registry is stale; the head is validated again under the current one.
  it.skipIf(!BWRAP_FUNCTIONAL)('revalidates under the current registry when the stored evidence is from another one, and merges a red head under an override', async () => {
    await setupReviewedDelivery();
    await registerFailingCommand(repoDir);
    const refused = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.message).toContain('host validation failed (test)');
    expect(JSON.parse(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8')).registry_fingerprint).not.toBe(validationRegistryFingerprint(null));

    const overridden = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'registry change is unrelated to this delivery', actor: 'operator', surface: 'cli' },
    });
    expect(overridden.ok).toBe(true);
    if (!overridden.ok) return;
    expect(overridden.data.gate).toBe('override');
  });
});

describe('mergeDelivery over a fix-up chain', () => {
  

  /**
   * HO-0001 delivered and reviewed (HO-0003); HO-0002 is a fix-up delivered on
   * top of dispatch/HO-0001. `betweenCommit` lands a commit on the first branch
   * after its review was derived and before the fix-up is delivered.
   */
  async function setupFixupChain(
    opts: { betweenCommit?: boolean; betweenCommitMessage?: string; headReview?: boolean } = {},
  ): Promise<{ shaA: string; shaF: string }> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Fix thing', 'WK-0001', 'fix the review finding'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: the first delivery', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
        ...(opts.headReview === true
          ? {
              'wiki/handoffs/HO-0004.md': makeReviewHO('HO-0004', 'Code review: the fix-up', 'dispatch/HO-0002', 'WK-0001'),
              'wiki/handoffs/HO-0004.response.md': makeReviewResponse('no_findings', 'HO-0002', false),
            }
          : {}),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const shaA = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    if (opts.betweenCommit === true) {
      const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
      await execFile('git', ['checkout', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir });
      await writeAndCommit(
        repoDir,
        { 'hand-edit.ts': 'export const hand = 1;\n' },
        opts.betweenCommitMessage ?? 'hand edit outside dispatch',
      );
      await execFile('git', ['checkout', base], { cwd: repoDir });
    }
    await createDeliveryBranch(repoDir, 'HO-0002', { 'fix.ts': 'export const fix = 1;\n' }, 'dispatch/HO-0001');
    const shaF = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0002')}`], { cwd: repoDir })).stdout.trim();
    return { shaA, shaF };
  }

  it('merges a fix-up chain head using the review of an earlier chain member, with evidence for the head sha', async () => {
    const { shaF } = await setupFixupChain();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ mergedBranch: `dispatch/${await workItemOf(repoDir, 'HO-0002')}`, reviewId: 'HO-0003', gate: 'evidence', mergedSha: shaF });
    await execFile('git', ['cat-file', '-e', 'HEAD:fix.ts'], { cwd: repoDir });
    await execFile('git', ['cat-file', '-e', 'HEAD:delivered-file.ts'], { cwd: repoDir });
  });

  it('refuses when a non-dispatch commit sits between reviewed_sha and the head (names the commit)', async () => {
    const { shaA } = await setupFixupChain({ betweenCommit: true });
    const handSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const before = await headSha(repoDir);
    for (const override of [undefined, { reason: 'please', actor: 'operator', surface: 'api' as const }]) {
      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002'), ...(override ? { override } : {}) });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ADMISSION_FAILED');
      expect(result.message).toContain(handSha);
      expect(result.message).toContain('hand edit outside dispatch');
      expect(result.message).toContain(shaA);
      expect(result.message).toContain('dispatch with work_item and mode: code_review');
    }
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  // Regression: a salvage commit's subject does not match
  // DISPATCH_COMMIT_SUBJECT either, so checkCommitsAfterReview refuses it the
  // same way it refuses any other hand-authored commit — no production
  // change needed for this to hold, this just pins the gate against the new
  // subject shape.
  it('refuses when a salvage commit sits between reviewed_sha and the head (names the commit)', async () => {
    const { shaA } = await setupFixupChain({ betweenCommit: true, betweenCommitMessage: 'salvage: HO-0001 RUN-abc' });
    const handSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain(handSha);
    expect(result.message).toContain('salvage: HO-0001 RUN-abc');
    expect(result.message).toContain(shaA);
    expect(result.message).toContain('dispatch with work_item and mode: code_review');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  // Why: the earlier green evidence says nothing about the fix-up head; the head's own evidence decides.
  it.skipIf(!BWRAP_FUNCTIONAL)("refuses when the head's evidence is red even though the reviewed sha's evidence was green", async () => {
    await setupFixupChain();
    await registerFailingCommand(repoDir);
    const evidenceA = JSON.parse(await readFile(evidencePath(repoDir, 'HO-0001'), 'utf8'));
    expect(evidenceA.outcome).toBe('pass');
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADMISSION_FAILED');
    expect(result.message).toContain('host validation failed (test)');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  it('reports review and delivery counts', async () => {
    await setupFixupChain({ headReview: true });
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ reviewId: 'HO-0004', reviewCount: 2, implementDeliveries: 2 });
  });

  it('deletes the work item\'s one branch, now carrying both the slice and the fix-up', async () => {
    await setupFixupChain();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.deletedBranches).toEqual([`dispatch/${await workItemOf(repoDir, 'HO-0002')}`]);
    expect(result.data.keptBranches).toEqual([]);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(false);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(false);
  });

  it('refuses a slice delivered after the governing review (no fixup_context), with or without an override', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Another slice', 'WK-0001'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: the first delivery', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    await createDeliveryBranch(repoDir, 'HO-0002', { 'slice.ts': 'export const slice = 1;\n' }, 'dispatch/HO-0001');
    const sliceSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0002')}`], { cwd: repoDir })).stdout.trim();
    const before = await headSha(repoDir);
    for (const override of [undefined, { reason: 'please', actor: 'operator', surface: 'api' as const }]) {
      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002'), ...(override ? { override } : {}) });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ADMISSION_FAILED');
      expect(result.message).toContain(sliceSha);
      expect(result.message).toContain('HO-0002');
      expect(result.message).toContain('HO-0003');
      expect(result.message).toContain('dispatch with work_item and mode: code_review');
    }
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  it('merges a slice delivered after the governing review once a review derived for the head covers it', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Another slice', 'WK-0001'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: the first delivery', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
        'wiki/handoffs/HO-0004.md': makeReviewHO('HO-0004', 'Code review: the second slice', 'dispatch/HO-0002', 'WK-0001'),
        'wiki/handoffs/HO-0004.response.md': makeReviewResponse('no_findings', 'HO-0002', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    await createDeliveryBranch(repoDir, 'HO-0002', { 'slice.ts': 'export const slice = 1;\n' }, 'dispatch/HO-0001');
    const sliceSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0002')}`], { cwd: repoDir })).stdout.trim();
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ mergedBranch: `dispatch/${await workItemOf(repoDir, 'HO-0002')}`, reviewId: 'HO-0004', mergedSha: sliceSha });
    await execFile('git', ['cat-file', '-e', 'HEAD:slice.ts'], { cwd: repoDir });
  });
});

// ---------------------------------------------------------------------------
// Judgments: a review advises; every finding needs one judgment before the merge.
// ---------------------------------------------------------------------------

/** A judgments record as the merge writes it. */
interface JudgmentsRecord {
  schema: string;
  handoff_id: string;
  head_sha: string;
  recorded_at: string;
  reviews: {
    review_id: string;
    reviewed_sha: string;
    outcome: string;
    findings: { id: string; title: string; severity: string; blocking: boolean; judgment: string; reason: string | null }[];
  }[];
}

async function refusal(dir: string, handoffId: string, judgments?: Parameters<typeof mergeDelivery>[0]['judgments']): Promise<string> {
  const before = await headSha(dir);
  const workItem = await workItemOf(dir, handoffId);
  const result = await mergeDelivery({ dir, work_item: workItem, ...(judgments !== undefined ? { judgments } : {}) });
  if (result.ok) throw new Error('expected refusal, got ok');
  expect(result.error).toBe('ADMISSION_FAILED');
  // Nothing was committed, merged or deleted.
  expect(await headSha(dir)).toBe(before);
  expect(await branchExists(dir, `dispatch/${workItem}`)).toBe(true);
  return result.message;
}

/** Write `wiki/issues/<wk>.md` with a `## Slices` table of the given rows (default status todo); omit `rows` for no Slices table at all. */
async function writeSlicesWorkItem(dir: string, wk: string, rows?: { id: string; status?: string }[]): Promise<void> {
  const path = join(dir, 'wiki', 'issues', `${wk}.md`);
  await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: "${wk}"`,
      'title: "Fixture work item"',
      'type: feature',
      'status: todo',
      '---',
      '',
      `# ${wk}: Fixture work item`,
      '',
      ...(rows === undefined
        ? []
        : [
            '## Slices',
            '',
            '| id | title | write_scope | depends_on | validation | status |',
            '|----|-------|-------------|------------|------------|--------|',
            ...rows.map((r) => `| ${r.id} | Fixture row | | | npm test | ${r.status ?? 'todo'} |`),
            '',
          ]),
    ].join('\n'),
    'utf-8',
  );
}

describe('mergeDelivery: every slice row of the work item must be in the chain', () => {
  /** HO-0001 (s1) delivered, HO-0002 (s2) delivered on top, HO-0003 reviews the whole chain. */
  async function setupTwoRowChain(): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement s1', 'WK-0001', undefined, 's1'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Implement s2', 'WK-0001', undefined, 's2'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: the chain', 'dispatch/HO-0002', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0002', false),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    await createDeliveryBranch(repoDir, 'HO-0002', { 'slice2.ts': 'export const slice2 = 1;\n' }, 'dispatch/HO-0001');
  }

  it('a reviewed two-row chain merges and slicesNotRequired is empty', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.slicesNotRequired).toEqual([]);
  });

  it('a third row added to the record after the review refuses SLICES_UNDELIVERED, names the row, and the branch is not merged', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }, { id: 's3' }]);

    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICES_UNDELIVERED');
    expect(result.message).toContain('WK-0001');
    expect(result.message).toContain('s3');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  it('an override does not clear the SLICES_UNDELIVERED refusal', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }, { id: 's3' }]);

    const before = await headSha(repoDir);
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0002'),
      override: { reason: 'please', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICES_UNDELIVERED');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  it('setting the third row to cancelled lets the merge pass, and slicesNotRequired holds that row with its status', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }, { id: 's3', status: 'cancelled' }]);
    // The merge now writes the delivered rows' status into this record after it merges, and refuses
    // DIRTY_REPO while it has uncommitted edits — commit the row-3 edit so the merge can proceed.
    await writeAndCommit(repoDir, {}, 'add row s3');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.slicesNotRequired).toEqual([{ work_item: 'WK-0001', slice: 's3', status: 'cancelled' }]);
  });

  it('a chain whose handoffs name a work item with no Slices table merges as before', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001');
    await setupTwoRowChain();

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.slicesNotRequired).toEqual([]);
  });

  it("a third row's cell done with no delivery refuses SLICES_UNDELIVERED and nothing is merged", async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }, { id: 's3', status: 'done' }]);
    await writeAndCommit(repoDir, {}, 'add row s3 as done');

    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICES_UNDELIVERED');
    expect(result.message).toContain('s3');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
  });

  it('a third row with a closed status and a review with no findings merges, and the committed judgments record holds slices_not_required with that row and its status', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }, { id: 's3', status: 'cancelled' }]);
    await writeAndCommit(repoDir, {}, 'add row s3');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.judgmentsRecord).toBe('wiki/handoffs/HO-0002.judgments.json');
    const judgmentsText = await readFile(join(repoDir, result.data.judgmentsRecord!), 'utf-8');
    const judgments = JSON.parse(judgmentsText);
    expect(judgments.slices_not_required).toEqual([{ work_item: 'WK-0001', slice: 's3', status: 'cancelled' }]);
    expect(judgments.reviews).toEqual([]);
  });

  it('after a two-row chain merges, both cells read done, one new commit with the message of point 5 changes only the record, and sliceStatus.written lists both rows', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.sliceStatus.written).toEqual([
      { work_item: 'WK-0001', slice: 's1', status: 'done' },
      { work_item: 'WK-0001', slice: 's2', status: 'done' },
    ]);
    expect(result.data.sliceStatus.error).toBeUndefined();
    expect(result.data.sliceStatus.commit).not.toBeNull();
    expect(result.data.sliceStatus.commit).not.toBe(result.data.mergeSha);

    const recordText = await readFile(join(repoDir, 'wiki', 'issues', 'WK-0001.md'), 'utf-8');
    expect(recordText).toContain('| s1 | Fixture row | | | npm test | done |');
    expect(recordText).toContain('| s2 | Fixture row | | | npm test | done |');

    const commitSha = result.data.sliceStatus.commit!;
    const { stdout: subject } = await execFile('git', ['log', '-1', '--format=%s', commitSha], { cwd: repoDir });
    expect(subject.trim()).toBe('chore: merge-delivery slice status for HO-0002');
    const { stdout: changed } = await execFile('git', ['diff', '--name-only', `${commitSha}^`, commitSha], { cwd: repoDir });
    expect(changed.trim().split('\n')).toEqual(['wiki/issues/WK-0001.md']);
    expect(await headSha(repoDir)).toBe(commitSha);
  });

  it('a record with uncommitted edits and a cell to write refuses DIRTY_REPO, HEAD does not move, and no judgments or override record is committed', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await setupTwoRowChain();
    const recordPath = join(repoDir, 'wiki', 'issues', 'WK-0001.md');
    await writeFile(recordPath, `${await readFile(recordPath, 'utf-8')}\nUncommitted edit.\n`);

    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DIRTY_REPO');
    expect(result.message).toContain('wiki/issues/WK-0001.md');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0002')}`)).toBe(true);
    await expect(readFile(join(repoDir, 'wiki', 'handoffs', 'HO-0002.judgments.json'), 'utf-8')).rejects.toThrow();
    await expect(readFile(join(repoDir, 'wiki', 'handoffs', 'HO-0002.merge-override.json'), 'utf-8')).rejects.toThrow();
  });

  it('a record with uncommitted edits whose cells are already done merges and writes nothing', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1', status: 'done' }, { id: 's2', status: 'done' }]);
    await setupTwoRowChain();
    const recordPath = join(repoDir, 'wiki', 'issues', 'WK-0001.md');
    await writeFile(recordPath, `${await readFile(recordPath, 'utf-8')}\nUncommitted edit.\n`);

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0002') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.sliceStatus.written).toEqual([]);
    expect(result.data.sliceStatus.commit).toBeNull();
  });

  it('with wiki/ as its own git repository ignored by the main one, the status commit lands in the wiki repository', async () => {
    await writeFile(join(repoDir, '.gitignore'), '.agent-runs/\nwiki/\n');
    await execFile('git', ['rm', '--cached', '-q', 'wiki/.dispatch/validation.json'], { cwd: repoDir });
    await execFile('git', ['commit', '-q', '-a', '-m', 'ignore nested wiki'], { cwd: repoDir });
    const wikiDir = join(repoDir, 'wiki');
    await execFile('git', ['init', '-q', wikiDir]);
    await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: wikiDir });
    await execFile('git', ['config', 'user.name', 'Test'], { cwd: wikiDir });
    await mkdir(join(wikiDir, 'issues'), { recursive: true });
    await writeAndCommit(
      wikiDir,
      {
        'issues/WK-0001.md': [
          '---',
          'id: "WK-0001"',
          'title: "Fixture work item"',
          'type: feature',
          'status: todo',
          '---',
          '',
          '# WK-0001: Fixture work item',
          '',
          '## Slices',
          '',
          '| id | title | write_scope | depends_on | validation | status |',
          '|----|-------|-------------|------------|------------|--------|',
          '| s1 | Fixture row | | | npm test | todo |',
          '',
        ].join('\n'),
        'handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001', undefined, 's1'),
        'handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs + work item',
    );
    const branchName = `dispatch/${await workItemOf(repoDir, 'HO-0001')}`;
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-q', '-b', branchName], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'delivered-file.ts': 'export const x = 1;\n' }, 'dispatch: HO-0001');
    const deliverySha = await headSha(repoDir);
    await execFile('git', ['checkout', '-q', base], { cwd: repoDir });
    const reviewPath = join(wikiDir, 'handoffs', 'HO-0002.md');
    await writeFile(reviewPath, (await readFile(reviewPath, 'utf8')).replace(REVIEWED_SHA_STAMP, deliverySha));
    await execFile('git', ['commit', '-q', '-a', '-m', 'stamp'], { cwd: wikiDir });
    await writeDeliveredRun(repoDir, 'HO-0001');
    await writeEvidence(repoDir, 'HO-0001', {});

    const wikiHeadBefore = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: wikiDir })).stdout.trim();

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.sliceStatus.written).toEqual([{ work_item: 'WK-0001', slice: 's1', status: 'done' }]);
    expect(result.data.sliceStatus.commit).not.toBeNull();

    const wikiHeadAfter = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: wikiDir })).stdout.trim();
    expect(wikiHeadAfter).toBe(result.data.sliceStatus.commit);
    expect(wikiHeadAfter).not.toBe(wikiHeadBefore);
  });

  it('a work item whose first row was merged in an earlier chain and whose second row is this chain merges', async () => {
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }]);
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement s1', 'WK-0001', undefined, 's1'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: s1', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add first chain HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const first = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(`expected ok, got: ${first.error}: ${first.message}`);

    // A later chain adds row s2; s1's cell is left stale (todo) to prove delivered-ness is read from
    // git, not the cell — s1 is already merged into HEAD, so only s2 needs its own delivery.
    await writeSlicesWorkItem(repoDir, 'WK-0001', [{ id: 's1' }, { id: 's2' }]);
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0003.md': makeImplementHO('HO-0003', 'Implement s2', 'WK-0001', undefined, 's2'),
        'wiki/handoffs/HO-0004.md': makeReviewHO('HO-0004', 'Code review: s2', 'dispatch/HO-0003', 'WK-0001'),
        'wiki/handoffs/HO-0004.response.md': makeReviewResponse('no_findings', 'HO-0003', false),
      },
      'add second chain HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0003', { 'delivered-file-2.ts': 'export const y = 2;\n' });

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0003') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.slicesNotRequired).toEqual([]);
    expect(result.data.sliceStatus.written).toEqual([{ work_item: 'WK-0001', slice: 's2', status: 'done' }]);
  });
});

describe('mergeDelivery judgments', () => {
  /** HO-0001 delivered; review HO-0002 of it reports `doc`. */
  async function setupReviewed(doc: string): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': doc,
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
  }

  const twoFindings = (): string => makeReviewResponse('changes_requested', 'HO-0001', true, ['F1', 'F2']);

  it('merges a changes_requested review once every finding is dismissed or deferred, and records them before the merge', async () => {
    await setupReviewed(twoFindings());
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      judgments: [
        { finding: 'F1', judgment: 'dismiss', reason: 'not a defect' },
        { finding: 'F2', judgment: 'defer', reason: 'tracked for a later slice' },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.reviewOutcome).toBe('changes_requested');
    expect(result.data.judgments).toEqual({ total: 2, fix: 0, dismiss: 1, defer: 1 });
    expect(result.data.judgmentsRecord).toBe('wiki/handoffs/HO-0001.judgments.json');

    // The record is in the first parent of the merge: committed before it, not by it.
    const { stdout: subjects } = await execFile('git', ['log', '--first-parent', '--format=%s', '-2'], { cwd: repoDir });
    expect(subjects.trim().split('\n')[1]).toBe('chore: merge-delivery judgments for HO-0001');
    const { stdout } = await execFile('git', ['show', 'HEAD^1:wiki/handoffs/HO-0001.judgments.json'], { cwd: repoDir });
    const record = JSON.parse(stdout) as JudgmentsRecord;
    expect(record).toMatchObject({ schema: 'kb-dispatch-merge-judgments.v1', handoff_id: 'HO-0001', head_sha: result.data.mergedSha });
    expect(Number.isNaN(Date.parse(record.recorded_at))).toBe(false);
    expect(record.reviews).toHaveLength(1);
    expect(record.reviews[0]).toMatchObject({ review_id: 'HO-0002', outcome: 'changes_requested' });
    expect(record.reviews[0]!.reviewed_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(record.reviews[0]!.findings).toEqual([
      { id: 'F1', title: 'Example finding F1', severity: 'high', blocking: true, judgment: 'dismiss', reason: 'not a defect' },
      { id: 'F2', title: 'Example finding F2', severity: 'high', blocking: true, judgment: 'defer', reason: 'tracked for a later slice' },
    ]);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(false);
  });

  // A judgment reason the operator writes can quote a host path (e.g. from a log);
  // the committed judgments record must not carry it raw.
  it('redacts a home-folder path from a judgment reason in the committed judgments record', async () => {
    await setupReviewed(twoFindings());
    const notesPath = `${homedir()}/notes`;
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      judgments: [
        { finding: 'F1', judgment: 'dismiss', reason: `see ${notesPath} for context` },
        { finding: 'F2', judgment: 'defer', reason: 'tracked for a later slice' },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    const { stdout } = await execFile('git', ['show', 'HEAD^1:wiki/handoffs/HO-0001.judgments.json'], { cwd: repoDir });
    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stdout).toContain('~/notes');
    expect(stdout).not.toContain(homedir());
  });

  it('merges a finding judged fix when a fix-up delivery follows the review', async () => {
    await setupReviewed(makeReviewResponse('changes_requested', 'HO-0001', true));
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0003.md': makeImplementHO('HO-0003', 'Fix thing', 'WK-0001', 'fix the review finding') }, 'add fix-up HO');
    await createDeliveryBranch(repoDir, 'HO-0003', { 'fix.ts': 'export const fix = 1;\n' }, 'dispatch/HO-0001');
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0003'), judgments: [{ finding: 'F1', judgment: 'fix' }] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ mergedBranch: `dispatch/${await workItemOf(repoDir, 'HO-0003')}`, judgments: { total: 1, fix: 1, dismiss: 0, defer: 0 } });
    await execFile('git', ['cat-file', '-e', 'HEAD:fix.ts'], { cwd: repoDir });
    const record = JSON.parse(await readFile(join(repoDir, 'wiki/handoffs/HO-0003.judgments.json'), 'utf8')) as JudgmentsRecord;
    expect(record.reviews[0]!.findings[0]).toMatchObject({ id: 'F1', judgment: 'fix', reason: null });
  });

  it('refuses a fix with no delivery after the review, and names the next step', async () => {
    await setupReviewed(makeReviewResponse('changes_requested', 'HO-0001', true));
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'fix' }]);
    expect(message).toContain('HO-0002/F1 judged fix, but no delivery follows review HO-0002');
    expect(message).toContain('dispatch with work_item, slice and fixup_context, then merge-delivery with work_item');
    expect(message).toContain('judge it dismiss only when a read of the code refutes it, with that read as the reason');
  });

  it('refuses a fix when the review carries no reviewed_sha stamp', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001', REVIEWED_RUN, null),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'fix' }]);
    // A review with no reviewed_sha counts for no chain: it never reaches "no findings to judge".
    expect(message).toContain(`No code_review HO found whose reviewed_sha is a commit of HEAD..dispatch/${await workItemOf(repoDir, 'HO-0001')}`);
  });

  // Why: a review whose reviewed_sha is not a commit of the chain counts for no chain:
  // it is filtered out before judgeFindings runs, so a judgment naming it is now an unknown review.
  it('refuses a fix judgment naming a review whose reviewed_sha is not a commit of the chain', async () => {
    const stray = (await execFile('git', ['commit-tree', 'HEAD^{tree}', '-m', 'a commit of another history'], { cwd: repoDir })).stdout.trim();
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: reset branch', 'dispatch/HO-0001', 'WK-0001', REVIEWED_RUN, stray),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: head', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ review: 'HO-0002', finding: 'F1', judgment: 'fix' }]);
    expect(message).toContain('judgment for HO-0002/F1 names an unknown review: no findings to judge in HO-0002');
  });

  it('refuses a missing judgment, listing the finding with severity and title, and commits nothing', async () => {
    await setupReviewed(twoFindings());
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'dismiss', reason: 'not a defect' }]);
    expect(message).toContain('no judgment for: HO-0002/F2 [high] Example finding F2');
    expect(message).not.toContain('HO-0002/F1 [high]');
    expect(message).toContain('"judgment": "fix" | "dismiss" | "defer"');
    expect((await readdir(join(repoDir, 'wiki', 'handoffs'))).filter((f) => f.endsWith('.judgments.json'))).toEqual([]);
  });

  it('refuses a review with findings when no judgments are passed at all', async () => {
    await setupReviewed(twoFindings());
    const message = await refusal(repoDir, 'HO-0001');
    expect(message).toContain('HO-0002/F1 [high] Example finding F1');
    expect(message).toContain('HO-0002/F2 [high] Example finding F2');
  });

  it.each([
    ['an unknown finding', [{ finding: 'F9', judgment: 'dismiss' as const, reason: 'x' }], 'unknown finding'],
    ['an unknown review', [{ review: 'HO-0099', finding: 'F1', judgment: 'dismiss' as const, reason: 'x' }], 'unknown review'],
    [
      'a duplicate judgment',
      [
        { finding: 'F1', judgment: 'dismiss' as const, reason: 'x' },
        { finding: 'F1', judgment: 'defer' as const, reason: 'y' },
      ],
      'HO-0002/F1 is judged twice',
    ],
    ['a bad judgment word', [{ finding: 'F1', judgment: 'ignore' as unknown as 'fix' }], '"ignore", not one of fix, dismiss, defer'],
    ['a blank reason for dismiss', [{ finding: 'F1', judgment: 'dismiss' as const, reason: '   ' }], 'dismiss for HO-0002/F1 needs a non-blank reason'],
    ['a missing reason for defer', [{ finding: 'F1', judgment: 'defer' as const }], 'defer for HO-0002/F1 needs a non-blank reason'],
  ])('refuses %s', async (_name, judgments, expected) => {
    await setupReviewed(makeReviewResponse('changes_requested', 'HO-0001', true));
    expect(await refusal(repoDir, 'HO-0001', judgments)).toContain(expected);
  });

  it('requires review when two reviews on the chain have findings, and records both', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeImplementHO('HO-0002', 'Fix thing', 'WK-0001', 'fix the review finding'),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: first', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
        'wiki/handoffs/HO-0004.md': makeReviewHO('HO-0004', 'Code review: fix-up', 'dispatch/HO-0002', 'WK-0001'),
        'wiki/handoffs/HO-0004.response.md': makeReviewResponse('changes_requested', 'HO-0002', true),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    await createDeliveryBranch(repoDir, 'HO-0002', { 'fix.ts': 'export const fix = 1;\n' }, 'dispatch/HO-0001');

    const message = await refusal(repoDir, 'HO-0002', [{ finding: 'F1', judgment: 'dismiss', reason: 'x' }]);
    expect(message).toContain('names no review; 2 reviews have findings (HO-0003, HO-0004)');

    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0002'),
      judgments: [
        { review: 'HO-0003', finding: 'F1', judgment: 'fix' },
        { review: 'HO-0004', finding: 'F1', judgment: 'defer', reason: 'later' },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.judgments).toEqual({ total: 2, fix: 1, dismiss: 0, defer: 1 });
    const record = JSON.parse(await readFile(join(repoDir, 'wiki/handoffs/HO-0002.judgments.json'), 'utf8')) as JudgmentsRecord;
    expect(record.reviews.map((r) => r.review_id).sort()).toEqual(['HO-0003', 'HO-0004']);
  });

  it('needs no judgments, writes no record, and refuses a stray judgment when no review has findings', async () => {
    await setupReviewed(makeReviewResponse('no_findings', 'HO-0001', false));
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'dismiss', reason: 'x' }]);
    expect(message).toContain('no review on the chain has findings');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.judgments).toEqual({ total: 0, fix: 0, dismiss: 0, defer: 0 });
    expect(result.data.judgmentsRecord).toBeUndefined();
    expect((await readdir(join(repoDir, 'wiki', 'handoffs'))).filter((f) => f.endsWith('.judgments.json'))).toEqual([]);
  });

  it('contributes no findings from a prose-only (advisory) review', async () => {
    await setupReviewed(makeProseOnlyReviewResponse('HO-0001'));
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('still refuses red tests with every finding judged, and an override does not stand in for a judgment', async () => {
    await setupReviewed(makeReviewResponse('changes_requested', 'HO-0001', true));
    await registerFailingCommand(repoDir);
    const judgments = [{ finding: 'F1', judgment: 'dismiss' as const, reason: 'not a defect' }];
    const red = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001'), judgments });
    expect(red.ok).toBe(false);
    if (red.ok) return;
    expect(red.message).toContain('host validation failed (test)');
    expect((await readdir(join(repoDir, 'wiki', 'handoffs'))).filter((f) => f.endsWith('.judgments.json'))).toEqual([]);

    const override = { reason: 'operator says so', actor: 'operator', surface: 'api' as const };
    const noJudgment = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001'), override });
    expect(noJudgment.ok).toBe(false);
    if (noJudgment.ok) return;
    expect(noJudgment.message).toContain('no judgment for: HO-0002/F1');

    const both = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001'), judgments, override });
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.data).toMatchObject({ gate: 'override', judgments: { total: 1, dismiss: 1 } });
  });
});

// ---------------------------------------------------------------------------
// The findings stamp: capture writes it, merge-delivery reads it.
// ---------------------------------------------------------------------------

describe('findings stamp in the response doc', () => {
  const baseOpts = {
    handoff: { id: 'HO-0002', title: 'Code review', mode: 'code_review' },
    delivery: { status: 'no_changes' } as unknown as DeliveryOutcome,
    lastAssistantText: 'A review report with real content.',
  };

  function evidenceFor(outcome: string, findingIds: string[]): RecoveryBlockEvidence {
    return validateRecoveryPayload({
      schema_version: 'kb-dispatch-recovery.v1',
      reported_role: 'reviewer',
      reported_subject: 'HO-0001',
      reported_outcome: outcome,
      summary: 'done',
      findings: findingIds.map((id) => ({ id, title: `Title ${id} | with a pipe`, severity: 'medium', blocking: false, affected_paths: [], control_id: null })),
      finding_counts: { total: findingIds.length, blocking: 0, critical: 0, high: 0, medium: findingIds.length, low: 0, info: 0 },
      reviewed_controls: [],
      kind: null,
    });
  }

  async function responseDoc(recoveryEvidence?: RecoveryBlockEvidence): Promise<string> {
    const runDir = await mkdtemp(join(tmpdir(), 'kb-stamp-'));
    try {
      const written = await writeResponseDoc({ ...baseOpts, runDir, ...(recoveryEvidence !== undefined ? { recoveryEvidence } : {}) });
      if (!written.ok) throw new Error(written.message);
      return written.data.responseContent;
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  }

  function frontmatterKeys(doc: string): string[] {
    return doc.split('\n---\n')[0]!.split('\n').slice(1).map((l) => l.split(':')[0]!).filter((k) => k !== 'delivery_method' && k !== 'reason'); // verdict-dependent, unrelated to the stamp
  }

  it('writes recovery_findings as one JSON line for a valid block with findings', async () => {
    const doc = await responseDoc(evidenceFor('changes_requested', ['F1', 'F2']));
    const line = doc.split('\n').find((l) => l.startsWith('recovery_findings: '));
    expect(line).toBe(
      'recovery_findings: [{"id":"F1","title":"Title F1 | with a pipe","severity":"medium","blocking":false},{"id":"F2","title":"Title F2 | with a pipe","severity":"medium","blocking":false}]',
    );
  });

  it('adds nothing but the stamp: a doc with no findings, an invalid block, or no block has the frontmatter it always had', async () => {
    const withFindings = await responseDoc(evidenceFor('changes_requested', ['F1']));
    const noFindings = await responseDoc(evidenceFor('no_findings', []));
    const invalid = await responseDoc(validateRecoveryPayload({ schema_version: 'nope' }));
    const absent = await responseDoc();
    // Removing the stamp line from a doc that has it leaves exactly the shape every other doc has.
    expect(frontmatterKeys(withFindings).filter((k) => k !== 'recovery_findings')).toEqual(frontmatterKeys(noFindings));
    expect(withFindings.split('\n').filter((l) => l.startsWith('recovery_findings:'))).toHaveLength(1);
    for (const doc of [noFindings, invalid, absent]) {
      expect(doc).not.toContain('recovery_findings');
      expect(frontmatterKeys(doc)).toEqual(frontmatterKeys(noFindings));
    }
    // The stamp sits right after worker_report_chars, before the closing delimiter.
    const keys = frontmatterKeys(withFindings);
    expect(keys.slice(-2)).toEqual(['worker_report_chars', 'recovery_findings']);
  });

  it('is read by merge-delivery from a real captured doc, titles with pipes and all', async () => {
    const doc = await responseDoc(evidenceFor('changes_requested', ['F1']));
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': doc,
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const missing = await refusal(repoDir, 'HO-0001');
    expect(missing).toContain('HO-0002/F1 [medium] Title F1 | with a pipe');
  });

  it('refuses a malformed recovery_findings value instead of reading it as no findings', async () => {
    const doc = (await responseDoc(evidenceFor('changes_requested', ['F1']))).replace(/^recovery_findings: .*$/m, 'recovery_findings: [{"id":');
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': doc,
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    expect(await refusal(repoDir, 'HO-0001')).toContain('malformed recovery_findings field');
  });

  it('refuses a recovery_findings value that lists one id twice', async () => {
    const doc = (await responseDoc(evidenceFor('changes_requested', ['F1', 'F2']))).replace(/^recovery_findings: .*$/m, (line) => {
      const entries = JSON.parse(line.slice('recovery_findings: '.length)) as { id: string }[];
      entries[1]!.id = entries[0]!.id;
      return `recovery_findings: ${JSON.stringify(entries)}`;
    });
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': doc,
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'dismiss', reason: 'x' }]);
    expect(message).toContain('malformed recovery_findings field');
    expect(message).toContain('lists finding id F1 twice');
  });
});

// ---------------------------------------------------------------------------
// A review whose `kb-dispatch-recovery.v1` block had one `affected_paths`
// entry dropped (recovery-block.ts) still reaches merge-delivery's
// judgment gate with its finding intact — no change in merge-delivery.ts
// itself.
// ---------------------------------------------------------------------------

describe('mergeDelivery: a finding whose block had one dropped affected_paths entry', () => {
  async function responseDocWithDroppedPath(): Promise<string> {
    const recoveryEvidence = validateRecoveryPayload({
      schema_version: 'kb-dispatch-recovery.v1',
      reported_role: 'reviewer',
      reported_subject: 'HO-0001',
      reported_outcome: 'changes_requested',
      summary: 'done',
      findings: [
        {
          id: 'F1',
          title: 'Example finding F1',
          severity: 'high',
          blocking: true,
          affected_paths: [
            { path: '/etc/passwd', line: 7 },
            { path: 'packages/dispatch-core/src/example.ts', line: 10 },
          ],
          control_id: null,
        },
      ],
      finding_counts: { total: 1, blocking: 1, critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      reviewed_controls: [],
      kind: null,
    });
    expect(recoveryEvidence.valid).toBe(true); // sanity: the drop keeps the block valid
    expect(recoveryEvidence.result?.droppedAffectedPaths).toEqual([{ findingId: 'F1', position: 0 }]);

    const runDir = await mkdtemp(join(tmpdir(), 'kb-merge-dropped-path-'));
    try {
      const written = await writeResponseDoc({
        handoff: { id: 'HO-0002', title: 'Code review', mode: 'code_review' },
        delivery: { status: 'no_changes' } as unknown as DeliveryOutcome,
        lastAssistantText: 'A review report with real content.',
        runDir,
        recoveryEvidence,
      });
      if (!written.ok) throw new Error(written.message);
      return written.data.responseContent;
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  }

  async function setupReviewed(): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': await responseDocWithDroppedPath(),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
  }

  it('refuses with no judgment for the finding', async () => {
    await setupReviewed();
    expect(await refusal(repoDir, 'HO-0001')).toContain('HO-0002/F1 [high] Example finding F1');
  });

  it('merges once the finding has one judgment', async () => {
    await setupReviewed();
    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'not a defect' }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.judgments).toEqual({ total: 1, fix: 0, dismiss: 1, defer: 0 });
  });
});

// ---------------------------------------------------------------------------
// A review handoff the lookup cannot read must not silently change which review governs.
// ---------------------------------------------------------------------------

describe('mergeDelivery with a review handoff that cannot be read', () => {
  async function setupReviewed(): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
  }

  it('refuses when an unparsable handoff names a commit of the chain as its reviewed_sha, naming the file and the problem', async () => {
    await setupReviewed();
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    // A newer review whose frontmatter lost its mode: it would govern if it parsed.
    await writeAndCommit(
      repoDir,
      { 'wiki/handoffs/HO-0003.md': `---\nschema_version: 1\nid: "HO-0003"\ntitle: "Code review"\nreviewed_sha: "${branchSha}"\n---\n\n# broken\n` },
      'add a review handoff that does not parse',
    );
    const before = await headSha(repoDir);
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.message).toContain('HO-0003.md');
    expect(result.message).toContain('Missing required handoff field');
    expect(await headSha(repoDir)).toBe(before);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });

  it('skips an unparsable handoff that names no branch of the chain', async () => {
    await setupReviewed();
    await writeAndCommit(
      repoDir,
      { 'wiki/handoffs/HO-0003.md': '---\nid: "HO-0003"\nbase_ref: dispatch/HO-0099\n---\n\n# broken\n' },
      'add an unrelated handoff that does not parse',
    );
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
  });

  it('refuses when a handoff file cannot be read for a reason other than not found, naming the file', async () => {
    await setupReviewed();
    await mkdir(join(repoDir, 'wiki', 'handoffs', 'HO-0003.md'));
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.message).toContain('HO-0003.md');
  });
});

// ---------------------------------------------------------------------------
// A failed `git merge` says why, and says what was already committed.
// ---------------------------------------------------------------------------

describe('mergeDelivery when git cannot merge', () => {
  it("includes git's output, aborts the merge, and names the record files already committed", async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', { 'dummy.txt': 'from the branch\n' });
    await writeAndCommit(repoDir, { 'dummy.txt': 'from the base\n' }, 'edit the same file on the base');

    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'not a defect' }],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure, got ok');
    expect(result.error).toBe('ADMISSION_FAILED');
    // The conflict is now found before any record is committed (merge-delivery's new
    // gate, point 3), so the message carries the new prefix and says nothing was committed, rather
    // than naming a `git merge` failure or an aborted merge.
    expect(result.message).toContain(`Merge result of dispatch/${await workItemOf(repoDir, 'HO-0001')} into`);
    expect(result.message).toContain('CONFLICT');
    expect(result.message).toContain('dummy.txt');
    expect(result.message).toContain('Nothing was committed');
    expect((await execFile('git', ['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
  });
});

describe('mergeDelivery when git never starts the merge', () => {
  it('says no merge was started and the working tree is unchanged, not that an abort failed', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', { 'dummy.txt': 'from the branch\n' });
    // A local edit the dirty check cannot see (assume-unchanged) to a file the branch changes: git refuses before it starts the merge.
    await execFile('git', ['update-index', '--assume-unchanged', 'dummy.txt'], { cwd: repoDir });
    await writeFile(join(repoDir, 'dummy.txt'), 'my local edit\n');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure, got ok');
    expect(result.message).toContain(`git merge of dispatch/${await workItemOf(repoDir, 'HO-0001')} failed`);
    expect(result.message).toContain('No merge was started; the working tree is unchanged.');
    expect(result.message).not.toContain('could not be aborted');
  });
});

// ---------------------------------------------------------------------------
// Response docs written before the stamp: the rendered findings table is read.
// ---------------------------------------------------------------------------

describe('response docs that predate the findings stamp', () => {
  // A real captured review response, unedited: changes_requested with findings F1, F2, F3 in its body.
  const legacyDoc = (): Promise<string> => readFile(join(__dirname, 'fixtures', 'review-response-before-findings-stamp.md'), 'utf8');

  async function setupWith(doc: string): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': doc,
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
  }

  it('reads the findings from the rendered table and merges once each is judged', async () => {
    const doc = await legacyDoc();
    expect(doc).not.toContain('recovery_findings');
    await setupWith(doc);
    const missing = await refusal(repoDir, 'HO-0001');
    expect(missing).toContain("HO-0002/F1 [medium] contract/kb-dispatch-recovery.v1.schema.json enum missing 'researcher', breaking npm test");
    expect(missing).toContain('HO-0002/F2 [low] assemble.ts module doc still describes the now-removed research mode-gate');
    expect(missing).toContain('HO-0002/F3 [info]');

    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      judgments: ['F1', 'F2', 'F3'].map((finding) => ({ finding, judgment: 'defer' as const, reason: 'predates the new flow' })),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.judgments.total).toBe(3);
  });

  it('refuses, and says to dispatch a new review, when the table cannot be read', async () => {
    await setupWith((await legacyDoc()).replace('| F2 | low | no |', '| F2 low no |'));
    const message = await refusal(repoDir, 'HO-0001');
    expect(message).toContain('predates the findings stamp');
    expect(message).toContain('dispatch a new review');
  });

  it('refuses a changes_requested doc whose body has no findings table', async () => {
    await setupWith(makeReviewResponse('changes_requested', 'HO-0001', false));
    expect(await refusal(repoDir, 'HO-0001')).toContain('predates the findings stamp');
  });
});

describe('mergeDelivery: which reviews are finished', () => {
  const asRunOutcome = (doc: string, outcome: string): string => doc.replace('outcome: delivered', `outcome: ${outcome}`);

  async function chainWith(files: Record<string, string>): Promise<void> {
    await writeAndCommit(repoDir, { 'wiki/handoffs/HO-0030.md': makeImplementHO('HO-0030', 'Implement thing', 'WK-0001'), ...files }, 'add HOs');
    await createDeliveryBranch(repoDir, 'HO-0030');
  }

  it('a newer review whose run did not complete does not govern, add findings to judge, or count as a review', async () => {
    await chainWith({
      'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: finished', 'dispatch/HO-0030', 'WK-0001'),
      'wiki/handoffs/HO-0031.response.md': makeReviewResponse('no_findings', 'HO-0030', false),
      'wiki/handoffs/HO-0032.md': makeReviewHO('HO-0032', 'Code review: cut short', 'dispatch/HO-0030', 'WK-0001'),
      'wiki/handoffs/HO-0032.response.md': asRunOutcome(makeReviewResponse('changes_requested', 'HO-0030', true), 'failed'),
    });
    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0030') });
    if (!result.ok) throw new Error(`${result.error}: ${result.message}`);
    expect(result.data).toMatchObject({ reviewId: 'HO-0031', reviewCount: 1, judgments: { total: 0 } });
  });

  it.each(['failed', 'timed_out', 'cancelled', 'refused'])(
    'refuses when the only review has a run outcome of %s, naming why it is not finished',
    async (outcome) => {
      await chainWith({
        'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review', 'dispatch/HO-0030', 'WK-0001'),
        'wiki/handoffs/HO-0031.response.md': asRunOutcome(makeProseOnlyReviewResponse('HO-0030'), outcome),
      });
      const message = await refusal(repoDir, 'HO-0030');
      expect(message).toContain(`HO-0031 (run did not complete: ${outcome})`);
    },
  );

  // A review with no reviewed_sha counts for no chain — it can no longer govern at all,
  // hand-authored or not, so this never reaches the host-validation gate's own "no reviewed_run stamp"
  // problem, and an override cannot clear "no governing review" (it is checked before any override).
  it('a hand-authored review without stamps never governs: no code_review found, override or not', async () => {
    await chainWith({
      'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: by hand', 'dispatch/HO-0030', 'WK-0001', null, null),
      'wiki/handoffs/HO-0031.response.md': makeReviewResponse('no_findings', 'HO-0030', false),
    });
    const message = await refusal(repoDir, 'HO-0030');
    expect(message).toContain(`No code_review HO found whose reviewed_sha is a commit of HEAD..dispatch/${await workItemOf(repoDir, 'HO-0030')}`);
    const overridden = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0030'), override: { reason: 'by hand', actor: 'op', surface: 'api' } });
    expect(overridden.ok).toBe(false);
  });

  // A review whose reviewed_sha is not a commit at all can never be a commit of the
  // chain either, so it counts for no chain and never governs — the same "no code_review found"
  // refusal as a review with no reviewed_sha at all, override or not.
  it('refuses a review whose reviewed_sha is not a commit in the repository: no code_review found, override or not', async () => {
    await chainWith({
      'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review', 'dispatch/HO-0030', 'WK-0001', REVIEWED_RUN, 'deadbeef'.repeat(5)),
      'wiki/handoffs/HO-0031.response.md': makeReviewResponse('no_findings', 'HO-0030', false),
    });
    const message = await refusal(repoDir, 'HO-0030');
    expect(message).toContain(`No code_review HO found whose reviewed_sha is a commit of HEAD..dispatch/${await workItemOf(repoDir, 'HO-0030')}`);
    const overridden = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0030'), override: { reason: 'x', actor: 'op', surface: 'api' } });
    expect(overridden.ok).toBe(false);
  });

  // HO-0031's reviewed_sha is not a commit of the chain, so it is filtered out before
  // judgeFindings runs — a judgment naming it is now an unknown review, never the old "not part of
  // the branch" message (which required the review to have governed first).
  it('refuses a fix judgment naming a review whose reviewed_sha is not a commit of the chain', async () => {
    await chainWith({
      'wiki/handoffs/HO-0031.md': makeReviewHO('HO-0031', 'Code review: pruned sha', 'dispatch/HO-0030', 'WK-0001', REVIEWED_RUN, 'deadbeef'.repeat(5)),
      'wiki/handoffs/HO-0031.response.md': makeReviewResponse('changes_requested', 'HO-0030', true),
      'wiki/handoffs/HO-0032.md': makeReviewHO('HO-0032', 'Code review: head', 'dispatch/HO-0030', 'WK-0001'),
      'wiki/handoffs/HO-0032.response.md': makeReviewResponse('no_findings', 'HO-0030', false),
    });
    const message = await refusal(repoDir, 'HO-0030', [{ review: 'HO-0031', finding: 'F1', judgment: 'fix' }]);
    expect(message).toContain('judgment for HO-0031/F1 names an unknown review: no findings to judge in HO-0031');
  });
});

// ---------------------------------------------------------------------------
// A finished review of an earlier, merged round governs nothing, covers nothing, and
// adds no findings for a later round of the same work item.
// ---------------------------------------------------------------------------

describe('mergeDelivery: a review of an earlier merged round does not govern a later one', () => {
  it("merges a second round on its own new review, ignoring the first round's review and its judged finding", async () => {
    // Round 1: HO-0001 delivered, reviewed by HO-0002 with a finding that needs judgment to merge.
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001', undefined, 's1'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: round 1', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true, ['F1']),
      },
      'round 1: add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const round1 = await mergeDelivery({
      dir: repoDir,
      work_item: 'WK-0001',
      judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'not a defect' }],
    });
    if (!round1.ok) throw new Error(`expected ok, got: ${round1.error}: ${round1.message}`);
    expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(false);

    // Round 2: a new slice (HO-0003) delivered on the new HEAD, reviewed by a new HO-0004 with its
    // own finding F2. HO-0002's reviewed_sha is now reachable from HEAD (merged): it must not govern,
    // must not cover any commit, and F1 must not need judging again.
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0003.md': makeImplementHO('HO-0003', 'Implement thing, round 2', 'WK-0001', undefined, 's2'),
        'wiki/handoffs/HO-0004.md': makeReviewHO('HO-0004', 'Code review: round 2', 'dispatch/HO-0003', 'WK-0001'),
        'wiki/handoffs/HO-0004.response.md': makeReviewResponse('changes_requested', 'HO-0003', true, ['F2']),
      },
      'round 2: add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0003', { 'round2.ts': 'export const round2 = 1;\n' });

    // Missing a judgment for round 2's own finding — the refusal names only F2, never F1 again.
    const missing = await refusal(repoDir, 'HO-0003');
    expect(missing).toContain('HO-0004/F2');
    expect(missing).not.toContain('HO-0002/F1');

    const round2 = await mergeDelivery({
      dir: repoDir,
      work_item: 'WK-0001',
      judgments: [{ finding: 'F2', judgment: 'dismiss', reason: 'not a defect either' }],
    });
    if (!round2.ok) throw new Error(`expected ok, got: ${round2.error}: ${round2.message}`);
    expect(round2.data).toMatchObject({ mergedBranch: `dispatch/${await workItemOf(repoDir, 'HO-0003')}`, reviewId: 'HO-0004', reviewCount: 1, judgments: { total: 1, dismiss: 1 } });
    await execFile('git', ['cat-file', '-e', 'HEAD:round2.ts'], { cwd: repoDir });
  });
});

describe('merge-delivery MCP tool', () => {
  it('accepts judgments, rejects a judgment word outside fix, dismiss and defer, and returns the judgment counts', async () => {
    const { tools } = await import('../packages/dispatch-mcp/src/tools.js');
    const tool = tools.find((t) => t.name === 'merge-delivery')!;
    const entry = { finding: 'F1', judgment: 'dismiss', reason: 'not a defect' };
    expect(tool.inputSchema.safeParse({ dir: '.', work_item: 'WK-0001', judgments: [entry] }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ dir: '.', work_item: 'WK-0001', judgments: [{ ...entry, judgment: 'ignore' }] }).success).toBe(false);

    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001');
    const result = (await tool.handler({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001'), judgments: [entry] })) as Awaited<ReturnType<typeof mergeDelivery>>;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.judgments).toEqual({ total: 1, fix: 0, dismiss: 1, defer: 0 });
    expect(result.data.judgmentsRecord).toBe('wiki/handoffs/HO-0001.judgments.json');
  });

  // T5: the MCP tool's override_reason/override_actor clear NO_VALIDATION_REGISTRY too,
  // and the committed record carries the MCP surface.
  it('merges past NO_VALIDATION_REGISTRY with override_reason and override_actor, recording surface: mcp', async () => {
    const { tools } = await import('../packages/dispatch-mcp/src/tools.js');
    const tool = tools.find((t) => t.name === 'merge-delivery')!;

    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/HO-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await removeValidationRegistry(repoDir);
    await createDeliveryBranch(repoDir, 'HO-0001');
    const result = (await tool.handler({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override_reason: 'no tests yet',
      override_actor: 'operator',
    })) as Awaited<ReturnType<typeof mergeDelivery>>;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.gate).toBe('override');
    const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
    expect(record.surface).toBe('mcp');
  });
});

// ---------------------------------------------------------------------------
// merge-delivery validates the merge result before main moves.
// ---------------------------------------------------------------------------

describe('mergeDelivery: the merge-result gate', () => {
  /** Path of the merge-result evidence file a chain head's delivered run would hold. */
  function mergeEvidencePath(dir: string, handoffId: string, runId = REVIEWED_RUN): string {
    return join(dir, '.agent-runs', 'runs', handoffId, runId, 'merge-validation-evidence.json');
  }

  async function registerCommand(dir: string, argv: string[]): Promise<void> {
    await writeAndCommit(
      dir,
      { 'wiki/.dispatch/validation.json': JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv, timeout_ms: 30_000 }] }) },
      'register a command',
    );
  }

  /**
   * Stores a passing `merge-validation-evidence.json` for the merge the *next* `mergeDelivery` call
   * will build: the tree `git merge-tree --write-tree HEAD dispatch/<id>` reports right now, the
   * current registry fingerprint, and the head's delivered run. Lets a reuse test prove "nothing
   * runs" without a real jail.
   */
  async function writeMergeEvidence(dir: string, handoffId: string, overrides: Record<string, unknown> = {}, runId = REVIEWED_RUN): Promise<void> {
    const workItem = await workItemOf(dir, handoffId);
    const head = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    const branch = (await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: dir })).stdout.trim();
    const treeOut = (await execFile('git', ['merge-tree', '--write-tree', 'HEAD', `dispatch/${workItem}`], { cwd: dir })).stdout;
    const tree = treeOut.split('\n')[0]!.trim();
    const path = mergeEvidencePath(dir, handoffId, runId);
    await mkdir(join(path, '..'), { recursive: true });
    const loaded = await loadValidationRegistry(dir);
    const registryFingerprint = validationRegistryFingerprint(loaded.ok ? loaded.data : null);
    await writeFile(
      path,
      JSON.stringify({
        schema_version: 1,
        handoff_id: handoffId,
        run_id: runId,
        target_sha: head,
        delivery_sha: branch,
        merge_sha: 'deadbeef'.repeat(5),
        tree,
        registry_fingerprint: registryFingerprint,
        started_at: '2026-11-09T00:00:00.000Z',
        completed_at: '2026-11-09T00:00:01.000Z',
        setup: null,
        commands: [passingTestStepResult()],
        outcome: 'pass',
        ...overrides,
      }),
    );
  }

  async function addImplementAndReview(id: string, reviewId: string, workItem: string, outcome: 'no_findings' | 'changes_requested' = 'no_findings'): Promise<void> {
    await writeAndCommit(
      repoDir,
      {
        [`wiki/handoffs/${id}.md`]: makeImplementHO(id, `Implement ${id}`, workItem),
        [`wiki/handoffs/${reviewId}.md`]: makeReviewHO(reviewId, `Code review: ${id}`, `dispatch/${id}`, workItem),
        [`wiki/handoffs/${reviewId}.response.md`]: makeReviewResponse(outcome, id, outcome === 'changes_requested'),
      },
      `add ${id} + ${reviewId}`,
    );
  }

  /**
   * Registers a handshake command as the sole validation command: it touches a marker file in its
   * own validation clone's writable cwd, then waits (bound 30 s) for a release file beside it, then
   * exits 0. Lets a test commit to main deterministically inside the window a merge-result run
   * occupies (merge-delivery's header, point 1: between reading H and reading H1).
   */
  async function registerHandshakeCommand(dir: string, markerName: string): Promise<void> {
    const script = [
      `touch "$PWD/${markerName}"`,
      'i=0',
      `while [ ! -f "$PWD/${markerName}.release" ] && [ "$i" -lt 300 ]; do`,
      '  sleep 0.1',
      '  i=$((i+1))',
      'done',
      'exit 0',
    ].join('\n');
    await writeAndCommit(
      dir,
      {
        'wiki/.dispatch/validation.json': JSON.stringify({
          schema_version: 1,
          commands: [{ name: 'test', argv: ['bash', '-c', script], timeout_ms: 45_000 }],
        }),
      },
      'register a handshake command',
    );
  }

  /**
   * Polls `CANONICAL_CLONE_ROOT` for the one validation clone directory holding `markerName` — the
   * directory the handshake command above is waiting in. Tolerates `ENOENT` from another test's
   * clone vanishing mid-read (`removeClone` can run concurrently with this poll).
   */
  async function waitForHandshakeClone(markerName: string, boundMs = 20_000): Promise<string> {
    const deadline = Date.now() + boundMs;
    for (;;) {
      let entries: string[] = [];
      try {
        entries = await readdir(CANONICAL_CLONE_ROOT);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      for (const entry of entries) {
        const clonePath = join(CANONICAL_CLONE_ROOT, entry);
        try {
          await access(join(clonePath, markerName));
          return clonePath;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for handshake marker ${markerName} under ${CANONICAL_CLONE_ROOT}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Releases the handshake command waiting in `clonePath` for `markerName`. */
  async function releaseHandshake(clonePath: string, markerName: string): Promise<void> {
    await writeFile(join(clonePath, `${markerName}.release`), '');
  }

  /** `true` when `sha` is an ancestor of (or equal to) the current HEAD. */
  async function isAncestorOfHead(dir: string, sha: string): Promise<boolean> {
    try {
      await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: dir });
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return false;
      throw err;
    }
  }

  /**
   * Common setup for the window-refusal tests below: a real merge whose merge-result run is due
   * (an unrelated commit on main after the branch is cut) gated by a handshake command, so the
   * merge-result validation pauses mid-run — right after H is read and before any record is
   * committed — until the test releases it.
   */
  async function setupMergeResultWindow(
    handoffId: string,
    reviewId: string,
    workItem: string,
    markerName: string,
    outcome: 'no_findings' | 'changes_requested' = 'no_findings',
  ): Promise<{ branchSha: string }> {
    await addImplementAndReview(handoffId, reviewId, workItem, outcome);
    await registerHandshakeCommand(repoDir, markerName);
    await createDeliveryBranch(repoDir, handoffId);
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: repoDir })).stdout.trim();
    await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');
    return { branchSha };
  }

  it.skipIf(!BWRAP_FUNCTIONAL)(
    'refuses a real merge whose combination fails even though each branch and main pass alone, naming main as passing on its own',
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
      await addImplementAndReview('HO-0011', 'HO-0012', 'WK-0002');
      await registerCommand(repoDir, ['bash', '-c', '! { [ -e one.txt ] && [ -e two.txt ]; }']);
      const base = await headSha(repoDir);

      await createDeliveryBranch(repoDir, 'HO-0001', { 'one.txt': 'one\n' });
      const merged1 = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
      if (!merged1.ok) throw new Error(`expected ok, got: ${merged1.error}: ${merged1.message}`);

      await createDeliveryBranch(repoDir, 'HO-0011', { 'two.txt': 'two\n' }, base);
      const headBefore = await headSha(repoDir);

      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0011') });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected refusal, got ok');
      expect(result.error).toBe('ADMISSION_FAILED');
      expect(result.message).toContain('failed (test)');
      expect(result.message).toContain('passes the same commands, so the failure comes from combining this branch with');
      expect(result.message).toContain('dispatch with work_item, slice and fixup_context naming the failing steps and those commits');
      expect(result.message).toContain('An override needs an explicit operator instruction.');
      expect(await headSha(repoDir)).toBe(headBefore);
      expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0011')}`)).toBe(true);
      expect(
        (await execFile('git', ['log', '--format=%H', '--', 'wiki/handoffs/HO-0011.judgments.json'], { cwd: repoDir })).stdout.trim(),
      ).toBe('');

      const evidence = JSON.parse(await readFile(mergeEvidencePath(repoDir, 'HO-0011'), 'utf8'));
      expect(evidence.outcome).toBe('fail');
      expect(typeof evidence.tree).toBe('string');
      expect(evidence.baseline).toMatchObject({ status: 'ran', base_sha: headBefore });
    },
    60_000,
  );

  it.skipIf(!BWRAP_FUNCTIONAL)(
    "says main is red without the branch when main's own head also fails the same command",
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
      await addImplementAndReview('HO-0011', 'HO-0012', 'WK-0002');
      await registerCommand(repoDir, ['bash', '-c', '! { [ -e one.txt ] && [ -e two.txt ]; }']);
      const base = await headSha(repoDir);

      await createDeliveryBranch(repoDir, 'HO-0001', { 'one.txt': 'one\n' });
      const merged1 = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
      if (!merged1.ok) throw new Error(`expected ok, got: ${merged1.error}: ${merged1.message}`);
      // Main gains the second file independently of the next delivery, so main's own head already fails.
      await writeAndCommit(repoDir, { 'two.txt': 'two\n' }, 'add two.txt directly to main');

      await createDeliveryBranch(repoDir, 'HO-0011', { 'three.txt': 'three\n' }, base);
      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0011') });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected refusal, got ok');
      expect(result.message).toContain('also fails');
      expect(result.message).toContain('so main is red without this branch');
      expect(result.message).toContain('call merge-delivery again once main is green');
    },
    60_000,
  );

  it('fast-forward merge fills mergeTree, validatedTree and mergeTreeValidation, with no merge-result evidence written', async () => {
    await writeFile(join(repoDir, '.gitignore'), '.agent-runs/\nwiki/\n');
    await execFile('git', ['rm', '--cached', '-q', 'wiki/.dispatch/validation.json'], { cwd: repoDir });
    await execFile('git', ['commit', '-q', '-a', '-m', 'ignore nested wiki'], { cwd: repoDir });
    const wikiDir = join(repoDir, 'wiki');
    await execFile('git', ['init', '-q', wikiDir]);
    await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: wikiDir });
    await execFile('git', ['config', 'user.name', 'Test'], { cwd: wikiDir });
    await writeAndCommit(
      wikiDir,
      {
        'handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/HO-0001', 'WK-0001'),
        'handoffs/HO-0002.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add implement + review HOs',
    );
    const branchName = `dispatch/${await workItemOf(repoDir, 'HO-0001')}`;
    const base = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir })).stdout.trim();
    await execFile('git', ['checkout', '-q', '-b', branchName], { cwd: repoDir });
    await writeAndCommit(repoDir, { 'delivered-file.ts': 'export const x = 1;\n' }, 'dispatch: HO-0001');
    const deliverySha = await headSha(repoDir);
    await execFile('git', ['checkout', '-q', base], { cwd: repoDir });
    const reviewPath = join(repoDir, 'wiki', 'handoffs', 'HO-0002.md');
    await writeFile(reviewPath, (await readFile(reviewPath, 'utf8')).replace(REVIEWED_SHA_STAMP, deliverySha));
    await execFile('git', ['commit', '-q', '-a', '-m', 'stamp'], { cwd: wikiDir });
    await writeDeliveredRun(repoDir, 'HO-0001');
    await writeEvidence(repoDir, 'HO-0001', {});

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    const deliveryTree = (await execFile('git', ['rev-parse', `${deliverySha}^{tree}`], { cwd: repoDir })).stdout.trim();
    expect(result.data.mergeSha).toBe(deliverySha);
    expect(result.data.mergeTree).toBe(deliveryTree);
    expect(result.data.validatedTree).toBe(deliveryTree);
    expect(result.data.mergeTreeValidation).toBe('branch_evidence');
    await expect(readFile(mergeEvidencePath(repoDir, 'HO-0001'), 'utf8')).rejects.toThrow();
  });

  it('a record-path-only change on main after the branch is cut runs no merge-result validation (no bwrap)', async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    // Registered before the branch is cut: a command that would always fail, were it ever run.
    await registerCommand(repoDir, ['bash', '-c', 'exit 1']);
    await createDeliveryBranch(repoDir, 'HO-0001'); // stamps the review on the base: a wiki/handoffs/ (record-path) commit only.
    const head = await headSha(repoDir);
    const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
    const deliveryTree = (await execFile('git', ['rev-parse', `${branchSha}^{tree}`], { cwd: repoDir })).stdout.trim();

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergeTreeValidation).toBe('branch_evidence');
    expect(result.data.validatedTree).toBe(deliveryTree);
    await expect(readFile(mergeEvidencePath(repoDir, 'HO-0001'), 'utf8')).rejects.toThrow();
    const parents = (await execFile('git', ['log', '-1', '--format=%P', 'HEAD'], { cwd: repoDir })).stdout.trim().split(/\s+/);
    expect(parents).toEqual([head, branchSha]);
    const message = (await execFile('git', ['log', '-1', '--format=%B', 'HEAD'], { cwd: repoDir })).stdout;
    expect(message).toContain(`Validated tree: ${deliveryTree}`);
    const diffOut = (await execFile('git', ['diff-tree', '-r', '--name-only', '--no-renames', 'HEAD', deliveryTree], { cwd: repoDir })).stdout
      .split('\n')
      .filter((p) => p.length > 0);
    for (const p of diffOut) {
      expect(p.startsWith('wiki/') && !p.startsWith('wiki/.dispatch/')).toBe(true);
    }
  });

  it.skipIf(!BWRAP_FUNCTIONAL)(
    'a real merge after an unrelated code change on main runs the merge-result validation and passes',
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
      await createDeliveryBranch(repoDir, 'HO-0001');
      const branchSha = (await execFile('git', ['rev-parse', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir })).stdout.trim();
      await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');
      const head = await headSha(repoDir);

      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
      expect(result.data.mergeTreeValidation).toBe('merge_evidence');
      expect(result.data.validatedTree).toBe(result.data.mergeTree);
      const parents = (await execFile('git', ['log', '-1', '--format=%P', 'HEAD'], { cwd: repoDir })).stdout.trim().split(/\s+/);
      expect(parents).toEqual([head, branchSha]);
      const message = (await execFile('git', ['log', '-1', '--format=%B', 'HEAD'], { cwd: repoDir })).stdout;
      expect(message).toContain(`Validated tree: ${result.data.mergeTree}`);
      const evidence = JSON.parse(await readFile(mergeEvidencePath(repoDir, 'HO-0001'), 'utf8'));
      expect(evidence.outcome).toBe('pass');
    },
    60_000,
  );

  it.skipIf(!BWRAP_FUNCTIONAL)(
    'a commit on main under wiki/.dispatch/ other than validation.json also runs the merge-result validation',
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
      await createDeliveryBranch(repoDir, 'HO-0001');
      await writeAndCommit(repoDir, { 'wiki/.dispatch/other.json': JSON.stringify({ note: 'not a record path' }) }, 'add a non-validation dispatch file');

      const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
      expect(result.data.mergeTreeValidation).toBe('merge_evidence');
    },
    60_000,
  );

  it.skipIf(!BWRAP_FUNCTIONAL)(
    "a real merge with a judged finding: main's tree differs from the validated tree only by the judgments record",
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001', 'changes_requested');
      await createDeliveryBranch(repoDir, 'HO-0001');
      await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');

      const result = await mergeDelivery({
        dir: repoDir,
        work_item: await workItemOf(repoDir, 'HO-0001'),
        judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'not a defect' }],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
      expect(result.data.mergeTreeValidation).toBe('merge_evidence');
      const diffOut = (
        await execFile('git', ['diff-tree', '-r', '--name-only', '--no-renames', 'HEAD', result.data.validatedTree!], { cwd: repoDir })
      ).stdout
        .split('\n')
        .filter((p) => p.length > 0);
      expect(diffOut).toEqual(['wiki/handoffs/HO-0001.judgments.json']);
    },
    60_000,
  );

  it("reuses a stored passing merge-result record and the branch head's own evidence: nothing runs", async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    await registerCommand(repoDir, ['bash', '-c', 'exit 1']);
    await createDeliveryBranch(repoDir, 'HO-0001');
    await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');
    await writeMergeEvidence(repoDir, 'HO-0001');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergeTreeValidation).toBe('merge_evidence');
  });

  it('reuses a stored passing merge-result record whose tree differs from the new one only by a record path', async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    await registerCommand(repoDir, ['bash', '-c', 'exit 1']);
    await createDeliveryBranch(repoDir, 'HO-0001');
    await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');
    await writeMergeEvidence(repoDir, 'HO-0001');
    const stored = JSON.parse(await readFile(mergeEvidencePath(repoDir, 'HO-0001'), 'utf8'));
    await writeAndCommit(repoDir, { 'wiki/handoffs/unrelated-note.md': '# note\n' }, 'add an unrelated record file after the merge-result record was stored');

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.mergeTreeValidation).toBe('merge_evidence');
    expect(result.data.validatedTree).toBe(stored.tree);
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('runs the merge-result validation again when the stored record is red', async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    await createDeliveryBranch(repoDir, 'HO-0001');
    await writeAndCommit(repoDir, { 'unrelated.ts': 'export const u = 1;\n' }, 'unrelated code change on main');
    await writeMergeEvidence(repoDir, 'HO-0001', { outcome: 'fail' });

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    const evidence = JSON.parse(await readFile(mergeEvidencePath(repoDir, 'HO-0001'), 'utf8'));
    expect(evidence.outcome).toBe('pass');
  }, 60_000);

  it('refuses a text conflict before the branch-head gate runs, even with no stored evidence and an always-failing registered command', async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    await createDeliveryBranch(repoDir, 'HO-0001', { 'dummy.txt': 'from the branch\n' });
    await rm(evidencePath(repoDir, 'HO-0001'), { force: true });
    await writeAndCommit(repoDir, { 'dummy.txt': 'from the base\n' }, 'edit the same file on the base');
    await registerCommand(repoDir, ['bash', '-c', 'exit 1']);

    const result = await mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal, got ok');
    expect(result.message).toContain(`Merge result of dispatch/${await workItemOf(repoDir, 'HO-0001')} into`);
    expect(result.message).toContain('CONFLICT in dummy.txt');
    expect(result.message).toContain('Nothing was committed');
  });

  it.skipIf(!BWRAP_FUNCTIONAL)('an override over a red branch head with code on main records merge_validation: null', async () => {
    await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
    await createDeliveryBranch(repoDir, 'HO-0001');
    await registerFailingCommand(repoDir); // a code-path change (wiki/.dispatch/validation.json) after the branch is cut.

    const result = await mergeDelivery({
      dir: repoDir,
      work_item: await workItemOf(repoDir, 'HO-0001'),
      override: { reason: 'known failure, fix tracked separately', actor: 'operator', surface: 'api' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.gate).toBe('override');
    const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
    expect(record.merge_validation).toBeNull();
  }, 60_000);

  it.skipIf(!BWRAP_FUNCTIONAL)(
    'an override over a red merge result merges with gate: override, mergeTreeValidation: override, and records the failing merge_validation',
    async () => {
      await addImplementAndReview('HO-0001', 'HO-0002', 'WK-0001');
      await registerCommand(repoDir, ['bash', '-c', '! { [ -e marker-on-main.txt ] && [ -e delivered-file.ts ]; }']);
      await createDeliveryBranch(repoDir, 'HO-0001'); // adds delivered-file.ts; the branch head's own evidence passes.
      await writeAndCommit(repoDir, { 'marker-on-main.txt': 'x\n' }, 'add a marker file to main');

      const result = await mergeDelivery({
        dir: repoDir,
        work_item: await workItemOf(repoDir, 'HO-0001'),
        override: { reason: 'known combination failure, tracked separately', actor: 'operator', surface: 'api' },
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
      expect(result.data).toMatchObject({ gate: 'override', mergeTreeValidation: 'override', validatedTree: null });
      const message = (await execFile('git', ['log', '-1', '--format=%B', 'HEAD'], { cwd: repoDir })).stdout;
      expect(message).toContain('Validated tree: none (override)');
      const record = JSON.parse((await execFile('git', ['show', 'HEAD:wiki/handoffs/HO-0001.merge-override.json'], { cwd: repoDir })).stdout);
      expect(record.merge_validation.outcome).toBe('fail');
      expect(record.merge_validation.tree).toBe(result.data.mergeTree);
    },
    60_000,
  );

  describe('the window between reading H and moving main', () => {
    it.skipIf(!BWRAP_FUNCTIONAL)(
      'a commit outside wiki/ that lands on main while the merge result is validated refuses, naming the record already committed',
      async () => {
        const marker = 'window-outside-wiki.marker';
        const { branchSha } = await setupMergeResultWindow('HO-0001', 'HO-0002', 'WK-0001', marker, 'changes_requested');

        const mergePromise = mergeDelivery({
          dir: repoDir,
          work_item: await workItemOf(repoDir, 'HO-0001'),
          judgments: [{ finding: 'F1', judgment: 'dismiss', reason: 'tracked separately' }],
        });
        const clonePath = await waitForHandshakeClone(marker);
        await writeAndCommit(repoDir, { 'window-outside-wiki.ts': 'export const w = 1;\n' }, 'window: commit outside wiki/');
        const windowHead = await headSha(repoDir);
        await releaseHandshake(clonePath, marker);

        const result = await mergePromise;
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected refusal, got ok');
        expect(result.error).toBe('ADMISSION_FAILED');
        expect(result.message).toContain('Main moved from');
        expect(result.message).toContain('with changes outside the wiki records');
        expect(result.message).toContain('window-outside-wiki.ts');
        expect(result.message).toContain('wiki/handoffs/HO-0001.judgments.json');

        // Main's head is the window commit plus this call's own judgments-record commit — no merge
        // commit of S (the branch was never merged).
        const headNow = await headSha(repoDir);
        expect(headNow).not.toBe(windowHead);
        const parent = (await execFile('git', ['log', '-1', '--format=%P', headNow], { cwd: repoDir })).stdout.trim();
        expect(parent).toBe(windowHead);
        expect(await branchExists(repoDir, `dispatch/${await workItemOf(repoDir, 'HO-0001')}`)).toBe(true);
        expect(await isAncestorOfHead(repoDir, branchSha)).toBe(false);
      },
      60_000,
    );

    it.skipIf(!BWRAP_FUNCTIONAL)(
      'a commit that changes only a record path in the window lets the merge through, validated tree differing only by it',
      async () => {
        const marker = 'window-record-path.marker';
        const { branchSha } = await setupMergeResultWindow('HO-0001', 'HO-0002', 'WK-0001', marker);

        const mergePromise = mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
        const clonePath = await waitForHandshakeClone(marker);
        await writeAndCommit(repoDir, { 'wiki/handoffs/window-note.md': '# a note\n' }, 'window: record-path-only commit');
        const windowHead = await headSha(repoDir);
        await releaseHandshake(clonePath, marker);

        const result = await mergePromise;
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
        expect(result.data.mergeTreeValidation).toBe('merge_evidence');

        const parents = (await execFile('git', ['log', '-1', '--format=%P', 'HEAD'], { cwd: repoDir })).stdout.trim().split(/\s+/);
        expect(parents).toEqual([windowHead, branchSha]);

        const diffOut = (
          await execFile('git', ['diff-tree', '-r', '--name-only', '--no-renames', 'HEAD', result.data.validatedTree!], { cwd: repoDir })
        ).stdout
          .split('\n')
          .filter((p) => p.length > 0);
        for (const p of diffOut) {
          expect(p.startsWith('wiki/') && !p.startsWith('wiki/.dispatch/')).toBe(true);
        }
        expect(diffOut).toContain('wiki/handoffs/window-note.md');
      },
      60_000,
    );

    it.skipIf(!BWRAP_FUNCTIONAL)(
      'a commit that changes the validation registry in the window refuses, naming the registry change',
      async () => {
        const marker = 'window-registry-changed.marker';
        const { branchSha } = await setupMergeResultWindow('HO-0001', 'HO-0002', 'WK-0001', marker);

        const mergePromise = mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
        const clonePath = await waitForHandshakeClone(marker);
        const registry = JSON.parse(await readFile(join(repoDir, 'wiki', '.dispatch', 'validation.json'), 'utf8'));
        registry.commands.push({ name: 'harmless', argv: ['true'], timeout_ms: 1_000 });
        await writeAndCommit(repoDir, { 'wiki/.dispatch/validation.json': JSON.stringify(registry) }, 'window: change the validation registry');
        await releaseHandshake(clonePath, marker);

        const result = await mergePromise;
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected refusal, got ok');
        expect(result.error).toBe('ADMISSION_FAILED');
        expect(result.message).toContain('validation registry changed');
        expect(result.message).toContain('Nothing was merged');
        expect(await isAncestorOfHead(repoDir, branchSha)).toBe(false);
      },
      60_000,
    );

    it.skipIf(!BWRAP_FUNCTIONAL)(
      'a hand merge of the branch into main in the window refuses as already merged',
      async () => {
        const marker = 'window-hand-merge.marker';
        const { branchSha } = await setupMergeResultWindow('HO-0001', 'HO-0002', 'WK-0001', marker);

        const mergePromise = mergeDelivery({ dir: repoDir, work_item: await workItemOf(repoDir, 'HO-0001') });
        const clonePath = await waitForHandshakeClone(marker);
        await execFile('git', ['merge', '--no-ff', '-m', 'hand merge of the branch', `dispatch/${await workItemOf(repoDir, 'HO-0001')}`], { cwd: repoDir });
        await releaseHandshake(clonePath, marker);

        const result = await mergePromise;
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected refusal, got ok');
        expect(result.error).toBe('ADMISSION_FAILED');
        expect(result.message).toContain('is already merged into');
        expect(result.message).toContain('nothing was merged');
        expect(await isAncestorOfHead(repoDir, branchSha)).toBe(true);
      },
      60_000,
    );
  });
});
