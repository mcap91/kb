/**
 * `dispatch` with `resume: true`: turns a work item's chain-end delivery back into kept work,
 * one commit U carrying the replaced delivery T's own tree and parent, so the call that follows
 * resumes it through the existing unfinished-tail path (work-item-chain.ts) exactly as a stopped
 * run's own kept commit would. `reopenChainEnd` writes U and moves `dispatch/<work item>` onto
 * it; `undoReopen` moves the ref back when a refusal follows before a controller is spawned.
 * Neither function ever deletes a commit or throws: T keeps no ref once U replaces it at the tip,
 * but its tree and parent are U's own, so no byte of the work is lost, and T's handoff file, run
 * directory, response doc and host validation evidence are untouched either way.
 */
import { execFile as execFileCb } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { DELIVERY_IDENTITY_ENV, frozenGitArgs } from './delivery.js';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { acquireLock, releaseLockIfOwned } from './file-lock.js';
import { parseHandoff } from './ho.js';
import { findActiveWorkItemRun, findWorkItemChainHead } from './work-item-chain.js';

const execFile = promisify(execFileCb);

export interface ReopenChainEndOpts {
  dir: string;
  work_item: string;
  /** The slice row id this dispatch call is for. */
  slice: string;
  /** `true` for a fix-up dispatch (`fixup_context` given), `false` for a plain slice build. */
  fixupGiven: boolean;
  /** The start lock's own stale-takeover bound -- the same value the caller's own start-lock use passes. */
  staleMs: number;
}

/** The delivery a reopen replaced with a kept commit, and the kept commit itself. */
export interface ReopenedDelivery {
  /** T's own handoff id -- the delivery this reopen replaced. */
  handoff: string;
  /** T's own sha -- the delivery commit this reopen replaced. */
  sha: string;
  /** U's own sha -- the kept commit now at the tip, carrying T's own tree and parent. */
  kept: string;
}

/** `"fix-up"` or `"slice"`, for a message -- mirrors work-item-chain.ts's own private `kindLabel`. */
function kindLabel(fixup: boolean): string {
  return fixup ? 'fix-up' : 'slice';
}

/**
 * Turns the work item's chain-end delivery back into kept work: one commit U, carrying the
 * replaced delivery T's own tree and parent, with the subject `unfinished: <T's handoff id>`,
 * landed by compare-and-swap onto `dispatch/<work item>` in place of T. Takes the work item's
 * start lock under the label `resume` (the same lock path `abandon-delivery` and the ordinary
 * start gate use), refuses `ACTIVE_RUN_EXISTS` when it is held or when an implement run of the
 * work item is active, and releases it before returning on every path.
 *
 * Refuses `SLICE_NOT_READY` with `detail.reason` `nothing_to_resume` when: the work item has no
 * unmerged branch; the branch's tip is itself a kept commit (`deliverySha !== sha` -- a stopped
 * run's own tail, which already resumes without `resume: true`); or the tip's own delivery is of
 * another slice or kind than this call (naming that delivery's handoff, slice and kind). Every
 * refusal here changes nothing on the branch.
 */
