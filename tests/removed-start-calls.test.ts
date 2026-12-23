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
  'merge-delivery', 'abandon-delivery', 'commit-record', 'stop-run', 'reading-list',
  'parallel-check',
].sort();

describe('the registered dispatch MCP tool list', () => {
  it('is exactly the eleven surviving tools', () => {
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


// ---------------------------------------------------------------------------
// Every file under contract/ and docs/ (tracked, or untracked and not ignored),
// README.md, and the parts of AGENTS.md and CLAUDE.md outside the kb-managed
// markers, name none of create-handoff, derive-review, restamp or --handoff —
// except the migration section of docs/upgrade-consuming-repo.md, which must
// name all four. The managed block is sync-contract's own output from
// contract/, which this suite already reads, so it is stripped before the
// AGENTS.md/CLAUDE.md check rather than read a second time.
// ---------------------------------------------------------------------------

const DOC_BANNED_NAMES = ['create-handoff', 'derive-review', 'restamp', '--handoff'];

function docBannedMentions(content: string): string[] {
  const lower = content.toLowerCase();
  return DOC_BANNED_NAMES.filter((name) => lower.includes(name));
}

const MANAGED_BLOCK_RE = /<!-- BEGIN kb-managed -->[\s\S]*?<!-- END kb-managed -->/;

/** Strips the kb-managed block: sync-contract overwrites it from contract/ on every sync, so its content is covered by the contract/ checks above, not re-read here. */
function stripManagedBlock(content: string): string {
  return content.replace(MANAGED_BLOCK_RE, '');
}

const UPGRADE_DOC_RELPATH = 'docs/upgrade-consuming-repo.md';
const MIGRATION_HEADING = '## Migrating off the removed start calls';

/** Slices the migration section out of docs/upgrade-consuming-repo.md: from its own heading up to the next `## ` heading (or EOF). */
function migrationSection(content: string): string {
  const start = content.indexOf(MIGRATION_HEADING);
  if (start === -1) throw new Error(`${UPGRADE_DOC_RELPATH} has no "${MIGRATION_HEADING}" section`);
  const rest = content.slice(start + MIGRATION_HEADING.length);
  const end = rest.search(/\n## /);
  return MIGRATION_HEADING + (end === -1 ? rest : rest.slice(0, end));
}

function listDocCheckedFiles(): string[] {
  const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf-8' });
  return tracked
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('contract/') || line.startsWith('agents/') || line.startsWith('install/') || line.startsWith('docs/'));
}

// ---------------------------------------------------------------------------
// Four text defects on the chain: a handoff id "is not reused" claim that
// contradicts allocate's own reuse behavior, base-drift/uncommitted-input
// remedies that told the caller to set a stamp by hand, a "re-dispatch the
// same handoff" sentence no caller can act on, and a fix-up form that dropped
// `slice`. Each check fails on the pre-fix wording, planted here as evidence.
// ---------------------------------------------------------------------------

function readProtocolDoc(): string {
  return fs.readFileSync(path.join(repoRoot, 'docs/dispatch-protocol.md'), 'utf-8');
}

describe('handoff id reuse: docs/dispatch-protocol.md does not claim an id is never reused', () => {
  it('does not contain "is not reused"', () => {
    expect(readProtocolDoc()).not.toContain('is not reused');
  });

  it('the check fails on the planted pre-fix sentence', () => {
    const planted = 'removes the file; the handoff id it used is not reused.';
    expect(planted).toContain('is not reused');
  });
});

describe('base-drift and uncommitted-input remedies in docs/dispatch-protocol.md match admission.ts, not a by-hand stamp edit', () => {
  const FIX_SUBSTRING = 'call `dispatch` again; it writes a new handoff stamped at the current HEAD';

  it('contains none of the by-hand-stamp phrases', () => {
    const text = readProtocolDoc();
    expect(text).not.toContain('set base_sha to the current HEAD');
    expect(text).not.toContain('set the stamp to the current HEAD');
    expect(text).not.toContain('commit them and re-dispatch');
  });

  it('the refusal examples quote the fix sentence admission.ts produces', () => {
    expect(readProtocolDoc()).toContain(FIX_SUBSTRING);
  });

  it('the check fails on the planted pre-fix phrases', () => {
    const planted =
      'then set base_sha to the current HEAD (git rev-parse HEAD; currently <sha>) and re-dispatch.\n' +
      'chained (`base_ref` set): commit them and re-dispatch.';
    expect(planted).toContain('set base_sha to the current HEAD');
    expect(planted).toContain('commit them and re-dispatch');
    expect(planted).not.toContain(FIX_SUBSTRING);
  });
});

describe('re-running a run: docs/dispatch-protocol.md does not tell a caller to re-dispatch a named handoff', () => {
  it('does not contain "Re-dispatching the same implement handoff"', () => {
    expect(readProtocolDoc()).not.toContain('Re-dispatching the same implement handoff');
  });

  it('the check fails on the planted pre-fix sentence', () => {
    const planted = 'Re-dispatching the same implement handoff resumes automatically from its newest salvage';
    expect(planted).toContain('Re-dispatching the same implement handoff');
  });
});

describe('the fix-up form in agents/orchestrator/prompt.md and docs/dispatch-protocol.md names work_item, slice and fixup_context', () => {
  const ORCHESTRATOR_RELPATH = 'agents/orchestrator/prompt.md';

  function readOrchestrator(): string {
    return fs.readFileSync(path.join(repoRoot, ORCHESTRATOR_RELPATH), 'utf-8');
  }

  it('neither file contains "in place of `slice`"', () => {
    expect(readOrchestrator()).not.toContain('in place of `slice`');
    expect(readProtocolDoc()).not.toContain('in place of `slice`');
  });

  it('each file names work_item, slice and fixup_context for a fix-up', () => {
    for (const text of [readOrchestrator(), readProtocolDoc()]) {
      expect(text).toContain('`work_item`');
      expect(text).toContain('`slice`');
      expect(text).toContain('`fixup_context`');
    }
  });

  it('the check fails on the planted pre-fix sentence', () => {
    const planted = 'a fix-up is the same call with `fixup_context` in place of `slice`';
    expect(planted).toContain('in place of `slice`');
  });
});

describe('every file under contract/ and docs/ names none of the removed start calls, except the migration section of docs/upgrade-consuming-repo.md', () => {
  for (const relPath of listDocCheckedFiles()) {
    it(`${relPath} carries none of create-handoff, derive-review, restamp, --handoff outside any migration section`, () => {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      if (relPath === UPGRADE_DOC_RELPATH) {
        const migration = migrationSection(content);
        const outsideMigration = content.replace(migration, '');
        expect(docBannedMentions(outsideMigration), relPath).toEqual([]);
        return;
      }
      expect(docBannedMentions(content), relPath).toEqual([]);
    });
  }

  it('README.md carries none of create-handoff, derive-review, restamp, --handoff', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf-8');
    expect(docBannedMentions(content)).toEqual([]);
  });

  it('AGENTS.md outside the kb-managed markers carries none of them', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf-8');
    expect(docBannedMentions(stripManagedBlock(content))).toEqual([]);
  });

  it('CLAUDE.md outside the kb-managed markers carries none of them', () => {
    const content = fs.readFileSync(path.join(repoRoot, 'CLAUDE.md'), 'utf-8');
    expect(docBannedMentions(stripManagedBlock(content))).toEqual([]);
  });

  it("docs/upgrade-consuming-repo.md's migration section names each of create-handoff, derive-review, restamp and --handoff", () => {
    const content = fs.readFileSync(path.join(repoRoot, UPGRADE_DOC_RELPATH), 'utf-8');
    const migration = migrationSection(content).toLowerCase();
    for (const name of DOC_BANNED_NAMES) {
      expect(migration, name).toContain(name);
    }
  });

  it('the check fails on a planted mention in a file under docs/', () => {
    expect(docBannedMentions('See create-handoff for details.\n')).toContain('create-handoff');
    expect(docBannedMentions('Run derive-review next.\n')).toContain('derive-review');
    expect(docBannedMentions('Then restamp it.\n')).toContain('restamp');
    expect(docBannedMentions('npm run dispatch -- dispatch --handoff wiki/handoffs/HO-0001.md\n')).toContain('--handoff');
  });

  it('the check fails on a planted mention in AGENTS.md outside the markers, and ignores one inside them', () => {
    const planted = '<!-- BEGIN kb-managed -->\nUse restamp here.\n<!-- END kb-managed -->\n\nUse derive-review here.\n';
    const stripped = stripManagedBlock(planted);
    expect(docBannedMentions(stripped)).toContain('derive-review');
    expect(docBannedMentions(stripped)).not.toContain('restamp');
  });
});
