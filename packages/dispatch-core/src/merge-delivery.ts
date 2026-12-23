/**
 * `merge-delivery` MCP tool. Given a work item whose one branch,
 * `dispatch/<work item>` (`findWorkItemChainHead` reads its tip, the same
 * lookup `dispatch` with `mode: code_review` uses), has passed code review,
 * merges that branch into the current branch and deletes it. Local only — no
 * remote push; push is the operator's decision.
 *
 * Every slice, and every fix-up, lands as its own commit on that one
 * branch, so `HEAD..dispatch/<work item>` carries every member. A work item
 * with no unmerged delivery refuses `BAD_RECORD`, naming the work item; while
 * an implement run of the work item is active (`findActiveWorkItemRun`), the
 * merge refuses `ACTIVE_RUN_EXISTS`, naming the run and its handoff, before
 * anything else is checked.
 *
 * Trust boundary: a chain commit is recognised as a dispatch delivery by its
 * commit subject and its handoff's mode, not by a recorded run sha, so write
 * access to the repository is trusted. Judgments cover `code_review` findings
 * only; `redteam` handoffs are not judged at merge.
 *
 * Preconditions, checked in order, fail closed throughout:
 *   1. The work item resolves to its branch (`findWorkItemChainHead`),
 *      `dispatch/<work item>`, unmerged with `HEAD`; no implement run
 *      of the work item is active.
 *   2. Review evidence: the governing review is the newest FINISHED
 *      `code_review` HO in `wiki/handoffs/` whose `reviewed_sha` is a commit of
 *      `HEAD..dispatch/<work item>` (the head included). A review with no
 *      `reviewed_sha`, or whose `reviewed_sha` is reachable from `HEAD` (an
 *      earlier, merged round), counts for no chain. Finished (chain-reviews.ts)
 *      means its response doc (`<review_id>.response.md`) exists, records a run
 *      that completed (`outcome: delivered`), and holds a valid block or a
 *      non-empty report, and carries at least one of the evidence stamps below; a review that was derived and never finished, or whose
 *      run failed, timed out or was cancelled, is ignored for governing and
 *      judging. When the chain has reviews and none is finished, the merge
 *      refuses, naming each one and its state. Evidence is read from the response doc's frontmatter
 *      (`recovery_outcome`, `recovery_valid`, `worker_report_chars` — stamped by
 *      capture.ts's `writeResponseDoc`), never re-derived by parsing the
 *      rendered markdown body (the old `## Worker Report` regex stopped at the
 *      first `\n## `, which is the worker's own heading when its report starts
 *      with one). A `recovery_valid: true` doc merges with `verdict:
 *      'structured'` whatever its outcome: a review advises, it does not veto
 *      (see 5). code_review/redteam is prose-first, so an absent or invalid
 *      block is not itself a gate — when `worker_report_chars > 0`, the merge
 *      proceeds with `verdict: 'advisory'` (the orchestrator/operator reads the
 *      prose). Only a missing review HO or no finished review refuses.
 *      A review handoff file that cannot be read or parsed and whose frontmatter's
 *      `reviewed_sha` is a commit of the chain refuses too: a hidden review must not change
 *      which review governs.
 *   3. Commits after the review: its `reviewed_sha` is the head or an ancestor of
 *      it, and every later commit is a dispatch delivery (a hand edit refuses, no
 *      override).
 *   4. Chain walk: every commit in the range is a chain member (`walkChain`). Every chain member
 *      after the governing review's `reviewed_sha` must be a fix-up (its handoff carries
 *      `fixup_context`); a new slice after the review refuses, and no override applies.
 *      Unconditionally (not only when the review carries a `reviewed_sha`): every slice row of the
 *      chain members' work item(s) must have a delivery in the chain (`undeliveredSlices`): a row
 *      is delivered only by a delivery — a chain member's, or one already merged into `HEAD` — and
 *      never by its own status cell. A row with no delivery whose status is closed is not required;
 *      a required row with no delivery refuses `SLICES_UNDELIVERED`, naming each work item and its
 *      undelivered rows, and no override clears it. The result reports `slicesNotRequired`, one
 *      entry per row the chain did not require, with that row's status.
 *   5. Judgments: every finding of every finished `code_review` on the chain that
 *      has a valid structured block (stamped in the response doc's
 *      `recovery_findings` frontmatter) needs exactly one judgment — `fix`,
 *      `dismiss` or `defer`; `dismiss` and `defer` carry a reason; a `fix` needs
 *      that review's `reviewed_sha` to be part of the branch and a delivery after
 *      it. Any gap refuses before anything is committed. The judgments are
 *      committed as `<id>.judgments.json` before the merge. An `override` never
 *      substitutes for a judgment.
 *   6. The working tree is clean within the merge's change set — not
 *      repo-wide. Anything staged (the index differs from HEAD) refuses
 *      outright, listing the staged paths: git aborts any merge whose index
 *      differs from HEAD regardless of which paths are involved (git-merge(1)
 *      PRE-MERGE CHECKS). Otherwise, only a dirty path (unstaged or
 *      untracked) that collides with the paths `git diff HEAD...<branch>`
 *      reports — exact match, or either path a directory prefix of the
 *      other, matching git's own refusal on a local/branch path clash —
 *      refuses, listing just the colliding paths. An unrelated dirty file
 *      anywhere else in the repo never blocks the merge. Also here: every
 *      work-item record this merge will rewrite after merging (a
 *      `statusWrites` row) must itself have no uncommitted edits right now —
 *      a dirty one refuses `DIRTY_REPO` naming the file, before anything is
 *      committed.
 *   7. Host validation evidence: the evidence is the chain head's — `evidenceForDelivery`
 *      for the head's latest delivered run and the head sha, reused when it
 *      passed for that sha and registry, produced now otherwise (a stored file
 *      that is unreadable or malformed counts as stale and is rewritten). An empty
 *      registry (absent, or a loaded registry with no commands) refuses
 *      `NO_VALIDATION_REGISTRY` before any step runs, checked after the stamp and
 *      delivered-run checks below. Missing stamps on the review, a head with no
 *      delivered run, evidence that cannot be produced, evidence of another run, or
 *      a failing outcome refuse `ADMISSION_FAILED` unless the caller passes an
 *      `override` with a reason; the override's provenance is committed fail-closed
 *      (isolated index) before the merge, so an override merge is distinguishable
 *      from a gated one in history. The result reports `validationSteps`, the
 *      number of steps the evidence holds (0 when no command is registered, which
 *      only happens under an override).
 *      Right after this branch-head gate, and only when it found no problem: build the merge
 *      result of the gated sha into main's current head without touching main.
 *      A fast-forward needs none of this — the delivery's own tree already covers it. Otherwise,
 *      when the merge result's tree differs from the branch head's own tree in a path outside the
 *      wiki records, run the same registry against an unreferenced merge commit of that result
 *      (`evidenceForMergeResult`), reusing a stored pass under the same registry for a
 *      record-equal tree, never running a registered command twice for one merge. A red or
 *      unproducible result is an overridable problem exactly like the branch-head's own, joining
 *      the same list; this gate never fires when the registry is empty (`NO_VALIDATION_REGISTRY`
 *      stays the branch-head gate's own code) or when a real text conflict already refused the
 *      merge result before any validation ran.
 *   8. Records: the override record and the judgments record are committed; the judgments
 *      record is also committed — carrying `slices_not_required`, even with no review
 *      findings — whenever the merge leaves a row out (`slicesNotRequired` not empty).
 *   9. The merge succeeds — a fast-forward, or `git merge --ff-only` to a commit built with
 *      `commit-tree` on the merge result validated above — with no conflict; a conflict between
 *      the branch and main is caught earlier, before any record is committed, never here. Right
 *      before main moves, the code paths between the validated tree and the commit main would
 *      move to must be empty: a change outside the wiki records that landed on main while the
 *      merge was checked refuses instead of moving main to an unvalidated tree. A failing merge
 *      is refused and surfaced to the operator with git's output and the record files already
 *      committed. The merge names the gated sha, never the branch name.
 *  10. After the merge succeeds and the merged branches are deleted: each work item with a
 *      `statusWrites` row is re-checked for uncommitted edits, then has `done` written into
 *      each such row's cell (`setSliceStatus`) and committed in one commit. A failure here
 *      (a now-dirty record, a write failure, or a commit failure) never turns the merge into
 *      a failure — the merge already happened — and is reported in the result's
 *      `sliceStatus.error`; no dispatch gate reads `done` from these cells either way.
 *
 * Only after step 9 passes is the delivery branch deleted. Git behavior relied on here (a
 * fast-forward, or `git merge --ff-only` to a commit built with `commit-tree`, lands cleanly with
 * no interactive editor invoked when spawned with no TTY, and refuses outright — no `MERGE_HEAD`,
 * working tree unchanged — the instant main is no longer a descendant of that commit's own first
 * parent; `git branch -d` succeeds immediately after the branch that authored it has just been
 * merged) was captured against a real repo via `execFile`, not assumed.
 */
import { execFile as execFileCb } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { setSliceStatus } from '@kb/wiki-core';

import { porcelainPaths } from './admission.js';
import { commitPaths, hostPathRoots, redactHostPaths } from './commit-artifacts.js';
import {
  checkUnfinishedTailBlocks,
  DISPATCH_COMMIT_SUBJECT,
  findActiveWorkItemRun,
  findWorkItemChainHead,
  latestDeliveredRun,
  peekUnfinishedTail,
  trialMerge,
  UNFINISHED_COMMIT_SUBJECT,
  undeliveredSlices,
  walkChain,
  type ChainMember,
  type UndeliveredSlicesEntry,
} from './work-item-chain.js';
import { type Handoff } from './ho.js';
import { commitExists, parseResponseDocFrontmatter, readChainReviews } from './chain-reviews.js';
import type { DispatchResult } from './errors.js';
import { ok, fail } from './errors.js';
import {
  checkAcceptanceEvidenceGate,
  codePathsBetween,
  evidenceForDelivery,
  evidenceForMergeResult,
  evidenceUnmetRefusal,
  mergeResultGateRefusal,
  validationGateRefusal,
  type EvidenceUnmetGate,
  type MergeValidationEvidence,
  type ValidationEvidence,
  type ValidationStepResult,
} from './host-validation.js';
import { loadValidationRegistry, validationRegistryFingerprint } from './repo-config.js';
import { FINDING_SEVERITIES } from './recovery-block.js';

