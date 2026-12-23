/**
 * A work item's unmerged dispatch chain: the commits the chain walk sees, which of the
 * work item's slice rows they deliver, and the work item's one branch, `dispatch/<work item>`.
 * Moved out of deriveReview (whose chain-walk and delivered-run lookups this module also
 * carries) so createHandoff can find a work item's chain head without importing deriveReview,
 * which itself imports createHandoff.
 */
import { execFile as execFileCb } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { buildDependencyProjection, readSlices, TERMINAL_PREDECESSOR_STATUSES, type DependencyProjection, type SliceRow } from '@kb/wiki-core';

import { checkWriteScope } from './delivery.js';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { parseHandoff, type Handoff } from './ho.js';
import { isRunId } from './paths.js';
import { isRunActive } from './run-state.js';

const execFile = promisify(execFileCb);

/** The subject a delivery commit carries. */
export const DISPATCH_COMMIT_SUBJECT = /^dispatch: (HO-\d{4,})$/;

/** The subject a kept-work commit carries: a stopped run's work, not yet delivered. */
export const UNFINISHED_COMMIT_SUBJECT = /^unfinished: (HO-\d{4,})$/;

/** `slice` for an ordinary build, `fixup` when the handoff's `fixup_context` is not blank. */
export type ChainCommitKind = 'slice' | 'fixup';

/** One kept commit at the end of the branch, after its newest delivery (or, with no delivery, from the branch's base). */
export interface UnfinishedTailEntry {
  commitSha: string;
  hoId: string;
  slice: string;
  kind: ChainCommitKind;
}

function kindOf(handoff: Pick<Handoff, 'fixup_context'>): ChainCommitKind {
  return (handoff.fixup_context ?? '').trim() !== '' ? 'fixup' : 'slice';
}

/** `"fix-up"` or `"slice"`, for a message. */
function kindLabel(kind: ChainCommitKind): string {
  return kind === 'fixup' ? 'fix-up' : 'slice';
}

/** A `git merge-tree --write-tree` tree id: SHA-1 (40 hex) or SHA-256 (64 hex), lowercase. */
const TREE_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/**
 * Trial-merges `theirs` into `ours` with `git merge-tree --write-tree --no-messages --name-only -z`.
 * Writes objects to the object store only — it moves no ref and touches neither the index nor the
 * working tree. Needs git 2.38 or later. Never throws.
 *
 * Exit 0: stdout is the tree id followed by one NUL — a clean merge, `conflicts: []`. Exit 1 with a
 * tree id as the first NUL-separated record of stdout: a content conflict; `conflicts` is every later
 * non-empty record, in git's order. Anything else (exit 1 with no tree record — an unknown ref, for
 * example, which git reports with exit 1, empty stdout and a stderr message; any other exit; a signal;
 * a spawn error) is `fail('LOOKUP_FAILED', ...)` naming both revisions and git's stderr, and is never
 * read as a conflict.
 */
export async function trialMerge(
  dir: string,
  ours: string,
  theirs: string,
): Promise<DispatchResult<{ tree: string; conflicts: string[] }>> {
  const args = ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', ours, theirs];
  let stdout: string;
  let stderr: string;
  let code: number | string | undefined;
  try {
    const result = await execFile('git', args, { cwd: dir, maxBuffer: 16 * 1024 * 1024 });
    stdout = result.stdout;
    stderr = result.stderr;
    code = 0;
  } catch (err) {
    const execErr = err as { code?: number | string; stdout?: string; stderr?: string };
    stdout = execErr.stdout ?? '';
    stderr = execErr.stderr ?? '';
    code = execErr.code;
  }

  const records = stdout.split('\0').filter((record) => record.length > 0);

  if (code === 0) {
    return ok({ tree: records[0] ?? '', conflicts: [] });
  }

  if (code === 1 && records.length > 0 && TREE_ID.test(records[0]!)) {
    return ok({ tree: records[0]!, conflicts: records.slice(1) });
  }

  return fail(
    'LOOKUP_FAILED',
    `Failed to trial-merge ${theirs} into ${ours} in ${dir} ` +
      `("git ${args.join(' ')}"); exit ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}. ` +
      'A trial merge needs git 2.38 or later.',
    { ours, theirs, code, stderr },
  );
}

/**
 * Refuses when `branch` no longer merges clean with `HEAD` — the one place this message is written;
 * every caller (a later slice, a fix-up, a review, or dispatch admission of a chained handoff) uses
 * it. `label` is the caller's own short description of the step being refused (e.g. `Slice s2 of
 * <work item>`, `A fix-up of <work item>`, `A review of <handoff>`, `Handoff <handoff>`). Clean: `ok(null)`. A
 * `trialMerge` failure is returned unchanged. A conflict: `fail('SLICE_NOT_READY', ...)` with
 * `detail.reason` `conflicts_with_head`.
 */
