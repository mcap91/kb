/**
 * `abandonDelivery`: moves an unmerged implement delivery branch
 * (`dispatch/<id>`) out of its work item's chain by renaming it to
 * `abandoned/<id>/<sha>`, never deleting a commit. Used when a work item has two
 * unmerged chain ends (`findWorkItemChainHead`'s `two_chain_heads` refusal names
 * this tool as the way out) or a chain is simply given up. Never throws.
 */
import { execFile as execFileCb } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { checkActiveRunExists } from './dispatch-background.js';
import { parseHandoff } from './ho.js';
import { findActiveWorkItemRun } from './work-item-chain.js';

const execFile = promisify(execFileCb);

const HANDOFF_ID = /^HO-\d{4,}$/;
const DISPATCH_BRANCH = /^dispatch\/(HO-\d{4,})$/;

export interface AbandonDeliveryOpts {
  dir: string;
  handoff_id: string;
}

export interface AbandonDeliveryResult {
  handoff_id: string;
  from: string;
  to: string;
  sha: string;
}

function describeGitError(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | undefined)?.stderr;
  if (typeof stderr === 'string' && stderr.trim() !== '') return stderr.trim();
  if (stderr instanceof Buffer) return stderr.toString('utf-8').trim();
  return err instanceof Error ? err.message : String(err);
}

/** `true` when `refs/heads/<branch>` exists as a commit; a non-"not found" git failure is `LOOKUP_FAILED`. */
async function branchSha(dir: string, branch: string): Promise<DispatchResult<string | null>> {
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd: dir });
    return ok(stdout.trim());
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 1) return ok(null);
    return fail('LOOKUP_FAILED', `Failed to check whether ${branch} exists in ${dir}.`, err);
  }
}

/** `true` when `sha` is an ancestor of (or equal to) `HEAD` — i.e. already merged. */
async function isMergedIntoHead(dir: string, sha: string): Promise<DispatchResult<boolean>> {
  try {
    await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: dir });
    return ok(true);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 1) return ok(false);
    return fail('LOOKUP_FAILED', `Failed to check whether ${sha} is merged into HEAD in ${dir}.`, err);
  }
}

/**
 * Every other unmerged `dispatch/HO-NNNN` branch (excluding `excludeHoId`) whose handoff
 * parses, is `mode: implement`, and names `workItem` as its `work_item`, that contains `sha` —
 * i.e. abandoning `excludeHoId`'s branch first would still leave `sha` reachable from one
 * of these. The chain end, when a true chain exists, is always among them (ancestry is
 * transitive), satisfying the "name the chain end among them" requirement without a
 * separate head lookup.
 */
