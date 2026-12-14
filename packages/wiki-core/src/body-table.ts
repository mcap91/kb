/**
 * Shared body-table reader (WK-0211).
 *
 * Reads one optional markdown table out of a record body's "## <heading>" section.
 * Shared by WK-0211's "## Slices" and WK-0212's "## Resolutions" / "## Hardening".
 *
 * Row splitting mirrors (not imports — validate-plan.ts is out of scope) the row
 * splitter in validate-plan.ts:348-356, extended with GFM's escaped-pipe rule:
 * `\|` inside a cell is a literal pipe, not a column separator.
 */

import { ok, fail, type Result } from './errors.js';
import {
  sliceRowSchema,
  type SliceRow,
  hardeningRowSchema,
  type HardeningRow,
  resolutionRowSchema,
  type ResolutionRow,
  workStatusSchema,
} from './schemas.js';

/** One row of a body table, keyed by column name. */
export type BodyTableRow = Record<string, string>;

/** Fixed `## Slices` header (WK-0211 Scope). */
export const SLICE_COLUMNS = [
  'id',
  'title',
  'write_scope',
  'depends_on',
  'validation',
  'status',
] as const;

/** Fixed `## Hardening` header (WK-0212 Scope). */
export const HARDENING_COLUMNS = ['#', 'date', 'check', 'by', 'verdict', 'notes'] as const;

/** Fixed `## Resolutions` header (WK-0212 Scope). */
export const RESOLUTIONS_COLUMNS = [
  '#',
  'date',
  'seat',
  'question',
  'searched',
  'evidence',
  'options',
  'choice',
  'reason',
  'cold check',
] as const;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove HTML comments (`<!-- ... -->`) so heading/table detection never sees commented-out examples. */
function stripHtmlComments(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * True if the body has a `## <heading>` section at all. Used by `readSlices` to
 * distinguish "no table" (ok, optional feature unused) from "table present but
 * malformed" (a `readBodyTable` failure). Ignores HTML comments.
 */
function hasSection(body: string, heading: string): boolean {
  const re = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, 'm');
  return re.test(stripHtmlComments(body));
}

/**
 * Slice a `## <heading>` section's content out of the body, up to the next `## `
 * heading or EOF. Ignores HTML comments.
 */
function getSectionContent(body: string, heading: string): string {
  const stripped = stripHtmlComments(body);
  const re = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, 'm');
  const match = re.exec(stripped);
  if (!match) return '';

  const start = match.index + match[0].length;
  const nextHeading = stripped.indexOf('\n## ', start);
  return nextHeading === -1 ? stripped.slice(start) : stripped.slice(start, nextHeading);
}

/**
 * The trimmed content of a record body's `## <heading>` section, or null when the
 * section does not exist. Ignores HTML comments.
 */
export function readSection(body: string, heading: string): string | null {
  if (!hasSection(body, heading)) return null;
  return getSectionContent(body, heading).trim();
}

/** The own text of one `### Slice <id>` section: the task, and the text under its `#### Acceptance` heading. */
export interface SliceSection {
  task: string;
  /** Text under `#### Acceptance`, trimmed; null when the section has no such heading. */
  acceptance: string | null;
}

/**
 * Read a work item's `### Slice <id>` section, or null when it has none. It may
 * sit anywhere in the body (inside `## Slices` or after it) and ends at the
 * next heading of level 1 to 3. The task is the text before `#### Acceptance`.
 * Ignores HTML comments.
 */
export function readSliceSection(body: string, id: string): SliceSection | null {
  const stripped = stripHtmlComments(body);
  const start = new RegExp(`^###\\s+Slice\\s+${escapeRegExp(id)}\\s*$`, 'm').exec(stripped);
  if (!start) return null;

  const rest = stripped.slice(start.index + start[0].length);
  const end = /^#{1,3}\s/m.exec(rest);
  const section = end ? rest.slice(0, end.index) : rest;
  const split = /^####\s+Acceptance\s*$/m.exec(section);
  if (!split) return { task: section.trim(), acceptance: null };
  return {
    task: section.slice(0, split.index).trim(),
    acceptance: section.slice(split.index + split[0].length).trim(),
  };
}

/**
 * Split one markdown table row into cells. Mirrors validate-plan.ts's splitTableRow
 * (strip the leading/trailing `|`, trim each cell), plus the GFM escape rule: `\|`
 * is a literal pipe inside a cell, not a cell boundary.
 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner;

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < withoutTrailing.length; i++) {
    const ch = withoutTrailing[i];
    if (ch === '\\' && withoutTrailing[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/** Split a list cell (`write_scope`, `depends_on`) on `,`, trim each entry; empty cell -> []. */
