/**
 * Can these work items be built at the same time? For each pair it checks: both have a write
 * scope to compare, no dependency between them, no path both write, no path one writes that the
 * other's plan reads, and, for any chain-end branches named, a clean trial merge with main and
 * with each other. It also names each item whose merge makes the dispatch MCP server stale.
 *
 * Usage: npm run parallel-check -- WK-0001 WK-0002 [--branch dispatch/HO-0001 ...] [--dir <repo>]
 * Exit 0: every check passes. Exit 1: a check fails. Exit 2: usage or read error.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { readSlices } from '@kb/wiki-core';
import { DEFAULT_SRC_DIRS } from '../packages/dispatch-mcp/src/code-freshness.js';

export interface Item {
  id: string;
  dependsOn: string[];
  blocks: string[];
  writes: string[];
  reads: string[];
}

export interface Finding {
  check: 'scoped' | 'dependency' | 'shared-write' | 'stale-plan';
  pass: boolean;
  detail: string;
}

const trim = (p: string): string => p.replace(/^\.\//, '').replace(/\/+$/, '');

/** True when one path is the other or lies under it. */
export function overlaps(a: string, b: string): boolean {
  const [x, y] = [trim(a), trim(b)];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

const hits = (as: string[], bs: string[]): string[] => as.filter((a) => bs.some((b) => overlaps(a, b)));

export function checkPair(a: Item, b: Item): Finding[] {
  const linked = a.dependsOn.includes(b.id) || a.blocks.includes(b.id) || b.dependsOn.includes(a.id) || b.blocks.includes(a.id);
  const shared = hits(a.writes, b.writes);
  const stale = [...hits(a.writes, b.reads).map((p) => `${a.id} writes ${p}, read by ${b.id}`),
    ...hits(b.writes, a.reads).map((p) => `${b.id} writes ${p}, read by ${a.id}`)];
  const unscoped = [a, b].filter((x) => x.writes.length === 0).map((x) => x.id);
  return [
    { check: 'scoped', pass: unscoped.length === 0, detail: unscoped.length ? `no write scope to compare: ${unscoped.join(', ')}` : 'both' },
    { check: 'dependency', pass: !linked, detail: linked ? `${a.id} and ${b.id} are linked by depends_on or blocks` : 'none' },
    { check: 'shared-write', pass: shared.length === 0, detail: shared.join(', ') || 'none' },
    { check: 'stale-plan', pass: stale.length === 0, detail: stale.join('; ') || 'none' },
  ];
}

// shortcut: hand-read list fields (inline `[a, b]` or block `- a`); upgrade when wiki-core exports a frontmatter parser.
export function listField(frontmatter: string, key: string): string[] {
  const m = frontmatter.match(new RegExp(`^${key}:[ \\t]*(.*)$((?:\\n[ \\t]+- .*)*)`, 'm'));
  if (!m) return [];
  const inline = m[1].trim();
  const raw = inline.startsWith('[') ? inline.slice(1, -1).split(',') : m[2].split('\n').map((l) => l.replace(/^\s*- /, ''));
  return raw.map((v) => v.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

export function readItem(repoRoot: string, id: string): Item {
  const text = readFileSync(join(repoRoot, 'wiki', 'issues', `${id}.md`), 'utf8');
  const frontmatter = text.split(/^---$/m)[1] ?? '';
  const slices = readSlices(text);
  if (!slices.ok) throw new Error(`${id}: ${slices.message}`);
  const writes = [...listField(frontmatter, 'write_scope'), ...slices.data.flatMap((s) => s.write_scope)];
  return { id, dependsOn: listField(frontmatter, 'depends_on'), blocks: listField(frontmatter, 'blocks'),
    writes: [...new Set(writes)], reads: listField(frontmatter, 'repo_paths') };
}

function mergesClean(repoRoot: string, a: string, b: string): boolean {
  return spawnSync('git', ['merge-tree', '--write-tree', a, b], { cwd: repoRoot, stdio: 'ignore' }).status === 0;
}

function main(argv: string[]): number {
  const kbRoot = resolve(process.cwd());
  const valueOf = (flag: string): string[] => argv.filter((_, i) => argv[i - 1] === flag);
  const repoRoot = resolve(valueOf('--dir')[0] ?? kbRoot);
  const ids = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
  const branches = valueOf('--branch');
  if (ids.length + branches.length < 2) {
    console.error('Usage: npm run parallel-check -- WK-0001 WK-0002 [--branch <ref> ...] [--dir <repo>]');
    return 2;
  }
  const items = ids.map((id) => readItem(repoRoot, id));
  const serverDirs = repoRoot === kbRoot ? DEFAULT_SRC_DIRS.map((d) => relative(kbRoot, d)) : [];
  let failed = false;
  const report = (pass: boolean, line: string): void => {
    failed ||= !pass;
    console.log(`${pass ? 'PASS' : 'FAIL'} ${line}`);
  };
  items.forEach((a, i) => items.slice(i + 1).forEach((b) => {
    for (const f of checkPair(a, b)) report(f.pass, `${f.check} ${a.id} ${b.id}: ${f.detail}`);
  }));
  for (const b of branches) report(mergesClean(repoRoot, 'main', b), `merge main ${b}`);
  branches.forEach((a, i) => branches.slice(i + 1).forEach((b) => report(mergesClean(repoRoot, a, b), `merge ${a} ${b}`)));
  for (const item of items) {
    const stales = hits(item.writes, serverDirs);
    if (stales.length) console.log(`NOTE server ${item.id}: its merge makes the dispatch server stale (${stales.join(', ')})`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1]?.endsWith('parallel-check.ts')) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