async function findContainingChainBranches(
  dir: string,
  workItem: string,
  excludeHoId: string,
  sha: string,
): Promise<DispatchResult<string[]>> {
  let listed: string;
  try {
    const { stdout } = await execFile(
      'git',
      ['for-each-ref', '--format=%(refname:short) %(objectname)', '--no-merged=HEAD', 'refs/heads/dispatch/'],
      { cwd: dir },
    );
    listed = stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to list unmerged dispatch/ branches in ${dir}.`, err);
  }

  const containing: string[] = [];
  for (const line of listed.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)) {
    const [branch, otherSha] = line.split(' ');
    if (branch === undefined || otherSha === undefined) continue;
    const match = DISPATCH_BRANCH.exec(branch);
    if (!match) continue;
    const hoId = match[1]!;
    if (hoId === excludeHoId) continue;

    const parsed = await parseHandoff(join(dir, 'wiki', 'handoffs', `${hoId}.md`));
    if (!parsed.ok) continue;
    if (parsed.data.mode !== 'implement') continue;
    if (parsed.data.work_item !== workItem) continue;

    try {
      await execFile('git', ['merge-base', '--is-ancestor', sha, otherSha], { cwd: dir });
      containing.push(branch);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 1) continue;
      return fail('LOOKUP_FAILED', `Failed to compare ${sha} with ${branch} (${otherSha}) in ${dir}.`, err);
    }
  }
  return ok(containing);
}

/**
 * Moves an unmerged implement delivery branch out of its work item's chain: renames
 * `dispatch/<id>` to `abandoned/<id>/<full commit sha>`, so a handoff abandoned again
 * after a new delivery never collides. Refuses a merged branch, a branch still inside a
 * chain (another unmerged implement branch of the work item contains its commit), and
 * any active implement run of the work item. No commit becomes unreachable. Never throws.
 */
export async function abandonDelivery(opts: AbandonDeliveryOpts): Promise<DispatchResult<AbandonDeliveryResult>> {
  const { handoff_id } = opts;
  const dir = resolve(opts.dir);

  if (!HANDOFF_ID.test(handoff_id)) {
    return fail('MISSING_FIELD', `handoff_id must match /^HO-\\d{4,}$/; got: ${handoff_id}`);
  }

  const handoffPath = join(dir, 'wiki', 'handoffs', `${handoff_id}.md`);
  const parsed = await parseHandoff(handoffPath);
  if (!parsed.ok) {
    return fail('BAD_RECORD', `wiki/handoffs/${handoff_id}.md could not be parsed: ${parsed.message}`, parsed);
  }
  const handoff = parsed.data;
  if (handoff.mode !== 'implement') {
    return fail(
      'BAD_RECORD',
      `${handoff_id} is mode=${handoff.mode}; abandon-delivery only abandons an unmerged implement delivery.`,
    );
  }

  const branch = `dispatch/${handoff_id}`;
  const shaResult = await branchSha(dir, branch);
  if (!shaResult.ok) return shaResult;
  if (shaResult.data === null) {
    return fail('BAD_RECORD', `Branch ${branch} does not exist in ${dir}.`);
  }
  const sha = shaResult.data;

  const mergedCheck = await isMergedIntoHead(dir, sha);
  if (!mergedCheck.ok) return mergedCheck;
  if (mergedCheck.data) {
    return fail('BAD_RECORD', `${branch} is merged into HEAD; there is nothing to abandon.`);
  }

  if (handoff.work_item) {
    const activeRun = await findActiveWorkItemRun(dir, handoff.work_item);
    if (!activeRun.ok) return activeRun;
    if (activeRun.data !== null) {
      return fail(
        'ACTIVE_RUN_EXISTS',
        `${activeRun.data.hoId} (run ${activeRun.data.runId}) is an active implement run of ${handoff.work_item}; a running ` +
          `fix-up built on ${branch} would bring its commits back. Wait for it to finish or stop it with stop-run, then ` +
          'abandon-delivery again.',
        { handoffId: activeRun.data.hoId, runId: activeRun.data.runId },
      );
    }
  } else {
    const activeCheck = await checkActiveRunExists(dir, handoff_id);
    if (!activeCheck.ok) return activeCheck;
  }

  if (handoff.work_item) {
    const containing = await findContainingChainBranches(dir, handoff.work_item, handoff_id, sha);
    if (!containing.ok) return containing;
    if (containing.data.length > 0) {
      return fail(
        'BAD_RECORD',
        `${branch}'s commit is still reachable from ${containing.data.join(', ')}; abandoning ${branch} would leave its ` +
          'commits in the chain. Abandon the chain end first, one end at a time.',
        { branches: containing.data },
      );
    }
  }

  const newBranch = `abandoned/${handoff_id}/${sha}`;
  const existing = await branchSha(dir, newBranch);
  if (!existing.ok) return existing;

  if (existing.data !== null) {
    try {
      await execFile('git', ['update-ref', '-d', `refs/heads/${branch}`], { cwd: dir });
    } catch (err) {
      return fail('FILE_WRITE_ERROR', `Failed to delete ${branch} in ${dir}: ${describeGitError(err)}`, err);
    }
  } else {
    try {
      await execFile('git', ['branch', '-m', branch, newBranch], { cwd: dir });
    } catch (err) {
      return fail('FILE_WRITE_ERROR', `Failed to rename ${branch} to ${newBranch} in ${dir}: ${describeGitError(err)}`, err);
    }
  }

  return ok({ handoff_id, from: branch, to: newBranch, sha });
}
