/**
 * Acceptance-item test evidence: the `Check: test `<path>` "<name>"` clause parser,
 * the JUnit report check against the golden capture, `createHandoff`'s authoring-time refusal,
 * and host validation's `{junit_report}` placeholder handling in a real jail.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { bootstrap } from '@kb/wiki-core';

import {
  classifyAcceptanceEntry,
  computeAcceptanceOutcome,
  evaluateAcceptanceEntries,
  lastNamePart,
  matchTestcases,
  parseAcceptanceClause,
  parseJUnitReport,
} from '../packages/dispatch-core/src/acceptance-evidence.js';
import { ACCEPTANCE_TEST_FORM_PARAGRAPH, assemblePrompt } from '../packages/dispatch-core/src/assemble.js';
import { createHandoff } from '../packages/dispatch-core/src/create-handoff.js';
import { deriveReview } from '../packages/dispatch-core/src/derive-review.js';
import { ok as dispatchOk } from '../packages/dispatch-core/src/errors.js';
import { parseHandoffContent } from '../packages/dispatch-core/src/ho.js';
import {
  checkAcceptanceEvidenceGate,
  evidenceUnmetRefusal,
  readValidationEvidence,
  runHostValidation,
  type EvidenceUnmetGate,
} from '../packages/dispatch-core/src/host-validation.js';
import { mergeDelivery, type MergeOverride } from '../packages/dispatch-core/src/merge-delivery.js';
import { runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import { reopenChainEnd } from '../packages/dispatch-core/src/reopen-delivery.js';
import { loadValidationRegistry, validationRegistryFingerprint, type ValidationRegistry } from '../packages/dispatch-core/src/repo-config.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import { SLICE_ID, writeSliceWorkItem } from './helpers/slice-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const execFile = promisify(execFileCallback);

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
      {
        path: 'tests/each.fixture.ts',
        name: 'adds 1 and 2',
        handoffs: ['HO-9451'],
        in_tree: false,
        result: 'missing',
        attribution: 'file',
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Matching by name: a report whose testcases name no file at all (Node's
// built-in runner's `--test-reporter=junit`, `classname="test"`, no `file`).
// ---------------------------------------------------------------------------

describe('matching by name (a report with no file per testcase)', () => {
  const PATH = 'tests/fixtures/node-chunk.fixture.ts';
  let xml: string;

  beforeEach(async () => {
    xml = await readFile(join(__dirname, 'fixtures', 'junit', 'node-test-report.xml'), 'utf8');
  });

  async function evaluate(name: string, inTree = true) {
    const cases = parseJUnitReport(xml);
    expect(cases).not.toBeNull();
    const [entry] = await evaluateAcceptanceEntries({
      entries: [{ path: PATH, name, handoffs: ['HO-0001'] }],
      report: 'read',
      testcases: cases!,
      readDeliveredFile: async () => (inTree ? `it('${name}', () => {});\n` : null),
    });
    return entry!;
  }

  it('gives pass with attribution "name" for a unique name', async () => {
    const entry = await evaluate('chunk: empty array yields empty result');
    expect(entry.result).toBe('pass');
    expect(entry.attribution).toBe('name');
  });

  it('gives ambiguous for a name the report holds twice', async () => {
    const entry = await evaluate('throws TypeError when text is not a string');
    expect(entry.result).toBe('ambiguous');
    expect(entry.attribution).toBe('name');
  });

  it('gives ambiguous for a last-name-part shared by two differently-named testcases', async () => {
    const reportXml = [
      '<?xml version="1.0" encoding="utf-8"?><testsuites>',
      '<testcase name="suite A &gt; saves" time="0.001" classname="test"/>',
      '<testcase name="suite B &gt; saves" time="0.001" classname="test"/>',
      '</testsuites>',
    ].join('');
    const cases = parseJUnitReport(reportXml)!;
    const entries = await evaluateAcceptanceEntries({
      entries: [{ path: PATH, name: 'saves', handoffs: ['HO-0001'] }],
      report: 'read',
      testcases: cases,
      readDeliveredFile: async () => "it('saves', () => {});\n",
    });
    expect(entries).toEqual([
      { path: PATH, name: 'saves', handoffs: ['HO-0001'], in_tree: true, result: 'ambiguous', attribution: 'name' },
    ]);
  });

  it('gives missing with attribution "name" for a name no testcase holds', async () => {
    const entry = await evaluate('chunk: no such test');
    expect(entry.result).toBe('missing');
    expect(entry.attribution).toBe('name');
  });

  it('still gives attribution "file" on the golden vitest capture (which names its file via classname)', async () => {
    const vitestXml = await readFile(join(__dirname, 'fixtures', 'junit', 'vitest-report.xml'), 'utf8');
    const cases = parseJUnitReport(vitestXml)!;
    const entries = await evaluateAcceptanceEntries({
      entries: [{ path: 'tests/fixtures/junit/sample.fixture.ts', name: 'parses a & b < c', handoffs: ['HO-0001'] }],
      report: 'read',
      testcases: cases,
      readDeliveredFile: async () => "it('parses a & b < c', () => {});\n",
    });
    expect(entries).toEqual([
      {
        path: 'tests/fixtures/junit/sample.fixture.ts',
        name: 'parses a & b < c',
        handoffs: ['HO-0001'],
        in_tree: true,
        result: 'pass',
        attribution: 'file',
      },
    ]);
  });

  it('an ambiguous entry makes the outcome unmet; the same entry set with it changed to pass gives met', async () => {
    const entry = await evaluate('throws TypeError when text is not a string');
    expect(entry.result).toBe('ambiguous');
    expect(computeAcceptanceOutcome('read', [entry])).toBe('unmet');
    expect(computeAcceptanceOutcome('read', [{ ...entry, result: 'pass' }])).toBe('met');
  });
});

describe('lastNamePart', () => {
  it('returns the text after the last " > " separator, or the whole name when it has none', () => {
    expect(lastNamePart('a > b > c')).toBe('c');
    expect(lastNamePart('bare')).toBe('bare');
  });
});

// ---------------------------------------------------------------------------
// checkAcceptanceEvidenceGate / evidenceUnmetRefusal: the one rule the next
// slice, the review and the merge each run on a delivery's own evidence.
// ---------------------------------------------------------------------------

describe('checkAcceptanceEvidenceGate', () => {
  const metEntry = { path: 'a.test.ts', name: 'n', handoffs: ['HO-0001'], in_tree: true, result: 'pass' as const };
  const unmetEntry = { path: 'a.test.ts', name: 'n', handoffs: ['HO-0001'], in_tree: true, result: 'failing' as const };

  it('returns null when the field is absent', () => {
    expect(checkAcceptanceEvidenceGate({ outcome: 'pass' }, new Set(['HO-0001']))).toBeNull();
  });

  it('returns null when outcome is met', () => {
    const evidence = { outcome: 'pass' as const, acceptance_evidence: { report: 'read' as const, outcome: 'met' as const, entries: [metEntry] } };
    expect(checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']))).toBeNull();
  });

  it('returns null when outcome is not_checked, even though every entry is not_checked', () => {
    const evidence = {
      outcome: 'fail' as const,
      acceptance_evidence: {
        report: 'not_run' as const,
        outcome: 'not_checked' as const,
        entries: [{ ...unmetEntry, result: 'not_checked' as const }],
      },
    };
    expect(checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']))).toBeNull();
  });

  it('case (a): a read report with an unmet entry in scope refuses, reportUnreadable false', () => {
    const evidence = { outcome: 'pass' as const, acceptance_evidence: { report: 'read' as const, outcome: 'unmet' as const, entries: [unmetEntry] } };
    const gate = checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']));
    expect(gate).toEqual({ entries: [unmetEntry], reportUnreadable: false });
  });

  it('case (a) fires even on a red run (evidence.outcome fail), unlike case (b)', () => {
    const evidence = { outcome: 'fail' as const, acceptance_evidence: { report: 'read' as const, outcome: 'unmet' as const, entries: [unmetEntry] } };
    expect(checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']))).not.toBeNull();
  });

  it('returns null when the unmet entry is out of scope (named by a different handoff)', () => {
    const evidence = { outcome: 'pass' as const, acceptance_evidence: { report: 'read' as const, outcome: 'unmet' as const, entries: [unmetEntry] } };
    expect(checkAcceptanceEvidenceGate(evidence, new Set(['HO-9999']))).toBeNull();
  });

  it('case (b): an unreadable report after a passing command refuses, reportUnreadable true', () => {
    const notChecked = { ...unmetEntry, result: 'not_checked' as const };
    const evidence = { outcome: 'pass' as const, acceptance_evidence: { report: 'absent' as const, outcome: 'unmet' as const, entries: [notChecked] } };
    const gate = checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']));
    expect(gate).toEqual({ entries: [notChecked], reportUnreadable: true });
  });

  it('case (b): returns null when the command itself failed (the existing head_not_green path answers)', () => {
    const notChecked = { ...unmetEntry, result: 'not_checked' as const };
    const evidence = { outcome: 'fail' as const, acceptance_evidence: { report: 'absent' as const, outcome: 'unmet' as const, entries: [notChecked] } };
    expect(checkAcceptanceEvidenceGate(evidence, new Set(['HO-0001']))).toBeNull();
  });
});

describe('evidenceUnmetRefusal', () => {
  it('case (a) names the entry and the resume next step', () => {
    const gate: EvidenceUnmetGate = {
      entries: [{ path: 'a.test.ts', name: 'n', handoffs: ['HO-0001'], in_tree: true, result: 'failing' }],
      reportUnreadable: false,
    };
    const text = evidenceUnmetRefusal(gate, { slice: 's2', workItem: 'WK-0001' });
    expect(text).toContain('a.test.ts');
    expect(text).toContain('"n"');
    expect(text).toContain('failing');
    expect(text).toContain('HO-0001');
    expect(text).toContain('dispatch slice s2 of WK-0001 again with resume: true');
    expect(text).toContain('scope_insufficient');
  });

  it('case (b) names the operator instead of a resume', () => {
    const gate: EvidenceUnmetGate = {
      entries: [{ path: 'a.test.ts', name: 'n', handoffs: ['HO-0001'], in_tree: false, result: 'not_checked' }],
      reportUnreadable: true,
    };
    const text = evidenceUnmetRefusal(gate, { slice: 's2', workItem: 'WK-0001' });
    expect(text).toContain('report to the operator');
    expect(text).not.toContain('resume: true');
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

  function runValidation(hoId: string, deliverySha: string, registry: ValidationRegistry | null) {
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

// ---------------------------------------------------------------------------
// The evidence-unmet gate: the one rule the next slice, the review and the
// merge each run on a delivery's own evidence, with their own scope of
// handoff ids. Chains are built by hand, as tests/kept-work.test.ts builds
// them; evidence files are written directly rather than produced by a real
// validation run (no jail, no bwrap, pure logic throughout).
// ---------------------------------------------------------------------------

function runIdFor(suffix: string): string {
  return `RUN-00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
}

function passingTestStepResult(): Record<string, unknown> {
  return {
    name: 'test',
    argv: ['bash', '-c', 'exit 0'],
    network: false,
    exit_code: 0,
    signal: null,
    timed_out: false,
    duration_ms: 1,
    stdout_tail: '',
    stderr_tail: '',
    output_truncated: false,
    result: 'pass',
  };
}

function failingTestStepResult(): Record<string, unknown> {
  return {
    name: 'test',
    argv: ['bash', '-c', 'exit 1'],
    network: false,
    exit_code: 1,
    signal: null,
    timed_out: false,
    duration_ms: 1,
    stdout_tail: '',
    stderr_tail: '',
    output_truncated: false,
    result: 'fail',
  };
}

/** Hand-builds and commits `wiki/handoffs/<hoId>.md` on the mother's current branch, as a delivery's own handoff is authored. */
async function authorGateHandoff(dir: string, hoId: string, fields: { workItem: string; slice: string }): Promise<void> {
  const path = join(dir, 'wiki', 'handoffs', `${hoId}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      '---',
      `id: ${hoId}`,
      `title: "Gate fixture ${hoId}"`,
      'mode: implement',
      'write_scope: []',
      'base_ref: null',
      'web: false',
      'credentials: []',
      'read_first: []',
      `work_item: ${fields.workItem}`,
      `slice: ${fields.slice}`,
      'acceptance:',
      '  - "AC-1: placeholder"',
      'validation: ["true"]',
      'status: draft',
      '---',
      '',
      `# ${hoId}`,
      '',
    ].join('\n'),
    'utf-8',
  );
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `author ${hoId}`);
}

