/**
 * §7 admission gate — S4 full 13-check gate, plus the work-item-existence
 * gate (`checkWorkItemExists`), which sits outside the upstream §7 numbering.
 * That gate only proves the declared work_item's work-item file exists on
 * disk: no initiative read, no initiative id resolution. Whether a work item
 * connects to an initiative is enforced by lint (a status-scoped `ORPHAN_WK`
 * error), not at dispatch admission. §7.11 `no_isolation_route` is
 * deferred to S5. §7.4's acceptance/validation requirement needs no separate
 * check here — ho.ts already enforces it as a required field for all four modes
 * at parse time. §7.6-§7.9 (credentials_with_web / unknown_profile /
 * credential_preflight_failed / backend_unreachable) and §7.13
 * (context_budget_exceeded) live in pipeline.ts instead of here: they need facts
 * (resolved model, resolved credentials, the assembled prompt) this module never
 * has. Checks below run in spec order, failing closed on the first violation.
 * The `base_drift` check (`checkBaseDrift`), run last after baseSha
 * resolution, sits outside the upstream §7 numbering.
 */
import { execFile as execFileCb } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { readFile, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

import { readSlices } from '@kb/wiki-core';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { FULL_SHA, type Handoff, type HandoffMode } from './ho.js';
import type { WikiShape } from './jail.js';
import { probeWikiSource } from './wiki-source.js';
import { checkWriteScopeEntryKind, validateWriteScopeChain } from './write-scope-chain.js';
import { checkDataMountEntry, isMountableRoot, isWithinRoot } from './mountability.js';
import { MOUNT_NAME, getHostConfigPath, loadHostConfig, type HostConfig } from './host-config.js';
import { loadLimitsConfig } from './repo-config.js';
import {
  checkUnfinishedTailBlocks,
  checkUnfinishedTailScope,
  findActiveWorkItemRun,
  findWorkItemChainHead,
  peekUnfinishedTail,
  refuseConflictsWithHead,
  type ChainCommitKind,
} from './work-item-chain.js';

const execFile = promisify(execFileCb);

export interface AdmissionResult {
  handoff: Handoff;
  repoRoot: string;
  baseSha: string;
  /**
   * The commit mother `HEAD` pointed to when admission ran — the attribute
   * source (`--attr-source`) every host git call in the clone uses. Equal to
   * `baseSha` for a handoff with no `base_ref`; deliberately NOT `baseSha`
   * for a chained handoff, whose `base_ref` can point at an unreviewed
   * `dispatch/` commit.
   */
  attrSha: string;
  /** Canonicalized (realpath'd) `runtime_envs` entries (WK-0201) — empty when none declared. */
  runtimeEnvPaths: readonly string[];
  /**
   * Accepted mount paths in handoff order, one list per field. A `host:<name>`
   * entry carries the ABSOLUTE path resolved from host.json; an absolute
   * entry carries the entry itself, unchanged. Pipeline binds these — never
   * the authored strings — and capture labels the response doc by the AUTHORED
   * entries.
   */
  dataMountPaths: readonly string[];
  exportMountPaths: readonly string[];
}

const VALID_MODES: readonly HandoffMode[] = ['implement', 'code_review', 'redteam', 'research', 'explore_code'];

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * §7.2 `envelope_exceeds_mode`. Per §6's ceiling table, the only violations
 * possible are: write_scope declared outside `implement` (implement's own
 * requirement that it be non-empty is `missing_write_scope`'s job below, not
 * this check's — a ceiling caps a request, it doesn't impose a floor); and
 * web:true for `code_review`/`redteam`/`explore_code` (none of the three ever
 * allow it). `research` permits web either way and `implement` permits it
 * opt-in, so neither mode can trip this check on web.
 */
function checkEnvelope(handoff: Handoff): DispatchResult<null> {
  if (handoff.mode !== 'implement' && handoff.write_scope.length > 0) {
    return fail(
      'ENVELOPE_EXCEEDS_MODE',
      `Handoff ${handoff.id} (mode=${handoff.mode}) declares write_scope, exceeding the mode ceiling (write_scope must be empty outside mode=implement).`,
      { mode: handoff.mode, write_scope: handoff.write_scope },
    );
  }

  if ((handoff.mode === 'code_review' || handoff.mode === 'redteam' || handoff.mode === 'explore_code') && handoff.web) {
    return fail(
      'ENVELOPE_EXCEEDS_MODE',
      `Handoff ${handoff.id} (mode=${handoff.mode}) requests web:true, exceeding the mode ceiling (web is never allowed for mode=${handoff.mode}).`,
      { mode: handoff.mode },
    );
  }

  return ok(null);
}

/**
 * The one entry-shape rule shared by `checkStaleWriteScope` below (admission,
 * refusal `STALE_WRITE_SCOPE` naming the entry), `createHandoff`
 * (refuses to author the HO with the same code), and
 * pipeline.ts's `precreateWriteScopeSkeleton` (refuses before creating
 * anything in the clone) — mirrors AgentChassis's
 * `relativeAuthorityPathToAbsolute`'s `.git`-segment and root-aliasing
 * refusals (`launch-isolation-worker-scope.mjs`). Refuses, for EVERY family
 * (the refusal text names only this rule — it never points to another
 * family):
 *   - an entry with a `.git` path segment anywhere in the path (e.g.
 *     `.git/hooks/`, `src/.git/x`);
 *   - an entry that resolves (plain `path.resolve`, no realpath needed) to
 *     the repo root itself (`""`, `.`, `./`, `/`, or any other entry whose
 *     resolution lands back on `repoRootResolved`);
 *   - an entry whose RESOLVED path — the nearest existing ancestor's
 *     realpath, joined with the not-yet-existing remainder
 *     (`validateWriteScopeChain`, write-scope-chain.ts) — is the repo root,
 *     or equals, contains, or lies inside the repo's `.git`. Resolving
 *     through the nearest EXISTING ancestor (not just the full entry path)
 *     is what closes a tracked `alias -> .git` with a not-yet-existing child
 *     (e.g. `alias/worker.txt`): the entry itself has nothing to realpath
 *     yet, but its ancestor already does, so the alias is caught before
 *     anything is created through it.
 * A root-level FILE entry (e.g. `README.md`) is ADMITTED: every family now
 * gets exact-file binds, so no family ever widens a root-level file entry to
 * the writable root itself anymore. An entry at or under a path the dispatch
 * jail masks (`SECRET_MASK_PATHS`, jail.ts), as written or through a
 * symlinked ancestor, is refused `WRITE_SCOPE_UNCAPTURABLE`.
 */
export async function checkWriteScopeEntryShape(repoRootResolved: string, entry: string): Promise<DispatchResult<null>> {
  if (entry.split('/').includes('.git')) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" has a ".git" path segment; no write_scope entry may touch ".git".`,
      { entry },
    );
  }

  // Root-equivalent literal forms (`""`, `.`, `./`, `/`) all strip to `""` or
  // `"."` once trailing slashes are removed — checked directly rather than
  // through `path.resolve`, which (for an ABSOLUTE entry like `/`) ignores
  // `repoRootResolved` entirely and would otherwise let it slip through this
  // check unrefused (createHandoff has no separate pre-check for absolute
  // entries the way admission.ts's `checkStaleWriteScope` does). The
  // `path.resolve` comparison stays as defense-in-depth for any other
  // relative form that strings its way back to the root (e.g. `src/..`).
  const withoutTrailingSlash = entry.replace(/\/+$/, '');
  const resolved = resolve(repoRootResolved, entry);
  if (withoutTrailingSlash === '' || withoutTrailingSlash === '.' || resolved === repoRootResolved) {
    return fail(
      'STALE_WRITE_SCOPE',
      `write_scope entry "${entry}" resolves to the repo root; no write_scope entry may be the repo root itself.`,
      { entry },
    );
  }

  // The ancestor-walk-and-realpath resolution (escape check plus the root/
  // `.git` alias check) lives in write-scope-chain.ts's `validateWriteScopeChain`
  // — the one shared implementation `checkStaleWriteScope`, `createHandoff`,
  // and `precreateWriteScopeSkeleton` all go through via this function.
  return validateWriteScopeChain(repoRootResolved, entry);
}