export async function refuseConflictsWithHead(dir: string, branch: string, label: string): Promise<DispatchResult<null>> {
  const trial = await trialMerge(dir, 'HEAD', branch);
  if (!trial.ok) return trial;
  if (trial.data.conflicts.length === 0) return ok(null);

  return fail(
    'SLICE_NOT_READY',
    `${label} would be built on ${branch}, which no longer merges with HEAD: a trial merge conflicts in ` +
      `${trial.data.conflicts.join(', ')}. The chain cannot reach HEAD through merge-delivery as it stands, ` +
      'and a fix-up does not clear a conflict. Next step: stop and report to the operator. The way out through ' +
      "tools: give the branch up with abandon-delivery (work_item, whole_branch: true), on the operator's ruling, " +
      'then build its slices again from HEAD with dispatch.',
    { reason: 'conflicts_with_head', base_ref: branch, conflicts: trial.data.conflicts },
  );
}

/** One delivery commit in the reviewed chain, and the implement HO its subject names. */
export interface ChainMember {
  hoId: string;
  commitSha: string;
  parentSha: string;
  handoff: Handoff;
  /** The main commit a resolution merged (its handoff's `merge_head`, equal to its second parent); undefined for every other member. */
  mergeHead?: string;
}

/** `true` when `sha` is reachable from `HEAD` (an ancestor of it, or `HEAD` itself). A `merge-base --is-ancestor` exit other than 0 or 1 is a failure. */
async function isReachableFromHead(dir: string, sha: string): Promise<DispatchResult<boolean>> {
  try {
    await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: dir });
    return ok(true);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return ok(false);
    return fail('BAD_RECORD', `Failed to check whether ${sha} is reachable from HEAD in ${dir}.`, err);
  }
}

/**
 * Walk `HEAD..deliveryBranch` in the mother checkout — exactly the range `merge-delivery`
 * merges (`mergeDelivery` moves the current branch by fast-forward to the gated sha or to a merge
 * commit of it). Every commit must be linear (one parent — a merge commit refuses) with subject
 * `dispatch: HO-XXXX` (a delivery) or `unfinished: HO-XXXX` (a kept commit), whose named HO parses
 * from disk with `mode: implement` (the wiki layer is read live, never from the commit's own git
 * tree: a chained HO's own `.md` file is authored on the mother's current branch, never on the
 * dispatch/ branches themselves). A missing or unparseable handoff, or one that is not
 * `mode: implement`, refuses the same way for either commit kind. Any other subject refuses.
 *
 * A kept commit is never a member. The leading run of kept commits at the tip, before any
 * delivery, is the unfinished tail (`unfinishedTail`, newest first) — present with no member when
 * the whole range is kept work, and never a cause to refuse or throw on its own. A kept commit
 * that instead sits directly below a delivery, with the same slice and kind as that delivery, is
 * absorbed into it: that delivery's own `parentSha` is pushed back to cover it (and any further
 * matching kept commit below it), so the member's range starts where the kept work starts. A kept
 * commit below a delivery whose slice or kind does not match refuses `BAD_RECORD`.
 *
 * Returns members newest-first (head first, then older), the unfinished tail (newest first), and
 * `rangeBase` — the parent of the oldest commit of the whole range, kept or delivered. An empty
 * range (already merged) refuses.
 */
