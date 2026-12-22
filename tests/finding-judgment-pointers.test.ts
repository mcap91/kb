/**
 * Every other text that states how a review finding is judged points at the judgment rule
 * now stated once in the orchestrator role file, instead of restating or contradicting it; and
 * no refusal remedy offers `defer` for a finding the orchestrator judged `fix`.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';
import { mergeDelivery } from '../packages/dispatch-core/src/merge-delivery.js';
import { loadValidationRegistry, validationRegistryFingerprint } from '../packages/dispatch-core/src/repo-config.js';

const execFile = promisify(execFileCallback);

const repoRoot = path.resolve(__dirname, '..');

// Key phrases of the rule itself (from finding-judgment-text.test.ts): no pointer text may restate any of them.
const ROLE_RULE_PHRASES = [
  "quotes a rule from a doc on the review's reading list and the file breaking it",
  'your read of the code refutes it, in which case it is `dismiss`, that read as the reason',
  'Any other finding is checked against the code: a defect you confirm gets `fix`; one you cannot confirm gets `dismiss`',
  "the `fix` becomes `defer`, its reason naming the work item that takes it or saying a new work item is needed",
  '`defer` is used for nothing else',
  'settle it with the resolve skill before you ask the operator',
];

const toolsText = fs.readFileSync(path.join(repoRoot, 'packages/dispatch-mcp/src/tools.ts'), 'utf-8');
const createServerText = fs.readFileSync(path.join(repoRoot, 'packages/dispatch-mcp/src/create-server.ts'), 'utf-8');
const protocolText = fs.readFileSync(path.join(repoRoot, 'docs/dispatch-protocol.md'), 'utf-8');
const installText = fs.readFileSync(path.join(repoRoot, 'docs/install-dispatch.md'), 'utf-8');
const mcpToolsText = fs.readFileSync(path.join(repoRoot, 'docs/mcp-tools.md'), 'utf-8');

describe('finding-judgment pointer texts', () => {
  // Why: the orchestration recipe's merge step must send the orchestrator to the one rule
  // instead of restating which judgment a finding gets.
  it('points at the judgment rule from REFERENCE recipe step 5 (merge)', () => {
    expect(REFERENCE).toContain(
      '5. Merge: which judgment a finding gets follows the judgment rule in the orchestrator role.',
    );
  });

  // Why: the merge-delivery tool's own input schema described the three judgments itself,
  // including a `defer` meaning the rule forbids for a `fix`-worthy finding; it must point
  // at the rule instead of giving its own meanings.
  it('points at the judgment rule from the tools.ts judgment field description', () => {
    expect(toolsText).toContain(
      "judgment: z.enum(FINDING_JUDGMENTS).describe('fix: a delivery after the review fixes it. " +
        "Which judgment a finding gets follows the judgment rule in the orchestrator role.'),",
    );
  });

  // Why: the flow table in the protocol doc is read on its own, separately from prose, and
  // must not imply the three judgments are interchangeable.
  it('points at the judgment rule from the protocol doc flow-table judgment line', () => {
    expect(protocolText).toContain(
      'orchestrator judges each finding → fix | dismiss | defer, per the judgment rule in the orchestrator role',
    );
  });

  // Why: the "Judgments" section states the merge gate's own rules; it must say the gate
  // checks only that a judgment exists, not which one is correct, and point at the rule for that.
  it('points at the judgment rule from the protocol doc "Judgments" section', () => {
    expect(protocolText).toContain(
      'Judgments cover `code_review` findings only; `redteam` handoffs are not judged at merge.\n' +
        'Which judgment a finding gets follows the judgment rule in the orchestrator role; the gate here checks\n' +
        'only that each finding has a judgment.',
    );
  });

  // Why: the install doc's workflow steps are an operator's first read of the loop; step 5
  // (judge every finding, then merge) must point at the rule it is judging by.
  it('points at the judgment rule from the install-dispatch.md workflow step', () => {
    expect(installText).toContain(
      '5. Judge every finding, per the judgment rule in the orchestrator role, then merge the chain once with `merge-delivery` with `work_item`.',
    );
  });

  // Why: the mcp-tools.md reference table is a second, independent surface describing the
  // merge-delivery tool; it must carry the same pointer, not its own account of the judgments.
  it('points at the judgment rule from the mcp-tools.md merge-delivery row', () => {
    expect(mcpToolsText).toContain(
      'one judgment per review finding (which judgment a finding gets follows the judgment rule in the orchestrator role)',
    );
  });

  // Why: the reviewer-framing section describes what the code_review worker is actually told
  // (assemble.ts); it must describe the current framing (acceptance criteria plus the rules
  // written in the docs of the reading list, a failing case or the rule quoted with its doc),
  // not a stale description naming AGENTS.md.
  it('describes the reviewer framing as it now is, and drops the stale AGENTS.md description', () => {
    expect(protocolText.replace(/\s+/g, ' ')).toContain('quoted with its doc');
    expect(protocolText).toContain('reading list');
    expect(protocolText).not.toContain("AGENTS.md rules as well as the acceptance criteria");
  });

  // Why: `tools.ts` used to give `dismiss`/`defer` their own meanings, including "defer: real,
  // not fixed now" — the rule's own wording, if copied elsewhere, could drift from the rule. The
  // rule now lives only in the role file, so every text here, `create-server.ts` included, must
  // hold none of its phrases and none of the old pointer to the server instructions.
  it('holds no copy of the dropped three-meanings text or the rule itself, and no pointer to the server instructions, in any pointer text', () => {
    for (const text of [toolsText, createServerText, protocolText, installText, mcpToolsText]) {
      expect(text).not.toContain('real, not fixed now');
      expect(text).not.toContain('the judgment rule in the server instructions');
      for (const phrase of ROLE_RULE_PHRASES) {
        expect(text, phrase).not.toContain(phrase);
      }
    }
  });
});

// --- merge-delivery refusal remedies: fixtures (mirrors tests/merge-delivery.test.ts) ---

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
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

async function writeAndCommit(dir: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
}

async function branchExists(dir: string, branchName: string): Promise<boolean> {
  const { stdout } = await execFile('git', ['branch', '--list', branchName], { cwd: dir });
  return stdout.trim() !== '';
}

const REVIEWED_RUN = 'RUN-00000000-0000-4000-8000-000000000002';
const REVIEWED_SHA_STAMP = '__REVIEWED_SHA__';

function evidencePath(dir: string, handoffId: string, runId = REVIEWED_RUN): string {
  return join(dir, '.agent-runs', 'runs', handoffId, runId, 'validation-evidence.json');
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

async function writeEvidence(dir: string, handoffId: string, workItem: string, runId = REVIEWED_RUN): Promise<void> {
  const { stdout } = await execFile('git', ['rev-parse', `dispatch/${workItem}`], { cwd: dir });
  const evPath = evidencePath(dir, handoffId, runId);
  await mkdir(join(evPath, '..'), { recursive: true });
  const loaded = await loadValidationRegistry(dir);
  const registryFingerprint = validationRegistryFingerprint(loaded.ok ? loaded.data : null);
  await writeFile(
    evPath,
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
    }),
  );
}

async function writeDeliveredRun(dir: string, handoffId: string, workItem: string): Promise<void> {
  const stateDir = join(dir, '.agent-runs', 'runs', handoffId, REVIEWED_RUN);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ schema_version: 2, outcome: 'delivered', branch: `dispatch/${workItem}`, completed_at: '2026-11-09T00:00:01.000Z' }),
  );
}

async function createDeliveryBranch(
  dir: string,
  handoffId: string,
  workItem: string,
  files: Record<string, string> = { 'delivered-file.ts': 'export const x = 1;\n' },
  startPoint?: string,
): Promise<void> {
  const branchName = `dispatch/${workItem}`;
  const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  const baseBranch = stdout.trim();
  await execFile('git', ['checkout', '-b', branchName, ...(startPoint !== undefined ? [startPoint] : [])], { cwd: dir });
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, relPath, '..'), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', `dispatch: ${handoffId}`], { cwd: dir });
  const deliverySha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await execFile('git', ['checkout', baseBranch], { cwd: dir });
  const handoffsDir = join(dir, 'wiki', 'handoffs');
  for (const file of await readdir(handoffsDir)) {
    const fileContent = await readFile(join(handoffsDir, file), 'utf8');
    if (fileContent.includes(`base_ref: ${branchName}\n`) && fileContent.includes(REVIEWED_SHA_STAMP)) {
      await writeFile(join(handoffsDir, file), fileContent.replace(REVIEWED_SHA_STAMP, deliverySha));
    }
  }
  if ((await execFile('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim() !== '') {
    await execFile('git', ['commit', '-a', '-m', `derive-review stamps for ${handoffId}`], { cwd: dir });
  }
  await writeDeliveredRun(dir, handoffId, workItem);
  await writeEvidence(dir, handoffId, workItem);
}

function makeImplementHO(id: string, title: string, workItem: string): string {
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
    ? [
        {
          id: 'F1',
          title: 'Example finding F1',
          severity: 'high',
          blocking: true,
          affected_paths: [{ path: 'packages/dispatch-core/src/example.ts', line: 10 }],
          control_id: null,
        },
      ]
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

/** `merge-delivery` takes `work_item`, not `handoff_id`; tests resolve the work item from the fixture's own handoff file. */
async function workItemOf(dir: string, handoffId: string): Promise<string> {
  const content = await readFile(join(dir, 'wiki', 'handoffs', `${handoffId}.md`), 'utf8');
  const match = content.match(/^work_item:\s*"?([^"\n]+)"?\s*$/m);
  if (!match) throw new Error(`${handoffId}.md has no work_item field`);
  return match[1]!;
}

