/**
 * Acceptance-item test evidence. An acceptance item names the test that shows it
 * with a trailing ``Check: test `<path>` "<name>"`` clause (one or more entries separated by
 * `; `). This module parses that clause, parses a JUnit XML report well enough to find a named
 * test, and classifies each named entry as `pass`, `failing`, `skipped` or `missing`. It reads
 * only what this needs and adds no dependency: no XML/YAML package, no test-runner SDK.
 *
 * Kept free of git and filesystem access on purpose: the host (host-validation.ts) owns the
 * JUnit report file read and the `git show <sha>:<path>` in-tree check, and passes their results
 * in here as plain data, so every function below is pure and directly testable.
 */
import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';

/** One `test `<path>` "<name>"` entry parsed from an acceptance item's `Check:` clause. */
export interface AcceptanceClauseEntry {
  path: string;
  name: string;
}

/** The literal text that starts a test-evidence clause. */
const CLAUSE_MARKER = 'Check: test `';
const CLAUSE_PREFIX = 'Check: test ';

const ENTRY_PATTERN_G = /`([^`]+)` "([^"'`\\]+)"/g;
const FULL_PATTERN = /^`[^`]+` "[^"'`\\]+"(?:; test `[^`]+` "[^"'`\\]+")*\.?$/;

function invalidPathReason(path: string): string | null {
  if (path.startsWith('/')) return 'an absolute path';
  const segments = path.split('/');
  if (segments.includes('..')) return 'a ".." path segment';
  if (segments.includes('.git')) return 'a ".git" path segment';
  return null;
}

/**
 * Parses an acceptance item's test-evidence clause. The item names evidence when it contains
 * `Check: test \``; the clause starts at the LAST such occurrence and runs to the end of the
 * item (runs of whitespace count as one space). `ok(null)`: the item names no test evidence (a
 * prose check, or no `Check:` clause at all). `ok(entries)`: one or more parsed entries, in
 * order. A failure: the clause starts but does not match the required form, or an entry's path
 * is absolute or holds a `..` or `.git` segment.
 */
export function parseAcceptanceClause(item: string): DispatchResult<AcceptanceClauseEntry[] | null> {
  const normalized = item.replace(/\s+/g, ' ').trim();
  const idx = normalized.lastIndexOf(CLAUSE_MARKER);
  if (idx === -1) return ok(null);
  const remainder = normalized.slice(idx + CLAUSE_PREFIX.length);
  if (!FULL_PATTERN.test(remainder)) {
    return fail(
      'BAD_RECORD',
      'Acceptance item names test evidence but does not match the form ' +
        '`Check: test `<path>` "<name>"` (optionally `; test `<path2>` "<name2>"`...), ' +
        `with an optional trailing period and nothing after it: ${JSON.stringify(item)}`,
    );
  }
  const entries: AcceptanceClauseEntry[] = [];
  for (const m of remainder.matchAll(ENTRY_PATTERN_G)) {
    const path = m[1]!;
    const name = m[2]!;
    const reason = invalidPathReason(path);
    if (reason !== null) {
      return fail('BAD_RECORD', `Acceptance item names a test path "${path}" that is ${reason}: ${JSON.stringify(item)}`);
    }
    entries.push({ path, name });
  }
  return ok(entries);
}


/** The text after a name's last `" > "` separator, or the whole name when it has none. */
export function lastNamePart(name: string): string {
  const idx = name.lastIndexOf(' > ');
  return idx === -1 ? name : name.slice(idx + 3);
}

/** One `<testcase>` read from a JUnit XML report. */
export interface JUnitTestCase {
  file: string | null;
  classname: string | null;
  name: string;
  failure: boolean;
  error: boolean;
  skipped: boolean;
}

const TESTCASE_PATTERN = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
const ATTR_PATTERN = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
const ENTITY_PATTERN = /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g;

/** Decodes the five named XML entities and numeric character references (decimal and hex). */
export function decodeXmlEntities(text: string): string {
  return text.replace(ENTITY_PATTERN, (whole, entity: string) => {
    if (entity.startsWith('#')) {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const codePoint = isHex ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      if (Number.isNaN(codePoint)) return whole;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return whole;
      }
    }
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'apos':
        return "'";
      case 'quot':
        return '"';
      default:
        return whole;
    }
  });
}