/** Commits `subject` onto `dispatch/<workItem>` (creating it the first time), returning the new commit sha, then returns to the branch checked out before. */
function commitOnGateBranch(dir: string, workItem: string, subject: string, changes: { write?: Record<string, string> } = {}): string {
  const branch = `dispatch/${workItem}`;
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    git(dir, 'checkout', '-q', branch);
  } else {
    git(dir, 'checkout', '-q', '-b', branch);
  }
  for (const [rel, text] of Object.entries(changes.write ?? {})) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', subject);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', current);
  return sha;
}

async function writeDeliveredRunState(dir: string, hoId: string, runId: string, branch: string): Promise<void> {
  const stateDir = join(dir, '.agent-runs', 'runs', hoId, runId);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({ schema_version: 2, outcome: 'delivered', branch, completed_at: '2026-11-09T00:00:01.000Z' }),
  );
}

async function writeGateEvidence(
  dir: string,
  hoId: string,
  runId: string,
  branch: string,
  deliverySha: string,
  opts: { outcome?: 'pass' | 'fail'; acceptanceEvidence?: unknown; commands?: unknown[] } = {},
): Promise<void> {
  const loaded = await loadValidationRegistry(dir);
  const registryFingerprint = validationRegistryFingerprint(loaded.ok ? loaded.data : null);
  const path = join(dir, '.agent-runs', 'runs', hoId, runId, 'validation-evidence.json');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      handoff_id: hoId,
      run_id: runId,
      delivery_branch: branch,
      delivery_sha: deliverySha,
      registry_fingerprint: registryFingerprint,
      started_at: '2026-11-09T00:00:00.000Z',
      completed_at: '2026-11-09T00:00:01.000Z',
      setup: null,
      commands: opts.commands ?? [passingTestStepResult()],
      outcome: opts.outcome ?? 'pass',
      ...(opts.acceptanceEvidence !== undefined ? { acceptance_evidence: opts.acceptanceEvidence } : {}),
    }),
  );
}

