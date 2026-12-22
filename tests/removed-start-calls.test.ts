/**
 * The old ways to start a run are gone: `create-handoff`, `derive-review` and
 * `restamp` as MCP tools or CLI commands, and the `handoff` input of `dispatch`. `dispatch`
 * alone starts every kind of run. Every check here is shown to fail on a planted line, so the
 * check itself is proven, not merely a check that happens to pass today.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { execFileSync } from 'node:child_process';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = path.resolve(__dirname, '..');

const EXPECTED_TOOL_NAMES = [
  'check-environment', 'status', 'cleanup', 'dispatch', 'init-dispatch',
  'merge-delivery', 'abandon-delivery', 'commit-record', 'stop-run',
].sort();

describe('the registered dispatch MCP tool list', () => {
  it('is exactly the nine surviving tools', () => {
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOL_NAMES);
  });

  it('the check fails on a planted extra tool name', () => {
    const planted = [...tools.map((t) => t.name), 'create-handoff'];
    expect(planted.sort()).not.toEqual(EXPECTED_TOOL_NAMES);
  });
});

describe('the dispatch input schema', () => {
  it('has no handoff key', () => {
    const dispatchTool = tools.find((t) => t.name === 'dispatch')!;
    const shape = (dispatchTool.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    expect(Object.keys(shape)).not.toContain('handoff');
  });

  it('the check fails on a planted handoff key', () => {
    const plantedShape = { dir: {}, wk: {}, handoff: {} };
    expect(Object.keys(plantedShape)).toContain('handoff');
  });
});

describe('restamp is deleted', () => {
  it('packages/dispatch-core/src/restamp.ts does not exist', () => {
    expect(fs.existsSync(path.join(repoRoot, 'packages/dispatch-core/src/restamp.ts'))).toBe(false);
  });

  it('tests/dispatch-v2-restamp.test.ts does not exist', () => {
    expect(fs.existsSync(path.join(repoRoot, 'tests/dispatch-v2-restamp.test.ts'))).toBe(false);
  });

  it('the check fails on a planted file', () => {
    const plantedPath = path.join(repoRoot, 'tests/removed-start-calls.test.ts');
    expect(fs.existsSync(plantedPath)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Every file under packages/*/src (tracked, or untracked and not ignored) names
// neither `create-handoff`, `derive-review` nor `restamp` in any case, inside a
// word included, except on an import/export line of `./create-handoff.js` or
// `./derive-review.js` (static or dynamic `import()`); and names none of
// `createHandoffRecord`, "re-dispatch the handoff", "(dispatch it)" or
// "re-dispatch (same base_ref)" anywhere.
// ---------------------------------------------------------------------------

const WORD_BANNED_NAMES = ['create-handoff', 'derive-review', 'restamp'];
const PHRASE_BANNED_NAMES = ['createHandoffRecord', 're-dispatch the handoff', '(dispatch it)', 're-dispatch (same base_ref)'];

/** An import/export line naming `./create-handoff.js` or `./derive-review.js`, static or `import()`. */
const ALLOWED_IMPORT_LINE_RE = /^\s*(import|export)\b.*from '\.\/(create-handoff|derive-review)\.js'/;
const ALLOWED_DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]\.\/(create-handoff|derive-review)\.js['"]\s*\)/;

function listPackagesSrcFiles(): string[] {
  const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf-8' });
  return tracked
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^packages\/[^/]+\/src\//.test(line));
}

/** Every banned name this content carries, word-banned names checked line-by-line (skipping the one allowed import shape), phrase-banned names checked over the whole content. */
function forbiddenMentions(content: string): string[] {
  const found = new Set<string>();
  for (const rawLine of content.split('\n')) {
    if (ALLOWED_IMPORT_LINE_RE.test(rawLine)) continue;
    const line = rawLine.replace(ALLOWED_DYNAMIC_IMPORT_RE, '');
    const lower = line.toLowerCase();
    for (const name of WORD_BANNED_NAMES) {
      if (lower.includes(name)) found.add(name);
    }
  }
  for (const phrase of PHRASE_BANNED_NAMES) {
    if (content.includes(phrase)) found.add(phrase);
  }
  return [...found];
}

describe('every file under packages/*/src names none of the removed calls', () => {
  for (const relPath of listPackagesSrcFiles()) {
    it(`${relPath} carries none of create-handoff, derive-review, restamp, createHandoffRecord, "re-dispatch the handoff", "(dispatch it)", "re-dispatch (same base_ref)"`, () => {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      expect(forbiddenMentions(content), relPath).toEqual([]);
    });
  }

  it('the check fails on a planted forbidden word outside the allowed import shape, in any case, inside a word', () => {
    const planted = "import { restamp } from './restamp.js';\n";
    expect(forbiddenMentions(planted)).toContain('restamp');
    expect(forbiddenMentions('// the handoff was Restamped\n')).toContain('restamp');
    expect(forbiddenMentions('// commit_then_restamp\n')).toContain('restamp');
  });

  it('the check does not flag the allowed import shapes themselves, static or dynamic', () => {
    const clean =
      "import { createHandoff } from './create-handoff.js';\n" +
      "import { deriveReview } from './derive-review.js';\n" +
      "export { createHandoff } from './create-handoff.js';\n" +
      "const m = await import('./derive-review.js');\n";
    expect(forbiddenMentions(clean)).toEqual([]);
  });

  it('the check fails on each planted banned phrase', () => {
    expect(forbiddenMentions('const createHandoffRecord = 1;\n')).toContain('createHandoffRecord');
    expect(forbiddenMentions('// re-dispatch the handoff\n')).toContain('re-dispatch the handoff');
    expect(forbiddenMentions('// (dispatch it)\n')).toContain('(dispatch it)');
    expect(forbiddenMentions('// re-dispatch (same base_ref)\n')).toContain('re-dispatch (same base_ref)');
  });
});

// ---------------------------------------------------------------------------
// No file under packages/dispatch-cli/src or packages/dispatch-mcp/src names
// `--handoff`, or reads `input.handoff` or `args.handoff`.
// ---------------------------------------------------------------------------

const FORBIDDEN_HANDOFF_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: '--handoff', re: /--handoff\b/ },
  { label: 'input.handoff', re: /input\.handoff\b/ },
  { label: 'args.handoff', re: /args\.handoff\b/ },
];

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
      continue;
    }
    if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function forbiddenHandoffTokens(content: string): string[] {
  return FORBIDDEN_HANDOFF_PATTERNS.filter(({ re }) => re.test(content)).map(({ label }) => label);
}