/**
 * §7.3 `stale_write_scope`. Every entry must be repo-relative, resolve inside
 * the repo (string check below), and pass the shared entry-shape rule above
 * (`checkWriteScopeEntryShape`): `.git` segment / root-aliasing, and the
 * ancestor-chain resolution (`validateWriteScopeChain`) — walk up to
 * the nearest existing ancestor, require its realpath stay within the repo
 * root's realpath, then refuse a resolved path (ancestor realpath + remainder)
 * that is the root or touches `.git`. A brand-new multi-level path (e.g.
 * `tests/golden/smoke.txt` in a repo with no `tests/`) is admitted — pipeline
 * step 9b creates the full hierarchy — but a symlink ancestor that resolves
 * outside the repo, or that aliases the root or `.git`, is refused (an
 * ordinary within-repo symlink is fine). An entry at or under a path the
 * dispatch jail masks (`SECRET_MASK_PATHS`, jail.ts), as written or through a
 * symlinked ancestor, is refused `WRITE_SCOPE_UNCAPTURABLE`. For a handoff
 * with no `base_ref`, an entry also runs `checkWriteScopeEntryKind`
 * (write-scope-chain.ts): a trailing `/` must name a directory and any other
 * entry must name a file, checked against this repo's working tree — an
 * early refusal; the authoritative check is pipeline.ts's
 * `precreateWriteScopeSkeleton`, against the clone, for every handoff
 * regardless of `base_ref`.
 */
async function checkStaleWriteScope(handoff: Handoff, repoRootResolved: string): Promise<DispatchResult<null>> {
  for (const entry of handoff.write_scope) {
    if (isAbsolute(entry)) {
      return fail(
        'STALE_WRITE_SCOPE',
        `Handoff ${handoff.id} write_scope entry "${entry}" is an absolute path; write_scope must be repo-relative.`,
        { entry },
      );
    }

    const resolved = resolve(repoRootResolved, entry);
    if (!isWithinRoot(repoRootResolved, resolved)) {
      return fail(
        'STALE_WRITE_SCOPE',
        `Handoff ${handoff.id} write_scope entry "${entry}" resolves outside the repo root.`,
        { entry },
      );
    }

    // checkWriteScopeEntryShape already runs validateWriteScopeChain's
    // ancestor-walk resolution internally — one call, not a second re-run of
    // the identical rule.
    const entryShapeCheck = await checkWriteScopeEntryShape(repoRootResolved, entry);
    if (!entryShapeCheck.ok) return entryShapeCheck;

    // The file-or-directory kind check runs here only for a handoff with no
    // base_ref: a chained handoff's clone is cut from base_ref, not the
    // mother repo's working tree this function checks, so that tree is left
    // to precreateWriteScopeSkeleton (pipeline.ts), the authoritative,
    // clone-side check every handoff gets regardless of base_ref.
    if (!handoff.base_ref) {
      const entryKindCheck = await checkWriteScopeEntryKind(repoRootResolved, entry);
      if (!entryKindCheck.ok) return entryKindCheck;
    }
  }

  return ok(null);
}

/**
 * WK-0180 `write_scope_uncapturable`: refuse a write_scope entry that `git`
 * itself will never stage. Delivery's `git add -A` (delivery.ts) silently
 * skips gitignored paths, so a worker write there is uncapturable by
 * construction — a successful worker run would land as a misleading
 * `no_delta` failure. `git check-ignore -v` exits 0 (one match) or 1 (no
 * match) and evaluates patterns against the pathname (not filesystem state),
 * so brand-new paths not yet on disk are checked correctly — PROVIDED the
 * entry's own trailing `/` is passed through unchanged: that trailing slash
 * is what tells git a not-yet-existing entry is a directory, which is what
 * makes a directory-only gitignore pattern (e.g. `foo/`) match. Passing the
 * entry as declared therefore also gives the operator's ruling for free: a
 * directory-only pattern matches the directory pathname itself but not an
 * ignored sub-path nested under an otherwise-clean directory scope (e.g.
 * write_scope `docs/` with `docs/scratch/` gitignored checks `docs/` against
 * `docs/scratch/`'s pattern and does not match) — delivery.ts's guard 2 names
 * those sub-paths if the worker actually writes them. Auto-stripping ignored
 * entries from write_scope is rejected; refuse instead.
 */
async function checkUncapturableWriteScope(handoff: Handoff, repoRoot: string): Promise<DispatchResult<null>> {
  for (const entry of handoff.write_scope) {
    let stdout: string;
    try {
      const result = await execFile('git', ['check-ignore', '-v', entry], { cwd: repoRoot });
      stdout = result.stdout;
    } catch (err) {
      const execErr = err as { code?: number };
      if (execErr.code === 1) continue; // not ignored — admitted
      return fail(
        'ADMISSION_FAILED',
        `Failed to run "git check-ignore -v ${entry}" in ${repoRoot}.`,
        err,
      );
    }

    const line = stdout.split('\n').find((l) => l.trim().length > 0) ?? '';
    // check-ignore -v output: `<source>:<linenum>:<pattern>\t<pathname>`.
    const match = line.match(/^(.+):(\d+):([^\t]*)\t(.*)$/);
    const source = match ? `${match[1]}:${match[2]}:${match[3]}` : line;

    return fail(
      'WRITE_SCOPE_UNCAPTURABLE',
      `Handoff ${handoff.id} write_scope entry "${entry}" is gitignored (ignored by ${source}); delivery's "git add -A" can never capture writes there.`,
      { entry, rule: source },
    );
  }

  return ok(null);
}

/**
 * True when a read_first entry resolves against the base_ref tree rather than
 * the mother repo's working tree: a chained HO's clone is cut from base_ref, so
 * that tree is the world its worker reads. A non-wiki entry always does. A wiki
 * entry does only in the tracked shape, where the clone carries the base_ref
 * copy of wiki/; the nested-private wiki is bound live, so its entries resolve
 * against the wiki working tree. `wikiShape` is null when the probe failed
 * (or was not needed): wiki entries then keep the working-tree rule and the
 * other gates report a broken wiki source.
 */
function resolvesAgainstBaseRef(baseRef: string | null, entry: string, wikiShape: WikiShape | null): boolean {
  if (baseRef === null) return false;
  return !isWikiPath(entry) || wikiShape === 'tracked';
}

