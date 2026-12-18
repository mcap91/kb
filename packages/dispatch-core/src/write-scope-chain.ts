/**
 * WK-0163: shared ancestor-chain write_scope validator. Mirrors AgentChassis's
 * two-phase pattern (`codex-worker-write-scope-plan.mjs`'s
 * `ensureNewWorkerWriteRoots` / `assertMissingWriteRootParentContained`) —
 * walk a not-yet-existing entry UP to its nearest existing ancestor, then
 * require that ancestor's realpath stay contained within the root's realpath.
 * D2's soft symlink posture: a within-repo symlink ancestor is admitted (its
 * realpath still lands inside the root); an ancestor that resolves outside
 * the root (a symlink escape, or a `..`-relative entry with no admission-time
 * string check upstream) is refused.
 *
 * The SAME walk also resolves the entry's full target path — the nearest
 * existing ancestor's realpath, joined with the not-yet-existing remainder —
 * and refuses it when that resolved path IS the repo root, or equals,
 * contains, or lies inside the repo's `.git` (a corrected redteam finding:
 * checking only the full entry's own realpath misses a not-yet-existing
 * child of a symlinked ancestor, e.g. a tracked `alias -> .git` with entry
 * `alias/worker.txt` — the entry itself has no realpath to check until it is
 * created, but its ancestor already does). Resolving and refusing here means
 * nothing is ever created through a symlinked ancestor that aliases the root
 * or `.git` in the first place.
 *
 * An entry at or under a path the dispatch jail masks (`SECRET_MASK_PATHS`,
 * jail.ts — `.env`, `.claude` at the clone/repo root) is refused
 * `WRITE_SCOPE_UNCAPTURABLE`, whether named literally or reached only through
 * a symlinked ancestor: a worker's write there lands in the mask and never
 * reaches delivery.
 *
 * Pure validation only — this never creates anything on disk;
 * admission.ts's `checkWriteScopeEntryShape` (itself called by
 * `checkStaleWriteScope` and by `createHandoff`) and pipeline.ts's
 * `precreateWriteScopeSkeleton` are the call sites, run against the mother
 * repo and the clone respectively, and all three refuse before any entry is
 * created.
 */
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { lstat, realpath, stat } from 'node:fs/promises';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { SECRET_MASK_PATHS } from './jail.js';

