/**
 * Ephemeral clone management (spec §8; WK-0074 B4R proven; T5 S0 slice).
 *
 * Every implement run executes in an ephemeral FULL clone at a pinned `base_sha`
 * (spec §8, decision R2/R5: the mother repo is read-only to dispatch; clone root is
 * dispatch-owned, disk-backed, and NEVER `/tmp` — tmpfs would put node_modules in
 * RAM/vmmem). The orchestrator runs natively on Linux (D3/D6): the mother repo and
 * the clone root both live on the same host ext4 filesystem at
 * `~/.kb-dispatch/clones/<run>` (measured: clone-in 1.06s, push-back 161ms —
 * WK-0074 GATE 2 B10/B11 — from the earlier Windows+WSL2 rig; the same script content
 * now runs via direct `bash -c`, not `wsl.exe`). This module only knows how to
 * create, remove, and sweep those clones; the delivery/plumbing-commit path (§8
 * canonical delivery sequence) is a separate module (delivery.ts, Wave 2b).
 */
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { ok } from './errors.js';
import { execBash } from './exec-direct.js';
import { SECRET_MASK_PATHS } from './jail.js';
import { removeTree } from './remove-tree.js';

export interface CloneOpts {
  /** Absolute path to the mother repo. */
  motherRepo: string;
  /** Run ID (used to name the clone dir). */
  runId: string;
  /** base_sha to checkout in the clone. */
  baseSha: string;
  /** The clone root (default: ~/.kb-dispatch/clones). */
  cloneRoot?: string;
}

export interface CloneResult {
  /** Absolute path to the clone directory. */
  clonePath: string;
  /** The actual base_sha checked out. */
  baseSha: string;
}

// New v2 error code produced by this module; will be merged into the shared
// DispatchErrorCode union in errors.ts at wave-3 integration. errors.ts is not
// modified by this file (wave-2 constraint).
type CloneErrorCode = 'CLONE_FAILED';

function fail<T = never>(message: string, detail?: unknown): DispatchResult<T> {
  return { ok: false, error: 'CLONE_FAILED' as CloneErrorCode, message, detail } as unknown as DispatchResult<T>;
}

/** The clone root's `~/`-relative string form, as given to `createClone` when the caller supplies none. */
export const DEFAULT_CLONE_ROOT = '~/.kb-dispatch/clones';
// 24h — best-effort orphan sweep (spec §8 decision R5), not a hard guarantee.
const ORPHAN_THRESHOLD_SECONDS = 24 * 60 * 60;

/**
 * The clone directory `createClone` makes for a run id —
 * `$HOME/.kb-dispatch/clones/<run id>`, `$HOME` read from the process
 * environment AT CALL TIME: the same variable `buildCloneScript`'s
 * `toShellPath` rewrite of `DEFAULT_CLONE_ROOT` hands to the spawned bash
 * (`exec-direct.ts` merges `process.env` into the child's env), never
 * `os.homedir()` (which `CANONICAL_CLONE_ROOT` below freezes once, at module
 * load). This keeps the helper in step with `createClone`'s own script even
 * under a test's throwaway `HOME` override; `removeClone`'s structural guard
 * stays pinned to the real `CANONICAL_CLONE_ROOT`, so it still refuses every
 * clone made under that throwaway `HOME`, exactly as it already refuses every
 * clone there today.
 */
export function getClonePathForRun(runId: string, cloneRoot: string = DEFAULT_CLONE_ROOT): string {
  const root = cloneRoot.startsWith('~/') ? join(process.env.HOME ?? '', cloneRoot.slice(2)) : cloneRoot;
  return join(root, runId);
}

// removeClone hardening (mid_project_review_rulings.md ruling 6, "Ruling 6 —
// D2-remainder"; D6 component 12). The one canonical clone root every real
// run uses — removeClone refuses to delete anything whose resolved (symlink-
// followed) parent directory isn't exactly this. Threat surface is small:
// clonePath is a `const` pipeline.ts builds from CLONE_ROOT + a server-
// generated `RUN-${randomUUID()}` (pipeline.ts:195-196, regex-locked at
// createClone) — never LLM-influenced, never exposed on an MCP tool schema,
// never reassigned. This is defense-in-depth against a bug in kb's own code,
// not adversarial input. Exported: the one definition of the resolved
// absolute default clone root (DEFAULT_CLONE_ROOT above, after `~`
// expansion) — the directory createClone uses when no `cloneRoot` option is
// given. Other modules needing that value import it from here rather than
// pinning a second copy that could drift from this one.
export const CANONICAL_CLONE_ROOT = join(homedir(), '.kb-dispatch', 'clones');
const RUN_ID_BASENAME_PATTERN = /^RUN-/;