/**
 * Parses a JUnit XML report well enough to find named `<testcase>` entries: `name`, `classname`
 * and `file` attributes (decoded), and whether the testcase body holds a `<failure>`, `<error>`
 * or `<skipped>` child. Returns `null` when `xml` is not XML-shaped at all (does not start with
 * `<`, ignoring leading whitespace) — a report that does not parse is `unreadable` to the caller.
 * A testcase missing the required `name` attribute is skipped, not fatal.
 */
export function parseJUnitReport(xml: string): JUnitTestCase[] | null {
  if (!/^\s*</.test(xml)) return null;
  const cases: JUnitTestCase[] = [];
  TESTCASE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TESTCASE_PATTERN.exec(xml)) !== null) {
    const attrsText = match[1] ?? '';
    const body = match[2] ?? '';
    const attrs: Record<string, string> = {};
    ATTR_PATTERN.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = ATTR_PATTERN.exec(attrsText)) !== null) {
      attrs[attrMatch[1]!] = decodeXmlEntities(attrMatch[2]!);
    }
    if (typeof attrs.name !== 'string') continue;
    cases.push({
      file: typeof attrs.file === 'string' ? attrs.file : null,
      classname: typeof attrs.classname === 'string' ? attrs.classname : null,
      name: attrs.name,
      failure: body.includes('<failure'),
      error: body.includes('<error'),
      skipped: body.includes('<skipped'),
    });
  }
  return cases;
}

/** Every parsed testcase whose `file` (or, absent, `classname`) is `path` and whose `name` is `name` or ends with ` > name`. */
export function matchTestcases(cases: readonly JUnitTestCase[], path: string, name: string): JUnitTestCase[] {
  return cases.filter((c) => {
    const file = c.file ?? c.classname;
    if (file !== path) return false;
    return c.name === name || c.name.endsWith(` > ${name}`);
  });
}

/** Every parsed testcase whose `name` is `name` or ends with ` > name`, regardless of `file`/`classname`. */
export function matchTestcasesByName(cases: readonly JUnitTestCase[], name: string): JUnitTestCase[] {
  return cases.filter((c) => c.name === name || c.name.endsWith(` > ${name}`));
}

/**
 * True when some testcase in the report carries a `file`, or a `classname` equal to `path` — the
 * signal that the report names files at all (for this path), so file-matching governs the entry.
 * False only when no testcase has a `file` and none has a `classname` equal to `path` (e.g. Node's
 * built-in runner's JUnit reporter, which writes `classname="test"` and no `file` on every
 * testcase) — then the entry is matched by name instead (`matchTestcasesByName`).
 */
function reportHasFileEvidence(cases: readonly JUnitTestCase[], path: string): boolean {
  return cases.some((c) => c.file !== null || c.classname === path);
}

/** `missing` when not `inTree` or no match; else `failing`/`skipped`/`pass`, in that priority order. */
export function classifyAcceptanceEntry(inTree: boolean, matches: readonly JUnitTestCase[]): 'pass' | 'failing' | 'skipped' | 'missing' {
  if (!inTree || matches.length === 0) return 'missing';
  if (matches.some((m) => m.failure || m.error)) return 'failing';
  if (matches.every((m) => m.skipped)) return 'skipped';
  return 'pass';
}

/**
 * Classifies an entry matched by name (`matchTestcasesByName`): `missing` when not `inTree`;
 * `ambiguous` when more than one candidate shares the name, since no candidate can be trusted to
 * decide the result; otherwise `classifyAcceptanceEntry`'s usual priority order on the one
 * candidate (or `missing` when there are none).
 */
function classifyNameMatchedEntry(
  inTree: boolean,
  matches: readonly JUnitTestCase[],
): 'pass' | 'failing' | 'skipped' | 'missing' | 'ambiguous' {
  if (!inTree) return 'missing';
  if (matches.length > 1) return 'ambiguous';
  return classifyAcceptanceEntry(inTree, matches);
}

/** The report's state: `read` (text available, below), or why there is no text to check against. */
export type AcceptanceReportState = 'read' | 'absent' | 'unreadable' | 'not_registered' | 'not_run';

