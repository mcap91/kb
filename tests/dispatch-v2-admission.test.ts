/**
 * PLN-0004 S4 Wave 2 — tests for the NEW S4 admission-gate refusal codes.
 *
 * Wave 1 implemented the full §7 admission gate (13 checks — §7.11
 * `no_isolation_route` deferred to S5, per the 2026-09-11 tracker ruling) in
 * admission.ts, plus the mode-restriction removal in ho.ts and the
 * `tokenEstimate` field in assemble.ts that backs pipeline.ts's
 * `CONTEXT_BUDGET_EXCEEDED` gate. This file tests only the codes that are new
 * at S4; the S0 codes (`BAD_RECORD`, `MISSING_WRITE_SCOPE`, `DIRTY_REPO`) are
 * already covered in dispatch-v2-foundation.test.ts and are exercised here
 * only where an S4 check specifically needs to be proven to still work
 * end-to-end through the fuller gate (item 7 below). No personal/absolute
 * paths appear in fixtures (WK-0043 rule); all filesystem tests use temp dirs.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { parseHandoffContent, type Handoff } from '../packages/dispatch-core/src/ho.js';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { assemblePrompt } from '../packages/dispatch-core/src/assemble.js';
import { SLICE_ID, slicesSection } from './helpers/slice-fixture.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { makeDeliveredHead as makeDeliveredHandoffBranch, type DeliveredHead, type DeliveredHeadOpts } from './helpers/delivered-head.js';

/**
 * `makeDeliveredHead` cuts `dispatch/<hoId>`; this repo has one branch per work item, so each
 * call folds that commit onto `dispatch/<workItem>` instead (creating it the first time,
 * fast-forwarding it on every later call whose `fromRef` names the previous call's `.branch`)
 * and returns the same shape with `branch` renamed.
 */