async function refusal(dir: string, handoffId: string, judgments?: Parameters<typeof mergeDelivery>[0]['judgments']): Promise<string> {
  const before = await headSha(dir);
  const workItem = await workItemOf(dir, handoffId);
  const result = await mergeDelivery({ dir, work_item: workItem, ...(judgments !== undefined ? { judgments } : {}) });
  if (result.ok) throw new Error('expected refusal, got ok');
  expect(result.error).toBe('ADMISSION_FAILED');
  expect(await headSha(dir)).toBe(before);
  expect(await branchExists(dir, `dispatch/${workItem}`)).toBe(true);
  return result.message;
}

/**
 * Every refusal message ends in the fixed `Pass judgments as a list of entries shaped
 * {...judgment: "fix" | "dismiss" | "defer"...}` boilerplate, which always names `defer` as
 * one of the three enum values — that's the shape, not a remedy. The remedy itself is the
 * clause before it; this strips the boilerplate so `defer`-as-remedy is checked, not the enum.
 */
function remedyOnly(message: string): string {
  const cut = message.indexOf('. Pass judgments as a list of entries shaped');
  return cut === -1 ? message : message.slice(0, cut);
}

let repoDir: string;

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'kb-finding-judgment-pointers-'));
  await initRepo(repoDir);
});

afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('merge-delivery refusal remedies: no remedy offers defer for a finding judged fix', () => {
  // Why: a finding with a failing case or a quoted rule gets `fix` or `dismiss`, never `defer`
  // (the judgment rule in the orchestrator role); a refusal that tells the orchestrator to
  // judge the same finding `defer` instead would reopen the escape that rule closes.
  it('names no defer when no delivery follows the review', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: Implement thing', 'dispatch/WK-0001', 'WK-0001'),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
      },
      'add implement + review HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', 'WK-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'fix' }]);
    expect(message).toContain('dispatch with work_item, slice and fixup_context, then merge-delivery with work_item');
    expect(message).toContain('judge it dismiss only when a read of the code refutes it, with that read as the reason');
    expect(remedyOnly(message)).not.toContain('defer');
  });

  // Why: same rule as above — a review with no `reviewed_sha` stamp cannot back a `fix`, and
  // the remedy must not offer `defer` as an alternative to `dismiss`.
  it('names no defer when the review carries no reviewed_sha stamp', async () => {
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review', 'dispatch/WK-0001', 'WK-0001', REVIEWED_RUN, null),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', 'WK-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ finding: 'F1', judgment: 'fix' }]);
    // A review with no reviewed_sha counts for no chain, so it never reaches the
    // judgment remedy at all — the refusal is "no governing review found", which names no finding
    // and so names no defer either.
    expect(message).toContain('No code_review HO found whose reviewed_sha is a commit of HEAD..dispatch/WK-0001');
    expect(remedyOnly(message)).not.toContain('defer');
  });

  // Why: same rule again — a review whose sha fell off the branch (reset or delivered again)
  // cannot back a `fix` either, and the remedy must not offer `defer`.
  it('names no defer when the review\'s reviewed_sha is not part of the branch', async () => {
    const stray = (await execFile('git', ['commit-tree', 'HEAD^{tree}', '-m', 'a commit of another history'], { cwd: repoDir })).stdout.trim();
    await writeAndCommit(
      repoDir,
      {
        'wiki/handoffs/HO-0001.md': makeImplementHO('HO-0001', 'Implement thing', 'WK-0001'),
        'wiki/handoffs/HO-0002.md': makeReviewHO('HO-0002', 'Code review: reset branch', 'dispatch/WK-0001', 'WK-0001', REVIEWED_RUN, stray),
        'wiki/handoffs/HO-0002.response.md': makeReviewResponse('changes_requested', 'HO-0001', true),
        'wiki/handoffs/HO-0003.md': makeReviewHO('HO-0003', 'Code review: head', 'dispatch/WK-0001', 'WK-0001'),
        'wiki/handoffs/HO-0003.response.md': makeReviewResponse('no_findings', 'HO-0001', false),
      },
      'add HOs',
    );
    await createDeliveryBranch(repoDir, 'HO-0001', 'WK-0001');
    const message = await refusal(repoDir, 'HO-0001', [{ review: 'HO-0002', finding: 'F1', judgment: 'fix' }]);
    // HO-0002's reviewed_sha is not a commit of the chain, so it counts for no chain
    // and never reaches the judgment remedy — the judgment names an unknown review instead, which
    // names no defer either.
    expect(message).toContain('judgment for HO-0002/F1 names an unknown review: no findings to judge in HO-0002');
    expect(remedyOnly(message)).not.toContain('defer');
  });
});
