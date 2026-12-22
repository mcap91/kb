/**
 * One check over every file outside wiki/: a record id (a manifest prefix, a hyphen, digits) or a
 * numbered reference to a record's sections never appears in code, comments, docs, scripts or
 * scaffolded output. tests/wiki-language-allowlist.json names permanent exemptions; today's
 * footprint that is neither fixed nor allowlisted sits in tests/wiki-language-baseline.json, a
 * ratchet that must never grow.
 *
 * Baseline regeneration (never by hand): from the repo root,
 *   REGEN_WIKI_LANGUAGE_BASELINE=1 npx vitest run tests/wiki-language.test.ts
 * writes tests/wiki-language-baseline.json from this file's own scanRepo() code path.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';

const KB_ROOT = path.resolve(__dirname, '..');
const MANIFEST_REL = 'contract/manifest.json';
const ALLOWLIST_REL = 'tests/wiki-language-allowlist.json';
const BASELINE_REL = 'tests/wiki-language-baseline.json';

// ---------------------------------------------------------------------------
// Manifest-driven id prefixes
// ---------------------------------------------------------------------------

interface ManifestType {
  prefix?: string;
}
interface Manifest {
  types: Record<string, ManifestType>;
}

function loadPrefixes(absManifestPath: string): string[] {
  const manifest = JSON.parse(fs.readFileSync(absManifestPath, 'utf8')) as Manifest;
  const prefixes: string[] = [];
  for (const type of Object.values(manifest.types)) {
    if (typeof type.prefix === 'string' && type.prefix.length > 0) prefixes.push(type.prefix);
  }
  return prefixes;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildIdPattern(prefixes: string[]): RegExp {
  const alternation = prefixes.map(escapeRegExp).join('|');
  return new RegExp(`\\b(?:${alternation})-(\\d+)\\b`, 'g');
}

// ---------------------------------------------------------------------------
// Numbered references to a record's sections — row/ruling/point/specification/slice
// ---------------------------------------------------------------------------

const SECTION_PATTERNS: RegExp[] = [
  /\brows?\s+\d+(?:-\d+)?\b/gi,
  /\brulings?\s+\d+\b/gi,
  /\bpoints?\s+\d+\b/gi,
  /\bspecifications?\s+\d+\b/gi,
  /\bslice\s+s?\d+\b/gi,
];

function isFixtureRangeId(n: number): boolean {
  return (n >= 0 && n <= 99) || (n >= 9000 && n <= 9999);
}

// ---------------------------------------------------------------------------
// Raw matches over a file's text
// ---------------------------------------------------------------------------

interface RawMatch {
  index: number;
  text: string;
  kind: 'id' | 'section';
  idValue?: number;
}

function findRawMatches(text: string, idPattern: RegExp): RawMatch[] {
  const matches: RawMatch[] = [];
  idPattern.lastIndex = 0;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idPattern.exec(text))) {
    matches.push({ index: idMatch.index, text: idMatch[0], kind: 'id', idValue: Number(idMatch[1]) });
    if (idMatch[0].length === 0) idPattern.lastIndex += 1;
  }
  for (const pattern of SECTION_PATTERNS) {
    pattern.lastIndex = 0;
    let sectionMatch: RegExpExecArray | null;
    while ((sectionMatch = pattern.exec(text))) {
      matches.push({ index: sectionMatch.index, text: sectionMatch[0], kind: 'section' });
      if (sectionMatch[0].length === 0) pattern.lastIndex += 1;
    }
  }
  matches.sort((a, b) => a.index - b.index);
  return matches;
}

function makeLineFinder(text: string): (index: number) => number {
  const newlineIndices: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) newlineIndices.push(i);
  }
  return (index: number): number => {
    let lo = 0;
    let hi = newlineIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlineIndices[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

// ---------------------------------------------------------------------------
// tests/*.ts and tests/*.mjs: comments and test titles always fail; fixture-range
// ids and section references in ordinary code pass.
// ---------------------------------------------------------------------------

interface Range {
  pos: number;
  end: number;
}

function withinAny(ranges: Range[], index: number): boolean {
  return ranges.some((r) => index >= r.pos && index < r.end);
}

function collectCommentRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard);
  scanner.setText(text);
  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
      ranges.push({ pos: scanner.getTokenPos(), end: scanner.getTextPos() });
    }
    kind = scanner.scan();
  }
  return ranges;
}

function rootCalleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isCallExpression(expr)) return rootCalleeName(expr.expression);
  if (ts.isPropertyAccessExpression(expr)) return rootCalleeName(expr.expression);
  return undefined;
}

const TEST_ROOT_NAMES = new Set(['describe', 'it', 'test']);

function collectTitleRanges(fileName: string, text: string): Range[] {
  const scriptKind = fileName.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind);
  const ranges: Range[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isEachTableCall = ts.isPropertyAccessExpression(callee) && callee.name.text === 'each';
      if (!isEachTableCall) {
        const root = rootCalleeName(callee);
        if (root !== undefined && TEST_ROOT_NAMES.has(root) && node.arguments.length > 0) {
          const titleArg = node.arguments[0];
          ranges.push({ pos: titleArg.getStart(sourceFile), end: titleArg.getEnd() });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return ranges;
}

function isTsAwareTestFile(relPath: string): boolean {
  return relPath.startsWith('tests/') && (relPath.endsWith('.ts') || relPath.endsWith('.mjs'));
}

interface FlaggedMatch {
  file: string;
  line: number;
  text: string;
}

function classifyAndFilter(relPath: string, text: string, raw: RawMatch[]): FlaggedMatch[] {
  const lineOf = makeLineFinder(text);
  if (raw.length === 0) return [];

  if (!isTsAwareTestFile(relPath)) {
    return raw.map((r) => ({ file: relPath, line: lineOf(r.index), text: r.text }));
  }

  const commentRanges = collectCommentRanges(text);
  const titleRanges = collectTitleRanges(relPath, text);
  const flagged: FlaggedMatch[] = [];
  for (const r of raw) {
    const inComment = withinAny(commentRanges, r.index);
    const inTitle = !inComment && withinAny(titleRanges, r.index);
    let fails: boolean;
    if (inComment || inTitle) {
      fails = true;
    } else if (r.kind === 'id') {
      fails = !isFixtureRangeId(r.idValue as number);
    } else {
      fails = false;
    }
    if (fails) flagged.push({ file: relPath, line: lineOf(r.index), text: r.text });
  }
  return flagged;
}

// ---------------------------------------------------------------------------
// File listing: git ls-files, outside wiki/, skipping a listed path missing on
// disk, never the allowlist or baseline files themselves.
// ---------------------------------------------------------------------------

type ListResult = { ok: true; files: string[] } | { ok: false; reason: 'GIT_ERROR' | 'EMPTY_FILE_LIST'; message: string };

function listScannableFiles(repoRoot: string, allowlistRelPath: string, baselineRelPath: string): ListResult {
  let output: string;
  try {
    output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  } catch (err) {
    return { ok: false, reason: 'GIT_ERROR', message: `git ls-files failed: ${(err as Error).message}` };
  }

  const excluded = new Set([allowlistRelPath, baselineRelPath]);
  const files = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((relPath) => relPath !== 'wiki' && !relPath.startsWith('wiki/'))
    .filter((relPath) => !excluded.has(relPath))
    .filter((relPath) => fs.existsSync(path.join(repoRoot, relPath)));

  if (files.length === 0) {
    return { ok: false, reason: 'EMPTY_FILE_LIST', message: 'git ls-files produced no scannable files outside wiki/' };
  }
  return { ok: true, files };
}

// ---------------------------------------------------------------------------
// Allowlist — permanent exemptions, by path + exact text + category
// ---------------------------------------------------------------------------

type AllowlistCategory = 'format-spec' | 'captured-output' | 'fixture-record' | 'wiki-address';

interface AllowlistEntry {
  path: string;
  text: string;
  category: AllowlistCategory;
}

function loadAllowlist(absPath: string): AllowlistEntry[] {
  if (!fs.existsSync(absPath)) return [];
  const raw = fs.readFileSync(absPath, 'utf8').trim();
  if (raw.length === 0) return [];
  return JSON.parse(raw) as AllowlistEntry[];
}

function loadBaseline(absPath: string): Record<string, number> {
  if (!fs.existsSync(absPath)) return {};
  const raw = fs.readFileSync(absPath, 'utf8').trim();
  if (raw.length === 0) return {};
  return JSON.parse(raw) as Record<string, number>;
}

function applyAllowlist(
  matchesByFile: Map<string, FlaggedMatch[]>,
  allowlist: AllowlistEntry[],
): { remaining: Map<string, FlaggedMatch[]>; staleEntries: AllowlistEntry[] } {
  const remaining = new Map<string, FlaggedMatch[]>();
  for (const [file, matches] of matchesByFile) remaining.set(file, [...matches]);

  const staleEntries: AllowlistEntry[] = [];
  for (const entry of allowlist) {
    const current = remaining.get(entry.path) ?? [];
    if (entry.category === 'captured-output' || entry.category === 'fixture-record') {
      if (current.length === 0) {
        staleEntries.push(entry);
        continue;
      }
      remaining.set(entry.path, []);
    } else {
      const matched = current.some((m) => m.text === entry.text);
      if (!matched) {
        staleEntries.push(entry);
        continue;
      }
      remaining.set(
        entry.path,
        current.filter((m) => m.text !== entry.text),
      );
    }
  }
  return { remaining, staleEntries };
}

// ---------------------------------------------------------------------------
// Baseline — a ratchet. shortcut: per-file counts let an old match move within
// a file unseen; removed when the sweep ends.
// ---------------------------------------------------------------------------

function checkBaseline(
  remaining: Map<string, FlaggedMatch[]>,
  baseline: Record<string, number>,
  repoRoot: string,
  scannedFiles: string[],
): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  const scanned = new Set(scannedFiles);

  for (const file of scannedFiles) {
    const matches = remaining.get(file) ?? [];
    const count = matches.length;
    const base = baseline[file];
    if (base === undefined) {
      if (count > 0) failures.push(...matches.map((m) => `${m.file}:${m.line}: ${m.text}`));
      continue;
    }
    if (count > base) {
      failures.push(...matches.map((m) => `${m.file}:${m.line}: ${m.text}`));
    } else if (count < base) {
      warnings.push(`${file}: now holds ${count} match(es), fewer than its baseline of ${base} — lower this file's baseline count.`);
    }
  }

  for (const file of Object.keys(baseline)) {
    if (scanned.has(file)) continue;
    if (!fs.existsSync(path.join(repoRoot, file))) {
      warnings.push(`${file}: baseline entry names a file that no longer exists — remove this baseline entry.`);
    }
  }

  return { failures, warnings };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

interface ScanOptions {
  repoRoot: string;
  manifestPath: string;
  allowlistPath: string;
  baselinePath: string;
}

type ScanResult =
  | {
      ok: true;
      data: { failures: string[]; warnings: string[]; staleAllowlistEntries: string[]; matchCounts: Record<string, number> };
    }
  | { ok: false; reason: 'GIT_ERROR' | 'EMPTY_FILE_LIST'; message: string };

function scanFiles(opts: ScanOptions, files: string[]): Map<string, FlaggedMatch[]> {
  const prefixes = loadPrefixes(path.join(opts.repoRoot, opts.manifestPath));
  const idPattern = buildIdPattern(prefixes);
  const matchesByFile = new Map<string, FlaggedMatch[]>();
  for (const relPath of files) {
    const absPath = path.join(opts.repoRoot, relPath);
    const text = fs.readFileSync(absPath, 'utf8');
    const raw = findRawMatches(text, idPattern);
    matchesByFile.set(relPath, raw.length === 0 ? [] : classifyAndFilter(relPath, text, raw));
  }
  return matchesByFile;
}

function scanRepo(opts: ScanOptions): ScanResult {
  const listed = listScannableFiles(opts.repoRoot, opts.allowlistPath, opts.baselinePath);
  if (!listed.ok) return listed;

  const allowlist = loadAllowlist(path.join(opts.repoRoot, opts.allowlistPath));
  const baseline = loadBaseline(path.join(opts.repoRoot, opts.baselinePath));

  const matchesByFile = scanFiles(opts, listed.files);
  const { remaining, staleEntries } = applyAllowlist(matchesByFile, allowlist);
  const { failures, warnings } = checkBaseline(remaining, baseline, opts.repoRoot, listed.files);

  const matchCounts: Record<string, number> = {};
  for (const [file, matches] of remaining) if (matches.length > 0) matchCounts[file] = matches.length;

  return {
    ok: true,
    data: {
      failures,
      warnings,
      staleAllowlistEntries: staleEntries.map((e) => `${e.path} :: ${e.text} (${e.category})`),
      matchCounts,
    },
  };
}

function generateBaselineCounts(opts: ScanOptions): Record<string, number> {
  const listed = listScannableFiles(opts.repoRoot, opts.allowlistPath, opts.baselinePath);
  if (!listed.ok) throw new Error(listed.message);
  const allowlist = loadAllowlist(path.join(opts.repoRoot, opts.allowlistPath));
  const matchesByFile = scanFiles(opts, listed.files);
  const { remaining } = applyAllowlist(matchesByFile, allowlist);
  const counts: Record<string, number> = {};
  for (const [file, matches] of remaining) if (matches.length > 0) counts[file] = matches.length;
  return counts;
}

if (process.env.REGEN_WIKI_LANGUAGE_BASELINE === '1') {
  const counts = generateBaselineCounts({
    repoRoot: KB_ROOT,
    manifestPath: MANIFEST_REL,
    allowlistPath: ALLOWLIST_REL,
    baselinePath: BASELINE_REL,
  });
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) sorted[key] = counts[key];
  fs.writeFileSync(path.join(KB_ROOT, BASELINE_REL), `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// Test fixture plumbing — temp git repos, cleaned up after each test
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-wiki-language-'));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  for (const args of [['init'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test User']]) {
    execFileSync('git', args, { cwd: dir });
  }
}

function commitAll(dir: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', message], { cwd: dir });
}

function writeFile(dir: string, relPath: string, content: string): void {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

const MINIMAL_MANIFEST = {
  types: {
    issue: { prefix: 'WK' },
    initiative: { prefix: 'IN' },
    decision: { prefix: 'DEC' },
    source: { prefix: 'SRC' },
    plan: { prefix: 'PLN' },
    value: { prefix: 'VAL' },
    area: {},
    handoff: { prefix: 'HO' },
  },
};

const REAL_PREFIXES = loadPrefixes(path.join(KB_ROOT, MANIFEST_REL));
const REAL_ID_PATTERN = buildIdPattern(REAL_PREFIXES);

/** Joins parts at run time so the resulting text never sits contiguous in this file's own source. */
function j(...parts: string[]): string {
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Item 2 — record ids and numbered section references
// ---------------------------------------------------------------------------

describe('record id pattern', () => {
  it('flags a manifest prefix, a hyphen and digits', () => {
    const text = `see ${j('H', 'O-', '0501')} for context`;
    expect(classifyAndFilter('docs/example.md', text, findRawMatches(text, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('does not flag the area type, which has no prefix and uses slug ids', () => {
    const text = `see ${j('AREA', '-', '0501')} for context`;
    expect(classifyAndFilter('docs/example.md', text, findRawMatches(text, REAL_ID_PATTERN))).toHaveLength(0);
  });

  it("takes the manifest as a parameter: a manifest with one extra type flags that type's prefix", () => {
    const dir = makeTempDir();
    const extended = JSON.parse(JSON.stringify(MINIMAL_MANIFEST));
    extended.types.widget = { prefix: 'ZED' };
    writeFile(dir, 'manifest.json', JSON.stringify(extended));
    const prefixes = loadPrefixes(path.join(dir, 'manifest.json'));
    const idPattern = buildIdPattern(prefixes);

    const extraText = `see ${j('ZE', 'D-', '0501')}`;
    const hoText = `see ${j('H', 'O-', '0501')}`;
    const areaText = `see ${j('AREA', '-', '0501')}`;

    expect(classifyAndFilter('docs/example.md', extraText, findRawMatches(extraText, idPattern))).toHaveLength(1);
    expect(classifyAndFilter('docs/example.md', hoText, findRawMatches(hoText, idPattern))).toHaveLength(1);
    expect(classifyAndFilter('docs/example.md', areaText, findRawMatches(areaText, idPattern))).toHaveLength(0);
  });
});

describe('numbered section references', () => {
  const mustFlag: string[] = [
    j('Resolutions', ' row', ' 17'),
    j('Resolutions', ' rows', ' 2-3'),
    j('Rulings', ' row', ' 4'),
    j('Hardening', ' row', ' 3'),
    j('Scope', ' point', ' 2'),
    j('ruling', ' 3'),
    j('D2', ' ruling', ' 2'),
    j('Specification', ' 4'),
    j('Point', ' 1', ':'),
    j('Point', ' 2', ' /'),
    j('slice', ' s3'),
    j('Slice', ' 2'),
  ];

  for (const [i, sample] of mustFlag.entries()) {
    it(`flags must-flag example ${i + 1}`, () => {
      expect(classifyAndFilter('docs/example.md', sample, findRawMatches(sample, REAL_ID_PATTERN))).not.toHaveLength(0);
    });
  }

  const mustNotFlag: string[] = [
    'Hardening row "${row.num}"',
    'Resolutions row "${row.num}"',
    'WK-####',
    'HO-XXXX',
    'WK-NNNN',
    '### Slice <id>',
    'the Resolutions table',
    'cold check',
    'a slice of the pipeline',
    'the row above',
  ];

  for (const [i, sample] of mustNotFlag.entries()) {
    it(`does not flag must-not-flag example ${i + 1}`, () => {
      expect(classifyAndFilter('docs/example.md', sample, findRawMatches(sample, REAL_ID_PATTERN))).toHaveLength(0);
    });
  }
});

// ---------------------------------------------------------------------------
// Item 3 — tests/*.ts and tests/*.mjs: comments, test titles, fixture ranges
// ---------------------------------------------------------------------------

describe('tests/*.ts and tests/*.mjs scanning', () => {
  it('a fixture-range id in ordinary code passes', () => {
    const source = `const sample = '${j('W', 'K-', '0050')}';\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(0);
  });

  it('an id numbered 100-8999 in ordinary code fails', () => {
    const source = `const sample = '${j('W', 'K-', '4821')}';\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('a fixture-range id inside a comment fails, whatever its number', () => {
    const source = `// see ${j('W', 'K-', '0050')} for context\nconst x = 1;\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('a section reference inside a comment fails', () => {
    const source = `// ${j('Resolutions', ' row', ' 17')}\nconst x = 1;\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('a section reference inside a string in code is fixture data and passes', () => {
    const source = `const x = '${j('Resolutions', ' row', ' 17')}';\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(0);
  });

  it('a string holding "//" is not treated as a comment: a fixture-range id after it passes', () => {
    const source = `const url = 'https://x ${j('/', '/')} ${j('W', 'K-', '0050')}';\n`;
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(0);
  });

  it('a fixture-range id in a describe title fails: the title context overrides the fixture exemption', () => {
    const source = `describe('${j('W', 'K-', '0050')}', () => {});\n`;
    const matches = classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN));
    expect(matches).toHaveLength(1);
  });

  it('a test title written as a template literal that holds an id fails', () => {
    const source = "it(`fixes " + j('W', 'K-', '0050') + "`, () => {});\n";
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('describe.each(...)(title, fn) still finds the title and still ignores the data-table call', () => {
    const source =
      "describe.each([1, 2])('case %s " + j('W', 'K-', '0050') + "', () => {});\n";
    const matches = classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN));
    expect(matches).toHaveLength(1);
  });

  it('it.skip(title, fn) finds the title', () => {
    const source = "it.skip('case " + j('W', 'K-', '0050') + "', () => {});\n";
    expect(classifyAndFilter('tests/sample.test.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('any other file under tests/ (not .ts or .mjs) flags every id, even a fixture-range one', () => {
    const source = `{"note": "${j('W', 'K-', '0050')}"}`;
    expect(classifyAndFilter('tests/fixtures/example.json', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });

  it('a file outside tests/ always flags every id, even a fixture-range one', () => {
    const source = `const sample = '${j('W', 'K-', '0050')}';\n`;
    expect(classifyAndFilter('packages/example/src/x.ts', source, findRawMatches(source, REAL_ID_PATTERN))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Allowlist mechanics
// ---------------------------------------------------------------------------

describe('allowlist', () => {
  it('a format-spec entry exempts one exact matched text, leaving other matches in the same file counted', () => {
    const exemptedId = j('W', 'K-', '####');
    const realMatchText = j('W', 'K-', '4821');
    const matchesByFile = new Map<string, FlaggedMatch[]>([
      ['docs/example.md', [
        { file: 'docs/example.md', line: 1, text: exemptedId },
        { file: 'docs/example.md', line: 2, text: realMatchText },
      ]],
    ]);
    const allowlist: AllowlistEntry[] = [{ path: 'docs/example.md', text: exemptedId, category: 'format-spec' }];
    const { remaining, staleEntries } = applyAllowlist(matchesByFile, allowlist);
    expect(staleEntries).toEqual([]);
    expect(remaining.get('docs/example.md')).toEqual([{ file: 'docs/example.md', line: 2, text: realMatchText }]);
  });

  it('an entry that matches nothing fails, naming the entry', () => {
    const matchesByFile = new Map<string, FlaggedMatch[]>([['docs/example.md', []]]);
    const allowlist: AllowlistEntry[] = [{ path: 'docs/example.md', text: 'nope', category: 'wiki-address' }];
    const { staleEntries } = applyAllowlist(matchesByFile, allowlist);
    expect(staleEntries).toEqual(allowlist);
  });

  it('a captured-output entry exempts a whole file', () => {
    const matchesByFile = new Map<string, FlaggedMatch[]>([
      ['tests/fixtures/capture.txt', [{ file: 'tests/fixtures/capture.txt', line: 1, text: 'anything' }]],
    ]);
    const allowlist: AllowlistEntry[] = [{ path: 'tests/fixtures/capture.txt', text: '*', category: 'captured-output' }];
    const { remaining, staleEntries } = applyAllowlist(matchesByFile, allowlist);
    expect(staleEntries).toEqual([]);
    expect(remaining.get('tests/fixtures/capture.txt')).toEqual([]);
  });

  it('a fixture-record entry exempts a whole file', () => {
    const matchesByFile = new Map<string, FlaggedMatch[]>([
      ['tests/fixtures/record.md', [{ file: 'tests/fixtures/record.md', line: 1, text: 'anything' }]],
    ]);
    const allowlist: AllowlistEntry[] = [{ path: 'tests/fixtures/record.md', text: '*', category: 'fixture-record' }];
    const { remaining, staleEntries } = applyAllowlist(matchesByFile, allowlist);
    expect(staleEntries).toEqual([]);
    expect(remaining.get('tests/fixtures/record.md')).toEqual([]);
  });

  it('a whole-file entry naming a file with no matches fails as stale', () => {
    const matchesByFile = new Map<string, FlaggedMatch[]>([['tests/fixtures/record.md', []]]);
    const allowlist: AllowlistEntry[] = [{ path: 'tests/fixtures/record.md', text: '*', category: 'fixture-record' }];
    const { staleEntries } = applyAllowlist(matchesByFile, allowlist);
    expect(staleEntries).toEqual(allowlist);
  });
});

// ---------------------------------------------------------------------------
// Baseline mechanics
// ---------------------------------------------------------------------------

describe('baseline ratchet', () => {
  const scannedFiles = ['a.ts', 'b.ts', 'c.ts'];

  it('a file above its baseline count fails, listing every match', () => {
    const remaining = new Map<string, FlaggedMatch[]>([
      ['a.ts', [
        { file: 'a.ts', line: 1, text: 'one' },
        { file: 'a.ts', line: 2, text: 'two' },
      ]],
      ['b.ts', []],
      ['c.ts', []],
    ]);
    const { failures, warnings } = checkBaseline(remaining, { 'a.ts': 1 }, KB_ROOT, scannedFiles);
    expect(failures).toEqual(['a.ts:1: one', 'a.ts:2: two']);
    expect(warnings).toEqual([]);
  });

  it('a file below its baseline count passes and warns, naming the file', () => {
    const remaining = new Map<string, FlaggedMatch[]>([
      ['a.ts', [{ file: 'a.ts', line: 1, text: 'one' }]],
      ['b.ts', []],
      ['c.ts', []],
    ]);
    const { failures, warnings } = checkBaseline(remaining, { 'a.ts': 3 }, KB_ROOT, scannedFiles);
    expect(failures).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('a.ts');
  });

  it('a baseline entry for a file that no longer exists passes with a warning', () => {
    const remaining = new Map<string, FlaggedMatch[]>([
      ['a.ts', []],
      ['b.ts', []],
      ['c.ts', []],
    ]);
    const { failures, warnings } = checkBaseline(remaining, { 'does-not-exist.ts': 2 }, KB_ROOT, scannedFiles);
    expect(failures).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('does-not-exist.ts');
  });

  it('a file with no baseline entry and any match fails', () => {
    const remaining = new Map<string, FlaggedMatch[]>([
      ['a.ts', [{ file: 'a.ts', line: 5, text: 'one' }]],
      ['b.ts', []],
      ['c.ts', []],
    ]);
    const { failures } = checkBaseline(remaining, {}, KB_ROOT, scannedFiles);
    expect(failures).toEqual(['a.ts:5: one']);
  });
});

// ---------------------------------------------------------------------------
// File listing: git, wiki/ exclusion, missing paths, the two json files, NUL bytes
// ---------------------------------------------------------------------------

describe('file listing', () => {
  it('fails on a git error', () => {
    const dir = makeTempDir();
    const result = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('GIT_ERROR');
  });

  it('fails on an empty file list', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFile(dir, 'wiki/issues/placeholder.md', 'placeholder');
    commitAll(dir, 'seed wiki only');
    const result = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('EMPTY_FILE_LIST');
  });

  it('skips a listed path that is missing on disk, without erroring', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFile(dir, 'present.txt', 'present');
    writeFile(dir, 'gone.txt', 'gone');
    commitAll(dir, 'seed two files');
    fs.rmSync(path.join(dir, 'gone.txt'));
    const result = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toContain('present.txt');
    expect(result.files).not.toContain('gone.txt');
  });

  it('excludes files under wiki/', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFile(dir, 'present.txt', 'present');
    writeFile(dir, 'wiki/issues/placeholder.md', 'placeholder');
    commitAll(dir, 'seed');
    const result = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toEqual(['present.txt']);
  });

  it('never scans the allowlist or baseline files themselves', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFile(dir, 'present.txt', 'present');
    writeFile(dir, ALLOWLIST_REL, '[]');
    writeFile(dir, BASELINE_REL, '{}');
    commitAll(dir, 'seed');
    const result = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toEqual(['present.txt']);
  });

  it('scans a file holding a NUL byte like any other', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFile(dir, MANIFEST_REL, fs.readFileSync(path.join(KB_ROOT, MANIFEST_REL), 'utf8'));
    const nulContent = `before\x00after ${j('W', 'K-', '4821')}\n`;
    fs.writeFileSync(path.join(dir, 'nul.txt'), nulContent, 'utf8');
    commitAll(dir, 'seed nul file');
    const listed = listScannableFiles(dir, ALLOWLIST_REL, BASELINE_REL);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const matchesByFile = scanFiles(
      { repoRoot: dir, manifestPath: MANIFEST_REL, allowlistPath: ALLOWLIST_REL, baselinePath: BASELINE_REL },
      listed.files,
    );
    expect(matchesByFile.get('nul.txt')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The real, whole-repo check
// ---------------------------------------------------------------------------

describe('the whole-repo check', () => {
  it(
    'passes on the tree outside wiki/, against the real manifest, allowlist and baseline',
    () => {
      const result = scanRepo({
        repoRoot: KB_ROOT,
        manifestPath: MANIFEST_REL,
        allowlistPath: ALLOWLIST_REL,
        baselinePath: BASELINE_REL,
      });
      if (!result.ok) {
        throw new Error(result.message);
      }
      for (const warning of result.data.warnings) {
        console.warn(warning);
      }
      expect(result.data.staleAllowlistEntries).toEqual([]);
      expect(result.data.failures).toEqual([]);
    },
    30000,
  );
});