function splitListCell(cell: string): string[] {
  const trimmed = cell.trim();
  if (trimmed === '') return [];
  return trimmed
    .split(',')
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

/**
 * Find and parse one markdown table under a body's `## <heading>` section.
 *
 * Never throws. Fails on:
 *   - the `## <heading>` section not existing at all
 *   - the table's header row not matching `columns` exactly (name, order, count)
 *   - a data row whose cell count does not match the header
 */
export function readBodyTable(
  body: string,
  heading: string,
  columns: readonly string[],
): Result<BodyTableRow[]> {
  if (!hasSection(body, heading)) {
    return fail('PARSE_ERROR', `Section "## ${heading}" not found`);
  }

  const section = getSectionContent(body, heading);
  const tableLines = section.split('\n').filter(l => l.trim().startsWith('|'));

  if (tableLines.length < 2) {
    return fail('PARSE_ERROR', `No markdown table found under "## ${heading}"`);
  }

  const header = splitTableRow(tableLines[0]);
  const expected = [...columns];
  const headerMatches =
    header.length === expected.length && header.every((cell, i) => cell === expected[i]);
  if (!headerMatches) {
    return fail(
      'PARSE_ERROR',
      `Header mismatch under "## ${heading}": expected "${expected.join(' | ')}", got "${header.join(' | ')}"`,
    );
  }

  const rows: BodyTableRow[] = [];
  for (const line of tableLines.slice(2)) {
    const cells = splitTableRow(line);
    if (cells.length !== expected.length) {
      return fail(
        'PARSE_ERROR',
        `Row under "## ${heading}" has ${cells.length} cell(s), expected ${expected.length}: "${line.trim()}"`,
      );
    }
    const row: BodyTableRow = {};
    for (let i = 0; i < expected.length; i++) {
      row[expected[i]] = cells[i];
    }
    rows.push(row);
  }

  return ok(rows);
}

/**
 * Read the WK's optional `## Slices` body table. No `## Slices` section is the
 * normal case (the feature is optional) and returns `ok([])`, not a failure.
 */
export function readSlices(wk: string): Result<SliceRow[]> {
  if (!hasSection(wk, 'Slices')) {
    return ok([]);
  }

  const tableResult = readBodyTable(wk, 'Slices', SLICE_COLUMNS);
  if (!tableResult.ok) return tableResult;

  const rows: SliceRow[] = [];
  for (const raw of tableResult.data) {
    const candidate = {
      id: raw.id,
      title: raw.title,
      write_scope: splitListCell(raw.write_scope),
      depends_on: splitListCell(raw.depends_on),
      validation: raw.validation,
      status: raw.status,
    };
    const parsed = sliceRowSchema.safeParse(candidate);
    if (!parsed.success) {
      return fail(
        'SCHEMA_VALIDATION',
        `Invalid "## Slices" row "${raw.id}": ${parsed.error.issues.map(i => i.message).join('; ')}`,
      );
    }
    rows.push(parsed.data);
  }

  return ok(rows);
}

/**
 * Read the WK's optional `## Hardening` body table. No `## Hardening` section is the
 * normal case (the feature is optional) and returns `ok([])`, not a failure.
 */
export function readHardening(wk: string): Result<HardeningRow[]> {
  if (!hasSection(wk, 'Hardening')) {
    return ok([]);
  }

  const tableResult = readBodyTable(wk, 'Hardening', HARDENING_COLUMNS);
  if (!tableResult.ok) return tableResult;

  const rows: HardeningRow[] = [];
  for (const raw of tableResult.data) {
    const candidate = {
      num: raw['#'],
      date: raw.date,
      check: raw.check,
      by: raw.by,
      verdict: raw.verdict,
      notes: raw.notes,
    };
    const parsed = hardeningRowSchema.safeParse(candidate);
    if (!parsed.success) {
      return fail(
        'SCHEMA_VALIDATION',
        `Invalid "## Hardening" row "${raw['#']}": ${parsed.error.issues.map(i => i.message).join('; ')}`,
      );
    }
    rows.push(parsed.data);
  }

  return ok(rows);
}

/**
 * Read the WK's optional `## Resolutions` body table. No `## Resolutions` section is
 * the normal case (the feature is optional) and returns `ok([])`, not a failure.
 */
export function readResolutions(wk: string): Result<ResolutionRow[]> {
  if (!hasSection(wk, 'Resolutions')) {
    return ok([]);
  }

  const tableResult = readBodyTable(wk, 'Resolutions', RESOLUTIONS_COLUMNS);
  if (!tableResult.ok) return tableResult;

  const rows: ResolutionRow[] = [];
  for (const raw of tableResult.data) {
    const candidate = {
      num: raw['#'],
      date: raw.date,
      seat: raw.seat,
      question: raw.question,
      searched: raw.searched,
      evidence: raw.evidence,
      options: raw.options,
      choice: raw.choice,
      reason: raw.reason,
      coldCheck: raw['cold check'],
    };
    const parsed = resolutionRowSchema.safeParse(candidate);
    if (!parsed.success) {
      return fail(
        'SCHEMA_VALIDATION',
        `Invalid "## Resolutions" row "${raw['#']}": ${parsed.error.issues.map(i => i.message).join('; ')}`,
      );
    }
    rows.push(parsed.data);
  }

  return ok(rows);
}
// ---------------------------------------------------------------------------
// WK-0412 s1: setSliceStatus — the one cell writer for the "## Slices" table.
// ---------------------------------------------------------------------------

/** `[start, end)` ranges of every HTML comment (`<!-- ... -->`) in `text`, in order. */
function htmlCommentRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /<!--[\s\S]*?-->/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function insideAnyRange(pos: number, ranges: ReadonlyArray<[number, number]>): boolean {
  return ranges.some(([start, end]) => pos >= start && pos < end);
}

/** Indexes of every unescaped `|` in `line` (`\|` is a literal pipe, same rule as `splitTableRow`). */
function unescapedPipePositions(line: string): number[] {
  const positions: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      i++;
      continue;
    }
    if (line[i] === '|') positions.push(i);
  }
  return positions;
}