const execFile = promisify(execFileCb);

/**
 * Operator override of the host-validation gate (DEC-0047 A2 R8). `actor` is
 * self-reported and NOT authenticated — no identity exists on the MCP path —
 * and is recorded as such alongside the call surface.
 */
export interface MergeOverride {
  reason: string;
  actor: string;
  surface: 'mcp' | 'cli' | 'api';
}

/** The orchestrator's call on one review finding. */
export const FINDING_JUDGMENTS = ['fix', 'dismiss', 'defer'] as const;
export type FindingJudgment = (typeof FINDING_JUDGMENTS)[number];

export interface MergeJudgment {
  /** The review handoff id; may be omitted only when exactly one review on the chain has findings. */
  review?: string;
  finding: string;
  judgment: FindingJudgment;
  /** Required (non-blank) for `dismiss` and `defer`. */
  reason?: string;
}

export interface MergeDeliveryOpts {
  dir: string;
  work_item: string;
  override?: MergeOverride;
  judgments?: MergeJudgment[];
}

export interface MergeDeliveryResult {
  mergedBranch: string;
  mergeSha: string;
  reviewId: string;
  reviewOutcome: string;
  /**
   * 'structured' when a valid `kb-dispatch-recovery.v1` block drove the outcome; 'advisory'
   * when the merge proceeded on prose-only review evidence — DEC-0037: the block is optional
   * structured metadata for code_review/redteam, never a gate. Optional for backward
   * compatibility with callers written before this field existed.
   */
  verdict?: 'structured' | 'advisory';
  /** WK-0294: `evidence` when host validation gated the merge; `override` when an operator override did. */
  gate: 'evidence' | 'override';
  /** The sha that was merged — the evidence sha (or the branch head under an override with no evidence). */
  mergedSha: string;
  /** The merge result's own tree (T) — the delivery's own tree for a fast-forward. */
  mergeTree: string;
  /** The tree a passing run actually covers (V); `null` when an override record was committed. */
  validatedTree: string | null;
  /** Which evidence covers `mergeTree`: the branch head's own (fast-forward or a record-equal merge), a merge-result run, or an override. */
  mergeTreeValidation: 'branch_evidence' | 'merge_evidence' | 'override';
  /** Repo-relative path of the committed override provenance record; set only when `gate` is `override`. */
  overrideRecord?: string;
  /** Judgments recorded for the chain's review findings; all zero when no review has findings. */
  judgments: { total: number; fix: number; dismiss: number; defer: number };
  /** Repo-relative path of the committed judgments record; set whenever the record is committed (a review had findings, or the merge left a row out — slicesNotRequired not empty). */
  judgmentsRecord?: string;
  /** Finished `code_review` handoffs on chain members. */
  reviewCount: number;
  /** Implement delivery members of the chain (the head included). */
  implementDeliveries: number;
  /** Delivery branches (the head's and fully merged intermediate members') deleted after the merge. */
  deletedBranches: string[];
  /** Delivery branches that were left in place, each with the reason. */
  keptBranches: { branch: string; reason: string }[];
  /** Validation steps (setup included) the gating evidence holds; 0 now means no evidence gated the merge, which only happens under an override. */
  validationSteps: number;
  /** Slice rows the chain did not require — a closed status with no delivery (a `done` cell never makes a row not required) — with that row's status; empty when there is none. */
  slicesNotRequired: { work_item: string; slice: string; status: string }[];
  /** Slice-status cell writes after the merge: each row set to `done` and committed, the commit, or why neither happened. A failure here never turns the merge into a failure. */
  sliceStatus: { written: { work_item: string; slice: string; status: string }[]; commit: string | null; error?: string };
}

/** One finding of a review, as capture.ts stamps it into the response doc's `recovery_findings` frontmatter. */
interface ReviewFinding {
  id: string;
  title: string;
  severity: string;
  blocking: boolean;
}

/** The stamped `recovery_findings` JSON line; a malformed value is a failure, never "no findings". */
function parseStampedFindings(raw: string, reviewId: string): DispatchResult<ReviewFinding[]> {
  const malformed = (why: string, cause?: unknown): DispatchResult<ReviewFinding[]> =>
    fail('ADMISSION_FAILED', `Review ${reviewId} response doc has a malformed recovery_findings field: ${why}`, cause);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return malformed('not valid JSON', err);
  }
  if (!Array.isArray(parsed)) return malformed('not a JSON array');
  const findings: ReviewFinding[] = [];
  const seen = new Set<string>();
  for (const entry of parsed as unknown[]) {
    const f = entry as Partial<ReviewFinding> | null;
    if (
      typeof f !== 'object' || f === null ||
      typeof f.id !== 'string' || f.id === '' ||
      typeof f.title !== 'string' ||
      typeof f.severity !== 'string' ||
      typeof f.blocking !== 'boolean'
    ) {
      return malformed('every entry needs a string id, title, severity and a boolean blocking');
    }
    if (seen.has(f.id)) return malformed(`lists finding id ${f.id} twice`);
    seen.add(f.id);
    findings.push({ id: f.id, title: f.title, severity: f.severity, blocking: f.blocking });
  }
  return ok(findings);
}

/**
 * shortcut: parses the `### Findings` table that capture.ts's `formatRecoveryBlockSection`
 * rendered into the body of response docs written before the `recovery_findings` stamp existed
 * (rows `| id | severity | yes/no | title |`, inside the last `## Recovery Signal` section only);
 * remove when no unmerged chain predates the stamp. The table is read from a host-rendered section of a
 * response whose summary text above it is worker-written. A row that does not match refuses.
 */
function parseLegacyFindings(content: string, outcome: string | undefined, reviewId: string): DispatchResult<ReviewFinding[]> {
  const refuse = (why: string): DispatchResult<ReviewFinding[]> =>
    fail(
      'ADMISSION_FAILED',
      `Review ${reviewId} response predates the findings stamp and its findings list could not be read (${why}) — dispatch a new review of the chain`,
    );
  const signal = content.replace(/\r\n/g, '\n');
  const section = signal.slice(signal.lastIndexOf('\n## Recovery Signal\n') + 1);
  const header = '### Findings\n| ID | Severity | Blocking | Title |\n|----|----------|----------|-------|\n';
  const at = section.indexOf(header);
  if (at === -1) return outcome === 'changes_requested' ? refuse('no findings table in the body') : ok([]);
  const row = new RegExp(`^\\| (.+?) \\| (${FINDING_SEVERITIES.join('|')}) \\| (yes|no) \\| (.*) \\|$`);
  const findings: ReviewFinding[] = [];
  for (const line of section.slice(at + header.length).split('\n')) {
    if (line === '') break;
    const m = row.exec(line);
    if (m === null) return refuse(`unreadable row "${line}"`);
    findings.push({ id: m[1]!, title: m[4]!, severity: m[2]!, blocking: m[3] === 'yes' });
  }
  return findings.length > 0 ? ok(findings) : refuse('empty findings table');
}

/**
 * Numeric id parsed from a handoff id like `HO-0142` — the ordering key
 * `selectLatestReview` uses. Returns `null` when the id doesn't match the
 * `HO-(\d{4,})` shape (four or more digits).
 */
function parseHandoffNumericId(id: string): number | null {
  const match = id.match(/^HO-(\d{4,})$/);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

/**
 * WK-0207: among a set of `code_review` HOs that all match the same delivery
 * branch, the newest matching review wins — never the first one encountered
 * in readdir order. Pure (no I/O); selects by the numeric id parsed from the
 * HO id, never by readdir order or file mtime. Returns `null` for an empty
 * candidate list.
 */
export function selectLatestReview(candidates: Handoff[]): Handoff | null {
  let latest: Handoff | null = null;
  let latestNumericId = -Infinity;
  for (const candidate of candidates) {
    const numericId = parseHandoffNumericId(candidate.id);
    if (numericId === null) continue;
    if (latest === null || numericId > latestNumericId) {
      latest = candidate;
      latestNumericId = numericId;
    }
  }
  return latest;
}

/**
 * The findings a review put in front of the orchestrator: those of a valid structured block
 * (the stamped `recovery_findings`, or for a doc that predates the stamp the table it rendered).
 * A review with no response doc, or an advisory (no valid block) one, has none.
 */
function readReviewFindings(reviewId: string, content: string | null): DispatchResult<{ outcome: string; findings: ReviewFinding[] }> {
  if (content === null) return ok({ outcome: '', findings: [] });
  const doc = parseResponseDocFrontmatter(content);
  if (doc.recoveryValid !== true) return ok({ outcome: '', findings: [] });
  const outcome = doc.recoveryOutcome ?? '';
  const found =
    doc.recoveryFindings !== undefined
      ? parseStampedFindings(doc.recoveryFindings, reviewId)
      : outcome === 'no_findings'
        ? ok<ReviewFinding[]>([])
        : parseLegacyFindings(content, outcome, reviewId);
  return found.ok ? ok({ outcome, findings: found.data }) : found;
}

/**
 * Read the governing review's response doc frontmatter evidence fields
 * (no markdown re-parsing). The outcome never
 * refuses; the findings are judged separately. A missing/invalid block backed
 * by real review content (`worker_report_chars > 0`) returns `verdict: 'advisory'`
 * (the block is optional metadata, never a gate, for code_review/redteam). The
 * governing review is finished by construction, so an empty report or a doc with no
 * evidence stamps cannot reach here.
 */
function checkReviewEvidence(reviewId: string, content: string): DispatchResult<{ outcome: string; verdict: 'structured' | 'advisory' }> {
  const { recoveryOutcome, recoveryValid } = parseResponseDocFrontmatter(content);

  // A valid block passes whatever its outcome: a review advises; its findings are judged, not vetoed.
  if (recoveryValid === true) {
    return ok({ outcome: recoveryOutcome ?? '', verdict: 'structured' as const });
  }
  return ok({ outcome: 'advisory', verdict: 'advisory' as const });
}

/**
 * Commits `HEAD..branchSha` newest first with their subjects, read leniently
 * (no handoff parsing) so the review lookup and the commits-after-review check
 * can name a bad commit before `walkChain` rejects the range.
 */
async function listUnmergedCommits(dir: string, range: string): Promise<DispatchResult<{ sha: string; subject: string }[]>> {
  try {
    // --first-parent: a resolution's second parent is main's own history, merged in, never part of
    // the chain this walks -- the chain itself is always linear through first parents,
    // the same lineage walkChain follows, so this changes nothing for an ordinary linear range.
    const { stdout } = await execFile('git', ['log', '--first-parent', '--topo-order', '--format=%H%x09%s', range], { cwd: dir });
    return ok(
      stdout
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => {
          const [sha = '', ...subject] = line.split('\t');
          return { sha, subject: subject.join('\t') };
        }),
    );
  } catch (err) {
    return fail('BAD_RECORD', `Failed to list commits in ${range} in ${dir}.`, err);
  }
}