export async function reopenChainEnd(opts: ReopenChainEndOpts): Promise<DispatchResult<ReopenedDelivery>> {
  const { work_item: workItem, slice, fixupGiven } = opts;
  const dir = resolve(opts.dir);
  const branch = `dispatch/${workItem}`;

  const locksDir = join(dir, '.agent-runs', 'locks');
  try {
    await mkdir(locksDir, { recursive: true });
  } catch (err) {
    return fail('BACKGROUND_LAUNCH_FAILED', `Failed to prepare the start-lock folder ${locksDir}.`, err);
  }
  const lockPath = join(locksDir, `start-${workItem}.lock`);
  const lockResult = await acquireLock(lockPath, opts.staleMs, 'resume');
  if (!lockResult.acquired) {
    const holder = lockResult.heldByLabel ?? 'another handoff';
    return fail(
      'ACTIVE_RUN_EXISTS',
      `A start, a kept-clone recovery or a resume of ${workItem} is in progress (${holder}); wait for it, then dispatch again.`,
      { workItem, holderHandoffId: lockResult.heldByLabel, holderPid: lockResult.heldByPid },
    );
  }

  try {
    const activeRun = await findActiveWorkItemRun(dir, workItem);
    if (!activeRun.ok) return activeRun;
    if (activeRun.data !== null) {
      return fail(
        'ACTIVE_RUN_EXISTS',
        `${activeRun.data.hoId} (run ${activeRun.data.runId}) is an active implement run of ${workItem}; wait for it to ` +
          'finish or stop it with stop-run, then dispatch again.',
        { handoffId: activeRun.data.hoId, runId: activeRun.data.runId },
      );
    }

    const head = await findWorkItemChainHead(dir, workItem);
    if (!head.ok) return head;
    if (head.data === null) {
      return fail(
        'SLICE_NOT_READY',
        `${workItem} has no unmerged branch; resume: true has nothing to reopen.`,
        { reason: 'nothing_to_resume' },
      );
    }

    if (head.data.deliverySha !== head.data.sha) {
      return fail(
        'SLICE_NOT_READY',
        `${branch} already ends in unfinished work; resume: true has nothing to reopen. Next step: dispatch slice ` +
          `${slice} again without resume; it already resumes the kept work.`,
        { reason: 'nothing_to_resume' },
      );
    }

    const hoId = head.data.hoId!;
    const sha = head.data.sha;
    const parsed = await parseHandoff(join(dir, 'wiki', 'handoffs', `${hoId}.md`));
    if (!parsed.ok) {
      return fail(
        'BAD_RECORD',
        `${branch}'s chain end names ${hoId}, whose handoff could not be parsed: ${parsed.message}`,
      );
    }
    const deliveredSlice = parsed.data.slice ?? '';
    const deliveredFixup = (parsed.data.fixup_context ?? '').trim() !== '';
    if (deliveredSlice !== slice || deliveredFixup !== fixupGiven) {
      return fail(
        'SLICE_NOT_READY',
        `${branch}'s chain end is ${hoId}, delivering slice ${deliveredSlice || '(none)'} (${kindLabel(deliveredFixup)}), ` +
          `not slice ${slice} (${kindLabel(fixupGiven)}). Next step: only the chain end can be resumed, and a change to ` +
          'an earlier slice is a fix-up of the chain end.',
        { reason: 'nothing_to_resume', handoff: hoId, slice: deliveredSlice, kind: deliveredFixup ? 'fixup' : 'slice' },
      );
    }

    let parentSha: string;
    let tree: string;
    try {
      const parentOut = await execFile('git', ['rev-parse', `${sha}^`], { cwd: dir });
      parentSha = parentOut.stdout.trim();
      const treeOut = await execFile('git', ['rev-parse', `${sha}^{tree}`], { cwd: dir });
      tree = treeOut.stdout.trim();
    } catch (err) {
      return fail('LOOKUP_FAILED', `Failed to resolve ${sha}'s parent and tree in ${dir}.`, err);
    }

    let keptSha: string;
    try {
      const { stdout } = await execFile(
        'git',
        [...frozenGitArgs(), 'commit-tree', tree, '-p', parentSha, '-m', `unfinished: ${hoId}`],
        { cwd: dir, env: { ...process.env, ...DELIVERY_IDENTITY_ENV } },
      );
      keptSha = stdout.trim();
    } catch (err) {
      return fail('FILE_WRITE_ERROR', `Failed to write the reopen's kept commit for ${hoId} in ${dir}.`, err);
    }

    try {
      await execFile('git', ['update-ref', `refs/heads/${branch}`, keptSha, sha], { cwd: dir });
    } catch (err) {
      return fail(
        'SLICE_NOT_READY',
        `${branch} moved past ${sha} before the reopen could land. Next step: call dispatch again.`,
        { reason: 'not_on_chain_end', base_ref: branch },
      );
    }

    return ok({ handoff: hoId, sha, kept: keptSha });
  } finally {
    await releaseLockIfOwned(lockPath, lockResult.token);
  }
}

