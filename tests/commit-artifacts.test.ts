/**
 * WK-0132 Slice 1 (DEC-0038) — `commitArtifacts` tests.
 *
 * Covers the pipeline's post-run auto-commit of `wiki/handoffs/HO-XXXX.md`
 * + `wiki/handoffs/HO-XXXX.response.md`: two-path-only isolation under a
 * dirty real index/working tree, pinned identity + templated message,
 * silent no-op when nothing changed, and warn-not-fail on a non-git target.
 * Real git repos in temp dirs — no personal/absolute paths in fixtures
 * (WK-0043 rule).
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { commitArtifacts, hostPathRoots, redactHostPaths } from '../packages/dispatch-core/src/commit-artifacts.js';
import { CANONICAL_CLONE_ROOT, DEFAULT_CLONE_ROOT } from '../packages/dispatch-core/src/clone.js';

const execFile = promisify(execFileCallback);

async function initRepo(dir: string): Promise<void> {
  await execFile('git', ['init', dir]);
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await mkdir(join(dir, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(dir, 'dummy.txt'), 'seed\n');
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function headSha(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

async function commitFiles(dir: string, sha: string): Promise<string[]> {
  const { stdout } = await execFile(
    'git',
    ['diff-tree', '--no-commit-id', '--name-only', '-r', sha],
    { cwd: dir },
  );
  return stdout.trim().split('\n').filter((line) => line.length > 0).sort();
}

async function commitFormat(dir: string, format: string): Promise<string> {
  const { stdout } = await execFile('git', ['log', '-1', `--format=${format}`], { cwd: dir });
  return stdout.trim();
}

async function statusPorcelain(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['status', '--porcelain'], { cwd: dir });
  return stdout;
}

let repoDir: string;

beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'kb-commit-artifacts-'));
  await initRepo(repoDir);
});

afterEach(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

describe('commitArtifacts (WK-0132 Slice 1, DEC-0038)', () => {
  it('commits exactly the two artifact paths, excluding staged and unstaged unrelated dirt', async () => {
    // Dirty the REAL index/working tree with unrelated content that must
    // survive untouched (DEC-0038 isolation contract).
    await writeFile(join(repoDir, 'staged-unrelated.txt'), 'staged dirt\n');
    await execFile('git', ['add', 'staged-unrelated.txt'], { cwd: repoDir });
    await writeFile(join(repoDir, 'untracked-unrelated.txt'), 'untracked dirt\n');

    await writeFile(join(repoDir, 'wiki', 'handoffs', 'HO-0034.response.md'), '# response\n');
    await writeFile(
      join(repoDir, 'wiki', 'handoffs', 'HO-0034.md'),
      '---\nid: "HO-0034"\n---\n\nbody\n',
    );

    const beforeHead = await headSha(repoDir);

    await commitArtifacts({
      dir: repoDir,
      handoffId: 'HO-0034',
      outcome: 'delivered',
      model: 'qwen3:8b',
    });

    const afterHead = await headSha(repoDir);
    expect(afterHead).not.toBe(beforeHead);
    expect(await commitFiles(repoDir, afterHead)).toEqual([
      'wiki/handoffs/HO-0034.md',
      'wiki/handoffs/HO-0034.response.md',
    ]);

    // The unrelated dirt (both staged and untracked) must still be dirty —
    // the isolated index must never have touched the real one.
    const status = await statusPorcelain(repoDir);
    expect(status).toMatch(/^A\s+staged-unrelated\.txt$/m);
    expect(status).toMatch(/^\?\?\s+untracked-unrelated\.txt$/m);

    // Real index must be clean for the artifact paths after auto-commit
    const responsePath = join(repoDir, 'wiki', 'handoffs', 'HO-0034.response.md');
    const hoPath = join(repoDir, 'wiki', 'handoffs', 'HO-0034.md');
    const { stdout: postStatus } = await execFile(
      'git',
      ['status', '--porcelain', '--', responsePath, hoPath],
      { cwd: repoDir },
    );
    expect(postStatus.trim()).toBe('');
  });

  it('pins the kb-dispatch identity and the templated commit message', async () => {
    await writeFile(join(repoDir, 'wiki', 'handoffs', 'HO-0099.response.md'), '# response\n');
    await writeFile(join(repoDir, 'wiki', 'handoffs', 'HO-0099.md'), '---\nid: "HO-0099"\n---\n');

    await commitArtifacts({
      dir: repoDir,
      handoffId: 'HO-0099',
      outcome: 'delivered',
      model: 'qwen3:8b',
    });

    expect(await commitFormat(repoDir, '%an <%ae>')).toBe('kb-dispatch <dispatch@kb.local>');
    expect(await commitFormat(repoDir, '%s')).toBe('chore: dispatch HO-0099 delivered (qwen3:8b)');
  });

  it('is a silent no-op when neither artifact path has changes', async () => {
    const beforeHead = await headSha(repoDir);

    await commitArtifacts({
      dir: repoDir,
      handoffId: 'HO-0001',
      outcome: 'delivered',
      model: 'qwen3:8b',
    });

    expect(await headSha(repoDir)).toBe(beforeHead);
  });

  it('warns but never fails the run when the target dir is not a git repo', async () => {
    const notARepo = await mkdtemp(join(tmpdir(), 'kb-commit-artifacts-not-a-repo-'));
    try {
      await expect(
        commitArtifacts({
          dir: notARepo,
          handoffId: 'HO-0002',
          outcome: 'delivered',
          model: 'qwen3:8b',
          verbose: false,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(notARepo, { recursive: true, force: true });
    }
  });
});

describe('redactHostPaths', () => {
  const ROOTS = [
    { from: '/h/u', to: '~' },
    { from: '/h/u/r', to: '.' },
    { from: '/h/u/.kb-dispatch/clones', to: '~/.kb-dispatch/clones' },
  ];

  it('rewrites a root to its replacement, bounded to whole path segments', () => {
    expect(redactHostPaths('/h/u/x', ROOTS)).toBe('~/x');
    expect(redactHostPaths('/h/u', ROOTS)).toBe('~');
    expect(redactHostPaths('/h/u2/x', ROOTS)).toBe('/h/u2/x');
    expect(redactHostPaths('file:///h/u/x', ROOTS)).toBe('file://~/x');
  });

  it('prefers the longest matching root', () => {
    expect(redactHostPaths('/h/u/r/a', ROOTS)).toBe('./a');
    expect(redactHostPaths('/h/u/.kb-dispatch/clones/RUN-1/a', ROOTS)).toBe('~/.kb-dispatch/clones/RUN-1/a');
  });

  it('ignores a root of "/" or "" and returns unmatched text unchanged', () => {
    expect(redactHostPaths('/h/u/x', [{ from: '/', to: 'ROOT' }, { from: '', to: 'EMPTY' }])).toBe('/h/u/x');
    expect(redactHostPaths('nothing to see here', ROOTS)).toBe('nothing to see here');
  });

  it('boundary cases: a longer path segment, and a literal "." extension, are not matches', () => {
    expect(redactHostPaths('/mnt/h/u/x', ROOTS)).toBe('/mnt/h/u/x');
    expect(redactHostPaths('/h/u.git', ROOTS)).toBe('/h/u.git');
    expect(redactHostPaths('/h/u+x', ROOTS)).toBe('/h/u+x');
  });

  it('a sentence-ending "." after the match is a boundary, but is not consumed by the match', () => {
    expect(redactHostPaths('cannot read /h/u.', ROOTS)).toBe('cannot read ~.');
    expect(redactHostPaths('/h/u/a.', ROOTS)).toBe('~/a.');
  });

  it('cuts a trailing "/" from a root before matching', () => {
    expect(redactHostPaths('/h/u/x', [{ from: '/h/u/', to: '~' }])).toBe('~/x');
  });

  it('never matches a root inside a longer Unicode-letter segment', () => {
    expect(redactHostPaths('/h/josé/x', [{ from: '/h/jos', to: '~' }])).toBe('/h/josé/x');
  });

  it('never throws', () => {
    expect(() => redactHostPaths('', [])).not.toThrow();
    expect(redactHostPaths('', [])).toBe('');
  });

  describe('ANSI CSI stripping (WK-0368 s3)', () => {
    const HOME_ROOT = [{ from: '/h/u', to: '~' }];

    it('strips a raw ANSI SGR sequence immediately before a path, so the boundary check still matches', () => {
      expect(
        redactHostPaths(
          'Using CPython 3.13.12 interpreter at: \x1b[36m/h/u/miniforge3/bin/python3.13\x1b[39m',
          HOME_ROOT,
        ),
      ).toBe('Using CPython 3.13.12 interpreter at: ~/miniforge3/bin/python3.13');
    });

    it('strips a multi-parameter raw ANSI sequence', () => {
      expect(redactHostPaths('\x1b[1;36m/h/u/x\x1b[0m', HOME_ROOT)).toBe('~/x');
    });

    it('strips the JSON-escaped form (literal six-character \\u001b text, not a real ESC byte)', () => {
      expect(redactHostPaths('"reason": "\\u001b[36m/h/u/x\\u001b[39m"', HOME_ROOT)).toBe('"reason": "~/x"');
    });

    it('leaves a bare ESC with no following "[" unchanged, aside from path rewriting', () => {
      expect(redactHostPaths('has \x1bnoBracket /h/u/x', HOME_ROOT)).toBe('has \x1bnoBracket ~/x');
    });

    it('still strips ANSI sequences with no roots to rewrite', () => {
      expect(redactHostPaths('plain \x1b[36mtext\x1b[39m', [])).toBe('plain text');
    });
  });
});

describe('hostPathRoots', () => {
  let savedHome: string | undefined;
  let fakeHome: string;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    fakeHome = await mkdtemp(join(tmpdir(), 'kb-host-path-roots-home-'));
  });

  afterEach(async () => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    await rm(fakeHome, { recursive: true, force: true });
  });

  it('lists the resolved dir, its realpath (when a symlink), the clone root, then the home folder', async () => {
    process.env.HOME = fakeHome;
    const realRepoDir = await mkdtemp(join(tmpdir(), 'kb-host-path-roots-repo-'));
    const linkPath = join(tmpdir(), `kb-host-path-roots-link-${process.pid}-${Date.now()}`);
    await symlink(realRepoDir, linkPath);
    try {
      const roots = await hostPathRoots(linkPath);
      expect(roots[0]).toEqual({ from: linkPath, to: '.' });
      expect(roots[1]).toEqual({ from: realRepoDir, to: '.' });
      const cloneRootIndex = roots.findIndex((r) => r.from === CANONICAL_CLONE_ROOT);
      expect(cloneRootIndex).toBeGreaterThan(1);
      expect(roots[cloneRootIndex]).toEqual({ from: CANONICAL_CLONE_ROOT, to: DEFAULT_CLONE_ROOT });
      const homeIndex = roots.findIndex((r) => r.to === '~');
      expect(homeIndex).toBeGreaterThan(cloneRootIndex);
      expect(roots[homeIndex]).toEqual({ from: fakeHome, to: '~' });
    } finally {
      await rm(realRepoDir, { recursive: true, force: true });
      await rm(linkPath, { force: true });
    }
  });

  it('cuts a trailing "/" from HOME before using it as a root', async () => {
    process.env.HOME = `${fakeHome}/`;
    const otherDir = await mkdtemp(join(tmpdir(), 'kb-host-path-roots-other-'));
    try {
      const roots = await hostPathRoots(otherDir);
      const homeRoot = roots.find((r) => r.to === '~');
      expect(homeRoot).toEqual({ from: fakeHome, to: '~' });
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it('gives only the resolved path for a dir that does not exist, and does not throw', async () => {
    process.env.HOME = fakeHome;
    const missing = join(fakeHome, 'does-not-exist');
    const roots = await hostPathRoots(missing);
    expect(roots[0]).toEqual({ from: missing, to: '.' });
    expect(roots.filter((r) => r.to === '.')).toHaveLength(1);
  });
});