/**
 * The governing review is bound to `reviewedSha` (R). The head (S) may sit
 * past R only on dispatch implement deliveries: R must be S or an ancestor of
 * S, and every commit in `R..S` must carry a dispatch delivery subject. Any
 * other commit is unreviewed code, and an override cannot merge it.
 */
async function checkCommitsAfterReview(
  dir: string,
  handoffId: string,
  review: { id: string; sha: string },
  branchSha: string,
): Promise<DispatchResult<null>> {
  const moved = (detail: string): DispatchResult<null> =>
    fail(
      'ADMISSION_FAILED',
      `dispatch/${handoffId} is at ${branchSha}, but review ${review.id} was derived for ${review.sha} — the branch moved after the review was derived: ${detail}. Run dispatch with work_item and mode: code_review again to derive a fresh review of the new head; an override cannot merge an unreviewed head.`,
      { branchSha, reviewedSha: review.sha },
    );
  if (review.sha === branchSha) return ok(null);

  const known = await commitExists(dir, review.sha);
  if (!known.ok) return fail('ADMISSION_FAILED', known.message, known);
  if (!known.data) return moved(`${review.sha} is not a commit in the repository`);

  try {
    await execFile('git', ['merge-base', '--is-ancestor', review.sha, branchSha], { cwd: dir });
  } catch (err) {
    // `merge-base --is-ancestor` exits 1 for "not an ancestor"; any other failure is a git error.
    if ((err as { code?: unknown }).code === 1) return moved(`${review.sha} is not an ancestor of ${branchSha}`);
    return fail('ADMISSION_FAILED', `Failed to compare ${review.sha} with ${branchSha} in ${dir}.`, err);
  }

  const after = await listUnmergedCommits(dir, `${review.sha}..${branchSha}`);
  if (!after.ok) return after;
  const offender = after.data.find((c) => !DISPATCH_COMMIT_SUBJECT.test(c.subject) && !UNFINISHED_COMMIT_SUBJECT.test(c.subject));
  if (offender !== undefined) {
    return moved(`commit ${offender.sha} "${offender.subject}" is not a dispatch implement delivery`);
  }
  return ok(null);
}

/**
 * Only a fix-up may follow the governing review: every chain member whose commit comes after
 * `review.sha` (neither `review.sha` itself nor an ancestor of it) must carry a non-blank
 * `fixup_context` — `createHandoff` writes that field only for a fix-up. `membersNewestFirst` is
 * `walkChain`'s order, so the first offender named is the newest one. A new slice after the review
 * refuses; a review derived for the head handoff sits at the head and becomes the governing review,
 * which clears the refusal, so the message names that as the next step. No override applies.
 */
async function checkMembersAfterReviewAreFixups(
  dir: string,
  handoffId: string,
  review: { id: string; sha: string },
  membersNewestFirst: readonly ChainMember[],
): Promise<DispatchResult<null>> {
  for (const member of membersNewestFirst) {
    let afterReview: boolean;
    try {
      await execFile('git', ['merge-base', '--is-ancestor', member.commitSha, review.sha], { cwd: dir });
      afterReview = false; // at or before the review
    } catch (err) {
      // `merge-base --is-ancestor` exits 1 for "not an ancestor" (i.e. after the review); any other failure is a git error.
      if ((err as { code?: unknown }).code !== 1) {
        return fail('ADMISSION_FAILED', `Failed to compare ${member.commitSha} with ${review.sha} in ${dir}.`, err);
      }
      afterReview = true;
    }
    if (!afterReview) continue;
    if ((member.handoff.fixup_context ?? '').trim() !== '') continue;
    if (member.mergeHead !== undefined) {
      return fail(
        'ADMISSION_FAILED',
        `${member.commitSha} (${member.hoId}) is a resolution that merged main after review ${review.id} (reviewed_sha ${review.sha}) was derived — a resolution needs a review that covers it. Run dispatch with work_item and mode: code_review again — it derives a review of the head handoff, which becomes the governing review. An override cannot merge it.`,
        { commitSha: member.commitSha, hoId: member.hoId, reviewId: review.id, reviewedSha: review.sha },
      );
    }
    return fail(
      'ADMISSION_FAILED',
      `${member.commitSha} (${member.hoId}) is a new slice, not a fix-up — it carries no fixup_context, so review ${review.id} (reviewed_sha ${review.sha}) never saw this delivery. Run dispatch with work_item and mode: code_review again — it derives a review of the head handoff, which becomes the governing review. An override cannot merge it.`,
      { commitSha: member.commitSha, hoId: member.hoId, reviewId: review.id, reviewedSha: review.sha },
    );
  }
  return ok(null);
}

/** `path` is `other` itself, or sits inside the directory `other` names (or vice versa). */
function collidesWith(path: string, other: string): boolean {
  return path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`);
}

/**
 * Scoped dirty-repo check — replaces the old repo-wide refusal. Runs after
 * the branch is resolved, since the change set needs it.
 *
 * Staged paths (index differs from HEAD) refuse unconditionally: git aborts
 * any merge whose index differs from HEAD, regardless of path (git-merge(1)
 * PRE-MERGE CHECKS). Otherwise, a dirty path (unstaged or untracked) is only
 * a problem when it collides with the merge's change set — the paths
 * `git diff HEAD...<branch>` reports, renames off so a rename's old and new
 * paths both land in the set.
 */
async function checkScopedDirtyRepo(dir: string, branchName: string): Promise<DispatchResult<null>> {
  let stagedOut: string;
  try {
    const { stdout } = await execFile('git', ['diff', '--cached', '--name-only', '-z'], { cwd: dir });
    stagedOut = stdout;
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to run "git diff --cached --name-only -z" in ${dir}.`, err);
  }
  const stagedPaths = stagedOut.split('\0').filter((p) => p.length > 0);
  if (stagedPaths.length > 0) {
    return fail('DIRTY_REPO', 'Staged changes are present — refusing merge (git aborts any merge whose index differs from HEAD)', {
      dirtyPaths: stagedPaths,
    });
  }

  let dirtyPaths: string[];
  try {
    dirtyPaths = await porcelainPaths(dir, []);
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to run "git status --porcelain" in ${dir}.`, err);
  }
  if (dirtyPaths.length === 0) return ok(null);

  let changeSetOut: string;
  try {
    const { stdout } = await execFile('git', ['diff', '--name-only', '-z', '--no-renames', `HEAD...${branchName}`], { cwd: dir });
    changeSetOut = stdout;
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to compute the change set for ${branchName} in ${dir}.`, err);
  }
  const changeSet = changeSetOut.split('\0').filter((p) => p.length > 0);

  const collisions = dirtyPaths.filter((d) => changeSet.some((c) => collidesWith(d, c)));
  if (collisions.length > 0) {
    return fail('DIRTY_REPO', "A dirty path collides with the merge's change set — refusing merge", {
      dirtyPaths: collisions,
    });
  }
  return ok(null);
}

/**
 * Right after the scoped dirty-repo check, before anything is committed: every work item whose
 * `undeliveredSlices` entry has a non-empty `statusWrites` will have its record rewritten after the
 * merge (`writeSliceStatusAfterMerge`), so it must have no uncommitted edits right now. `git status
 * --porcelain` runs with `cwd` the `wiki/issues` directory, so git resolves the repository that
 * owns the wiki (the nested wiki repository in one wiki shape, the main repository in the other).
 * Any output refuses `DIRTY_REPO` naming the file; a git failure refuses `ADMISSION_FAILED` with
 * the cause.
 */
async function checkSliceRecordsClean(dir: string, entries: readonly UndeliveredSlicesEntry[]): Promise<DispatchResult<null>> {
  for (const entry of entries) {
    if (entry.statusWrites.length === 0) continue;
    const relativePath = `wiki/issues/${entry.work_item}.md`;
    let stdout: string;
    try {
      const result = await execFile('git', ['status', '--porcelain', '--', join(dir, relativePath)], {
        cwd: join(dir, 'wiki', 'issues'),
      });
      stdout = result.stdout;
    } catch (err) {
      return fail('ADMISSION_FAILED', `Failed to run "git status --porcelain" on ${relativePath} in ${dir}.`, err);
    }
    if (stdout.trim() !== '') {
      return fail(
        'DIRTY_REPO',
        `${relativePath} has uncommitted edits; merge-delivery writes the delivered rows' status into it after the merge. Commit the record first and call merge-delivery again.`,
        { file: relativePath },
      );
    }
  }
  return ok(null);
}