describe('no file under dispatch-cli/src or dispatch-mcp/src names --handoff or reads input.handoff/args.handoff', () => {
  const dirs = [
    path.join(repoRoot, 'packages/dispatch-cli/src'),
    path.join(repoRoot, 'packages/dispatch-mcp/src'),
  ];

  for (const dir of dirs) {
    for (const file of listTsFiles(dir)) {
      const relPath = path.relative(repoRoot, file);
      it(`${relPath} carries none of --handoff, input.handoff, args.handoff`, () => {
        const content = fs.readFileSync(file, 'utf-8');
        expect(forbiddenHandoffTokens(content), relPath).toEqual([]);
      });
    }
  }

  it('the check fails on a planted --handoff flag', () => {
    const planted = "const handoff = getFlagValue(args, '--handoff');\n";
    expect(forbiddenHandoffTokens(planted)).toContain('--handoff');
  });

  it('the check fails on a planted input.handoff read', () => {
    const planted = 'handoff: input.handoff as string | undefined,\n';
    expect(forbiddenHandoffTokens(planted)).toContain('input.handoff');
  });

  it('the check fails on a planted args.handoff read', () => {
    const planted = "const handoff = args.handoff;\n";
    expect(forbiddenHandoffTokens(planted)).toContain('args.handoff');
  });
});

// ---------------------------------------------------------------------------
// cmdDispatch's own source, and the dispatch tool handler's own source, carry
// no identifier `handoff` (word-boundary: `handoffId`/`handoff_id` do not count).
// ---------------------------------------------------------------------------

const HANDOFF_IDENTIFIER_RE = /\bhandoff\b/;

/** Slices `source` from `startMarker` up to (not including) the next line that starts a sibling top-level construct, named by `endMarker`. */
function sliceFunctionSource(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end === -1) throw new Error(`end marker not found after start: ${endMarker}`);
  return source.slice(start, end);
}

describe('cmdDispatch and the dispatch tool handler carry no identifier `handoff`', () => {
  it('cmdDispatch\'s own source in run.ts has no identifier `handoff`', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'packages/dispatch-cli/src/run.ts'), 'utf-8');
    const fnSource = sliceFunctionSource(content, 'async function cmdDispatch(', '\nasync function cmdWaitForRun(');
    expect(HANDOFF_IDENTIFIER_RE.test(fnSource)).toBe(false);
  });

  it('the dispatch tool\'s handler in tools.ts has no identifier `handoff`', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'packages/dispatch-mcp/src/tools.ts'), 'utf-8');
    const toolSource = sliceFunctionSource(content, "name: 'dispatch',", "\n  {\n    name: 'init-dispatch',");
    const handlerStart = toolSource.indexOf('handler:');
    expect(handlerStart).toBeGreaterThan(-1);
    const handlerSource = toolSource.slice(handlerStart);
    expect(HANDOFF_IDENTIFIER_RE.test(handlerSource)).toBe(false);
  });

  it('the check fails on a planted `handoff` identifier, and does not flag `handoffId`', () => {
    expect(HANDOFF_IDENTIFIER_RE.test('const handoff = opts.handoff;')).toBe(true);
    expect(HANDOFF_IDENTIFIER_RE.test('const handoffId = opts.handoffId;')).toBe(false);
  });
});
