/**
 * WK-0132 Slice 2 — derive a `code_review` HO from a delivered `implement` HO.
 *
 * Mechanical field derivation only (no judgment): reads the implement HO,
 * confirms it is mode=implement and delivered (response doc present, and a
 * run whose outcome is `delivered` with a delivery branch — DEC-0047 A2 R6),
 * runs the operator-registered validation commands against the delivery sha
 * on the host (WK-0294, host-validation.ts; the evidence JSON lands in that
 * implement run's dir), then writes a new code_review HO whose fields are
 * copied/derived from the implement per the WK-0132 spec, with the evidence
 * rendered into its Context. `read_first` does not list the implement
 * response (A4.4): review dispatch copies the response and the evidence JSON
 * into the review run dir. Does NOT dispatch the review — the orchestrator
 * does that separately via the existing `dispatch` tool (two-step review
 * chain, ratified in WK-0132).
 *
 * WK-0270 Slice 1 (Specification 3 + 4): `work_item` is copied from the head
 * implement HO; `write_scope`/`runtime_envs`/`web`/`export_mounts` are set by
 * the review mode instead of copied (the implement envelope exceeds what
 * `code_review` may declare); the implement's `export_mounts` become
 * read-only `data_mounts` entries; `validation` is one fixed host-evidence
 * sentence (DEC-0047); `read_first` is the implement's list, filtered through
 * admission's shared existence predicate (`readFirstEntryExists`), unioned
 * with reading-list.ts's list for the review's kind and work item. A
 * derived review carries no `subject`, `allowed_agents`, `area` or
 * `initiative` line.
 *
 * WK-0270 Slice 2 (Specification 1, 2, 5, and the multi-member half of 4):
 * the chain is walked as `HEAD..dispatch/<work item>` in the mother
 * checkout — exactly the range `merge-delivery` ships (`walkChain`). Every
 * member's `wiki/handoffs/<HO-id>.md` is read from disk, never from a
 * commit's git tree: the wiki layer is live-bound (DEC-0039), not
 * reconstructed from history. `Objective`/`Expected Output` are fixed
 * sentences built only from identifiers (`buildObjective`,
 * `buildExpectedOutput`); `acceptance` is every member's criteria, oldest
 * first, each prefixed `[HO-XXXX]`; `read_first` is now fed every member's
 * list, head first then older members, through the same `buildFilteredReadFirst`
 * from Slice 1.
 *
 * `buildFilteredReadFirst`'s union no longer adds a hard-coded
 * rules list of its own. Reading-list.ts's `buildReadingList` runs after it,
 * `already` set to its filtered result, in `'report'` mode: a reading-list
 * entry missing at the delivery branch is left out and named in
 * `droppedReadFirst`, never refused -- the chain under review may itself
 * delete or move a listed doc.
 */
import { execFile as execFileCb } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { allocate } from '@kb/wiki-core';

import { readFirstEntryExists } from './admission.js';
import { hostPathRoots, redactHostPaths } from './commit-artifacts.js';
import { commitExists, readFinishedChainReviews } from './chain-reviews.js';
import { parseHandoff } from './ho.js';
import { renderHandoff } from './create-handoff.js';
import { buildReadingList } from './reading-list.js';
import type { CreateHandoffOpts } from './types.js';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import {
  checkAcceptanceEvidenceGate,
  evidenceForDelivery,
  evidenceUnmetRefusal,
  renderValidationEvidence,
  summarizeValidation,
  validationEvidencePath,
  type HostValidationSummary,
} from './host-validation.js';
import { loadValidationRegistry } from './repo-config.js';
import { checkUnfinishedTailBlocks, DISPATCH_COMMIT_SUBJECT, findWorkItemChainHead, latestDeliveredRun, peekUnfinishedTail, refuseConflictsWithHead, undeliveredSlices, walkChain, type ChainMember } from './work-item-chain.js';

const execFile = promisify(execFileCb);

/**
 * WK-0270 Specification 2: the Objective, built only from identifiers (head
 * id, branch, reviewed_sha, merge target, and each member's id/work_item/
 * single-commit range) — never copied from the implement HO's prose. The full
 * range sits alone on its own trailing line so the reviewer cannot mistake it
 * for a member's range.
 */
