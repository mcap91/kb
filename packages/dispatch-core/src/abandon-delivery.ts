/**
 * `abandonDelivery`: moves a work item's unmerged dispatch branch
 * (`dispatch/<work item>`) out of its chain by renaming it to
 * `abandoned/<work item>/<sha>`, never deleting a commit. Used when a chain
 * no longer merges with `HEAD` (`refuseConflictsWithHead`'s `conflicts_with_head`
 * refusal names this tool as the way out) or a chain is simply given up. Never throws.
 */
import { execFile as execFileCb } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { findActiveWorkItemRun } from './work-item-chain.js';

const execFile = promisify(execFileCb);

export interface AbandonDeliveryOpts {
  dir: string;
  work_item: string;
}

export interface AbandonDeliveryResult {
  work_item: string;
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
 * Moves a work item's unmerged dispatch branch out of its chain: renames
 * `dispatch/<work item>` to `abandoned/<work item>/<full commit sha>`, so a work item
 * abandoned again after a new delivery never collides. Refuses a missing branch, a
 * merged branch, and any active implement run of the work item. No commit becomes
 * unreachable. Never throws.
 */
export async function abandonDelivery(opts: AbandonDeliveryOpts): Promise<DispatchResult<AbandonDeliveryResult>> {
  const { work_item } = opts;
  const dir = resolve(opts.dir);

  if (!/^WK-\d{4}$/.test(work_item)) {
    return fail('MISSING_FIELD', `work_item must match /^WK-\\d{4}$/; got: ${work_item}`);
  }

  const branch = `dispatch/${work_item}`;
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

  const activeRun = await findActiveWorkItemRun(dir, work_item);
  if (!activeRun.ok) return activeRun;
  if (activeRun.data !== null) {
    return fail(
      'ACTIVE_RUN_EXISTS',
      `${activeRun.data.hoId} (run ${activeRun.data.runId}) is an active implement run of ${work_item}; a running ` +
        `fix-up built on ${branch} would bring its commits back. Wait for it to finish or stop it with stop-run, then ` +
        'abandon-delivery again.',
      { handoffId: activeRun.data.hoId, runId: activeRun.data.runId },
    );
  }

  const newBranch = `abandoned/${work_item}/${sha}`;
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

  return ok({ work_item, from: branch, to: newBranch, sha });
}