// runId / baseSha are interpolated directly into a generated bash script (the
// script is one argv element handed to `bash -c`, not shell-escaped argv — spec
// §11), so both are restricted to a safe ref/identifier charset before they
// ever reach script text.
const SAFE_REF_PATTERN = /^[A-Za-z0-9._/-]+$/;

/** Rewrite a leading `~/` to `$HOME/` so the path expands correctly even when the
 * generated script double-quotes it (bare `~` does not expand inside double quotes,
 * but `$HOME` does). */
function toShellPath(path: string): string {
  return path.startsWith('~/') ? `$HOME/${path.slice(2)}` : path;
}

/** Expand a leading `~/` with `os.homedir()`; any other path is returned as given. */
function expandHome(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

function buildCloneScript(motherRepoPath: string, cloneRootShell: string, runId: string, baseSha: string): string {
  // Every git invocation here is a fresh clone under dispatch's own clone root
  // (never the mother repo), so the frozen delivery config (§8 canonical sequence)
  // does not apply — that config guards the plumbing-commit/push-back path in
  // delivery.ts, not this read-only clone-in step. git's own chatter is redirected to
  // stderr so this script's stdout carries exactly the two facts the caller needs.
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `CLONE_ROOT="${cloneRootShell}"`,
    `CLONE_DIR="$CLONE_ROOT/${runId}"`,
    'mkdir -p "$CLONE_ROOT"',
    `git clone "${motherRepoPath}" "$CLONE_DIR" >&2`,
    'cd "$CLONE_DIR"',
    `git checkout "${baseSha}" >&2`,
    'echo "$CLONE_DIR"',
    'git rev-parse HEAD',
    '',
  ].join('\n');
}

/**
 * Refuse a clone whose `.env` or `.claude` secret-mask path (jail.ts's
 * `buildJailPlanSteps`, which masks each one by its own name, last, right
 * before the final `.git` bind) is a TRACKED SYMLINK — e.g. `.claude -> .`,
 * `.claude -> .git`, `.claude -> evil`, or `.env -> src/a.ts`. Without this
 * gate a symlinked mask path lets a committed payload reach the jail
 * unmasked (the mask lands on the symlink's target, never the real
 * `.env`/`.claude`) or, for `.claude -> <repo-root-alias>`, makes the mask's
 * own tmpfs cover something other than the intended directory. Point-in-time
 * gate, run right after checkout, for every clone this module creates
 * (`createClone` is the only clone path, shared by worker dispatch and
 * `runHostValidation`'s re-clone) — in-jail writability of these paths is a
 * separate concern, handled by jail.ts's own mount recipe, not this check's.
 * A real `.env` file or `.claude/` directory (not a symlink) is untouched —
 * still masked by jail.ts, same as always.
 * @internal clone.ts internal — exported for direct unit testing, and called
 * a second time by the pipeline right after it restores a salvage branch's
 * working tree onto an existing clone, since that restore can itself lay
 * down a symlink this module's own call already ran before the restore ever
 * happened.
 */