/** One named entry's evidence, aggregated across every chain member that names it. */
export interface AcceptanceEntryResult {
  path: string;
  name: string;
  handoffs: string[];
  in_tree: boolean;
  result: 'pass' | 'failing' | 'skipped' | 'missing' | 'not_checked' | 'ambiguous';
  /**
   * How the entry was matched against the report: `file` when a testcase's `file` (or, absent,
   * `classname`) equalled the named path (today's rule); `name` when the report named no file for
   * this path at all and the entry was matched by `name` instead (Node's built-in runner's JUnit
   * reporter). Absent when `result` is `not_checked` (no report was read, so no match was attempted).
   */
  attribution?: 'file' | 'name';
}

export type AcceptanceOutcome = 'met' | 'unmet' | 'not_checked';

export interface AcceptanceEvidence {
  report: AcceptanceReportState;
  entries: AcceptanceEntryResult[];
  outcome: AcceptanceOutcome;
}

/** A chain member's own acceptance text, as parsed from its handoff — oldest member first. */
export interface AcceptanceChainMember {
  hoId: string;
  acceptance: readonly string[];
}

/**
 * Named entries of every chain member, oldest first, deduplicated by `(path, name)`: an entry
 * named by several members appears once and lists their handoff ids, oldest first. A member
 * whose acceptance holds a clause that does not parse fails the whole collection (BAD_RECORD),
 * naming the member.
 */
export function collectAcceptanceEntries(
  membersOldestFirst: readonly AcceptanceChainMember[],
): DispatchResult<{ path: string; name: string; handoffs: string[] }[]> {
  const byKey = new Map<string, { path: string; name: string; handoffs: string[] }>();
  for (const member of membersOldestFirst) {
    for (const item of member.acceptance) {
      const parsed = parseAcceptanceClause(item);
      if (!parsed.ok) return fail(parsed.error, `${member.hoId}: ${parsed.message}`, parsed.detail);
      if (parsed.data === null) continue;
      for (const entry of parsed.data) {
        const key = `${entry.path}\u0000${entry.name}`;
        const existing = byKey.get(key);
        if (existing === undefined) {
          byKey.set(key, { path: entry.path, name: entry.name, handoffs: [member.hoId] });
        } else if (!existing.handoffs.includes(member.hoId)) {
          existing.handoffs.push(member.hoId);
        }
      }
    }
  }
  return ok([...byKey.values()]);
}

/**
 * Evaluates every collected entry against the report's testcases (when `report === 'read'`) and
 * the delivered tree (`readDeliveredFile`, e.g. `git show <sha>:<path>`, `null` when the file does
 * not exist at that path). `result` is `not_checked` for every entry when `report` is not `read`.
 */
export async function evaluateAcceptanceEntries(opts: {
  entries: readonly { path: string; name: string; handoffs: string[] }[];
  report: AcceptanceReportState;
  testcases: readonly JUnitTestCase[];
  readDeliveredFile: (path: string) => Promise<string | null>;
}): Promise<AcceptanceEntryResult[]> {
  const results: AcceptanceEntryResult[] = [];
  for (const entry of opts.entries) {
    const deliveredContent = await opts.readDeliveredFile(entry.path);
    const inTree = deliveredContent !== null && deliveredContent.includes(lastNamePart(entry.name));
    let result: AcceptanceEntryResult['result'] = 'not_checked';
    let attribution: 'file' | 'name' | undefined;
    if (opts.report === 'read') {
      if (reportHasFileEvidence(opts.testcases, entry.path)) {
        attribution = 'file';
        result = classifyAcceptanceEntry(inTree, matchTestcases(opts.testcases, entry.path, entry.name));
      } else {
        attribution = 'name';
        result = classifyNameMatchedEntry(inTree, matchTestcasesByName(opts.testcases, entry.name));
      }
    }
    results.push({
      path: entry.path,
      name: entry.name,
      handoffs: [...entry.handoffs],
      in_tree: inTree,
      result,
      ...(attribution !== undefined ? { attribution } : {}),
    });
  }
  return results;
}

/** `met` when `report === 'read'` and every entry is `pass`; `not_checked` when `report === 'not_run'`; `unmet` otherwise. */
export function computeAcceptanceOutcome(report: AcceptanceReportState, entries: readonly AcceptanceEntryResult[]): AcceptanceOutcome {
  if (report === 'not_run') return 'not_checked';
  if (report === 'read' && entries.every((e) => e.result === 'pass')) return 'met';
  return 'unmet';
}
