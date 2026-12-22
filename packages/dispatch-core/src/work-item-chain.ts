/**
 * A work item's unmerged dispatch chain: the commits the chain walk sees, which of the
 * work item's slice rows they deliver, and the branch that holds every other unmerged
 * branch of the same work item. Moved out of deriveReview (whose chain-walk and
 * delivered-run lookups this module also carries) so createHandoff can find a work
 * item's chain head without importing deriveReview, which itself imports
 * createHandoff.
 */
import { execFile as execFileCb } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { buildDependencyProjection, readSlices, TERMINAL_PREDECESSOR_STATUSES, type DependencyProjection, type SliceRow } from '@kb/wiki-core';

import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import { parseHandoff, type Handoff } from './ho.js';
import { isRunId } from './paths.js';
import { isRunActive } from './run-state.js';

const execFile = promisify(execFileCb);

/** The only commit subject a chain member may carry. */
export const DISPATCH_COMMIT_SUBJECT = /^dispatch: (HO-\d{4,})$/;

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
 * WK-0001`, `A fix-up of WK-0001`, `A review of HO-0001`, `Handoff HO-0002`). Clean: `ok(null)`. A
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
      'tools: give the chain up with abandon-delivery, from its end, one end at a time, then build its slices ' +
      'again from HEAD with dispatch.',
    { reason: 'conflicts_with_head', base_ref: branch, conflicts: trial.data.conflicts },
  );
}

/** One commit in the reviewed chain, and the implement HO its subject names. */
export interface ChainMember {
  hoId: string;
  commitSha: string;
  parentSha: string;
  handoff: Handoff;
}

/**
 * Walk `HEAD..deliveryBranch` in the mother checkout — exactly the range `merge-delivery`
 * merges (`mergeDelivery` moves the current branch by fast-forward to the gated sha or to a merge
 * commit of it). Every commit must
 * be linear (one parent — a merge commit refuses) with subject `dispatch: HO-XXXX`, whose
 * named HO parses from disk with `mode: implement` (the wiki layer is read live, never from
 * the commit's own git tree: a chained HO's own `.md` file is authored on the mother's
 * current branch, never on the dispatch/ branches themselves). The newest commit must name
 * `handoffId` itself. An empty range (already merged) refuses. Returns members newest-first
 * (head first, then older) plus `rangeBase`, the parent of the oldest member's commit.
 */
export async function walkChain(
  targetDir: string,
  deliveryBranch: string,
  handoffId: string,
): Promise<DispatchResult<{ membersNewestFirst: ChainMember[]; rangeBase: string }>> {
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
    if (parentShas.length !== 1) {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} in range HEAD..${deliveryBranch} has ${parentShas.length} parents; the chain must be a linear sequence of dispatch deliveries, not a merge commit.`,
      );
    }

    const subjectMatch = DISPATCH_COMMIT_SUBJECT.exec(subject);
    if (!subjectMatch) {
      return fail(
        'BAD_RECORD',
        `Commit ${commitSha} in range HEAD..${deliveryBranch} has subject "${subject}"; every commit in the chain must have the subject "dispatch: HO-XXXX".`,
      );
    }
    const hoId = subjectMatch[1]!;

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

    members.push({ hoId, commitSha, parentSha: parentShas[0]!, handoff: memberParsed.data });
  }

  const newest = members[0]!;
  if (newest.hoId !== handoffId) {
    return fail(
      'BAD_RECORD',
      `The newest commit in range HEAD..${deliveryBranch} (${newest.commitSha}, ${newest.hoId}) is not ${handoffId}'s own delivery commit.`,
    );
  }

  const rangeBase = members[members.length - 1]!.parentSha;
  return ok({ membersNewestFirst: members, rangeBase });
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

/** A branch name a chain head may carry: `dispatch/HO-NNNN`. */
const DISPATCH_BRANCH = /^dispatch\/(HO-\d{4,})$/;

/** The work item's chain head: the unmerged `dispatch/` branch that contains every other one. */
export interface WorkItemChainHead {
  hoId: string;
  branch: string;
  sha: string;
}

/**
 * The branches a work item's chain can be built on: every local `dispatch/HO-NNNN` branch
 * not merged into `HEAD`, whose handoff (read live from `wiki/handoffs/<id>.md`, never from
 * the branch's own tree) parses, is `mode: implement` and carries `work_item: workItem`. A branch
 * that fails any of those is skipped, never refused — it may belong to another work item, an
 * abandoned attempt, or no handoff at all.
 *
 * No branch kept: `ok(null)`. One kept branch whose commit is a descendant of every other
 * kept branch's commit is the head: `ok` with its id, branch and sha. Otherwise the work
 * item has two unmerged attempts that do not contain each other: `fail('SLICE_NOT_READY', ...)`
 * naming them, with `detail.reason` `two_chain_heads`.
 */
