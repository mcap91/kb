/**
 * WK-0159 — real-bwrap jail integration tests: pipeline.ts's ACTUAL
 * multi-step sequencing (step 9b write_scope skeleton, step 9c nested-private
 * wiki mount-target skeleton, step 12d `buildBwrapPlan`) against a REAL
 * `bwrap` binary and a REAL read-only git clone.
 *
 * Closes the coverage gap that let WK-0088 (worker-infra dir ro-bound, every
 * implement dispatch broken since S5) and WK-0149 (bwrap mkdir on a
 * read-only nested-private clone) ship undetected:
 *   - `dispatch-v2-jail.test.ts` asserts argv/plan SHAPE only, never executes it.
 *   - `dispatch-v2-spawn.test.ts` executes a real child process but against a
 *     fake `bwrap` stand-in script on PATH (deliberately, per its own
 *     DEC-0009 comment) — real sandbox semantics (ro-binds, mount-target
 *     existence, tmpfs) are never exercised.
 *   - `dispatch-v2-enforcement.test.ts`'s live tier runs real bwrap but is
 *     gated behind `KB_DISPATCH_LIVE_TESTS` and does not target the
 *     nested-private mount-target-mkdir sequencing WK-0149 broke.
 *
 * This file drives the EXPORTED skeleton functions
 * (`precreateWriteScopeSkeleton` / `precreateWikiMountSkeleton`, extracted
 * from pipeline.ts by WK-0163) + `buildBwrapPlan` (jail.ts) + a REAL `bwrap`
 * spawn via `spawnIsolated` (the same spawn primitive pipeline.ts itself
 * calls) — never a hand-copied re-implementation of pipeline.ts's own
 * sequencing.
 *
 * Does NOT duplicate WK-0163's own within-root/symlink-traversal coverage
 * (GPT findings 1-2): `tests/dispatch-v2-write-scope-chain.test.ts` already
 * owns those five ancestor-chain scenarios against `validateWriteScopeChain`
 * and `precreateWriteScopeSkeleton` directly, at the unit level, for both the
 * mother repo and the clone call sites. This file only adds the REAL bwrap
 * execution angle: does the jail actually start, can a worker write within
 * write_scope, and is the ro-bound wiki root actually refused.
 *
 * No personal/absolute paths in fixtures (WK-0043 rule) — every path below
 * is a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkWriteScopeMountGuard, familyWriteScope, precreateWriteScopeSkeleton, precreateWikiMountSkeleton, runDispatch } from '../packages/dispatch-core/src/pipeline.js';
import { classifyStage, runStageScript } from '../packages/dispatch-core/src/delivery.js';
import { buildBwrapPlan } from '../packages/dispatch-core/src/jail.js';
import { checkMaskPathsNotSymlinks, createClone, removeClone } from '../packages/dispatch-core/src/clone.js';
import * as execDirectModule from '../packages/dispatch-core/src/exec-direct.js';
import { ok as dispatchOk } from '../packages/dispatch-core/src/errors.js';
import { spawnIsolated, type SpawnResult } from '../packages/dispatch-core/src/spawn-isolated.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import * as tierModule from '../packages/dispatch-core/src/tier.js';

/**
 * Pin the `pi` CLI to a SYSTEM_ROOTS path for the `command -v pi` probe in
 * `resolveToolchainPaths` (pipeline.ts). On a dev host `pi` lives under the
 * real `$HOME`; when the suite runs with `$HOME` pointed at an empty dir its
 * resolved path falls outside every mountable root and runDispatch refuses
 * `CLI_PATH_NOT_MOUNTABLE` before spawnIsolated (the seam under test) is
 * reached. spawnIsolated is mocked below, so the faked path never runs.
 */
function stubPiCliOnPath(): void {
  const real = execDirectModule.execBash;
  vi.spyOn(execDirectModule, 'execBash').mockImplementation(async (opts) => {
    if (opts.scriptContent === 'command -v pi 2>/dev/null') {
      return dispatchOk({ stdout: '/usr/bin/pi', stderr: '', exitCode: 0 });
    }
    return real(opts);
  });
}
import { slicesSection } from './helpers/slice-fixture.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

