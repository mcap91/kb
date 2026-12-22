/**
 * This slice's own name-surface guard: the registered MCP tool schemas and the CLI help text
 * name `work_item` and never `wk`, and no file under `packages/dispatch-core/src`,
 * `packages/dispatch-cli/src` or `packages/dispatch-mcp/src` names `wk` as a whole word or
 * starts an identifier with `wk` followed by an upper-case letter. The next two slices widen
 * this file (seconds-named fields, then the shipped texts).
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
