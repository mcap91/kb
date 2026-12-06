/**
 * Fingerprint the kb sources a kb-dispatch MCP server loads at start.
 *
 * A kb-dispatch server is a long-lived process: it loads its TypeScript sources once,
 * when its client session connects, and keeps them until that session restarts. After a
 * merge or an uncommitted edit changes those sources on disk, the running server holds
 * code older than the checkout. `fingerprintSources` hashes every file under the three
 * source trees so `createServer` can compare what it loaded against what is on disk now.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isWithinRoot } from '@kb/dispatch-core';

/**
 * The three source trees a kb-dispatch server loads. Resolved from this module's own
 * location, never from a tool's `dir` argument. The package `main` is `src/index.ts`; if
 * this module ever runs from `dist/`, the same URLs still name the `src` trees, which is
 * the code tsx loads.
 */
export const DEFAULT_SRC_DIRS: readonly string[] = [
  fileURLToPath(new URL('../../dispatch-mcp/src', import.meta.url)),
  fileURLToPath(new URL('../../dispatch-core/src', import.meta.url)),
  fileURLToPath(new URL('../../wiki-core/src', import.meta.url)),
];

export interface SourceFingerprint {
  /** sha256 (hex) over every hashed file's path and bytes, in path order. */
  fingerprint: string;
  /** The path each hashed file was named by, default string sorted. */
  files: string[];
}

/**
 * The directory a hashed file's path is named by: two levels above the package directory
 * that owns `srcDirs` (the repo root for the real trees). Keeping the name relative to
 * that root makes the fingerprint stable when the same tree sits at a different absolute
 * path.
 */
function sourceRoot(srcDir: string): string {
  return resolve(dirname(srcDir), '..', '..');
}

function collectFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else {
      // Every entry that is not a directory is a file to read: symlinks are not skipped
      // and every file counts, whatever its extension. A dangling symlink (or one to a
      // directory) makes the read throw, and the caller refuses rather than passing.
      out.push(full);
    }
  }
}

/**
 * Walk `srcDirs` and hash every file. Reads and hashing are synchronous. Throws when a
 * file cannot be read; the thrown error carries the failing path so the caller can name
 * it in the refusal.
 */
export function fingerprintSources(srcDirs: readonly string[] = DEFAULT_SRC_DIRS): SourceFingerprint {
  const hashed: Array<{ path: string; fullPath: string }> = [];

  for (const srcDir of srcDirs) {
    const root = sourceRoot(srcDir);
    const files: string[] = [];
    collectFiles(srcDir, files);
    for (const fullPath of files) {
      hashed.push({ path: relative(root, fullPath), fullPath });
    }
  }

  // Default string sort (`<`), not localeCompare: byte order is locale-independent.
  hashed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hash = createHash('sha256');
  for (const { path, fullPath } of hashed) {
    hash.update(path);
    hash.update(readFileSync(fullPath));
  }

  return { fingerprint: hash.digest('hex'), files: hashed.map((entry) => entry.path) };
}


/** Strip trailing `/` characters a write_scope entry (or a source directory) may carry. */
function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

/** The display form of an overlapped source directory: relative to the repo root, or absolute when the relative form would start with `..`. */
function displayRelativeTo(repoRoot: string, absPath: string): string {
  const rel = relative(repoRoot, absPath);
  return rel.startsWith('..') ? absPath : rel;
}

/** One warning: the overlap check itself could not run, naming the path and the cause. Never thrown. */
function overlapCheckFailedWarning(path: string, err: unknown): string[] {
  const message = err instanceof Error ? err.message : String(err);
  return [
    `Could not check whether write_scope overlaps the source directories this kb-dispatch MCP server loaded: ${path}: ${message}.`,
  ];
}

/**
 * Warn when a handoff's write scope overlaps one of the source directories a
 * kb-dispatch MCP server fingerprinted at start (`fingerprintSources`). Merging such a
 * handoff's delivery changes code that server loaded, so every kb-dispatch server
 * running from the same checkout then refuses `SERVER_STALE` until it reconnects —
 * `create-handoff` surfaces that now, instead of a seat learning it only when a later
 * acting call is refused. Returns either no warning or exactly one warning; never throws.
 */
export function scopeOverlapWarnings(dir: string, writeScope: readonly string[], srcDirs: readonly string[]): string[] {
  if (writeScope.length === 0) return [];

  const repoRootInput = resolve(dir);
  let repoRoot: string;
  try {
    repoRoot = realpathSync(repoRootInput);
  } catch (err) {
    return overlapCheckFailedWarning(repoRootInput, err);
  }

  const resolvedSrcDirs: string[] = [];
  for (const srcDir of srcDirs) {
    try {
      resolvedSrcDirs.push(realpathSync(srcDir));
    } catch (err) {
      return overlapCheckFailedWarning(srcDir, err);
    }
  }

  const overlappingEntries: string[] = [];
  const overlappedSrcDirs = resolvedSrcDirs.map(() => false);
  for (const entry of writeScope) {
    const resolvedEntry = resolve(repoRoot, stripTrailingSlashes(entry));
    let entryOverlaps = false;
    for (let i = 0; i < resolvedSrcDirs.length; i++) {
      const srcDir = resolvedSrcDirs[i]!;
      if (isWithinRoot(resolvedEntry, srcDir) || isWithinRoot(srcDir, resolvedEntry)) {
        entryOverlaps = true;
        overlappedSrcDirs[i] = true;
      }
    }
    if (entryOverlaps) overlappingEntries.push(entry);
  }

  if (overlappingEntries.length === 0) return [];

  const overlappedDirNames = resolvedSrcDirs
    .filter((_, i) => overlappedSrcDirs[i])
    .map((srcDir) => displayRelativeTo(repoRoot, srcDir));

  return [
    `write_scope entries ${overlappingEntries.join(', ')} overlap the source directories this kb-dispatch MCP server loaded (${overlappedDirNames.join(', ')}). ` +
      'Merging this handoff\'s delivery changes that code: every kb-dispatch server running from this checkout then refuses SERVER_STALE ' +
      '(all tools but status and stop-run) until it is reconnected. After the merge, reconnect the kb-dispatch MCP server or restart the ' +
      'session before the next acting call.',
  ];
}
