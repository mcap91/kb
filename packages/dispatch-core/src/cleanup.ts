import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { CleanupOpts, CleanupReport } from './types.js';
import type { DispatchResult } from './errors.js';
import { ok, fail, V2_REFUSAL_CODES } from './errors.js';
import { isRunId } from './paths.js';
import { removeTree } from './remove-tree.js';
import { isRecordedProcessAlive } from './run-state.js';

const DEFAULT_MAX_AGE_DAYS = 7;

/**
 * Grace period before a terminal run dir (`cancelled`, or `failed` with a
 * newer real rerun) becomes eligible for removal by the status pass below,
 * measured from `state.json`'s `completed_at`. Independent of `maxAgeDays`.
 */
const TERMINAL_RUN_GRACE_MS = 24 * 60 * 60 * 1000;

async function listReviewDirs(repoRoot: string): Promise<string[]> {
  const reviewsDir = join(repoRoot, '.agent-runs', 'reviews');
  try {
    return await readdir(reviewsDir);
  } catch {
    return [];
  }
}

async function listRunDirs(repoRoot: string): Promise<{ handoffId: string; runId: string }[]> {
  const runsDir = join(repoRoot, '.agent-runs', 'runs');
  let handoffDirs: string[];
  try {
    handoffDirs = await readdir(runsDir);
  } catch {
    return [];
  }

  const runs: { handoffId: string; runId: string }[] = [];
  for (const handoffId of handoffDirs) {
    const handoffPath = join(runsDir, handoffId);
    try {
      const runIds = await readdir(handoffPath);
      for (const runId of runIds) {
        runs.push({ handoffId, runId });
      }
    } catch {
      // skip inaccessible directories
    }
  }

  return runs;
}




async function isOlderThan(path: string, maxAgeMs: number): Promise<boolean> {
  if (maxAgeMs <= 0) return true;
  try {
    const s = await stat(path);
    return Date.now() - s.mtimeMs > maxAgeMs;
  } catch {
    return false;
  }
}

