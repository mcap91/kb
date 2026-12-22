/**
 * This slice's own name-surface guard: the registered MCP tool schemas and the CLI help text
 * name `work_item` and never `wk`, and no file under `packages/dispatch-core/src`,
 * `packages/dispatch-cli/src` or `packages/dispatch-mcp/src` names `wk` as a whole word or
 * starts an identifier with `wk` followed by an upper-case letter. It also checks that no
 * registered tool's input schema or the CLI help spells a seconds-holding name `secs`, and
 * that no file under `packages/*\/src` or `scripts/` does either. The next slice widens this
 * file again (the shipped texts).
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

import { tools } from '../packages/dispatch-mcp/src/tools.js';

const repoRoot = path.resolve(__dirname, '..');

// dispatch-cli isn't a tsconfig.tests.json project reference — loaded by file-URL dynamic
// import, the same way tests/dispatch-surface.test.ts loads it.
async function dispatchCliHelpText(): Promise<string> {
  const modulePath = path.resolve(repoRoot, 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await mod.run(['--help']);
  } finally {
    console.log = originalLog;
  }
  return lines.join('\n');
}

function schemaKeys(tool: { inputSchema: z.ZodType }): string[] {
  return Object.keys((tool.inputSchema as unknown as { shape: Record<string, unknown> }).shape);
}

const WK_WHOLE_WORD = /(?<![A-Za-z0-9_])wk(?![A-Za-z0-9_])/;
const WK_CAMEL_PREFIX = /(?<![A-Za-z0-9_])wk(?=[A-Z])/;

/** The naming rule this slice enforces: a whole-word `wk`, or `wk` starting an identifier followed by an upper-case letter. */
function hasWkName(text: string): boolean {
  return WK_WHOLE_WORD.test(text) || WK_CAMEL_PREFIX.test(text);
}

const SCAN_DIRS = ['packages/dispatch-core/src', 'packages/dispatch-cli/src', 'packages/dispatch-mcp/src'];

/** Every file `git ls-files -co --exclude-standard` lists under `relDir`, read from disk. */
function listFiles(relDir: string): string[] {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', relDir], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  return out.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

/** The naming scan this slice enforces: every file under `relDirs`, naming `wk` by `hasWkName`'s rule. Empty when clean. */
function scanForWkNames(relDirs: readonly string[]): string[] {
  const hits: string[] = [];
  for (const relDir of relDirs) {
    for (const relFile of listFiles(relDir)) {
      const text = fs.readFileSync(path.join(repoRoot, relFile), 'utf-8');
      if (hasWkName(text)) hits.push(relFile);
    }
  }
  return hits;
}

const SECS_LOWER = /(?<![A-Za-z])secs/;
const SECS_PASCAL = /Secs(?![a-z])/;
const SECS_UPPER = /SECS(?![A-Z])/;

/**
 * The naming rule this slice enforces for a seconds-holding value: `secs` with no letter before
 * it, `Secs` with no lower-case letter after it, or `SECS` with no upper-case letter after it.
 * Matching the three exact casings, never case-insensitively, is what keeps a name like
 * `parseCsv` out: it has no literal `secs`, `Secs` or `SECS` substring in any of those three cases.
 */
function hasSecsName(text: string): boolean {
  return SECS_LOWER.test(text) || SECS_PASCAL.test(text) || SECS_UPPER.test(text);
}

/** The scan surface this slice enforces: every package's `src/`, plus `scripts/`. */
const SECS_SCAN_DIRS = [
  'packages/dispatch-cli/src',
  'packages/dispatch-core/src',
  'packages/dispatch-mcp/src',
  'packages/graph-explore/src',
  'packages/wiki-cli/src',
  'packages/wiki-core/src',
  'packages/wiki-mcp/src',
  'scripts',
];

/** The naming scan this slice enforces: every file under `relDirs`, naming seconds `secs` by `hasSecsName`'s rule. Empty when clean. */
function scanForSecsNames(relDirs: readonly string[]): string[] {
  const hits: string[] = [];
  for (const relDir of relDirs) {
    for (const relFile of listFiles(relDir)) {
      const text = fs.readFileSync(path.join(repoRoot, relFile), 'utf-8');
      if (hasSecsName(text)) hits.push(relFile);
    }
  }
  return hits;
}

describe('dispatch-names: work_item in place of wk (s1)', () => {
  it('the dispatch, reading-list and commit-record input schemas have work_item and no wk; no registered tool has wk', () => {
    for (const name of ['dispatch', 'reading-list', 'commit-record']) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, name).toBeTruthy();
      const keys = schemaKeys(tool!);
      expect(keys, name).toContain('work_item');
      expect(keys, name).not.toContain('wk');
    }
    for (const tool of tools) {
      expect(schemaKeys(tool), tool.name).not.toContain('wk');
    }
  });

  // Why: a schema-key check that never fails on anything proves nothing — plant a `wk` key on a
  // throwaway schema and show the same key-listing this test uses catches it.
  it('the schema-key check fails on a planted wk key', () => {
    const planted = z.object({ work_item: z.string(), wk: z.string().optional() });
    expect(schemaKeys({ inputSchema: planted })).toContain('wk');
  });

  it("the CLI help printed by run(['--help']) contains --work-item and no --wk", async () => {
    const helpText = await dispatchCliHelpText();
    expect(helpText).toContain('--work-item');
    expect(helpText).not.toContain('--wk');
  });

  // Why: show the same substring check used above would catch a planted --wk flag.
  it('the CLI help check fails on a planted --wk flag', () => {
    const planted = 'Command Options:\n    --wk <id>   planted for this test only\n';
    expect(planted).toContain('--wk');
  });

  it('packages/dispatch-core/src, packages/dispatch-cli/src and packages/dispatch-mcp/src name no wk', () => {
    expect(scanForWkNames(SCAN_DIRS)).toEqual([]);
  });

  // Why: show the scan's own detector (hasWkName) catches a planted whole-word wk and a planted
  // wkSomething identifier, and leaves work_item / workItem / an unrelated word alone.
  it('the scan\'s detector fails on a planted wk name', () => {
    expect(hasWkName('const wk = input.work_item;')).toBe(true);
    expect(hasWkName('const wkRelativePath = `wiki/issues/${workItem}.md`;')).toBe(true);
    expect(hasWkName('const workItem = input.work_item;')).toBe(false);
    expect(hasWkName('const network = 1; // awkward')).toBe(false);
  });
});

