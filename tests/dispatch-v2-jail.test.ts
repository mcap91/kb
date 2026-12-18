/**
 * PLN-0004 S5 — tests for the full §11 jail recipe (T15 full) and the
 * dual-shape wiki read axis (T25).
 *
 * This file covers the S5 surface: write_scope sparse binds,
 * the wiki read axis (T25/D19), data mounts, the T26/D21 egress-bind wiring,
 * full-recipe ordering, and the pure helper `classifyWikiShape`.
 * Pure/synchronous throughout — no WSL2/bwrap required,
 * runs everywhere including Windows. No personal/absolute paths in fixtures
 * (WK-0043 rule) — clonePath etc. below are synthetic.
 *
 * The WK-0301 resolver-bind describes below are the one exception: they use
 * real temp-dir fixtures (never real host paths) so the symlink/regular-file
 * layouts are deterministic on every host, and the final `describe.skipIf`
 * block spawns a REAL bwrap (self-skipping loudly without one, mirroring
 * `dispatch-v2-jail-integration.test.ts`'s own probe).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildBwrapPlan,
  buildJailArgs,
  classifyWikiShape,
  looksLikeFile,
  SECRET_MASK_PATHS,
  SYSTEM_ROOTS,
  type BwrapInjectedFile,
  type BwrapMount,
  type JailOpts,
} from '../packages/dispatch-core/src/jail.js';
import { checkMaskPathsNotSymlinks } from '../packages/dispatch-core/src/clone.js';
import { buildAuthLeafBinds, familyWriteScope } from '../packages/dispatch-core/src/pipeline.js';
import { spawnIsolated } from '../packages/dispatch-core/src/spawn-isolated.js';
import { validateWriteScopeChain } from '../packages/dispatch-core/src/write-scope-chain.js';

const clonePath = '/home/user/.kb-dispatch/clones/RUN-JAIL';

/** Expected system-root args for test assertions (DEC-0011: replaces the former whole-root `--ro-bind / /`). */
function expectedSystemRootArgs(): string[] {
  return SYSTEM_ROOTS.flatMap((root) => ['--ro-bind-try', root, root]);
}

/** Expected system-root structured mounts, mirroring `expectedSystemRootArgs` for `plan.mounts` assertions. */
function expectedSystemRootMounts(): BwrapMount[] {
  return SYSTEM_ROOTS.map((root) => ({ kind: 'ro-bind-try', src: root, dst: root }));
}

// ---------------------------------------------------------------------------
// buildJailArgs — write_scope sparse binds
// ---------------------------------------------------------------------------