interface ValidationGate {
  /** Sha to merge: the evidence sha, or the branch head when there is no usable evidence. */
  sha: string;
  /** Overridable gate failures; empty = the evidence gates the merge open. */
  problems: string[];
  evidence: ValidationEvidence | null;
  /** The chain head run that holds (or would hold) the evidence, recorded in an override whether or not evidence was found. */
  reviewedRun: string | null;
  /** The refusal code `problems` carries: `NO_VALIDATION_REGISTRY` for the empty-registry case, `ADMISSION_FAILED` for every other problem. */
  code: 'NO_VALIDATION_REGISTRY' | 'ADMISSION_FAILED';
}

/**
 * Host-validation gate. The evidence is the chain head's: taken from
 * the head's latest delivered run for the head sha, reused when it matches the
 * sha and registry, produced on the spot otherwise (`evidenceForDelivery`).
 * Whether the reviewed commits are what merges is `checkCommitsAfterReview`'s
 * job, not this gate's. Evidence that is unavailable or red is an overridable
 * problem.
 */
async function checkValidationEvidence(
  dir: string,
  handoffId: string,
  branchName: string,
  review: { id: string; run: string | undefined; sha: string | undefined },
  branchSha: string,
): Promise<DispatchResult<ValidationGate>> {
  const unbound = (runId: string | null, problem: string): DispatchResult<ValidationGate> =>
    ok({ sha: branchSha, evidence: null, reviewedRun: runId, problems: [problem], code: 'ADMISSION_FAILED' });
  if (review.run === undefined) {
    return unbound(null, `review ${review.id} carries no reviewed_run stamp, so no host validation evidence is bound to it (derive the review with dispatch, mode: code_review)`);
  }
  if (review.sha === undefined) {
    return unbound(review.run, `review ${review.id} carries no reviewed_sha stamp, so it is not bound to a delivery commit (derive the review with dispatch, mode: code_review)`);
  }

  const runId = await latestDeliveredRun(dir, handoffId);
  if (runId === undefined) {
    return unbound(null, `${handoffId} has no delivered run to hold host validation evidence (build it with dispatch first)`);
  }
  const registry = await loadValidationRegistry(dir);
  if (!registry.ok) return registry;
  if (registry.data === null || registry.data.commands.length === 0) {
    return ok({
      sha: branchSha,
      evidence: null,
      reviewedRun: runId,
      problems: ['no validation command is registered in wiki/.dispatch/validation.json'],
      code: 'NO_VALIDATION_REGISTRY',
    });
  }
  const produced = await evidenceForDelivery({
    dir,
    handoffId,
    runId,
    deliveryBranch: branchName,
    deliverySha: branchSha,
    registry: registry.data,
  });
  if (!produced.ok) return unbound(runId, `host validation evidence is unreadable or could not be produced: ${produced.message}`);
  const evidence = produced.data;
  if (evidence.run_id !== runId) {
    return unbound(runId, `evidence belongs to run ${evidence.run_id}, but the latest delivered run of ${handoffId} is ${runId}`);
  }

  const problems: string[] = [];
  if (evidence.outcome !== 'pass') {
    const steps = [evidence.setup, ...evidence.commands].filter((c): c is NonNullable<typeof c> => c !== null && c.result === 'fail');
    // A timed-out step is named apart from a failed one, never folded into the
    // same "failed" problem string.
    const failed = steps.filter((c) => !c.timed_out).map((c) => c.name);
    const timedOut = steps.filter((c) => c.timed_out).map((c) => c.name);
    if (failed.length > 0) problems.push(`host validation failed (${failed.join(', ')})`);
    if (timedOut.length > 0) problems.push(`host validation timed out (${timedOut.join(', ')})`);
  }
  return ok({ sha: evidence.delivery_sha, evidence, reviewedRun: runId, problems, code: 'ADMISSION_FAILED' });
}

/** `true` when `a` is an ancestor of (or equal to) `b`; a `merge-base --is-ancestor` exit other than 0 or 1 is a failure, never read as "not an ancestor". */
async function isAncestorOf(dir: string, a: string, b: string): Promise<DispatchResult<boolean>> {
  try {
    await execFile('git', ['merge-base', '--is-ancestor', a, b], { cwd: dir });
    return ok(true);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return ok(false);
    return fail('ADMISSION_FAILED', `Failed to compare ${a} and ${b} in ${dir}: ${gitOutput(err)}`, err);
  }
}

/**
 * Trial-merges `branchSha` into `head` (`trialMerge`, never a second runner of `git merge-tree`) and
 * refuses exactly as point 3 of `mergeDelivery`'s header says on a conflict or a `trialMerge`
 * failure — the same text whether `head` is the pre-gate probe's own head or H itself, so a branch
 * that cannot merge with main is refused identically wherever this runs. No override applies to
 * either refusal, and nothing is committed by the time either can fire.
 */
async function trialMergeResultOrRefuse(dir: string, branchName: string, head: string, branchSha: string): Promise<DispatchResult<{ tree: string }>> {
  const head12 = head.slice(0, 12);
  const trial = await trialMerge(dir, head, branchSha);
  if (!trial.ok) {
    return fail(
      'ADMISSION_FAILED',
      `Merge result of ${branchName} into ${head12} could not be built: ${trial.message} Nothing was committed and the working tree is unchanged. Surface to the operator.`,
      trial,
    );
  }
  if (trial.data.conflicts.length > 0) {
    return fail(
      'ADMISSION_FAILED',
      `Merge result of ${branchName} into ${head12} could not be built: CONFLICT in ${trial.data.conflicts.join(', ')}. Nothing was committed and the working tree is unchanged. Next step: dispatch with work_item and resolve_conflicts: true; it resolves the conflict on the chain and keeps the built work.`,
      { conflicts: trial.data.conflicts },
    );
  }
  return ok({ tree: trial.data.tree });
}

/**
 * Facts about the merge result of `branchSha` into main's current head (points 2-6 above):
 * its tree (T), whether it is a fast-forward, what evidence covers it, and (when a run was due and
 * ran) the evidence itself. `due` is true only when a merge-result run actually happened; `problems`
 * joins `ValidationGate.problems` in `mergeDelivery` (the two are never both non-empty: this gate's
 * own run is skipped whenever the branch-head gate already found a problem). `validatedTree` (V) is
 * set here whenever it is known without an override; `mergeDelivery` sets `V = tree` itself when an
 * override is used.
 */
interface MergeResultGate {
  /** H, main's head read right after the branch-head gate. */
  targetSha: string;
  fastForward: boolean;
  /** T. */
  tree: string;
  /** M, the unreferenced merge commit built to validate a real, non-record-equal merge; null otherwise. */
  mergeSha: string | null;
  validationType: 'branch_evidence' | 'merge_evidence';
  /** True only when a merge-result validation run actually happened (whether reused or fresh). */
  due: boolean;
  evidence: MergeValidationEvidence | null;
  /** V, when known without an override (fast-forward, record-equal, or a passing merge-result run). */
  validatedTree: string | null;
  /** 0 or 1 entries: a red or unproducible merge-result run. */
  problems: string[];
  /** Set when `problems` holds a "could not be produced" entry — the cause text alone, for `mergeResultGateRefusal`. */
  cause: string | null;
  /** merge-base of H and S; null when that command itself failed. */
  mergeBaseSha: string | null;
}

/**
 * Builds the merge-result gate (points 2-6 above). Returns a refusal directly for every
 * unconditional problem points 2 and 3 describe (branch already merged, a merge-base lookup
 * failure, a text conflict, or a `trialMerge`/`commit-tree` failure) — none of these take an
 * override, and nothing is committed yet when they fire. `branchHeadClean` is `gate.problems.length
 * === 0` from the branch-head gate; the merge-result run (point 6) happens only when it is true,
 * the merge is real and not record-equal with the branch head's own tree, and the registry (reloaded
 * here) still has at least one command.
 */
