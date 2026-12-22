/**
 * One function computing the reading list for a handoff kind and,
 * when given, a work item -- kb's default standing doc, the repository's
 * standing docs for the kind (`wiki/.dispatch/reading.json`), and the work
 * item's `docs` frontmatter entries, in that order, each path once at its
 * first place. Every handoff `dispatch` writes carries this list after its
 * own first entries (`already`): the slice/fix-up writer, the derived-review
 * writer, and a job (createHandoff's explicit
 * path). `readingList` below is the read-only seat-facing counterpart --
 * `already: []`, `base_ref: null` (the working tree at HEAD), plus the
 * repository's menu, exported from `index.ts` for the `reading-list` MCP
 * tool and CLI command.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { parseFrontmatter } from '@kb/wiki-core';

import { readFirstEntryExists } from './admission.js';
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { loadReadingConfig, READING_LIST_KINDS, type ReadingListKind, type ReadingMenuEntry } from './repo-config.js';

export { READING_LIST_KINDS };
export type { ReadingListKind, ReadingMenuEntry };

export interface BuildReadingListOpts {
  dir: string;
  kind: ReadingListKind;
  /** When given, its `docs` frontmatter entries (at `wiki/issues/<work_item>.md`) join the list. */
  work_item?: string;
  /** The base read_first entries resolve against -- a `base_ref`, or `null` for the working tree at HEAD (admission.ts's `readFirstEntryExists`). */
  base_ref: string | null;
  /** The entries the caller lists before this function's result; a result entry already here (after normalisation) is dropped. */
  already: readonly string[];
  /**
   * `refuse` (the default -- a slice, a fix-up, a job): a `standing` or `docs`
   * entry missing at the base refuses `MISSING_READ_FIRST` and nothing is
   * written. `report` (a derived review only): the entry is left out and named
   * in `dropped` instead of refusing -- the chain under review may itself
   * delete or move a listed doc. kb's default is always left out silently on
   * either mode, never refused and never reported.
   */
  onMissing?: 'refuse' | 'report';
}

export interface ReadingListResult {
  /** kb's default, the repo's standing docs for the kind, then the work item's docs -- minus `already`, each path once, in that order. */
  entries: string[];
  /** A `standing` or `docs` entry missing at the base, `onMissing: 'report'` only; always `[]` under `refuse` (which fails instead). */
  dropped: string[];
}

/** kb's default standing list, shipped in dispatch-core code for every kind. */
const KB_DEFAULT_READING_LIST: readonly string[] = ['docs/engineering_guidelines.md'];

/** A leading `./` and any trailing `/` removed, so `./docs/a.md` compares equal to `docs/a.md`, and `src/` to `src`. */
function normalizeReadFirstEntry(entry: string): string {
  const withoutLeadingDotSlash = entry.startsWith('./') ? entry.slice(2) : entry;
  return withoutLeadingDotSlash.replace(/\/+$/, '');
}

/**
 * A work item's `docs` frontmatter entries, read through wiki-core's shared `parseFrontmatter`
 * (the one ratified dispatch-core -> wiki-core import) -- the same reader lint's
 * MISSING_DOCS_TARGET rule uses. A `docs` value that is not an array (including absent) reads
 * as no entries.
 */
async function workItemDocs(targetDir: string, workItem: string): Promise<DispatchResult<string[]>> {
  const relPath = `wiki/issues/${workItem}.md`;
  let raw: string;
  try {
    raw = await readFile(join(targetDir, relPath), 'utf-8');
  } catch (err) {
    return fail('FILE_NOT_FOUND', `Work item ${relPath} not found in ${targetDir}.`, err);
  }
  const parsed = parseFrontmatter(raw);
  const docs = parsed?.data.docs;
  if (!Array.isArray(docs)) return ok([]);
  return ok(docs.filter((entry): entry is string => typeof entry === 'string'));
}

/**
 * Builds the reading list described above. Never writes anything; the caller decides where the
 * result goes (appended after its own `already` entries). Returns `DispatchResult` so a config
 * load failure (`BAD_RECORD`) or a missing work item file (`FILE_NOT_FOUND`) surfaces the same
 * way a missing listed doc does: before any handoff is written.
 */