export async function walkChain(
  targetDir: string,
  deliveryBranch: string,
): Promise<DispatchResult<{ membersNewestFirst: ChainMember[]; unfinishedTail: UnfinishedTailEntry[]; rangeBase: string }>> {
  let rangeOut: string;
  try {
    const { stdout } = await execFile('git', ['rev-list', '--topo-order', `HEAD..${deliveryBranch}`], { cwd: targetDir });
    rangeOut = stdout;
  } catch (err) {
    return fail('BAD_RECORD', `Failed to compute the review chain range HEAD..${deliveryBranch} in ${targetDir}.`, err);
  }
  const shas = rangeOut
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (shas.length === 0) {
    return fail(
      'BAD_RECORD',
      `Range HEAD..${deliveryBranch} is empty; ${deliveryBranch} carries no commit that is not already reachable from HEAD.`,
    );
  }

  const members: ChainMember[] = [];
  const unfinishedTail: UnfinishedTailEntry[] = [];
  let nearestNewerDelivery: { slice: string; kind: ChainCommitKind } | null = null;
  let extendingMember: ChainMember | null = null;
  let rangeBase = '';

  for (const commitSha of shas) {
    let parentsLine: string;
    let subject: string;
    try {
      const parentsOut = await execFile('git', ['log', '-1', '--format=%P', commitSha], { cwd: targetDir });
      parentsLine = parentsOut.stdout.trim();
      const subjectOut = await execFile('git', ['log', '-1', '--format=%s', commitSha], { cwd: targetDir });
      subject = subjectOut.stdout.trim();
    } catch (err) {
      return fail('BAD_RECORD', `Failed to inspect commit ${commitSha} in range HEAD..${deliveryBranch}.`, err);
    }

    const parentShas = parentsLine.split(/\s+/).filter((p) => p.length > 0);
    const multiParentMessage = `Commit ${commitSha} in range HEAD..${deliveryBranch} has ${parentShas.length} parents; the chain must be a linear sequence of dispatch deliveries, not a merge commit.`;

    let parentSha: string;
    let mergeHead: string | undefined;

    if (parentShas.length === 1) {
      parentSha = parentShas[0]!;
    } else if (parentShas.length === 2) {
      // A resolution is the one two-parent commit the chain accepts: its handoff is a delivery
      // of mode=implement whose merge_head equals this commit's second parent, which must itself
      // be reachable from HEAD -- main's own content, never a chain member of its own.
      const resolutionDeliveryMatch = DISPATCH_COMMIT_SUBJECT.exec(subject);
      let isResolution = false;
      if (resolutionDeliveryMatch) {
        const resolutionParsed = await parseHandoff(join(targetDir, 'wiki', 'handoffs', `${resolutionDeliveryMatch[1]!}.md`));
        if (
          resolutionParsed.ok &&
          resolutionParsed.data.mode === 'implement' &&
          resolutionParsed.data.merge_head !== undefined &&
          resolutionParsed.data.merge_head === parentShas[1]
        ) {
          const reachable = await isReachableFromHead(targetDir, parentShas[1]!);
          if (!reachable.ok) return reachable;
          isResolution = reachable.data;
        }
      }
      if (!isResolution) return fail('BAD_RECORD', multiParentMessage);
      parentSha = parentShas[0]!;
      mergeHead = parentShas[1]!;
    } else {
      return fail('BAD_RECORD', multiParentMessage);
    }
    rangeBase = parentSha;

    const deliveryMatch = DISPATCH_COMMIT_SUBJECT.exec(subject);
    const unfinishedMatch = deliveryMatch ? null : UNFINISHED_COMMIT_SUBJECT.exec(subject);
    if (!deliveryMatch && !unfinishedMatch) {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} in range HEAD..${deliveryBranch} has subject "${subject}"; every commit in the chain must have the subject "dispatch: HO-XXXX" or "unfinished: HO-XXXX".`,
      );
    }
    const hoId = (deliveryMatch ?? unfinishedMatch)![1]!;

    const memberPath = join(targetDir, 'wiki', 'handoffs', `${hoId}.md`);
    const memberParsed = await parseHandoff(memberPath);
    if (!memberParsed.ok) {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} in range HEAD..${deliveryBranch} names ${hoId}, whose handoff could not be parsed: ${memberParsed.message}`,
      );
    }
    if (memberParsed.data.mode !== 'implement') {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} in range HEAD..${deliveryBranch} names ${hoId} (mode=${memberParsed.data.mode}); every member of the chain must be mode=implement.`,
      );
    }
    const handoff = memberParsed.data;
    const slice = handoff.slice ?? '';
    const kind = kindOf(handoff);

    if (deliveryMatch) {
      const member: ChainMember = { hoId, commitSha, parentSha, handoff, ...(mergeHead !== undefined ? { mergeHead } : {}) };
      members.push(member);
      nearestNewerDelivery = { slice, kind };
      extendingMember = member;
      continue;
    }

    // A kept commit.
    if (nearestNewerDelivery === null) {
      unfinishedTail.push({ commitSha, hoId, slice, kind });
      continue;
    }
    if (nearestNewerDelivery.slice === slice && nearestNewerDelivery.kind === kind) {
      extendingMember!.parentSha = parentSha;
      continue;
    }
    return fail(
      'BAD_RECORD',
      `Commit ${commitSha} in range HEAD..${deliveryBranch} is "unfinished: ${hoId}" (slice ${slice || '(none)'}, ${kindLabel(kind)}), but the nearest later delivery in the chain is slice ${nearestNewerDelivery.slice || '(none)'} (${kindLabel(nearestNewerDelivery.kind)}); a kept commit must match the delivery that finishes it.`,
    );
  }

  return ok({ membersNewestFirst: members, unfinishedTail, rangeBase });
}

/**
 * The handoff's latest delivered run: the newest `completed_at` among its
 * dispatch-minted run dirs whose state is schema 2, `outcome: delivered`, with
 * a delivery branch. Unreadable run state is skipped. `undefined` when none.
 */
export async function latestDeliveredRun(targetDir: string, handoffId: string): Promise<string | undefined> {
  let latestRunId: string | undefined;
  const runsDir = join(targetDir, '.agent-runs', 'runs', handoffId);
  let runIds: string[] = [];
  try {
    runIds = await readdir(runsDir);
  } catch {
    // No runs dir — no delivered run.
  }
  let latestCompletedAt = '';
  for (const runId of runIds) {
    if (!isRunId(runId)) continue; // not a dispatch-minted run dir; never stamped
    try {
      const stateRaw = await readFile(join(runsDir, runId, 'state.json'), 'utf-8');
      const state = JSON.parse(stateRaw) as Record<string, unknown>;
      if (state.schema_version !== 2) continue;
      if (state.outcome !== 'delivered' || typeof state.branch !== 'string') continue;
      const completedAt = typeof state.completed_at === 'string' ? state.completed_at : '';
      if (completedAt > latestCompletedAt) {
        latestCompletedAt = completedAt;
        latestRunId = runId;
      }
    } catch {
      // Skip unreadable run state
    }
  }
  return latestRunId;
}

/** The work item's chain head: the unmerged `dispatch/<work item>` branch, when it carries one. */
export interface WorkItemChainHead {
  /** The newest delivery's handoff id, or undefined when the branch holds only `unfinished:` commits. */
  hoId?: string;
  /** The commit of the newest delivery (`hoId`'s own `dispatch:` commit): equal to `sha` when the tip
   * itself is a delivery, and absent when `hoId` is -- never a kept tip's own sha. */
  deliverySha?: string;
  branch: string;
  sha: string;
}

/**
 * The work item's chain head: `dispatch/<work item>`, when it exists and carries at least one
 * commit not reachable from `HEAD` (a branch whose commits are all reachable from `HEAD` counts
 * as no branch). One branch per work item means there is nothing left to scan or compare: no
 * branch is `ok(null)`; an unmerged branch is `ok` with the branch itself, its tip sha, and
 * `hoId` — the newest delivery's implement handoff, read from commit subjects in `HEAD..branch`
 * (never from the wiki layer: the subject is what the chain itself is built from), or undefined
 * when the branch holds only `unfinished:` commits (no delivery yet, so the next build of this
 * work item's chain runs with no head-evidence check, same as a work item with no branch). A tip
 * whose subject is neither `dispatch: HO-XXXX` nor `unfinished: HO-XXXX` means the chain is
 * corrupt and fails closed with `BAD_RECORD`.
 */
export async function findWorkItemChainHead(
  dir: string,
  workItem: string,
): Promise<DispatchResult<WorkItemChainHead | null>> {
  const branch = `dispatch/${workItem}`;
  let sha: string;
  try {
    const { stdout } = await execFile(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
      { cwd: dir },
    );
    sha = stdout.trim();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 1) return ok(null); // no such branch
    return fail('LOOKUP_FAILED', `Failed to check whether ${branch} exists in ${dir}.`, err);
  }

  try {
    await execFile('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: dir });
    return ok(null); // every commit on the branch is already reachable from HEAD — counts as no branch
  } catch (err) {
    if ((err as { code?: unknown }).code !== 1) {
      return fail('LOOKUP_FAILED', `Failed to check whether ${branch} is merged into HEAD in ${dir}.`, err);
    }
  }

  let subject: string;
  try {
    const { stdout } = await execFile('git', ['log', '-1', '--format=%s', sha], { cwd: dir });
    subject = stdout.trim();
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to read ${branch}'s tip commit subject in ${dir}.`, err);
  }

  const deliveryMatch = DISPATCH_COMMIT_SUBJECT.exec(subject);
  if (deliveryMatch) {
    return ok({ hoId: deliveryMatch[1]!, deliverySha: sha, branch, sha });
  }

  const unfinishedMatch = UNFINISHED_COMMIT_SUBJECT.exec(subject);
  if (!unfinishedMatch) {
    return fail(
      'BAD_RECORD',
      `${branch}'s tip commit (${sha}) has subject "${subject}", not "dispatch: HO-XXXX" or "unfinished: HO-XXXX"; the chain is corrupt.`,
      { branch, sha, subject },
    );
  }

  // The tip is a kept commit: the newest delivery, if any, is the newest commit in HEAD..branch
  // whose subject is a delivery — the branch holds only this work item's own unmerged commits.
  let subjectsOut: string;
  try {
    const { stdout } = await execFile('git', ['log', '--topo-order', '--format=%H %s', `HEAD..${branch}`], { cwd: dir });
    subjectsOut = stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to list commits HEAD..${branch} in ${dir}.`, err);
  }
  let newestDelivery: string | undefined;
  let newestDeliverySha: string | undefined;
  for (const line of subjectsOut.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx === -1) continue;
    const match = DISPATCH_COMMIT_SUBJECT.exec(trimmed.slice(spaceIdx + 1));
    if (match) {
      newestDelivery = match[1]!;
      newestDeliverySha = trimmed.slice(0, spaceIdx);
      break;
    }
  }

  return ok({ hoId: newestDelivery, deliverySha: newestDeliverySha, branch, sha });
}

/**
 * Run states alone, never a handoff file read — a run's own `state.json` records its
 * `work_item` and `mode` from its first write (`buildRunningState`, dispatch-controller-entry.ts),
 * so this never parses `wiki/handoffs/<id>.md` and finds a match even once that file is gone (a
 * refused start before its controller spawned removes it; see `dispatch-background.ts`). `excludeRunId`
 * leaves out one run BY RUN ID, never by handoff id: the controller's own re-run of admission passes
 * its own run id so it never refuses itself, while every OTHER run of the same handoff id (there is
 * normally at most one) still counts. For each other `.agent-runs/runs/HO-NNNN` directory and each run
 * directory inside it whose `state.json` reads as an object `isRunActive` accepts, returns the first
 * whose state records `mode: 'implement'` and `work_item` equal to `workItem`. No runs directory
 * (`ENOENT`), or no match: `ok(null)`. Another error listing the runs directory is
 * `fail('LOOKUP_FAILED', ...)` with the cause; an unreadable run directory or state file is skipped.
 */
export async function findActiveWorkItemRun(
  repoRoot: string,
  workItem: string,
  excludeRunId?: string,
): Promise<DispatchResult<{ hoId: string; runId: string } | null>> {
  const runsRoot = join(repoRoot, '.agent-runs', 'runs');
  let hoIds: string[];
  try {
    hoIds = await readdir(runsRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ok(null);
    return fail('LOOKUP_FAILED', `Failed to list run directories in ${runsRoot}.`, err);
  }

  for (const hoId of hoIds) {
    let runIds: string[];
    try {
      runIds = await readdir(join(runsRoot, hoId));
    } catch {
      continue; // Unreadable run directory — skipped.
    }
    for (const runId of runIds) {
      if (runId === excludeRunId) continue;
      let state: Record<string, unknown>;
      try {
        state = JSON.parse(await readFile(join(runsRoot, hoId, runId, 'state.json'), 'utf-8')) as Record<string, unknown>;
      } catch {
        continue; // Unreadable or malformed state file — skipped.
      }
      if (typeof state !== 'object' || state === null || !isRunActive(state)) continue;
      if (state.mode !== 'implement') continue;
      if (state.work_item !== workItem) continue;
      return ok({ hoId, runId });
    }
  }

  return ok(null);
}

// Default fix-up limit per work item's unmerged chain, used when wiki/.dispatch/limits.json sets no max_fixups_per_chain key (repo-config.ts).
export const MAX_FIXUPS_PER_CHAIN = 3;

/**
 * The one function that resolves a work item's fix-up limit — called both by
 * the `FIXUP_LIMIT` check (the handoff-authoring module) and by the pipeline's `### This
 * run` statement (assemble.ts's `RunStatementInfo.fixupLimit`), so the two
 * can never drift against each other.
 */
export function resolveFixupLimit(limits: { maxFixupsPerChain?: number }): number {
  return limits.maxFixupsPerChain ?? MAX_FIXUPS_PER_CHAIN;
}

// Default conflict-resolution limit per work item's unmerged chain, used when
// wiki/.dispatch/limits.json sets no max_conflict_resolutions_per_chain key (repo-config.ts).
export const MAX_CONFLICT_RESOLUTIONS_PER_CHAIN = 3;

/**
 * The one function that resolves a work item's conflict-resolution limit — mirrors
 * `resolveFixupLimit`: resolutions never count toward the fix-up limit, and fix-ups never
 * count toward this one.
 */
export function resolveResolutionLimit(limits: { maxConflictResolutionsPerChain?: number }): number {
  return limits.maxConflictResolutionsPerChain ?? MAX_CONFLICT_RESOLUTIONS_PER_CHAIN;
}

/** The chain-member fields `sliceChainState` needs: a work-item id, a slice row id, and whether it is a fix-up. */
export interface SliceDeliveryMember {
  hoId: string;
  handoff: Pick<Handoff, 'work_item' | 'slice' | 'fixup_context'>;
}

export interface SliceChainState {
  /** The delivering handoff id per row id, for rows a chain member delivered (never a merged delivery — see `merged`). */
  deliveredBy: Map<string, string>;
  /** Ids of rows with no delivery (a chain member's or a merged one's) whose status is not a `TERMINAL_PREDECESSOR_STATUSES` value, in table order. A `done` cell never makes a row delivered. */
  undelivered: string[];
  /** Rows with no delivery whose status is a `TERMINAL_PREDECESSOR_STATUSES` value — not required. A `done` cell never makes a row not required. */
  notRequired: { id: string; status: string }[];
  /** The dependency-readiness projection over the work item's rows, with a delivered row's status read as `done`; a row's own status cell never makes it read as `done`. */
  projection: DependencyProjection;
}

/**
 * Pure (no I/O): which of a work item's slice rows are delivered — by a chain member (`members`)
 * or by a merged delivery (`merged`, from `mergedSliceDeliveries`) — never by the row's own status
 * cell. A row is delivered when a member's handoff names it (`work_item` equal to `workItem`, `slice`
 * equal to the row id, blank `fixup_context`), or when `merged` has its id. A row with no delivery
 * is not required when its status is a `TERMINAL_PREDECESSOR_STATUSES` value; otherwise it is
 * undelivered. Does not depend on the order of `members`.
 */
export function sliceChainState(
  rows: readonly SliceRow[],
  members: readonly SliceDeliveryMember[],
  workItem: string,
  merged: ReadonlyMap<string, string>,
): SliceChainState {
  const deliveredBy = new Map<string, string>();
  for (const member of members) {
    if (member.handoff.work_item !== workItem) continue;
    if (member.handoff.slice === undefined) continue;
    if ((member.handoff.fixup_context ?? '').trim() !== '') continue;
    if (!deliveredBy.has(member.handoff.slice)) deliveredBy.set(member.handoff.slice, member.hoId);
  }

  const undelivered: string[] = [];
  const notRequired: { id: string; status: string }[] = [];
  for (const row of rows) {
    const delivered = deliveredBy.has(row.id) || merged.has(row.id);
    if (delivered) continue;
    if (TERMINAL_PREDECESSOR_STATUSES.has(row.status)) {
      notRequired.push({ id: row.id, status: row.status });
    } else {
      undelivered.push(row.id);
    }
  }

  const projection = buildDependencyProjection(
    rows.map((row) => {
      const delivered = deliveredBy.has(row.id) || merged.has(row.id);
      const status = delivered ? 'done' : TERMINAL_PREDECESSOR_STATUSES.has(row.status) ? row.status : 'todo';
      return { id: row.id, depends_on: row.depends_on, blocks: [], status };
    }),
  );

  return { deliveredBy, undelivered, notRequired, projection };
}

/**
 * Row id -> the id of a handoff whose delivery is merged into `HEAD`: a row's delivered-from-git
 * fact that a chain walk (`members`) cannot see, because a merged delivery's commit is no longer
 * in any `HEAD..dispatch/<work item>` range. Lists every commit reachable from `HEAD`
 * (`git log --format=%s HEAD`); for each subject matching `DISPATCH_COMMIT_SUBJECT`, parses the
 * named `wiki/handoffs/<id>.md` live from disk and keeps it when it parses, is `mode: implement`,
 * names `workItem` as its `work_item`, carries a `slice`, and has a blank `fixup_context`. A named
 * handoff that is missing or does not parse is skipped, never refused. When several handoffs
 * deliver the same row, any one of their ids is kept. A git failure (not a repository, `HEAD` has
 * no commit) is `fail('LOOKUP_FAILED', ...)` with the cause.
 */
export async function mergedSliceDeliveries(dir: string, workItem: string): Promise<DispatchResult<Map<string, string>>> {
  let stdout: string;
  try {
    const result = await execFile('git', ['log', '--format=%s', 'HEAD'], { cwd: dir });
    stdout = result.stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to list commits reachable from HEAD in ${dir}.`, err);
  }

  const subjects = stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const deliveries = new Map<string, string>();
  for (const subject of subjects) {
    const match = DISPATCH_COMMIT_SUBJECT.exec(subject);
    if (!match) continue;
    const hoId = match[1]!;
    const parsed = await parseHandoff(join(dir, 'wiki', 'handoffs', `${hoId}.md`));
    if (!parsed.ok) continue;
    const handoff = parsed.data;
    if (handoff.mode !== 'implement') continue;
    if (handoff.work_item !== workItem) continue;
    if (handoff.slice === undefined) continue;
    if ((handoff.fixup_context ?? '').trim() !== '') continue;
    if (!deliveries.has(handoff.slice)) deliveries.set(handoff.slice, hoId);
  }
  return ok(deliveries);
}

