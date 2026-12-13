/**
 * A delivered chain head for `create-handoff`'s slice-chaining tests: a `dispatch/<hoId>`
 * branch one commit ahead of `fromRef`, its handoff committed live on the current branch
 * (`mode: implement`, the given `work_item`/`slice`), a delivered run record, and — unless
 * asked for `storedEvidence: 'none'` — a validation evidence file for that run, stamped
 * with the branch commit's sha.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { validationEvidencePath, type ValidationEvidence } from '../../packages/dispatch-core/src/host-validation.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

export interface DeliveredHeadOpts {
  dir: string;
  hoId: string;
  workItem: string;
  slice: string;
  /** Ref the new delivery commit is cut from (e.g. an earlier delivered head, for a chain of two or more). Default 'HEAD'. */
  fromRef?: string;
  /** Extra files the delivery commit holds, relative-path -> content. A delivery marker is always included. */
  files?: Record<string, string>;
  /** Whether a delivered run record exists at all. Default true. */
  hasDeliveredRun?: boolean;
  /** Stored validation evidence for the head commit. Default 'pass'. */
  storedEvidence?: 'pass' | 'fail' | 'none';
  /** Run id to record the delivery under. Default one derived from hoId. */
  runId?: string;
  /** Extra handoff frontmatter fields (e.g. fixup_context) written verbatim. */
  handoffExtra?: Record<string, string>;
}

export interface DeliveredHead {
  hoId: string;
  branch: string;
  sha: string;
  runId: string;
  evidencePath: string | undefined;
}

function runIdFor(hoId: string): string {
  // A fixed, valid-shaped RUN-<uuid> per hoId, so repeat calls in one test are stable.
  const hex = hoId.replace(/\D/g, '').padStart(8, '0').slice(0, 8);
  return `RUN-${hex}-0000-4000-8000-000000000000`;
}

function handoffMarkdown(opts: DeliveredHeadOpts): string {
  const extra = Object.entries(opts.handoffExtra ?? {})
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n');
  return [
    '---',
    `id: ${opts.hoId}`,
    `title: "Delivered head fixture ${opts.hoId}"`,
    'mode: implement',
    'write_scope: []',
    'base_ref: null',
    'web: false',
    'credentials: []',
    'read_first: []',
    `work_item: ${opts.workItem}`,
    `slice: ${opts.slice}`,
    'acceptance:',
    '  - "AC-1: placeholder"',
    'validation: ["true"]',
    'status: draft',
    ...(extra ? [extra] : []),
    '---',
    '',
    `# ${opts.hoId}: Delivered head fixture`,
    '',
    'Placeholder body.',
    '',
  ].join('\n');
}

/** Write and commit `wiki/handoffs/<hoId>.md` on the current branch (live, not on the dispatch/ branch). */
async function commitHandoffOnCurrentBranch(opts: DeliveredHeadOpts): Promise<void> {
  const path = join(opts.dir, 'wiki', 'handoffs', `${opts.hoId}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, handoffMarkdown(opts), 'utf-8');
  git(opts.dir, 'add', path);
  git(opts.dir, 'commit', '-q', '-m', `author ${opts.hoId}`);
}

/**
 * Cut `dispatch/<hoId>` one commit ahead of `fromRef`, subject `dispatch: <hoId>` (required by
 * `walkChain`). Adds only the delivery's own files, never `-A`: other fixture state (the work
 * item, a registered validation command) is often still uncommitted on `fromRef` at this point,
 * and sweeping it into this branch's commit would make git delete it from the working tree on
 * the checkout back below (tracked here, absent from the branch we return to).
 */
function deliverChainCommit(opts: DeliveredHeadOpts): string {
  const { dir, hoId } = opts;
  const branch = `dispatch/${hoId}`;
  const fromRef = opts.fromRef ?? 'HEAD';
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(dir, 'checkout', '-q', '-b', branch, fromRef);
  const files = opts.files ?? { [`${hoId}.delivered`]: 'delivered\n' };
  const relPaths = Object.entries(files).map(([rel, text]) => {
    writeFileSync(join(dir, rel), text);
    return rel;
  });
  git(dir, 'add', ...relPaths);
  git(dir, 'commit', '-q', '-m', `dispatch: ${hoId}`);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

async function writeDeliveredRunState(dir: string, hoId: string, runId: string, branch: string): Promise<void> {
  const runDir = join(dir, '.agent-runs', 'runs', hoId, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'state.json'),
    `${JSON.stringify(
      {
        schema_version: 2,
        run_id: runId,
        handoff_id: hoId,
        status: 'delivered',
        outcome: 'delivered',
        branch,
        completed_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf-8',
  );
}

async function writeStoredEvidence(
  dir: string,
  hoId: string,
  runId: string,
  branch: string,
  sha: string,
  outcome: 'pass' | 'fail',
): Promise<string> {
  const pathResult = validationEvidencePath(dir, hoId, runId);
  if (!pathResult.ok) throw new Error(pathResult.message);
  const evidence: ValidationEvidence = {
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
    outcome,
  };
  await mkdir(dirname(pathResult.data), { recursive: true });
  await writeFile(pathResult.data, `${JSON.stringify(evidence, null, 2)}\n`, 'utf-8');
  return pathResult.data;
}

/** Build a delivered chain head of `opts.workItem`/`opts.slice` for create-handoff's chaining tests. */
export async function makeDeliveredHead(opts: DeliveredHeadOpts): Promise<DeliveredHead> {
  await commitHandoffOnCurrentBranch(opts);
  const sha = deliverChainCommit(opts);
  const runId = opts.runId ?? runIdFor(opts.hoId);
  const branch = `dispatch/${opts.hoId}`;

  if (opts.hasDeliveredRun !== false) {
    await writeDeliveredRunState(opts.dir, opts.hoId, runId, branch);
  }

  let evidencePath: string | undefined;
  const storedEvidence = opts.storedEvidence ?? 'pass';
  if (storedEvidence !== 'none') {
    evidencePath = await writeStoredEvidence(opts.dir, opts.hoId, runId, branch, sha, storedEvidence);
  }

  return { hoId: opts.hoId, branch, sha, runId, evidencePath };
}