/** Mirrors admission.ts's private helper of the same name (D2's containment rule, applied identically at both call sites). */
function isWithinRoot(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export async function validateWriteScopeChain(rootDir: string, entry: string): Promise<DispatchResult<null>> {
  const rootResolved = resolve(rootDir);
  const target = resolve(rootResolved, entry);

  // Literal refusal: an entry whose own (unresolved) path is at or under a
  // masked name is refused before anything on disk is even looked at — this
  // runs even when the root does not exist on disk yet.
  if (isWithinRoot(rootResolved, target) && target !== rootResolved) {
    const firstSegment = relative(rootResolved, target).split('/')[0];
    const literalMasked = SECRET_MASK_PATHS.find((m) => m.name === firstSegment);
    if (literalMasked) {
      return fail(
        'WRITE_SCOPE_UNCAPTURABLE',
        `write_scope entry "${entry}" is at or under "${literalMasked.name}", a path the dispatch jail masks; a worker's write there never reaches delivery. Make this change as a host step in the work item, outside dispatch.`,
        { entry, masked: literalMasked.name },
      );
    }
  }

  let ancestor = target;

  for (;;) {
    try {
      await lstat(ancestor);
      break;
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) {
        return fail(
          'STALE_WRITE_SCOPE',
          `write_scope entry "${entry}" has no existing ancestor between it and the filesystem root.`,
          { entry },
        );
      }
      ancestor = parent;
    }
  }

  let realRoot: string;
  try {
    realRoot = await realpath(rootResolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return ok(null); // repo root does not exist on disk yet (e.g. authoring-time dry run) — nothing further to resolve.
    }
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" could not be resolved (realpath failed on the repo root).`,
      err,
    );
  }

  let realAncestor: string;
  try {
    realAncestor = await realpath(ancestor);
  } catch (err) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" could not be resolved (realpath failed on its nearest existing ancestor).`,
      err,
    );
  }

  if (!isWithinRoot(realRoot, realAncestor)) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" resolves through an ancestor outside the repo root.`,
      { entry },
    );
  }

  // The nearest existing ancestor's realpath, joined with the remainder that
  // does not exist yet (plain string join: nothing past `ancestor` exists on
  // disk, so there is no further symlink to resolve in the remainder).
  const remainder = relative(ancestor, target);
  const resolvedPath = remainder === '' ? realAncestor : join(realAncestor, remainder);

  if (resolvedPath === realRoot) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" resolves (through a symlink ancestor) to the repo root.`,
      { entry },
    );
  }

  let realGit: string | null;
  try {
    realGit = await realpath(join(realRoot, '.git'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return fail(
        'STALE_WRITE_SCOPE',
        `write_scope entry "${entry}" could not be resolved (realpath failed on ".git").`,
        err,
      );
    }
    realGit = null; // repo has no ".git" on disk yet — nothing to alias through.
  }
  if (realGit !== null && (resolvedPath === realGit || isWithinRoot(realGit, resolvedPath))) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" resolves (through a symlink ancestor) into ".git".`,
      { entry },
    );
  }

  // Resolved refusal: an entry reached only through a symlinked ancestor
  // (e.g. a tracked `cfg -> .claude` with entry `cfg/settings.json`, or an
  // `alias -> .` with entry `alias/.claude/x`) that lands at or under a
  // masked name is refused the same as the literal case above.
  for (const { name } of SECRET_MASK_PATHS) {
    const maskedRoot = join(realRoot, name);
    if (resolvedPath === maskedRoot || isWithinRoot(maskedRoot, resolvedPath)) {
      return fail(
        'WRITE_SCOPE_UNCAPTURABLE',
        `write_scope entry "${entry}" resolves (through a symlink ancestor) into "${name}", a path the dispatch jail masks; a worker's write there never reaches delivery. Make this change as a host step in the work item, outside dispatch.`,
        { entry, masked: name },
      );
    }
  }

  return ok(null);
}

/**
 * The trailing-slash rule, checked against disk: an entry that
 * ends with `/` names a directory, any other entry names one file
 * (`classifyEntry`, jail.ts — the same rule, unchecked). Resolves `entry`
 * onto `rootResolved` the same way `validateWriteScopeChain` does (plain
 * `resolve`, not the ancestor-chain walk — this check only needs the ONE
 * path's own kind, never a symlinked ancestor's), then `stat`s it (a symlink
 * is followed, so a symlinked entry is checked by what it points at, not by
 * being a symlink). A path that does not exist yet passes — a write_scope
 * entry may legitimately name something the worker has not created. Every
 * other `stat` error (including `ENOTDIR`, an ancestor that is a file)
 * refuses closed, carrying the cause. Run AFTER the `.git`/root/escape/
 * masked-path refusals this module and admission.ts's
 * `checkWriteScopeEntryShape` already apply — this is an additional check,
 * never a replacement for them, called from `precreateWriteScopeSkeleton`
 * (pipeline.ts, every entry, against the clone), `createHandoff`
 * (create-handoff.ts, against the repo working tree, only when the handoff
 * has no `base_ref`), and admission's `checkStaleWriteScope` (admission.ts,
 * same working-tree rule and the same `base_ref` condition — a chained
 * handoff's tree is its base branch, which only the clone has, so only the
 * skeleton step can check it there).
 */
export async function checkWriteScopeEntryKind(rootResolved: string, entry: string): Promise<DispatchResult<null>> {
  const target = resolve(rootResolved, entry);
  let st;
  try {
    st = await stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return ok(null);
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" could not be resolved (stat failed).`,
      err,
    );
  }

  const endsWithSlash = entry.endsWith('/');
  if (st.isDirectory() && !endsWithSlash) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" is a directory; write it as "${entry}/".`,
      { entry },
    );
  }
  if (!st.isDirectory() && endsWithSlash) {
    const withoutSlash = entry.replace(/\/+$/, '');
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" is a file; write it as "${withoutSlash}".`,
      { entry },
    );
  }
  return ok(null);
}
