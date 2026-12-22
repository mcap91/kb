/**
 * HO-0443 — `commitWorkItemRecord` and the `commit-record` MCP tool, plus
 * `commitPaths`'s compare-and-swap `HEAD` move. Real git repos in temp dirs
 * only (WK-0043 rule); synthetic ids in the 9xxx range, as the existing
 * admission tests use.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFile as execFileCb } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { commitPaths, commitWorkItemRecord } from '../packages/dispatch-core/src/commit-artifacts.js';
import { tools } from '../packages/dispatch-mcp/src/tools.js';

const execFile = promisify(execFileCb);

async function initRepo(dir: string): Promise<void> {
  await execFile('git', ['init'], { cwd: dir });
  await execFile('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

async function commitAll(dir: string, message: string): Promise<string> {
  await execFile('git', ['add', '-A'], { cwd: dir });
  await execFile('git', ['commit', '-m', message], { cwd: dir });
  return headSha(dir);
}

async function headSha(dir: string, ref = 'HEAD'): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', ref], { cwd: dir });
  return stdout.trim();
}

async function commitSubjects(dir: string, ref = 'HEAD'): Promise<string[]> {
  const { stdout } = await execFile('git', ['log', '--format=%s', ref], { cwd: dir });
  return stdout.trim().split('\n').filter((line) => line.length > 0);
}

async function commitFormat(dir: string, format: string, ref = 'HEAD'): Promise<string> {
  const { stdout } = await execFile('git', ['log', '-1', `--format=${format}`, ref], { cwd: dir });
  return stdout.trim();
}

async function commitFiles(dir: string, sha: string): Promise<string[]> {
  const { stdout } = await execFile('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', sha], { cwd: dir });
  return stdout.trim().split('\n').filter((line) => line.length > 0).sort();
}

async function statusPorcelain(dir: string): Promise<string> {
  const { stdout } = await execFile('git', ['status', '--porcelain'], { cwd: dir });
  return stdout;
}

/** A tracked-wiki fixture repo: `wiki/issues/WK-9001.md` committed, plus a seed file. */
async function makeTrackedRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-record-'));
  await initRepo(dir);
  await mkdir(join(dir, 'wiki', 'issues'), { recursive: true });
  await writeFile(join(dir, 'wiki', 'issues', 'WK-9001.md'), '# WK-9001\n\nFixture.\n');
  await writeFile(join(dir, 'other.txt'), 'seed\n');
  await commitAll(dir, 'init');
  return dir;
}

/** A nested-private wiki fixture: `wiki/` is its own git repo inside the outer one, gitignored. */
async function makeNestedRepo(): Promise<{ repo: string; wikiDir: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'kb-commit-record-nested-'));
  await initRepo(repo);
  await writeFile(join(repo, '.gitignore'), 'wiki/\n');
  await writeFile(join(repo, 'README.md'), '# fixture\n');
  await commitAll(repo, 'init');
  const wikiDir = join(repo, 'wiki');
  await mkdir(join(wikiDir, 'issues'), { recursive: true });
  await writeFile(join(wikiDir, 'issues', 'WK-9002.md'), '# WK-9002\n\nFixture.\n');
  await initRepo(wikiDir);
  await commitAll(wikiDir, 'wiki init');
  return { repo, wikiDir };
}