// ---------------------------------------------------------------------------
// Bwrap availability gate — FUNCTIONAL probe (WK-0159 rewrite plan item 2),
// NOT `which bwrap`: a binary can be installed yet still be kernel-blocked
// (AppArmor's unprivileged-userns restriction on Ubuntu 24.04+ — tier.ts's
// own APPARMOR_REMEDIATION_TEXT). `bwrap --ro-bind / / true` is a harmless,
// read-only, no-op sandbox round trip: it never mutates anything, it only
// proves the kernel will let bwrap construct a namespace at all.
//
// Computed once at module-collection time, synchronously, so
// `describe.skipIf` below can consume a plain boolean — mirrors
// dispatch-v2-spawn.test.ts's own `describe.skipIf(process.platform ===
// 'win32')` convention. Skip posture mirrors dispatch-v2-enforcement.test.ts:
// skip LOUDLY (a real console.warn, printed on every run until it passes),
// never silently.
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
  console.warn(
    'SKIPPED: "real bwrap jail integration (WK-0159)" requires a working bwrap ' +
      '(binary installed AND the kernel actually permits it to construct a user ' +
      'namespace — a live `bwrap --ro-bind / / true` round trip failed, not just ' +
      '`which bwrap`). If bwrap is installed but blocked by AppArmor on Ubuntu ' +
      "24.04+, see tier.ts's APPARMOR_REMEDIATION_TEXT for the fix.",
  );
}

// ---------------------------------------------------------------------------
// Shared git fixture helpers (mirrors dispatch-v2-base-drift.test.ts's own
// initRepo/commitAll pattern).
// ---------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd }).toString().trim();
}

function initRepo(dir: string): void {
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
}