export async function checkMaskPathsNotSymlinks(clonePath: string): Promise<DispatchResult<null>> {
  for (const { name } of SECRET_MASK_PATHS) {
    const maskPath = join(clonePath, name);
    let st;
    try {
      st = await lstat(maskPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue; // does not exist in this clone — nothing to check.
      return fail(`Refusing clone: failed to check "${name}" (${maskPath}) for a symlink.`, { path: maskPath, err: String(err) });
    }
    if (st.isSymbolicLink()) {
      return fail(
        `Refusing clone: "${name}" (${maskPath}) is a symlink; a committed secret-mask path must be a real file or directory.`,
        { path: maskPath },
      );
    }
  }
  return ok(null);
}

/**
 * Create an ephemeral full clone of the mother repo at a pinned `base_sha`, on
 * the dispatch-owned clone root. Steps (spec §8 step 2 / WK-0074 B10):
 * resolve the clone root, `mkdir -p` it, `git clone` the mother repo,
 * `git checkout base_sha` inside the clone. The clone directory and the
 * resolved HEAD sha are read back off the script's stdout rather than
 * assumed, since `base_sha` may be a symbolic ref.
 */
export async function createClone(opts: CloneOpts): Promise<DispatchResult<CloneResult>> {
  if (!opts.motherRepo.trim()) {
    return fail('Refusing to clone: motherRepo is empty.');
  }
  if (!SAFE_REF_PATTERN.test(opts.runId)) {
    return fail('Refusing to clone: runId contains unsafe characters.', { runId: opts.runId });
  }
  if (!SAFE_REF_PATTERN.test(opts.baseSha)) {
    return fail('Refusing to clone: baseSha contains unsafe characters.', { baseSha: opts.baseSha });
  }

  const cloneRoot = opts.cloneRoot ?? DEFAULT_CLONE_ROOT;
  const scriptContent = buildCloneScript(opts.motherRepo, toShellPath(cloneRoot), opts.runId, opts.baseSha);

  const execResult = await execBash({ scriptContent });
  if (!execResult.ok) return execResult;

  if (execResult.data.exitCode !== 0) {
    return fail(
      `Clone script exited with code ${execResult.data.exitCode} for run ${opts.runId}.`,
      execResult.data,
    );
  }

  const lines = execResult.data.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const clonePath = lines[0];
  const resolvedBaseSha = lines[1] ?? opts.baseSha;

  if (!clonePath) {
    return fail('Clone script produced no clone path on stdout.', execResult.data);
  }

  const maskCheck = await checkMaskPathsNotSymlinks(clonePath);
  if (!maskCheck.ok) {
    await removeClone(clonePath);
    return maskCheck;
  }

  return ok({ clonePath, baseSha: resolvedBaseSha });
}

/**
 * Structural guard over an already-resolved (symlink-followed) clone path:
 * does it look like a genuine dispatch-owned clone directory? Pure and
 * exported separately from `removeClone` so the check itself is unit-testable
 * without touching the filesystem (ruling 6's four checks, minus the
 * `realpath` step which necessarily needs the real filesystem).
 *
 * Three checks, run in order:
 * 1. parent directory equals the canonical clone root exactly
 * 2. basename matches `^RUN-`
 * 3. the runId (basename minus the `RUN-` prefix) contains no `/` or `..`
 *
 * The third check is defense-in-depth on top of the first two: `dirname`/
 * `basename` on an already-realpath'd input can't smuggle a traversal by
 * construction, but a literal (non-traversing) `..` substring inside the id
 * itself — e.g. a directory genuinely named `RUN-..evil` — would still pass
 * checks 1-2, so it's rejected explicitly here rather than assumed away.
 */
function checkClonePathStructure(resolvedPath: string): { safe: true } | { safe: false; reason: string } {
  const parent = dirname(resolvedPath);
  if (parent !== CANONICAL_CLONE_ROOT) {
    return { safe: false, reason: `parent directory "${parent}" is not the canonical clone root "${CANONICAL_CLONE_ROOT}"` };
  }

  const base = basename(resolvedPath);
  if (!RUN_ID_BASENAME_PATTERN.test(base)) {
    return { safe: false, reason: `basename "${base}" does not match the ^RUN- pattern` };
  }

  const runId = base.slice('RUN-'.length);
  if (runId.includes('/') || runId.includes('..')) {
    return { safe: false, reason: `runId "${runId}" contains unsafe characters` };
  }

  return { safe: true };
}

/**
 * Remove an ephemeral clone directory (spec §8 step 4: after delivery has
 * captured any tree delta — capture-before-delete is the CALLER's responsibility,
 * this function only performs the deletion).
 *
 * Hardened per ruling 6 (D6 component 12): the old substring guard
 * (`includes('.kb-dispatch')`) is replaced with four structural checks before
 * any deletion is attempted — `realpath` the target to resolve symlinks, then
 * `checkClonePathStructure` above (canonical parent / `^RUN-` basename / safe
 * runId). A target that no longer exists is treated as already-removed
 * (`ok(undefined)`), matching `rm -rf`'s own idempotent semantics — this
 * function never had a way to report "was already gone" as distinct from
 * "removed it" and doesn't start now. Any other check failure refuses the
 * deletion with an error Result; it never throws.
 *
 * Deletion itself is the shared remover `removeTree` in remove-tree.ts: it
 * makes read-only real directories writable and retries once, so a clone
 * holding a folder a worker left read-only still comes out in one pass
 * instead of failing the whole removal.
 */
export async function removeClone(clonePath: string): Promise<DispatchResult<void>> {
  const trimmed = clonePath.trim();
  if (!trimmed) {
    return fail('Refusing to remove clone: path is empty.', { clonePath });
  }

  let resolved: string;
  try {
    resolved = await realpath(trimmed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // Already gone. rm -rf on a missing target is a silent no-op too.
      return ok(undefined);
    }
    return fail('Refusing to remove clone: failed to resolve real path.', { clonePath, err: String(err) });
  }

  const structureCheck = checkClonePathStructure(resolved);
  if (!structureCheck.safe) {
    return fail(`Refusing to remove clone: ${structureCheck.reason}.`, { clonePath, resolved });
  }

  const removeResult = await removeTree(resolved);
  if (!removeResult.ok) {
    return fail(`Failed to remove clone at ${resolved}: ${removeResult.message}`, removeResult);
  }

  return ok(undefined);
}

/**
 * Best-effort startup sweep of unclaimed run dirs under the clone root (spec §8
 * decision R5): removes any clone directory older than 24h. Safe by construction —
 * clones share no git metadata with the mother repo, so a stray removal here can
 * never corrupt it. Not a hard guarantee: a slow-running legitimate clone older than
 * the threshold would also be swept; callers that need a stronger guarantee should
 * not rely on this alone.
 *
 * Wired at the top of `runDispatch()` (D6 Phase 2, ruling 7 component 13):
 * called once per run, best-effort — errors are logged, never thrown, and
 * never block or refuse the run.
 *
 * shortcut: a kept clone that no dispatch of its handoff recovers within 24 h
 * is removed with its work. Upgrade when a kept clone's work is found lost
 * this way.
 *
 * Selection: every entry directly under the root whose name does not start
 * with `.`, and that `lstat` (never following a symlink) reports as a real
 * directory — a symlink under the root is left alone, since `createClone`
 * only ever makes real directories there. An entry past the threshold is
 * removed with the shared remover `removeTree` in remove-tree.ts (which
 * makes read-only folders writable before retrying). Removal failures do not stop
 * the pass: every selected entry is attempted, and a failure is recorded in
 * `skipped` rather than aborting the remaining entries (replacing the old
 * `set -euo pipefail` bash sweep, which stopped at the first one it could
 * not remove).
 */
export async function sweepOrphanClones(cloneRoot?: string): Promise<DispatchResult<{ removed: string[] }>> {
  const root = cloneRoot === undefined ? CANONICAL_CLONE_ROOT : expandHome(cloneRoot);

  try {
    await mkdir(root, { recursive: true });
  } catch (err) {
    return fail(`Failed to create clone root ${root}.`, { root, err: String(err) });
  }

  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (err) {
    return fail(`Failed to read clone root ${root}.`, { root, err: String(err) });
  }

  const now = Date.now();
  const removed: string[] = [];
  const skipped: { path: string; error: string }[] = [];

  for (const entry of entries) {
    if (entry.startsWith('.')) continue;

    const entryPath = join(root, entry);
    let st;
    try {
      st = await lstat(entryPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue; // symlinks (and anything else) are not swept.

    const ageSeconds = (now - st.mtimeMs) / 1000;
    if (ageSeconds <= ORPHAN_THRESHOLD_SECONDS) continue;

    const removeResult = await removeTree(entryPath);
    if (removeResult.ok) {
      removed.push(entryPath);
    } else {
      skipped.push({ path: entryPath, error: removeResult.message });
    }
  }

  if (skipped.length > 0) {
    return fail(
      `Sweep could not remove: ${skipped.map((s) => `${s.path} (${s.error})`).join('; ')}`,
      { removed, skipped },
    );
  }

  return ok({ removed });
}