function gateSliceTableText(workItem: string, rows: { id: string; writeScope: string }[]): string {
  return [
    '---',
    `id: "${workItem}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${workItem}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
    '## Slices',
    '',
    '| id | title | write_scope | depends_on | validation | status |',
    '|----|-------|-------------|------------|------------|--------|',
    ...rows.map((r) => `| ${r.id} | Slice ${r.id} | ${r.writeScope} | | npm test | todo |`),
    '',
    ...rows.flatMap((r) => ['### Slice ' + r.id, '', `Build the ${r.id} part.`, '', '#### Acceptance', '', `- [ ] ${r.id} works`, '']),
  ].join('\n');
}

/** A repo with a real "## Slices" table (several rows, each with its own `### Slice` section) — what `createHandoff`'s own slice path needs. */
async function initSliceGateRepo(dir: string, workItem: string, rows: { id: string; writeScope: string }[]): Promise<void> {
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
  await writeFile(join(dir, 'wiki', 'issues', `${workItem}.md`), gateSliceTableText(workItem, rows));
  for (const row of rows) {
    const abs = join(dir, row.writeScope);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `export const ${row.id} = 1;\n`);
  }
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

/** A bare repo with no `wiki/issues/*.md` at all — what `deriveReview` and `mergeDelivery` need on their own (a work item with no rows requires nothing, per `undeliveredSlices`). */
async function initBareGateRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  await writeFile(join(dir, '.gitignore'), '.agent-runs/\n');
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'validation.json'),
    JSON.stringify({ schema_version: 1, commands: [{ name: 'test', argv: ['bash', '-c', 'exit 0'], timeout_ms: 30000 }] }),
  );
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function writeAndCommitGate(dir: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, dirname(relPath)), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
}

function minimalWorkItemText(workItem: string): string {
  return [
    '---',
    `id: "${workItem}"`,
    'title: "Fixture work item"',
    'type: feature',
    'status: todo',
    '---',
    '',
    `# ${workItem}: Fixture work item`,
    '',
    '## Objective',
    '',
    'Make the fixture do the thing.',
    '',
  ].join('\n');
}

function makeGateImplementHO(id: string, title: string, workItem: string, slice: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    `title: "${title}"`,
    'mode: implement',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    'base_ref:',
    `slice: "${slice}"`,
    '---',
    '',
    `# ${id}: ${title}`,
    '',
  ].join('\n');
}

function makeGateReviewHO(id: string, baseRef: string, workItem: string, reviewedRun: string, reviewedSha: string): string {
  return [
    '---',
    'schema_version: 1',
    `id: "${id}"`,
    'title: "Code review"',
    'mode: code_review',
    'write_scope:',
    '  - packages/',
    'acceptance:',
    '  - Tests pass',
    'validation:',
    '  - npm test',
    'status: draft',
    `work_item: "${workItem}"`,
    `base_ref: ${baseRef}`,
    `reviewed_run: "${reviewedRun}"`,
    `reviewed_sha: "${reviewedSha}"`,
    '---',
    '',
    `# ${id}: Code review`,
    '',
  ].join('\n');
}