function commitAll(dir: string, message: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function readFixtureFile(name: string): string {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

// ---------------------------------------------------------------------------
// Real bwrap jail integration — both wiki shapes (WK-0159 rewrite plan item 1)
// ---------------------------------------------------------------------------

describe.skipIf(!BWRAP_FUNCTIONAL)('real bwrap jail integration (WK-0159)', () => {
  describe('tracked wiki shape (wiki/ committed in the same repo, mirrors dispatch-v2-base-drift.test.ts)', () => {
    let motherRepo: string;
    let clonePath: string;
    const writeScope = ['src/'];

    beforeEach(async () => {
      motherRepo = await createTempDir('kb-jail-integration-tracked-');
      initRepo(motherRepo);
      await writeFile(join(motherRepo, 'README.md'), '# fixture\n');
      await mkdir(join(motherRepo, 'wiki', 'issues'), { recursive: true });
      await writeFile(join(motherRepo, 'wiki', 'issues', 'WK-9159.md'), '# fixture WK\n');
      commitAll(motherRepo, 'init');

      clonePath = await createTempDir('kb-jail-integration-tracked-clone-');
      // git clone requires an empty (or nonexistent) target -- mkdtemp's
      // freshly-created empty dir satisfies that.
      execFileSync('git', ['clone', motherRepo, clonePath]);

      const skeleton = await precreateWriteScopeSkeleton(writeScope, clonePath);
      if (!skeleton.ok) throw new Error(`fixture precreateWriteScopeSkeleton failed: ${skeleton.message}`);
      await precreateWikiMountSkeleton('tracked', clonePath);
    });

    afterEach(async () => {
      await rm(motherRepo, { recursive: true, force: true });
      await rm(clonePath, { recursive: true, force: true });
    });

    it('starts the jail and lets the worker write a new file within write_scope', async () => {
      const plan = buildBwrapPlan({
        clonePath,
        writeScope,
        wikiShape: 'tracked',
        mode: 'implement',
        command: ['bash', '-c', 'echo hello > src/testfile.txt'],
      });
      const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // A nonzero bwrap exit here would mean bwrap itself failed to
      // construct the sandbox (a mount error) -- exitCode 0 proves the jail
      // both started AND the inner write succeeded.
      expect(result.data.exitCode).toBe(0);
      expect(existsSync(join(clonePath, 'src', 'testfile.txt'))).toBe(true);
    });

    it('never exposes secret-shaped host env vars inside the jail, and pins TMPDIR to the jail tmpfs (WK-0297)', async () => {
      process.env.KB_TEST_PLANTED_TOKEN = 'leaked-secret';
      try {
        const plan = buildBwrapPlan({
          clonePath,
          writeScope,
          wikiShape: 'tracked',
          mode: 'implement',
          command: ['bash', '-c', 'env; echo "TMPDIR_IS=$TMPDIR"'],
        });
        const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.exitCode).toBe(0);
        expect(result.data.stdout).not.toContain('KB_TEST_PLANTED_TOKEN');
        expect(result.data.stdout).toContain('TMPDIR_IS=/tmp');
      } finally {
        delete process.env.KB_TEST_PLANTED_TOKEN;
      }
    });

    it('never exposes an unrecognized-name host secret inside the jail; PATH and HOME survive (WK-0298)', async () => {
      process.env.KB_TEST_DATABASE_URL = 'postgres://admin:hunter2@db.internal/prod';
      try {
        const plan = buildBwrapPlan({
          clonePath,
          writeScope,
          wikiShape: 'tracked',
          mode: 'implement',
          command: ['bash', '-c', 'env; echo "PATH_IS=$PATH"; echo "HOME_IS=$HOME"'],
        });
        const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.exitCode).toBe(0);
        expect(result.data.stdout).not.toContain('KB_TEST_DATABASE_URL');
        expect(result.data.stdout).not.toContain('hunter2');
        expect(result.data.stdout).toContain(`PATH_IS=${process.env.PATH}`);
        expect(result.data.stdout).toContain(`HOME_IS=${process.env.HOME}`);
      } finally {
        delete process.env.KB_TEST_DATABASE_URL;
      }
    });

    it('refuses a write into the ro-bound wiki dir (part of the whole-clone ro-bind, not in write_scope)', async () => {
      const plan = buildBwrapPlan({
        clonePath,
        writeScope,
        wikiShape: 'tracked',
        mode: 'implement',
        command: ['bash', '-c', 'echo hello > wiki/testfile.txt'],
      });
      const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.exitCode).not.toBe(0);
      expect(result.data.stderr.toLowerCase()).toContain('read-only file system');
      expect(existsSync(join(clonePath, 'wiki', 'testfile.txt'))).toBe(false);
    });
  });

  describe('nested-private wiki shape (wiki/ gitignored, its own repo -- WK-0149 class, mirrors dispatch-v2-base-drift.test.ts)', () => {
    let motherRepo: string;
    let wikiDir: string;
    let clonePath: string;
    const writeScope = ['src/'];

    beforeEach(async () => {
      motherRepo = await createTempDir('kb-jail-integration-nested-');
      // .gitignore must exist before `git add -A`, or git records wiki/ as
      // an embedded gitlink instead of leaving it untracked (mirrors
      // dispatch-v2-base-drift.test.ts's own fixture comment).
      await writeFile(join(motherRepo, '.gitignore'), 'wiki/\n');
      initRepo(motherRepo);
      await writeFile(join(motherRepo, 'README.md'), '# fixture\n');
      commitAll(motherRepo, 'init');

      wikiDir = join(motherRepo, 'wiki');
      await mkdir(join(wikiDir, 'issues'), { recursive: true });
      await writeFile(join(wikiDir, 'issues', 'WK-9159.md'), '# fixture WK\n');
      initRepo(wikiDir);
      commitAll(wikiDir, 'wiki init');

      clonePath = await createTempDir('kb-jail-integration-nested-clone-');
      execFileSync('git', ['clone', motherRepo, clonePath]);
      // Sanity precondition: wiki/ is gitignored in motherRepo, so the clone
      // must NOT carry it -- this is exactly WK-0149's bug scenario (the
      // bwrap mount TARGET does not exist until step 9c creates it).
      expect(existsSync(join(clonePath, 'wiki'))).toBe(false);

      const skeleton = await precreateWriteScopeSkeleton(writeScope, clonePath);
      if (!skeleton.ok) throw new Error(`fixture precreateWriteScopeSkeleton failed: ${skeleton.message}`);
      await precreateWikiMountSkeleton('nested-private', clonePath);
      // Confirms step 9c actually did its job before any bwrap plan is built.
      expect(existsSync(join(clonePath, 'wiki'))).toBe(true);
    });

    afterEach(async () => {
      await rm(motherRepo, { recursive: true, force: true });
      await rm(clonePath, { recursive: true, force: true });
    });

    it('starts the jail with the wiki mount-target pre-created, and lets the worker write within write_scope', async () => {
      const plan = buildBwrapPlan({
        clonePath,
        writeScope,
        wikiShape: 'nested-private',
        motherWikiPath: wikiDir,
        mode: 'implement',
        command: ['bash', '-c', 'echo hello > src/testfile.txt'],
      });
      const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.exitCode).toBe(0);
      expect(existsSync(join(clonePath, 'src', 'testfile.txt'))).toBe(true);
    });

    it('refuses a write into the ro-bound mother-wiki mount', async () => {
      const plan = buildBwrapPlan({
        clonePath,
        writeScope,
        wikiShape: 'nested-private',
        motherWikiPath: wikiDir,
        mode: 'implement',
        command: ['bash', '-c', 'echo hello > wiki/testfile.txt'],
      });
      const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.exitCode).not.toBe(0);
      expect(result.data.stderr.toLowerCase()).toContain('read-only file system');
      // The REAL mother-repo wiki dir on the host must be untouched -- the
      // clone's mount is a read-only VIEW of it, not a copy a worker could
      // corrupt.
      expect(existsSync(join(wikiDir, 'testfile.txt'))).toBe(false);
    });

    // -----------------------------------------------------------------------
    // RED-VERIFICATION (WK-0159 rewrite plan item 5) -- performed once,
    // manually, LOCALLY on 2026-09-27. NOT committed, NOT encoded as an
    // automated test (that would require neutralizing production code at
    // runtime, which this task's constraints forbid landing):
    //
    //   1. Temporarily edited pipeline.ts's `precreateWikiMountSkeleton` to a
    //      no-op body (kept both params referenced via `void` to satisfy
    //      noUnusedParameters).
    //   2. Re-ran the full file (`npx vitest run tests/dispatch-v2-jail-integration.test.ts`).
    //      3 of 5 tests went red: both nested-private `it`s above, plus the
    //      fake-tier `runDispatch()` wiring test below (its fixture also uses
    //      the nested-private shape) -- all three failed on this file's OWN
    //      `existsSync(<clone>/wiki)` precondition checks (the `beforeEach`
    //      assertion right above this comment, and the wiring test's
    //      `sawWikiDirAtSpawnTime` assertion), since the mkdir this test
    //      depends on no longer ran. The two tracked-shape `it`s in the
    //      sibling describe block above were UNAFFECTED (still green) --
    //      tracked shape never calls the nested-private branch of
    //      `precreateWikiMountSkeleton`.
    //   3. To also confirm the underlying REAL bwrap failure text (not just
    //      this file's own precondition), temporarily commented out that one
    //      `beforeEach` assertion and added a throwaway `console.log` of
    //      `result.data.{stderr,exitCode}` in the "starts the jail..." `it`,
    //      then re-ran just that test. Captured verbatim:
    //        exitCode: 1
    //        stderr: "bwrap: Can't mkdir /tmp/kb-jail-integration-nested-clone-U2DWSd/wiki: Read-only file system\n"
    //      -- byte-for-byte the same failure WK-0149 originally captured
    //      (`bwrap: Can't mkdir <clone>/wiki: Read-only file system`, exit 1).
    //   4. Reverted every temporary edit: the pipeline.ts neutralization, the
    //      commented-out precondition, and the throwaway console.log calls.
    //      `git diff packages/dispatch-core/src/pipeline.ts` showed no
    //      changes and `git status --porcelain` showed only this test file
    //      as untracked before continuing.
    //
    // This reproduces the exact WK-0149 root cause on nested-private tests
    // only, and confirms the CURRENT (unmodified) pipeline.ts -- exercised by
    // every `it` in this file -- is what fixes it.
    // -----------------------------------------------------------------------
  });
});