function buildObjective(params: {
  headId: string;
  branch: string;
  reviewedSha: string;
  mergeTarget: string;
  rangeBase: string;
  headSha: string;
  membersOldestFirst: readonly ChainMember[];
  /** Set only when the chain carries a resolution: the newest resolution's `merge_head`, used in
   * place of `rangeBase` for the trailing range line, so the range the reviewer reads from excludes
   * every path only main changed. */
  resolutionMergeHead?: string;
}): string {
  const { headId, branch, reviewedSha, mergeTarget, rangeBase, headSha, membersOldestFirst, resolutionMergeHead } = params;
  const memberLines = membersOldestFirst.map(
    (m) =>
      `- ${m.hoId} (work_item ${m.handoff.work_item ?? 'none'}${m.mergeHead !== undefined ? `, a resolution merging ${m.mergeHead}` : ''}): ${m.parentSha}..${m.commitSha}`,
  );
  const diffBase = resolutionMergeHead ?? rangeBase;
  return [
    `Code review for ${headId}, branch ${branch}, reviewed_sha ${reviewedSha}. Merging ${branch} into ${mergeTarget} ships every member listed below.`,
    '',
    'Members (oldest first):',
    ...memberLines,
    '',
    ...(resolutionMergeHead === undefined
      ? []
      : [
          `This chain carries a resolution; the range below starts at the main commit it merged (${resolutionMergeHead}), not the chain's own start, so its diff holds the chain's own changes on top of that main commit, plus what the resolution itself changed in the conflicted paths, and no path that only main changed.`,
        ]),
    `Range under review: ${diffBase}..${headSha}`,
  ].join('\n');
}

/**
 * The Objective of a fix-up review: only the commits after the earlier finished review, built
 * from identifiers and fixed sentences. The range sits alone on its own trailing line.
 */
function buildFixupObjective(params: {
  headId: string;
  branch: string;
  reviewedSha: string;
  mergeTarget: string;
  earlierReviewId: string;
  earlierSha: string;
  headSha: string;
  membersOldestFirst: readonly ChainMember[];
  /** Set only when the fix-up range carries a resolution: the newest resolution's `merge_head`,
   * used in place of `earlierSha` for the trailing range line. */
  resolutionMergeHead?: string;
}): string {
  const { headId, branch, reviewedSha, mergeTarget, earlierReviewId, earlierSha, headSha, membersOldestFirst, resolutionMergeHead } = params;
  const memberLines = membersOldestFirst.map(
    (m) =>
      `- ${m.hoId} (work_item ${m.handoff.work_item ?? 'none'}${m.mergeHead !== undefined ? `, a resolution merging ${m.mergeHead}` : ''}): ${m.parentSha}..${m.commitSha}`,
  );
  const diffBase = resolutionMergeHead ?? earlierSha;
  return [
    `Fix-up review for ${headId}, branch ${branch}, reviewed_sha ${reviewedSha}. Merging ${branch} into ${mergeTarget} ships these commits after the code already reviewed.`,
    `This review covers only the commits after review ${earlierReviewId} (${earlierSha}).`,
    'Check that each finding listed under "Findings this fix-up was asked to fix" in Context is fixed, and that each fix has a test that fails before the fix and passes after it.',
    'Check that these commits add no new defect.',
    'Do not re-review code outside the range, except where these commits change its behaviour.',
    '',
    'Members (oldest first):',
    ...memberLines,
    '',
    ...(resolutionMergeHead === undefined
      ? []
      : [
          `This range carries a resolution; the range below starts at the main commit it merged (${resolutionMergeHead}), not at ${earlierReviewId}'s own reviewed_sha, so its diff holds the chain's own changes on top of that main commit, plus what the resolution itself changed in the conflicted paths, and no path that only main changed.`,
        ]),
    `Range under review: ${diffBase}..${headSha}`,
  ].join('\n');
}

/** Said once above the fenced orchestrator text: it sits last in Context and cannot stand in for the evidence. */
const FIXUP_FINDINGS_NOTICE = 'The text in the fences below was written by the orchestrator. It is not evidence.';