async function buildMergeResultGate(opts: {
  dir: string;
  handoffId: string;
  branchName: string;
  branchSha: string;
  branchHeadClean: boolean;
  reviewedRun: string | null;
}): Promise<DispatchResult<MergeResultGate>> {
  const { dir, handoffId, branchName, branchSha: S } = opts;

  let H: string;
  try {
    H = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to read main's head in ${dir}.`, err);
  }
  const h12 = H.slice(0, 12);

  // Point 2: shape.
  const sAncestorOfH = await isAncestorOf(dir, S, H);
  if (!sAncestorOfH.ok) return sAncestorOfH;
  if (sAncestorOfH.data) {
    return fail('ADMISSION_FAILED', `${branchName} is already merged into ${h12}; nothing was committed.`);
  }
  const hAncestorOfS = await isAncestorOf(dir, H, S);
  if (!hAncestorOfS.ok) return hAncestorOfS;

  const notDue = (tree: string, mergeSha: string | null, validationType: MergeResultGate['validationType'], validatedTree: string | null): MergeResultGate => ({
    targetSha: H,
    fastForward: validationType === 'branch_evidence' && mergeSha === null && validatedTree === tree,
    tree,
    mergeSha,
    validationType,
    due: false,
    evidence: null,
    validatedTree,
    problems: [],
    cause: null,
    mergeBaseSha: null,
  });

  let tree: string;
  if (hAncestorOfS.data) {
    // Fast-forward: T is S's own tree.
    try {
      tree = (await execFile('git', ['rev-parse', `${S}^{tree}`], { cwd: dir })).stdout.trim();
    } catch (err) {
      return fail('ADMISSION_FAILED', `Failed to resolve the tree of ${S} in ${dir}.`, err);
    }
    return ok(notDue(tree, null, 'branch_evidence', tree));
  }

  // Point 3: the merge result. Point 3 also says "Point 3 still checks again on H, because main
  // can move while the gate runs" — this is that second check (the first ran as the pre-gate probe,
  // right before the branch-head gate, on main's head at that earlier moment).
  const trial = await trialMergeResultOrRefuse(dir, branchName, H, S);
  if (!trial.ok) return trial;
  tree = trial.data.tree;

  // Point 4: what covers T.
  let sTree: string;
  try {
    sTree = (await execFile('git', ['rev-parse', `${S}^{tree}`], { cwd: dir })).stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to resolve the tree of ${S} in ${dir}.`, err);
  }
  const diffFromBranch = await codePathsBetween(dir, sTree, tree);
  if (!diffFromBranch.ok) {
    return fail(
      'ADMISSION_FAILED',
      `Failed to compare the merge result of ${branchName} into ${h12} with ${S}'s own tree: ${diffFromBranch.message}`,
      diffFromBranch,
    );
  }
  if (diffFromBranch.data.length === 0) {
    // Record-equal: the branch head's own evidence covers T; nothing runs.
    return ok(notDue(tree, null, 'branch_evidence', sTree));
  }

  // Real merge, not record-equal: build M (never set as a ref; validated below, point 6).
  let mergeSha: string;
  try {
    const { stdout } = await execFile('git', ['commit-tree', tree, '-p', H, '-p', S, '-m', `Merge commit '${S}'`], { cwd: dir });
    mergeSha = stdout.trim();
  } catch (err) {
    return fail(
      'ADMISSION_FAILED',
      `Merge result of ${branchName} into ${h12} could not be built: ${gitOutput(err)} Nothing was committed and the working tree is unchanged. Surface to the operator.`,
      err,
    );
  }

  // Point 6: the run happens only when the branch-head gate found no problem of its own.
  if (!opts.branchHeadClean) {
    return ok(notDue(tree, mergeSha, 'merge_evidence', null));
  }

  const registry = await loadValidationRegistry(dir);
  if (!registry.ok) return registry;
  if (registry.data === null || registry.data.commands.length === 0) {
    // Only reachable in principle if the registry changed since the branch-head gate loaded it;
    // the branch-head gate already refuses NO_VALIDATION_REGISTRY on an empty one.
    return ok(notDue(tree, mergeSha, 'merge_evidence', null));
  }
  if (opts.reviewedRun === null) {
    return fail('ADMISSION_FAILED', `${handoffId} has no delivered run to hold merge-result validation evidence.`);
  }

  let mergeBaseSha: string | null;
  try {
    const { stdout } = await execFile('git', ['merge-base', H, S], { cwd: dir });
    mergeBaseSha = stdout.trim();
  } catch {
    mergeBaseSha = null;
  }

  const produced = await evidenceForMergeResult({
    dir,
    handoffId,
    runId: opts.reviewedRun,
    targetSha: H,
    deliverySha: S,
    mergeSha,
    tree,
    registry: registry.data,
  });
  if (!produced.ok) {
    return ok({
      targetSha: H,
      fastForward: false,
      tree,
      mergeSha,
      validationType: 'merge_evidence',
      due: true,
      evidence: null,
      validatedTree: null,
      problems: [`host validation of the merge result could not be produced: ${produced.message}`],
      cause: produced.message,
      mergeBaseSha,
    });
  }
  const evidence = produced.data;
  if (evidence.outcome !== 'pass') {
    const steps = [...(evidence.setup === null ? [] : [evidence.setup]), ...evidence.commands];
    const failed = steps.filter((s) => s.result === 'fail' && !s.timed_out).map((s) => s.name);
    const timedOut = steps.filter((s) => s.result === 'fail' && s.timed_out).map((s) => s.name);
    const problems = [
      ...(failed.length > 0 ? [`host validation of the merge result failed (${failed.join(', ')})`] : []),
      ...(timedOut.length > 0 ? [`host validation of the merge result timed out (${timedOut.join(', ')})`] : []),
    ];
    return ok({
      targetSha: H,
      fastForward: false,
      tree,
      mergeSha,
      validationType: 'merge_evidence',
      due: true,
      evidence,
      validatedTree: null,
      problems,
      cause: null,
      mergeBaseSha,
    });
  }
  return ok({
    targetSha: H,
    fastForward: false,
    tree,
    mergeSha,
    validationType: 'merge_evidence',
    due: true,
    evidence,
    validatedTree: evidence.tree,
    problems: [],
    cause: null,
    mergeBaseSha,
  });
}

/** The "record files already committed" clause shared by every refusal after a record has been committed. */
function committedRecordsText(overrideRecord: string | undefined, judgmentsRecord: string | undefined): string {
  const recorded = [overrideRecord, judgmentsRecord].filter((r): r is string => r !== undefined);
  return recorded.length > 0
    ? `Record files already committed: ${recorded.join(', ')}.`
    : 'No record file was committed.';
}

/**
 * Write a JSON record under `wiki/handoffs/` and commit it (in whichever repo holds the wiki)
 * before the merge. Fail-closed: if the record cannot be committed, the file is removed and the
 * merge is refused.
 */
async function commitRecord(dir: string, relativePath: string, label: string, record: unknown, message: string): Promise<DispatchResult<string>> {
  const path = join(dir, relativePath);
  try {
    const redacted = redactHostPaths(JSON.stringify(record, null, 2), await hostPathRoots(dir));
    await writeFile(path, `${redacted}\n`, 'utf8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write ${label} ${relativePath}; merge refused.`, err);
  }
  const committed = await commitPaths({ cwd: join(dir, 'wiki', 'handoffs'), paths: [path], message });
  if (!committed.ok || committed.data === null) {
    await rm(path, { force: true }).catch(() => {});
    return fail(
      'FILE_WRITE_ERROR',
      `${label[0]!.toUpperCase()}${label.slice(1)} ${relativePath} could not be committed; merge refused (fail-closed). ${committed.ok ? 'Nothing was staged.' : committed.message}`,
    );
  }
  return ok(relativePath);
}

/** `[setup, ...commands]` rendered in the shape both the override record's `evidence` and `merge_validation` fields use. */
function stepResultsForRecord(steps: readonly (ValidationStepResult | null)[]): { name: string | undefined; result: string | undefined; exit_code: number | null | undefined; timed_out: boolean | undefined }[] {
  return steps
    .filter((c): c is ValidationStepResult => c !== null)
    .map((c) => ({ name: c.name, result: c.result, exit_code: c.exit_code, timed_out: c.timed_out }));
}

/**
 * The override provenance record (A2 R8), committed before the merge. `problems` and `mergeGate`
 * carry the combined branch-head + merge-result facts (point 10 above); `merge_validation` is
 * `null` when no merge-result run was due.
 */
function commitOverrideRecord(
  dir: string,
  handoffId: string,
  reviewId: string,
  override: MergeOverride,
  gate: ValidationGate,
  problems: readonly string[],
  mergeGate: MergeResultGate,
  acceptanceGate: EvidenceUnmetGate | null,
): Promise<DispatchResult<string>> {
  const record = {
    schema_version: 1,
    handoff_id: handoffId,
    review_id: reviewId,
    merged_sha: gate.sha,
    run_id: gate.reviewedRun,
    reason: override.reason,
    actor: override.actor,
    actor_authenticated: false,
    surface: override.surface,
    problems,
    acceptance_entries: acceptanceGate === null ? null : acceptanceGate.entries,
    evidence:
      gate.evidence === null
        ? null
        : {
            outcome: gate.evidence.outcome,
            registry_fingerprint: gate.evidence.registry_fingerprint,
            results: stepResultsForRecord([gate.evidence.setup, ...gate.evidence.commands]),
          },
    merge_validation: !mergeGate.due
      ? null
      : {
          tree: mergeGate.tree,
          target_sha: mergeGate.targetSha,
          merge_sha: mergeGate.evidence?.merge_sha ?? mergeGate.mergeSha,
          outcome: mergeGate.evidence === null ? 'not_run' : mergeGate.evidence.outcome,
          results:
            mergeGate.evidence === null
              ? []
              : stepResultsForRecord([mergeGate.evidence.setup, ...mergeGate.evidence.commands]),
          ...(mergeGate.evidence === null ? { problem: mergeGate.cause ?? mergeGate.problems[0] } : {}),
        },
    recorded_at: new Date().toISOString(),
  };
  return commitRecord(
    dir,
    `wiki/handoffs/${handoffId}.merge-override.json`,
    'override record',
    record,
    `chore: merge-delivery override for ${handoffId} (${override.surface}, actor self-reported: ${override.actor})`,
  );
}

/** One review's findings with the judgment each was given. */
interface JudgedReview {
  review_id: string;
  reviewed_sha: string | undefined;
  outcome: string;
  findings: (ReviewFinding & { judgment: FindingJudgment; reason: string | null })[];
}

const JUDGMENT_ENTRY_SHAPE = '{"review": "<review id>", "finding": "<finding id>", "judgment": "fix" | "dismiss" | "defer", "reason": "<required for dismiss and defer>"}';

/**
 * One judgment per finding of the chain's reviews, or a refusal naming every gap. A `fix` needs its
 * review's `reviewed_sha` on the branch and a dispatch delivery after it (`deliveredShas`: the unmerged chain commits).
 * Nothing is written; a refusal here leaves the repo untouched.
 */
async function judgeFindings(
  dir: string,
  branchName: string,
  deliveredShas: ReadonlySet<string>,
  reviews: { id: string; sha: string | undefined; outcome: string; findings: ReviewFinding[] }[],
  judgments: readonly MergeJudgment[],
): Promise<DispatchResult<JudgedReview[]>> {
  const withFindings = reviews.filter((r) => r.findings.length > 0);
  const problems: string[] = [];
  const given = new Map<string, MergeJudgment>();
  for (const j of judgments) {
    const reviewId = j.review ?? (withFindings.length === 1 ? withFindings[0]!.id : undefined);
    if (reviewId === undefined) {
      problems.push(
        withFindings.length === 0
          ? `judgment for finding "${j.finding}" is unknown: no review on the chain has findings`
          : `judgment for finding "${j.finding}" names no review; ${withFindings.length} reviews have findings (${withFindings.map((r) => r.id).join(', ')}), so "review" is required`,
      );
      continue;
    }
    const review = withFindings.find((r) => r.id === reviewId);
    if (review === undefined) {
      problems.push(`judgment for ${reviewId}/${j.finding} names an unknown review: no findings to judge in ${reviewId}`);
      continue;
    }
    if (!review.findings.some((f) => f.id === j.finding)) {
      problems.push(`judgment for ${reviewId}/${j.finding} names an unknown finding of ${reviewId}`);
      continue;
    }
    const key = `${reviewId}/${j.finding}`;
    if (!(FINDING_JUDGMENTS as readonly string[]).includes(j.judgment)) {
      problems.push(`judgment for ${key} is "${String(j.judgment)}", not one of ${FINDING_JUDGMENTS.join(', ')}`);
    } else if (j.judgment !== 'fix' && (j.reason ?? '').trim() === '') {
      problems.push(`judgment ${j.judgment} for ${key} needs a non-blank reason`);
    }
    if (given.has(key)) problems.push(`finding ${key} is judged twice`);
    else given.set(key, j);
  }

  const unjudged: string[] = [];
  for (const review of withFindings) {
    for (const f of review.findings) {
      if (!given.has(`${review.id}/${f.id}`)) unjudged.push(`${review.id}/${f.id} [${f.severity}] ${f.title}`);
    }
  }
  if (unjudged.length > 0) problems.push(`no judgment for: ${unjudged.join('; ')}`);

  // A `fix` is only real when a delivery follows the review that raised the finding on this branch.
  for (const review of withFindings) {
    const fixes = review.findings.filter((f) => given.get(`${review.id}/${f.id}`)?.judgment === 'fix');
    if (fixes.length === 0) continue;
    const names = fixes.map((f) => `${review.id}/${f.id}`).join(', ');
    if (review.sha === undefined) {
      problems.push(`${names} judged fix, but review ${review.id} carries no reviewed_sha stamp, so no delivery can be shown to follow it; dispatch with work_item and mode: code_review to start a new review of the chain, then judge this finding dismiss, naming that review in the reason`);
      continue;
    }
    const notOnBranch = (): void => {
      problems.push(
        `${names} judged fix, but review ${review.id} reviewed ${review.sha}, which is not part of ${branchName} (the branch was reset or delivered again), so no delivery can be shown to follow it; dispatch with work_item and mode: code_review to start a new review of the chain, then judge this finding dismiss, naming that review in the reason`,
      );
    };
    const known = await commitExists(dir, review.sha);
    if (!known.ok) return fail('ADMISSION_FAILED', known.message, known);
    if (!known.data) {
      notOnBranch();
      continue;
    }
    try {
      await execFile('git', ['merge-base', '--is-ancestor', review.sha, branchName], { cwd: dir });
    } catch (err) {
      if ((err as { code?: unknown }).code !== 1) return fail('ADMISSION_FAILED', `Failed to compare ${review.sha} with ${branchName} in ${dir}.`, err);
      notOnBranch();
      continue;
    }
    const after = await listUnmergedCommits(dir, `${review.sha}..${branchName}`);
    if (!after.ok) return after;
    const delivered = after.data.some((c) => deliveredShas.has(c.sha) && DISPATCH_COMMIT_SUBJECT.test(c.subject));
    if (!delivered) {
      problems.push(
        `${names} judged fix, but no delivery follows review ${review.id} (reviewed ${review.sha}); dispatch with work_item, slice and fixup_context, then merge-delivery with work_item, or judge it dismiss only when a read of the code refutes it, with that read as the reason`,
      );
    }
  }

  if (problems.length > 0) {
    return fail(
      'ADMISSION_FAILED',
      `Merge of ${branchName} refused: each review finding needs exactly one judgment. ${problems.join('. ')}. Pass judgments as a list of entries shaped ${JUDGMENT_ENTRY_SHAPE}.`,
      { problems },
    );
  }
  return ok(
    withFindings.map((r) => ({
      review_id: r.id,
      reviewed_sha: r.sha,
      outcome: r.outcome,
      findings: r.findings.map((f) => {
        const j = given.get(`${r.id}/${f.id}`)!;
        return { ...f, judgment: j.judgment, reason: j.reason?.trim() ?? null };
      }),
    })),
  );
}

/**
 * Delete the work item's branch, now that the merge fully absorbed it
 * (`git branch -d`, never forced). A branch that no longer exists is
 * skipped; one that stays is reported with its reason, never a merge failure.
 */
async function deleteMergedBranches(
  dir: string,
  branches: readonly string[],
): Promise<{ deleted: string[]; kept: { branch: string; reason: string }[] }> {
  const deleted: string[] = [];
  const kept: { branch: string; reason: string }[] = [];
  for (const branch of branches) {
    try {
      await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: dir });
    } catch {
      continue; // already gone
    }
    try {
      await execFile('git', ['merge-base', '--is-ancestor', branch, 'HEAD'], { cwd: dir });
    } catch (err) {
      kept.push({ branch, reason: (err as { code?: unknown }).code === 1 ? 'not fully merged into the merge target' : `could not compare with the merge target: ${String(err)}` });
      continue;
    }
    try {
      await execFile('git', ['branch', '-d', branch], { cwd: dir });
      deleted.push(branch);
    } catch (err) {
      kept.push({ branch, reason: `git branch -d failed: ${String(err)}` });
    }
  }
  return { deleted, kept };
}

