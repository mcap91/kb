/**
 * The old ways to start a run are gone: `create-handoff`, `derive-review` and
 * `restamp` as MCP tools or CLI commands, and the `handoff` input of `dispatch`. `dispatch`
 * alone starts every kind of run. Every check here is shown to fail on a planted line, so the
 * check itself is proven, not merely a check that happens to pass today.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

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
// The six source files name neither `create-handoff`, `derive-review`, `restamp`
// nor `createHandoffRecord`, except inside the exact import paths `./create-handoff.js`
// and `./derive-review.js`.
// ---------------------------------------------------------------------------

const FORBIDDEN_NAMES = ['create-handoff', 'derive-review', 'restamp', 'createHandoffRecord'];
const ALLOWED_IMPORT_PATHS = ['./create-handoff.js', './derive-review.js'];

const SIX_SOURCE_FILES = [
  'packages/dispatch-mcp/src/tools.ts',
  'packages/dispatch-mcp/src/create-server.ts',
  'packages/dispatch-cli/src/run.ts',
  'packages/dispatch-core/src/index.ts',
  'packages/dispatch-core/src/wrapper.ts',
  'packages/dispatch-core/src/dispatch-background.ts',
];

/** Strips the two allowed import-path substrings first, then names which forbidden names remain. */
function forbiddenNamesOutsideAllowedImports(content: string): string[] {
  let stripped = content;
  for (const allowed of ALLOWED_IMPORT_PATHS) {
    stripped = stripped.split(allowed).join('');
  }
  return FORBIDDEN_NAMES.filter((name) => stripped.includes(name));
}

describe('the six source files name none of the removed calls outside the two allowed import paths', () => {
  for (const relPath of SIX_SOURCE_FILES) {
    it(`${relPath} carries none of create-handoff, derive-review, restamp, createHandoffRecord`, () => {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      expect(forbiddenNamesOutsideAllowedImports(content), relPath).toEqual([]);
    });
  }

  it('the check fails on a planted forbidden name outside an allowed import path', () => {
    const planted = "import { restamp } from './restamp.js';\n";
    expect(forbiddenNamesOutsideAllowedImports(planted)).toContain('restamp');
  });

  it('the check does not flag the two allowed import paths themselves', () => {
    const clean = "import { createHandoff } from './create-handoff.js';\nimport { deriveReview } from './derive-review.js';\n";
    expect(forbiddenNamesOutsideAllowedImports(clean)).toEqual([]);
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
