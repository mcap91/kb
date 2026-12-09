/**
 * Post-run artifact auto-commit (WK-0132 Slice 1, DEC-0038). Immediately
 * after the pipeline writes `HO-XXXX.response.md` and merges provenance
 * frontmatter into `HO-XXXX.md` (pipeline.ts's 20b/20c steps), those two
 * paths sit as uncommitted dirt in the mother repo and trip the blanket
 * `DIRTY_REPO` admission check on the next dispatch (`admission.ts`'s
 * `git status --porcelain` gate). `commitArtifacts` commits exactly those
 * two paths — never `add -A`, never a pathless commit — using the same
 * isolated-index git plumbing `delivery.ts`'s stage/land scripts use to
 * commit worker code: seed a throwaway index from `HEAD`, stage only the two
 * artifact paths into it, write-tree, commit-tree with the pinned
 * `kb-dispatch` identity, then advance `HEAD`. The real index and working
 * tree are never touched, so concurrent operator edits and staged content
 * are excluded regardless of their state (DEC-0038 isolation contract).
 *
 * Posture: best-effort, matching the write-back steps above it. Any failure
 * (including "not a git repo") is caught, logged via `logVerbose`, and
 * swallowed — this must never fail an otherwise successful run. Nothing to
 * commit (neither path differs from `HEAD`) is a silent no-op, not a warning.
 */
import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { CANONICAL_CLONE_ROOT, DEFAULT_CLONE_ROOT } from './clone.js';
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';

const execFile = promisify(execFileCb);

/** Mirrors pipeline.ts's local (unexported) `logVerbose` helper. */
function logVerbose(verbose: boolean | undefined, message: string): void {
  if (verbose) process.stderr.write(`[dispatch] ${message}\n`);
}

/**
 * Commit exactly `paths` to the repo that owns `cwd`, on its current branch,
 * with the pinned `kb-dispatch <dispatch@kb.local>` identity, via the
 * isolated-index plumbing described above. Fail-closed primitive (WK-0294:
 * merge-delivery's override provenance must commit or the merge refuses):
 * every git failure is returned as a `DispatchResult` failure, never thrown
 * or swallowed. `ok(null)` means nothing differed from `HEAD` — no commit.
 */
