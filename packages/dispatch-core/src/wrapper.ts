import type {
  CleanupOpts,
  CleanupReport,
  StatusResult,
} from './types.js';
import type { DispatchResult } from './errors.js';
import { cleanup } from './cleanup.js';
import { status } from './status.js';

// ---------------------------------------------------------------------------
// Dispatch convenience wrapper
// ---------------------------------------------------------------------------

/**
 * High-level dispatch wrapper that combines common operation sequences.
 *
 * Provides single-call entry points that the CLI layer can invoke directly.
 */

/**
 * Run cleanup on stale dispatch state.
 *
 * This is a direct passthrough to the cleanup module.
 */
export async function cleanupState(opts?: CleanupOpts): Promise<DispatchResult<CleanupReport>> {
  return cleanup(opts);
}

/**
 * Read dispatch status across token state directories and repo-local run bundles.
 */
export async function readDispatchStatus(dir: string): Promise<DispatchResult<StatusResult>> {
  return status(dir);
}