/**
 * Rewrite `line`'s last cell (the status cell) to `status`, leaving every other byte of the line
 * unchanged. A line ending in `|` (a closing delimiter) gets ` <status> ` between the last two
 * unescaped pipes, one space each side; a line with no closing `|` gets ` <status>` (no trailing
 * space) after its last unescaped pipe, with nothing kept after it.
 */
function replaceStatusCell(line: string, status: string): string {
  const positions = unescapedPipePositions(line);
  if (positions.length === 0) return line;
  const last = positions[positions.length - 1]!;
  const hasClosingPipe = /\|\s*$/.test(line) && positions.length >= 2;
  if (hasClosingPipe) {
    const secondLast = positions[positions.length - 2]!;
    return `${line.slice(0, secondLast + 1)} ${status} ${line.slice(last)}`;
  }
  return `${line.slice(0, last + 1)} ${status}`;
}

/**
 * Set the `status` cell of the one `## Slices` row whose `id` is `sliceId` to `status`, leaving
 * every other byte of `body` unchanged — every other line, and every other cell of the matched
 * row as written (a `\|` escape elsewhere in the row stays). Edits the table `readSlices` reads:
 * text inside an HTML comment is never considered, so a body whose only `## Slices` table sits
 * inside a comment has no table to edit. Pure, no I/O.
 *
 * Fails, with no change: no `## Slices` table, or a header other than `SLICE_COLUMNS`
 * (`PARSE_ERROR`); no row with `sliceId`, or more than one (`PARSE_ERROR` naming the id); a
 * `status` outside `workStatusSchema` (`SCHEMA_VALIDATION`).
 */
export function setSliceStatus(body: string, sliceId: string, status: string): Result<string> {
  const parsedStatus = workStatusSchema.safeParse(status);
  if (!parsedStatus.success) {
    return fail(
      'SCHEMA_VALIDATION',
      `Invalid status "${status}" for slice "${sliceId}": ${parsedStatus.error.issues.map(i => i.message).join('; ')}`,
    );
  }

  const ranges = htmlCommentRanges(body);
  const headingRe = /^##\s+Slices\s*$/gm;
  let headingMatch: RegExpExecArray | null = null;
  let candidate: RegExpExecArray | null;
  while ((candidate = headingRe.exec(body)) !== null) {
    if (!insideAnyRange(candidate.index, ranges)) {
      headingMatch = candidate;
      break;
    }
  }
  if (!headingMatch) {
    return fail('PARSE_ERROR', 'Section "## Slices" not found');
  }

  const sectionStart = headingMatch.index + headingMatch[0].length;
  let sectionEnd = body.indexOf('\n## ', sectionStart);
  while (sectionEnd !== -1 && insideAnyRange(sectionEnd, ranges)) {
    sectionEnd = body.indexOf('\n## ', sectionEnd + 1);
  }
  if (sectionEnd === -1) sectionEnd = body.length;

  const section = body.slice(sectionStart, sectionEnd);
  const lines = section.split('\n');
  const tableLineIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith('|')) tableLineIdx.push(i);
  }
  if (tableLineIdx.length < 2) {
    return fail('PARSE_ERROR', 'No markdown table found under "## Slices"');
  }

  const headerLineIdx = tableLineIdx[0]!;
  const header = splitTableRow(lines[headerLineIdx]!);
  const expected = [...SLICE_COLUMNS];
  const headerMatches = header.length === expected.length && header.every((cell, i) => cell === expected[i]);
  if (!headerMatches) {
    return fail(
      'PARSE_ERROR',
      `Header mismatch under "## Slices": expected "${expected.join(' | ')}", got "${header.join(' | ')}"`,
    );
  }

  const dataLineIdxs = tableLineIdx.slice(2);
  const matches: number[] = [];
  for (const idx of dataLineIdxs) {
    const cells = splitTableRow(lines[idx]!);
    if (cells[0] === sliceId) matches.push(idx);
  }
  if (matches.length !== 1) {
    return fail(
      'PARSE_ERROR',
      `"## Slices" has ${matches.length} row(s) with id "${sliceId}"; expected exactly one`,
    );
  }

  const lineIdx = matches[0]!;
  lines[lineIdx] = replaceStatusCell(lines[lineIdx]!, parsedStatus.data);
  const newSection = lines.join('\n');
  return ok(body.slice(0, sectionStart) + newSection + body.slice(sectionEnd));
}