// ---------------------------------------------------------------------------
// Live bwrap proof that the final `.git` ro-bind actually closes the write
// path in a REAL sandbox, for the shape every host-validation jail uses (no
// `writeScope`, whole clone rw) and under a tracked-symlink bind-order
// attack (cold-check probe: a former post-step mask order let
// `.claude -> .git` make `.git` writable again).
// ---------------------------------------------------------------------------

describe.skipIf(!BWRAP_FUNCTIONAL)('real bwrap jail integration -- .git read-only', () => {
  let motherRepo: string;
  let clonePath: string;

  beforeEach(async () => {
    motherRepo = await createTempDir('kb-git-rolock-mother-');
    initRepo(motherRepo);
    await writeFile(join(motherRepo, 'README.md'), '# fixture\n');
    commitAll(motherRepo, 'init');
    clonePath = await createTempDir('kb-git-rolock-clone-');
    execFileSync('git', ['clone', motherRepo, clonePath]);
  });

  afterEach(async () => {
    await rm(motherRepo, { recursive: true, force: true });
    await rm(clonePath, { recursive: true, force: true });
  });

  it('host-validation step plan (whole clone rw, no writeScope): a write to .git/config fails read-only, "git status" still runs, and a write to a root-level file succeeds', async () => {
    const plan = buildBwrapPlan({
      clonePath,
      unshareNet: true,
      command: [
        'bash',
        '-c',
        [
          'echo planted >> .git/config; echo "GIT_CONFIG_WRITE=$?"',
          'git status --porcelain >/dev/null 2>&1; echo "GIT_STATUS=$?"',
          'echo ok > root-level.txt; echo "ROOT_WRITE=$?"',
        ].join('\n'),
      ],
    });
    const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.stdout).toContain('GIT_CONFIG_WRITE=1');
    expect(result.data.stderr.toLowerCase()).toContain('read-only file system');
    expect(result.data.stdout).toContain('GIT_STATUS=0');
    expect(result.data.stdout).toContain('ROOT_WRITE=0');
    expect(existsSync(join(clonePath, 'root-level.txt'))).toBe(true);
  });

  // Why: the bite proof -- a tracked `.claude -> .git` symlink is planted
  // directly on the already-created clone (never through createClone, which
  // now refuses it on its own -- this isolates the JAIL's bind-order
  // mechanism from clone.ts's separate point-in-time gate). Under a former
  // post-step mask order, the probe captured `.git/config` becoming
  // writable; with the mask moved before the final unconditional `.git`
  // bind, it stays read-only.
  it('tracked .claude -> .git and wiki -> .git symlinks: .git/config still stays read-only', async () => {
    await symlink('.git', join(clonePath, '.claude'));
    await symlink('.git', join(clonePath, 'wiki'));
    const plan = buildBwrapPlan({
      clonePath,
      unshareNet: true,
      command: ['bash', '-c', 'echo planted >> .git/config; echo "EXIT=$?"'],
    });
    const result = await spawnIsolated(plan, { timeoutMs: 10_000 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.stdout).toContain('EXIT=1');
    expect(result.data.stderr.toLowerCase()).toContain('read-only file system');
  });
});