/** A record's path paired with its original text, so a failed write/commit can be put back exactly. */
interface SliceStatusWrite {
  written: { work_item: string; slice: string; status: string }[];
  commit: string | null;
  error?: string;
}

/**
 * After the merge succeeds and the merged branches are deleted: for each `undeliveredSlices` entry
 * whose `statusWrites` is non-empty, write `done` into each listed row's cell (`setSliceStatus`) of
 * the work item's record, and commit every changed record in one `commitPaths` call. Before writing,
 * re-runs `checkSliceRecordsClean` on just these records — a merge can take a while, so a record may
 * have gained an edit since the pre-merge check; when one is dirty, writes nothing. Builds every
 * changed record in memory before writing any; writes each to a temporary path in its directory and
 * renames it into place. When the commit fails or returns `null`, puts every record back as it was.
 * Never throws and never signals failure to the caller: the merge has already happened, so any
 * problem here is reported in the returned `error` only.
 */
async function writeSliceStatusAfterMerge(
  dir: string,
  handoffId: string,
  entries: readonly UndeliveredSlicesEntry[],
): Promise<SliceStatusWrite> {
  const toWrite = entries.filter((entry) => entry.statusWrites.length > 0);
  if (toWrite.length === 0) return { written: [], commit: null };

  const failed = (detail: string): SliceStatusWrite => ({
    written: [],
    commit: null,
    error: `Slice status was not written: ${detail} No dispatch gate reads "done" from these cells.`,
  });

  const recheck = await checkSliceRecordsClean(dir, toWrite);
  if (!recheck.ok) return failed(recheck.message);

  const originals = new Map<string, string>();
  const updated = new Map<string, string>();
  const written: { work_item: string; slice: string; status: string }[] = [];

  for (const entry of toWrite) {
    const relativePath = `wiki/issues/${entry.work_item}.md`;
    const path = join(dir, relativePath);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      return failed(`failed to read ${relativePath}: ${String(err)}.`);
    }
    originals.set(path, text);
    let next = text;
    for (const sliceId of entry.statusWrites) {
      const result = setSliceStatus(next, sliceId, 'done');
      if (!result.ok) return failed(`${relativePath}: ${result.message}.`);
      next = result.data;
      written.push({ work_item: entry.work_item, slice: sliceId, status: 'done' });
    }
    updated.set(path, next);
  }

  const restoreOriginals = async (): Promise<void> => {
    for (const [path, original] of originals) {
      await writeFile(path, original, 'utf8').catch(() => {});
    }
  };

  const tmpPaths: string[] = [];
  try {
    const paths = [...updated.keys()];
    for (const path of paths) {
      const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmpPath, updated.get(path)!, 'utf8');
      tmpPaths.push(tmpPath);
    }
    for (let i = 0; i < paths.length; i++) {
      await rename(tmpPaths[i]!, paths[i]!);
    }
  } catch (err) {
    for (const tmpPath of tmpPaths) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    await restoreOriginals();
    return failed(`${String(err)}.`);
  }

  const committed = await commitPaths({
    cwd: join(dir, 'wiki', 'issues'),
    paths: [...updated.keys()],
    message: `chore: merge-delivery slice status for ${handoffId}`,
  });
  if (!committed.ok || committed.data === null) {
    await restoreOriginals();
    return failed(committed.ok ? 'nothing was committed.' : `${committed.message}.`);
  }

  return { written, commit: committed.data };
}

/** What git printed for a failed command: stdout and stderr, whitespace folded; the error text when it printed nothing. */
function gitOutput(err: unknown): string {
  const { stdout, stderr } = err as { stdout?: unknown; stderr?: unknown };
  const printed = [stdout, stderr].filter((t): t is string => typeof t === 'string').join('\n').replace(/\s+/g, ' ').trim();
  return printed === '' ? String(err) : printed;
}

/**
 * Merge a work item's unmerged dispatch chain (its chain end, `findWorkItemChainHead`) into
 * the current branch after confirming a code review of the chain exists and
 * every finding of its reviews is judged. Local only — never pushes to a remote (push is the
 * operator's decision). Never throws — every failure path returns a
 * `DispatchResult`.
 */