export async function findWorkItemChainHead(
  dir: string,
  workItem: string,
  excludeHoId?: string,
): Promise<DispatchResult<WorkItemChainHead | null>> {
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

  const candidates: { branch: string; hoId: string; sha: string }[] = [];
  for (const line of listed.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)) {
    const [branch, sha] = line.split(' ');
    if (branch === undefined || sha === undefined) continue;
    const match = DISPATCH_BRANCH.exec(branch);
    if (!match) continue;
    if (match[1] === excludeHoId) continue;
    candidates.push({ branch, hoId: match[1]!, sha });
  }

  const kept: { branch: string; hoId: string; sha: string }[] = [];
  for (const candidate of candidates) {
    const parsed = await parseHandoff(join(dir, 'wiki', 'handoffs', `${candidate.hoId}.md`));
    if (!parsed.ok) continue;
    if (parsed.data.mode !== 'implement') continue;
    if (parsed.data.work_item !== workItem) continue;
    kept.push(candidate);
  }

  if (kept.length === 0) return ok(null);
  if (kept.length === 1) return ok({ hoId: kept[0]!.hoId, branch: kept[0]!.branch, sha: kept[0]!.sha });

  let head: { branch: string; hoId: string; sha: string } | undefined;
  for (const candidate of kept) {
    let containsAllOthers = true;
    for (const other of kept) {
      if (other === candidate) continue;
      try {
        await execFile('git', ['merge-base', '--is-ancestor', other.sha, candidate.sha], { cwd: dir });
      } catch (err) {
        if ((err as { code?: unknown }).code === 1) {
          containsAllOthers = false;
          break;
        }
        return fail('LOOKUP_FAILED', `Failed to compare ${other.branch} (${other.sha}) with ${candidate.branch} (${candidate.sha}) in ${dir}.`, err);
      }
    }
    if (containsAllOthers) {
      head = candidate;
      break;
    }
  }

  if (head !== undefined) return ok({ hoId: head.hoId, branch: head.branch, sha: head.sha });

  return fail(
    'SLICE_NOT_READY',
    `${workItem} has two unmerged dispatch/ branches that do not contain each other: ${kept.map((c) => c.branch).join(', ')}. ` +
      `A work item has one chain. Next step: keep one attempt and move each other chain end out of the chain with ` +
      `abandon-delivery (handoff_id), one end at a time, then retry.`,
    { reason: 'two_chain_heads', branches: kept.map((c) => c.branch) },
  );
}

/**
 * `excludeHoId`'s own run directories are skipped (a run checks the OTHER implement
 * handoffs of its work item, never itself). For each other `.agent-runs/runs/HO-NNNN`
 * directory and each run directory inside it whose `state.json` reads as an object
 * `isRunActive` accepts, parses `wiki/handoffs/<id>.md` live from disk and returns the
 * first whose handoff parses with `mode: implement` and `work_item` equal to `workItem`. No
 * runs directory (`ENOENT`), or no match: `ok(null)`. Another error listing the runs
 * directory is `fail('LOOKUP_FAILED', ...)` with the cause; an unreadable run directory
 * or state file is skipped. Uses its own small readdir/JSON reader rather than
 * dispatch-background.ts's private `listRunIds`/`tryReadJson`, which would make an
 * import cycle (dispatch-background.ts imports admission.ts, which needs this function).
 */
export async function findActiveWorkItemRun(
  repoRoot: string,
  workItem: string,
  excludeHoId?: string,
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
    if (hoId === excludeHoId) continue;
    let runIds: string[];
    try {
      runIds = await readdir(join(runsRoot, hoId));
    } catch {
      continue; // Unreadable run directory — skipped.
    }
    for (const runId of runIds) {
      let state: Record<string, unknown>;
      try {
        state = JSON.parse(await readFile(join(runsRoot, hoId, runId, 'state.json'), 'utf-8')) as Record<string, unknown>;
      } catch {
        continue; // Unreadable or malformed state file — skipped.
      }
      if (typeof state !== 'object' || state === null || !isRunActive(state)) continue;

      const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', `${hoId}.md`));
      if (!parsed.ok) continue;
      if (parsed.data.mode !== 'implement') continue;
      if (parsed.data.work_item !== workItem) continue;
      return ok({ hoId, runId });
    }
  }

  return ok(null);
}

// Default fix-up limit per work item's unmerged chain, used when wiki/.dispatch/limits.json sets no max_fixups_per_chain key (repo-config.ts).
export const MAX_FIXUPS_PER_CHAIN = 3;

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
 * in any `HEAD..dispatch/<id>` range. Lists every commit reachable from `HEAD`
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
