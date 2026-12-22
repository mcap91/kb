/**
 * Fingerprint the kb sources a kb-wiki MCP server loads at start.
 *
 * A kb-wiki server is a long-lived process: it loads its TypeScript sources once, when
 * its client session connects, and keeps them until that session reconnects the server
 * or restarts. After a merge or an uncommitted edit changes those sources on disk, the
 * running server holds code older than the checkout. `fingerprintSources` hashes every
 * file under the source trees so `createServer` can compare what it loaded against what
 * is on disk now.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ok, fail, type Result } from '@kb/wiki-core';

/**
 * The two source trees a kb-wiki server loads. Resolved from this module's own location,
 * never from a tool's `dir` argument.
 */
export const DEFAULT_SRC_DIRS: readonly string[] = [
  fileURLToPath(new URL('../../wiki-mcp/src', import.meta.url)),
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
      // directory) makes the read fail, and the caller fails rather than passing.
      out.push(full);
    }
  }
}

/** The failure path/message for a read that could not complete, never thrown. */
function readFailure(err: unknown): { path: string | null; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  const rawPath = typeof err === 'object' && err !== null && 'path' in err ? (err as { path?: unknown }).path : undefined;
  const path = typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : null;
  return { path, message };
}

/**
 * Walk `srcDirs` and hash every file. Reads and hashing are synchronous.
 *
 * shortcut: a copy of the kb-dispatch server's source fingerprint, because no package
 * both servers may import exists; tests/wiki-mcp-stale-server.test.ts pins the two to the
 * same output. Upgrade when another consumer needs it or the module boundary gains a
 * shared home.
 */
export function fingerprintSources(srcDirs: readonly string[] = DEFAULT_SRC_DIRS): Result<SourceFingerprint> {
  const hashed: Array<{ path: string; fullPath: string }> = [];

  try {
    for (const srcDir of srcDirs) {
      const root = sourceRoot(srcDir);
      const files: string[] = [];
      collectFiles(srcDir, files);
      for (const fullPath of files) {
        hashed.push({ path: relative(root, fullPath), fullPath });
      }
    }
  } catch (err) {
    const { path, message } = readFailure(err);
    return fail('FILE_NOT_FOUND', path !== null ? `cannot read ${path}: ${message}` : message, { path });
  }

  // Default string sort (`<`), not localeCompare: byte order is locale-independent.
  hashed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const hash = createHash('sha256');
  try {
    for (const { path, fullPath } of hashed) {
      hash.update(path);
      hash.update(readFileSync(fullPath));
    }
  } catch (err) {
    const { path, message } = readFailure(err);
    return fail('FILE_NOT_FOUND', path !== null ? `cannot read ${path}: ${message}` : message, { path });
  }

  return ok({ fingerprint: hash.digest('hex'), files: hashed.map((entry) => entry.path) });
}