/** A v2 `state.json` snapshot, read for the status pass below. Fields default per spec when absent/non-number/non-string. */
interface V2StateSnapshot {
  handoffId: string;
  runId: string;
  status: string;
  pid: number;
  pgid: number;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

/** Reads `<runDir>/state.json`. Returns null when unreadable, unparseable, or not `schema_version: 2` (covers the v1 `metadata/state.json` layout, which has nothing at this path). */
async function readV2State(runDir: string): Promise<Omit<V2StateSnapshot, 'handoffId' | 'runId'> | null> {
  try {
    const raw = await readFile(join(runDir, 'state.json'), 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.schema_version !== 2) return null;
    return {
      status: typeof parsed.status === 'string' ? parsed.status : '',
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      pgid: typeof parsed.pgid === 'number' ? parsed.pgid : 0,
      startedAt: typeof parsed.started_at === 'string' ? parsed.started_at : null,
      completedAt: typeof parsed.completed_at === 'string' ? parsed.completed_at : null,
      error: typeof parsed.error === 'string' ? parsed.error : null,
    };
  } catch {
    return null;
  }
}

/** True when `error` carries a recorded pipeline refusal (`<code>: <message>` for a code in `V2_REFUSAL_CODES`) rather than free text. */
function isRefusalError(error: string): boolean {
  return V2_REFUSAL_CODES.some((code) => error.startsWith(`${code}: `));
}

/**
 * True when `other` is a real rerun of a run started at `candidateStartedAt`:
 * started later (an unparseable `started_at` on either side means "not
 * later") and in a status that represents a genuine attempt — `running`,
 * `delivered`, or `failed` with no recorded refusal code (a null `error`,
 * the `no_delta` outcome, counts as a real rerun).
 */
function isRealRerun(candidateStartedAt: string | null, other: V2StateSnapshot): boolean {
  const candidateTime = Date.parse(candidateStartedAt ?? '');
  const otherTime = Date.parse(other.startedAt ?? '');
  if (Number.isNaN(candidateTime) || Number.isNaN(otherTime)) return false;
  if (!(otherTime > candidateTime)) return false;

  if (other.status === 'running' || other.status === 'delivered') return true;
  if (other.status === 'failed') {
    return other.error === null || !isRefusalError(other.error);
  }
  return false;
}

/** Eligible when past the grace period (measured from `completed_at`) and the recorded process is not alive. */
function isEligible(snapshot: V2StateSnapshot): boolean {
  if (snapshot.completedAt === null) return false;
  const completedTime = Date.parse(snapshot.completedAt);
  if (Number.isNaN(completedTime)) return false;
  if (Date.now() - completedTime <= TERMINAL_RUN_GRACE_MS) return false;
  return !isRecordedProcessAlive(snapshot.pid, snapshot.pgid);
}

export async function cleanup(opts: CleanupOpts = {}): Promise<DispatchResult<CleanupReport>> {
  const maxAgeDays = opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;

  const report: CleanupReport = {
    orphanReviews: [],
    orphanRuns: [],
    cancelledRuns: [],
    supersededRuns: [],
    staleTokens: [],
    expiredTokens: [],
    totalRemoved: 0,
    skipped: [],
  };

  try {
    if (opts.dir) {
      const reviewIds = await listReviewDirs(opts.dir);

      for (const reviewId of reviewIds) {
        const reviewPath = join(opts.dir, '.agent-runs', 'reviews', reviewId);
        const old = await isOlderThan(reviewPath, maxAgeMs);
        if (old) {
          const removed = await removeTree(reviewPath);
          if (removed.ok) {
            report.orphanReviews.push(reviewId);
            report.totalRemoved++;
          } else {
            report.skipped.push({ path: resolve(reviewPath), error: removed.message });
          }
        }
      }
    }

    if (opts.dir) {
      const runs = await listRunDirs(opts.dir);
      const reviewIds = await listReviewDirs(opts.dir);
      const reviewIdSet = new Set(reviewIds);

      for (const { handoffId, runId } of runs) {
        const runDir = join(opts.dir, '.agent-runs', 'runs', handoffId, runId);
        const metaPath = join(runDir, 'metadata', 'review.json');
        let isOrphan = false;

        try {
          const raw = await readFile(metaPath, 'utf-8');
          const meta = JSON.parse(raw) as { review_id?: string; reviewId?: string };
          const reviewId = meta.review_id ?? meta.reviewId;
          if (reviewId && !reviewIdSet.has(reviewId)) {
            isOrphan = true;
          }
        } catch {
          const old = await isOlderThan(runDir, maxAgeMs);
          if (old) isOrphan = true;
        }

        if (isOrphan) {
          const removed = await removeTree(runDir);
          if (removed.ok) {
            report.orphanRuns.push(`${handoffId}/${runId}`);
            report.totalRemoved++;
          } else {
            report.skipped.push({ path: resolve(runDir), error: removed.message });
          }
        }
      }
    }

    if (opts.dir) {
      // Re-list: the age/review-pointer pass above may have already removed
      // some of these dirs, and this pass must never re-read one it removed.
      const runs = await listRunDirs(opts.dir);

      const snapshots: V2StateSnapshot[] = [];
      for (const { handoffId, runId } of runs) {
        if (!isRunId(runId)) continue;
        const runDir = join(opts.dir, '.agent-runs', 'runs', handoffId, runId);
        const state = await readV2State(runDir);
        if (state) snapshots.push({ ...state, handoffId, runId });
      }

      const byHandoff = new Map<string, V2StateSnapshot[]>();
      for (const snapshot of snapshots) {
        const siblings = byHandoff.get(snapshot.handoffId) ?? [];
        siblings.push(snapshot);
        byHandoff.set(snapshot.handoffId, siblings);
      }

      for (const snapshot of snapshots) {
        if (!isEligible(snapshot)) continue;

        let selection: 'cancelled' | 'superseded' | null = null;
        if (snapshot.status === 'cancelled') {
          selection = 'cancelled';
        } else if (snapshot.status === 'failed') {
          const siblings = byHandoff.get(snapshot.handoffId) ?? [];
          const hasRealRerun = siblings.some(
            (other) => other !== snapshot && isRealRerun(snapshot.startedAt, other),
          );
          if (hasRealRerun) selection = 'superseded';
        }

        if (!selection) continue;

        const runDir = join(opts.dir, '.agent-runs', 'runs', snapshot.handoffId, snapshot.runId);
        const removed = await removeTree(runDir);
        if (removed.ok) {
          if (selection === 'cancelled') {
            report.cancelledRuns.push(`${snapshot.handoffId}/${snapshot.runId}`);
          } else {
            report.supersededRuns.push(`${snapshot.handoffId}/${snapshot.runId}`);
          }
          report.totalRemoved++;
        } else {
          report.skipped.push({ path: resolve(runDir), error: removed.message });
        }
      }
    }

    return ok(report);
  } catch (err) {
    return fail('CLEANUP_ERROR', 'Cleanup failed unexpectedly.', err);
  }
}