describe('buildJailArgs — write_scope sparse binds', () => {
  it('ro-binds the clone, then rw-binds each write_scope path, with --tmpfs /tmp present', () => {
    const result = buildJailArgs({ clonePath, writeScope: ['src/', 'test/'] });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--ro-bind', clonePath, clonePath,
      '--bind', `${clonePath}/src`, `${clonePath}/src`,
      '--bind', `${clonePath}/test`, `${clonePath}/test`,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('keeps the clone fully writable (legacy shape) when writeScope is absent but other S5 options are set', () => {
    const result = buildJailArgs({ clonePath, unshareNet: true });
    // The only exact --ro-bind is the final .git bind (system
    // roots are --ro-bind-try); the clone itself binds writable
    // because writeScope was never provided.
    const roBindCount = result.argv.filter((tok) => tok === '--ro-bind').length;
    expect(roBindCount).toBe(1);
    expect(result.argv).toEqual(expect.arrayContaining(['--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`]));
    const bindIdx = result.argv.indexOf('--bind');
    expect(result.argv[bindIdx + 1]).toBe(clonePath);
    expect(result.argv[bindIdx + 2]).toBe(clonePath);
  });

  it('ro-binds the clone with zero write binds when writeScope is an empty array (the code_review shape)', () => {
    const result = buildJailArgs({ clonePath, writeScope: [] });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--ro-bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — dual-shape wiki read axis (T25/D19)
// ---------------------------------------------------------------------------

describe('buildJailArgs — wiki read axis (T25/D19)', () => {
  it('tracked + implement: no wiki mask — wiki stays visible as part of the clone (DEC-0039)', () => {
    const result = buildJailArgs({ clonePath, wikiShape: 'tracked', mode: 'implement' });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
    expect(result.argv).not.toEqual(expect.arrayContaining(['--tmpfs', `${clonePath}/wiki`]));
  });

  it('tracked + code_review: no wiki mask — wiki stays visible as part of the clone (DEC-0039)', () => {
    const result = buildJailArgs({ clonePath, wikiShape: 'tracked', mode: 'code_review' });
    expect(result.argv).not.toEqual(expect.arrayContaining(['--tmpfs', `${clonePath}/wiki`]));
  });

  it('tracked + redteam: no wiki mask — wiki stays visible as part of the clone', () => {
    const result = buildJailArgs({ clonePath, wikiShape: 'tracked', mode: 'redteam' });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('nested-private + implement with motherWikiPath: ro-binds the mother wiki into the clone (DEC-0039)', () => {
    const motherWikiPath = '/home/user/kb-dev-rig/wiki';
    const result = buildJailArgs({
      clonePath,
      wikiShape: 'nested-private',
      mode: 'implement',
      motherWikiPath,
    });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', motherWikiPath, `${clonePath}/wiki`,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('nested-private + research with motherWikiPath: ro-binds the mother wiki into the clone', () => {
    const motherWikiPath = '/home/user/kb-dev-rig/wiki';
    const result = buildJailArgs({
      clonePath,
      wikiShape: 'nested-private',
      mode: 'research',
      motherWikiPath,
    });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', motherWikiPath, `${clonePath}/wiki`,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('nested-private + redteam WITHOUT motherWikiPath: no bind (nothing to bind against)', () => {
    const result = buildJailArgs({ clonePath, wikiShape: 'nested-private', mode: 'redteam' });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
    // The only exact --ro-bind is the final .git bind (system roots are
    // --ro-bind-try) — no wiki bind was added.
    expect(result.argv.filter((tok) => tok === '--ro-bind').length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — data mounts
// ---------------------------------------------------------------------------

describe('buildJailArgs — data mounts', () => {
  it('ro data mount produces --ro-bind', () => {
    const result = buildJailArgs({ clonePath, dataMounts: [{ path: '/data/ref', access: 'ro' }] });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', '/data/ref', '/data/ref',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('rw data mount produces --bind', () => {
    const result = buildJailArgs({ clonePath, dataMounts: [{ path: '/tmp/scratch', access: 'rw' }] });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--bind', '/tmp/scratch', '/tmp/scratch',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('mixed ro and rw entries each produce their own correct bind flag', () => {
    const result = buildJailArgs({
      clonePath,
      dataMounts: [
        { path: '/data/ref', access: 'ro' },
        { path: '/tmp/scratch', access: 'rw' },
      ],
    });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', '/data/ref', '/data/ref',
      '--bind', '/tmp/scratch', '/tmp/scratch',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — PID/IPC/session isolation (WK-0202)
// ---------------------------------------------------------------------------

describe('buildJailArgs — PID/IPC/session isolation (WK-0202)', () => {
  it('always adds --unshare-pid, --unshare-ipc, --new-session after --die-with-parent', () => {
    const result = buildJailArgs({ clonePath });
    const dieIdx = result.argv.indexOf('--die-with-parent');
    expect(result.argv[dieIdx + 1]).toBe('--unshare-pid');
    expect(result.argv[dieIdx + 2]).toBe('--unshare-ipc');
    expect(result.argv[dieIdx + 3]).toBe('--new-session');
  });

  it('flags are present even with no S5 options set', () => {
    const result = buildJailArgs({ clonePath });
    expect(result.argv).toContain('--unshare-pid');
    expect(result.argv).toContain('--unshare-ipc');
    expect(result.argv).toContain('--new-session');
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — network egress (T26/D21)
// ---------------------------------------------------------------------------

describe('buildJailArgs — unshare-net (T26/D21)', () => {
  it('unshareNet:true adds --unshare-net right after --new-session (WK-0202 flags between --die-with-parent and --unshare-net)', () => {
    const result = buildJailArgs({ clonePath, unshareNet: true });
    expect(result.argv).toContain('--unshare-net');
    const idx = result.argv.indexOf('--unshare-net');
    expect(result.argv[idx - 1]).toBe('--new-session');
  });

  it('unshareNet:false (explicit, other S5 options set) omits --unshare-net', () => {
    const result = buildJailArgs({ clonePath, unshareNet: false, wikiShape: 'tracked', mode: 'redteam' });
    expect(result.argv).not.toContain('--unshare-net');
  });

  it('unshareNet absent (no S5 options at all) omits --unshare-net', () => {
    const result = buildJailArgs({ clonePath });
    expect(result.argv).not.toContain('--unshare-net');
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — tunnel socket + relay script binds (T26/D21)
// ---------------------------------------------------------------------------

describe('buildJailArgs — tunnel socket and relay script binds', () => {
  it('binds the tunnel socket writable', () => {
    const tunnelSocketPath = '/home/user/.kb-dispatch/runs/RUN-JAIL/tunnel.sock';
    const result = buildJailArgs({ clonePath, tunnelSocketPath });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--bind', tunnelSocketPath, tunnelSocketPath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });

  it('binds the relay script read-only', () => {
    const relayScriptPath = '/home/user/.kb-dispatch/runs/RUN-JAIL/relay.cjs';
    const result = buildJailArgs({ clonePath, relayScriptPath });
    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', relayScriptPath, relayScriptPath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs — full combined recipe (all options together)
// ---------------------------------------------------------------------------

describe('buildJailArgs — full combined recipe', () => {
  it('applies every S5 addition in §11 order', () => {
    const cwd = `${clonePath}/work`;
    const tunnelSocketPath = '/home/user/.kb-dispatch/runs/RUN-JAIL/tunnel.sock';
    const relayScriptPath = '/home/user/.kb-dispatch/runs/RUN-JAIL/relay.cjs';
    const opts: JailOpts = {
      clonePath,
      cwd,
      writeScope: ['src/', 'docs/notes.md'],
      wikiShape: 'tracked',
      mode: 'implement',
      dataMounts: [
        { path: '/data/reference', access: 'ro' },
        { path: '/tmp/scratch-area', access: 'rw' },
      ],
      unshareNet: true,
      tunnelSocketPath,
      relayScriptPath,
    };

    const result = buildJailArgs(opts);

    expect(result.argv).toEqual([
      'bwrap',
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--unshare-net',
      '--ro-bind', clonePath, clonePath,
      '--bind', `${clonePath}/src`, `${clonePath}/src`,
      '--bind', `${clonePath}/docs/notes.md`, `${clonePath}/docs/notes.md`,
      '--ro-bind', '/data/reference', '/data/reference',
      '--bind', '/tmp/scratch-area', '/tmp/scratch-area',
      '--bind', tunnelSocketPath, tunnelSocketPath,
      '--ro-bind', relayScriptPath, relayScriptPath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', cwd,
      '--',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs -- secret-mask binds (SECRET_MASK_PATHS, the one
// list jail.ts, clone.ts and write-scope-chain.ts all read).
// ---------------------------------------------------------------------------

describe('buildJailArgs — secret-mask binds (SECRET_MASK_PATHS)', () => {
  let maskClonePath: string;

  afterEach(async () => {
    if (maskClonePath) await rm(maskClonePath, { recursive: true, force: true });
  });

  it('masks a real .env file and .claude/ directory, after every write_scope bind and before the final .git bind', async () => {
    maskClonePath = await mkdtemp(join(tmpdir(), 'kb-jail-mask-'));
    await writeFile(join(maskClonePath, '.env'), 'SECRET=1\n');
    await mkdir(join(maskClonePath, '.claude'), { recursive: true });
    await mkdir(join(maskClonePath, 'src'), { recursive: true });

    const result = buildJailArgs({ clonePath: maskClonePath, writeScope: ['src/'] });

    const writeScopeBindIdx = result.argv.indexOf(`${maskClonePath}/src`);
    const envMaskIdx = result.argv.findIndex(
      (tok, i) => tok === '--ro-bind' && result.argv[i + 1] === '/dev/null' && result.argv[i + 2] === `${maskClonePath}/.env`,
    );
    const claudeMaskIdx = result.argv.findIndex((tok, i) => tok === '--tmpfs' && result.argv[i + 1] === `${maskClonePath}/.claude`);
    const gitBindIdx = result.argv.indexOf(`${maskClonePath}/.git`);

    expect(writeScopeBindIdx).toBeGreaterThan(-1);
    expect(envMaskIdx).toBeGreaterThan(-1);
    expect(claudeMaskIdx).toBeGreaterThan(-1);
    expect(gitBindIdx).toBeGreaterThan(-1);
    expect(envMaskIdx).toBeGreaterThan(writeScopeBindIdx);
    expect(claudeMaskIdx).toBeGreaterThan(envMaskIdx);
    expect(gitBindIdx).toBeGreaterThan(claudeMaskIdx);
  });

  it('emits neither mask when the clone has no .env file and no .claude/ directory', async () => {
    maskClonePath = await mkdtemp(join(tmpdir(), 'kb-jail-mask-'));
    const result = buildJailArgs({ clonePath: maskClonePath });
    expect(result.argv).not.toContain('/dev/null');
    expect(result.argv).not.toContain(`${maskClonePath}/.claude`);
    expect(result.argv.filter((tok) => tok === '--tmpfs')).toHaveLength(1); // only the unconditional --tmpfs /tmp
  });

  it.each(SECRET_MASK_PATHS.map((m) => m.name))(
    'every SECRET_MASK_PATHS name (%s) is masked by the plan, refused as a write_scope entry, and checked for a tracked symlink',
    async (name) => {
      maskClonePath = await mkdtemp(join(tmpdir(), 'kb-jail-mask-loop-'));
      const masked = SECRET_MASK_PATHS.find((m) => m.name === name)!;
      if (masked.kind === 'tmpfs') {
        await mkdir(join(maskClonePath, name), { recursive: true });
      } else {
        await writeFile(join(maskClonePath, name), 'x');
      }

      const plan = buildJailArgs({ clonePath: maskClonePath });
      expect(plan.argv).toContain(`${maskClonePath}/${name}`);

      const scopeResult = await validateWriteScopeChain(maskClonePath, name);
      expect(scopeResult.ok).toBe(false);
      if (scopeResult.ok) return;
      expect(scopeResult.error).toBe('WRITE_SCOPE_UNCAPTURABLE');

      await rm(join(maskClonePath, name), { recursive: true, force: true });
      await symlink('.', join(maskClonePath, name));
      const symlinkResult = await checkMaskPathsNotSymlinks(maskClonePath);
      expect(symlinkResult.ok).toBe(false);
      if (symlinkResult.ok) return;
      expect(symlinkResult.message).toContain(name);
    },
  );
});

// ---------------------------------------------------------------------------
// classifyWikiShape (T25/D19)
// ---------------------------------------------------------------------------

describe('classifyWikiShape', () => {
  it('returns nested-private for empty git ls-files output', () => {
    expect(classifyWikiShape('')).toBe('nested-private');
  });

  it('returns nested-private for whitespace-only output', () => {
    expect(classifyWikiShape('\n')).toBe('nested-private');
  });

  it('returns tracked for non-empty git ls-files output', () => {
    expect(classifyWikiShape('wiki/issues/WK-0001.md\nwiki/plans/PLN-0001.md\n')).toBe('tracked');
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan (D6 Phase 3) — frozen plan object for direct bwrap spawn.
//
// Shares its mount-logic walk (buildJailPlanSteps) with buildJailArgs above —
// same conditions, same order, same values (see jail.ts's own comment on
// buildJailPlanSteps) — so these suites mirror the buildJailArgs ones above
// rather than re-deriving the recipe from scratch. Two shape differences from
// buildJailArgs's argv: (1) bwrapArgs excludes the leading 'bwrap' program
// name (Node's spawn(cmd, args) takes the binary separately from its argv);
// (2) bwrapArgs always ends with the worker command after `--`, never a bare
// `--` left for a caller to append to.
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — plan object shape', () => {
  it('produces bwrapArgs/mounts/env/cwd/command with the documented types', () => {
    const command = ['pi', '-p', '--mode', 'json'];
    const plan = buildBwrapPlan({ clonePath, command });

    expect(Array.isArray(plan.bwrapArgs)).toBe(true);
    expect(plan.bwrapArgs.every((tok) => typeof tok === 'string')).toBe(true);
    expect(Array.isArray(plan.mounts)).toBe(true);
    expect(plan.mounts.length).toBeGreaterThan(0);
    expect(typeof plan.env).toBe('object');
    expect(typeof plan.cwd).toBe('string');
    expect(Array.isArray(plan.command)).toBe(true);
    expect(plan.command).toEqual(command);
  });

  it('renders the base recipe (no S5 options) ending in "--chdir <cwd> -- <command...>", with no leading "bwrap" token', () => {
    const command = ['pi', '-p'];
    const plan = buildBwrapPlan({ clonePath, command });

    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi', '-p',
    ]);
    expect(plan.mounts.slice(0, SYSTEM_ROOTS.length)).toEqual(expectedSystemRootMounts());
    expect(plan.mounts[SYSTEM_ROOTS.length]).toEqual({ kind: 'proc', dst: '/proc' });
  });

  it('honors an explicit cwd distinct from clonePath, placed right after --chdir and mirrored on plan.cwd', () => {
    const cwd = `${clonePath}/work`;
    const plan = buildBwrapPlan({ clonePath, cwd, command: ['pi'] });

    expect(plan.cwd).toBe(cwd);
    const chdirIdx = plan.bwrapArgs.indexOf('--chdir');
    expect(plan.bwrapArgs[chdirIdx + 1]).toBe(cwd);
  });

  it("defaults env to {} and defensively copies a provided env/command rather than aliasing the caller's objects", () => {
    const bare = buildBwrapPlan({ clonePath, command: ['pi'] });
    expect(bare.env).toEqual({});

    const inputEnv = { FOO: 'bar' };
    const command = ['pi', '-p'];
    const plan = buildBwrapPlan({ clonePath, command, env: inputEnv });
    expect(plan.env).toEqual({ FOO: 'bar' });
    expect(plan.env).not.toBe(inputEnv);
    expect(plan.command).toEqual(command);
    expect(plan.command).not.toBe(command);
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan — injectedFiles (--file materialization)
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — injectedFiles', () => {
  it('assigns sequential fds starting at 3 and renders matching "--file <fd> <dest>" pairs before the "--" terminator', () => {
    const injectedFiles = [
      { content: '{"a":1}', dest: `${clonePath}/tmp/.pi-agent/models.json` },
      { content: 'second', dest: `${clonePath}/tmp/.pi-agent/second.json` },
    ];
    const plan = buildBwrapPlan({ clonePath, command: ['pi'], injectedFiles });

    const expectedInjected: BwrapInjectedFile[] = [
      { fd: 3, dest: injectedFiles[0].dest, content: injectedFiles[0].content, readOnly: false },
      { fd: 4, dest: injectedFiles[1].dest, content: injectedFiles[1].content, readOnly: false },
    ];
    expect(plan.injectedFiles).toEqual(expectedInjected);

    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--file', '3', injectedFiles[0].dest,
      '--file', '4', injectedFiles[1].dest,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
  });

  it('defaults injectedFiles to [] and emits no --file tokens when none are given', () => {
    const plan = buildBwrapPlan({ clonePath, command: ['pi'] });
    expect(plan.injectedFiles).toEqual([]);
    expect(plan.bwrapArgs).not.toContain('--file');
    expect(plan.bwrapArgs).not.toContain('--ro-bind-data');
  });

  it('an injected file with readOnly:true renders --ro-bind-data, one without renders --file', () => {
    const dest = `${clonePath}/tmp/.claude/.credentials.json`;
    const plan = buildBwrapPlan({
      clonePath,
      command: ['claude'],
      injectedFiles: [{ content: '{"token":"x"}', dest, readOnly: true }],
    });

    expect(plan.injectedFiles).toEqual([
      { fd: 3, dest, content: '{"token":"x"}', readOnly: true },
    ]);
    expect(plan.bwrapArgs).toEqual(expect.arrayContaining(['--ro-bind-data', '3', dest]));
    expect(plan.bwrapArgs).not.toContain('--file');
  });

  it('the symlinks option renders --symlink <target> <dest> after the injected files', () => {
    const dest = `${clonePath}/tmp/.claude/.credentials.json`;
    const injectedFiles = [{ content: '{"a":1}', dest: `${clonePath}/tmp/.pi-agent/models.json` }];
    const target = '/run/kb/login/.credentials.json';
    const plan = buildBwrapPlan({
      clonePath,
      command: ['claude'],
      injectedFiles,
      symlinks: [{ target, dest }],
    });

    expect(plan.symlinks).toEqual([{ target, dest }]);
    const fileIdx = plan.bwrapArgs.indexOf('--file');
    const symlinkIdx = plan.bwrapArgs.indexOf('--symlink');
    expect(fileIdx).toBeGreaterThan(-1);
    expect(symlinkIdx).toBeGreaterThan(fileIdx);
    expect(plan.bwrapArgs.slice(symlinkIdx, symlinkIdx + 3)).toEqual(['--symlink', target, dest]);
    // Still before --chdir/--.
    expect(plan.bwrapArgs.indexOf('--chdir')).toBeGreaterThan(symlinkIdx);
  });

  it('defaults symlinks to [] and emits no --symlink token when none are given', () => {
    const plan = buildBwrapPlan({ clonePath, command: ['pi'] });
    expect(plan.symlinks).toEqual([]);
    expect(plan.bwrapArgs).not.toContain('--symlink');
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan — write_scope sparse binds (mirrors buildJailArgs above)
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — write_scope sparse binds', () => {
  it('ro-binds the clone, then rw-binds each write_scope path, with --tmpfs /tmp present', () => {
    const plan = buildBwrapPlan({ clonePath, writeScope: ['src/', 'test/'], command: ['pi'] });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--ro-bind', clonePath, clonePath,
      '--bind', `${clonePath}/src`, `${clonePath}/src`,
      '--bind', `${clonePath}/test`, `${clonePath}/test`,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
  });

  it('keeps the clone fully writable (legacy shape) when writeScope is absent', () => {
    const plan = buildBwrapPlan({ clonePath, unshareNet: true, command: ['pi'] });
    const roBindMounts = plan.mounts.filter((m) => m.kind === 'ro-bind');
    // Only the final .git bind (system roots are ro-bind-try, not ro-bind).
    expect(roBindMounts).toEqual([{ kind: 'ro-bind', src: `${clonePath}/.git`, dst: `${clonePath}/.git` }]);
    const cloneMount: BwrapMount | undefined = plan.mounts.find((m) => m.dst === clonePath);
    expect(cloneMount).toEqual({ kind: 'bind', src: clonePath, dst: clonePath });
  });

  it('ro-binds the clone with zero write binds when writeScope is an empty array (the code_review shape)', () => {
    const plan = buildBwrapPlan({ clonePath, writeScope: [], command: ['pi'] });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--ro-bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan — data mounts (mirrors buildJailArgs above)
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — data mounts', () => {
  it('ro data mount produces --ro-bind, reflected in both bwrapArgs and mounts', () => {
    const plan = buildBwrapPlan({ clonePath, dataMounts: [{ path: '/data/ref', access: 'ro' }], command: ['pi'] });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', '/data/ref', '/data/ref',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
    expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'ro-bind', src: '/data/ref', dst: '/data/ref' }]));
  });

  it('rw data mount produces --bind, reflected in both bwrapArgs and mounts', () => {
    const plan = buildBwrapPlan({ clonePath, dataMounts: [{ path: '/tmp/scratch', access: 'rw' }], command: ['pi'] });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--bind', '/tmp/scratch', '/tmp/scratch',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
    expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'bind', src: '/tmp/scratch', dst: '/tmp/scratch' }]));
  });

  it('mixed ro and rw entries each produce their own correct bind flag, reflected in both bwrapArgs and mounts', () => {
    const plan = buildBwrapPlan({
      clonePath,
      dataMounts: [
        { path: '/data/ref', access: 'ro' },
        { path: '/tmp/scratch', access: 'rw' },
      ],
      command: ['pi'],
    });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', '/data/ref', '/data/ref',
      '--bind', '/tmp/scratch', '/tmp/scratch',
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
    expect(plan.mounts).toEqual(expect.arrayContaining([
      { kind: 'ro-bind', src: '/data/ref', dst: '/data/ref' },
      { kind: 'bind', src: '/tmp/scratch', dst: '/tmp/scratch' },
    ]));
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan — dual-shape wiki read axis (mirrors buildJailArgs above)
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — wiki read axis (T25/D19)', () => {
  it('tracked + implement: no wiki mask — wiki stays visible as part of the clone (DEC-0039)', () => {
    const plan = buildBwrapPlan({ clonePath, wikiShape: 'tracked', mode: 'implement', command: ['pi'] });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
    expect(plan.bwrapArgs).not.toContain(`${clonePath}/wiki`);
  });

  it('tracked + redteam: no wiki mask — wiki stays visible as part of the clone', () => {
    const plan = buildBwrapPlan({ clonePath, wikiShape: 'tracked', mode: 'redteam', command: ['pi'] });
    expect(plan.bwrapArgs).not.toContain(`${clonePath}/wiki`);
    // Only the final .git bind (system roots are ro-bind-try) — no wiki mask was added.
    expect(plan.mounts.filter((m) => m.kind === 'ro-bind')).toEqual([
      { kind: 'ro-bind', src: `${clonePath}/.git`, dst: `${clonePath}/.git` },
    ]);
  });

  it('nested-private + research with motherWikiPath: ro-binds the mother wiki into the clone', () => {
    const motherWikiPath = '/home/user/kb-dev-rig/wiki';
    const plan = buildBwrapPlan({
      clonePath,
      wikiShape: 'nested-private',
      mode: 'research',
      motherWikiPath,
      command: ['pi'],
    });
    expect(plan.bwrapArgs).toEqual([
      ...expectedSystemRootArgs(),
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--die-with-parent',
      '--unshare-pid',
      '--unshare-ipc',
      '--new-session',
      '--bind', clonePath, clonePath,
      '--ro-bind', motherWikiPath, `${clonePath}/wiki`,
      '--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`,
      '--chdir', clonePath,
      '--',
      'pi',
    ]);
  });

  it('nested-private + redteam WITHOUT motherWikiPath: no wiki bind — nothing to bind against', () => {
    const plan = buildBwrapPlan({ clonePath, wikiShape: 'nested-private', mode: 'redteam', command: ['pi'] });
    expect(plan.mounts.filter((m) => m.dst === `${clonePath}/wiki`)).toHaveLength(0);
    // Only the final .git bind (system roots are ro-bind-try).
    expect(plan.mounts.filter((m) => m.kind === 'ro-bind')).toEqual([
      { kind: 'ro-bind', src: `${clonePath}/.git`, dst: `${clonePath}/.git` },
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildBwrapPlan — command always follows "--" (contrast with buildJailArgs)
// ---------------------------------------------------------------------------

describe('buildBwrapPlan — no trailing bare "--"', () => {
  it('embeds the full worker command right after "--", unlike buildJailArgs which leaves a bare "--" for the caller to append to', () => {
    const command = ['pi', '-p', '--mode', 'json'];
    const plan = buildBwrapPlan({ clonePath, command });
    const jailArgv = buildJailArgs({ clonePath }).argv;

    // buildJailArgs's contract: caller appends the worker invocation after a bare '--'.
    expect(jailArgv[jailArgv.length - 1]).toBe('--');

    // buildBwrapPlan already embeds the command: the '--' terminator appears
    // exactly once, immediately followed by every command token, in order.
    const dashIdx = plan.bwrapArgs.indexOf('--');
    expect(plan.bwrapArgs.lastIndexOf('--')).toBe(dashIdx);
    expect(plan.bwrapArgs.slice(dashIdx + 1)).toEqual(command);
    expect(plan.bwrapArgs[plan.bwrapArgs.length - 1]).not.toBe('--');
  });
});

// ---------------------------------------------------------------------------
// DEC-0011 visibility wall assertions (WK-0103) — permanent enforcement,
// every build, forever (s6c0-rulings.md Wave 1 item 4 / WK-0103 acceptance
// criteria: "no `/` bind in any emitted plan; `$HOME` not present except the
// family's auth leaf; auth leaf exact path + correct ro/rw per mode;
// declared data_mounts present, undeclared paths absent").
//
// jail.ts itself has no notion of "family" — systemRoots and toolchainPaths
// are opts a family-aware CALLER (pipeline.ts, Wave 2) populates. These
// tests build the opts each family WOULD receive, per the evidence captured
// for this wave: pi/codex/claude CLIs live under ~/.npm-global-wsl/ (under
// $HOME — needs an exact toolchainPaths leaf). No family gets a $HOME
// credential bind any more: each credential file's jail path (pipeline.ts
// `buildAuthLeafBinds`) is a `--symlink` into the run's own `<runDir>/login/`
// folder, never a mount sourced from $HOME — and these tests
// assert buildJailArgs/buildBwrapPlan render no such mount.
// ---------------------------------------------------------------------------

describe('DEC-0011 visibility wall assertions (WK-0103)', () => {
  const HOME = '/home/testuser';
  type Family = 'pi' | 'codex' | 'claude';
  const families: Family[] = ['pi', 'codex', 'claude'];

  /** The toolchain opts a family-aware caller would pass for `mode`; no credential mount for any family. */
  function familyOpts(family: Family, mode: string): JailOpts {
    const toolchainPaths = [`${HOME}/.npm-global-wsl/bin/${family}`];
    return { clonePath, mode, toolchainPaths };
  }

  it('1. no plan for any family contains a whole-root "--ro-bind / /" bind', () => {
    for (const family of families) {
      const { argv } = buildJailArgs(familyOpts(family, 'implement'));
      let sawWholeRootBind = false;
      for (let i = 0; i + 2 < argv.length; i++) {
        if (argv[i] === '--ro-bind' && argv[i + 1] === '/' && argv[i + 2] === '/') sawWholeRootBind = true;
      }
      expect(sawWholeRootBind).toBe(false);
    }
  });

  it('2. no family plan mounts any $HOME path: credentials arrive via a run-dir symlink, never a bind', () => {
    // No toolchainPaths: isolates the property under test (the toolchain
    // leaf exemption is proven separately by test 4). jail.ts has no family
    // notion, so one representative plan per family/mode group proves it:
    // no mount is ever sourced from $HOME — the credential file's jail path
    // is a `--symlink` into `<runDir>/login/` instead (pipeline.ts), not a
    // mount (proven directly in the buildAuthLeafBinds test below).
    for (const mode of ['implement', 'code_review']) {
      const { mounts } = buildBwrapPlan({ clonePath, mode, command: ['agent'] });
      const homeSrcs = mounts
        .map((m) => m.src)
        .filter((src): src is string => typeof src === 'string' && src.startsWith(HOME));
      expect(homeSrcs).toHaveLength(0);
    }
  });

  describe('3. buildAuthLeafBinds: exact file per family, read-only in every mode', () => {
    const savedHome = process.env.HOME;
    beforeEach(() => {
      process.env.HOME = HOME;
    });
    afterEach(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    });

    // The result is mode-independent by construction (`readOnly` is always
    // true), so "every mode" is proven by the file list never carrying a
    // writable entry — `implement` cannot get a different shape.
    it('claude → ~/.claude/.credentials.json only, read-only', () => {
      expect(buildAuthLeafBinds('claude')).toEqual([
        { path: `${HOME}/.claude/.credentials.json`, label: '.claude/.credentials.json', readOnly: true },
      ]);
    });

    it('codex → ~/.codex/auth.json only (no config.toml), read-only', () => {
      expect(buildAuthLeafBinds('codex')).toEqual([
        { path: `${HOME}/.codex/auth.json`, label: '.codex/auth.json', readOnly: true },
      ]);
    });

    it('pi → no credential file', () => {
      expect(buildAuthLeafBinds('pi')).toEqual([]);
    });

    it('no $HOME → no credential file (the caller then fails closed with CREDENTIAL_NOT_CONFIGURED)', () => {
      delete process.env.HOME;
      expect(buildAuthLeafBinds('claude')).toEqual([]);
      expect(buildAuthLeafBinds('codex')).toEqual([]);
    });
  });

  it('4. toolchain paths are bound --ro-bind-try, as exact leaves', () => {
    const toolchainPaths = [
      `${HOME}/.npm-global-wsl/bin/pi`,
      `${HOME}/.npm-global-wsl/lib/node_modules/pi-agent/index.js`,
    ];

    const { argv } = buildJailArgs({ clonePath, toolchainPaths });
    for (const p of toolchainPaths) {
      const idx = argv.indexOf(p);
      expect(idx).toBeGreaterThan(0);
      expect(argv[idx - 1]).toBe('--ro-bind-try');
    }

    const plan = buildBwrapPlan({ clonePath, toolchainPaths, command: ['pi'] });
    for (const p of toolchainPaths) {
      expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'ro-bind-try', src: p, dst: p }]));
    }
  });

  it('5. declared data_mounts are present; an undeclared path never appears anywhere in the plan', () => {
    const declared = '/opt/central-envs/team-foo'; // e.g. an operator-declared conda env dir (s6c0-rulings.md ruling 6)
    const undeclared = `${HOME}/.ssh/id_rsa`;

    const { argv } = buildJailArgs({ clonePath, dataMounts: [{ path: declared, access: 'ro' }] });
    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', declared, declared]));
    expect(argv).not.toContain(undeclared);
  });

  it('6. runDirPath produces a READ-ONLY bind of the run directory, placed immediately before the final .git bind', () => {
    const runDir = `${HOME}/projects/repo/.agent-runs/runs/HO-0001/RUN-abc123`;
    const opts: JailOpts = {
      clonePath,
      runDirPath: runDir,
    };
    const plan = buildBwrapPlan({ ...opts, command: ['pi'] });

    expect(plan.mounts).toEqual(expect.arrayContaining([
      { kind: 'ro-bind', src: runDir, dst: runDir },
    ]));
    // No writable bind of the run dir exists any more.
    expect(plan.mounts.find((m) => m.kind === 'bind' && m.dst === runDir)).toBeUndefined();
    // The run-dir bind is emitted immediately before the .git bind, which
    // stays the last mount of every plan.
    const runDirIdx = plan.mounts.findIndex((m) => m.kind === 'ro-bind' && m.dst === runDir);
    expect(plan.mounts[runDirIdx + 1]).toEqual({
      kind: 'ro-bind',
      src: `${clonePath}/.git`,
      dst: `${clonePath}/.git`,
    });
    expectGitBindIsLastMount(plan.mounts, clonePath);
  });
});

// ---------------------------------------------------------------------------
// buildJailArgs/buildBwrapPlan — runtime env roots (WK-0201)
// ---------------------------------------------------------------------------

describe('runtime env roots (WK-0201)', () => {
  it('declared runtimeEnvPaths produce a strict --ro-bind, positioned after toolchainPaths and before the clone bind', () => {
    const toolchainPaths = ['/home/testuser/.npm-global-wsl/bin/claude'];
    const runtimeEnvPaths = ['/home/testuser/miniconda3/envs/myproject'];
    const { argv } = buildJailArgs({ clonePath, toolchainPaths, runtimeEnvPaths });

    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', runtimeEnvPaths[0], runtimeEnvPaths[0]]));
    const roBindIdx = argv.indexOf('--ro-bind');
    const toolchainIdx = argv.indexOf(toolchainPaths[0]);
    const cloneIdx = argv.indexOf(clonePath);
    expect(toolchainIdx).toBeGreaterThan(0);
    expect(roBindIdx).toBeGreaterThan(toolchainIdx);
    expect(cloneIdx).toBeGreaterThan(roBindIdx);
  });

  it('undeclared runtimeEnvPaths: the only --ro-bind in the plan is the final .git bind', () => {
    const { argv } = buildJailArgs({ clonePath });
    expect(argv.filter((tok) => tok === '--ro-bind')).toHaveLength(1);
    expect(argv).toEqual(expect.arrayContaining(['--ro-bind', `${clonePath}/.git`, `${clonePath}/.git`]));
  });

  it('multiple declared runtimeEnvPaths each get their own --ro-bind, reflected in both bwrapArgs and mounts', () => {
    const runtimeEnvPaths = ['/opt/envs/python-project', '/home/testuser/.cargo'];
    const plan = buildBwrapPlan({ clonePath, runtimeEnvPaths, command: ['pi'] });

    for (const p of runtimeEnvPaths) {
      expect(plan.bwrapArgs).toEqual(expect.arrayContaining(['--ro-bind', p, p]));
      expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'ro-bind', src: p, dst: p }]));
    }
  });
});

describe('classifyEntry / looksLikeFile — write_scope file vs directory classification', () => {
  it('looksLikeFile returns true for paths with file extensions', () => {
    expect(looksLikeFile('smoke-result.txt')).toBe(true);
    expect(looksLikeFile('src/index.ts')).toBe(true);
    expect(looksLikeFile('docs/notes.md')).toBe(true);
  });

  it('looksLikeFile returns false for directory-shaped paths', () => {
    expect(looksLikeFile('src/')).toBe(false);
    expect(looksLikeFile('src')).toBe(false);
    expect(looksLikeFile('docs/api')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The `.git` ro-bind is the LAST mount operation of every plan: worker plans
// for every family, and a host-validation step plan (no `writeScope` at
// all — the legacy whole-clone-rw shape). `expectGitBindIsLastMount` is this
// suite's own assertion helper, proven to bite by the final `it` below,
// which plants a violation (an extra rw bind landing AFTER the `.git` bind)
// and confirms the helper throws on it.
// ---------------------------------------------------------------------------

function expectGitBindIsLastMount(mounts: readonly BwrapMount[], clonePathUnderTest: string): void {
  const last = mounts[mounts.length - 1];
  expect(last).toEqual({ kind: 'ro-bind', src: `${clonePathUnderTest}/.git`, dst: `${clonePathUnderTest}/.git` });
}

describe('buildBwrapPlan — .git ro-bind is the last mount operation of every plan', () => {
  it('pi plan (sparse write_scope binds)', () => {
    const plan = buildBwrapPlan({ clonePath, writeScope: ['src/'], command: ['true'] });
    expectGitBindIsLastMount(plan.mounts, clonePath);
  });

  it('claude plan (exact-file/dir binds via familyWriteScope)', () => {
    const scoped = familyWriteScope('claude', ['docs/'], clonePath);
    const plan = buildBwrapPlan({ clonePath, writeScope: scoped, command: ['true'] });
    expectGitBindIsLastMount(plan.mounts, clonePath);
  });

  it('codex plan (exact-file/dir binds via familyWriteScope)', () => {
    const scoped = familyWriteScope('codex', ['docs/'], clonePath);
    const plan = buildBwrapPlan({ clonePath, writeScope: scoped, command: ['true'] });
    expectGitBindIsLastMount(plan.mounts, clonePath);
  });

  it('host-validation step plan (no writeScope at all — whole clone rw)', () => {
    const plan = buildBwrapPlan({ clonePath, command: ['true'] });
    expectGitBindIsLastMount(plan.mounts, clonePath);
  });

  it('planted-failure proof: the assertion fails when a rw bind of <clone>/.git/hooks lands after the final .git bind', () => {
    const plan = buildBwrapPlan({ clonePath, command: ['true'] });
    const corruptedMounts = [
      ...plan.mounts,
      { kind: 'bind' as const, src: `${clonePath}/.git/hooks`, dst: `${clonePath}/.git/hooks` },
    ];
    expect(() => expectGitBindIsLastMount(corruptedMounts, clonePath)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// familyWriteScope gives Claude exact-file binds, same shape as Codex; pi is
// unchanged (identity passthrough). No family ever widens a file entry to
// its parent directory any more (`deriveDirectoryScopedMounts` is retired).
// ---------------------------------------------------------------------------

describe('familyWriteScope — exact-file binds for claude, mirroring codex', () => {
  const scope = ['README.md', 'src/a.ts'];

  it('a claude plan for write_scope README.md and src/a.ts binds exactly those two files read-write, leaving the clone root and src/ read-only', () => {
    const scoped = familyWriteScope('claude', scope, clonePath);
    const plan = buildBwrapPlan({ clonePath, writeScope: scoped, command: ['claude'] });

    expect(plan.mounts).toEqual(expect.arrayContaining([
      { kind: 'bind', src: `${clonePath}/README.md`, dst: `${clonePath}/README.md` },
      { kind: 'bind', src: `${clonePath}/src/a.ts`, dst: `${clonePath}/src/a.ts` },
    ]));
    // The clone root stays read-only (sparse write_scope mode: step 7 ro-binds it).
    expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'ro-bind', src: clonePath, dst: clonePath }]));
    // src/ itself is never separately mounted -- only the exact file inside it.
    expect(plan.mounts.find((m) => m.dst === `${clonePath}/src`)).toBeUndefined();
  });

  it('codex and pi plans are unchanged: codex still gets exact-file binds, pi still passes write_scope through as-is', () => {
    const codexScoped = familyWriteScope('codex', scope, clonePath);
    const piScoped = familyWriteScope('pi', scope, clonePath);

    expect(new Set(codexScoped)).toEqual(new Set(scope));
    expect(piScoped).toEqual(scope);

    const codexPlan = buildBwrapPlan({ clonePath, writeScope: codexScoped, command: ['codex'] });
    expect(codexPlan.mounts).toEqual(expect.arrayContaining([
      { kind: 'bind', src: `${clonePath}/README.md`, dst: `${clonePath}/README.md` },
      { kind: 'bind', src: `${clonePath}/src/a.ts`, dst: `${clonePath}/src/a.ts` },
    ]));
  });
});

// ---------------------------------------------------------------------------
// WK-0301 — resolver bind for networked jails. Real caller semantics
// (host-validation.ts's setup step: `unshareNet: false`; every worker plan,
// pipeline.ts: `unshareNet: true`) mean this check only ever fires when
// `unshareNet` is explicitly `false` — a plan that leaves it unset (every
// test above) is untouched, so none of those exact-argv assertions see this
// addition. Temp-dir symlink fixtures only, never a real host path, so these
// stay deterministic across hosts (WSL2's real /etc/resolv.conf symlink
// included).
// ---------------------------------------------------------------------------

describe('buildJailArgs / buildBwrapPlan — resolver bind for networked jails (WK-0301)', () => {
  let fixtureDir: string;
  let outsideTarget: string;
  let resolvSymlink: string;
  let regularFile: string;
  let danglingSymlink: string;
  // Hermetic "no bind expected" baseline target for every comparison below: a
  // path inside the fixture dir that is deliberately never created, so
  // `resolveResolvBindTarget`'s `lstatSync` always throws ENOENT and returns
  // null (no bind) — never falling through to the production default of the
  // host's real /etc/resolv.conf (WK-0301 fix-up: that default coupled every
  // "no extra bind" comparison to whatever the host's layout happened to be,
  // e.g. an out-of-root symlink on WSL2).
  let noBindBaseline: string;

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), 'kb-resolv-fixture-'));
    outsideTarget = join(fixtureDir, 'outside', 'resolv.conf');
    await mkdir(join(fixtureDir, 'outside'), { recursive: true });
    await writeFile(outsideTarget, 'nameserver 203.0.113.53\n');

    resolvSymlink = join(fixtureDir, 'resolv.conf');
    await symlink(outsideTarget, resolvSymlink);

    regularFile = join(fixtureDir, 'regular-resolv.conf');
    await writeFile(regularFile, 'nameserver 203.0.113.53\n');

    danglingSymlink = join(fixtureDir, 'dangling-resolv.conf');
    await symlink(join(fixtureDir, 'does-not-exist', 'resolv.conf'), danglingSymlink);

    noBindBaseline = join(fixtureDir, 'no-resolv-here.conf'); // never created
  });

  afterEach(async () => {
    await rm(fixtureDir, { recursive: true, force: true });
  });

  // Why: the bite proof — this is the one assertion that fails against pre-fix jail.ts (no resolver-bind
  // step exists at all, so the extra `--ro-bind-try <target> <target>` pair is simply absent).
  it('symlinked layout: a jail that keeps network ro-binds exactly the symlink target, never its parent directory', () => {
    const argvResult = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: resolvSymlink });
    const idx = argvResult.argv.indexOf(outsideTarget);
    expect(idx).toBeGreaterThan(0);
    expect(argvResult.argv[idx - 1]).toBe('--ro-bind-try');
    expect(argvResult.argv[idx + 1]).toBe(outsideTarget);
    expect(argvResult.argv).not.toContain(join(fixtureDir, 'outside'));

    const plan = buildBwrapPlan({ clonePath, unshareNet: false, resolvConfPath: resolvSymlink, command: ['true'] });
    expect(plan.mounts).toEqual(expect.arrayContaining([{ kind: 'ro-bind-try', src: outsideTarget, dst: outsideTarget }]));
    // Exactly one bind for the target — never a directory bind standing in for it.
    expect(plan.mounts.filter((m) => m.dst === outsideTarget)).toHaveLength(1);
  });

  it('regular-file layout: a jail that keeps network adds no extra bind and is otherwise unchanged', () => {
    const withResolv = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: regularFile });
    const withoutResolv = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: noBindBaseline });
    expect(withResolv.argv).toEqual(withoutResolv.argv);
  });

  it('network-denied jails (unshareNet: true) get no resolver bind and keep --unshare-net, even with a symlinked fixture', () => {
    const withResolv = buildJailArgs({ clonePath, unshareNet: true, resolvConfPath: resolvSymlink });
    const withoutResolv = buildJailArgs({ clonePath, unshareNet: true });
    expect(withResolv.argv).toEqual(withoutResolv.argv);
    expect(withResolv.argv).toContain('--unshare-net');
    expect(withResolv.argv).not.toContain(outsideTarget);
  });

  it('a plan that leaves unshareNet unset never consults the resolver at all (worker/test-fixture default)', () => {
    const withResolv = buildJailArgs({ clonePath, resolvConfPath: resolvSymlink });
    const withoutResolv = buildJailArgs({ clonePath });
    expect(withResolv.argv).toEqual(withoutResolv.argv);
  });

  it('dangling target on the host: no bind is added, so bwrap itself is never asked to fail on it', () => {
    const withDangling = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: danglingSymlink });
    const withoutResolv = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: noBindBaseline });
    expect(withDangling.argv).toEqual(withoutResolv.argv);
  });

  it('a symlink target that already lies under a curated system root needs no extra bind', async () => {
    // The target must actually EXIST (realpath, not string prefixing, decides visibility) — the
    // system root directory itself always does, unlike a made-up subpath under it.
    const target = SYSTEM_ROOTS[0] ?? '/usr';
    const underRootSymlink = join(fixtureDir, 'under-root-resolv.conf');
    await symlink(target, underRootSymlink);
    const withResolv = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: underRootSymlink });
    const withoutResolv = buildJailArgs({ clonePath, unshareNet: false, resolvConfPath: noBindBaseline });
    expect(withResolv.argv).toEqual(withoutResolv.argv);
  });
});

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
    'SKIPPED: "real bwrap jail integration — resolver bind (WK-0301)" requires a working bwrap ' +
      '(`bwrap --ro-bind / / true` failed).',
  );
}

describe.skipIf(!BWRAP_FUNCTIONAL)('real bwrap jail integration — resolver bind (WK-0301)', () => {
  let liveClonePath: string;
  let liveOutsideDir: string;

  beforeEach(async () => {
    liveClonePath = await mkdtemp(join(tmpdir(), 'kb-jail-resolv-clone-'));
    liveOutsideDir = await mkdtemp(join(tmpdir(), 'kb-jail-resolv-outside-'));
    await writeFile(join(liveOutsideDir, 'resolv.conf'), 'nameserver 203.0.113.53\n');
    await symlink(join(liveOutsideDir, 'resolv.conf'), join(liveClonePath, 'resolv.conf'));
    // Every plan now carries an unconditional strict ro-bind of <clone>/.git,
    // so the bind target must exist on disk — a bare directory is enough,
    // this fixture never runs git.
    await mkdir(join(liveClonePath, '.git'));
  });

  afterEach(async () => {
    await rm(liveClonePath, { recursive: true, force: true });
    await rm(liveOutsideDir, { recursive: true, force: true });
  });

  // Why: proves the mechanism end to end against a real bwrap sandbox, not just argv shape — a symlink
  // inside the clone (ro-bind-tried as part of the clone bind itself) whose target lives OUTSIDE the
  // clone and every curated system root dangles without the WK-0301 bind, and resolves with it.
  it('a networked jail reads a symlinked resolv.conf whose target lies outside the clone and system roots', async () => {
    const plan = buildBwrapPlan({
      clonePath: liveClonePath,
      unshareNet: false,
      resolvConfPath: join(liveClonePath, 'resolv.conf'),
      command: ['cat', 'resolv.conf'],
    });
    const result = await spawnIsolated(plan, { timeoutMs: 10_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.exitCode).toBe(0);
    expect(result.data.stdout).toBe('nameserver 203.0.113.53\n');
  });
});