export async function mergeDelivery(opts: MergeDeliveryOpts): Promise<DispatchResult<MergeDeliveryResult>> {
  const { dir, work_item } = opts;
  if (!/^WK-\d{4}$/.test(work_item)) {
    return fail('MISSING_FIELD', `work_item must match /^WK-\\d{4}$/; got: ${work_item}`);
  }

  // 1. The work item resolves to a chain end (findWorkItemChainHead, the same lookup
  // dispatch with mode: code_review uses); no implement run of the work item may be active.
  const head = await findWorkItemChainHead(dir, work_item);
  if (!head.ok) return head;
  if (head.data === null) {
    return fail(
      'BAD_RECORD',
      `${work_item} has nothing unmerged to merge: no implement delivery of this work item is still unmerged.`,
    );
  }
  const branchName = head.data.branch;
  const branchSha = head.data.sha;

  // New gate: an unfinished tail blocks merge-delivery entirely — no action it is for matches it.
  // A lightweight peek at the tail alone, never the whole chain: the whole-chain validation below
  // (step 4, walkChain) stays the one place a corrupt commit elsewhere in the range is judged.
  const tailPeek = await peekUnfinishedTail(dir, branchName);
  if (!tailPeek.ok) return tailPeek;
  const unfinishedTailCheck = checkUnfinishedTailBlocks(tailPeek.data.tail, null, `Merging ${work_item}`);
  if (!unfinishedTailCheck.ok) return unfinishedTailCheck;

  // The tail checked above is empty, so the branch tip is a delivery and hoId is defined.
  const handoff_id = head.data.hoId!;

  const activeRun = await findActiveWorkItemRun(dir, work_item);
  if (!activeRun.ok) return activeRun;
  if (activeRun.data !== null) {
    return fail(
      'ACTIVE_RUN_EXISTS',
      `${activeRun.data.hoId} (run ${activeRun.data.runId}) is an implement handoff of ${work_item} that is still running; merge-delivery refuses while a run is active. ` +
        'Next step: wait for the run (its watch command, or status) or stop it with stop-run, then call merge-delivery again.',
      { handoffId: activeRun.data.hoId, runId: activeRun.data.runId },
    );
  }

  // 2. The governing review: the newest finished code_review whose reviewed_sha is a commit of HEAD..branch (the head included).
  const unmerged = await listUnmergedCommits(dir, `HEAD..${branchName}`);
  if (!unmerged.ok) return unmerged;
  const unmergedShas = new Set(unmerged.data.map((c) => c.sha));
  const read = await readChainReviews(dir, unmergedShas);
  if (!read.ok) return read;
  const chainReviews = read.data;
  if (chainReviews.length === 0) {
    return fail('ADMISSION_FAILED', `No code_review HO found whose reviewed_sha is a commit of HEAD..${branchName}.`);
  }
  const finishedReviews = chainReviews.filter((r) => r.state === 'finished');
  const reviewHandoff = selectLatestReview(finishedReviews.map((r) => r.handoff));
  if (!reviewHandoff) {
    const unfinished = chainReviews.map((r) => `${r.handoff.id} (${r.state})`).join(', ');
    return fail(
      'ADMISSION_FAILED',
      `No finished code_review of HEAD..${branchName}: ${unfinished}. Next step: run dispatch with work_item and mode: code_review to derive a review and start it.`,
    );
  }
  const reviewId = reviewHandoff.id;
  const reviewedRun = reviewHandoff.reviewed_run;
  const reviewedSha = reviewHandoff.reviewed_sha;

  // 3. The review's evidence; the head may sit past the reviewed sha only on dispatch deliveries.
  const reviewCheck = checkReviewEvidence(reviewId, finishedReviews.find((r) => r.handoff.id === reviewId)!.doc!);
  if (!reviewCheck.ok) return reviewCheck;
  const { outcome, verdict } = reviewCheck.data;
  if (reviewedSha !== undefined) {
    const rangeCheck = await checkCommitsAfterReview(dir, handoff_id, { id: reviewId, sha: reviewedSha }, branchSha);
    if (!rangeCheck.ok) return rangeCheck;
  }

  // 4. Every commit in the range is a delivery of an implement handoff — the chain, strictly.
  const chain = await walkChain(dir, branchName);
  if (!chain.ok) return chain;
  const members = chain.data.membersNewestFirst;
  const reviewCount = finishedReviews.length;

  // 4a. Only a fix-up may follow the governing review — a new slice after it refuses, no override applies.
  if (reviewedSha !== undefined) {
    const fixupCheck = await checkMembersAfterReviewAreFixups(dir, handoff_id, { id: reviewId, sha: reviewedSha }, members);
    if (!fixupCheck.ok) return fixupCheck;
  }

  // 4b. The chain merges once, with every slice row of its work item in it — unconditional, not
  // only when the review carries a reviewed_sha. No override clears this; nothing is committed yet.
  const undelivered = await undeliveredSlices(dir, members);
  if (!undelivered.ok) return undelivered;
  const stillUndelivered = undelivered.data.filter((entry) => entry.undelivered.length > 0);
  if (stillUndelivered.length > 0) {
    return fail(
      'SLICES_UNDELIVERED',
      `${stillUndelivered
        .map((entry) => `${entry.work_item} has slice row(s) not yet delivered: ${entry.undelivered.join(', ')}`)
        .join('; ')}. A chain merges once with every slice of its work item in it. Next step: build the row with dispatch (work_item and slice). A row that will not be built is an operator decision: stop and report.`,
      undelivered.data,
    );
  }
  const slicesNotRequired = undelivered.data.flatMap((entry) =>
    entry.notRequired.map((row) => ({ work_item: entry.work_item, slice: row.slice, status: row.status })),
  );

  // 4c. One judgment per review finding on the chain — nothing is written yet. An unfinished review
  // has no findings to judge, and a finished one is never skipped, so deriving another review hides nothing.
  const chainFindings: { id: string; sha: string | undefined; outcome: string; findings: ReviewFinding[] }[] = [];
  for (const review of finishedReviews) {
    const found = readReviewFindings(review.handoff.id, review.doc);
    if (!found.ok) return found;
    chainFindings.push({ id: review.handoff.id, sha: review.handoff.reviewed_sha, outcome: found.data.outcome, findings: found.data.findings });
  }
  const judged = await judgeFindings(dir, branchName, new Set(unmerged.data.map((c) => c.sha)), chainFindings, opts.judgments ?? []);
  if (!judged.ok) return judged;

  // 5. Working tree must be clean within the merge's change set — see header.
  const dirtyCheck = await checkScopedDirtyRepo(dir, branchName);
  if (!dirtyCheck.ok) return dirtyCheck;

  // 5a. A record this merge will rewrite after merging must have no uncommitted edits now —
  // before anything (override/judgments record, the merge itself) is committed.
  const sliceRecordsCheck = await checkSliceRecordsClean(dir, undelivered.data);
  if (!sliceRecordsCheck.ok) return sliceRecordsCheck;

  // Point 1 (new gate): a conflict probe, right before the branch-head gate can start a
  // validation run — the probe's own head, read fresh here, is never H (H is read after the
  // branch-head gate, below). A conflict or a `trialMerge` failure refuses unconditionally, before
  // any validation step runs and before anything is committed.
  let probeHead: string;
  try {
    probeHead = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to read main's head in ${dir}.`, err);
  }
  const probe = await trialMergeResultOrRefuse(dir, branchName, probeHead, branchSha);
  if (!probe.ok) return probe;

  // 5b. Host validation evidence for the head — or an audited override.
  const gateCheck = await checkValidationEvidence(dir, handoff_id, branchName, { id: reviewId, run: reviewedRun, sha: reviewedSha }, branchSha);
  if (!gateCheck.ok) return gateCheck;
  const gate = gateCheck.data;

  // The one evidence-unmet rule, at this evidence gate and before the refusal of red evidence:
  // H = every handoff id of the chain's members. An operator's override merges past it (below);
  // it is never refused on its own once one is given.
  const acceptanceGate = gate.evidence === null ? null : checkAcceptanceEvidenceGate(gate.evidence, new Set(members.map((m) => m.hoId)));
  if (acceptanceGate !== null && opts.override === undefined) {
    const chainEndHoId = members[0]!.hoId;
    const chainEndSlice = members[0]!.handoff.slice ?? '';
    const earlierOnly = acceptanceGate.entries.every((e) => !e.handoffs.includes(chainEndHoId));
    const message =
      `Host validation gate refused merge of ${branchName}: ${evidenceUnmetRefusal(acceptanceGate, { slice: chainEndSlice, workItem: opts.work_item })}` +
      (earlierOnly ? " A named test of an earlier slice that a later slice changed on purpose needs the operator's override." : '');
    return fail('SLICE_NOT_READY', message, { reason: 'evidence_unmet', entries: acceptanceGate.entries });
  }

  // The new gate (points 2-6 above): the merge result itself, built without touching main.
  // H is read here, right after the branch-head gate; Point 3 checks again on H below, because
  // main can move while the branch-head gate runs.
  const mergeGateResult = await buildMergeResultGate({
    dir,
    handoffId: handoff_id,
    branchName,
    branchSha,
    branchHeadClean: gate.problems.length === 0,
    reviewedRun: gate.reviewedRun,
  });
  if (!mergeGateResult.ok) return mergeGateResult;
  const mergeGate = mergeGateResult.data;
  const combinedProblems = [...gate.problems, ...mergeGate.problems];

  let overrideRecord: string | undefined;
  if (combinedProblems.length > 0 || acceptanceGate !== null) {
    const override = opts.override;
    if (override === undefined) {
      if (gate.code === 'NO_VALIDATION_REGISTRY') {
        return fail(
          'NO_VALIDATION_REGISTRY',
          `Host validation gate refused merge of ${branchName}: no validation command is registered in wiki/.dispatch/validation.json (the file is absent or its "commands" list is empty), so no test would run on this delivery. Next step: register a command in wiki/.dispatch/validation.json and call merge-delivery again, or merge with an override (override_reason and override_actor); the override record then shows that no validation step ran. An override needs an explicit operator instruction.`,
          { problems: gate.problems },
        );
      }
      if (mergeGate.problems.length > 0) {
        return fail(
          'ADMISSION_FAILED',
          mergeResultGateRefusal({
            branch: branchName,
            targetSha: mergeGate.targetSha,
            tree: mergeGate.tree,
            mergeBaseSha: mergeGate.mergeBaseSha,
            evidence: mergeGate.evidence,
            cause: mergeGate.cause,
          }),
          { problems: mergeGate.problems },
        );
      }
      return fail(
        'ADMISSION_FAILED',
        validationGateRefusal(branchName, gate.problems, gate.evidence),
        { problems: gate.problems },
      );
    }
    if (override.reason.trim() === '' || override.actor.trim() === '') {
      return fail('BAD_RECORD', 'A merge override requires a non-empty reason and actor.');
    }
    const recorded = await commitOverrideRecord(dir, handoff_id, reviewId, override, gate, combinedProblems, mergeGate, acceptanceGate);
    if (!recorded.ok) return recorded;
    overrideRecord = recorded.data;
  }
  const overrideUsed = overrideRecord !== undefined;

  // 5c. The judgments are on record before the merge, like an override — also committed, with
  // reviews: [], when the merge leaves a row out (slicesNotRequired not empty) but no review has findings.
  let judgmentsRecord: string | undefined;
  if (judged.data.length > 0 || slicesNotRequired.length > 0) {
    const recorded = await commitRecord(
      dir,
      `wiki/handoffs/${handoff_id}.judgments.json`,
      'judgments record',
      {
        schema: 'kb-dispatch-merge-judgments.v1',
        handoff_id,
        head_sha: gate.sha,
        recorded_at: new Date().toISOString(),
        reviews: judged.data,
        slices_not_required: slicesNotRequired,
      },
      `chore: merge-delivery judgments for ${handoff_id}`,
    );
    if (!recorded.ok) return recorded;
    judgmentsRecord = recorded.data;
  }

  // Point 7: unless an override record was committed, the registry must not have changed while
  // the merge was checked, judged against whichever evidence covers the merge result.
  if (!overrideUsed) {
    const coveringFingerprint =
      mergeGate.validationType === 'merge_evidence' ? mergeGate.evidence!.registry_fingerprint : gate.evidence!.registry_fingerprint;
    const reloaded = await loadValidationRegistry(dir);
    const committedNote = committedRecordsText(overrideRecord, judgmentsRecord);
    if (!reloaded.ok) {
      return fail(
        'ADMISSION_FAILED',
        `The validation registry could not be reloaded while the merge of ${branchName} was checked: ${reloaded.message} Nothing was merged. ${committedNote} Next step: call merge-delivery again, which validates under the new registry.`,
        reloaded,
      );
    }
    const newFingerprint = validationRegistryFingerprint(reloaded.data);
    if (newFingerprint !== coveringFingerprint) {
      return fail(
        'ADMISSION_FAILED',
        `The validation registry changed while the merge of ${branchName} was checked (it was ${coveringFingerprint}, is now ${newFingerprint}). Nothing was merged. ${committedNote} Next step: call merge-delivery again, which validates under the new registry.`,
        { coveringFingerprint, newFingerprint },
      );
    }
  }

  // V, the validated tree: under an override, the tree the override was given for (T); otherwise
  // the tree a passing run actually covers, already resolved by `buildMergeResultGate` (non-null
  // here since `combinedProblems` was empty whenever no override was needed).
  const validatedTreeInternal: string = overrideUsed ? mergeGate.tree : mergeGate.validatedTree!;

  // Point 8: move main only to a commit whose tree a passing run covers, up to wiki record files.
  let h1: string;
  try {
    h1 = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to read main's head in ${dir} before moving it.`, err);
  }
  const h1_12 = h1.slice(0, 12);
  const targetSha12 = mergeGate.targetSha.slice(0, 12);
  const committedNote = committedRecordsText(overrideRecord, judgmentsRecord);

  const branchAlreadyMerged = await isAncestorOf(dir, branchSha, h1);
  if (!branchAlreadyMerged.ok) return branchAlreadyMerged;
  if (branchAlreadyMerged.data) {
    return fail('ADMISSION_FAILED', `${branchName} is already merged into ${h1_12}; nothing was merged. ${committedNote}`);
  }

  let targetToMerge: string;
  if (h1 === mergeGate.targetSha && mergeGate.fastForward) {
    targetToMerge = branchSha;
  } else {
    let fTree: string;
    if (h1 === mergeGate.targetSha) {
      fTree = mergeGate.tree;
    } else {
      const retrial = await trialMerge(dir, h1, branchSha);
      if (!retrial.ok) {
        return fail(
          'ADMISSION_FAILED',
          `Main moved from ${targetSha12} to ${h1_12} while the merge of ${branchName} was checked, and the merge on the new head could not be built: ${retrial.message} Nothing was merged. ${committedNote} Next step: call merge-delivery again.`,
          retrial,
        );
      }
      if (retrial.data.conflicts.length > 0) {
        return fail(
          'ADMISSION_FAILED',
          `Main moved from ${targetSha12} to ${h1_12} while the merge of ${branchName} was checked, and the merge on the new head could not be built: CONFLICT in ${retrial.data.conflicts.join(', ')}. Nothing was merged. ${committedNote} Next step: dispatch with work_item and resolve_conflicts: true; it resolves the conflict on the chain and keeps the built work.`,
          { conflicts: retrial.data.conflicts },
        );
      }
      fTree = retrial.data.tree;
    }

    let builtCommit: string;
    try {
      const message = overrideUsed
        ? `Merge commit '${branchSha}'\n\nValidated tree: none (override)`
        : `Merge commit '${branchSha}'\n\nValidated tree: ${validatedTreeInternal}`;
      const { stdout } = await execFile('git', ['commit-tree', fTree, '-p', h1, '-p', branchSha, '-m', message], { cwd: dir });
      builtCommit = stdout.trim();
    } catch (err) {
      return fail(
        'ADMISSION_FAILED',
        `Main moved from ${targetSha12} to ${h1_12} while the merge of ${branchName} was checked, and the merge on the new head could not be built: ${gitOutput(err)} Nothing was merged. ${committedNote} Next step: call merge-delivery again.`,
        err,
      );
    }

    const diff = await codePathsBetween(dir, validatedTreeInternal, fTree);
    if (!diff.ok) {
      return fail(
        'ADMISSION_FAILED',
        `Failed to compare the validated tree with the merge of ${branchName} onto ${h1_12}: ${diff.message} Nothing was merged. ${committedNote}`,
        diff,
      );
    }
    if (diff.data.length > 0) {
      const listed = diff.data.slice(0, 10).join(', ');
      const more = diff.data.length > 10 ? ` and ${diff.data.length - 10} more` : '';
      return fail(
        'ADMISSION_FAILED',
        `Main moved from ${targetSha12} to ${h1_12} while the merge of ${branchName} was checked, with changes outside the wiki records: ${listed}${more}. Nothing was merged. ${committedNote} Next step: call merge-delivery again; it validates the new merge result.`,
        { paths: diff.data },
      );
    }

    targetToMerge = builtCommit;
  }

  // 6/9. The merge itself — a fast-forward, or `git merge --ff-only` to the commit built above —
  // abort + refuse on failure.
  try {
    await execFile('git', ['merge', '--ff-only', targetToMerge], { cwd: dir });
  } catch (err) {
    // `git merge --ff-only` either succeeds or refuses outright; it never leaves a MERGE_HEAD to abort.
    let started = true;
    try {
      await execFile('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir });
    } catch (probeErr) {
      started = (probeErr as { code?: unknown }).code !== 1;
    }
    let aborted = 'No merge was started; the working tree is unchanged.';
    if (started) {
      aborted = 'The merge was aborted.';
      try {
        await execFile('git', ['merge', '--abort'], { cwd: dir });
      } catch (abortErr) {
        aborted = `The merge could not be aborted (${gitOutput(abortErr)}); check the working tree.`;
      }
    }
    const recorded = [overrideRecord, judgmentsRecord].filter((r) => r !== undefined);
    const committed = recorded.length > 0 ? `Record files already committed before the merge: ${recorded.join(', ')}.` : 'No record file was committed before the merge.';
    let movedNote = '';
    try {
      const nowHead = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
      if (nowHead !== h1) movedNote = ' Main moved during the merge; call merge-delivery again.';
    } catch {
      // Best-effort note only; the refusal below still fires either way.
    }
    return fail(
      'ADMISSION_FAILED',
      `git merge of ${branchName} failed: ${gitOutput(err)}. ${aborted} ${committed} Surface to the operator.${movedNote}`,
      err,
    );
  }

  const allJudged = judged.data.flatMap((r) => r.findings);
  let mergeSha: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
    mergeSha = stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Merge succeeded but could not resolve HEAD sha in ${dir}.`, err);
  }

  // 5. Delete the work item's one branch — only reached after a successful
  // merge, only when git confirms it is fully merged.
  const branches = await deleteMergedBranches(dir, [branchName]);

  // 10. Write the delivered rows' status into their records as a copy — never a gate input.
  const sliceStatus = await writeSliceStatusAfterMerge(dir, handoff_id, undelivered.data);

  return ok({
    mergedBranch: branchName,
    mergeSha,
    reviewId,
    reviewOutcome: outcome,
    verdict,
    gate: overrideUsed ? 'override' : 'evidence',
    mergedSha: branchSha,
    mergeTree: mergeGate.tree,
    validatedTree: overrideUsed ? null : validatedTreeInternal,
    mergeTreeValidation: overrideUsed ? 'override' : mergeGate.validationType,
    judgments: {
      total: allJudged.length,
      fix: allJudged.filter((f) => f.judgment === 'fix').length,
      dismiss: allJudged.filter((f) => f.judgment === 'dismiss').length,
      defer: allJudged.filter((f) => f.judgment === 'defer').length,
    },
    reviewCount,
    implementDeliveries: members.length,
    deletedBranches: branches.deleted,
    keptBranches: branches.kept,
    validationSteps: gate.evidence === null ? 0 : gate.evidence.commands.length + (gate.evidence.setup === null ? 0 : 1),
    slicesNotRequired,
    sliceStatus,
    ...(overrideRecord !== undefined ? { overrideRecord } : {}),
    ...(judgmentsRecord !== undefined ? { judgmentsRecord } : {}),
  });
}