function makeGateReviewResponse(subject: string): string {
  const payload = {
    schema_version: 'kb-dispatch-recovery.v1',
    reported_role: 'reviewer',
    reported_subject: subject,
    reported_outcome: 'no_findings',
    summary: 'Review complete',
    findings: [],
    finding_counts: { total: 0, blocking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    reviewed_controls: [],
    kind: null,
  };
  return [
    '---',
    `handoff_id: ${subject}`,
    'outcome: delivered',
    'recovery_outcome: no_findings',
    'recovery_valid: true',
    'worker_report_chars: 500',
    '---',
    '',
    '# Response: Code review',
    '',
    '## Outcome',
    'Delivered.',
    '',
    '## Worker Report (evidence, not verdict)',
    '',
    'Some review narration text.',
    '',
    '```kb-dispatch-recovery.v1',
    JSON.stringify(payload, null, 2),
    '```',
    '',
    '## Recovery Signal',
    '',
    '**Reported outcome:** no_findings',
    '',
    'Review complete',
    '',
  ].join('\n');
}

/** Lands `hoId`'s delivery commit on `dispatch/<workItem>` and writes a delivered run for it — the bare-repo equivalent of `commitOnGateBranch` + `writeDeliveredRunState`, used by the review/merge gate fixtures. */
async function deliverGateImplement(dir: string, workItem: string, hoId: string, files: Record<string, string>): Promise<{ sha: string; runId: string }> {
  const branchName = `dispatch/${workItem}`;
  const baseBranch = (await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).stdout.trim();
  let exists = true;
  try {
    await execFile('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], { cwd: dir });
  } catch {
    exists = false;
  }
  if (exists) {
    await execFile('git', ['checkout', branchName], { cwd: dir });
  } else {
    await execFile('git', ['checkout', '-b', branchName], { cwd: dir });
  }
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(join(dir, dirname(relPath)), { recursive: true });
    await writeFile(join(dir, relPath), content);
  }
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', `dispatch: ${hoId}`], { cwd: dir });
  const sha = (await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  await execFile('git', ['checkout', baseBranch], { cwd: dir });
  const runId = runIdFor(hoId.replace(/\D/g, ''));
  await writeDeliveredRunState(dir, hoId, runId, branchName);
  return { sha, runId };
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

describe('createHandoff — the evidence-unmet gate (the next slice)', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-create-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses SLICE_NOT_READY evidence_unmet naming the unmet entry and resume: true, writing no handoff', async () => {
    await initSliceGateRepo(repo, 'WK-9810', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9810', { workItem: 'WK-9810', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9810', 'dispatch: HO-9810', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9810');
    await writeDeliveredRunState(repo, 'HO-9810', runId, 'dispatch/WK-9810');
    await writeGateEvidence(repo, 'HO-9810', runId, 'dispatch/WK-9810', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9810.fixture.ts', name: 's1 test', handoffs: ['HO-9810'], in_tree: true, result: 'failing' }],
      },
    });

    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const result = await createHandoff({ dir: repo, work_item: 'WK-9810', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    expect((result.detail as { entries: unknown[] }).entries).toEqual([
      { path: 'tests/wk9810.fixture.ts', name: 's1 test', handoffs: ['HO-9810'], in_tree: true, result: 'failing' },
    ]);
    expect(result.message).toContain('resume: true');
    expect(result.message).toContain('tests/wk9810.fixture.ts');
    expect(result.message).toContain('s1 test');

    const after = await readdir(join(repo, 'wiki', 'handoffs'));
    expect(after).toEqual(before);
  });

  it('refuses evidence_unmet, not head_not_green, for an unmet (read) entry on a red chain end', async () => {
    await initSliceGateRepo(repo, 'WK-9812', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9812', { workItem: 'WK-9812', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9812', 'dispatch: HO-9812', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9812');
    await writeDeliveredRunState(repo, 'HO-9812', runId, 'dispatch/WK-9812');
    await writeGateEvidence(repo, 'HO-9812', runId, 'dispatch/WK-9812', sha, {
      outcome: 'fail',
      commands: [failingTestStepResult()],
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9812.fixture.ts', name: 's1 test', handoffs: ['HO-9812'], in_tree: true, result: 'failing' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9812', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
  });

  it('does not refuse the next slice for an entry named only by an earlier slice', async () => {
    await initSliceGateRepo(repo, 'WK-9814', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
      { id: 's3', writeScope: 'src/s3.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9814', { workItem: 'WK-9814', slice: 's1' });
    commitOnGateBranch(repo, 'WK-9814', 'dispatch: HO-9814', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });

    await authorGateHandoff(repo, 'HO-9815', { workItem: 'WK-9814', slice: 's2' });
    const shaS2 = commitOnGateBranch(repo, 'WK-9814', 'dispatch: HO-9815', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    const runId = runIdFor('9815');
    await writeDeliveredRunState(repo, 'HO-9815', runId, 'dispatch/WK-9814');
    await writeGateEvidence(repo, 'HO-9815', runId, 'dispatch/WK-9814', shaS2, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9814_s1.fixture.ts', name: 's1 test', handoffs: ['HO-9814'], in_tree: true, result: 'failing' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9814', slice: 's3' });
    expect(result.ok).toBe(true);
  });

  it('names the operator when the report is unreadable though the test command passed', async () => {
    await initSliceGateRepo(repo, 'WK-9816', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9816', { workItem: 'WK-9816', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9816', 'dispatch: HO-9816', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9816');
    await writeDeliveredRunState(repo, 'HO-9816', runId, 'dispatch/WK-9816');
    await writeGateEvidence(repo, 'HO-9816', runId, 'dispatch/WK-9816', sha, {
      outcome: 'pass',
      acceptanceEvidence: {
        report: 'absent',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9816.fixture.ts', name: 's1 test', handoffs: ['HO-9816'], in_tree: false, result: 'not_checked' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9816', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    expect(result.message).toContain('report to the operator');
  });

  it('gets head_not_green, not evidence_unmet, when the report is absent and the test command failed', async () => {
    await initSliceGateRepo(repo, 'WK-9817', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9817', { workItem: 'WK-9817', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9817', 'dispatch: HO-9817', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9817');
    await writeDeliveredRunState(repo, 'HO-9817', runId, 'dispatch/WK-9817');
    await writeGateEvidence(repo, 'HO-9817', runId, 'dispatch/WK-9817', sha, {
      outcome: 'fail',
      commands: [failingTestStepResult()],
      acceptanceEvidence: {
        report: 'absent',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9817.fixture.ts', name: 's1 test', handoffs: ['HO-9817'], in_tree: false, result: 'not_checked' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9817', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.detail as { reason: string }).reason).toBe('head_not_green');
  });

  it('goes on at the next slice when acceptance evidence is met', async () => {
    await initSliceGateRepo(repo, 'WK-9819', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9819', { workItem: 'WK-9819', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9819', 'dispatch: HO-9819', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9819');
    await writeDeliveredRunState(repo, 'HO-9819', runId, 'dispatch/WK-9819');
    await writeGateEvidence(repo, 'HO-9819', runId, 'dispatch/WK-9819', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'met',
        entries: [{ path: 'tests/wk9819.fixture.ts', name: 's1 test', handoffs: ['HO-9819'], in_tree: true, result: 'pass' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9819', slice: 's2' });
    expect(result.ok).toBe(true);
  });

  it('goes on at the next slice when the chain names no test evidence at all', async () => {
    await initSliceGateRepo(repo, 'WK-9811', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9811', { workItem: 'WK-9811', slice: 's1' });
    const sha = commitOnGateBranch(repo, 'WK-9811', 'dispatch: HO-9811', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runId = runIdFor('9811');
    await writeDeliveredRunState(repo, 'HO-9811', runId, 'dispatch/WK-9811');
    await writeGateEvidence(repo, 'HO-9811', runId, 'dispatch/WK-9811', sha, {});

    const result = await createHandoff({ dir: repo, work_item: 'WK-9811', slice: 's2' });
    expect(result.ok).toBe(true);
  });
});

describe('createHandoff — the check bites', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-bites-'));
    await initSliceGateRepo(repo, 'WK-9813', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9813', { workItem: 'WK-9813', slice: 's1' });
    commitOnGateBranch(repo, 'WK-9813', 'dispatch: HO-9813', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function writeAndDispatch(entry: { in_tree: boolean; result: string }): Promise<boolean> {
    const sha = git(repo, 'rev-parse', 'dispatch/WK-9813');
    const runId = runIdFor('9813');
    await writeDeliveredRunState(repo, 'HO-9813', runId, 'dispatch/WK-9813');
    await writeGateEvidence(repo, 'HO-9813', runId, 'dispatch/WK-9813', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: entry.result === 'pass' ? 'met' : 'unmet',
        entries: [{ path: 'tests/wk9813.fixture.ts', name: 's1 test', handoffs: ['HO-9813'], ...entry }],
      },
    });
    const result = await createHandoff({ dir: repo, work_item: 'WK-9813', slice: 's2' });
    return result.ok;
  }

  it('a finished build whose named test passes is accepted', async () => {
    expect(await writeAndDispatch({ in_tree: true, result: 'pass' })).toBe(true);
  });

  it('the same build with the named test removed from its report is refused', async () => {
    expect(await writeAndDispatch({ in_tree: true, result: 'missing' })).toBe(false);
  });

  it('the same build with the name removed from the delivered test file, its report unchanged, is refused', async () => {
    expect(await writeAndDispatch({ in_tree: false, result: 'missing' })).toBe(false);
  });
});

describe('deriveReview — the evidence-unmet gate', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-review-'));
    await initBareGateRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses SLICE_NOT_READY evidence_unmet naming the unmet entry and resume: true, writing no review handoff', async () => {
    await writeAndCommitGate(
      repo,
      {
        'wiki/issues/WK-9820.md': minimalWorkItemText('WK-9820'),
        'wiki/handoffs/HO-9820.md': makeGateImplementHO('HO-9820', 'Implement thing', 'WK-9820', 's1'),
      },
      'add implement HO',
    );
    const { sha, runId } = await deliverGateImplement(repo, 'WK-9820', 'HO-9820', { 's1.ts': 'export const s1 = 1;\n' });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9820.response.md'), '# Response\n\nDone.\n', 'utf8');
    await writeGateEvidence(repo, 'HO-9820', runId, 'dispatch/WK-9820', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9820.fixture.ts', name: 's1 test', handoffs: ['HO-9820'], in_tree: true, result: 'failing' }],
      },
    });

    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const result = await deriveReview({ dir: repo, work_item: 'WK-9820' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    expect(result.message).toContain('resume: true');
    const after = await readdir(join(repo, 'wiki', 'handoffs'));
    expect(after).toEqual(before);
  });

  it('goes on (allocates the review handoff) for an entry named only by an earlier slice', async () => {
    await writeAndCommitGate(
      repo,
      {
        'wiki/issues/WK-9821.md': minimalWorkItemText('WK-9821'),
        'wiki/handoffs/HO-9821.md': makeGateImplementHO('HO-9821', 'Slice one', 'WK-9821', 's1'),
      },
      'add implement HO',
    );
    await deliverGateImplement(repo, 'WK-9821', 'HO-9821', { 's1.ts': 'export const s1 = 1;\n' });

    await writeAndCommitGate(repo, { 'wiki/handoffs/HO-9822.md': makeGateImplementHO('HO-9822', 'Slice two', 'WK-9821', 's2') }, 'add implement HO');
    const { sha, runId } = await deliverGateImplement(repo, 'WK-9821', 'HO-9822', { 's2.ts': 'export const s2 = 1;\n' });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9822.response.md'), '# Response\n\nDone.\n', 'utf8');
    await writeGateEvidence(repo, 'HO-9822', runId, 'dispatch/WK-9821', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9821.fixture.ts', name: 's1 test', handoffs: ['HO-9821'], in_tree: true, result: 'failing' }],
      },
    });

    const result = await deriveReview({ dir: repo, work_item: 'WK-9821' });
    expect(result.ok).toBe(true);
  });
});

describe('mergeDelivery — the evidence-unmet gate', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-merge-'));
    await initBareGateRepo(repo);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses SLICE_NOT_READY evidence_unmet for an unmet named test of the chain end, leaving HEAD unmoved', async () => {
    await writeAndCommitGate(
      repo,
      {
        'wiki/issues/WK-9880.md': minimalWorkItemText('WK-9880'),
        'wiki/handoffs/HO-9880.md': makeGateImplementHO('HO-9880', 'Implement thing', 'WK-9880', 's1'),
      },
      'add implement HO',
    );
    const { sha, runId } = await deliverGateImplement(repo, 'WK-9880', 'HO-9880', { 's1.ts': 'export const s1 = 1;\n' });
    await writeAndCommitGate(
      repo,
      {
        'wiki/handoffs/HO-9881.md': makeGateReviewHO('HO-9881', 'dispatch/HO-9880', 'WK-9880', runId, sha),
        'wiki/handoffs/HO-9881.response.md': makeGateReviewResponse('HO-9880'),
      },
      'add review HO',
    );
    await writeGateEvidence(repo, 'HO-9880', runId, 'dispatch/WK-9880', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9880.fixture.ts', name: 's1 test', handoffs: ['HO-9880'], in_tree: true, result: 'failing' }],
      },
    });

    const beforeHead = await headSha(repo);
    const result = await mergeDelivery({ dir: repo, work_item: 'WK-9880' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    expect(result.message).not.toContain("needs the operator's override");
    expect(await headSha(repo)).toBe(beforeHead);
  });

  it('refuses evidence_unmet with the earlier-slice sentence for an entry named only by an earlier slice', async () => {
    await writeAndCommitGate(
      repo,
      {
        'wiki/issues/WK-9890.md': minimalWorkItemText('WK-9890'),
        'wiki/handoffs/HO-9890.md': makeGateImplementHO('HO-9890', 'Slice one', 'WK-9890', 's1'),
      },
      'add implement HO',
    );
    await deliverGateImplement(repo, 'WK-9890', 'HO-9890', { 's1.ts': 'export const s1 = 1;\n' });

    await writeAndCommitGate(repo, { 'wiki/handoffs/HO-9891.md': makeGateImplementHO('HO-9891', 'Slice two', 'WK-9890', 's2') }, 'add implement HO');
    const { sha, runId } = await deliverGateImplement(repo, 'WK-9890', 'HO-9891', { 's2.ts': 'export const s2 = 1;\n' });
    await writeAndCommitGate(
      repo,
      {
        'wiki/handoffs/HO-9892.md': makeGateReviewHO('HO-9892', 'dispatch/HO-9891', 'WK-9890', runId, sha),
        'wiki/handoffs/HO-9892.response.md': makeGateReviewResponse('HO-9891'),
      },
      'add review HO',
    );
    await writeGateEvidence(repo, 'HO-9891', runId, 'dispatch/WK-9890', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9890.fixture.ts', name: 's1 test', handoffs: ['HO-9890'], in_tree: true, result: 'failing' }],
      },
    });

    const beforeHead = await headSha(repo);
    const result = await mergeDelivery({ dir: repo, work_item: 'WK-9890' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
    expect(result.message).toContain("needs the operator's override");
    expect(await headSha(repo)).toBe(beforeHead);
  });

  it('an override passes unmet evidence; the override record lists the entries', async () => {
    await writeAndCommitGate(
      repo,
      {
        'wiki/issues/WK-9900.md': minimalWorkItemText('WK-9900'),
        'wiki/handoffs/HO-9900.md': makeGateImplementHO('HO-9900', 'Implement thing', 'WK-9900', 's1'),
      },
      'add implement HO',
    );
    const { sha, runId } = await deliverGateImplement(repo, 'WK-9900', 'HO-9900', { 's1.ts': 'export const s1 = 1;\n' });
    await writeAndCommitGate(
      repo,
      {
        'wiki/handoffs/HO-9901.md': makeGateReviewHO('HO-9901', 'dispatch/HO-9900', 'WK-9900', runId, sha),
        'wiki/handoffs/HO-9901.response.md': makeGateReviewResponse('HO-9900'),
      },
      'add review HO',
    );
    await writeGateEvidence(repo, 'HO-9900', runId, 'dispatch/WK-9900', sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9900.fixture.ts', name: 's1 test', handoffs: ['HO-9900'], in_tree: true, result: 'failing' }],
      },
    });

    const override: MergeOverride = { reason: 'operator accepts the known gap', actor: 'test-operator', surface: 'api' };
    const result = await mergeDelivery({ dir: repo, work_item: 'WK-9900', override });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
    expect(result.data.gate).toBe('override');
    expect(result.data.overrideRecord).toBeDefined();

    const record = JSON.parse(await readFile(join(repo, result.data.overrideRecord!), 'utf8')) as { acceptance_entries: unknown[] };
    expect(record.acceptance_entries).toEqual([
      { path: 'tests/wk9900.fixture.ts', name: 's1 test', handoffs: ['HO-9900'], in_tree: true, result: 'failing' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The resumed prompt: the newest reopened delivery in the tail (the one
// `resume: true` turned back into kept work) lists the tests code found
// missing or failing at that delivery, and only those. Real pipeline,
// stubbed worker spawn — mirrors tests/kept-work.test.ts's own harness.
// ---------------------------------------------------------------------------

async function addGatePipelineConfig(dir: string): Promise<void> {
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify({ 'claude-saas': { family: 'claude', base_url: null, api_key_env: null } }, null, 2),
    'utf8',
  );
  await writeFile(
    join(dir, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ 'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' } }, null, 2),
    'utf8',
  );
  await writeFile(join(dir, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  await writeHostConfig({ backends: { 'claude-saas': null } });
}

async function initResumePromptRepo(dir: string, workItem: string): Promise<void> {
  await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
  const boot = await bootstrap({ dir, repo: 'test/repo' });
  if (!boot.ok) throw new Error(boot.message);
  await writeSliceWorkItem(dir, workItem, { write_scope: ['src/'] });
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', '.gitkeep'), '');
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

const GATE_FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });

describe('the resumed prompt names the unmet tests of the newest reopened delivery', () => {
  let repo: string;
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-resume-'));
    savedHome = process.env.HOME;
    testHome = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-resume-home-'));
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  it('lists the unmet entries of a single reopened delivery', async () => {
    const WK = 'WK-9840';
    await initResumePromptRepo(repo, WK);
    await addGatePipelineConfig(repo);

    await authorGateHandoff(repo, 'HO-9840', { workItem: WK, slice: SLICE_ID });
    const sha = commitOnGateBranch(repo, WK, 'dispatch: HO-9840', { write: { 'src/a.ts': 'export const a = 1;\n' } });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9840.response.md'), '# Response A\n', 'utf8');
    const runId = runIdFor('9840');
    await writeDeliveredRunState(repo, 'HO-9840', runId, `dispatch/${WK}`);
    await writeGateEvidence(repo, 'HO-9840', runId, `dispatch/${WK}`, sha, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9840.fixture.ts', name: 's2 test', handoffs: ['HO-9840'], in_tree: true, result: 'failing' }],
      },
    });

    const reopened = await reopenChainEnd({ dir: repo, work_item: WK, slice: SLICE_ID, fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);

    const created = await createHandoff({ dir: repo, work_item: WK, slice: SLICE_ID });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, GATE_FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const runId2 = 'RUN-00000000-0000-4000-8000-00000000f840';
    const run = await runDispatch({
      dir: repo,
      handoff: created.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: runId2,
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;

    const runDir = join(repo, '.agent-runs', 'runs', created.data.handoffId, runId2);
    const promptText = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(promptText).toContain('Code found these named tests missing or failing at that delivery');
    expect(promptText).toContain('tests/wk9840.fixture.ts "s2 test" (failing)');
  });

  it("lists only the newer of two reopened deliveries' unmet entries", async () => {
    const WK = 'WK-9842';
    await initResumePromptRepo(repo, WK);
    await addGatePipelineConfig(repo);

    await authorGateHandoff(repo, 'HO-9842', { workItem: WK, slice: SLICE_ID });
    const shaA = commitOnGateBranch(repo, WK, 'dispatch: HO-9842', { write: { 'src/a.ts': 'export const a = 1;\n' } });
    await writeFile(join(repo, 'wiki', 'handoffs', 'HO-9842.response.md'), '# Response A\n', 'utf8');
    const runA = runIdFor('9842');
    await writeDeliveredRunState(repo, 'HO-9842', runA, `dispatch/${WK}`);
    await writeGateEvidence(repo, 'HO-9842', runA, `dispatch/${WK}`, shaA, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9842_a.fixture.ts', name: 'older test', handoffs: ['HO-9842'], in_tree: true, result: 'failing' }],
      },
    });

    const reopenA = await reopenChainEnd({ dir: repo, work_item: WK, slice: SLICE_ID, fixupGiven: false, staleMs: 30_000 });
    expect(reopenA.ok).toBe(true);

    const createdB = await createHandoff({ dir: repo, work_item: WK, slice: SLICE_ID });
    expect(createdB.ok).toBe(true);
    if (!createdB.ok) return;
    const hoB = createdB.data.handoffId;
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', `author ${hoB}`);
    const shaB = commitOnGateBranch(repo, WK, `dispatch: ${hoB}`, { write: { 'src/b.ts': 'export const b = 1;\n' } });
    await writeFile(join(repo, 'wiki', 'handoffs', `${hoB}.response.md`), '# Response B\n', 'utf8');
    const runB = 'RUN-00000000-0000-4000-8000-000000009843';
    await writeDeliveredRunState(repo, hoB, runB, `dispatch/${WK}`);
    await writeGateEvidence(repo, hoB, runB, `dispatch/${WK}`, shaB, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9842_b.fixture.ts', name: 'newer test', handoffs: [hoB], in_tree: true, result: 'missing' }],
      },
    });

    const reopenB = await reopenChainEnd({ dir: repo, work_item: WK, slice: SLICE_ID, fixupGiven: false, staleMs: 30_000 });
    expect(reopenB.ok).toBe(true);

    const createdC = await createHandoff({ dir: repo, work_item: WK, slice: SLICE_ID });
    expect(createdC.ok).toBe(true);
    if (!createdC.ok) return;

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, GATE_FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false, timedOut: false, streamDrainTimedOut: false });
    });

    const finalRunId = 'RUN-00000000-0000-4000-8000-00000000f844';
    const run = await runDispatch({
      dir: repo,
      handoff: createdC.data.handoffRelativePath,
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: finalRunId,
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;

    const runDir = join(repo, '.agent-runs', 'runs', createdC.data.handoffId, finalRunId);
    const promptText = await readFile(join(runDir, 'prompt.txt'), 'utf8');
    expect(promptText).toContain('tests/wk9842_b.fixture.ts "newer test" (missing)');
    expect(promptText).not.toContain('tests/wk9842_a.fixture.ts');
    expect(promptText).not.toContain('older test');
  });
});

// ---------------------------------------------------------------------------
// After a reopen of a later slice: the resume is never refused evidence_unmet
// (the gate only runs when the branch has no unfinished tail) and leaves the
// earlier delivery's evidence file untouched; a fresh slice on a chain that
// ends in that same delivery directly is refused.
// ---------------------------------------------------------------------------

describe('a resume past an earlier delivery is never refused evidence_unmet', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-evidence-gate-reopen-'));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('a resume of s2 above a met s1 delivery is not refused, and leaves s1\'s evidence file byte for byte unchanged', async () => {
    await initSliceGateRepo(repo, 'WK-9850', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
      { id: 's3', writeScope: 'src/s3.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9850', { workItem: 'WK-9850', slice: 's1' });
    const shaD = commitOnGateBranch(repo, 'WK-9850', 'dispatch: HO-9850', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runD = runIdFor('9850');
    await writeDeliveredRunState(repo, 'HO-9850', runD, 'dispatch/WK-9850');
    await writeGateEvidence(repo, 'HO-9850', runD, 'dispatch/WK-9850', shaD, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'met',
        entries: [{ path: 'tests/wk9850_s1.fixture.ts', name: 's1 test', handoffs: ['HO-9850'], in_tree: true, result: 'pass' }],
      },
    });
    const evidencePathD = join(repo, '.agent-runs', 'runs', 'HO-9850', runD, 'validation-evidence.json');
    const evidenceBefore = await readFile(evidencePathD, 'utf8');

    await authorGateHandoff(repo, 'HO-9852', { workItem: 'WK-9850', slice: 's2' });
    const shaS2 = commitOnGateBranch(repo, 'WK-9850', 'dispatch: HO-9852', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    const runS2 = runIdFor('9852');
    await writeDeliveredRunState(repo, 'HO-9852', runS2, 'dispatch/WK-9850');
    await writeGateEvidence(repo, 'HO-9852', runS2, 'dispatch/WK-9850', shaS2, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9850_s2.fixture.ts', name: 's2 test', handoffs: ['HO-9852'], in_tree: true, result: 'failing' }],
      },
    });

    const reopened = await reopenChainEnd({ dir: repo, work_item: 'WK-9850', slice: 's2', fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);

    const before = await readdir(join(repo, 'wiki', 'handoffs'));
    const result = await createHandoff({ dir: repo, work_item: 'WK-9850', slice: 's2' });
    expect(result.ok).toBe(true);
    const after = await readdir(join(repo, 'wiki', 'handoffs'));
    expect(after.length).toBe(before.length + 1);

    const evidenceAfter = await readFile(evidencePathD, 'utf8');
    expect(evidenceAfter).toBe(evidenceBefore);
  });

  it('a resume of s2 is not refused even when s1\'s own delivery evidence is itself unmet', async () => {
    await initSliceGateRepo(repo, 'WK-9853', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
      { id: 's3', writeScope: 'src/s3.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9853', { workItem: 'WK-9853', slice: 's1' });
    const shaD = commitOnGateBranch(repo, 'WK-9853', 'dispatch: HO-9853', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runD = runIdFor('9853');
    await writeDeliveredRunState(repo, 'HO-9853', runD, 'dispatch/WK-9853');
    await writeGateEvidence(repo, 'HO-9853', runD, 'dispatch/WK-9853', shaD, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9853_s1.fixture.ts', name: 's1 test', handoffs: ['HO-9853'], in_tree: true, result: 'failing' }],
      },
    });

    await authorGateHandoff(repo, 'HO-9854', { workItem: 'WK-9853', slice: 's2' });
    const shaS2 = commitOnGateBranch(repo, 'WK-9853', 'dispatch: HO-9854', { write: { 'src/s2.ts': 'export const s2 = 2;\n' } });
    const runS2 = runIdFor('9854');
    await writeDeliveredRunState(repo, 'HO-9854', runS2, 'dispatch/WK-9853');
    await writeGateEvidence(repo, 'HO-9854', runS2, 'dispatch/WK-9853', shaS2, {});

    const reopened = await reopenChainEnd({ dir: repo, work_item: 'WK-9853', slice: 's2', fixupGiven: false, staleMs: 30_000 });
    expect(reopened.ok).toBe(true);

    const result = await createHandoff({ dir: repo, work_item: 'WK-9853', slice: 's2' });
    expect(result.ok).toBe(true);
  });

  it('a fresh slice on a chain that ends in the unmet delivery itself is refused evidence_unmet', async () => {
    await initSliceGateRepo(repo, 'WK-9855', [
      { id: 's1', writeScope: 'src/s1.ts' },
      { id: 's2', writeScope: 'src/s2.ts' },
    ]);
    await authorGateHandoff(repo, 'HO-9855', { workItem: 'WK-9855', slice: 's1' });
    const shaD = commitOnGateBranch(repo, 'WK-9855', 'dispatch: HO-9855', { write: { 'src/s1.ts': 'export const s1 = 2;\n' } });
    const runD = runIdFor('9855');
    await writeDeliveredRunState(repo, 'HO-9855', runD, 'dispatch/WK-9855');
    await writeGateEvidence(repo, 'HO-9855', runD, 'dispatch/WK-9855', shaD, {
      acceptanceEvidence: {
        report: 'read',
        outcome: 'unmet',
        entries: [{ path: 'tests/wk9855_s1.fixture.ts', name: 's1 test', handoffs: ['HO-9855'], in_tree: true, result: 'failing' }],
      },
    });

    const result = await createHandoff({ dir: repo, work_item: 'WK-9855', slice: 's2' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.detail as { reason: string }).reason).toBe('evidence_unmet');
  });
});

// ---------------------------------------------------------------------------
// The implement prompt names the form, only when an acceptance item names a
// test.
// ---------------------------------------------------------------------------

function gatePromptHandoffText(id: string, acceptanceItem: string): string {
  return [
    '---',
    `id: ${id}`,
    'title: "Gate prompt fixture"',
    'mode: implement',
    'write_scope: ["src/widgets/"]',
    'base_ref: null',
    'web: false',
    'credentials: []',
    'data_mounts: []',
    'export_mounts: []',
    'read_first: []',
    'acceptance:',
    `  - '${acceptanceItem.replace(/'/g, "''")}'`,
    'validation:',
    '  - "npm test"',
    'status: draft',
    '---',
    '',
    'Build the thing.',
    '',
  ].join('\n');
}

describe('assemblePrompt — the acceptance-evidence form paragraph', () => {
  let repoRoot: string;

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('ends ### Acceptance Criteria with the form paragraph when an item names a test', async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-gate-prompt-'));
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    const id = 'HO-9860';
    const content = gatePromptHandoffText(id, 'Does the thing. Check: test `tests/wk9860.fixture.ts` "a pinned test"');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', `${id}.md`), content, 'utf8');
    const parsed = parseHandoffContent(content, `${id}.md`);
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await assemblePrompt(parsed.data, repoRoot, { family: 'pi' });
    if (!result.ok) throw new Error(result.message);
    expect(result.data.text).toContain(ACCEPTANCE_TEST_FORM_PARAGRAPH);
  });

  it('leaves ### Acceptance Criteria unchanged when no item names a test', async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-gate-prompt-'));
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    const id = 'HO-9861';
    const content = gatePromptHandoffText(id, 'Does the thing. Check: a live proof in test_kb');
    await writeFile(join(repoRoot, 'wiki', 'handoffs', `${id}.md`), content, 'utf8');
    const parsed = parseHandoffContent(content, `${id}.md`);
    if (!parsed.ok) throw new Error(parsed.message);
    const result = await assemblePrompt(parsed.data, repoRoot, { family: 'pi' });
    if (!result.ok) throw new Error(result.message);
    expect(result.data.text).not.toContain(ACCEPTANCE_TEST_FORM_PARAGRAPH);
    expect(result.data.text).toContain('### Acceptance Criteria\n- Does the thing. Check: a live proof in test_kb');
  });
});