async function makeDeliveredHead(opts: DeliveredHeadOpts): Promise<DeliveredHead> {
  const head = await makeDeliveredHandoffBranch(opts);
  const workBranch = `dispatch/${opts.workItem}`;
  let exists = true;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${workBranch}`], { cwd: opts.dir, stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (exists) {
    execFileSync('git', ['update-ref', `refs/heads/${workBranch}`, head.branch], { cwd: opts.dir });
  } else {
    execFileSync('git', ['branch', workBranch, head.branch], { cwd: opts.dir });
  }
  execFileSync('git', ['branch', '-D', head.branch], { cwd: opts.dir });
  return { ...head, branch: workBranch };
}

/**
 * A deterministic snapshot of every path under `root` (relative path, kind,
 * mode, content hash for a file or link target for a symlink) — proves a
 * refused write_scope entry leaves `.git` byte-identical.
 */
async function snapshotTree(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const name of await readdir(dir)) {
      const full = join(dir, name);
      const rel = relative(root, full);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        out.push(`${rel}\tsymlink\t${st.mode.toString(8)}\t${await readlink(full)}`);
      } else if (st.isDirectory()) {
        out.push(`${rel}\tdir\t${st.mode.toString(8)}`);
        await walk(full);
      } else {
        out.push(`${rel}\tfile\t${st.mode.toString(8)}\t${createHash('sha256').update(await readFile(full)).digest('hex')}`);
      }
    }
  }
  await walk(root);
  return out.sort();
}

function makeHandoff(overrides: Partial<Handoff> = {}): Handoff {
  return {
    id: 'HO-0002',
    title: 'Add a slugify utility with node:test coverage',
    mode: 'implement',
    write_scope: ['src/', 'test/'],
    base_ref: null,
    web: false,
    credentials: [],
    data_mounts: [],
    export_mounts: [],
    runtime_envs: [],
    read_first: ['README.md'],
    vars: [],
    acceptance: ['AC-1: example'],
    validation: ['node --test test/'],
    status: 'draft',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// admission.ts — S4 new refusal codes
// ---------------------------------------------------------------------------

describe('admission.ts — S4 full admission gate (new refusal codes)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'dispatch-s4-'));
    execFileSync('git', ['init'], { cwd: tempDir });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tempDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tempDir });
    await writeFile(join(tempDir, 'README.md'), '# test');
    await mkdir(join(tempDir, 'src'), { recursive: true });
    await mkdir(join(tempDir, 'test'), { recursive: true });
    execFileSync('git', ['add', '-A'], { cwd: tempDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('ENVELOPE_EXCEEDS_MODE (§7.2)', () => {
    it('refuses a code_review handoff that declares a non-empty write_scope', async () => {
      const result = await checkAdmission(makeHandoff({ mode: 'code_review' }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ENVELOPE_EXCEEDS_MODE');
      expect(result.message).toContain('write_scope');
    });

    it('refuses a redteam handoff that requests web:true', async () => {
      // write_scope must be cleared here so the write_scope ceiling branch
      // (checked first in checkEnvelope) does not mask the web-ceiling branch
      // this test is targeting.
      const result = await checkAdmission(makeHandoff({ mode: 'redteam', web: true, write_scope: [] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ENVELOPE_EXCEEDS_MODE');
      expect(result.message).toContain('web:true');
    });
  });

  describe('STALE_WRITE_SCOPE (§7.3)', () => {
    it('refuses a write_scope entry that escapes the repo root', async () => {
      const result = await checkAdmission(makeHandoff({ write_scope: ['../../etc'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('STALE_WRITE_SCOPE');
      expect(result.message).toContain('outside the repo root');
    });

    // WK-0163: the old immediate-parent-existence gate is replaced by an
    // ancestor-chain walk (validateWriteScopeChain) — a deep new path whose
    // nearest existing ancestor is the repo root itself is now ADMITTED
    // (pipeline step 9b creates the full hierarchy in the clone), so
    // STALE_WRITE_SCOPE no longer fires here. The next gate to run
    // (WORK_ITEM_NOT_FOUND, since this fixture's handoff declares no
    // work_item) is what actually refuses this handoff — proving the stale
    // check itself admitted the entry.
    it('admits a write_scope entry whose path and parent directory both do not exist yet', async () => {
      const result = await checkAdmission(makeHandoff({ write_scope: ['deeply/nested/path'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });

    // The shared entry-shape rule — a `.git` segment anywhere, or an entry
    // that resolves to the repo root itself — refuses for every family,
    // naming the entry; it never names another family.
    describe('entry-shape rule: .git segments and root-equivalent entries', () => {
      it.each(['.git/hooks/', 'src/.git/x', '""', '.', './', '/'])(
        'refuses write_scope entry %j with STALE_WRITE_SCOPE naming the entry',
        async (rawEntry) => {
          const entry = rawEntry === '""' ? '' : rawEntry;
          const result = await checkAdmission(makeHandoff({ write_scope: [entry] }), tempDir);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toBe('STALE_WRITE_SCOPE');
          expect(result.message).toContain(JSON.stringify(entry));
        },
      );

      it('admits README.md (existing root-level file), a not-yet-existing NEW.md, docs/ (an existing directory, written with its slash), and src/a.ts', async () => {
        await mkdir(join(tempDir, 'docs'), { recursive: true });
        for (const entry of ['README.md', 'NEW.md', 'docs/', 'src/a.ts']) {
          const result = await checkAdmission(makeHandoff({ write_scope: [entry] }), tempDir);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
        }
      });

      // The trailing slash decides file vs directory; an entry whose
      // slash disagrees with an existing path refuses STALE_WRITE_SCOPE
      // for a handoff with no base_ref, naming the entry and the form to
      // write — but never for a chained handoff, whose clone (not this
      // mother-repo working tree) is the authoritative check
      // (precreateWriteScopeSkeleton, pipeline.ts).
      describe('entry-kind rule: the trailing slash must match what already exists on disk', () => {
        it('refuses an existing directory "src" written without its slash, for a handoff with no base_ref', async () => {
          const result = await checkAdmission(makeHandoff({ write_scope: ['src'] }), tempDir);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toBe('STALE_WRITE_SCOPE');
          expect(result.message).toContain('"src"');
          expect(result.message).toContain('is a directory');
          expect(result.message).toContain('"src/"');
        });

        it('admits the same handoff written as "src/"', async () => {
          const result = await checkAdmission(makeHandoff({ write_scope: ['src/'] }), tempDir);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
        });

        it('is not refused by this check when the handoff has a base_ref, even though "src" is a directory', async () => {
          const result = await checkAdmission(makeHandoff({ base_ref: 'dispatch/HO-9999', write_scope: ['src'] }), tempDir);
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.error).toBe('BAD_BASE_REF');
        });
      });

      // A redteam-found gap: a tracked symlink aliasing `.git` makes a
      // not-yet-existing CHILD entry (the entry itself has nothing to
      // realpath yet) resolve into `.git` through its existing ancestor.
      // Refused before anything else runs; `.git` is untouched either way.
      describe('a tracked symlink aliasing .git (not-yet-existing child entries)', () => {
        beforeEach(async () => {
          await symlink(join(tempDir, '.git'), join(tempDir, 'alias'));
          execFileSync('git', ['add', '-A'], { cwd: tempDir });
          execFileSync('git', ['commit', '-m', 'add alias'], { cwd: tempDir });
        });

        it.each(['alias/worker.txt', 'alias/hooks/post-checkout'])(
          'refuses write_scope entry %j with STALE_WRITE_SCOPE naming the entry, leaving .git byte-identical',
          async (entry) => {
            const gitDir = join(tempDir, '.git');
            const before = await snapshotTree(gitDir);

            const result = await checkAdmission(makeHandoff({ write_scope: [entry] }), tempDir);
            expect(result.ok).toBe(false);
            if (result.ok) return;
            expect(result.error).toBe('STALE_WRITE_SCOPE');
            expect(result.message).toContain(JSON.stringify(entry));

            expect(await snapshotTree(gitDir)).toEqual(before);
          },
        );
      });
    });
  });

  describe('WRITE_SCOPE_UNCAPTURABLE (WK-0180)', () => {
    it('refuses a write_scope entry that is gitignored, naming the path and the gitignore source rule', async () => {
      await writeFile(join(tempDir, '.gitignore'), 'ignored_dir/\n');
      const result = await checkAdmission(
        makeHandoff({ write_scope: ['ignored_dir/secret.txt'] }),
        tempDir,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WRITE_SCOPE_UNCAPTURABLE');
      expect(result.message).toContain('ignored_dir/secret.txt');
      expect(result.message).toContain('.gitignore:1:ignored_dir/');
    });

    it('admits a directory write_scope entry that is not itself ignored, even when sub-paths under it are ignored', async () => {
      await writeFile(join(tempDir, '.gitignore'), 'src/scratch/\n');
      const result = await checkAdmission(makeHandoff({ write_scope: ['src/'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      // The directory entry itself is not ignored, so WRITE_SCOPE_UNCAPTURABLE
      // does not fire; the next gate to run (WORK_ITEM_NOT_FOUND, since this
      // fixture's handoff declares no work_item) is what actually refuses.
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });

    it('admits a write_scope entry that is not ignored at all (happy path unchanged)', async () => {
      const result = await checkAdmission(makeHandoff(), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).not.toBe('WRITE_SCOPE_UNCAPTURABLE');
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });
  });

  // A write_scope entry at or under a path the jail masks
  // (SECRET_MASK_PATHS, jail.ts) is refused the same WRITE_SCOPE_UNCAPTURABLE
  // code, before WORK_ITEM_NOT_FOUND would otherwise fire -- proving the rule
  // runs, not just the gitignore rule above.
  describe('WRITE_SCOPE_UNCAPTURABLE (masked-path refusal)', () => {
    it('refuses a write_scope entry that is a tracked, non-ignored masked path, naming ".claude" and a host step', async () => {
      await mkdir(join(tempDir, '.claude'), { recursive: true });
      await writeFile(join(tempDir, '.claude', 'settings.json'), '{}\n');
      execFileSync('git', ['add', '-A'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'add tracked .claude/settings.json'], { cwd: tempDir });

      const result = await checkAdmission(makeHandoff({ write_scope: ['.claude/settings.json'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WRITE_SCOPE_UNCAPTURABLE');
      expect(result.message).toContain('.claude');
      expect(result.message).toContain('host step');
      expect(result.message).not.toContain('.gitignore');
    });
  });

  describe('MISSING_READ_FIRST (§7.5)', () => {
    it('refuses a read_first entry pointing to a file that does not exist', async () => {
      const result = await checkAdmission(makeHandoff({ read_first: ['MISSING.md'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('MISSING_READ_FIRST');
      expect(result.message).toContain('read_first entry');
    });
  });

  describe('BAD_BASE_REF (§7.12)', () => {
    it('refuses a base_ref that does not start with "dispatch/"', async () => {
      const result = await checkAdmission(makeHandoff({ base_ref: 'feature/foo' }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_BASE_REF');
      expect(result.message).toContain('not dispatch-owned');
    });

    it('refuses a base_ref that starts with "dispatch/" but does not exist in the repo', async () => {
      const result = await checkAdmission(makeHandoff({ base_ref: 'dispatch/HO-9999' }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_BASE_REF');
      expect(result.message).toContain('does not exist in');
    });

    // A salvage branch is evidence/recovery material, never a
    // base to build on — even when it exists, it is not "dispatch-owned" by
    // this gate's own rule (only the `dispatch/` prefix is), so it refuses
    // the same way any other non-"dispatch/" ref does.
    it('refuses an existing "salvage/<id>/<run id>" branch as base_ref', async () => {
      execFileSync('git', ['branch', 'salvage/HO-0321/RUN-abc'], { cwd: tempDir });
      const result = await checkAdmission(makeHandoff({ base_ref: 'salvage/HO-0321/RUN-abc' }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_BASE_REF');
      expect(result.message).toContain('not dispatch-owned');
    });
  });

  describe('BAD_DATA_MOUNT (§7.14)', () => {
    it('refuses a data_mounts entry that is a relative path', async () => {
      const result = await checkAdmission(makeHandoff({ data_mounts: ['relative/path'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('not an absolute path');
    });

    it('refuses a data_mounts entry that does not exist on disk', async () => {
      const missingMount = join(tmpdir(), `kb-admission-missing-mount-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const result = await checkAdmission(makeHandoff({ data_mounts: [missingMount] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('does not exist on disk');
    });

    it('refuses a data_mounts entry that resolves inside the repo root', async () => {
      // tempDir is the temp git repo path itself — an absolute, existing path
      // that trivially resolves inside the repo root (WK-0043: no personal paths).
      const result = await checkAdmission(makeHandoff({ data_mounts: [tempDir] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('inside the repo root');
    });
  });

  describe('runtime_envs (WK-0201)', () => {
    let fakeHome: string;
    let originalHome: string | undefined;

    beforeEach(async () => {
      originalHome = process.env.HOME;
      fakeHome = await mkdtemp(join(tmpdir(), 'dispatch-runtime-home-'));
      process.env.HOME = fakeHome;
    });

    afterEach(async () => {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      await rm(fakeHome, { recursive: true, force: true });
    });

    it('admits a valid runtime_envs entry (realpath, mountable, bin/ present) — next gate is WORK_ITEM_NOT_FOUND', async () => {
      const envRoot = join(fakeHome, 'miniconda3', 'envs', 'myproject');
      await mkdir(join(envRoot, 'bin'), { recursive: true });

      const result = await checkAdmission(makeHandoff({ runtime_envs: [envRoot] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });

    it('refuses a nonexistent runtime_envs entry with BAD_RUNTIME_ENV', async () => {
      const missing = join(fakeHome, 'does-not-exist');
      const result = await checkAdmission(makeHandoff({ runtime_envs: [missing] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RUNTIME_ENV');
    });

    it('refuses a relative runtime_envs entry with BAD_RUNTIME_ENV', async () => {
      const result = await checkAdmission(makeHandoff({ runtime_envs: ['relative/env'] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RUNTIME_ENV');
      expect(result.message).toContain('not an absolute path');
    });

    it('refuses $HOME itself with BAD_RUNTIME_ENV', async () => {
      const result = await checkAdmission(makeHandoff({ runtime_envs: [fakeHome] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RUNTIME_ENV');
      expect(result.message).toContain('$HOME');
    });

    it('refuses a runtime_envs entry with no bin/ directory with BAD_RUNTIME_ENV', async () => {
      const envRoot = join(fakeHome, 'no-bin-env');
      await mkdir(envRoot, { recursive: true });

      const result = await checkAdmission(makeHandoff({ runtime_envs: [envRoot] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RUNTIME_ENV');
      expect(result.message).toContain('bin');
    });

    it('refuses overlap with export_mounts (either direction) with RUNTIME_EXPORT_OVERLAP', async () => {
      const envRoot = join(fakeHome, 'overlap-env');
      await mkdir(join(envRoot, 'bin'), { recursive: true });

      const result = await checkAdmission(
        makeHandoff({ runtime_envs: [envRoot], export_mounts: [envRoot] }),
        tempDir,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('RUNTIME_EXPORT_OVERLAP');
    });

    it.each(['code_review', 'redteam', 'research', 'explore_code'] as const)(
      'refuses runtime_envs declared on mode=%s with ENVELOPE_EXCEEDS_MODE',
      async (mode) => {
        const envRoot = join(fakeHome, 'mode-gate-env');
        await mkdir(join(envRoot, 'bin'), { recursive: true });

        const result = await checkAdmission(
          makeHandoff({ mode, write_scope: [], runtime_envs: [envRoot] }),
          tempDir,
        );
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error).toBe('ENVELOPE_EXCEEDS_MODE');
        expect(result.message).toContain('runtime_envs');
      },
    );
  });

  describe('MISSING_WRITE_SCOPE — S4 gate still catches deliberately under-specified HOs', () => {
    it('refuses an implement handoff with an empty write_scope through the full 13-check gate', async () => {
      const result = await checkAdmission(makeHandoff({ write_scope: [] }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('MISSING_WRITE_SCOPE');
      expect(result.message).toContain('write_scope');
    });
  });

  describe('WORKER_TIMEOUT_EXCEEDS_CAP (WK-0244, Resolutions rows 2-3)', () => {
    it('refuses a worker_timeout_seconds above the default 3600s cap when limits.json is absent, naming the value, the cap, and the limits.json path', async () => {
      const result = await checkAdmission(makeHandoff({ worker_timeout_seconds: 5400 }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORKER_TIMEOUT_EXCEEDS_CAP');
      expect(result.message).toContain('5400');
      expect(result.message).toContain('3600');
      expect(result.message).toContain('wiki/.dispatch/limits.json');
    });

    it('admits a worker_timeout_seconds at the default 3600s cap when limits.json is absent', async () => {
      const result = await checkAdmission(makeHandoff({ worker_timeout_seconds: 3600 }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });

    it('refuses a worker_timeout_seconds above an operator-configured cap, naming the value, the cap, and the limits.json path', async () => {
      await mkdir(join(tempDir, 'wiki', '.dispatch'), { recursive: true });
      await writeFile(
        join(tempDir, 'wiki', '.dispatch', 'limits.json'),
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 2000 }),
        'utf8',
      );

      const result = await checkAdmission(makeHandoff({ worker_timeout_seconds: 2500 }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORKER_TIMEOUT_EXCEEDS_CAP');
      expect(result.message).toContain('2500');
      expect(result.message).toContain('2000');
      expect(result.message).toContain('wiki/.dispatch/limits.json');
    });

    // The fixture handoff declares no work_item, so a worker_timeout_seconds that clears
    // this cap check falls through to WORK_ITEM_NOT_FOUND (the next §-ordered
    // check) rather than ok:true — proving this gate admitted it, same idiom
    // as the STALE_WRITE_SCOPE "admits" case above.
    it('admits a worker_timeout_seconds at or below an operator-configured cap', async () => {
      await mkdir(join(tempDir, 'wiki', '.dispatch'), { recursive: true });
      await writeFile(
        join(tempDir, 'wiki', '.dispatch', 'limits.json'),
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }),
        'utf8',
      );

      const result = await checkAdmission(makeHandoff({ worker_timeout_seconds: 3600 }), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });

    it('skips the cap check entirely when worker_timeout_seconds is absent (existing handoffs unaffected)', async () => {
      const result = await checkAdmission(makeHandoff(), tempDir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
    });
  });
});

// ---------------------------------------------------------------------------
// assemble.ts — tokenEstimate (the testable unit backing pipeline.ts's
// §7.13 CONTEXT_BUDGET_EXCEEDED gate; the gate's own comparison against
// model.contextWindow is trivial arithmetic in pipeline.ts and is not
// reachable through checkAdmission).
// ---------------------------------------------------------------------------

describe('assemble.ts — tokenEstimate backs the §7.13 context_budget_exceeded gate', () => {
  let repoRoot: string;

  const HO_CONTENT = `---
id: HO-0002
title: Minimal handoff for tokenEstimate proportionality check
mode: implement
write_scope: ["src/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: placeholder acceptance criterion"
validation: ["true"]
status: draft
---

## Context
Minimal context body for the S4 tokenEstimate proportionality test.
`;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'dispatch-s4-assemble-'));
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-0002.md'), HO_CONTENT, 'utf8');
    await writeFile(join(repoRoot, 'README.md'), 'short read_first content\n', 'utf8');
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('returns a positive tokenEstimate that scales with the assembled text length', async () => {
    const parsed = parseHandoffContent(HO_CONTENT, 'HO-0002.md');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const shortResult = await assemblePrompt(parsed.data, repoRoot);
    expect(shortResult.ok).toBe(true);
    if (!shortResult.ok) return;
    expect(shortResult.data.tokenEstimate).toBeGreaterThan(0);
    expect(shortResult.data.tokenEstimate).toBe(Math.ceil(shortResult.data.text.length / 4));

    // Grow the read_first POINTER LIST substantially and reassemble: the
    // estimate must grow in proportion to the assembled text length. DEC-0039
    // retired content inlining, so the read_first FILE's own size no longer
    // drives the prompt — only the pointer bullet list does.
    const manyPointers = Array.from({ length: 200 }, (_, i) => `docs/file-${i}.md`);
    const longContent = HO_CONTENT.replace('read_first: ["README.md"]', `read_first: ${JSON.stringify(manyPointers)}`);
    const longParsed = parseHandoffContent(longContent, 'HO-0002.md');
    expect(longParsed.ok).toBe(true);
    if (!longParsed.ok) return;

    const longResult = await assemblePrompt(longParsed.data, repoRoot);
    expect(longResult.ok).toBe(true);
    if (!longResult.ok) return;
    expect(longResult.data.tokenEstimate).toBeGreaterThan(shortResult.data.tokenEstimate);
    expect(longResult.data.tokenEstimate).toBe(Math.ceil(longResult.data.text.length / 4));
  });
});

// ---------------------------------------------------------------------------
// ho.ts — S0 mode restriction removed at S4: all four §6 modes parse
// ---------------------------------------------------------------------------

describe('ho.ts — S4: mode restriction removed, all four §6 modes parse', () => {
  const MINIMAL_HO_CONTENT = `---
id: HO-0002
title: Minimal handoff for mode-parsing checks
mode: implement
write_scope: ["src/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
acceptance:
  - "AC-1: placeholder"
validation: ["true"]
status: draft
---

## Context
Minimal body — only frontmatter schema parsing is under test here.
`;

  it.each(['implement', 'code_review', 'redteam', 'research'] as const)(
    'accepts mode: %s as valid frontmatter',
    (mode) => {
      const content = MINIMAL_HO_CONTENT.replace('mode: implement', `mode: ${mode}`);
      const result = parseHandoffContent(content, 'HO-0002.md');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.mode).toBe(mode);
    },
  );
});

// ---------------------------------------------------------------------------
// admission.ts — attrSha is the commit mother HEAD points to. The stage pins
// `--attr-source` to this trusted snapshot, never to a chained `base_ref`.
// ---------------------------------------------------------------------------

function makeSliceHandoff(overrides: Partial<Handoff> = {}): Handoff {
  return {
    id: 'HO-ATTR',
    title: 'Attribute source fixture',
    mode: 'implement',
    write_scope: ['src/'],
    base_ref: null,
    web: false,
    credentials: [],
    data_mounts: [],
    export_mounts: [],
    runtime_envs: [],
    read_first: ['README.md'],
    vars: [],
    acceptance: ['AC-1: example'],
    validation: ['true'],
    status: 'draft',
    work_item: 'WK-9003',
    slice: SLICE_ID,
    ...overrides,
  };
}

describe('admission.ts — attrSha is admission-time mother HEAD', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-admission-attr-'));
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });
    await writeFile(join(repoRoot, 'README.md'), 'test repo\n', 'utf8');
    await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'issues', 'WK-9003.md'),
      `---\nid: "WK-9003"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9003\n---\n\n# WK-9003: Fixture\n\n${slicesSection()}`,
      'utf8',
    );
    await mkdir(join(repoRoot, 'wiki', 'initiatives'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'initiatives', 'IN-9003.md'),
      '---\nid: "IN-9003"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9003: Fixture\n',
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'initial commit'], { cwd: repoRoot });
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('equals baseSha when base_ref is null', async () => {
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    // base_ref: null requires the base_sha stamp (base-drift check).
    const result = await checkAdmission(makeSliceHandoff({ base_ref: null, base_sha: headSha }), repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.attrSha).toBe(headSha);
    expect(result.data.attrSha).toBe(result.data.baseSha);
  });

  it('stays at mother HEAD when the base_ref branch is ahead of it', async () => {
    // Admission now refuses an implement handoff whose base_ref is not its
    // work item's chain end, so the base_ref branch must be a REAL chain head: an
    // implement handoff of WK-9003 (HO-0001, distinct from this test's own HO-ATTR),
    // committed live on the current branch, with its own delivery commit on the branch.
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', 'HO-0001.md'),
      [
        '---',
        'id: HO-0001',
        'title: "Chain head fixture"',
        'mode: implement',
        'write_scope: []',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'read_first: []',
        'work_item: WK-9003',
        `slice: ${SLICE_ID}`,
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["true"]',
        'status: draft',
        '---',
        '',
        '# HO-0001',
        '',
      ].join('\n'),
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'author HO-0001'], { cwd: repoRoot });

    const originalBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot }).toString().trim();
    execFileSync('git', ['checkout', '-q', '-b', 'dispatch/WK-9003'], { cwd: repoRoot });
    await writeFile(join(repoRoot, 'HO-0001.delivered'), 'delivered\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'dispatch: HO-0001'], { cwd: repoRoot });
    const branchSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    execFileSync('git', ['checkout', '-q', originalBranch], { cwd: repoRoot });

    // Advance mother HEAD past the branch so baseSha must diverge from attrSha.
    await writeFile(join(repoRoot, 'second.md'), 'second commit content\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'second commit'], { cwd: repoRoot });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    expect(headSha).not.toBe(branchSha);

    const result = await checkAdmission(makeSliceHandoff({ base_ref: 'dispatch/WK-9003' }), repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.baseSha).toBe(branchSha);
    expect(result.data.attrSha).toBe(headSha);
    expect(result.data.attrSha).not.toBe(result.data.baseSha);
  });
});

// ---------------------------------------------------------------------------
// admission.ts — `host:<name>[/<sub path>]` mount entries resolve
// against the host-local host.json `mounts` table; absolute entries keep the
// old rule verbatim. The committed handoff keeps the authored text (proven by
// derive-review/e2e tests); this file proves the RESOLUTION and refusals.
// ---------------------------------------------------------------------------

describe('admission.ts — host:<name> mount resolution', () => {
  let repoRoot: string;
  let fakeHome: string;
  let originalHome: string | undefined;

  // A fully ADMITTED implement HO needs a work item + slice row, like the
  // attrSha fixture above; base_sha/base_wiki_sha are stamped per test.
  function makeMountHandoff(overrides: Partial<Handoff> = {}): Handoff {
    return {
      id: 'HO-MOUNT',
      title: 'Host-mount fixture',
      mode: 'implement',
      write_scope: ['src/'],
      base_ref: null,
      web: false,
      credentials: [],
      data_mounts: [],
      export_mounts: [],
      runtime_envs: [],
      read_first: ['README.md'],
      vars: [],
      acceptance: ['AC-1: example'],
      validation: ['true'],
      status: 'draft',
      work_item: 'WK-9003',
      slice: SLICE_ID,
      ...overrides,
    };
  }

  beforeEach(async () => {
    originalHome = process.env.HOME;
    fakeHome = await mkdtemp(join(tmpdir(), 'dispatch-hostmount-home-'));
    process.env.HOME = fakeHome;

    repoRoot = await mkdtemp(join(tmpdir(), 'kb-admission-hostmount-'));
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });
    await writeFile(join(repoRoot, 'README.md'), 'test repo\n', 'utf8');
    await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'issues', 'WK-9003.md'),
      `---\nid: "WK-9003"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9003\n---\n\n# WK-9003: Fixture\n\n${slicesSection()}`,
      'utf8',
    );
    await mkdir(join(repoRoot, 'wiki', 'initiatives'), { recursive: true });
    await writeFile(
      join(repoRoot, 'wiki', 'initiatives', 'IN-9003.md'),
      '---\nid: "IN-9003"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9003: Fixture\n',
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'initial commit'], { cwd: repoRoot });
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(fakeHome, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });

  /** Head stamp so checkBaseDrift passes on a fresh-HEAD handoff. */
  function headStamp(): Pick<Handoff, 'base_sha'> {
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    return { base_sha: headSha };
  }

  it('admits data_mounts ["host:data"] with dataMountPaths [A/in], resolved from host.json', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'kb-hostmount-a-'));
    await mkdir(join(rootA, 'in'), { recursive: true });
    try {
      await writeHostConfig({ mounts: { data: { path: rootA, access: 'ro' } } });

      const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:data/in'], ...headStamp() }), repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([...result.data.dataMountPaths]).toEqual([join(rootA, 'in')]);
      expect([...result.data.exportMountPaths]).toEqual([]);
    } finally {
      await rm(rootA, { recursive: true, force: true });
    }
  });

  it('returns an ABSOLUTE entry as written, next to host: entries in order', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'kb-hostmount-abs-'));
    const absOutside = await mkdtemp(join(tmpdir(), 'kb-hostmount-outside-'));
    await mkdir(join(rootA, 'in'), { recursive: true });
    try {
      await writeHostConfig({ mounts: { data: { path: rootA, access: 'ro' } } });

      const result = await checkAdmission(
        makeMountHandoff({ data_mounts: [absOutside, 'host:data/in'], ...headStamp() }),
        repoRoot,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([...result.data.dataMountPaths]).toEqual([absOutside, join(rootA, 'in')]);
    } finally {
      await rm(rootA, { recursive: true, force: true });
      await rm(absOutside, { recursive: true, force: true });
    }
  });

  it('admits a handoff with only absolute entries without ever reading host.json', async () => {
    const absOutside = await mkdtemp(join(tmpdir(), 'kb-hostmount-onlyabs-'));
    try {
      // No writeHostConfig call: no host.json exists at all under this test's
      // isolated XDG config dir. An absolute-only handoff must still be admitted.
      const result = await checkAdmission(
        makeMountHandoff({ data_mounts: [absOutside], ...headStamp() }),
        repoRoot,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([...result.data.dataMountPaths]).toEqual([absOutside]);
    } finally {
      await rm(absOutside, { recursive: true, force: true });
    }
  });

  it('refuses export_mounts naming an ro mount with BAD_DATA_MOUNT naming the read-only grant', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'kb-hostmount-ro-'));
    try {
      await writeHostConfig({ mounts: { data: { path: rootA, access: 'ro' } } });

      const result = await checkAdmission(makeMountHandoff({ export_mounts: ['host:data'], ...headStamp() }), repoRoot);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('read-only');
      expect(result.message).toContain('host:data');
    } finally {
      await rm(rootA, { recursive: true, force: true });
    }
  });

  it('judges runtime_envs/export_mounts overlap on the RESOLVED paths (host:env -> envRoot)', async () => {
    const envRoot = join(fakeHome, 'overlap-env');
    await mkdir(join(envRoot, 'bin'), { recursive: true });
    await writeHostConfig({ mounts: { env: { path: envRoot, access: 'rw' } } });

    const result = await checkAdmission(
      makeMountHandoff({ runtime_envs: [envRoot], export_mounts: ['host:env'], ...headStamp() }),
      repoRoot,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('RUNTIME_EXPORT_OVERLAP');
  });

  it('refuses an unconfigured name with MOUNT_NOT_CONFIGURED naming the entry and the host config path', async () => {
    const hostConfigPath = await writeHostConfig({});

    const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:nope'], ...headStamp() }), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MOUNT_NOT_CONFIGURED');
    expect(result.message).toContain('nope');
    expect(result.message).toContain(hostConfigPath);
    expect(result.message).toContain('HO-MOUNT');
    expect(result.message).toContain('host:nope');
  });

  it.each(['constructor', 'toString'])('refuses host:%s with MOUNT_NOT_CONFIGURED, never an inherited value', async (name) => {
    await writeHostConfig({});

    const result = await checkAdmission(makeMountHandoff({ data_mounts: [`host:${name}`], ...headStamp() }), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MOUNT_NOT_CONFIGURED');
    expect(result.message).toContain(name);
  });

  it('admits host:constructor once host.json declares a mount named constructor', async () => {
    const rootCtor = await mkdtemp(join(tmpdir(), 'kb-hostmount-ctor-'));
    try {
      // Annotated + `as const`: a literal key named `constructor` loses
      // contextual literal narrowing (TS2322 on `access`) unless the literal
      // carries its own type — the mount NAME itself stays ordinary text.
      const ctorMounts: Record<string, { path: string; access: 'ro' | 'rw' }> = {
        constructor: { path: rootCtor, access: 'ro' as const },
      };
      await writeHostConfig({ mounts: ctorMounts });

      const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:constructor'], ...headStamp() }), repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([...result.data.dataMountPaths]).toEqual([rootCtor]);
    } finally {
      await rm(rootCtor, { recursive: true, force: true });
    }
  });

  it.each(['host:', 'host:a.b', 'host:-x', 'host:data/', 'host:data//in', 'host:data/./in', 'host:data/../x'])(
    'refuses the malformed reference %s with BAD_DATA_MOUNT naming the valid forms',
    async (entry) => {
      await writeHostConfig({ mounts: { data: { path: tmpdir(), access: 'ro' } } });

      const result = await checkAdmission(makeMountHandoff({ data_mounts: [entry], ...headStamp() }), repoRoot);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('not a valid host mount reference');
      expect(result.message).toContain('host:<name>');
      expect(result.message).toContain(entry);
    },
  );

  it('refuses a sub path that resolves outside its mount root (symlink escape)', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'kb-hostmount-link-'));
    const outside = await mkdtemp(join(tmpdir(), 'kb-hostmount-target-'));
    try {
      await symlink(outside, join(rootA, 'escape'));
      await writeHostConfig({ mounts: { data: { path: rootA, access: 'ro' } } });

      const result = await checkAdmission(
        makeMountHandoff({ data_mounts: ['host:data/escape'], ...headStamp() }),
        repoRoot,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('resolves outside host mount');
    } finally {
      await rm(rootA, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses a missing sub path with BAD_DATA_MOUNT naming it does not exist on disk', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'kb-hostmount-missing-'));
    try {
      await writeHostConfig({ mounts: { data: { path: rootA, access: 'ro' } } });

      const result = await checkAdmission(
        makeMountHandoff({ data_mounts: ['host:data/missing'], ...headStamp() }),
        repoRoot,
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_DATA_MOUNT');
      expect(result.message).toContain('does not exist on disk');
    } finally {
      await rm(rootA, { recursive: true, force: true });
    }
  });

  it('refuses a mount whose path is a subdirectory of the repo root with "inside the repo root"', async () => {
    await mkdir(join(repoRoot, 'sub'), { recursive: true });
    await writeHostConfig({ mounts: { inside: { path: join(repoRoot, 'sub'), access: 'ro' } } });

    const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:inside'], ...headStamp() }), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_DATA_MOUNT');
    expect(result.message).toContain('inside the repo root');
  });

  it('refuses a host: entry when no host.json exists with HOST_CONFIG_NOT_FOUND naming the handoff and entry', async () => {
    // No writeHostConfig call: the isolated config dir has no host.json.
    const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:x'], ...headStamp() }), repoRoot);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('HOST_CONFIG_NOT_FOUND');
    expect(result.message).toContain('HO-MOUNT');
    expect(result.message).toContain('host:x');
  });

  it('admits a data_mounts entry naming an rw mount (data mounts bind read-only regardless)', async () => {
    const rootB = await mkdtemp(join(tmpdir(), 'kb-hostmount-rw-'));
    try {
      await writeHostConfig({ mounts: { out: { path: rootB, access: 'rw' } } });

      const result = await checkAdmission(makeMountHandoff({ data_mounts: ['host:out'], ...headStamp() }), repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect([...result.data.dataMountPaths]).toEqual([rootB]);
    } finally {
      await rm(rootB, { recursive: true, force: true });
    }
  });
});


// ---------------------------------------------------------------------------
// admission.ts — checkWorkItemChain: one chain end per work item,
// and ACTIVE_RUN_EXISTS while another implement handoff of the same work item runs.
// ---------------------------------------------------------------------------

describe('admission.ts — checkWorkItemChain (one chain end, active-run gate)', () => {
  let repo: string;
  const WK = 'WK-9400';

  function chainHandoff(overrides: Partial<Handoff> = {}): Handoff {
    return {
      id: 'HO-9401',
      title: 'Chain gate fixture',
      mode: 'implement',
      write_scope: ['src/'],
      base_ref: null,
      web: false,
      credentials: [],
      data_mounts: [],
      export_mounts: [],
      runtime_envs: [],
      read_first: ['README.md'],
      vars: [],
      acceptance: ['AC-1: example'],
      validation: ['true'],
      status: 'draft',
      work_item: WK,
      slice: SLICE_ID,
      ...overrides,
    };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'kb-chain-gate-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await writeFile(join(repo, 'README.md'), 'test repo\n', 'utf8');
    await mkdir(join(repo, 'src'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.ts'), 'export {};\n', 'utf8');
    await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
    await writeFile(join(repo, 'wiki', 'issues', `${WK}.md`), `---
id: "${WK}"
title: "Fixture WK"
status: todo
---

# ${WK}: Fixture

${slicesSection()}`, 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  function headSha(): string {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
  }

  it('an implement handoff whose base_ref is the chain end is admitted', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const result = await checkAdmission(chainHandoff({ id: 'HO-9401', base_ref: head.branch }), repo);
    expect(result.ok).toBe(true);
  });

  it('a handoff with no base_ref while the work item has an unmerged delivery refuses SLICE_NOT_READY with reason not_on_chain_end', async () => {
    const head = await makeDeliveredHead({ dir: repo, hoId: 'HO-0001', workItem: WK, slice: SLICE_ID });
    const result = await checkAdmission(chainHandoff({ id: 'HO-9401', base_ref: null }), repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('SLICE_NOT_READY');
    expect((result.detail as { reason: string }).reason).toBe('not_on_chain_end');
    expect((result.detail as { chain_end: string }).chain_end).toBe(head.branch);
  });

  it('a code_review handoff is not checked', async () => {
    const result = await checkAdmission(
      chainHandoff({ id: 'HO-9402', mode: 'code_review', write_scope: [], work_item: undefined, slice: undefined, base_ref: null, base_sha: headSha() }),
      repo,
    );
    expect(result.ok).toBe(true);
  });

  it('an active run of another implement handoff of the same work item refuses ACTIVE_RUN_EXISTS naming it', async () => {
    await mkdir(join(repo, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', 'handoffs', 'HO-9403.md'),
      [
        '---',
        'id: HO-9403',
        'title: "Running fixture"',
        'mode: implement',
        'write_scope: []',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'read_first: []',
        `work_item: ${WK}`,
        `slice: ${SLICE_ID}`,
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["true"]',
        'status: draft',
        '---',
        '',
        '# HO-9403',
        '',
      ].join('\n'),
      'utf8',
    );
    const runDir = join(repo, '.agent-runs', 'runs', 'HO-9403', 'RUN-0001');
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), JSON.stringify({ status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 }), 'utf8');

    const result = await checkAdmission(chainHandoff({ id: 'HO-9401', base_ref: null }), repo);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ACTIVE_RUN_EXISTS');
    expect(result.message).toContain('HO-9403');
    expect((result.detail as { handoffId: string }).handoffId).toBe('HO-9403');
    expect((result.detail as { runId: string }).runId).toBe('RUN-0001');
  });

  it('an active run of another work item does not block', async () => {
    await mkdir(join(repo, 'wiki', 'handoffs'), { recursive: true });
    await writeFile(
      join(repo, 'wiki', 'handoffs', 'HO-9404.md'),
      [
        '---',
        'id: HO-9404',
        'title: "Running fixture, other work item"',
        'mode: implement',
        'write_scope: []',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'read_first: []',
        'work_item: WK-9999',
        `slice: ${SLICE_ID}`,
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["true"]',
        'status: draft',
        '---',
        '',
        '# HO-9404',
        '',
      ].join('\n'),
      'utf8',
    );
    const runDir = join(repo, '.agent-runs', 'runs', 'HO-9404', 'RUN-0001');
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), JSON.stringify({ status: 'running', heartbeat_at: new Date().toISOString(), pid: 999999999 }), 'utf8');

    const result = await checkAdmission(chainHandoff({ id: 'HO-9401', base_ref: null, base_sha: headSha() }), repo);
    expect(result.ok).toBe(true);
  });
});