describe('dispatch-names: seconds in place of secs (s2)', () => {
  it('no registered tool\'s input schema has a key naming seconds `secs`', () => {
    for (const tool of tools) {
      for (const key of schemaKeys(tool)) {
        expect(hasSecsName(key), `${tool.name}.${key}`).toBe(false);
      }
    }
  });

  // Why: show the same key-listing check used above would catch a planted secs key.
  it('the schema-key check fails on a planted secs key', () => {
    const planted = z.object({ worker_timeout_seconds: z.number().optional(), timeout_secs: z.number().optional() });
    expect(schemaKeys({ inputSchema: planted }).some(hasSecsName)).toBe(true);
  });

  it("the CLI help printed by run(['--help']) names no flag with seconds spelled secs", async () => {
    const helpText = await dispatchCliHelpText();
    expect(hasSecsName(helpText)).toBe(false);
  });

  // Why: show the same check above would catch a planted --timeout-secs flag.
  it('the CLI help check fails on a planted --timeout-secs flag', () => {
    const planted = 'Command Options:\n    --timeout-secs <n>   planted for this test only\n';
    expect(hasSecsName(planted)).toBe(true);
  });

  it('every package\'s src/ and scripts/ name no seconds-holding value `secs`', () => {
    expect(scanForSecsNames(SECS_SCAN_DIRS)).toEqual([]);
  });

  // Why: show the scan's own detector (hasSecsName) catches a planted line of each of the three
  // forms this slice renames away, and leaves `seconds`-spelled names and `parseCsv` alone.
  it('the scan\'s detector fails on a planted line of each of the three forms', () => {
    expect(hasSecsName('const worker_limit_secs = 5;')).toBe(true);
    expect(hasSecsName('function formatSecs(n: number): string { return `${n}s`; }')).toBe(true);
    expect(hasSecsName('export const DEFAULT_WORKER_TIMEOUT_SECS = 3600;')).toBe(true);
    expect(hasSecsName('export const DEFAULT_WORKER_TIMEOUT_SECONDS = 3600;')).toBe(false);
    expect(hasSecsName('const elapsedSeconds = 5;')).toBe(false);
    expect(hasSecsName('function parseCsv(line: string): string[] { return line.split(","); }')).toBe(false);
  });
});