/** One work item's undelivered-row state, as `undeliveredSlices` reports it. */
export interface UndeliveredSlicesEntry {
  work_item: string;
  /** Row ids with no delivery (chain member's or merged) whose status is not a terminal one, in table order. A `done` cell never clears this. */
  undelivered: string[];
  /** Rows with no delivery whose status is a terminal one — not required, with their status, in table order. A `done` cell never makes a row not required. */
  notRequired: { slice: string; status: string }[];
  /** Ids of rows a chain member delivers whose cell is not already `done`, in table order — the rows `merge-delivery` writes `done` into after the merge. */
  statusWrites: string[];
}

/**
 * For each distinct `work_item` among `members`' handoffs, reads `wiki/issues/<work_item>.md` live
 * from disk and its `## Slices` table, then calls `mergedSliceDeliveries` and `sliceChainState`.
 * One entry per work item, sorted by work-item id; a member whose handoff has no `work_item` is
 * skipped. Does not depend on the order of `members`. A work-item file that does not exist
 * (`ENOENT`) has no rows and requires nothing, and so does a work item with no `## Slices` table or
 * no rows — neither makes a git call. Any other read error, and a Slices table that does not parse,
 * is a `BAD_RECORD` failure naming the file.
 */
export async function undeliveredSlices(
  dir: string,
  members: readonly SliceDeliveryMember[],
): Promise<DispatchResult<UndeliveredSlicesEntry[]>> {
  const workItems = [...new Set(members.map((m) => m.handoff.work_item).filter((workItem): workItem is string => workItem !== undefined))].sort();

  const entries: UndeliveredSlicesEntry[] = [];
  for (const workItem of workItems) {
    const relativePath = `wiki/issues/${workItem}.md`;
    let text: string;
    try {
      text = await readFile(join(dir, relativePath), 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return fail('BAD_RECORD', `Failed to read ${relativePath}.`, err);
    }

    const slices = readSlices(text);
    if (!slices.ok) return fail('BAD_RECORD', `${relativePath}: ${slices.message}`, slices);
    if (slices.data.length === 0) {
      entries.push({ work_item: workItem, undelivered: [], notRequired: [], statusWrites: [] });
      continue;
    }

    const merged = await mergedSliceDeliveries(dir, workItem);
    if (!merged.ok) return merged;

    const state = sliceChainState(slices.data, members, workItem, merged.data);
    const statusWrites = slices.data
      .filter((row) => state.deliveredBy.has(row.id) && row.status !== 'done')
      .map((row) => row.id);
    entries.push({
      work_item: workItem,
      undelivered: state.undelivered,
      notRequired: state.notRequired.map((row) => ({ slice: row.id, status: row.status })),
      statusWrites,
    });
  }

  return ok(entries);
}

/**
 * While a branch's unfinished tail is non-empty, everything else on its work item waits: another
 * slice, a fix-up, a code_review dispatch, and merge-delivery all refuse until the tail's own
 * slice and kind is dispatched again. `allow` is the action being attempted — the slice and kind a
 * fresh dispatch call is for — or `null` for an action that is not for one slice (a review, a
 * merge): `null` never matches, so any non-empty tail blocks it. A tail whose kept commits are not
 * all the same slice and kind refuses `BAD_RECORD`, naming each commit, before the slice/kind
 * comparison runs.
 */
export function checkUnfinishedTailBlocks(
  tail: readonly UnfinishedTailEntry[],
  allow: { slice: string; kind: ChainCommitKind } | null,
  label: string,
): DispatchResult<null> {
  if (tail.length === 0) return ok(null);

  const first = tail[0]!;
  const mixed = tail.find((entry) => entry.slice !== first.slice || entry.kind !== first.kind);
  if (mixed) {
    return fail(
      'BAD_RECORD',
      `${label}: the branch's unfinished tail mixes slice and kind across its kept commits: ` +
        `${tail.map((entry) => `${entry.commitSha} (${entry.hoId}, slice ${entry.slice || '(none)'}, ${kindLabel(entry.kind)})`).join(', ')}.`,
      { tail },
    );
  }

  if (allow !== null && allow.slice === first.slice && allow.kind === first.kind) return ok(null);

  return fail(
    'SLICE_NOT_READY',
    `${label}: the branch has unfinished work for slice ${first.slice} (${kindLabel(first.kind)}): ` +
      `${tail.map((entry) => `${entry.commitSha} (${entry.hoId})`).join(', ')}. Next step: dispatch slice ${first.slice} again` +
      `${first.kind === 'fixup' ? ' (with fixup_context)' : ''}, or drop the unfinished work with abandon-delivery (work_item); the delivered slices stay.`,
    { reason: 'unfinished_work', slice: first.slice, kind: first.kind, tail },
  );
}

/**
 * Default cap on how many consecutive \`unfinished:\` commits of the same slice and kind may sit
 * at a work item branch's tip before a further resume refuses -- \`wiki/.dispatch/limits.json\`'s
 * \`max_resumes_per_slice\` (repo-config.ts) overrides it.
 */
export const MAX_RESUMES_PER_SLICE = 3;

/**
 * Refuses a resume once its tail already holds more than \`limit\` consecutive \`unfinished:\`
 * commits of the resuming slice and kind -- called only once \`checkUnfinishedTailBlocks\` has
 * already matched \`tail\` against the dispatch being attempted (a stop with no change still lands
 * one commit, so each stopped run counts once). \`SLICE_NOT_READY\` with \`detail.reason\`
 * \`resume_limit\`, naming the count and the limit.
 */
export function checkResumeLimit(tail: readonly UnfinishedTailEntry[], limit: number, label: string): DispatchResult<null> {
  if (tail.length <= limit) return ok(null);

  const first = tail[0]!;
  return fail(
    'SLICE_NOT_READY',
    `${label}: the branch ends in ${tail.length} unfinished: commits of slice ${first.slice} (${kindLabel(first.kind)}), ` +
      `past the limit of ${limit} ("max_resumes_per_slice" in wiki/.dispatch/limits.json). Next step: report to the ` +
      'operator; the unfinished work can be dropped with abandon-delivery (work_item).',
    { reason: 'resume_limit', slice: first.slice, kind: first.kind, count: tail.length, limit },
  );
}

/**
 * Paths changed between two revisions, each with its one-letter git status (`A`, `M`, `D`, …);
 * `--no-renames` so a rename is always an add+delete pair, never a third status letter.
 */
export async function changedPathsWithStatus(
  dir: string,
  a: string,
  b: string,
): Promise<DispatchResult<{ path: string; status: string }[]>> {
  let stdout: string;
  try {
    const result = await execFile('git', ['diff', '--name-status', '--no-renames', '-z', `${a}..${b}`], {
      cwd: dir,
      maxBuffer: 16 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to diff ${a}..${b} in ${dir}.`, err);
  }
  const fields = stdout.split('\0').filter((field) => field.length > 0);
  const paths: { path: string; status: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    paths.push({ status: fields[i]!, path: fields[i + 1]! });
  }
  return ok(paths);
}

/**
 * Only runs when `tail` is non-empty (the caller has already matched the tail's slice and kind
 * against the action being taken — `checkUnfinishedTailBlocks`). The kept work is the diff from
 * `keptWorkBaseSha` (the newest delivery's commit, or the branch's base when it has none) to
 * `headSha` (the branch tip). A changed path outside `writeScope`, or a deleted path that
 * `writeScope` names as an exact file, refuses `SLICE_NOT_READY` with `detail.reason`
 * `unfinished_out_of_scope`, naming the paths.
 */
export async function checkUnfinishedTailScope(
  dir: string,
  tail: readonly UnfinishedTailEntry[],
  keptWorkBaseSha: string,
  headSha: string,
  writeScope: readonly string[],
  label: string,
): Promise<DispatchResult<null>> {
  if (tail.length === 0) return ok(null);

  const changed = await changedPathsWithStatus(dir, keptWorkBaseSha, headSha);
  if (!changed.ok) return changed;

  const scopeCheck = checkWriteScope(changed.data.map((entry) => entry.path), [...writeScope]);
  if (!scopeCheck.ok) {
    return fail(
      'SLICE_NOT_READY',
      `${label}: the kept work on its branch changes ${scopeCheck.offendingPaths.join(', ')}, outside the slice row's current write_scope. Next step: restore the row's write_scope, or drop the unfinished work with abandon-delivery (work_item); the delivered slices stay.`,
      { reason: 'unfinished_out_of_scope', paths: scopeCheck.offendingPaths },
    );
  }

  const exactFiles = new Set(writeScope.filter((entry) => !entry.endsWith('/')));
  const deletedExactFiles = changed.data.filter((entry) => entry.status === 'D' && exactFiles.has(entry.path)).map((entry) => entry.path);
  if (deletedExactFiles.length > 0) {
    return fail(
      'SLICE_NOT_READY',
      `${label}: the kept work on its branch deletes ${deletedExactFiles.join(', ')}, an exact-file write_scope entry. Next step: restore the row's write_scope, or drop the unfinished work with abandon-delivery (work_item); the delivered slices stay.`,
      { reason: 'unfinished_out_of_scope', paths: deletedExactFiles },
    );
  }

  return ok(null);
}

/**
 * The branch's unfinished tail alone — the leading run of `unfinished:` commits at its tip,
 * before any other commit — without validating the rest of the chain; that full validation is
 * `walkChain`'s own job, run separately wherever a caller already needs it. Stops at the first
 * commit whose subject is not `unfinished: HO-XXXX` (a delivery, or a corrupt commit — either one
 * left for `walkChain` to judge) and never inspects anything older than that. A kept commit's
 * handoff missing or unparseable, or not `mode: implement`, refuses `BAD_RECORD` the same way
 * `walkChain` does. `keptWorkBaseSha` is the parent of the oldest tail commit (what the tail's
 * own diff is measured from); `null` when the tail is empty.
 */
export async function peekUnfinishedTail(
  dir: string,
  branch: string,
): Promise<DispatchResult<{ tail: UnfinishedTailEntry[]; keptWorkBaseSha: string | null }>> {
  let rangeOut: string;
  try {
    const { stdout } = await execFile('git', ['rev-list', '--topo-order', `HEAD..${branch}`], { cwd: dir });
    rangeOut = stdout;
  } catch (err) {
    return fail('LOOKUP_FAILED', `Failed to compute HEAD..${branch} in ${dir}.`, err);
  }
  const shas = rangeOut
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const tail: UnfinishedTailEntry[] = [];
  let keptWorkBaseSha: string | null = null;
  for (const commitSha of shas) {
    let parentsLine: string;
    let subject: string;
    try {
      const parentsOut = await execFile('git', ['log', '-1', '--format=%P', commitSha], { cwd: dir });
      parentsLine = parentsOut.stdout.trim();
      const subjectOut = await execFile('git', ['log', '-1', '--format=%s', commitSha], { cwd: dir });
      subject = subjectOut.stdout.trim();
    } catch (err) {
      return fail('LOOKUP_FAILED', `Failed to read commit ${commitSha} in ${dir}.`, err);
    }

    const match = UNFINISHED_COMMIT_SUBJECT.exec(subject);
    if (!match) break;

    const hoId = match[1]!;
    const memberPath = join(dir, 'wiki', 'handoffs', `${hoId}.md`);
    const memberParsed = await parseHandoff(memberPath);
    if (!memberParsed.ok) {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} on ${branch} names ${hoId}, whose handoff could not be parsed: ${memberParsed.message}`,
      );
    }
    if (memberParsed.data.mode !== 'implement') {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} on ${branch} names ${hoId} (mode=${memberParsed.data.mode}); every member of the chain must be mode=implement.`,
      );
    }
    const handoff = memberParsed.data;
    tail.push({ commitSha, hoId, slice: handoff.slice ?? '', kind: kindOf(handoff) });
    keptWorkBaseSha = parentsLine.split(/\s+/).filter((p) => p.length > 0)[0] ?? null;
  }

  return ok({ tail, keptWorkBaseSha });
}