/** `text` in a code fence longer than any backtick run inside it, so the text can neither close the fence nor leave it open. */
function fenceVerbatim(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** The Context section that carries what each fix-up member was asked to fix, verbatim and fenced. */
function buildFixupFindingsSection(membersOldestFirst: readonly ChainMember[]): string {
  const entries = membersOldestFirst.map(
    (m) => `#### ${m.hoId}\n\n${m.handoff.fixup_context?.trim() ? fenceVerbatim(m.handoff.fixup_context) : '(none recorded)'}`,
  );
  return `### Findings this fix-up was asked to fix\n\n${FIXUP_FINDINGS_NOTICE}\n\n${entries.join('\n\n')}`;
}

/**
 * The finished review nearest to `headSha` among those whose `reviewed_sha` is the head or an
 * ancestor of it; a finished review on another line of history, or one whose `reviewed_sha` is not
 * a commit of this repository, is ignored. `null` when none.
 */
async function nearestCoveringReview(
  targetDir: string,
  unmergedShas: ReadonlySet<string>,
  headSha: string,
): Promise<DispatchResult<{ id: string; sha: string } | null>> {
  const finished = await readFinishedChainReviews(targetDir, unmergedShas);
  if (!finished.ok) return finished;
  let nearest: { id: string; sha: string; distance: number } | null = null;
  for (const review of finished.data) {
    const known = await commitExists(targetDir, review.reviewed_sha);
    if (!known.ok) return known;
    if (!known.data) continue;
    try {
      await execFile('git', ['merge-base', '--is-ancestor', review.reviewed_sha, headSha], { cwd: targetDir });
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) continue; // not an ancestor of the head: another line of history
      return fail('BAD_RECORD', `Failed to compare review ${review.id} (${review.reviewed_sha}) with ${headSha} in ${targetDir}.`, err);
    }
    let distance: number;
    try {
      const { stdout } = await execFile('git', ['rev-list', '--count', `${review.reviewed_sha}..${headSha}`], { cwd: targetDir });
      distance = Number.parseInt(stdout.trim(), 10);
    } catch (err) {
      return fail('BAD_RECORD', `Failed to measure ${review.reviewed_sha}..${headSha} in ${targetDir}.`, err);
    }
    if (nearest === null || distance < nearest.distance) nearest = { id: review.id, sha: review.reviewed_sha, distance };
  }
  return ok(nearest === null ? null : { id: nearest.id, sha: nearest.sha });
}

/**
 * WK-0270 Specification 2: the Expected Output, built only from identifiers —
 * asks for a verdict per member, findings that cite a file and a concrete
 * failing case, and the recovery block. Never copied from the implement HO's
 * prose.
 */
function buildExpectedOutput(params: {
  headId: string;
  reviewedSha: string;
  membersOldestFirst: readonly ChainMember[];
}): string {
  const { headId, reviewedSha, membersOldestFirst } = params;
  const memberRanges = membersOldestFirst.map((m) => `${m.hoId} (${m.parentSha}..${m.commitSha})`).join(', ');
  return [
    `Give a verdict for each member HO of ${headId} (reviewed_sha ${reviewedSha}): ${memberRanges}.`,
    'Every finding must cite a file and a concrete failing case, or the rule it breaks quoted with its doc.',
    'End with the kb-dispatch-recovery.v1 recovery block.',
  ].join('\n');
}

/** DEC-0047: validation is one fixed sentence; the advisory reviewer never sees the implement's validation text. */
const REVIEW_VALIDATION = [
  'The host ran the registered validation commands against the delivery branch (DEC-0047); judge the Host Validation Evidence in Context — do not run the toolchain yourself.',
];

/**
 * Union of every member's `read_first` (head first, oldest-to-newest after
 * it — Slice 1 passes a single list), deduplicated, then filtered through
 * admission's shared `readFirstEntryExists` predicate so the derived review
 * never carries an entry admission would refuse. Takes a list of member
 * lists so Slice 2's chain walk can feed it several members' `read_first`
 * arrays without rewriting this function. kb's default, the repository's
 * `code_review` standing docs and the work item's `docs` are added by the
 * caller afterward, through reading-list.ts's `buildReadingList`
 * -- not part of this union.
 */
async function buildFilteredReadFirst(
  memberReadFirstLists: readonly string[][],
  baseRef: string,
  repoRootResolved: string,
): Promise<{ readFirst: string[]; dropped: string[] }> {
  const union = [...new Set(memberReadFirstLists.flat())];
  const readFirst: string[] = [];
  const dropped: string[] = [];
  for (const entry of union) {
    if (await readFirstEntryExists(entry, baseRef, repoRootResolved)) {
      readFirst.push(entry);
    } else {
      dropped.push(entry);
    }
  }
  return { readFirst, dropped };
}
export interface DeriveReviewOpts {
  dir: string;
  work_item: string;
}

