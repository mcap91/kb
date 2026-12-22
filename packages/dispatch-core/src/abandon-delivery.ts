/**
 * `abandonDelivery`: the operator's way out of kept work stuck on a work item's branch
 * (`dispatch/<work item>`). By default drops only its unfinished tail -- the `unfinished:`
 * commits a stopped run left at the tip -- moving the branch back to its newest delivery and
 * keeping the dropped commits reachable as `abandoned/<work item>/<sha>`; the work item's
 * delivered slices stay in place. `whole_branch: true` gives up the whole branch instead,
 * delivered slices included, the way this tool always worked before kept work landed on one
 * branch per work item. Never deletes a commit, never throws.
 */
import { readFile } from 'node:fs/promises';
import { execFile as execFileCb } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { listKeptCloneCandidates } from './dispatch-background.js';
import { acquireLock, releaseLockIfOwned } from './file-lock.js';
import { writeJsonAtomic } from './run-state.js';
import { findActiveWorkItemRun, peekUnfinishedTail, walkChain } from './work-item-chain.js';

const execFile = promisify(execFileCb);

/** How long an `abandon-delivery`'s own start-lock hold may go unrefreshed before a later caller may take it over as stale. */
const ABANDON_LOCK_STALE_MS = 30_000;

export interface AbandonDeliveryOpts {
  dir: string;
  work_item: string;
  /** Give up the whole branch, delivered slices included, rather than only its unfinished tail. On the operator's ruling. */
  whole_branch?: boolean;
}

export interface AbandonDeliveryResult {
  work_item: string;
  /** The branch this call acted on: always `dispatch/<work item>`. */
  from: string;
  /** The `abandoned/<work item>/<sha>` ref now holding the dropped commits. */
  to: string;
  /** The sha of the dropped tip -- what `to`'s own suffix names. */
  sha: string;
  /** `true` when the whole branch was renamed away (no delivery survives on it); `false` when only its unfinished tail was dropped and `dispatch/<work item>` still exists, moved back to its newest delivery. */
  wholeBranchGivenUp: boolean;
  /** Every kept clone of this work item whose `state.json` this call marked `kept_clone_abandoned` -- its directory, not deleted. Empty when there was none. */
  keptClonesDropped: string[];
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

/** `true` when `sha` is an ancestor of (or equal to) `HEAD` -- i.e. already merged. */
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
 * Every kept clone of `workItem` still on disk (`listKeptCloneCandidates`, scanned without regard
 * to slice or kind -- every run of the work item, not only the one this dispatch would resume)
 * gets `kept_clone_abandoned: <abandonedRef>` merged onto its own `state.json`; nothing is
 * deleted. Returns the clone paths marked. An unreadable or unwritable candidate is left alone
 * and simply not named.
 */
async function markKeptClonesAbandoned(repoRoot: string, workItem: string, abandonedRef: string): Promise<string[]> {
  const candidates = await listKeptCloneCandidates(repoRoot, workItem, '', true);
  const dropped: string[] = [];
  for (const candidate of candidates) {
    let state: Record<string, unknown>;
    try {
      state = JSON.parse(await readFile(candidate.statePath, 'utf-8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    try {
      await writeJsonAtomic(candidate.statePath, { ...state, kept_clone_abandoned: abandonedRef });
    } catch {
      continue;
    }
    dropped.push(candidate.clonePath);
  }
  return dropped;
}

/** Creates `refs/heads/<newBranch>` at `sha` unless it already exists (idempotent: its own name already encodes `sha`). */
async function ensureAbandonedRef(dir: string, newBranch: string, sha: string): Promise<DispatchResult<null>> {
  const existing = await branchSha(dir, newBranch);
  if (!existing.ok) return existing;
  if (existing.data !== null) return ok(null);
  try {
    await execFile('git', ['update-ref', `refs/heads/${newBranch}`, sha], { cwd: dir });
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to create ${newBranch} in ${dir}: ${describeGitError(err)}`, err);
  }
  return ok(null);
}

export async function abandonDelivery(opts: AbandonDeliveryOpts): Promise<DispatchResult<AbandonDeliveryResult>> {
  const { work_item } = opts;
  const dir = resolve(opts.dir);
  const wholeBranch = opts.whole_branch === true;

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

  const locksDir = join(dir, '.agent-runs', 'locks');
  try {
    await mkdir(locksDir, { recursive: true });
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to prepare the start-lock folder ${locksDir}.`, err);
  }
  const lockPath = join(locksDir, `start-${work_item}.lock`);
  const lockResult = await acquireLock(lockPath, ABANDON_LOCK_STALE_MS, 'abandon');
  if (!lockResult.acquired) {
    const holder = lockResult.heldByLabel ?? 'another handoff';
    return fail(
      'ACTIVE_RUN_EXISTS',
      `A start or a kept-clone recovery of ${work_item} is in progress (${holder}); wait for it, then abandon-delivery again.`,
      { reason: 'start_lock_held', workItem: work_item, holderHandoffId: lockResult.heldByLabel, holderPid: lockResult.heldByPid },
    );
  }

  try {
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

    if (!wholeBranch) {
      const tailPeek = await peekUnfinishedTail(dir, branch);
      if (!tailPeek.ok) return tailPeek;
      const { tail, keptWorkBaseSha } = tailPeek.data;

      if (tail.length === 0) {
        const chain = await walkChain(dir, branch);
        const slices = chain.ok
          ? [...new Set(chain.data.membersNewestFirst.map((member) => member.handoff.slice ?? '(none)'))]
          : [];
        return fail(
          'BAD_RECORD',
          `${branch} ends in a delivery (slice(s): ${slices.join(', ') || '(unknown)'}); there is no unfinished work ` +
            "to drop. Next step: give the whole branch up, delivered slices included, with abandon-delivery " +
            "(work_item, whole_branch: true), on the operator's ruling.",
          { reason: 'nothing_unfinished', slices },
        );
      }

      const noDeliveryOnBranch = await isMergedIntoHead(dir, keptWorkBaseSha!);
      if (!noDeliveryOnBranch.ok) return noDeliveryOnBranch;

      if (!noDeliveryOnBranch.data) {
        // A delivery sits below the tail: move the branch back to it, keeping the dropped tip
        // reachable under its own abandoned/ name.
        const newBranchSha = keptWorkBaseSha!;
        const abandonedRef = `abandoned/${work_item}/${sha}`;
        const ensured = await ensureAbandonedRef(dir, abandonedRef, sha);
        if (!ensured.ok) return ensured;
        try {
          await execFile('git', ['update-ref', `refs/heads/${branch}`, newBranchSha, sha], { cwd: dir });
        } catch (err) {
          return fail('FILE_WRITE_ERROR', `Failed to move ${branch} back to ${newBranchSha} in ${dir}: ${describeGitError(err)}`, err);
        }
        const keptClonesDropped = await markKeptClonesAbandoned(dir, work_item, abandonedRef);
        return ok({ work_item, from: branch, to: abandonedRef, sha, wholeBranchGivenUp: false, keptClonesDropped });
      }
      // Else: the whole branch is only unfinished commits -- fall through to the whole-branch rename below.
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

    const keptClonesDropped = await markKeptClonesAbandoned(dir, work_item, newBranch);
    return ok({ work_item, from: branch, to: newBranch, sha, wholeBranchGivenUp: true, keptClonesDropped });
  } finally {
    await releaseLockIfOwned(lockPath, lockResult.token);
  }
}