/** Wiki shape for a chained handoff's read_first, probed once; null when no probe is needed or it fails. */
async function probeReadFirstShape(
  baseRef: string | null,
  entries: readonly string[],
  repoRoot: string,
): Promise<WikiShape | null> {
  if (baseRef === null || !entries.some(isWikiPath)) return null;
  const wiki = await probeWikiSource(repoRoot);
  return wiki.ok ? wiki.data.shape : null;
}

async function entryExists(
  entry: string,
  baseRef: string | null,
  repoRootResolved: string,
  wikiShape: WikiShape | null,
): Promise<boolean> {
  if (resolvesAgainstBaseRef(baseRef, entry, wikiShape)) {
    if (baseRef === null || !baseRef.startsWith('dispatch/')) return true;
    try {
      await execFile('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { cwd: repoRootResolved });
    } catch {
      return true; // Left to checkBaseRef, which names the bad ref precisely.
    }
    const treePath = entry.replace(/\/+$/, '');
    try {
      await execFile('git', ['cat-file', '-e', `${baseRef}:${treePath}`], { cwd: repoRootResolved });
      return true;
    } catch {
      return false;
    }
  }
  return pathExists(resolve(repoRootResolved, entry));
}

/**
 * Shared read_first existence predicate: a chained
 * HO's entry resolves against `baseRef`'s tree (`git cat-file -e`) —
 * every non-wiki entry, and a wiki entry too in the tracked wiki shape; every
 * other entry resolves against the working tree. An unresolvable (or
 * non-dispatch-owned) `baseRef` is accepted here and left to `checkBaseRef`'s
 * precise refusal. `checkMissingReadFirst` and `deriveReview` both call this —
 * the one copy of the existence rule.
 */
export async function readFirstEntryExists(
  entry: string,
  baseRef: string | null,
  repoRootResolved: string,
): Promise<boolean> {
  return entryExists(entry, baseRef, repoRootResolved, await probeReadFirstShape(baseRef, [entry], repoRootResolved));
}

/**
 * §7.5 `missing_read_first` — every declared read_first path must exist where
 * the worker will read it, per `entryExists`.
 */
async function checkMissingReadFirst(handoff: Handoff, repoRootResolved: string): Promise<DispatchResult<null>> {
  const shape = await probeReadFirstShape(handoff.base_ref, handoff.read_first, repoRootResolved);
  for (const entry of handoff.read_first) {
    if (await entryExists(entry, handoff.base_ref, repoRootResolved, shape)) continue;

    if (resolvesAgainstBaseRef(handoff.base_ref, entry, shape)) {
      return fail(
        'MISSING_READ_FIRST',
        `Handoff ${handoff.id} read_first entry "${entry}" does not exist in the base_ref tree (${handoff.base_ref}), ` +
          `which is where the worker's clone is cut from. A file that exists only on main is not visible there: ` +
          `dispatch artifacts (the implement response, validation evidence) reach the worker through the run-dir ` +
          `evidence channel, review findings a fix-up needs belong in the handoff's fixup_context field, ` +
          `and other content belongs in the HO context.`,
        { entry, base_ref: handoff.base_ref },
      );
    }
    return fail('MISSING_READ_FIRST', `Handoff ${handoff.id} read_first entry "${entry}" does not exist.`, { entry });
  }
  return ok(null);
}

/** Most dirty paths the DIRTY_REPO message lists; `dirtyPaths` in the detail carries all of them. */
const MAX_DIRTY_PATHS_IN_MESSAGE = 10;

/**
 * `dirty_repo`, scoped to `write_scope` (WK-0272, DEC-0047 A1 ruling on F8):
 * the delivery must not mix with uncommitted edits to the files the worker
 * writes. An empty write_scope (every advisory mode — implement is already
 * refused `MISSING_WRITE_SCOPE`) skips the scan: a bare `git status --`
 * scans the whole repo, so kb's own uncommitted outputs (a fresh HO,
 * `wiki/.id-state.json`, another session's dispatch stamp) would refuse it.
 * What an advisory worker reads is guarded by `checkUncommittedReadFirst`.
 */
async function checkDirtyWriteScope(handoff: Handoff, repoRoot: string): Promise<DispatchResult<null>> {
  if (handoff.write_scope.length === 0) return ok(null);

  let statusStdout: string;
  try {
    const { stdout } = await execFile('git', ['status', '--porcelain', '--', ...handoff.write_scope], { cwd: repoRoot });
    statusStdout = stdout;
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to run "git status --porcelain" in ${repoRoot}.`, err);
  }

  const dirtyPaths = statusStdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (dirtyPaths.length > 0) {
    const shown = dirtyPaths.slice(0, MAX_DIRTY_PATHS_IN_MESSAGE).join(', ');
    const more = dirtyPaths.length > MAX_DIRTY_PATHS_IN_MESSAGE ? `, +${dirtyPaths.length - MAX_DIRTY_PATHS_IN_MESSAGE} more` : '';
    return fail(
      'DIRTY_REPO',
      `Handoff ${handoff.id} has uncommitted changes in its write_scope: ${shown}${more}. ` +
        'Uncommitted files outside write_scope do not block a dispatch. ' +
        'Commit or revert those paths, then dispatch again.',
      { dirtyPaths },
    );
  }
  return ok(null);
}

/**
 * Paths `git status --porcelain -z` reports under `paths` (untracked files
 * listed individually); an empty `paths` is unrestricted (whole repo).
 * Exported for merge-delivery.ts's scoped dirty-repo check — second
 * consumer, no parallel porcelain parser.
 */
export async function porcelainPaths(cwd: string, paths: string[]): Promise<string[]> {
  const { stdout } = await execFile('git', ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...paths], {
    cwd,
  });
  const entries = stdout.split('\0');
  const reported: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? '';
    if (entry.length < 4) continue;
    reported.push(entry.slice(3));
    // -z prints a rename/copy as `XY <new>\0<old>`; skip the old path.
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return reported;
}

/**
 * `uncommitted_read_first` (WK-0272, DEC-0047 A2 R9): every declared
 * read_first input the worker reads from a working tree must be committed
 * (a chained HO's non-wiki entries resolve against base_ref instead, WK-0258).
 * The clone is cut from a commit, so uncommitted code-repo bytes never reach
 * the worker; the nested-private wiki is bound live (DEC-0039), so its
 * uncommitted bytes reach the worker but no commit records them (the
 * response's `wiki_commit` would lie). Runs before `checkBaseDrift`: in the
 * nested-private shape an uncommitted wiki edit would otherwise refuse as
 * BASE_DRIFT with a remedy that cannot clear it. The remedy is the same in
 * every chain position: commit, then call `dispatch` again — it always
 * writes a brand-new handoff, freshly stamped at the new HEAD, in place of
 * editing the old one.
 */
async function checkUncommittedReadFirst(handoff: Handoff, repoRoot: string): Promise<DispatchResult<null>> {
  // A base_ref-tree entry is committed by construction; the working tree is not what the worker reads.
  const shape = await probeReadFirstShape(handoff.base_ref, handoff.read_first, repoRoot);
  const entries = handoff.read_first.filter((entry) => !resolvesAgainstBaseRef(handoff.base_ref, entry, shape));
  if (entries.length === 0) return ok(null);

  const wikiEntries = entries.filter(isWikiPath);
  let nested = false;
  if (wikiEntries.length > 0) {
    const wiki = await probeWikiSource(repoRoot);
    if (!wiki.ok) return fail('ADMISSION_FAILED', wiki.message, wiki.detail);
    nested = wiki.data.shape === 'nested-private';
  }

  const scans = nested
    ? [
        { cwd: repoRoot, prefix: '', paths: entries.filter((p) => !isWikiPath(p)) },
        { cwd: join(repoRoot, 'wiki'), prefix: 'wiki/', paths: wikiEntries.map(toWikiRepoPath) },
      ]
    : [{ cwd: repoRoot, prefix: '', paths: [...entries] }];

  const uncommitted: string[] = [];
  for (const scan of scans) {
    // An empty pathspec would scan the whole repo.
    if (scan.paths.length === 0) continue;
    try {
      for (const path of await porcelainPaths(scan.cwd, scan.paths)) uncommitted.push(`${scan.prefix}${path}`);
    } catch (err) {
      return fail('ADMISSION_FAILED', `Failed to run "git status --porcelain" in ${scan.cwd}.`, err);
    }
  }
  if (uncommitted.length === 0) return ok(null);

  const where = nested ? ' (wiki/ paths in the wiki repo: `git -C wiki commit`)' : '';
  const remedy = `Commit them${where}, then call \`dispatch\` again; it writes a new handoff stamped at the new HEAD.`;
  return fail(
    'UNCOMMITTED_READ_FIRST',
    `Handoff ${handoff.id}: ${uncommitted.length} read_first input(s) are uncommitted: ${uncommitted.join(', ')}. ${remedy}`,
    { uncommitted, remedy: 'commit' },
  );
}

/** §7.12 `bad_base_ref` — a declared base_ref must exist and be dispatch-owned. */
async function checkBaseRef(handoff: Handoff, repoRoot: string): Promise<DispatchResult<null>> {
  const baseRef = handoff.base_ref;
  if (baseRef === null) return ok(null);

  if (!baseRef.startsWith('dispatch/')) {
    return fail(
      'BAD_BASE_REF',
      `Handoff ${handoff.id} declares base_ref "${baseRef}", which is not dispatch-owned (must start with "dispatch/").`,
      { base_ref: baseRef },
    );
  }

  try {
    await execFile('git', ['rev-parse', '--verify', baseRef], { cwd: repoRoot });
  } catch (err) {
    return fail(
      'BAD_BASE_REF',
      `Handoff ${handoff.id} declares base_ref "${baseRef}", which does not exist in ${repoRoot}.`,
      err,
    );
  }

  return ok(null);
}

/**
 * §7.14 `bad_data_mount` + the second mount entry form: resolve every declared
 * mount
 * entry to an absolute path on THIS host. An absolute entry keeps today's rule
 * verbatim (`checkDataMountEntry`: absolute, exists, outside the repo root)
 * and passes through unchanged. A `host:<name>[/<sub path>]` entry names a
 * root declared in the git-ignored host-local `host.json` (`mounts` table):
 * admission resolves the name to its absolute path here, everything
 * downstream uses the resolved path, and the committed handoff keeps the
 * literal `host:` text. Resolution order per host entry: shape of the
 * reference -> own-key lookup in the mounts table -> access (`export_mounts`
 * may not name an `ro` mount) -> candidate path -> containment of the sub
 * path inside the mount root (realpath both, `isWithinRoot`) -> the shared
 * `checkDataMountEntry` rule -> output path.
 *
 * The host config loads ONCE, only when some entry starts with `host:`; a
 * failure of `getHostConfigPath` or `loadHostConfig` keeps that call's error
 * code with a prefixed message naming the handoff and the first `host:`
 * entry. Deliberately NOT named `resolveDataMounts`: host-validation.ts has a
 * private function of that name.
 */
const HOST_MOUNT_PREFIX = 'host:';

/** Parse the part after `host:` into { name, sub }; null when the shape is invalid. */
function parseHostMountRef(ref: string): { name: string; sub: string | null } | null {
  const slash = ref.indexOf('/');
  const name = slash === -1 ? ref : ref.slice(0, slash);
  const sub = slash === -1 ? null : ref.slice(slash + 1);
  if (!MOUNT_NAME.test(name)) return null;
  if (sub !== null) {
    // Backslashes and control characters are not path characters here.
    if (sub.includes('\\') || /[\u0000-\u001F\u007F]/.test(sub)) return null;
    for (const component of sub.split('/')) {
      if (component === '' || component === '.' || component === '..') return null;
    }
  }
  return { name, sub };
}

async function resolveHandoffMounts(
  handoff: Handoff,
  repoRootResolved: string,
): Promise<DispatchResult<{ dataMountPaths: string[]; exportMountPaths: string[] }>> {
  const labeled: Array<[string, string]> = [
    ...handoff.data_mounts.map((e): [string, string] => [e, 'data_mounts']),
    ...handoff.export_mounts.map((e): [string, string] => [e, 'export_mounts']),
  ];

  // Loaded once, lazily, only when some entry needs it.
  let hostContext: { config: HostConfig; path: string } | null = null;
  const ensureHostConfig = async (
    field: string,
    entry: string,
  ): Promise<DispatchResult<{ config: HostConfig; path: string }>> => {
    if (hostContext !== null) return ok(hostContext);
    const pathResult = getHostConfigPath();
    if (!pathResult.ok) {
      return fail(
        pathResult.error,
        `Handoff ${handoff.id} ${field} entry "${entry}" needs the host config: ${pathResult.message}`,
        pathResult.detail,
      );
    }
    const loadResult = await loadHostConfig();
    if (!loadResult.ok) {
      return fail(
        loadResult.error,
        `Handoff ${handoff.id} ${field} entry "${entry}" needs the host config: ${loadResult.message}`,
        loadResult.detail,
      );
    }
    hostContext = { config: loadResult.data, path: pathResult.data };
    return ok(hostContext);
  };

  const dataMountPaths: string[] = [];
  const exportMountPaths: string[] = [];

  for (const [entry, field] of labeled) {
    if (!entry.startsWith(HOST_MOUNT_PREFIX)) {
      const check = await checkDataMountEntry(entry, repoRootResolved);
      if (!check.ok) {
        const message =
          check.violation === 'not_absolute'
            ? `Handoff ${handoff.id} ${field} entry "${entry}" is not an absolute path.`
            : check.violation === 'not_found'
              ? `Handoff ${handoff.id} ${field} entry "${entry}" does not exist on disk.`
              : `Handoff ${handoff.id} ${field} entry "${entry}" resolves inside the repo root; data mounts must be outside the repo.`;
        return fail('BAD_DATA_MOUNT', message, { entry });
      }
      if (field === 'data_mounts') dataMountPaths.push(entry);
      else exportMountPaths.push(entry);
      continue;
    }

    const parsed = parseHostMountRef(entry.slice(HOST_MOUNT_PREFIX.length));
    if (parsed === null) {
      return fail(
        'BAD_DATA_MOUNT',
        `Handoff ${handoff.id} ${field} entry "${entry}" is not a valid host mount reference; use host:<name> or host:<name>/<sub path>.`,
        { entry },
      );
    }

    const hostReady = await ensureHostConfig(field, entry);
    if (!hostReady.ok) return fail(hostReady.error, hostReady.message, hostReady.detail);
    const { config: hostConfig, path: hostConfigPath } = hostReady.data;

    // Own-key lookup: prototype-aliasing names (`toString`, ...) and absent
    // mounts are MOUNT_NOT_CONFIGURED, never an inherited value.
    const mounts = hostConfig.mounts ?? {};
    if (!Object.hasOwn(mounts, parsed.name)) {
      return fail(
        'MOUNT_NOT_CONFIGURED',
        `Handoff ${handoff.id} ${field} entry "${entry}" names host mount "${parsed.name}", which is not configured in the host config at ${hostConfigPath}.`,
        { entry, name: parsed.name, hostConfigPath },
      );
    }
    const mount = mounts[parsed.name];
    if (field === 'export_mounts' && mount.access === 'ro') {
      return fail(
        'BAD_DATA_MOUNT',
        `Handoff ${handoff.id} export_mounts entry "${entry}" names host mount "${parsed.name}", which the host config at ${hostConfigPath} grants read-only.`,
        { entry, name: parsed.name },
      );
    }

    const candidate = parsed.sub === null ? mount.path : join(mount.path, parsed.sub);
    if (parsed.sub !== null) {
      let realRoot: string;
      let realCandidate: string;
      try {
        realRoot = await realpath(mount.path);
        realCandidate = await realpath(candidate);
      } catch {
        return fail(
          'BAD_DATA_MOUNT',
          `Handoff ${handoff.id} ${field} entry "${entry}" (${candidate}) does not exist on disk.`,
          { entry, candidate },
        );
      }
      if (!isWithinRoot(realRoot, realCandidate)) {
        return fail(
          'BAD_DATA_MOUNT',
          `Handoff ${handoff.id} ${field} entry "${entry}" (${candidate}) resolves outside host mount "${parsed.name}".`,
          { entry, candidate, name: parsed.name },
        );
      }
    }

    // The absolute-entry rule applies to the RESOLVED path too: absolute,
    // existing, outside the repo root — same messages, with the candidate
    // appended so the operator sees what the name expanded to.
    const today = await checkDataMountEntry(candidate, repoRootResolved);
    if (!today.ok) {
      const message =
        today.violation === 'not_absolute'
          ? `Handoff ${handoff.id} ${field} entry "${entry}" (${candidate}) is not an absolute path.`
          : today.violation === 'not_found'
            ? `Handoff ${handoff.id} ${field} entry "${entry}" (${candidate}) does not exist on disk.`
            : `Handoff ${handoff.id} ${field} entry "${entry}" (${candidate}) resolves inside the repo root; data mounts must be outside the repo.`;
      return fail('BAD_DATA_MOUNT', message, { entry, candidate });
    }

    if (field === 'data_mounts') dataMountPaths.push(candidate);
    else exportMountPaths.push(candidate);
  }
  return ok({ dataMountPaths, exportMountPaths });
}

/**
 * `runtime_envs` admission gate (WK-0201, SRC-0017 design-mirror): implement-
 * mode-only operator-declared environment roots, ro-bound into the jail and
 * PATH-injected (pipeline.ts's `buildJailPathExport`). Mirrors WK-0174's
 * resolve-first pattern: canonicalize with `realpath` BEFORE any mountability
 * check, so a symlink farm still resolves to its real target rather than
 * being judged on its lexical (pre-symlink) path. Checked in order per the WK
 * spec: mode ceiling first (an advisory-mode HO declaring `runtime_envs` is
 * refused regardless of path validity), then per-entry absolute/exists/$HOME/
 * mountable/bin-dir checks, then the export_mounts overlap check (needs the
 * canonical path, so it runs last per entry). Returns the canonicalized paths
 * on success — pipeline.ts threads these into `buildBwrapPlan`'s
 * `runtimeEnvPaths` rather than re-resolving the raw HO strings.
 */
async function checkRuntimeEnvs(
  handoff: Handoff,
  exportMountPaths: readonly string[],
): Promise<DispatchResult<readonly string[]>> {
  if (handoff.runtime_envs.length === 0) return ok([]);

  if (handoff.mode !== 'implement') {
    return fail(
      'ENVELOPE_EXCEEDS_MODE',
      `Handoff ${handoff.id} (mode=${handoff.mode}) declares runtime_envs, exceeding the mode ceiling (runtime_envs is implement-mode only).`,
      { mode: handoff.mode, runtime_envs: handoff.runtime_envs },
    );
  }

  const home = process.env.HOME ?? '';
  const canonicalPaths: string[] = [];

  for (const entry of handoff.runtime_envs) {
    if (!isAbsolute(entry)) {
      return fail(
        'BAD_RUNTIME_ENV',
        `Handoff ${handoff.id} runtime_envs entry "${entry}" is not an absolute path.`,
        { entry },
      );
    }

    let canonical: string;
    try {
      canonical = await realpath(entry);
    } catch (err) {
      return fail(
        'BAD_RUNTIME_ENV',
        `Handoff ${handoff.id} runtime_envs entry "${entry}" does not exist on disk.`,
        { entry, err },
      );
    }

    if (home.length > 0 && canonical === home) {
      return fail(
        'BAD_RUNTIME_ENV',
        `Handoff ${handoff.id} runtime_envs entry "${entry}" resolves to $HOME itself, which is denied wholesale.`,
        { entry, canonical },
      );
    }

    if (!isMountableRoot(canonical, home)) {
      return fail(
        'BAD_RUNTIME_ENV',
        `Handoff ${handoff.id} runtime_envs entry "${entry}" (canonical "${canonical}") is outside $HOME and every curated system root.`,
        { entry, canonical },
      );
    }

    const binPath = join(canonical, 'bin');
    let binIsDir: boolean;
    try {
      binIsDir = (await stat(binPath)).isDirectory();
    } catch {
      binIsDir = false;
    }
    if (!binIsDir) {
      return fail(
        'BAD_RUNTIME_ENV',
        `Handoff ${handoff.id} runtime_envs entry "${entry}" (canonical "${canonical}") has no "bin/" directory.`,
        { entry, canonical },
      );
    }

    for (const exportPath of exportMountPaths) {
      let exportResolved: string;
      try {
        exportResolved = await realpath(exportPath);
      } catch {
        // Doesn't exist on disk — mount resolution already caught this,
        // or the bind will fail later; either way there's nothing to overlap.
        continue;
      }
      if (isWithinRoot(canonical, exportResolved) || isWithinRoot(exportResolved, canonical)) {
        return fail(
          'RUNTIME_EXPORT_OVERLAP',
          `Handoff ${handoff.id} runtime_envs entry "${entry}" (canonical "${canonical}") overlaps with export_mounts entry "${exportPath}".`,
          { entry, canonical, exportPath },
        );
      }
    }

    canonicalPaths.push(canonical);
  }

  return ok(canonicalPaths);
}

/**
 * `worker_timeout_exceeds_cap` (WK-0244, Resolutions rows 2-3): a declared
 * `worker_timeout_seconds` above the operator cap in `wiki/.dispatch/limits.json`
 * (`max_worker_timeout_seconds`) is refused, never clamped. Absent file means a
 * cap of `DEFAULT_MAX_WORKER_TIMEOUT_SECONDS` (3600s, repo-config.ts) — a
 * handoff with no `worker_timeout_seconds` skips this check entirely (nothing to cap).
 */
async function checkWorkerTimeoutCap(handoff: Handoff, repoRoot: string): Promise<DispatchResult<null>> {
  if (handoff.worker_timeout_seconds === undefined) return ok(null);

  const limits = await loadLimitsConfig(repoRoot);
  if (!limits.ok) return limits;

  if (handoff.worker_timeout_seconds > limits.data.maxWorkerTimeoutSeconds) {
    return fail(
      'WORKER_TIMEOUT_EXCEEDS_CAP',
      `Handoff ${handoff.id} declares worker_timeout_seconds ${handoff.worker_timeout_seconds}, exceeding the operator cap of ${limits.data.maxWorkerTimeoutSeconds}s. ` +
        `Raise "max_worker_timeout_seconds" in wiki/.dispatch/limits.json to allow it; it is never clamped.`,
      { worker_timeout_seconds: handoff.worker_timeout_seconds, max_worker_timeout_seconds: limits.data.maxWorkerTimeoutSeconds },
    );
  }

  return ok(null);
}

/**
 * v2 slice gate, extending the work-item-existence gate: an `implement`-mode HO
 * is generated from a slice of its work item, so it must declare a `work_item`
 * (WK-####) whose `wiki/issues/<work_item>.md` file is readable and a `slice`
 * that is a row of that file's `## Slices` table.
 * The file is read from the working tree in both wiki shapes: the nested-private
 * wiki is a git repo at `<repo>/wiki`, so the path is the same. Non-implement
 * modes may omit the work item and skip this check entirely. Whether a work item
 * connects to an initiative is enforced by lint's status-scoped `ORPHAN_WK`
 * check, not here.
 */
export async function checkWorkItemExists(
  handoff: Handoff,
  repoRoot: string,
): Promise<DispatchResult<null>> {
  if (handoff.mode !== 'implement') return ok(null);

  const fix = 'Generate the handoff with dispatch (work_item and slice); the work item needs a "## Slices" table, and one row is enough.';
  const workItem = handoff.work_item;
  if (workItem === undefined || workItem.trim() === '') {
    return fail(
      'WORK_ITEM_NOT_FOUND',
      `Handoff ${handoff.id} (mode=implement) does not declare a work_item; an implement handoff is generated from a slice of an existing work item. ${fix}`,
    );
  }
  // A conflict-resolution handoff is keyed on merge_head, not a slice row: it
  // declares no slice, and there is no row for it to match.
  const isResolution = handoff.merge_head !== undefined;
  if (handoff.slice === undefined && !isResolution) {
    return fail(
      'BAD_RECORD',
      `Handoff ${handoff.id} (mode=implement) declares work_item "${workItem}" but no slice; an implement handoff is generated from a slice of its work item. ${fix}`,
      { work_item: workItem },
    );
  }

  const workItemRelativePath = `wiki/issues/${workItem}.md`;
  let workItemText: string;
  try {
    workItemText = await readFile(join(resolve(repoRoot), workItemRelativePath), 'utf-8');
  } catch (err) {
    return fail(
      'WORK_ITEM_NOT_FOUND',
      `Handoff ${handoff.id} declares work_item "${workItem}", but ${workItemRelativePath} cannot be read. ${fix}`,
      err,
    );
  }

  if (isResolution) return ok(null);

  const slices = readSlices(workItemText);
  if (!slices.ok) {
    return fail('BAD_RECORD', `Handoff ${handoff.id}: ${workItemRelativePath} ${slices.message}`, slices);
  }
  if (!slices.data.some((row) => row.id === handoff.slice)) {
    const rows = slices.data.length === 0 ? 'it has no "## Slices" table' : `its rows are: ${slices.data.map((row) => row.id).join(', ')}`;
    return fail(
      'BAD_RECORD',
      `Handoff ${handoff.id} declares slice "${handoff.slice}" of ${workItem}, but ${workItemRelativePath} has no such row in its "## Slices" table (${rows}). ` +
        'Add the row to the work item, or generate the handoff with dispatch (work_item and slice) from a row that exists.',
      { work_item: workItem, slice: handoff.slice },
    );
  }

  return ok(null);
}

/**
 * v2 one-chain-per-work-item gate, extending the work-item-existence gate:
 * an `implement`-mode HO must be built on its work item's current chain end —
 * `dispatch/<work item>` when that branch is unmerged, else `HEAD` (no `base_ref`) —
 * and no other implement run of the same work item may be actively running. Non-implement
 * modes skip this entirely (`ok(null)`). `excludeRunId`, when given, is this handoff's OWN
 * run id — passed by the controller's own re-run of admission (`pipeline.ts`'s
 * `checkAdmission` call, threading `opts.runId`) so a run never refuses itself once it has
 * written its own `running` state.json; `launchDispatchBackground`'s pre-spawn call passes
 * none, since no run of this handoff exists yet at that point.
 */
export async function checkWorkItemChain(handoff: Handoff, repoRoot: string, excludeRunId?: string): Promise<DispatchResult<null>> {
  if (handoff.mode !== 'implement') return ok(null);

  const head = await findWorkItemChainHead(repoRoot, handoff.work_item!);
  if (!head.ok) return head;

  const chainEnd = head.data ? head.data.branch : null;
  const declaredBaseRef = handoff.base_ref === null || handoff.base_ref === '' ? null : handoff.base_ref;

  if (declaredBaseRef !== chainEnd) {
    return fail(
      'SLICE_NOT_READY',
      `Handoff ${handoff.id} is built on ${declaredBaseRef ?? 'HEAD (no base_ref)'}, but ${handoff.work_item}'s chain now ends at ` +
        `${chainEnd ?? 'no unmerged delivery — this handoff must be built from HEAD'}. Delivering ${handoff.id} as it stands would ` +
        `give ${handoff.work_item} a second chain end. Next step: call dispatch again ` +
        `(a slice: work_item and slice; a fix-up: work_item, slice and fixup_context).`,
      { reason: 'not_on_chain_end', base_ref: declaredBaseRef, chain_end: chainEnd },
    );
  }

  const activeRun = await findActiveWorkItemRun(repoRoot, handoff.work_item!, excludeRunId);
  if (!activeRun.ok) return activeRun;
  if (activeRun.data !== null) {
    return fail(
      'ACTIVE_RUN_EXISTS',
      `${activeRun.data.hoId} (run ${activeRun.data.runId}) is another implement handoff of ${handoff.work_item} that is still running; ` +
        `a work item builds one handoff at a time on one chain. Next step: wait for that run (its watch command, or status) or stop it ` +
        `with stop-run, then dispatch again.`,
      { handoffId: activeRun.data.hoId, runId: activeRun.data.runId },
    );
  }

  // The unfinished-work gate, applied again: a run of the work item that was still active when
  // this handoff was written can end and land its own kept work before this admission runs. A
  // lightweight peek at the tail alone, never the whole chain.
  if (chainEnd !== null) {
    const tailPeek = await peekUnfinishedTail(repoRoot, chainEnd);
    if (!tailPeek.ok) return tailPeek;
    const { tail: unfinishedTail, keptWorkBaseSha } = tailPeek.data;
    const kind: ChainCommitKind = (handoff.fixup_context ?? '').trim() !== '' ? 'fixup' : 'slice';

    const tailCheck = checkUnfinishedTailBlocks(unfinishedTail, { slice: handoff.slice ?? '', kind }, `Handoff ${handoff.id}`);
    if (!tailCheck.ok) return tailCheck;

    if (unfinishedTail.length > 0) {
      const workItemRelativePath = `wiki/issues/${handoff.work_item}.md`;
      let workItemText: string;
      try {
        workItemText = await readFile(join(resolve(repoRoot), workItemRelativePath), 'utf-8');
      } catch (err) {
        return fail(
          'BAD_RECORD',
          `Handoff ${handoff.id} declares work_item "${handoff.work_item}", but ${workItemRelativePath} cannot be read.`,
          err,
        );
      }
      const slices = readSlices(workItemText);
      if (!slices.ok) return fail('BAD_RECORD', `Handoff ${handoff.id}: ${workItemRelativePath} ${slices.message}`, slices);
      const row = slices.data.find((candidate) => candidate.id === handoff.slice);
      if (row === undefined) {
        return fail(
          'BAD_RECORD',
          `Handoff ${handoff.id} declares slice "${handoff.slice}" of ${handoff.work_item}, but ${workItemRelativePath} has no such row in its "## Slices" table.`,
        );
      }

      const scopeCheck = await checkUnfinishedTailScope(
        repoRoot,
        unfinishedTail,
        keptWorkBaseSha!,
        head.data!.sha,
        row.write_scope,
        `Handoff ${handoff.id}`,
      );
      if (!scopeCheck.ok) return scopeCheck;
    }
  }

  return ok(null);
}

const MAX_LISTED_COMMITS = 20;

function isWikiPath(entry: string): boolean {
  return entry === 'wiki' || entry.startsWith('wiki/');
}

/** A `wiki/…` entry as a path inside the nested-private wiki repo. */
function toWikiRepoPath(entry: string): string {
  return entry === 'wiki' || entry === 'wiki/' ? '.' : entry.slice('wiki/'.length);
}

/** Paths whose drift makes an HO stale: what it edits, what it reads, and its ticket. */
function declaredPaths(handoff: Handoff): string[] {
  const paths = [...handoff.write_scope, ...handoff.read_first];
  if (handoff.work_item) paths.push(`wiki/issues/${handoff.work_item}.md`);
  return [...new Set(paths)];
}

interface StampCheck {
  field: 'base_sha' | 'base_wiki_sha';
  stamp: string | undefined;
  cwd: string;
  /** Revision the worker will see; undefined = the working tree (the nested wiki is bound live, DEC-0039). */
  target: string | undefined;
  currentHead: string;
  headCommand: string;
  paths: string[];
}

async function checkStamp(handoff: Handoff, check: StampCheck): Promise<DispatchResult<null>> {
  const fix = `call \`dispatch\` again; it writes a new handoff stamped at the current HEAD (${check.headCommand}; currently ${check.currentHead}).`;
  const stamp = check.stamp;

  let valid = stamp !== undefined && FULL_SHA.test(stamp);
  if (valid) {
    try {
      await execFile('git', ['cat-file', '-e', `${stamp}^{commit}`], { cwd: check.cwd });
    } catch {
      valid = false;
    }
  }
  if (!valid || stamp === undefined) {
    return fail(
      'BASE_DRIFT',
      `Handoff ${handoff.id} has no valid ${check.field}. Re-read the task against today's code, then ${fix}`,
      { field: check.field, stamp: stamp ?? null, current: check.currentHead },
    );
  }

  // An empty pathspec would diff the whole repo — nothing declared here, nothing to drift.
  if (check.paths.length === 0) return ok(null);

  const range = check.target === undefined ? [stamp] : [stamp, check.target];
  let changed: string[];
  let commits: string[];
  try {
    const diff = await execFile('git', ['diff', '--name-only', ...range, '--', ...check.paths], { cwd: check.cwd });
    changed = diff.stdout.split('\n').filter((line) => line.length > 0);
    if (check.target === undefined) {
      // Working-tree comparison (the live-bound nested wiki, DEC-0039): `git diff`
      // cannot report a file git has never tracked, but the worker sees it (decision 9).
      // Fold in ONLY untracked (`??`) entries: tracked changes are already covered by
      // the stamp diff above, and `git status` compares to HEAD, not the stamp —
      // folding tracked lines would refuse a working tree that matches the stamp.
      const status = await execFile('git', ['status', '--porcelain', '--', ...check.paths], { cwd: check.cwd });
      for (const line of status.stdout.split('\n')) {
        if (!line.startsWith('?? ')) continue;
        const path = line.slice(3).trim();
        if (path.length > 0 && !changed.includes(path)) changed.push(path);
      }
    }
    if (changed.length === 0) return ok(null);
    const log = await execFile(
      'git',
      ['log', '--oneline', `-n${MAX_LISTED_COMMITS}`, `${stamp}..${check.target ?? 'HEAD'}`, '--', ...check.paths],
      { cwd: check.cwd },
    );
    commits = log.stdout.split('\n').filter((line) => line.length > 0);
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to compute drift since ${check.field} ${stamp} in ${check.cwd}.`, err);
  }

  const workItem = handoff.work_item ? ` and ${handoff.work_item}` : '';
  return fail(
    'BASE_DRIFT',
    [
      `Handoff ${handoff.id}: ${changed.length} declared file(s) changed since ${check.field} ${stamp}.`,
      `Changed: ${changed.join(', ')}`,
      commits.length > 0 ? `Commits:\n${commits.map((c) => `  ${c}`).join('\n')}` : 'Commits: none listed (uncommitted changes or rewritten history)',
      `Re-read these changes against ${handoff.id}${workItem}, then ${fix}`,
    ].join('\n'),
    { field: check.field, stamp, current: check.currentHead, changed, commits },
  );
}

/**
 * WK-0152 `base_drift`: a fresh-HEAD HO (base_ref null — spec §8's "never a
 * stale base" path) must carry the commit it was checked against, and is
 * refused if any declared path changed since. Chained HOs (base_ref set) are
 * exempt: they run on an immutable dispatch/ branch (delivery.ts's CAS push
 * never moves an existing branch), and the orchestrator updates their WK
 * mid-chain by design.
 */
async function checkBaseDrift(handoff: Handoff, repoRoot: string, baseSha: string): Promise<DispatchResult<null>> {
  if (handoff.base_ref !== null) return ok(null);

  const wiki = await probeWikiSource(repoRoot);
  if (!wiki.ok) return fail('ADMISSION_FAILED', wiki.message, wiki.detail);

  const paths = declaredPaths(handoff);
  const nested = wiki.data.shape === 'nested-private';

  const codeCheck = await checkStamp(handoff, {
    field: 'base_sha',
    stamp: handoff.base_sha,
    cwd: repoRoot,
    target: baseSha,
    currentHead: baseSha,
    headCommand: 'git rev-parse HEAD',
    paths: nested ? paths.filter((p) => !isWikiPath(p)) : paths,
  });
  if (!codeCheck.ok || !nested) return codeCheck;

  return checkStamp(handoff, {
    field: 'base_wiki_sha',
    stamp: handoff.base_wiki_sha,
    cwd: join(repoRoot, 'wiki'),
    target: undefined,
    currentHead: wiki.data.head ?? '',
    headCommand: 'git -C wiki rev-parse HEAD',
    paths: paths.filter(isWikiPath).map(toWikiRepoPath),
  });
}

/**
 * Run the full §7 admission gate against an already-parsed handoff, in spec
 * order, failing on the first violation. See the module doc above for the
 * check-to-code map, including what's deliberately handled elsewhere.
 *
 * On success, resolves `baseSha` (the `base_ref` commit when declared, else
 * current HEAD — spec §8 step 1: a first implement HO of a chain uses fresh
 * HEAD, never a stale base) and `attrSha` (always current HEAD, the attribute
 * source delivery pins), then refuses `BASE_DRIFT` if a fresh-HEAD HO's
 * declared paths changed since its `base_sha` / `base_wiki_sha`.
 */
export async function checkAdmission(handoff: Handoff, repoRoot: string, excludeRunId?: string): Promise<DispatchResult<AdmissionResult>> {
  // §7.1 bad_record — defensive re-check; ho.ts already validated this on parse,
  // but admission never trusts a caller-constructed Handoff object it did not
  // parse itself.
  if (!VALID_MODES.includes(handoff.mode)) {
    return fail('BAD_RECORD', `Handoff ${handoff.id} has an invalid mode: ${handoff.mode}.`);
  }

  const envelopeCheck = checkEnvelope(handoff);
  if (!envelopeCheck.ok) return envelopeCheck;

  if (handoff.mode === 'implement' && handoff.write_scope.length === 0) {
    return fail('MISSING_WRITE_SCOPE', `Handoff ${handoff.id} (mode=implement) requires a non-empty write_scope.`);
  }

  const repoRootResolved = resolve(repoRoot);

  const staleScopeCheck = await checkStaleWriteScope(handoff, repoRootResolved);
  if (!staleScopeCheck.ok) return staleScopeCheck;

  const uncapturableScopeCheck = await checkUncapturableWriteScope(handoff, repoRoot);
  if (!uncapturableScopeCheck.ok) return uncapturableScopeCheck;

  const readFirstCheck = await checkMissingReadFirst(handoff, repoRootResolved);
  if (!readFirstCheck.ok) return readFirstCheck;

  const dirtyCheck = await checkDirtyWriteScope(handoff, repoRoot);
  if (!dirtyCheck.ok) return dirtyCheck;

  const uncommittedCheck = await checkUncommittedReadFirst(handoff, repoRoot);
  if (!uncommittedCheck.ok) return uncommittedCheck;

  const baseRefCheck = await checkBaseRef(handoff, repoRoot);
  if (!baseRefCheck.ok) return baseRefCheck;

  const mountsCheck = await resolveHandoffMounts(handoff, repoRootResolved);
  if (!mountsCheck.ok) return mountsCheck;

  const runtimeEnvsCheck = await checkRuntimeEnvs(handoff, mountsCheck.data.exportMountPaths);
  if (!runtimeEnvsCheck.ok) return runtimeEnvsCheck;

  const workerTimeoutCapCheck = await checkWorkerTimeoutCap(handoff, repoRoot);
  if (!workerTimeoutCapCheck.ok) return workerTimeoutCapCheck;

  const workItemExistsCheck = await checkWorkItemExists(handoff, repoRoot);
  if (!workItemExistsCheck.ok) return workItemExistsCheck;

  const workItemChainCheck = await checkWorkItemChain(handoff, repoRoot, excludeRunId);
  if (!workItemChainCheck.ok) return workItemChainCheck;

  // A handoff built on a chain end (a non-empty base_ref naming a work_item — a chained implement
  // handoff, a fix-up, or a code_review handoff deriveReview writes) must still merge with HEAD: main
  // can move between createHandoff and dispatch. A handoff with no base_ref, or no work_item, is not
  // a step of any chain and is not checked.
  // A resolution handoff (merge_head set) exists to clear exactly this conflict, so it is never
  // refused for carrying one.
  if (
    handoff.base_ref !== null && handoff.base_ref !== '' &&
    handoff.work_item !== undefined && handoff.work_item.trim() !== '' &&
    handoff.merge_head === undefined
  ) {
    // Resuming kept work is exempt: an implement handoff whose branch tip already carries an
    // unfinished tail is, by checkWorkItemChain's own tailCheck above, necessarily this same
    // handoff's slice and kind -- never a fresh build, so the conflict check is skipped for it.
    // A non-implement handoff (a code_review derivation) is always checked.
    let resumingKeptWork = false;
    if (handoff.mode === 'implement') {
      const tailPeek = await peekUnfinishedTail(repoRoot, handoff.base_ref);
      if (!tailPeek.ok) return tailPeek;
      resumingKeptWork = tailPeek.data.tail.length > 0;
    }
    if (!resumingKeptWork) {
      const conflictCheck = await refuseConflictsWithHead(repoRoot, handoff.base_ref, `Handoff ${handoff.id}`);
      if (!conflictCheck.ok) return conflictCheck;
    }
  }

  // attrSha is always the mother repo's current HEAD. For an unchained
  // handoff baseSha is that same commit (the line below reuses it, one git
  // call); for a chained handoff HEAD is resolved separately from base_ref so
  // the attribute source is never an unreviewed dispatch/ commit.
  let headSha: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
    headSha = stdout.trim();
  } catch (err) {
    return fail('ADMISSION_FAILED', `Failed to resolve HEAD via "git rev-parse HEAD" in ${repoRoot}.`, err);
  }

  let baseSha = headSha;
  if (handoff.base_ref !== null) {
    try {
      const { stdout } = await execFile('git', ['rev-parse', '--verify', handoff.base_ref], { cwd: repoRoot });
      baseSha = stdout.trim();
    } catch (err) {
      return fail(
        'ADMISSION_FAILED',
        `Failed to resolve base_ref "${handoff.base_ref}" via "git rev-parse --verify" in ${repoRoot}.`,
        err,
      );
    }
  }
  const attrSha = headSha;

  // WK-0294 (HO-0220 F2): a derived review runs only against the head it was derived for.
  if (handoff.reviewed_sha !== undefined && handoff.reviewed_sha !== baseSha) {
    return fail(
      'REVIEWED_SHA_MISMATCH',
      `Handoff ${handoff.id} was derived for ${handoff.reviewed_sha}, but ${handoff.base_ref ?? 'HEAD'} is at ${baseSha}. ` +
        'Run dispatch with work_item and mode: code_review again; it derives a new review and starts it.',
      { reviewed_sha: handoff.reviewed_sha, base_sha: baseSha },
    );
  }

  const baseDriftCheck = await checkBaseDrift(handoff, repoRoot, baseSha);
  if (!baseDriftCheck.ok) return baseDriftCheck;

  return ok({
    handoff,
    repoRoot,
    baseSha,
    attrSha,
    runtimeEnvPaths: runtimeEnvsCheck.data,
    dataMountPaths: mountsCheck.data.dataMountPaths,
    exportMountPaths: mountsCheck.data.exportMountPaths,
  });
}