// ---------------------------------------------------------------------------
// Live bwrap proof of the one file-or-directory rule, per family: under a
// directory entry, rm and mv (within the entry and across two directory
// entries) succeed; an exact-file entry can be neither deleted nor moved;
// the stage step then classifies the result clean, and a later out-of-scope
// write classifies out_of_scope.
// ---------------------------------------------------------------------------

describe.skipIf(!BWRAP_FUNCTIONAL)('real bwrap jail integration -- write_scope file-or-directory pinning', () => {
  if (!BWRAP_FUNCTIONAL) {
    console.warn(
      'SKIPPED: the write_scope file-or-directory pinning block requires a working bwrap ' +
        '(see the functional-probe warning above for the fix).',
    );
  }

  const writeScope = ['src/', 'out/', 'lib/keep.ts'];

  async function setupFixtureClone(): Promise<{ motherRepo: string; clonePath: string; baseSha: string }> {
    const motherRepo = await createTempDir('kb-jail-kind-mother-');
    initRepo(motherRepo);
    await mkdir(join(motherRepo, 'src'), { recursive: true });
    await writeFile(join(motherRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(motherRepo, 'src', 'b.ts'), 'export const b = 1;\n');
    await writeFile(join(motherRepo, 'src', 'c.ts'), 'export const c = 1;\n');
    await mkdir(join(motherRepo, 'out'), { recursive: true });
    await writeFile(join(motherRepo, 'out', '.keep'), '');
    await mkdir(join(motherRepo, 'lib'), { recursive: true });
    await writeFile(join(motherRepo, 'lib', 'keep.ts'), 'export const keep = 1;\n');
    const baseSha = commitAll(motherRepo, 'init');

    const clonePath = await createTempDir('kb-jail-kind-clone-');
    execFileSync('git', ['clone', motherRepo, clonePath]);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: clonePath });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: clonePath });

    const skeleton = await precreateWriteScopeSkeleton(writeScope, clonePath);
    if (!skeleton.ok) throw new Error(`fixture precreateWriteScopeSkeleton failed: ${skeleton.message}`);

    return { motherRepo, clonePath, baseSha };
  }

  (['claude', 'codex', 'pi'] as const).forEach((family) => {
    describe(`family: ${family}`, () => {
      let motherRepo: string;
      let clonePath: string;
      let baseSha: string;

      beforeEach(async () => {
        ({ motherRepo, clonePath, baseSha } = await setupFixtureClone());
      });

      afterEach(async () => {
        await rm(motherRepo, { recursive: true, force: true });
        await rm(clonePath, { recursive: true, force: true });
      });

      async function runInJail(command: string): Promise<SpawnResult> {
        const scopedWriteScope = familyWriteScope(family, writeScope, clonePath);
        const plan = buildBwrapPlan({
          clonePath,
          writeScope: scopedWriteScope,
          wikiShape: 'tracked',
          mode: 'implement',
          command: ['bash', '-c', command],
        });
        const result = await spawnIsolated(plan, { timeoutMs: 10_000 });
        if (!result.ok) throw new Error(`spawnIsolated failed: ${result.message}`);
        return result.data;
      }

      it('rm and mv succeed within and across directory entries; the exact-file entry can be neither deleted nor moved; the stage classifies clean, then out_of_scope after an out-of-scope write', async () => {
        const rmA = await runInJail('rm src/a.ts');
        expect(rmA.exitCode).toBe(0);

        const mvB = await runInJail('mv src/b.ts src/b2.ts');
        expect(mvB.exitCode).toBe(0);

        const mvC = await runInJail('mv src/c.ts out/c.ts');
        expect(mvC.exitCode).toBe(0);

        const rmLib = await runInJail('rm lib/keep.ts');
        expect(typeof rmLib.exitCode).toBe('number');
        expect(rmLib.exitCode).not.toBe(0);
        expect(existsSync(join(clonePath, 'lib', 'keep.ts'))).toBe(true);

        const mvLib = await runInJail('mv lib/keep.ts lib/moved.ts');
        expect(typeof mvLib.exitCode).toBe('number');
        expect(mvLib.exitCode).not.toBe(0);
        expect(existsSync(join(clonePath, 'lib', 'keep.ts'))).toBe(true);

        const stageRun = await runStageScript({ clonePath, baseSha, attrSha: baseSha, writeScope });
        expect(stageRun.ok).toBe(true);
        if (!stageRun.ok) return;
        const verdict = classifyStage(stageRun.stage, writeScope);
        expect(verdict.kind).toBe('clean');
        expect(new Set(stageRun.stage.changedFiles)).toEqual(
          new Set(['src/a.ts', 'src/b.ts', 'src/b2.ts', 'src/c.ts', 'out/c.ts']),
        );

        await writeFile(join(clonePath, 'lib', 'other.ts'), 'export {};\n');
        const secondStage = await runStageScript({ clonePath, baseSha, attrSha: baseSha, writeScope });
        expect(secondStage.ok).toBe(true);
        if (!secondStage.ok) return;
        const secondVerdict = classifyStage(secondStage.stage, writeScope);
        expect(secondVerdict.kind).toBe('out_of_scope');
        if (secondVerdict.kind === 'out_of_scope') {
          expect(secondVerdict.offendingPaths).toContain('lib/other.ts');
        }
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Mount guard. Real git/symlink fixtures; never needs bwrap itself
// (`checkWriteScopeMountGuard` is pure realpath resolution), so this
// describe is NOT gated by BWRAP_FUNCTIONAL.
// ---------------------------------------------------------------------------

describe('checkWriteScopeMountGuard', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await createTempDir('kb-mount-guard-');
    initRepo(repo);
    await writeFile(join(repo, 'README.md'), '# fixture\n');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), '// a\n');
    await symlink('.', join(repo, 'alias'));
    await symlink('.git', join(repo, 'alias2'));
    await writeFile(join(repo, '.git', 'x'), 'x\n');
    commitAll(repo, 'init');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('refuses the clone root, <clone>/.git, a path inside .git, and a tracked symlink alias -> . pointing at the root', async () => {
    for (const entry of ['.', '.git', '.git/hooks', 'alias/']) {
      const result = await checkWriteScopeMountGuard([entry], repo);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error).toBe('STALE_WRITE_SCOPE');
      expect(result.message).toContain(JSON.stringify(entry));
    }
  });

  it('refuses a tracked symlink alias2 -> .git pointing into .git', async () => {
    const result = await checkWriteScopeMountGuard(['alias2/x'], repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('STALE_WRITE_SCOPE');
    expect(result.message).toContain('alias2/x');
  });

  it('proceeds for an ordinary nested mount (e.g. src/a.ts) -- the same plan without the aliases', async () => {
    const result = await checkWriteScopeMountGuard(['src/a.ts'], repo);
    expect(result.ok).toBe(true);
  });

  it('refuses a mount that contains <clone>/.git (the parent folder, via "..")', async () => {
    const result = await checkWriteScopeMountGuard(['..'], repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('STALE_WRITE_SCOPE');
    expect(result.message).toContain(JSON.stringify('..'));
  });

  it('refuses when ".git" cannot be resolved (EACCES on the clone root itself, not ENOENT), carrying the cause', async () => {
    await chmod(repo, 0o000);
    try {
      const result = await checkWriteScopeMountGuard([], repo);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('STALE_WRITE_SCOPE');
      expect(result.detail).toBeTruthy();
    } finally {
      await chmod(repo, 0o755);
    }
  });
});

// ---------------------------------------------------------------------------
// createClone's mask-path symlink refusal. Real git fixtures; never needs
// bwrap.
// ---------------------------------------------------------------------------

describe('createClone -- mask-path symlink refusal', () => {
  it.each([
    ['.claude', '.'],
    ['.claude', '.git'],
    ['.claude', 'evil'],
    ['.env', 'src/a.ts'],
  ])('refuses a clone whose tracked %s -> %s symlink exists, naming the path (no evidence of a worker ever running)', async (maskName, target) => {
    const motherRepo = await createTempDir('kb-mask-symlink-');
    try {
      initRepo(motherRepo);
      await writeFile(join(motherRepo, 'README.md'), '# fixture\n');
      await mkdir(join(motherRepo, 'src'), { recursive: true });
      await writeFile(join(motherRepo, 'src', 'a.ts'), '// a\n');
      await symlink(target, join(motherRepo, maskName));
      commitAll(motherRepo, 'init');

      const result = await createClone({ motherRepo, runId: `RUN-${randomUUID()}`, baseSha: 'HEAD' });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain(maskName);
    } finally {
      await rm(motherRepo, { recursive: true, force: true });
    }
  });

  it('a real .env file and .claude/ directory (not symlinks) are admitted and still masked, not refused', async () => {
    const motherRepo = await createTempDir('kb-mask-real-');
    try {
      initRepo(motherRepo);
      await writeFile(join(motherRepo, 'README.md'), '# fixture\n');
      await writeFile(join(motherRepo, '.env'), 'API_TOKEN=leaked\n');
      await mkdir(join(motherRepo, '.claude'), { recursive: true });
      await writeFile(join(motherRepo, '.claude', 'settings.json'), '{}\n');
      commitAll(motherRepo, 'init');

      const result = await createClone({ motherRepo, runId: `RUN-${randomUUID()}`, baseSha: 'HEAD' });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      await removeClone(result.data.clonePath);
    } finally {
      await rm(motherRepo, { recursive: true, force: true });
    }
  });

  it('checkMaskPathsNotSymlinks refuses when lstat on a mask path fails with a non-ENOENT error (EACCES on the clone root), carrying the cause', async () => {
    const clonePath = await createTempDir('kb-mask-eacces-');
    try {
      await chmod(clonePath, 0o000);
      try {
        const result = await checkMaskPathsNotSymlinks(clonePath);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.message).toContain('.env');
        expect(result.detail).toBeTruthy();
      } finally {
        await chmod(clonePath, 0o755);
      }
    } finally {
      await rm(clonePath, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Fake-tier wiring test through runDispatch() itself (WK-0159 rewrite plan
// item 3 / GPT finding 4).
//
// Mocks `spawnIsolated` + `probeBwrap` (tier.ts) so this runs on ANY host,
// with or without real bwrap -- the "real bwrap actually enforces read-only"
// claim is proven separately, above, by the real-bwrap describe block; THIS
// test instead proves `runDispatch()` ITSELF calls the skeleton functions in
// the right order through its own real wiring, not a hand-copied
// re-implementation of its steps (the gap GPT finding 4 flagged in the prior
// attempt: it called the extracted helpers directly, never runDispatch()).
//
// `preflight: false` skips the T27 diagnostic leg (this test cares about
// step 9b/9c/12d/13-14 ordering, not piVersion/AppArmor remediation text --
// dispatch-v2-e2e.test.ts's own dominant convention for wiring tests that
// don't need preflight specifics). `probeBwrap` MUST be mocked regardless of
// the preflight flag, since pipeline.ts's step 4b isolation-route gate runs
// UNCONDITIONALLY (D14: required enforcement, never bare-host) and would
// refuse NO_ISOLATION_ROUTE on any host lacking real bwrap before ever
// reaching the clone/skeleton steps this test targets.
// ---------------------------------------------------------------------------

describe('runDispatch() wiring -- skeleton functions run before plan build/spawn (WK-0159 rewrite plan item 3, fake-tier)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('the write_scope dir and the nested-private wiki mount-target already exist on disk by the time spawnIsolated (and, immediately before it in the same synchronous step, buildBwrapPlan) is invoked -- proving steps 9b/9c ran before plan build/spawn, not after or never', async () => {
    const repoRoot = await createTempDir('kb-jail-wiring-repo-');
    try {
      // Nested-private shape (WK-0149's own class) + a write_scope dir that
      // does not yet exist anywhere -- exercises BOTH skeleton functions in
      // one pass.
      await writeFile(join(repoRoot, '.gitignore'), 'wiki/\n');
      initRepo(repoRoot);
      await writeFile(join(repoRoot, 'README.md'), 'kb-jail-wiring-fixture\n');
      commitAll(repoRoot, 'init');

      const wikiDir = join(repoRoot, 'wiki');
      await mkdir(join(wikiDir, 'issues'), { recursive: true });
      await mkdir(join(wikiDir, 'initiatives'), { recursive: true });
      await mkdir(join(wikiDir, 'handoffs'), { recursive: true });
      await mkdir(join(wikiDir, '.dispatch'), { recursive: true });
      await writeFile(
        join(wikiDir, 'issues', 'WK-9159.md'),
        `---\nid: "WK-9159"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9159\n---\n\n# WK-9159: Fixture\n\n${slicesSection()}`,
      );
      await writeFile(
        join(wikiDir, 'initiatives', 'IN-9159.md'),
        '---\nid: "IN-9159"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9159: Fixture\n',
      );
      await writeFile(
        join(wikiDir, '.dispatch', 'models.json'),
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }, null, 2),
      );
      await writeFile(
        join(wikiDir, '.dispatch', 'backends.json'),
        JSON.stringify(
          { openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } },
          null,
          2,
        ),
      );
      await writeFile(join(wikiDir, '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }, null, 2));
      await writeHostConfig({ backends: { openrouter: null } });
      initRepo(wikiDir);
      const wikiSha = commitAll(wikiDir, 'wiki init');
      const headSha = git(repoRoot, 'rev-parse', 'HEAD');

      const hoRelPath = 'wiki/handoffs/HO-9159.md';
      const hoContent = `---
id: HO-9159
title: Jail wiring fixture
mode: implement
write_scope: ["src/"]
base_ref: null
base_sha: "${headSha}"
base_wiki_sha: "${wikiSha}"
web: false
credentials: []
data_mounts: []
read_first: []
vars: []
work_item: WK-9159
slice: s1
acceptance:
  - "AC-1: placeholder -- this HO is never actually dispatched to a real worker"
validation: ["true"]
status: draft
---

## Task
Placeholder fixture. spawnIsolated is mocked below, so no worker ever runs.
`;
      await writeFile(join(repoRoot, hoRelPath), hoContent, 'utf8');

      stubPiCliOnPath();
      vi.spyOn(tierModule, 'probeBwrap').mockResolvedValue({
        available: true,
        bwrapVersion: 'bubblewrap 0.9.0 (mocked)',
        unshareUserWorks: true,
        kernelVersion: 'test-kernel',
        usernsSysctl: null,
      });

      let sawWikiDirAtSpawnTime: boolean | undefined;
      let sawWriteScopeDirAtSpawnTime: boolean | undefined;
      let capturedClonePath: string | undefined;
      vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
        capturedClonePath = plan.cwd;
        sawWikiDirAtSpawnTime = existsSync(join(plan.cwd, 'wiki'));
        sawWriteScopeDirAtSpawnTime = existsSync(join(plan.cwd, 'src'));
        if (opts?.stdoutLogPath) {
          await writeFile(opts.stdoutLogPath, readFixtureFile('pi-output-vllm-qwen25.jsonl'), 'utf8');
        }
        return {
          ok: true,
          data: {
            stdout: '',
            stderr: '',
            exitCode: 0,
            signal: null,
            truncated: false,
            timedOut: false,
            streamDrainTimedOut: false,
          },
        };
      });

      const result = await runDispatch({
        dir: repoRoot,
        handoff: hoRelPath,
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });

      expect(capturedClonePath).toBeDefined();
      // The whole point: by the time spawnIsolated (and, immediately before
      // it in the same synchronous try block, buildBwrapPlan) is called,
      // step 9c's mkdir and step 9b's write_scope mkdir must ALREADY have
      // happened -- neither can appear afterward.
      expect(sawWikiDirAtSpawnTime).toBe(true);
      expect(sawWriteScopeDirAtSpawnTime).toBe(true);

      expect(result.ok).toBe(true);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