export async function buildReadingList(opts: BuildReadingListOpts): Promise<DispatchResult<ReadingListResult>> {
  const targetDir = resolve(opts.dir);
  const baseRef = opts.base_ref;
  const onMissing = opts.onMissing ?? 'refuse';
  const baseLabel = baseRef ?? 'HEAD';

  const seen = new Set(opts.already.map(normalizeReadFirstEntry));
  const entries: string[] = [];
  const dropped: string[] = [];

  // Step 1: kb's default. Missing at the base is always left out silently -- no refusal, no report.
  for (const entry of KB_DEFAULT_READING_LIST) {
    const norm = normalizeReadFirstEntry(entry);
    if (seen.has(norm)) continue;
    if (await readFirstEntryExists(entry, baseRef, targetDir)) {
      seen.add(norm);
      entries.push(entry);
    }
  }

  // Step 2: the repository's standing docs for this kind.
  const config = await loadReadingConfig(targetDir);
  if (!config.ok) return config;
  const standing = config.data.standing[opts.kind] ?? [];
  for (const entry of standing) {
    const norm = normalizeReadFirstEntry(entry);
    if (seen.has(norm)) continue;
    if (await readFirstEntryExists(entry, baseRef, targetDir)) {
      seen.add(norm);
      entries.push(entry);
      continue;
    }
    if (onMissing === 'refuse') {
      return fail(
        'MISSING_READ_FIRST',
        `"${entry}" (wiki/.dispatch/reading.json standing.${opts.kind}) does not exist at ${baseLabel}.`,
        { entry, source: `wiki/.dispatch/reading.json standing.${opts.kind}`, base: baseLabel },
      );
    }
    seen.add(norm);
    dropped.push(entry);
  }

  // Step 3: the work item's docs, when one is given.
  if (opts.work_item) {
    const docsResult = await workItemDocs(targetDir, opts.work_item);
    if (!docsResult.ok) return docsResult;
    for (const entry of docsResult.data) {
      const norm = normalizeReadFirstEntry(entry);
      if (seen.has(norm)) continue;
      if (await readFirstEntryExists(entry, baseRef, targetDir)) {
        seen.add(norm);
        entries.push(entry);
        continue;
      }
      if (onMissing === 'refuse') {
        return fail(
          'MISSING_READ_FIRST',
          `"${entry}" (${opts.work_item}'s docs) does not exist at ${baseLabel}.`,
          { entry, source: `${opts.work_item}'s docs`, base: baseLabel },
        );
      }
      seen.add(norm);
      dropped.push(entry);
    }
  }

  return ok({ entries, dropped });
}

export interface ReadingListOpts {
  dir: string;
  kind: ReadingListKind;
  /** When given, its `docs` frontmatter entries join the list, same as `buildReadingList`'s `work_item`. */
  work_item?: string;
}

export interface SeatReadingListResult {
  /** kb's default, the repo's standing docs for the kind, then the work item's docs -- each path once, in that order. */
  entries: string[];
  /** Always `[]` -- this call runs in `onMissing: 'refuse'` mode, the same as a slice, a fix-up or a job. */
  dropped: string[];
  /** The repository's menu (`wiki/.dispatch/reading.json`), as written -- `[]` with no `reading.json`. */
  menu: ReadingMenuEntry[];
}

/**
 * The read-only, seat-facing counterpart to `buildReadingList`: the same list a handoff of
 * `kind` would carry (`already: []`, looked up in the working tree at `HEAD`, so the same
 * `MISSING_READ_FIRST`/`BAD_RECORD` refusals apply), plus the repository's menu. Writes nothing
 * and starts nothing.
 */
export async function readingList(opts: ReadingListOpts): Promise<DispatchResult<SeatReadingListResult>> {
  const listResult = await buildReadingList({
    dir: opts.dir,
    kind: opts.kind,
    work_item: opts.work_item,
    base_ref: null,
    already: [],
  });
  if (!listResult.ok) return listResult;

  const config = await loadReadingConfig(resolve(opts.dir));
  if (!config.ok) return config;

  return ok({ entries: listResult.data.entries, dropped: listResult.data.dropped, menu: config.data.menu });
}