export async function commitPaths(opts: {
  /** Any directory inside the owning repo (DEC-0038 point 5). */
  cwd: string;
  /** Absolute paths to commit. */
  paths: string[];
  message: string;
}): Promise<DispatchResult<string | null>> {
  let indexTmpDir: string | undefined;
  try {
    const { stdout: topLevelOut } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd: opts.cwd });
    const repoRoot = topLevelOut.trim();

    // Cheap pre-check: if no path has changes, no-op without touching any index at all.
    const { stdout: statusOut } = await execFile('git', ['status', '--porcelain', '--', ...opts.paths], { cwd: repoRoot });
    if (statusOut.trim() === '') return ok(null);

    // Isolated-index plumbing (mirrors delivery.ts:buildStageScript): a
    // throwaway index seeded from HEAD, never the real index, so only the
    // named paths enter the commit regardless of what else is staged or
    // dirty in the working tree.
    indexTmpDir = await mkdtemp(join(tmpdir(), 'kb-dispatch-commit-'));
    const indexFile = join(indexTmpDir, 'index');
    const indexEnv = { ...process.env, GIT_INDEX_FILE: indexFile };

    await execFile('git', ['read-tree', 'HEAD'], { cwd: repoRoot, env: indexEnv });
    await execFile('git', ['add', '--', ...opts.paths], { cwd: repoRoot, env: indexEnv });
    const { stdout: treeOut } = await execFile('git', ['write-tree'], { cwd: repoRoot, env: indexEnv });
    const tree = treeOut.trim();

    const { stdout: headOut } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
    const head = headOut.trim();

    const { stdout: headTreeOut } = await execFile('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repoRoot });
    if (tree === headTreeOut.trim()) return ok(null); // no-op: staged content matches HEAD exactly

    const commitEnv = {
      ...indexEnv,
      GIT_COMMITTER_NAME: 'kb-dispatch',
      GIT_COMMITTER_EMAIL: 'dispatch@kb.local',
      GIT_AUTHOR_NAME: 'kb-dispatch',
      GIT_AUTHOR_EMAIL: 'dispatch@kb.local',
    };
    const { stdout: commitOut } = await execFile('git', ['commit-tree', tree, '-p', head, '-m', opts.message], {
      cwd: repoRoot,
      env: commitEnv,
    });
    const commit = commitOut.trim();

    // Normal advance (not a force-reset) — HEAD moves to the new commit the
    // same way an ordinary commit would.
    await execFile('git', ['update-ref', 'HEAD', commit], { cwd: repoRoot });

    // Sync the real index: the isolated-index commit advanced HEAD but left
    // the real index stale. Without this, `git status` still reports the
    // paths as dirty and the next dispatch hits DIRTY_REPO.
    await execFile('git', ['reset', 'HEAD', '--', ...opts.paths], { cwd: repoRoot });
    return ok(commit);
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to commit ${opts.paths.join(', ')}: ${err}`, err);
  } finally {
    if (indexTmpDir !== undefined) {
      await rm(indexTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Commit `wiki/handoffs/<handoffId>.response.md` and
 * `wiki/handoffs/<handoffId>.md` to the repo that owns them, on its current
 * branch, using a pinned `kb-dispatch <dispatch@kb.local>` identity and a
 * templated `chore: dispatch <handoffId> <outcome> (<model>)` message.
 *
 * Never throws: every failure path (missing git repo, nothing to stage,
 * commit-tree failure) is either silently no-op'd (nothing to commit) or
 * warned via `logVerbose` (an actual error) — this is a best-effort post-run
 * step, not a gate. `DIRTY_REPO` / `UNCOMMITTED_READ_FIRST` on the next
 * dispatch stay the fail-loud backstops for anything this can't commit.
 */
export async function commitArtifacts(opts: {
  /** Target repo dir passed to the pipeline (may not itself be the repo root). */
  dir: string;
  /** e.g. "HO-0034". */
  handoffId: string;
  /** Delivery outcome string (e.g. "delivered"). */
  outcome: string;
  /** Canonical model string. */
  model: string;
  verbose?: boolean;
}): Promise<void> {
  const { dir, handoffId, outcome, model, verbose } = opts;
  // Owning repo (DEC-0038 point 5): resolve from the artifact directory,
  // never assume `dir` is itself the repo root.
  const handoffsDir = join(dir, 'wiki', 'handoffs');
  const committed = await commitPaths({
    cwd: handoffsDir,
    paths: [join(handoffsDir, `${handoffId}.response.md`), join(handoffsDir, `${handoffId}.md`)],
    message: `chore: dispatch ${handoffId} ${outcome} (${model})`,
  });
  if (!committed.ok) {
    logVerbose(verbose, `warning: could not auto-commit dispatch artifacts for ${handoffId}: ${committed.message}`);
  }
}

/** One rewrite rule for `redactHostPaths`: literal `from` text, replaced by `to`. */
export interface HostPathRoot {
  from: string;
  to: string;
}

/** A segment character: a Unicode letter/digit, or one of `_ - + @ % ~ .`. */
function isSegmentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return /[\p{L}\p{N}_+@%~.-]/u.test(ch);
}

/** Whether `root.from` matches `text` at `pos` under the boundary rules (see `redactHostPaths`). */
function matchesAt(text: string, pos: number, from: string): boolean {
  if (!text.startsWith(from, pos)) return false;

  const before = pos === 0 ? undefined : text[pos - 1];
  if (isSegmentChar(before)) return false;

  const matchEnd = pos + from.length;
  const after = matchEnd < text.length ? text[matchEnd] : undefined;
  if (after === undefined || after === '/') return true;
  if (!isSegmentChar(after)) return true;
  if (after === '.') {
    const afterPeriod = matchEnd + 1 < text.length ? text[matchEnd + 1] : undefined;
    return afterPeriod === undefined || !isSegmentChar(afterPeriod);
  }
  return false;
}

/**
 * An ANSI CSI escape sequence's tail after `ESC [`: parameter bytes (`0`-`?`), then intermediate
 * bytes (space-`/`), then exactly one final byte (`@`-`~`). Matches both forms a committed surface
 * sees: the raw two-byte introducer `ESC [`, and the six-character JSON-escaped text `\u001b[`
 * that a raw ESC has already become once a caller runs `JSON.stringify` on it (`commitRecord` in
 * merge-delivery.ts redacts stringified JSON). A bare `ESC` not followed by `[`, and OSC sequences,
 * are left as they are (not observed on these surfaces; widen only on evidence).
 */
const ANSI_CSI_TAIL = '[0-?]*[ -/]*[@-~]';
const ANSI_CSI_RAW = new RegExp(`\x1b\\[${ANSI_CSI_TAIL}`, 'g');
const ANSI_CSI_JSON_ESCAPED = new RegExp(`\\\\u001b\\[${ANSI_CSI_TAIL}`, 'g');

/**
 * Rewrite every occurrence of a `from` root in `text` to its `to` replacement, longest `from`
 * first, bounded so a root only matches whole path segments (never a substring inside a longer
 * segment — see `isSegmentChar`/`matchesAt`). ANSI CSI escape sequences (raw and JSON-escaped) are
 * stripped first, so a color code directly before a path never defeats the segment boundary check.
 * Replacement text is never re-scanned. Never throws; text with no root match is returned with only
 * the CSI sequences removed.
 */
export function redactHostPaths(text: string, roots: ReadonlyArray<HostPathRoot>): string {
  try {
    const stripped = text.replace(ANSI_CSI_RAW, '').replace(ANSI_CSI_JSON_ESCAPED, '');

    const candidates = roots
      .map((root) => ({ from: root.from.replace(/\/+$/, ''), to: root.to }))
      .filter((root) => root.from !== '' && root.from !== '/' && isAbsolute(root.from))
      .sort((a, b) => b.from.length - a.from.length);

    let result = '';
    let i = 0;
    while (i < stripped.length) {
      const match = candidates.find((root) => matchesAt(stripped, i, root.from));
      if (match) {
        result += match.to;
        i += match.from.length;
      } else {
        result += stripped[i];
        i += 1;
      }
    }
    return result;
  } catch {
    return text;
  }
}

/**
 * The host-path roots a committed file's text is rewritten against: the target repo dir, the
 * dispatch-owned clone root, and the home folder — each paired with its `realpath` when that
 * differs, since a symlinked repo dir or clone root would otherwise leave the raw path reachable
 * through its resolved form. `redactHostPaths` itself tries the longest `from` first regardless of
 * list order; this function's own list order only decides which entry wins when two roots resolve
 * to the identical `from` string (the later one is dropped). Never throws: a `realpath` failure
 * adds nothing for that entry.
 */
export async function hostPathRoots(dir: string): Promise<HostPathRoot[]> {
  const roots: HostPathRoot[] = [];
  const seen = new Set<string>();

  const add = async (from: string, to: string): Promise<void> => {
    const trimmed = from.replace(/\/+$/, '');
    if (trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    roots.push({ from: trimmed, to });
    try {
      const real = (await realpath(trimmed)).replace(/\/+$/, '');
      if (real !== '' && real !== trimmed && !seen.has(real)) {
        seen.add(real);
        roots.push({ from: real, to });
      }
    } catch {
      // No real path to resolve (e.g. the dir does not exist) — not an error.
    }
  };

  await add(resolve(dir), '.');
  await add(CANONICAL_CLONE_ROOT, DEFAULT_CLONE_ROOT);
  await add(homedir(), '~');

  return roots;
}