export interface UndoReopenOpts {
  dir: string;
  work_item: string;
  /** T's own sha -- the ref is moved back onto this. */
  reopenedSha: string;
  /** U's own sha -- the ref must still be exactly here for the undo to run. */
  keptSha: string;
  staleMs: number;
}

/**
 * Moves `dispatch/<work item>` back from U to T by compare-and-swap, undoing a `reopenChainEnd`
 * whose call went on to refuse before a controller was spawned. Takes the same start lock under
 * the same `resume` label, and checks that no implement run of the work item is active, exactly
 * as `reopenChainEnd` does. Returns `true` only when the ref actually moved back; a held lock, an
 * active run, or a tip that is no longer `keptSha` each leave the branch exactly as it was and
 * return `false`. Never throws and never returns a `DispatchResult` -- there is nothing for a
 * caller to do with a failure here beyond reporting that the reopen stays, which is the caller's
 * own job (`dispatch-background.ts`'s message/detail building).
 */
export async function undoReopen(opts: UndoReopenOpts): Promise<boolean> {
  const dir = resolve(opts.dir);
  const branch = `dispatch/${opts.work_item}`;

  const locksDir = join(dir, '.agent-runs', 'locks');
  try {
    await mkdir(locksDir, { recursive: true });
  } catch {
    return false;
  }
  const lockPath = join(locksDir, `start-${opts.work_item}.lock`);
  const lockResult = await acquireLock(lockPath, opts.staleMs, 'resume');
  if (!lockResult.acquired) return false;

  try {
    const activeRun = await findActiveWorkItemRun(dir, opts.work_item);
    if (!activeRun.ok || activeRun.data !== null) return false;

    try {
      await execFile('git', ['update-ref', `refs/heads/${branch}`, opts.reopenedSha, opts.keptSha], { cwd: dir });
    } catch {
      return false;
    }
    return true;
  } finally {
    await releaseLockIfOwned(lockPath, lockResult.token);
  }
}

/** The "was undone" / "stays" sentence `dispatch-background.ts` appends to a refusal's message after a reopen. */
export function reopenOutcomeSentence(opts: {
  workItem: string;
  slice: string;
  reopened: ReopenedDelivery;
  undone: boolean;
}): string {
  const { workItem, slice, reopened, undone } = opts;
  if (undone) {
    return ` The reopen of ${reopened.handoff} was undone: dispatch/${workItem} ends in ${reopened.sha} again.`;
  }
  return (
    ` The reopen of ${reopened.handoff} stays: dispatch/${workItem} ended in its kept commit ${reopened.kept} after ` +
    `the reopen; check status for a run of ${workItem}, then dispatch slice ${slice} again without resume to resume ` +
    'the kept work, or drop it with abandon-delivery.'
  );
}

/**
 * The `detail.reopen` fact a decorated refusal carries: T's handoff id, T's sha, U's sha, and
 * whether the undo ran.
 */
export function reopenDetail(reopened: ReopenedDelivery, undone: boolean): { handoff: string; sha: string; kept: string; undone: boolean } {
  return { handoff: reopened.handoff, sha: reopened.sha, kept: reopened.kept, undone };
}

/**
 * Decorates a refusal that followed a reopen with the "was undone"/"stays" sentence
 * (`reopenOutcomeSentence`) and `detail.reopen` (`reopenDetail`): the one place both are merged
 * onto a `DispatchResult` failure, called for every refusal `dispatch` gives after a
 * `reopenChainEnd` call, whether or not `undoReopen` actually ran. A refusal whose own `detail` is
 * not a plain object is wrapped as `{ cause: <that detail>, reopen }` rather than spread; a
 * successful result is returned unchanged.
 */
export function attachReopenOutcome<T>(
  result: DispatchResult<T>,
  opts: { workItem: string; slice: string; reopened: ReopenedDelivery; undone: boolean },
): DispatchResult<T> {
  if (result.ok) return result;
  const sentence = reopenOutcomeSentence(opts);
  const reopen = reopenDetail(opts.reopened, opts.undone);
  const existing = result.detail;
  const detail =
    existing !== undefined && existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>), reopen }
      : { cause: existing, reopen };
  return fail(result.error, `${result.message}${sentence}`, detail);
}