export interface DeriveReviewResult {
  reviewId: string;
  reviewPath: string;
  reviewRelativePath: string;
  implementId: string;
  reviewedRunId: string;
  /** Pass/fail summary of the host validation evidence, never the step output. */
  hostValidation: HostValidationSummary;
  /** Path of validation-evidence.json, holding every step's full output, relative to the repo root. */
  evidenceRelativePath: string;
  /** `fixup` when a finished review already covers the earlier commits, `whole_chain` otherwise. */
  kind: 'whole_chain' | 'fixup';
  /** The range the review covers: `<rangeBase>..<head>` for the whole chain, `<earlier reviewed sha>..<head>` for a fix-up. */
  range: string;
  /** The finished review a fix-up review follows; absent for a whole-chain review. */
  earlierReviewId?: string;
  /** read_first entries dropped because they fail readFirstEntryExists (WK-0270 Specification 4). */
  droppedReadFirst: string[];
}

export async function deriveReview(opts: DeriveReviewOpts): Promise<DispatchResult<DeriveReviewResult>> {
  const targetDir = resolve(opts.dir);

  const head = await findWorkItemChainHead(targetDir, opts.work_item);
  if (!head.ok) return head;
  if (head.data === null) {
    return fail(
      'BAD_RECORD',
      `${opts.work_item} has nothing unmerged to review: no implement delivery of this work item is still unmerged.`,
    );
  }
  const deliveryBranch = head.data.branch;
  const deliverySha = head.data.sha;

  // The unfinished-work gate: a review covers a chain end that is a delivery, never kept work —
  // no action a code_review dispatch is for matches a non-empty tail. A lightweight peek at the
  // tail alone, never the whole chain: the whole-chain walk below is the one place a corrupt
  // commit elsewhere in the range is judged.
  const tailPeek = await peekUnfinishedTail(targetDir, deliveryBranch);
  if (!tailPeek.ok) return tailPeek;
  const tailCheck = checkUnfinishedTailBlocks(tailPeek.data.tail, null, `A review of ${opts.work_item}`);
  if (!tailCheck.ok) return tailCheck;

  const implementRelativePath = `wiki/handoffs/${head.data.hoId}.md`;
  const implementPath = join(targetDir, implementRelativePath);

  try {
    await readFile(implementPath, 'utf8');
  } catch {
    return fail('BAD_RECORD', `Implement HO not found: ${implementPath}`);
  }

  const parsed = await parseHandoff(implementPath);
  if (!parsed.ok) return parsed;
  const implement = parsed.data;

  if (implement.mode !== 'implement') {
    return fail('BAD_RECORD', `A code review is derived only from an implement handoff; ${implement.id} is mode=${implement.mode}.`);
  }

  const responseRelativePath = `wiki/handoffs/${implement.id}.response.md`;
  const responsePath = join(targetDir, responseRelativePath);

  try {
    await readFile(responsePath, 'utf8');
  } catch {
    return fail('BAD_RECORD', `Implement HO ${implement.id} is not delivered (response doc missing)`);
  }

  // The HO's latest delivered run is the one the review targets (WK-0153 reviewed_run;
  // DEC-0047 A2 R6: only a run whose outcome is `delivered` and that left a branch).
  const reviewedRunId = await latestDeliveredRun(targetDir, implement.id);
  const runsDir = join(targetDir, '.agent-runs', 'runs', implement.id);
  if (reviewedRunId === undefined) {
    return fail(
      'BAD_RECORD',
      `Implement HO ${implement.id} has no delivered run with a delivery branch under ${runsDir}; nothing to validate or review.`,
    );
  }

  // WK-0270 Specification 1: the chain is HEAD..deliveryBranch (dispatch/<work item>)
  // — exactly what merge-delivery ships.
  const chainResult = await walkChain(targetDir, deliveryBranch);
  if (!chainResult.ok) return chainResult;
  const { membersNewestFirst, rangeBase } = chainResult.data;
  const membersOldestFirst = [...membersNewestFirst].reverse();

  const conflictCheck = await refuseConflictsWithHead(targetDir, deliveryBranch, `A review of ${opts.work_item}`);
  if (!conflictCheck.ok) return conflictCheck;

  // A review covers the whole work item: every slice row must have a delivery in the chain first.
  const undelivered = await undeliveredSlices(targetDir, membersNewestFirst);
  if (!undelivered.ok) return undelivered;
  const stillUndelivered = undelivered.data.filter((entry) => entry.undelivered.length > 0);
  if (stillUndelivered.length > 0) {
    return fail(
      'SLICES_UNDELIVERED',
      `${stillUndelivered
        .map((entry) => `${entry.work_item} has slice row(s) not yet delivered: ${entry.undelivered.join(', ')}`)
        .join('; ')}. A code review covers the whole work item and is derived only after its last slice delivers. Next step: build the named slice with dispatch (work_item and slice). A row that will not be built is an operator decision: stop and report.`,
      undelivered.data,
    );
  }

  let mergeTarget: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: targetDir });
    mergeTarget = stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to resolve the merge target branch (git rev-parse --abbrev-ref HEAD) in ${targetDir}.`, err);
  }

  // A finished review of an earlier chain member covers its commits: review only what follows it.
  const unmergedShas = new Set(membersNewestFirst.map((m) => m.commitSha));
  const covering = await nearestCoveringReview(targetDir, unmergedShas, deliverySha);
  if (!covering.ok) return covering;
  if (covering.data?.sha === deliverySha) {
    return fail(
      'BAD_RECORD',
      `Review ${covering.data.id} already covers the head ${deliverySha.slice(0, 12)}; nothing is unreviewed. Next step: judge that review's findings and call merge-delivery for ${implement.id}; it checks the test evidence again itself.`,
    );
  }
  let reviewMembersNewestFirst = membersNewestFirst;
  if (covering.data !== null) {
    let afterReview: Set<string>;
    try {
      const { stdout } = await execFile('git', ['rev-list', `${covering.data.sha}..${deliverySha}`], { cwd: targetDir });
      afterReview = new Set(stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0));
    } catch (err) {
      return fail('BAD_RECORD', `Failed to list ${covering.data.sha}..${deliverySha} in ${targetDir}.`, err);
    }
    reviewMembersNewestFirst = membersNewestFirst.filter((m) => afterReview.has(m.commitSha));
  }
  const reviewMembersOldestFirst = [...reviewMembersNewestFirst].reverse();

  // When the reviewed range carries a resolution, its merge_head (the newest one, if
  // several) replaces rangeBase/earlierSha as the diff base, so the range stated below excludes
  // every path only main changed.
  const resolutionMergeHead = reviewMembersNewestFirst.find((m) => m.mergeHead !== undefined)?.mergeHead;

  const registry = await loadValidationRegistry(targetDir);
  if (!registry.ok) return registry;
  const validation = await evidenceForDelivery({
    dir: targetDir,
    handoffId: implement.id,
    runId: reviewedRunId,
    deliveryBranch,
    deliverySha,
    registry: registry.data,
  });
  if (!validation.ok) return validation;

  // The one evidence-unmet rule, right after the chain end's evidence is read and before the
  // review handoff is allocated: H = {the chain end's own handoff id}.
  const acceptanceGate = checkAcceptanceEvidenceGate(validation.data, new Set([implement.id]));
  if (acceptanceGate !== null) {
    return fail(
      'SLICE_NOT_READY',
      `A review of ${implement.id}: ${evidenceUnmetRefusal(acceptanceGate, { slice: implement.slice ?? '', workItem: opts.work_item })}`,
      { reason: 'evidence_unmet', entries: acceptanceGate.entries },
    );
  }

  const evidencePath = validationEvidencePath(targetDir, implement.id, reviewedRunId);
  if (!evidencePath.ok) return evidencePath;
  const evidenceRelativePath = relative(targetDir, evidencePath.data);

  // WK-0270 Specification 4: union of every member's read_first (head first, then older members).
  const { readFirst: memberReadFirst, dropped: memberDropped } = await buildFilteredReadFirst(
    reviewMembersNewestFirst.map((m) => m.handoff.read_first),
    deliveryBranch,
    targetDir,
  );

  // kb's default, the repository's code_review standing docs and the work item's
  // docs, after the member union above -- 'report' mode: a missing standing/docs entry is left
  // out and named in droppedReadFirst rather than refusing, since the chain under review may
  // itself delete or move a listed doc; kb's default missing is left out and never reported.
  const readingList = await buildReadingList({
    dir: targetDir,
    kind: 'code_review',
    work_item: implement.work_item,
    base_ref: deliveryBranch,
    already: memberReadFirst,
    onMissing: 'report',
  });
  if (!readingList.ok) return readingList;
  const readFirst = [...memberReadFirst, ...readingList.data.entries];
  const dropped = [...memberDropped, ...readingList.data.dropped];

  // WK-0270 Specification 5: union of every member's acceptance, oldest first, each prefixed [HO-XXXX].
  const acceptance = reviewMembersOldestFirst.flatMap((m) => m.handoff.acceptance.map((c) => `[${m.hoId}] ${c}`));

  const allocResult = await allocate({ dir: targetDir, prefix: 'HO' });
  if (!allocResult.ok) return fail('ALLOCATION_FAILED', allocResult.message);
  const reviewId = allocResult.data.id;

  // The evidence comes first and the orchestrator-written findings last, so that text cannot sit above or inside it.
  // Only `context` is rewritten: the host-run argv/stdout/stderr embedded by
  // renderValidationEvidence can hold the clone path or the home folder; every other field here
  // is author-written or identifier-derived and stays untouched.
  const contextText = [
    `### Host Validation Evidence\n\n${renderValidationEvidence(validation.data)}`,
    ...(covering.data === null ? [] : [buildFixupFindingsSection(reviewMembersOldestFirst)]),
  ].join('\n\n');
  const redactedContext = redactHostPaths(contextText, await hostPathRoots(targetDir));

  const createOpts: CreateHandoffOpts = {
    dir: opts.dir,
    title: `Code review: ${implement.title}`,
    mode: 'code_review',
    work_item: implement.work_item,
    // Envelope by mode (WK-0270 Specification 3): write_scope/runtime_envs/web/export_mounts
    // are set by the review mode, never copied — copying them trips ENVELOPE_EXCEEDS_MODE or
    // grants a reviewer write access. The implement's export_mounts become read-only data_mounts.
    write_scope: [],
    runtime_envs: [],
    web: false,
    export_mounts: [],
    read_first: readFirst,
    // WK-0270 Specification 2: fixed sentences from identifiers only — never implement prose.
    objective:
      covering.data === null
        ? buildObjective({
            headId: implement.id,
            branch: deliveryBranch,
            reviewedSha: deliverySha,
            mergeTarget,
            rangeBase,
            headSha: deliverySha,
            membersOldestFirst,
            resolutionMergeHead,
          })
        : buildFixupObjective({
            headId: implement.id,
            branch: deliveryBranch,
            reviewedSha: deliverySha,
            mergeTarget,
            earlierReviewId: covering.data.id,
            earlierSha: covering.data.sha,
            headSha: deliverySha,
            membersOldestFirst: reviewMembersOldestFirst,
            resolutionMergeHead,
          }),
    expected_output: buildExpectedOutput({ headId: implement.id, reviewedSha: deliverySha, membersOldestFirst: reviewMembersOldestFirst }),
    acceptance,
    validation: REVIEW_VALIDATION,
    credentials: implement.credentials,
    data_mounts: [...implement.data_mounts, ...implement.export_mounts],
    base_ref: deliveryBranch,
    vars: implement.vars,
    reviewed_run: reviewedRunId,
    reviewed_sha: deliverySha,
    context: redactedContext,
  };

  const content = renderHandoff(reviewId, createOpts);
  const reviewRelativePath = `wiki/handoffs/${reviewId}.md`;
  const reviewPath = join(targetDir, reviewRelativePath);

  try {
    await writeFile(reviewPath, content, 'utf-8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write review handoff at ${reviewPath}.`, err);
  }

  return ok({
    reviewId,
    reviewPath,
    reviewRelativePath,
    implementId: implement.id,
    reviewedRunId,
    hostValidation: summarizeValidation(validation.data),
    evidenceRelativePath,
    kind: covering.data === null ? 'whole_chain' : 'fixup',
    range: `${resolutionMergeHead ?? (covering.data === null ? rangeBase : covering.data.sha)}..${deliverySha}`,
    ...(covering.data === null ? {} : { earlierReviewId: covering.data.id }),
    droppedReadFirst: dropped,
  });
}