describe('commitWorkItemRecord', () => {
  it('commits only the record, leaving other dirty and staged files untouched', async () => {
    const dir = await makeTrackedRepo();
    try {
      await writeFile(join(dir, 'other.txt'), 'modified, not committed\n');
      await writeFile(join(dir, 'staged.txt'), 'staged content\n');
      await execFile('git', ['add', 'staged.txt'], { cwd: dir });
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9001.md'), '# WK-9001\n\nupdated.\n');

      const before = await headSha(dir);
      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9001', message: 'update status' });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.path).toBe('wiki/issues/WK-9001.md');
      expect(result.data.commit).not.toBeNull();

      const after = await headSha(dir);
      expect(after).not.toBe(before);
      expect(await commitFiles(dir, after)).toEqual(['wiki/issues/WK-9001.md']);
      expect(await commitFormat(dir, '%s')).toBe('record: WK-9001: update status');
      expect(await commitFormat(dir, '%an')).toBe('kb-dispatch');

      const status = await statusPorcelain(dir);
      expect(status).toMatch(/^ M other\.txt$/m);
      expect(status).toMatch(/^A {2}staged\.txt$/m);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('nested wiki: the commit lands in the wiki repo and the outer repo HEAD does not move', async () => {
    const { repo, wikiDir } = await makeNestedRepo();
    try {
      const outerBefore = await headSha(repo);
      const wikiBefore = await headSha(wikiDir);

      await writeFile(join(wikiDir, 'issues', 'WK-9002.md'), '# WK-9002\n\nupdated.\n');
      const result = await commitWorkItemRecord({ dir: repo, work_item: 'WK-9002', message: 'update' });
      expect(result.ok).toBe(true);

      expect(await headSha(repo)).toBe(outerBefore);
      expect(await headSha(wikiDir)).not.toBe(wikiBefore);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('a record with no change returns commit: null and makes no commit', async () => {
    const dir = await makeTrackedRepo();
    try {
      const before = await headSha(dir);
      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9001', message: 'no-op' });
      expect(result).toEqual({ ok: true, data: { commit: null, path: 'wiki/issues/WK-9001.md' } });
      expect(await headSha(dir)).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses malformed work_item values with MISSING_FIELD, naming work_item, and makes no commit', async () => {
    const dir = await makeTrackedRepo();
    try {
      const before = await headSha(dir);
      for (const workItem of ['WK-12', '../WK-9001', 'HO-9001']) {
        const result = await commitWorkItemRecord({ dir, work_item: workItem, message: 'x' });
        expect(result.ok, workItem).toBe(false);
        if (!result.ok) {
          expect(result.error, workItem).toBe('MISSING_FIELD');
          expect(result.message, workItem).toContain('work_item');
        }
      }
      expect(await headSha(dir)).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses malformed messages with MISSING_FIELD and makes no commit', async () => {
    const dir = await makeTrackedRepo();
    try {
      const before = await headSha(dir);
      const messages = ['', 'line one\nline two', 'a'.repeat(201)];
      for (const message of messages) {
        const result = await commitWorkItemRecord({ dir, work_item: 'WK-9001', message });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toBe('MISSING_FIELD');
      }
      expect(await headSha(dir)).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a missing record with FILE_NOT_FOUND', async () => {
    const dir = await makeTrackedRepo();
    try {
      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9099', message: 'x' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('FILE_NOT_FOUND');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a directory at the record path with FILE_NOT_FOUND', async () => {
    const dir = await makeTrackedRepo();
    try {
      await mkdir(join(dir, 'wiki', 'issues', 'WK-9003.md'));
      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9003', message: 'x' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('FILE_NOT_FOUND');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a symlink at the record path with FILE_NOT_FOUND', async () => {
    const dir = await makeTrackedRepo();
    try {
      await writeFile(join(dir, 'elsewhere.md'), 'target\n');
      await symlink(join(dir, 'elsewhere.md'), join(dir, 'wiki', 'issues', 'WK-9004.md'));
      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9004', message: 'x' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('FILE_NOT_FOUND');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a record reached through a symlinked wiki/issues directory with FILE_NOT_FOUND', async () => {
    const dir = await makeTrackedRepo();
    try {
      const realIssuesDir = join(dir, 'real-issues');
      await mkdir(realIssuesDir, { recursive: true });
      await writeFile(join(realIssuesDir, 'WK-9005.md'), '# WK-9005\n');
      await rm(join(dir, 'wiki', 'issues'), { recursive: true, force: true });
      await symlink(realIssuesDir, join(dir, 'wiki', 'issues'));

      const result = await commitWorkItemRecord({ dir, work_item: 'WK-9005', message: 'x' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('FILE_NOT_FOUND');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('bound to one id: a different id refuses FORBIDDEN_FIELD with no commit, and the bound id commits', async () => {
    const dir = await makeTrackedRepo();
    try {
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9006.md'), '# WK-9006\n');
      await commitAll(dir, 'add WK-9006');
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9001.md'), '# WK-9001\n\nupdated.\n');
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9006.md'), '# WK-9006\n\nupdated.\n');

      const before = await headSha(dir);
      const refused = await commitWorkItemRecord({ dir, work_item: 'WK-9006', message: 'x', boundWorkItem: 'WK-9001' });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error).toBe('FORBIDDEN_FIELD');
      expect(await headSha(dir)).toBe(before);

      const allowed = await commitWorkItemRecord({ dir, work_item: 'WK-9001', message: 'x', boundWorkItem: 'WK-9001' });
      expect(allowed.ok).toBe(true);
      expect(await headSha(dir)).not.toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commit-record MCP tool', () => {
  afterEach(() => {
    delete process.env.KB_SEAT_WORK_ITEM;
  });

  it('through the handler, with KB_SEAT_WORK_ITEM set, another id is refused and the bound id commits', async () => {
    const tool = tools.find((t) => t.name === 'commit-record');
    expect(tool).toBeTruthy();
    if (!tool) return;

    const dir = await makeTrackedRepo();
    try {
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9007.md'), '# WK-9007\n');
      await commitAll(dir, 'add WK-9007');
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9001.md'), '# WK-9001\n\nupdated.\n');
      await writeFile(join(dir, 'wiki', 'issues', 'WK-9007.md'), '# WK-9007\n\nupdated.\n');

      process.env.KB_SEAT_WORK_ITEM = 'WK-9001';

      const refused = (await tool.handler({ dir, work_item: 'WK-9007', message: 'x' })) as { ok: boolean; error?: string };
      expect(refused.ok).toBe(false);
      expect(refused.error).toBe('FORBIDDEN_FIELD');

      const allowed = (await tool.handler({ dir, work_item: 'WK-9001', message: 'x' })) as { ok: boolean };
      expect(allowed.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function resolveRealGit(): Promise<string> {
  const { stdout } = await execFile('which', ['git']);
  return stdout.trim();
}

/**
 * A `git` wrapper placed first on `PATH`: on its Nth `update-ref` call, up to
 * `maxIntercepts`, it makes a competing commit (adding a new file, never the
 * record) with the real git and the real index, then forwards the original
 * command to the real git unconditionally.
 */
async function makeGitWrapper(opts: { wrapperDir: string; realGit: string; repoDir: string; maxIntercepts: number }): Promise<void> {
  const counterFile = join(opts.wrapperDir, 'count');
  const wrapperPath = join(opts.wrapperDir, 'git');
  const script = `#!/usr/bin/env bash
if [ "$1" = "update-ref" ]; then
  prev=$(cat "${counterFile}" 2>/dev/null || echo 0)
  count=$((prev + 1))
  echo "$count" > "${counterFile}"
  if [ "$count" -le ${opts.maxIntercepts} ]; then
    file="${opts.repoDir}/competing-$count.txt"
    printf 'competing %s\\n' "$count" > "$file"
    env -u GIT_INDEX_FILE "${opts.realGit}" -C "${opts.repoDir}" add -- "$file"
    env -u GIT_INDEX_FILE "${opts.realGit}" -C "${opts.repoDir}" commit -q -m "competing commit $count"
  fi
fi
exec "${opts.realGit}" "$@"
`;
  await writeFile(wrapperPath, script, 'utf8');
  await chmod(wrapperPath, 0o755);
}

describe('commitPaths — a competing commit between the HEAD read and the move', () => {
  it('rebuilds once against a commit that lands mid-update-ref and keeps both commits on the branch', async () => {
    const dir = await makeTrackedRepo();
    const realGit = await resolveRealGit();
    const wrapperDir = await mkdtemp(join(tmpdir(), 'kb-git-wrapper-'));
    const originalPath = process.env.PATH;
    try {
      await makeGitWrapper({ wrapperDir, realGit, repoDir: dir, maxIntercepts: 1 });
      process.env.PATH = `${wrapperDir}:${originalPath}`;

      const recordPath = join(dir, 'wiki', 'issues', 'WK-9001.md');
      await writeFile(recordPath, '# WK-9001\n\nupdated.\n');

      const result = await commitPaths({ cwd: dir, paths: [recordPath], message: 'record: WK-9001: rebuild once' });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).not.toBeNull();

      const subjects = await commitSubjects(dir);
      expect(subjects).toContain('competing commit 1');
      expect(subjects).toContain('record: WK-9001: rebuild once');

      const { stdout: blob } = await execFile('git', ['show', 'HEAD:wiki/issues/WK-9001.md'], { cwd: dir });
      expect(blob).toContain('updated.');

      const { stdout: competingBlob } = await execFile('git', ['show', 'HEAD:competing-1.txt'], { cwd: dir });
      expect(competingBlob.trim()).toBe('competing 1');
    } finally {
      process.env.PATH = originalPath;
      await rm(wrapperDir, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails closed with FILE_WRITE_ERROR when HEAD moves again during the rebuild, keeping both competing commits', async () => {
    const dir = await makeTrackedRepo();
    const realGit = await resolveRealGit();
    const wrapperDir = await mkdtemp(join(tmpdir(), 'kb-git-wrapper-'));
    const originalPath = process.env.PATH;
    try {
      await makeGitWrapper({ wrapperDir, realGit, repoDir: dir, maxIntercepts: 2 });
      process.env.PATH = `${wrapperDir}:${originalPath}`;

      const recordPath = join(dir, 'wiki', 'issues', 'WK-9001.md');
      await writeFile(recordPath, '# WK-9001\n\nupdated again.\n');

      const before = await headSha(dir);
      const result = await commitPaths({ cwd: dir, paths: [recordPath], message: 'record: WK-9001: should fail' });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('FILE_WRITE_ERROR');

      const subjects = await commitSubjects(dir);
      expect(subjects).toContain('competing commit 1');
      expect(subjects).toContain('competing commit 2');
      expect(subjects.some((s) => s.startsWith('record: WK-9001'))).toBe(false);
      expect(await headSha(dir)).not.toBe(before);
    } finally {
      process.env.PATH = originalPath;
      await rm(wrapperDir, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});
