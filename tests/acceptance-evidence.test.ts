/**
 * Acceptance-item test evidence: the `Check: test `<path>` "<name>"` clause parser,
 * the JUnit report check against the golden capture, `createHandoff`'s authoring-time refusal,
 * and host validation's `{junit_report}` placeholder handling in a real jail.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrap } from '@kb/wiki-core';

import {
  classifyAcceptanceEntry,
  evaluateAcceptanceEntries,
  lastNamePart,
  matchTestcases,
  parseAcceptanceClause,
  parseJUnitReport,
} from '../packages/dispatch-core/src/acceptance-evidence.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { runHostValidation } from '../packages/dispatch-core/src/host-validation.js';
import { loadValidationRegistry } from '../packages/dispatch-core/src/repo-config.js';
import { SLICE_ID, writeSliceWorkItem } from './helpers/slice-fixture.js';

// ---------------------------------------------------------------------------
// parseAcceptanceClause
// ---------------------------------------------------------------------------

describe('parseAcceptanceClause', () => {
  it('parses one entry', () => {
    const result = parseAcceptanceClause('Does the thing. Check: test `tests/foo.test.ts` "does the thing"');
    expect(result).toEqual({ ok: true, data: [{ path: 'tests/foo.test.ts', name: 'does the thing' }] });
  });

  it('parses two entries', () => {
    const result = parseAcceptanceClause('Does X and Y. Check: test `a.test.ts` "does x"; test `b.test.ts` "does y".');
    expect(result).toEqual({
      ok: true,
      data: [
        { path: 'a.test.ts', name: 'does x' },
        { path: 'b.test.ts', name: 'does y' },
      ],
    });
  });

  it('parses a name that is a last part (no " > " describe chain)', () => {
    const result = parseAcceptanceClause('Check: test `a.test.ts` "a bare title"');
    expect(result).toEqual({ ok: true, data: [{ path: 'a.test.ts', name: 'a bare title' }] });
  });

  it('parses an item wrapped over several lines, joined to single spaces', () => {
    const result = parseAcceptanceClause('Does the thing.\n      Check: test `a.test.ts`\n      "n1".');
    expect(result).toEqual({ ok: true, data: [{ path: 'a.test.ts', name: 'n1' }] });
  });

  it('reads a prose check as naming no test evidence', () => {
    expect(parseAcceptanceClause('Check: a test in `npm test`')).toEqual({ ok: true, data: null });
    expect(parseAcceptanceClause('Check: a live proof in test_kb')).toEqual({ ok: true, data: null });
  });

  it.each([
    ['no closing quote', 'Check: test `a.ts` "n1'],
    ['no backticks on a later entry', 'Check: test `a.ts` "n1"; test b.ts "n2"'],
    ['a quote in the name', 'Check: test `a.ts` "n1\\"2"'],
    ['a backslash in the name', 'Check: test `a.ts` "n1\\\\2"'],
    ['text after the clause', 'Check: test `a.ts` "n1" and more'],
  ])('refuses a malformed clause: %s', (_label, item) => {
    const result = parseAcceptanceClause(item);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('does not match the form');
  });

  it.each([
    ['an absolute path', 'Check: test `/abs/a.ts` "n1"'],
    ['a ".." path segment', 'Check: test `tests/../a.ts` "n1"'],
    ['a ".git" path segment', 'Check: test `.git/a.ts` "n1"'],
  ])('refuses a bad path: %s', (_label, item) => {
    const result = parseAcceptanceClause(item);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
  });
});

// ---------------------------------------------------------------------------
// The golden capture check (tests/fixtures/junit/vitest-report.xml)
// ---------------------------------------------------------------------------

describe('the check against the golden vitest capture', () => {
  const PATH = 'tests/fixtures/junit/sample.fixture.ts';
  let xml: string;

  beforeEach(async () => {
    xml = await readFile(join(__dirname, 'fixtures', 'junit', 'vitest-report.xml'), 'utf8');
  });

  function classify(name: string, inTree = true) {
    const cases = parseJUnitReport(xml);
    expect(cases).not.toBeNull();
    return classifyAcceptanceEntry(inTree, matchTestcases(cases!, PATH, name));
  }

  it('gives pass for a passing test, decoding its entities', () => {
    expect(classify('parses a & b < c')).toBe('pass');
  });

  it('gives failing for a failing test', () => {
    expect(classify('fails on purpose')).toBe('failing');
  });

  it('gives skipped for a skipped test', () => {
    expect(classify('is skipped on purpose')).toBe('skipped');
  });

  it('gives missing for a name the report does not hold', () => {
    expect(classify('no such test')).toBe('missing');
  });

  it('matches the nested test by its last part', () => {
    expect(classify('passes inside a nested describe')).toBe('pass');
  });

  it('matches the nested test by its full name', () => {
    expect(classify('a nested group > passes inside a nested describe')).toBe('pass');
  });

  it('gives missing when in_tree is false, even though the report shows a pass', () => {
    expect(classify('parses a & b < c', false)).toBe('missing');
  });

  // Pins the rule that a named title must be written literally:
  // a report naming the runner's expanded `it.each` title is `missing` because the delivered file
  // never holds that expanded text, only the literal template.
  it('gives missing for a non-literal (it.each-expanded) title, though the report shows it passed', async () => {
    const reportXml = [
      '<?xml version="1.0"?><testsuites><testsuite>',
      '<testcase classname="tests/each.fixture.ts" name="adds 1 and 2"></testcase>',
      '</testsuite></testsuites>',
    ].join('');
    const cases = parseJUnitReport(reportXml)!;
    const deliveredText = "it.each([[1, 2]])('adds %i and %i', (a, b) => { expect(a + b).toBe(a + b); });\n";
    const entries = await evaluateAcceptanceEntries({
      entries: [{ path: 'tests/each.fixture.ts', name: 'adds 1 and 2', handoffs: ['HO-9451'] }],
      report: 'read',
      testcases: cases,
      readDeliveredFile: async (p: string) => (p === 'tests/each.fixture.ts' ? deliveredText : null),
    });
    expect(entries).toEqual([
      { path: 'tests/each.fixture.ts', name: 'adds 1 and 2', handoffs: ['HO-9451'], in_tree: false, result: 'missing' },
    ]);
  });
});

describe('lastNamePart', () => {
  it('returns the text after the last " > " separator, or the whole name when it has none', () => {
    expect(lastNamePart('a > b > c')).toBe('c');
    expect(lastNamePart('bare')).toBe('bare');
  });
});

// ---------------------------------------------------------------------------
// createHandoff refuses a malformed clause, with no handoff file written
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

describe('createHandoff refuses a malformed test-evidence clause', () => {
  const WK_ID = 'WK-9451';
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-acceptance-evidence-'));
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export {};\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses BAD_RECORD and writes no handoff file', async () => {
    await writeSliceWorkItem(repo, WK_ID, {
      write_scope: ['src/a.ts'],
      acceptance: ['Does the thing. Check: test `src/a.ts` "n1" trailing text after the clause'],
    });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'work item');

    const before = await readdir(join(repo, 'wiki', 'handoffs')).catch(() => []);
    const result = await createHandoff({ dir: repo, work_item: WK_ID, slice: SLICE_ID });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    const after = await readdir(join(repo, 'wiki', 'handoffs')).catch(() => []);
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Jail-dependent: host validation's {junit_report} placeholder, in a real bwrap jail.
// Skips in the worker's jail; proved only under the host's own validation run.
// ---------------------------------------------------------------------------

function probeBwrapFunctional(): boolean {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const BWRAP_FUNCTIONAL = probeBwrapFunctional();
if (!BWRAP_FUNCTIONAL) {
  console.warn('SKIPPED: "acceptance evidence" requires a working bwrap (`bwrap --ro-bind / / true` failed).');
}

describe.skipIf(!BWRAP_FUNCTIONAL)('host validation acceptance evidence — real bwrap', () => {
  const WK_ID = 'WK-9452';
  const TEST_PATH = 'tests/wk9452_sample.fixture.ts';
  const TEST_NAME = 'a pinned behavior';
  let repo: string;

  /** Writes the JUnit report a registered command "ran" by writing it directly into {junit_report}. */
  function writeReportScript(xml: string): string {
    const escaped = xml.replace(/'/g, `'\\''`);
    return `mkdir -p "$(dirname "$1")"\nprintf '%s' '${escaped}' > "$1"\n`;
  }

  function passingReportXml(): string {
    return `<?xml version="1.0"?><testsuites><testsuite><testcase classname="${TEST_PATH}" name="${TEST_NAME}"></testcase></testsuite></testsuites>`;
  }

  async function setupRepoAndDeliver(acceptance: string[]): Promise<{ hoId: string; deliverySha: string }> {
    await mkdir(join(repo, 'wiki', '.dispatch'), { recursive: true });
    const boot = await bootstrap({ dir: repo, repo: 'test/repo' });
    if (!boot.ok) throw new Error(boot.message);
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    await writeSliceWorkItem(repo, WK_ID, { write_scope: [`${TEST_PATH.split('/')[0]}/`], acceptance });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'work item');

    const created = await createHandoff({ dir: repo, work_item: WK_ID, slice: SLICE_ID });
    if (!created.ok) throw new Error(created.message);
    const hoId = created.data.handoffId;
    await writeFile(join(repo, 'wiki', 'handoffs', `${hoId}.response.md`), `---\nhandoff_id: ${hoId}\n---\n\nDone.\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'implement delivered');

    const base = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(repo, 'checkout', '-q', '-b', `dispatch/${WK_ID}`);
    await mkdir(join(repo, 'tests'), { recursive: true });
    await writeFile(join(repo, TEST_PATH), `it('${TEST_NAME}', () => {});\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `dispatch: ${hoId}`);
    const deliverySha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', base);
    return { hoId, deliverySha };
  }

  function runValidation(hoId: string, deliverySha: string, registry: Awaited<ReturnType<typeof loadValidationRegistry>>['data']) {
    return runHostValidation({
      dir: repo,
      handoffId: hoId,
      runId: 'RUN-00000000-0000-4000-8000-000000000002',
      deliveryBranch: `dispatch/${WK_ID}`,
      deliverySha,
      registry: registry ?? null,
    });
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-acceptance-evidence-jail-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('gives met for a named test the report shows passing', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const result = await runValidation(hoId, deliverySha, {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', writeReportScript(passingReportXml()), '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({
      report: 'read',
      outcome: 'met',
      entries: [{ path: TEST_PATH, name: TEST_NAME, in_tree: true, result: 'pass' }],
    });
  });

  it('gives unmet with missing for a named test absent from the report', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const otherReport = `<?xml version="1.0"?><testsuites><testsuite><testcase classname="other.ts" name="unrelated"></testcase></testsuite></testsuites>`;
    const result = await runValidation(hoId, deliverySha, {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', writeReportScript(otherReport), '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({ report: 'read', outcome: 'unmet', entries: [{ result: 'missing' }] });
  });

  it('gives unmet with absent for a command that exits 0 and writes nothing', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const result = await runValidation(hoId, deliverySha, {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', 'echo ok', '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({ report: 'absent', outcome: 'unmet', entries: [{ result: 'not_checked' }] });
  });

  it('gives unreadable for a command that makes .kb-junit a symbolic link', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const result = await runValidation(hoId, deliverySha, {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', 'ln -s /tmp .kb-junit', '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({ report: 'unreadable', outcome: 'unmet', entries: [{ result: 'not_checked' }] });
  });

  it('gives not_run/not_checked for a timed-out placeholder command', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const result = await runValidation(hoId, deliverySha, {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', 'sleep 5', '--', '{junit_report}'], timeout_ms: 500 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({ report: 'not_run', outcome: 'not_checked', entries: [{ result: 'not_checked' }] });
  }, 15_000);

  it('gives not_run/not_checked when a failed setup keeps the placeholder command from starting', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver([`Check: test \`${TEST_PATH}\` "${TEST_NAME}"`]);
    const result = await runValidation(hoId, deliverySha, {
      setup: { argv: ['bash', '-c', 'exit 1'], timeout_ms: 30_000 },
      commands: [{ name: 'test', argv: ['bash', '-c', writeReportScript(passingReportXml()), '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toMatchObject({ report: 'not_run', outcome: 'not_checked', entries: [{ result: 'not_checked' }] });
  });

  it('writes no acceptance_evidence for a chain that names no test, with the same setup/command results as a run with no placeholder', async () => {
    const { hoId, deliverySha } = await setupRepoAndDeliver(['The thing works, proven by a live read.']);
    const withPlaceholder = {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', writeReportScript(passingReportXml()), '--', '{junit_report}'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    };
    const withoutPlaceholder = {
      setup: null,
      commands: [{ name: 'test', argv: ['bash', '-c', 'echo ok'], timeout_ms: 30_000 }],
      env: {},
      runtime_paths: [],
      data_mounts: [],
    };
    const result = await runValidation(hoId, deliverySha, withPlaceholder);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.acceptance_evidence).toBeUndefined();
    expect(result.data.outcome).toBe('pass');

    const resultNoPlaceholder = await runValidation(`${hoId}-cmp`, deliverySha, withoutPlaceholder);
    expect(resultNoPlaceholder.ok).toBe(true);
  });
});
