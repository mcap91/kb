import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, execSync } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type { BwrapProbeResult, Handoff, V2HandoffMode } from '@kb/dispatch-core';
import { assemblePrompt, getKbRoot, parseHandoffContent } from '@kb/dispatch-core';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import * as cloneModule from '../packages/dispatch-core/src/clone.js';
import * as loginKeeperModule from '../packages/dispatch-core/src/login-keeper.js';
import * as deliveryModule from '../packages/dispatch-core/src/delivery.js';
import * as execDirectModule from '../packages/dispatch-core/src/exec-direct.js';
// Captured at file-load time, before any `vi.spyOn` in this file ever runs --
// the one guaranteed-pristine reference `mockExecBashSlowOnce` below falls
// back to beneath whatever spy `stubToolchainProbes` has already installed.
const REAL_EXEC_BASH = execDirectModule.execBash;
import * as captureModule from '../packages/dispatch-core/src/capture.js';
import { ok as dispatchOk, fail as dispatchFail } from '../packages/dispatch-core/src/errors.js';
import { runDispatch, type CancelHandle, type CancelPhase } from '../packages/dispatch-core/src/pipeline.js';
import { DELIVERY_STEP_TIMEOUT_SECONDS } from '../packages/dispatch-core/src/delivery.js';
import { SLICE_ID, slicesSection, writeSliceWorkItem } from './helpers/slice-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

const TESTS_DIR = resolve(process.cwd(), 'tests');

async function makeTempDir(prefix = 'kb-dispatch-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/**
 * Intercepts `execBash` (exec-direct.ts), recording every call's
 * `timeoutMs` and, the first time a call's `scriptContent` matches
 * `matchSubstring`, running a sleeping script through the real `execBash`
 * under a short `testTimeoutMs` instead of the real script -- the delivery
 * limit the pipeline computed (always `DELIVERY_STEP_TIMEOUT_SECONDS * 1000`
 * here) is left untouched, so the message the pipeline builds still names
 * the real 900 s limit. A later call matching the same substring (a
 * salvage retry's own script) falls through to whatever `execBash`
 * implementation was already installed, unmodified -- the same
 * "first call fails, retry is real" shape tests (d)/(e) above already use
 * via `buildStageScript`/`buildLandScript` overrides.
 *
 * Call this AFTER `stubToolchainProbes`, never before: that helper installs
 * its own `execBash` spy and reuses it across calls in one test (its own
 * doc comment warns that a second `vi.spyOn` on top would capture ITS spy
 * as "real" and recurse forever once that spy's own implementation is
 * reassigned). `vi.spyOn` on an already-spied property returns that SAME
 * spy rather than nesting a new one, so this reads the spy's CURRENT
 * implementation via `getMockImplementation()` -- a plain function
 * reference, not the spy object itself -- as the fallback for every
 * non-matching call, and re-stamps the one spy with a combined
 * implementation. `REAL_EXEC_BASH` (captured at file-load time, before any
 * spy exists) is used only for the substituted sleep call itself.
 */
function mockExecBashSlowOnce(
  matchSubstring: string,
  testTimeoutMs = 50,
): { seenTimeoutMs: Array<number | undefined> } {
  const spy = vi.spyOn(execDirectModule, 'execBash');
  const previousImpl = spy.getMockImplementation() ?? REAL_EXEC_BASH;
  const seenTimeoutMs: Array<number | undefined> = [];
  let applied = false;
  spy.mockImplementation(async (bashOpts) => {
    seenTimeoutMs.push(bashOpts.timeoutMs);
    if (!applied && bashOpts.scriptContent.includes(matchSubstring)) {
      applied = true;
      return REAL_EXEC_BASH({ ...bashOpts, scriptContent: '#!/bin/bash\nexec sleep 5\n', timeoutMs: testTimeoutMs });
    }
    return previousImpl(bashOpts);
  });
  return { seenTimeoutMs };
}

/**
 * Records every `execBash` call's `timeoutMs` and `scriptContent` without
 * altering behavior -- every call still runs through whatever implementation
 * was already installed (`stubToolchainProbes`'s stub-or-real passthrough).
 * Layered the same way `mockExecBashSlowOnce` is: never a second nested
 * `vi.spyOn`, reused via `getMockImplementation()`.
 */
function recordExecBashCalls(): { calls: Array<{ scriptContent: string; timeoutMs: number | undefined }> } {
  const spy = vi.spyOn(execDirectModule, 'execBash');
  const previousImpl = spy.getMockImplementation() ?? REAL_EXEC_BASH;
  const calls: Array<{ scriptContent: string; timeoutMs: number | undefined }> = [];
  spy.mockImplementation(async (bashOpts) => {
    calls.push({ scriptContent: bashOpts.scriptContent, timeoutMs: bashOpts.timeoutMs });
    return previousImpl(bashOpts);
  });
  return { calls };
}


function quotePosixArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeBareAgentLauncher(binDir: string, commandName: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const agentScriptPath = join(binDir, 'bare-agent.cjs');
  await writeFile(
    agentScriptPath,
    [
      "const { writeFileSync } = require('node:fs');",
      "const responsePath = process.env.AGENT_BLACKBOARD_RESPONSE_PATH;",
      "if (!responsePath) process.exit(2);",
      "writeFileSync(responsePath, '# Bare Agent Response\\n\\nresolved bare command\\n', 'utf-8');",
      '',
    ].join('\n'),
    'utf-8',
  );

  const commandPath = join(binDir, process.platform === 'win32' ? `${commandName}.CMD` : commandName);
  const commandBody = process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${agentScriptPath}" %*\r\n`
    : `#!/bin/sh\nexec ${quotePosixArg(process.execPath)} ${quotePosixArg(agentScriptPath)} "$@"\n`;
  await writeFile(commandPath, commandBody, 'utf-8');
  if (process.platform !== 'win32') {
    await chmod(commandPath, 0o755);
  }

  return commandPath;
}

async function writeStdoutAgentLauncher(binDir: string, commandName: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const agentScriptPath = join(binDir, `${commandName}-stdout-agent.cjs`);
  await writeFile(
    agentScriptPath,
    [
      "let input = '';",
      "process.stdin.setEncoding('utf-8');",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => {",
      "  process.stdout.write([",
      "    '# Fake Claude Response',",
      "    '',",
      "    `argv: ${JSON.stringify(process.argv.slice(2))}`,",
      "    `cwd: ${process.cwd()}`,",
      "    `wrapper_bytes: ${Buffer.byteLength(input, 'utf-8')}`,",
      "  ].join('\\n'));",
      "});",
      '',
    ].join('\n'),
    'utf-8',
  );

  const commandPath = join(binDir, process.platform === 'win32' ? `${commandName}.CMD` : commandName);
  const commandBody = process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${agentScriptPath}" %*\r\n`
    : `#!/bin/sh\nexec ${quotePosixArg(process.execPath)} ${quotePosixArg(agentScriptPath)} "$@"\n`;
  await writeFile(commandPath, commandBody, 'utf-8');
  if (process.platform !== 'win32') {
    await chmod(commandPath, 0o755);
  }

  return commandPath;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeManualHandoff(overrides?: Partial<{
  id: string;
  title: string;
  subject: string;
  allowed_agents: string[];
  mode: string;
  write_scope: string[];
}>): string {
  const id = overrides?.id ?? 'HO-0001';
  const title = overrides?.title ?? 'Test Handoff';
  const subject = overrides?.subject ?? 'kb:test';
  const agents = overrides?.allowed_agents ?? ['fake-agent'];
  const mode = overrides?.mode ?? 'implement';
  const writeScope = overrides?.write_scope ?? [];

  return [
    '---',
    'schema_version: 1',
    `id: ${id}`,
    `title: ${title}`,
    `subject: ${subject}`,
    `allowed_agents: [${agents.join(', ')}]`,
    `mode: ${mode}`,
    ...(writeScope.length > 0 ? ['write_scope:', ...writeScope.map((item) => `  - ${item}`)] : []),
    '---',
    '',
    '# Goal',
    'Exercise the dispatch pipeline.',
    '',
    '## Read First',
    '- AGENTS.md',
    '- README.md',
    '',
    '## Constraints',
    '- Keep tests deterministic',
    '',
  ].join('\n');
}

async function setupBootstrappedRepo(repoRoot: string): Promise<void> {
  // WK-0261: wiki/handoffs/ (and the handoff.md template) now ship only once
  // the dispatch layer is active — a real dispatch repo always has this by the
  // time createHandoff runs (init-dispatch + sync-contract precede it).
  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  const { bootstrap } = await import('@kb/wiki-core');
  const result = await bootstrap({ dir: repoRoot, repo: 'test/repo' });
  if (!result.ok) {
    throw new Error(result.message);
  }

  await writeFile(join(repoRoot, 'AGENTS.md'), '# Test agent guide\n');
  await writeFile(join(repoRoot, 'README.md'), '# Test repo\n');
  await mkdir(join(repoRoot, 'docs'), { recursive: true });
  await writeFile(join(repoRoot, 'docs', 'dispatch.md'), '# Dispatch doc\n');

  // WK-0152: createHandoff stamps base_sha from HEAD, so the repo must be a git repo with a commit.
  execSync('git init', { cwd: repoRoot, stdio: 'ignore' });
  execSync('git config user.email "test@test.com"', { cwd: repoRoot, stdio: 'ignore' });
  execSync('git config user.name "Test"', { cwd: repoRoot, stdio: 'ignore' });
  execSync('git add -A', { cwd: repoRoot, stdio: 'ignore' });
  execSync('git commit -m "init"', { cwd: repoRoot, stdio: 'ignore' });
}

describe('dispatch', () => {
  let tempDir: string;
  let repoRoot: string;
  let originalAppData: string | undefined;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalPath: string | undefined;
  let originalPathExt: string | undefined;
  let originalXdgConfigHome: string | undefined;

  const delayedStdoutAgentPath = resolve(TESTS_DIR, 'fixtures', 'delayed-stdout-agent.mjs');

  beforeEach(async () => {
    tempDir = await makeTempDir();
    repoRoot = join(tempDir, 'repo');
    await mkdir(repoRoot, { recursive: true });

    originalAppData = process.env['APPDATA'];
    originalHome = process.env['HOME'];
    originalUserProfile = process.env['USERPROFILE'];
    originalPath = process.env['PATH'];
    originalPathExt = process.env['PATHEXT'];
    originalXdgConfigHome = process.env['XDG_CONFIG_HOME'];
  });

  afterEach(async () => {
    if (originalAppData !== undefined) {
      process.env['APPDATA'] = originalAppData;
    } else {
      delete process.env['APPDATA'];
    }

    if (originalHome !== undefined) {
      process.env['HOME'] = originalHome;
    } else {
      delete process.env['HOME'];
    }

    if (originalUserProfile !== undefined) {
      process.env['USERPROFILE'] = originalUserProfile;
    } else {
      delete process.env['USERPROFILE'];
    }

    if (originalPath !== undefined) {
      process.env['PATH'] = originalPath;
    } else {
      delete process.env['PATH'];
    }

    if (originalPathExt !== undefined) {
      process.env['PATHEXT'] = originalPathExt;
    } else {
      delete process.env['PATHEXT'];
    }

    if (originalXdgConfigHome !== undefined) {
      process.env['XDG_CONFIG_HOME'] = originalXdgConfigHome;
    } else {
      delete process.env['XDG_CONFIG_HOME'];
    }

    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  });

  // Isolate HOME/APPDATA so getConfigDir()-derived probes (writability, cleanup's
  // token-dir scans) never touch the real operator home directory.
  async function setupIsolatedHome(): Promise<string> {
    let actualConfigDir: string;
    if (process.platform === 'win32') {
      const appdata = join(tempDir, 'config');
      process.env['APPDATA'] = appdata;
      actualConfigDir = join(appdata, 'kb-dispatch');
    } else {
      const home = join(tempDir, 'posix-home');
      process.env['HOME'] = home;
      // Ensure the HOME-based fallback is exercised, not an ambient XDG override.
      delete process.env['XDG_CONFIG_HOME'];
      actualConfigDir = join(home, '.config', 'kb-dispatch');
    }

    await mkdir(actualConfigDir, { recursive: true });
    return actualConfigDir;
  }

  describe('createHandoff', () => {
    it('creates the next HO handoff from the repo template', async () => {
      await setupBootstrappedRepo(repoRoot);
      const { createHandoff } = await import('@kb/dispatch-core');

      await writeSliceWorkItem(repoRoot, 'WK-0001', {
        title: 'Implement reviewed bundle launch',
        write_scope: ['packages/dispatch-core/src/launch.ts'],
        objective: 'Launch agents from reviewed bundles instead of the live repo root.',
        acceptance: ['Feature works as described'],
        validation: 'npm run typecheck && npm test',
      });

      const result = await createHandoff({
        dir: repoRoot,
        work_item: 'WK-0001',
        slice: SLICE_ID,
        constraints: ['Preserve signed review and launch tokens.'],
        expected_output: 'Updated dispatch core, CLI, MCP, and tests.',
        context: 'This handoff was authored by dispatch-core for operator review.',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.data.handoffId).toBe('HO-0001');
      expect(result.data.handoffRelativePath).toBe('wiki/handoffs/HO-0001.md');

      const content = await readFile(join(repoRoot, result.data.handoffRelativePath), 'utf-8');
      expect(content).toContain('id: "HO-0001"');
      expect(content).toContain('title: "Implement reviewed bundle launch"');
      expect(content).toContain('work_item: "WK-0001"');
      expect(content).toContain('- wiki/issues/WK-0001.md');
      expect(content).toContain('Launch agents from reviewed bundles instead of the live repo root.');
      expect(content).toContain('acceptance:');
      expect(content).toContain('- Feature works as described');
      expect(content).toContain('validation:');
      expect(content).toContain('- npm run typecheck && npm test');
      expect(content).toContain('base_ref:');
      expect(content).toContain('web: false');
    });

    it('allocates sequential HO ids via wiki-core allocator', async () => {
      await setupBootstrappedRepo(repoRoot);
      const { createHandoff } = await import('@kb/dispatch-core');

      await writeSliceWorkItem(repoRoot, 'WK-0001', { title: 'First handoff' });
      await writeSliceWorkItem(repoRoot, 'WK-0002', { title: 'Second handoff' });

      const r1 = await createHandoff({
        dir: repoRoot,
        work_item: 'WK-0001',
        slice: SLICE_ID,
      });
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.data.handoffId).toBe('HO-0001');

      const r2 = await createHandoff({
        dir: repoRoot,
        work_item: 'WK-0002',
        slice: SLICE_ID,
      });
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.data.handoffId).toBe('HO-0002');
    });

    it('round-trips through ho.ts parseHandoff', async () => {
      await setupBootstrappedRepo(repoRoot);
      const { createHandoff, parseHandoff } = await import('@kb/dispatch-core');

      await writeSliceWorkItem(repoRoot, 'WK-0003', {
        title: 'Round-trip test handoff',
        acceptance: ['Feature X works end-to-end', 'No regressions in existing tests'],
        validation: 'npm run typecheck && npm test',
        write_scope: ['packages/dispatch-core/src/'],
      });
      // With no base_ref, the row's files are looked up in the working tree.
      await mkdir(join(repoRoot, 'packages', 'dispatch-core', 'src'), { recursive: true });
      await writeFile(join(repoRoot, 'packages', 'dispatch-core', 'src', 'placeholder.ts'), 'export {};\n');

      const result = await createHandoff({
        dir: repoRoot,
        work_item: 'WK-0003',
        slice: SLICE_ID,
        web: true,
        credentials: ['GITHUB_TOKEN'],
        data_mounts: ['/data/models'],
        vars: ['DEBUG=1'],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // Parse the written file through ho.ts — the only parser
      const parsed = await parseHandoff(result.data.handoffPath);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      // Verify all v2 fields survived the round-trip
      expect(parsed.data.id).toBe(result.data.handoffId);
      expect(parsed.data.title).toBe('Round-trip test handoff');
      expect(parsed.data.mode).toBe('implement');
      expect(parsed.data.write_scope).toEqual(['packages/dispatch-core/src/']);
      expect(parsed.data.acceptance).toEqual(['Feature X works end-to-end', 'No regressions in existing tests']);
      expect(parsed.data.validation).toEqual(['npm run typecheck && npm test']);
      expect(parsed.data.web).toBe(true);
      expect(parsed.data.credentials).toEqual(['GITHUB_TOKEN']);
      expect(parsed.data.data_mounts).toEqual(['/data/models']);
      expect(parsed.data.read_first).toEqual(['packages/dispatch-core/src/', 'wiki/issues/WK-0003.md', 'docs/engineering_guidelines.md']);
      expect(parsed.data.vars).toEqual(['DEBUG=1']);
      expect(parsed.data.work_item).toBe('WK-0003');
      expect(parsed.data.slice).toBe(SLICE_ID);
    });
  });

  describe('WK-0116 initiative-resolution gate', () => {
    function gitInit(dir: string): void {
      execSync('git init', { cwd: dir, stdio: 'ignore' });
      execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'ignore' });
      execSync('git config user.name "Test"', { cwd: dir, stdio: 'ignore' });
    }

    function gitCommitAll(dir: string, message: string): void {
      execSync('git add -A', { cwd: dir, stdio: 'ignore' });
      execSync(`git commit -m "${message}"`, { cwd: dir, stdio: 'ignore' });
    }

    function headSha(dir: string): string {
      return execSync('git rev-parse HEAD', { cwd: dir }).toString().trim();
    }

    function makeGateHandoff(overrides: Partial<Handoff> = {}): Handoff {
      return {
        id: 'HO-0002',
        title: 'WK-0116 gate test handoff',
        mode: 'implement',
        slice: SLICE_ID,
        write_scope: ['src/'],
        base_ref: null,
        web: false,
        credentials: [],
        data_mounts: [],
        export_mounts: [],
        runtime_envs: [],
        read_first: [],
        vars: [],
        acceptance: ['AC-1: example'],
        validation: ['true'],
        status: 'draft',
        ...overrides,
      };
    }

    async function writeWorkItem(repo: string, id: string, opts: { initiative?: string } = {}): Promise<void> {
      await mkdir(join(repo, 'wiki', 'issues'), { recursive: true });
      const initiativeLine = opts.initiative !== undefined ? `initiative: ${opts.initiative}\n` : '';
      await writeFile(
        join(repo, 'wiki', 'issues', `${id}.md`),
        `---\nid: "${id}"\ntitle: "Fixture ${id}"\nstatus: todo\n${initiativeLine}---\n\n# ${id}: Fixture\n\n${slicesSection()}`,
        'utf-8',
      );
    }

    async function writeInitiative(repo: string, id: string): Promise<void> {
      await mkdir(join(repo, 'wiki', 'initiatives'), { recursive: true });
      await writeFile(
        join(repo, 'wiki', 'initiatives', `${id}.md`),
        `---\nid: "${id}"\ntitle: "Fixture ${id}"\nstatus: todo\n---\n\n# ${id}: Fixture\n`,
        'utf-8',
      );
    }

    beforeEach(() => {
      gitInit(repoRoot);
    });

    it('refuses an implement handoff that does not declare a work_item', async () => {
      await writeFile(join(repoRoot, 'README.md'), '# test\n');
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff(), repoRoot);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
      expect(result.message).toContain('work_item');
    });

    it('refuses an implement handoff whose work_item points to a nonexistent WK file', async () => {
      await writeFile(join(repoRoot, 'README.md'), '# test\n');
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ work_item: 'WK-9999' }), repoRoot);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WORK_ITEM_NOT_FOUND');
      expect(result.message).toContain('WK-9999');
    });

    it('admits an implement handoff whose work_item WK has no initiative set (DEC-0036: gate checks existence only)', async () => {
      await writeWorkItem(repoRoot, 'WK-0201');
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ work_item: 'WK-0201', base_sha: headSha(repoRoot) }), repoRoot);

      expect(result.ok).toBe(true);
    });

    it('admits an implement handoff whose work_item WK has a malformed initiative (DEC-0036: gate checks existence only)', async () => {
      await writeWorkItem(repoRoot, 'WK-0202', { initiative: 'NOT-AN-IN' });
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ work_item: 'WK-0202', base_sha: headSha(repoRoot) }), repoRoot);

      expect(result.ok).toBe(true);
    });

    it('admits an implement handoff whose work_item WK points at a nonexistent initiative (DEC-0036: gate checks existence only)', async () => {
      await writeWorkItem(repoRoot, 'WK-0203', { initiative: 'IN-9999' });
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ work_item: 'WK-0203', base_sha: headSha(repoRoot) }), repoRoot);

      expect(result.ok).toBe(true);
    });

    it('admits an implement handoff whose work_item WK exists on disk', async () => {
      await writeWorkItem(repoRoot, 'WK-0204', { initiative: 'IN-0204' });
      await writeInitiative(repoRoot, 'IN-0204');
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ work_item: 'WK-0204', base_sha: headSha(repoRoot) }), repoRoot);

      expect(result.ok).toBe(true);
    });

    it('admits a research handoff with no work_item (gate is implement-only)', async () => {
      await writeFile(join(repoRoot, 'README.md'), '# test\n');
      // WK-0152: a committed wiki/ file gives the normal (tracked) wiki shape the drift gate probes.
      await writeWorkItem(repoRoot, 'WK-0205');
      gitCommitAll(repoRoot, 'init');

      const { checkAdmission } = await import('@kb/dispatch-core');
      const result = await checkAdmission(makeGateHandoff({ mode: 'research', write_scope: [], base_sha: headSha(repoRoot) }), repoRoot);

      expect(result.ok).toBe(true);
    });

    it('parseHandoffContent accepts a well-formed work_item and rejects a malformed one', async () => {
      const { parseHandoffContent } = await import('@kb/dispatch-core');
      const base = [
        '---',
        'id: HO-0002',
        'title: Parse-time work_item validation',
        'mode: implement',
        'write_scope: ["src/"]',
        'work_item: WK-0205',
        'acceptance:',
        '  - "AC-1: example"',
        'validation: ["true"]',
        'status: draft',
        '---',
        '',
        '## Context',
      ].join('\n');

      const good = parseHandoffContent(base, 'HO-0002.md');
      expect(good.ok).toBe(true);
      if (good.ok) expect(good.data.work_item).toBe('WK-0205');

      const bad = parseHandoffContent(base.replace('work_item: WK-0205', 'work_item: not-a-wk'), 'HO-0002.md');
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error).toBe('BAD_RECORD');
    });
  });

  describe('lookup', () => {
    it('returns RUN_NOT_FOUND for nonexistent runId', async () => {
      await setupBootstrappedRepo(repoRoot);
      const { resolveRun } = await import('@kb/dispatch-core');

      const resolved = await resolveRun({
        dir: repoRoot,
        runId: 'RUN-00000000-0000-0000-0000-999999999999',
      });
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.error).toBe('RUN_NOT_FOUND');
      }
    });
  });

  describe('environment checks', () => {
    it('composes bwrap + container + writability facts into a stateless report (no registry, no persisted record)', async () => {
      await setupIsolatedHome();

      const { checkEnvironment } = await import('@kb/dispatch-core');
      // Point at the registry-less tempDir, not process.cwd(): from the repo root,
      // checkEnvironment finds wiki/.dispatch/backends.json and live-probes every
      // provider-pinned endpoint — real network calls whose latency depends on the
      // provider, which blew the 5s test timeout (observed 2026-11-09). This test's
      // seam is the stateless fact report; endpoint eligibility is not asserted here.
      const result = await checkEnvironment(tempDir);

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.data.platform).toBe(process.platform);
      expect(result.data.arch).toBe(process.arch);
      expect(typeof result.data.checkedAt).toBe('string');

      // bwrap facts (tier.ts probeBwrap() — the exact fact pipeline.ts gates on).
      expect(typeof result.data.bwrap.available).toBe('boolean');
      expect(typeof result.data.bwrap.unshareUserWorks).toBe('boolean');
      expect(typeof result.data.bwrap.kernelVersion).toBe('string');

      // Container + writability facts, informational only.
      expect(result.data.container).toBeDefined();
      expect(result.data.writability.home).toBeDefined();
      expect(result.data.writability.config_dir).toBeDefined();

      // v2 gates every family/mode on the single bwrap fact — one route, derived
      // (not persisted), consistent with the probe.
      expect(result.data.verdicts).toHaveLength(1);
      expect(result.data.verdicts[0]!.route).toBe('dispatch');
      expect(result.data.verdicts[0]!.viability).toBe(result.data.bwrap.available ? 'available' : 'blocked');
    });
  });

  describe('route viability verdicts', () => {
    const bwrapFacts = (overrides: Partial<BwrapProbeResult> = {}): BwrapProbeResult => ({
      available: true,
      bwrapVersion: '0.8.0',
      unshareUserWorks: true,
      kernelVersion: '6.6.0',
      usernsSysctl: '0',
      ...overrides,
    });

    it('reports the dispatch route available when bwrap works end-to-end', async () => {
      const { deriveRouteVerdicts } = await import('@kb/dispatch-core');
      const verdicts = deriveRouteVerdicts(bwrapFacts());
      expect(verdicts).toEqual([
        { route: 'dispatch', viability: 'available', detail: expect.any(String) },
      ]);
    });

    it('blocks the dispatch route with install remediation when bwrap is not installed', async () => {
      const { deriveRouteVerdicts } = await import('@kb/dispatch-core');
      const verdicts = deriveRouteVerdicts(bwrapFacts({ available: false, bwrapVersion: null, unshareUserWorks: false }));
      expect(verdicts[0]!.viability).toBe('blocked');
      expect(verdicts[0]!.detail).toMatch(/bwrap is not installed/i);
    });

    it('blocks the dispatch route with AppArmor remediation when bwrap is present but --unshare-user fails', async () => {
      const { deriveRouteVerdicts } = await import('@kb/dispatch-core');
      const verdicts = deriveRouteVerdicts(bwrapFacts({ available: false, unshareUserWorks: false }));
      expect(verdicts[0]!.viability).toBe('blocked');
      expect(verdicts[0]!.detail).toMatch(/apparmor|userns/i);
    });
  });

  describe('config dir resolution (XDG)', () => {
    it('honors a set, non-empty XDG_CONFIG_HOME on POSIX', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(resolveConfigDir('linux', { XDG_CONFIG_HOME: '/work/.kbconfig', HOME: '/home/user' }))
        .toBe(join('/work/.kbconfig', 'kb-dispatch'));
    });

    it('falls back to ~/.config when XDG_CONFIG_HOME is unset on POSIX', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(resolveConfigDir('linux', { HOME: '/home/user' }))
        .toBe(join('/home/user', '.config', 'kb-dispatch'));
    });

    it('falls back to ~/.config when XDG_CONFIG_HOME is set but empty on POSIX', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(resolveConfigDir('linux', { XDG_CONFIG_HOME: '', HOME: '/home/user' }))
        .toBe(join('/home/user', '.config', 'kb-dispatch'));
    });

    it('throws on POSIX when neither XDG_CONFIG_HOME nor HOME is set', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(() => resolveConfigDir('linux', {})).toThrow(/HOME is not set/);
    });

    it('ignores XDG_CONFIG_HOME on Windows and prefers APPDATA', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(resolveConfigDir('win32', { APPDATA: 'C:\\AppData', XDG_CONFIG_HOME: '/ignored' }))
        .toBe(join('C:\\AppData', 'kb-dispatch'));
    });

    it('falls back to USERPROFILE/.config on Windows when APPDATA is unset', async () => {
      const { resolveConfigDir } = await import('@kb/dispatch-core');
      expect(resolveConfigDir('win32', { USERPROFILE: 'C:\\Users\\u' }))
        .toBe(join('C:\\Users\\u', '.config', 'kb-dispatch'));
    });
  });

  describe('container detection', () => {
    it('flags a Kubernetes host via KUBERNETES_SERVICE_HOST', async () => {
      const { detectContainer } = await import('@kb/dispatch-core');
      const original = process.env['KUBERNETES_SERVICE_HOST'];
      process.env['KUBERNETES_SERVICE_HOST'] = '172.20.0.1';
      try {
        const detection = await detectContainer();
        expect(detection.kubernetes_service_host).toBe(true);
        expect(detection.detected).toBe(true);
      } finally {
        if (original !== undefined) process.env['KUBERNETES_SERVICE_HOST'] = original;
        else delete process.env['KUBERNETES_SERVICE_HOST'];
      }
    });

    it('does not flag Kubernetes without the service-host env var', async () => {
      const { detectContainer } = await import('@kb/dispatch-core');
      const original = process.env['KUBERNETES_SERVICE_HOST'];
      delete process.env['KUBERNETES_SERVICE_HOST'];
      try {
        const detection = await detectContainer();
        expect(detection.kubernetes_service_host).toBe(false);
        if (process.platform === 'win32') expect(detection.detected).toBe(false);
      } finally {
        if (original !== undefined) process.env['KUBERNETES_SERVICE_HOST'] = original;
      }
    });
  });

  describe('cleanup', () => {
    it('removes orphan review directories from .agent-runs', async () => {
      await setupIsolatedHome();
      await setupBootstrappedRepo(repoRoot);
      const { cleanup } = await import('@kb/dispatch-core');

      const orphanId = `RV-${randomUUID()}`;
      const orphanDir = join(repoRoot, '.agent-runs', 'reviews', orphanId, 'metadata');
      await mkdir(orphanDir, { recursive: true });
      await writeFile(join(orphanDir, 'review.json'), '{}');

      const result = await cleanup({
        dir: repoRoot,
        maxAgeDays: 0,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.data.orphanReviews).toContain(orphanId);
      }
    });
  });

});

describe('runProcess timeout guard', () => {
  it('kills a child that never exits and reports failure within the timeout', async () => {
    // Regression: on container sandboxes (Saturn pods) the bwrap probe spawns a process
    // that neither exits nor errors under seccomp, hanging check-environment forever.
    // runProcess must bound the wait so the probe degrades to "unsupported" rather than hang.
    const { runProcess } = await import('@kb/dispatch-core');
    const result = await runProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      process.env,
      1000,
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain('timeout');
  }, 8000);
});

// ---------------------------------------------------------------------------
// pipeline.ts — WK-0244 per-HO worker timeout.
//
// Stubbed-clock seam: spawn-isolated.ts's `spawnIsolated` is mocked (the same
// established technique as tests/dispatch-v2-e2e.test.ts's WK-0122
// effort-passthrough suite) rather than waiting out a real 3600s/5400s timer.
// The mock captures the `timeoutMs` pipeline.ts actually hands it — the real
// watchdog kill boundary spawn-isolated.ts's own kill timer fires on — and
// separately controls whether the simulated worker is reported as killed
// (`timedOut: true`, an empty worker-output.log — WK-0244's own incidents all
// show a 0-byte worker-output.log on a watchdog kill). Proving "runs past
// 3600s without being killed" this way means proving the pipeline requested
// a LARGER bound than 3600s from the one clock spawn-isolated.ts owns, not
// literally waiting past 3600s of wall time.
// ---------------------------------------------------------------------------

interface TimeoutRepoOpts {
  /** Extra frontmatter line (e.g. `worker_timeout_seconds: 3600`) spliced into the fixture HO. */
  workerTimeoutSecondsLine?: string;
  /** When set, written as wiki/.dispatch/limits.json before the initial commit. */
  limitsJson?: Record<string, unknown>;
  /** Extra tracked files (path -> content) committed in the initial commit, so they are part of base_sha. */
  extraFiles?: Record<string, string>;
  /** Overrides the HO's write_scope (default `["src/"]`). */
  writeScope?: string[];
  /** Which family's login-only backend to register (default `claude`). */
  family?: 'claude' | 'codex';
  /** Handoff mode (default `implement`); a non-implement mode is advisory and should pair with `writeScope: []`. */
  mode?: 'implement' | 'code_review' | 'redteam' | 'research' | 'explore_code';
  /** When set, written as the fixture HO's `fixup_context` (a slice run otherwise leaves it blank). */
  fixupContext?: string;
}

/** A clean, committed temp repo with an implement-mode HO fixture + wiki/.dispatch/ tables (claude-saas or codex-saas backend — no credential profile needed). */
async function setupTimeoutRepo(opts: TimeoutRepoOpts = {}): Promise<string> {
  const repoRoot = await makeTempDir('kb-dispatch-timeout-');
  execFileSync('git', ['init'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });

  const timeoutLine = opts.workerTimeoutSecondsLine ? `\n${opts.workerTimeoutSecondsLine}` : '';
  const fixupLine = opts.fixupContext !== undefined ? `\nfixup_context: ${JSON.stringify(opts.fixupContext)}` : '';
  const writeScopeJson = JSON.stringify(opts.writeScope ?? ['src/']);
  const mode = opts.mode ?? 'implement';
  let hoContent = `---
id: HO-TIMEOUT
title: WK-0244 watchdog fixture
mode: ${mode}
write_scope: ${writeScopeJson}
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
work_item: WK-9244
slice: s1${timeoutLine}${fixupLine}
acceptance:
  - "AC-1: placeholder — spawnIsolated is mocked, so this HO is never actually dispatched to a worker"
validation: ["node --test test/"]
status: draft
---

## Task
Placeholder fixture for the WK-0244 watchdog test; spawnIsolated is mocked so this body is never read by a worker.
`;
  if (opts.family === 'codex') {
    hoContent = hoContent
      .replace(/^title: .*$/m, 'title: watchdog fixture (codex)')
      .replace(
        /^Placeholder fixture .*$/m,
        'Placeholder fixture for the watchdog test; spawnIsolated is mocked so this body is never read by a worker.',
      );
  }

  await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md'), hoContent, 'utf8');
  await writeFile(join(repoRoot, 'README.md'), 'kb-dispatch-timeout-fixture\n', 'utf8');

  for (const [relPath, fileContent] of Object.entries(opts.extraFiles ?? {})) {
    const fullPath = join(repoRoot, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, fileContent, 'utf8');
  }

  await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
  await writeFile(
    join(repoRoot, 'wiki', 'issues', 'WK-9244.md'),
    `---\nid: "WK-9244"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9244\n---\n\n# WK-9244: Fixture\n\n${slicesSection()}`,
    'utf8',
  );
  await mkdir(join(repoRoot, 'wiki', 'initiatives'), { recursive: true });
  await writeFile(
    join(repoRoot, 'wiki', 'initiatives', 'IN-9244.md'),
    '---\nid: "IN-9244"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9244: Fixture\n',
    'utf8',
  );

  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  const family = opts.family ?? 'claude';
  const backendName = family === 'codex' ? 'codex-saas' : 'claude-saas';
  const modelName = family === 'codex' ? 'gpt-5.5' : 'claude-sonnet-5';
  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'backends.json'),
    JSON.stringify({ [backendName]: { family, base_url: null, api_key_env: null } }, null, 2),
    'utf8',
  );
  await writeFile(
    join(repoRoot, 'wiki', '.dispatch', 'models.json'),
    JSON.stringify({ [modelName]: { available_on: [backendName], model_id: modelName } }, null, 2),
    'utf8',
  );
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify({ schema_version: 1 }), 'utf8');
  await writeHostConfig({ backends: { [backendName]: null } });
  if (opts.limitsJson) {
    await writeFile(join(repoRoot, 'wiki', '.dispatch', 'limits.json'), JSON.stringify(opts.limitsJson), 'utf8');
  }

  execFileSync('git', ['add', '-A'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoRoot });

  // WK-0152: stamp base_sha = HEAD so the base-drift gate admits this fresh-HEAD HO.
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
  const hoPath = join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md');
  const stamped = (await readFile(hoPath, 'utf8')).replace('base_ref: null\n', `base_ref: null\nbase_sha: "${head}"\n`);
  await writeFile(hoPath, stamped, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'stamp'], { cwd: repoRoot });

  return repoRoot;
}

/**
 * Create `salvage/HO-TIMEOUT/<runId>` as one commit via plumbing only
 * (`read-tree` into a throwaway `GIT_INDEX_FILE`, `update-index`,
 * `write-tree`, `commit-tree`, `update-ref`) — never `git checkout`/`git
 * commit`, so the fixture's checked-out branch, real index and working tree
 * are untouched. Defaults the parent to the repo's current HEAD (the same
 * value admission resolves as `baseSha` for a fresh-HEAD HO, since nothing
 * else moves HEAD between `setupTimeoutRepo` and dispatch); pass
 * `parentSha` to build a deliberately non-matching branch instead. Returns
 * the branch name.
 */
function createSalvageBranch(opts: {
  repoRoot: string;
  /** Handoff id the salvage branch is filed under (default `HO-TIMEOUT`, this suite's own handoff). */
  handoffId?: string;
  runId: string;
  committerDate: string;
  parentSha?: string;
  files?: Record<string, string>;
  deletePaths?: string[];
  symlinks?: Record<string, string>;
}): string {
  const { repoRoot, runId } = opts;
  const handoffId = opts.handoffId ?? 'HO-TIMEOUT';
  const parent = opts.parentSha ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
  const indexPath = join(repoRoot, '.git', `tmp-salvage-index-${runId}`);
  const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
  execFileSync('git', ['read-tree', parent], { cwd: repoRoot, env: indexEnv });
  for (const [relPath, fileContent] of Object.entries(opts.files ?? {})) {
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: fileContent })
      .toString()
      .trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},${relPath}`], {
      cwd: repoRoot,
      env: indexEnv,
    });
  }
  for (const [relPath, target] of Object.entries(opts.symlinks ?? {})) {
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: target })
      .toString()
      .trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${blobSha},${relPath}`], {
      cwd: repoRoot,
      env: indexEnv,
    });
  }
  for (const relPath of opts.deletePaths ?? []) {
    execFileSync('git', ['update-index', '--force-remove', relPath], { cwd: repoRoot, env: indexEnv });
  }
  const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: indexEnv }).toString().trim();
  unlinkSync(indexPath);

  const commitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'kb-dispatch-test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'kb-dispatch-test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_AUTHOR_DATE: opts.committerDate,
    GIT_COMMITTER_DATE: opts.committerDate,
  };
  const commit = execFileSync(
    'git',
    ['commit-tree', tree, '-p', parent, '-m', `salvage: ${handoffId} ${runId}`],
    { cwd: repoRoot, env: commitEnv },
  )
    .toString()
    .trim();
  const branch = `salvage/${handoffId}/${runId}`;
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, commit], { cwd: repoRoot });
  return branch;
}

/**
 * A second implement handoff's file on disk, parsed live (never committed —
 * the cross-handoff salvage lookup, pipeline.ts's `findCrossHandoffSalvageMatch`,
 * reads `wiki/handoffs/<id>.md` straight off the working tree, the same way
 * `abandon-delivery.ts`'s `findContainingChainBranches` reads a handoff to
 * filter candidate branches). Defaults match `setupTimeoutRepo`'s own
 * `HO-TIMEOUT` fixture (`work_item: WK-9244`, `slice: s1`) so a salvage
 * branch filed under this id is a candidate for the same slice run.
 */
async function writeCrossHandoff(
  repoRoot: string,
  id: string,
  opts: { workItem?: string; slice?: string; fixupContext?: string; mode?: string } = {},
): Promise<void> {
  const workItem = opts.workItem ?? 'WK-9244';
  const slice = opts.slice ?? 's1';
  const mode = opts.mode ?? 'implement';
  const fixupLine = opts.fixupContext !== undefined ? `\nfixup_context: ${JSON.stringify(opts.fixupContext)}` : '';
  const content = `---
id: ${id}
title: Cross-handoff fixture
mode: ${mode}
write_scope: ["src/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: []
work_item: ${workItem}
slice: ${slice}${fixupLine}
acceptance:
  - "AC-1: placeholder — never dispatched directly in this suite"
validation: ["node --test test/"]
status: draft
---

## Task
Placeholder cross-handoff fixture; never dispatched in this suite, only
read live off disk by the cross-handoff salvage lookup.
`;
  const path = join(repoRoot, 'wiki', 'handoffs', `${id}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

/**
 * Mock spawnIsolated: capture the `timeoutMs` pipeline.ts requested, and
 * resolve as either a watchdog kill (`timedOut: true`, empty worker-output.log
 * — WK-0244's real incidents all show 0 bytes there) or a clean, immediate
 * completion. Mirrors dispatch-v2-e2e.test.ts's `mockSpawnIsolated`.
 */
function mockSpawnIsolatedForTimeout(behavior: 'timed_out' | 'completes'): { getTimeoutMs: () => number | undefined } {
  let capturedTimeoutMs: number | undefined;
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
    capturedTimeoutMs = opts?.timeoutMs;
    if (opts?.stdoutLogPath) {
      await writeFile(opts.stdoutLogPath, '', 'utf8');
    }
    return dispatchOk({
      stdout: '',
      stderr: '',
      exitCode: behavior === 'timed_out' ? null : 0,
      signal: behavior === 'timed_out' ? ('SIGTERM' as const) : null,
      truncated: false,
      timedOut: behavior === 'timed_out',
      streamDrainTimedOut: false,
    });
  });
  return { getTimeoutMs: () => capturedTimeoutMs };
}

describe('pipeline.ts — WK-0244 per-HO worker timeout (stubbed-clock seam: mocked spawnIsolated, no real wait)', () => {
  // A claude dispatch reads ~/.claude/.credentials.json once at launch; the
  // suite must run on a host that has none, so plant one in a throwaway HOME.
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  it('AC2 regression: no worker_timeout_seconds keeps the 3600s default watchdog bound, and the kill message reports 3600s', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(getTimeoutMs()).toBe(3600 * 1000);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Worker timed out after 3600s');
      expect(result.message).toContain('Raise it with worker_timeout_seconds on the handoff');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('AC1: worker_timeout_seconds: 5400 (cap raised to 7200 in limits.json) sets the watchdog bound to 5400s — never the 3600s constant — and the kill message reports 5400s', async () => {
    const repoRoot = await setupTimeoutRepo({
      workerTimeoutSecondsLine: 'worker_timeout_seconds: 5400',
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 7200 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      // spawn-isolated.ts's own kill timer only fires at the `timeoutMs` it is
      // handed — asserting 5400000 here is the stubbed-clock proof that a
      // worker still running at 3600s is NOT killed under this HO.
      expect(getTimeoutMs()).toBe(5400 * 1000);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Worker timed out after 5400s');
      expect(result.message).not.toContain('3600s');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('AC2 regression: no worker_timeout_seconds and no limits.json reports limit_source "built_in" and "built-in default" in the message', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('built-in default');
      expect(result.detail).toMatchObject({ configured_limit_seconds: 3600, limit_source: 'built_in' });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('limits.json default_worker_timeout_seconds: 600 (no handoff worker_timeout_seconds) sets the watchdog bound to 600s, sourced "repo_default"', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, default_worker_timeout_seconds: 600 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(getTimeoutMs()).toBe(600 * 1000);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Worker timed out after 600s');
      expect(result.message).toContain('limits.json default_worker_timeout_seconds');
      expect(result.detail).toMatchObject({ configured_limit_seconds: 600, limit_source: 'repo_default' });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a handoff worker_timeout_seconds: 3600 overrides the same limits.json default_worker_timeout_seconds: 600, sourced "handoff"', async () => {
    const repoRoot = await setupTimeoutRepo({
      workerTimeoutSecondsLine: 'worker_timeout_seconds: 3600',
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, default_worker_timeout_seconds: 600 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(getTimeoutMs()).toBe(3600 * 1000);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ configured_limit_seconds: 3600, limit_source: 'handoff' });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('onWorkerLimitResolved is called once with the repo default, before spawnIsolated is called', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, default_worker_timeout_seconds: 600 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    const resolvedLimits: number[] = [];
    let spawnIsolatedCalledAt = -1;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
      spawnIsolatedCalledAt = resolvedLimits.length;
      if (opts?.stdoutLogPath) {
        await writeFile(opts.stdoutLogPath, '', 'utf8');
      }
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM' as const,
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
      });
    });

    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        onWorkerLimitResolved: (seconds) => {
          resolvedLimits.push(seconds);
        },
      });
      expect(resolvedLimits).toEqual([600]);
      expect(spawnIsolatedCalledAt).toBe(1);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a limits.json whose default_worker_timeout_seconds exceeds its own cap refuses BAD_RECORD before spawn, with no handoff worker_timeout_seconds', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 600, default_worker_timeout_seconds: 601 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('timed_out');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(getTimeoutMs()).toBeUndefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — a claude login whose end time is already on disk at launch:
// refused before any clone or worker when it cannot outlast the run (worker
// limit + the renewal/setup margin), and reached otherwise. Same stubbed-clock
// seam as the suite above (mocked spawnIsolated); additionally spies on
// clone.ts's createClone (passthrough, not mocked) to prove the refused case
// never reaches it.
// ---------------------------------------------------------------------------

describe('pipeline.ts — a claude login\'s end does not refuse a run (stubbed-clock seam: mocked spawnIsolated, no real wait)', () => {
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  async function plantLogin(expiresAtMs: number): Promise<void> {
    if (!testHome) throw new Error('testHome not set');
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789', expiresAt: expiresAtMs } }),
      'utf8',
    );
    process.env.HOME = testHome;
  }

  // The planted login's end (30 minutes away) is outside the login keeper's
  // own 240s renewal lead, so no renewal is ever attempted here; this proves
  // only that the run is no longer refused for it (no launch-time check).
  it('reaches the mocked worker (createClone and spawnIsolated both called) when the login ends in 30 minutes under the built-in 3600s timeout', async () => {
    await plantLogin(Date.now() + 30 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const createCloneSpy = vi.spyOn(cloneModule, 'createClone');
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('completes');
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(createCloneSpy).toHaveBeenCalled();
      expect(getTimeoutMs()).toBeDefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('writes the claude watchdog fixture byte-identical to the one on main (no family override)', async () => {
    const repoRoot = await setupTimeoutRepo();
    try {
      const hoContent = await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md'), 'utf8');
      expect(hoContent).toMatch(/^title: \S+ watchdog fixture$/m);
      expect(hoContent).toMatch(
        /^Placeholder fixture for the \S+ watchdog test; spawnIsolated is mocked so this body is never read by a worker\.$/m,
      );
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('reaches the mocked worker when the same login ends in 8 hours', async () => {
    await plantLogin(Date.now() + 8 * 60 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('completes');
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(getTimeoutMs()).toBeDefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  // The login keeper's own wiring into pipeline.ts: `startLoginKeeper` gets
  // this run's exact `renewCliPath`/`baselineBytes`, and `noNewRenewals`
  // tracks the run's cancel signal and the post-worker abort.
  it('wires renewCliPath and baselineBytes from this run, with noNewRenewals not yet aborted while the worker runs', async () => {
    await plantLogin(Date.now() + 8 * 60 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const keeperSpy = vi.spyOn(loginKeeperModule, 'startLoginKeeper');
    let sawAbortedDuringSpawn: boolean | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
      sawAbortedDuringSpawn = keeperSpy.mock.calls[0]?.[0]?.noNewRenewals?.aborted;
      if (opts?.stdoutLogPath) await writeFile(opts.stdoutLogPath, '', 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(keeperSpy).toHaveBeenCalled();
      const opts = keeperSpy.mock.calls[0]![0];
      const loginEntry = opts.files[0]!;
      expect(loginEntry.renewCliPath).toBe('/usr/bin/claude');
      expect(loginEntry.baselineBytes).toBeDefined();
      expect(JSON.parse(loginEntry.baselineBytes!).claudeAiOauth.accessToken).toBe('planted-claude-access-0123456789');
      expect(sawAbortedDuringSpawn).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('aborts noNewRenewals when a cancel latches before the worker call', async () => {
    await plantLogin(Date.now() + 8 * 60 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const keeperSpy = vi.spyOn(loginKeeperModule, 'startLoginKeeper');
    let sawAbortedDuringSpawn: boolean | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
      sawAbortedDuringSpawn = keeperSpy.mock.calls[0]?.[0]?.noNewRenewals?.aborted;
      if (opts?.stdoutLogPath) await writeFile(opts.stdoutLogPath, '', 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        registerCancelCleanup: (handle: CancelHandle) => {
          handle.latch();
        },
      });
      expect(sawAbortedDuringSpawn).toBe(true);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('aborts noNewRenewals after the run returns, win or lose', async () => {
    await plantLogin(Date.now() + 8 * 60 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const keeperSpy = vi.spyOn(loginKeeperModule, 'startLoginKeeper');
    mockSpawnIsolatedForTimeout('completes');
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      const opts = keeperSpy.mock.calls[0]![0];
      expect(opts.noNewRenewals?.aborted).toBe(true);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — codex login lifetime refusal: same launch-end gate as the
// claude describe above, over a codex-saas backend (family: codex,
// api_key_env: null) with a planted three-part access-token JWT whose
// payload holds exp.
// ---------------------------------------------------------------------------

describe('pipeline.ts — a codex login\'s end does not refuse a run (stubbed-clock seam: mocked spawnIsolated, no real wait)', () => {
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.codex'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  function b64url(value: string): string {
    return Buffer.from(value, 'utf8').toString('base64url');
  }

  /** Build a fixture access token: a real three-part JWT shape, payload holds only `exp` (seconds since epoch). */
  function fixtureAccessToken(expSeconds: number): string {
    const header = b64url(JSON.stringify({ alg: 'none' }));
    const payload = b64url(JSON.stringify({ exp: expSeconds }));
    return `${header}.${payload}.sig`;
  }

  async function plantLogin(expiresAtMs: number): Promise<void> {
    if (!testHome) throw new Error('testHome not set');
    await writeFile(
      join(testHome, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: fixtureAccessToken(Math.floor(expiresAtMs / 1000)),
          refresh_token: 'planted-codex-refresh-0123456789',
        },
      }),
      'utf8',
    );
    process.env.HOME = testHome;
  }

  // The planted login's end (30 minutes away) is outside the login keeper's
  // own 240s renewal lead, so no renewal is ever attempted here; this proves
  // only that the run is no longer refused for it (no launch-time check).
  it('reaches the mocked worker (createClone and spawnIsolated both called) when the login ends in 30 minutes under the built-in 3600s timeout', async () => {
    await plantLogin(Date.now() + 30 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo({ family: 'codex' });
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    const createCloneSpy = vi.spyOn(cloneModule, 'createClone');
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('completes');
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(createCloneSpy).toHaveBeenCalled();
      expect(getTimeoutMs()).toBeDefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('writes the codex watchdog fixture with no wiki record id outside the 9000 range', async () => {
    const repoRoot = await setupTimeoutRepo({ family: 'codex' });
    try {
      const hoContent = await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md'), 'utf8');
      expect(hoContent.split('\n').find((line) => line.startsWith('title: '))).toBe('title: watchdog fixture (codex)');
      expect(hoContent).toContain(
        'Placeholder fixture for the watchdog test; spawnIsolated is mocked so this body is never read by a worker.',
      );
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('reaches the mocked worker when the same login ends in 2 days', async () => {
    await plantLogin(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const repoRoot = await setupTimeoutRepo({ family: 'codex' });
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    const { getTimeoutMs } = mockSpawnIsolatedForTimeout('completes');
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(getTimeoutMs()).toBeDefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — watchdog-kill salvage: the clone's uncommitted working tree,
// staged through the same stage -> check -> land protocol delivery.ts's
// implement branch uses, landed on a salvage/<handoff id>/<run id> branch
// that never merges. Same stubbed-clock seam as the suite above (mocked
// spawnIsolated) plus a fixed runId, so the salvage branch name is
// deterministic and the clone directory is addressable from the test.
// ---------------------------------------------------------------------------

describe('pipeline.ts — watchdog-kill salvage (mocked spawnIsolated, fixed runId)', () => {
  const SALVAGE_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000a1';
  const SALVAGE_BRANCH = `salvage/HO-TIMEOUT/${SALVAGE_RUN_ID}`;

  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  function listSalvageBranches(repoRoot: string): string[] {
    return execFileSync('git', ['branch', '--list', 'salvage/*'], { cwd: repoRoot })
      .toString()
      .split('\n')
      .map((line) => line.replace(/^\*?\s*/, '').trim())
      .filter((line) => line.length > 0);
  }

  function branchExists(repoRoot: string, branch: string): boolean {
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: repoRoot, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Mocks spawnIsolated to report a watchdog timeout after writing (or not
   * writing) files into the clone (`plan.cwd`) — the same mock shape as
   * `mockSpawnIsolatedForTimeout` above, extended to plant files and to
   * surface `plan.cwd`/the received `groupTeardown` back to the test.
   */
  function mockSpawnIsolatedForWatchdogSalvage(opts: {
    writeFiles?: Record<string, string>;
    teardownExhausted?: boolean;
  }): { getClonePath: () => string | undefined; getGroupTeardown: () => { killGraceMs: number } | undefined } {
    let capturedClonePath: string | undefined;
    let capturedGroupTeardown: { killGraceMs: number } | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      capturedClonePath = plan.cwd;
      capturedGroupTeardown = spawnOpts?.groupTeardown;
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      for (const [relPath, fileContent] of Object.entries(opts.writeFiles ?? {})) {
        const fullPath = join(plan.cwd, relPath);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, fileContent, 'utf8');
      }
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM' as const,
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
        ...(opts.teardownExhausted ? { teardownExhausted: true as const } : {}),
      });
    });
    return { getClonePath: () => capturedClonePath, getGroupTeardown: () => capturedGroupTeardown };
  }

  it('saved: a planted file in write_scope lands on salvage/<handoff id>/<run id>, parented on base_sha, never on dispatch/<handoff id>', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // admission.ts resolves baseSha for a fresh-HEAD (base_ref: null) HO as
    // the mother repo's CURRENT HEAD at admission time, never the HO's own
    // stamped `base_sha` frontmatter field (which predates its own "stamp"
    // commit) — so this is the mother repo's actual HEAD, read fresh here.
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { getClonePath } = mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);

      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(branchExists(repoRoot, 'dispatch/HO-TIMEOUT')).toBe(false);
      const shown = execFileSync('git', ['show', `${SALVAGE_BRANCH}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const partial = 1;\n');
      const parent = execFileSync('git', ['rev-parse', `${SALVAGE_BRANCH}^`], { cwd: repoRoot }).toString().trim();
      expect(parent).toBe(baseSha);
      const subject = execFileSync('git', ['log', '-1', '--format=%s', SALVAGE_BRANCH], { cwd: repoRoot }).toString().trim();
      expect(subject).toBe(`salvage: HO-TIMEOUT ${SALVAGE_RUN_ID}`);

      // See this suite's Read First: the throwaway HOME means removeClone's
      // structural guard refuses the clone directory (CANONICAL_CLONE_ROOT was
      // resolved from the real HOME at module import), so only the spy proves
      // the pipeline called it — the directory's own presence/absence proves
      // nothing here.
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a salvage land step stopped by its limit keeps the clone, naming it, with the "salvage land step timed out after <n> s" cause', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // `commit-tree` is the one line unique to the land script the salvage's
    // own `buildLandScript` call also runs (delivery.ts).
    const { seenTimeoutMs } = mockExecBashSlowOnce('commit-tree');
    const { getClonePath } = mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message).toContain(
        `Work not saved: salvage land step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s; the clone is kept at ${clonePath}.`,
      );
      expect(result.detail).toMatchObject({ salvage_status: 'failed', kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('ordering: the salvage attempt settles before clone removal starts, so the stage script sees an intact clone', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    // Holds the stage script (the salvage helper's first real git call) open
    // past the point a racing, unawaited `handleWatchdogKill` call site would
    // already have let the outer `finally` call `removeClone` — if that race
    // exists, `remove-called` lands before `stage-end` below.
    const order: string[] = [];
    const realRunStageScript = deliveryModule.runStageScript;
    vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async (opts) => {
      order.push('stage-start');
      await new Promise((resolve) => setTimeout(resolve, 50));
      const result = await realRunStageScript(opts);
      order.push('stage-end');
      return result;
    });
    vi.spyOn(cloneModule, 'removeClone').mockImplementation(async () => {
      order.push('remove-called');
      return dispatchOk(undefined);
    });
    mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(order).toEqual(['stage-start', 'stage-end', 'remove-called']);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('no_delta: nothing planted, salvage_status is no_delta, no salvage branch, message says nothing to save', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    mockSpawnIsolatedForWatchdogSalvage({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'no_delta', salvage_branch: null });
      expect(result.message).toContain('Nothing to save');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refused_out_of_scope: a planted edit outside write_scope refuses the salvage and writes quarantine.diff', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'README.md': 'edited outside write_scope\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', salvage_branch: null });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      const runDirs = await readdir(join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT'));
      const quarantinePath = join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runDirs[0]!, 'quarantine.diff');
      await stat(quarantinePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('secret_in_diff: a planted granted credential value refuses the salvage, and quarantine.diff never carries the value', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    mockSpawnIsolatedForWatchdogSalvage({
      writeFiles: { 'src/leak.ts': 'export const t = "planted-claude-access-0123456789";\n' },
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'secret_in_diff', salvage_branch: null });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      const runDirs = await readdir(join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT'));
      const quarantinePath = join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runDirs[0]!, 'quarantine.diff');
      const quarantineContent = await readFile(quarantinePath, 'utf8');
      expect(quarantineContent).not.toContain('planted-claude-access-0123456789');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('passes a positive groupTeardown.killGraceMs to spawnIsolated', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getGroupTeardown } = mockSpawnIsolatedForWatchdogSalvage({});
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      const groupTeardown = getGroupTeardown();
      expect(groupTeardown).toBeDefined();
      expect(groupTeardown!.killGraceMs).toBeGreaterThan(0);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('teardownExhausted: a planted file is not salvaged, the worker exit was never confirmed, and the clone is kept rather than removed', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const runStageScriptSpy = vi.spyOn(deliveryModule, 'runStageScript');
    const { getClonePath } = mockSpawnIsolatedForWatchdogSalvage({
      writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' },
      teardownExhausted: true,
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'failed', salvage_branch: null });
      expect(result.message).toContain('worker exit not confirmed');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(runStageScriptSpy).not.toHaveBeenCalled();

      // See this suite's Read First: the directory itself proves nothing here
      // (removeClone's structural guard already refuses it under the
      // throwaway HOME) — only the spy proves the pipeline chose to keep it.
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
      // The teardownExhausted branch also names the kept clone and marks
      // the worker's exit unconfirmed.
      expect(result.detail).toMatchObject({ kept_clone: clonePath, worker_exit_confirmed: false });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('failed: a stage script that always fails keeps the clone and names it, and removeClone is never called with it', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async () => ({
      ok: false,
      message: 'stage always fails for watchdog salvage',
    }));
    const { getClonePath } = mockSpawnIsolatedForWatchdogSalvage({
      writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' },
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message.endsWith(`the clone is kept at ${clonePath}.`)).toBe(true);
      expect(result.detail).toMatchObject({ salvage_status: 'failed', kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — every run end after the worker ran, that would
// otherwise fail or throw before a delivery outcome is computed, salvages
// the clone before it is removed. Same stubbed-clock seam as the suites
// above (mocked spawnIsolated, fixed runId); the worker here always
// COMPLETES (never a watchdog timeout) — the failure comes from the step
// after the worker returned.
// ---------------------------------------------------------------------------

describe('pipeline.ts — salvage on every failed run end (mocked spawnIsolated, fixed runId)', () => {
  const SALVAGE_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000c1';
  const SALVAGE_BRANCH = `salvage/HO-TIMEOUT/${SALVAGE_RUN_ID}`;
  const RESUME_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000c2';

  /** Minimal valid `claude -p --output-format json` success payload, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
  const FAKE_CLAUDE_JSON = JSON.stringify({ result: 'done', is_error: false, num_turns: 1 });

  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  function listSalvageBranches(repoRoot: string): string[] {
    return execFileSync('git', ['branch', '--list', 'salvage/*'], { cwd: repoRoot })
      .toString()
      .split('\n')
      .map((line) => line.replace(/^\*?\s*/, '').trim())
      .filter((line) => line.length > 0);
  }

  function branchExists(repoRoot: string, branch: string): boolean {
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: repoRoot, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  function runDirPath(repoRoot: string, runId: string): string {
    return join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runId);
  }

  /**
   * Mocks a worker that COMPLETES (never a watchdog timeout): plants
   * `writeFiles` (default `{ 'src/partial.ts': ... }`) into the clone, then
   * resolves with the given exit/signal/stderr/output shape. `skipOutputLog`
   * leaves `worker-output.log` missing entirely (case (b)); `timedOut`/
   * `teardownExhausted` exercise the one window (export-mount scan,
   * worker-output.log read) that reaches a `teardownExhausted` run end
   * without ever routing through `handleWatchdogKill` (case (n)).
   */
  function mockSpawnIsolatedForSalvageEnd(opts: {
    writeFiles?: Record<string, string>;
    exitCode?: number | null;
    signal?: string | null;
    stderr?: string;
    timedOut?: boolean;
    teardownExhausted?: boolean;
    skipOutputLog?: boolean;
    outputContent?: string;
  }): { getClonePath: () => string | undefined } {
    let capturedClonePath: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      capturedClonePath = plan.cwd;
      const filesToWrite = opts.writeFiles ?? { 'src/partial.ts': 'export const partial = 1;\n' };
      for (const [relPath, fileContent] of Object.entries(filesToWrite)) {
        const fullPath = join(plan.cwd, relPath);
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, fileContent, 'utf8');
      }
      if (spawnOpts?.stdoutLogPath && !opts.skipOutputLog) {
        await writeFile(spawnOpts.stdoutLogPath, opts.outputContent ?? FAKE_CLAUDE_JSON, 'utf8');
      }
      return dispatchOk({
        stdout: '',
        stderr: opts.stderr ?? '',
        exitCode: opts.exitCode === undefined ? 0 : opts.exitCode,
        signal: (opts.signal ?? null) as never,
        truncated: false,
        timedOut: opts.timedOut ?? false,
        streamDrainTimedOut: false,
        ...(opts.teardownExhausted ? { teardownExhausted: true as const } : {}),
      });
    });
    return { getClonePath: () => capturedClonePath };
  }

  /**
   * The resume half shared by cases (a)-(e) and (g): a second `runDispatch`
   * of the same handoff, a different fixed run id, and a completing mock
   * that reads `src/partial.ts` out of the clone BEFORE it writes anything —
   * proving the salvage branch, not the mock, put it there.
   */
  async function expectSalvageResumes(repoRoot: string, branch: string): Promise<void> {
    let sawPartial: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      sawPartial = await readFile(join(plan.cwd, 'src', 'partial.ts'), 'utf8').catch(() => undefined);
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    const result = await runDispatch({
      dir: repoRoot,
      handoff: 'wiki/handoffs/HO-TIMEOUT.md',
      model: 'claude-sonnet-5',
      backend: 'claude-saas',
      preflight: false,
      runId: RESUME_RUN_ID,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(sawPartial).toBe('export const partial = 1;\n');
    expect(result.data.delivery.status).toBe('delivered');
    const responseContent = await readFile(result.data.responsePath, 'utf8');
    expect(responseContent).toContain(`resumed_from: ${branch}`);
  }

  it('(a) a non-zero exit salvages before removing the clone, writes stderr-tail.log, and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({ exitCode: 1, stderr: 'boom\n' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);

      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      const shown = execFileSync('git', ['show', `${SALVAGE_BRANCH}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const partial = 1;\n');
      const parent = execFileSync('git', ['rev-parse', `${SALVAGE_BRANCH}^`], { cwd: repoRoot }).toString().trim();
      expect(parent).toBe(baseSha);

      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      const stderrTail = await readFile(join(runDirPath(repoRoot, SALVAGE_RUN_ID), 'stderr-tail.log'), 'utf8');
      expect(stderrTail).toBe('boom\n');

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(b) a missing worker-output.log salvages before removing the clone, and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({ skipOutputLog: true, exitCode: 0 });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Failed to read worker-output.log');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(c) claude output that does not parse salvages before removing the clone, and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({ outputContent: 'not json', exitCode: 0 });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ADAPTER_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(d) a failed stage step salvages before removing the clone (the salvage reruns the stage script itself), and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const realRunStageScript = deliveryModule.runStageScript;
    let stageCalls = 0;
    vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async (stageOpts) => {
      stageCalls += 1;
      if (stageCalls === 1) return { ok: false, message: 'stage failed for test (d)' };
      return realRunStageScript(stageOpts);
    });
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('stage failed for test (d)');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(stageCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(e) a failed land step salvages before removing the clone (the salvage reruns the land script itself), and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const realBuildLandScript = deliveryModule.buildLandScript;
    let landCalls = 0;
    vi.spyOn(deliveryModule, 'buildLandScript').mockImplementation((landOpts) => {
      landCalls += 1;
      if (landCalls === 1) return { scriptContent: '#!/bin/bash\nexit 3\n', scriptName: 'dispatch-land.sh' };
      return realBuildLandScript(landOpts);
    });
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('Land script exited with code 3.');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(landCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(f) a land CONFLICT stays an ok result and salvages the clone before removing it (no resume: the next base differs)', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // One branch per work item means admission itself refuses a handoff whose base_ref does not
    // name an already-unmerged dispatch/<work item> branch — so the race this test needs (the
    // branch moves AFTER admission reads its base, BEFORE the land) can no longer be staged before
    // the run starts; it is staged inside the worker mock instead, which fires after admission.
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    let capturedClonePath: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      capturedClonePath = plan.cwd;
      const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
      const indexPath = join(repoRoot, '.git', 'tmp-conflict-index');
      const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
      execFileSync('git', ['read-tree', base], { cwd: repoRoot, env: indexEnv });
      const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: 'export const other = 1;\n' })
        .toString()
        .trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},src/other.ts`], { cwd: repoRoot, env: indexEnv });
      const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: indexEnv }).toString().trim();
      unlinkSync(indexPath);
      const commitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'kb-dispatch-test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'kb-dispatch-test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_AUTHOR_DATE: '1700002000 +0000',
        GIT_COMMITTER_DATE: '1700002000 +0000',
      };
      const racingCommit = execFileSync(
        'git',
        ['commit-tree', tree, '-p', base, '-m', 'a race landed on the branch while this run was in flight'],
        { cwd: repoRoot, env: commitEnv },
      )
        .toString()
        .trim();
      execFileSync('git', ['update-ref', 'refs/heads/dispatch/WK-9244', racingCommit], { cwd: repoRoot });

      await mkdir(join(plan.cwd, 'src'), { recursive: true });
      await writeFile(join(plan.cwd, 'src', 'partial.ts'), 'export const partial = 1;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      }
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null as never,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    const getClonePath = (): string | undefined => capturedClonePath;
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('conflict');
      expect(result.data.salvage).toMatchObject({ status: 'saved', branch: SALVAGE_BRANCH });
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      const shown = execFileSync('git', ['show', `${SALVAGE_BRANCH}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const partial = 1;\n');

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(g) a thrown error after the worker ran salvages before removing the clone (the salvage reruns classifyStage itself), and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const realClassifyStage = deliveryModule.classifyStage;
    let classifyCalls = 0;
    vi.spyOn(deliveryModule, 'classifyStage').mockImplementation((stage, writeScope) => {
      classifyCalls += 1;
      if (classifyCalls === 1) throw new Error('classifyStage boom');
      return realClassifyStage(stage, writeScope);
    });
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Pipeline error after the worker ran:');
      expect(result.message).toContain('classifyStage boom');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(classifyCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(h) a refusal whose own quarantine diff fails still salvages (the retry quarantines the refusal), writes quarantine.diff, and makes no salvage branch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const realBuildQuarantineScript = deliveryModule.buildQuarantineScript;
    let quarantineCalls = 0;
    vi.spyOn(deliveryModule, 'buildQuarantineScript').mockImplementation((qOpts) => {
      quarantineCalls += 1;
      if (quarantineCalls === 1) return { scriptContent: '#!/bin/bash\nexit 1\n', scriptName: 'dispatch-quarantine.sh' };
      return realBuildQuarantineScript(qOpts);
    });
    mockSpawnIsolatedForSalvageEnd({ writeFiles: { 'README.md': 'edited outside write_scope\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', salvage_branch: null });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      await stat(join(runDirPath(repoRoot, SALVAGE_RUN_ID), 'quarantine.diff'));
      expect(quarantineCalls).toBe(2);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(i) a failed salvage (the stage script always fails) keeps the clone and names it, and removeClone is never called with it', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async () => ({ ok: false, message: 'stage always fails for test (i)' }));
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message.endsWith(`the clone is kept at ${clonePath}.`)).toBe(true);
      expect(result.detail).toMatchObject({ kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(j) a delivered run makes no salvage branch, and its stage and land calls run under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
    mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');
      expect(listSalvageBranches(repoRoot)).toEqual([]);

      // Same unique substrings tests (q)/(p) use for the stage/land scripts.
      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(j2) an advisory-mode run\'s mutation-check stage script also runs under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
    const repoRoot = await setupTimeoutRepo({ mode: 'redteam', writeScope: [] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
    mockSpawnIsolatedForSalvageEnd({ writeFiles: { 'README.md': 'advisory worker mutated this file anyway\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('no_changes');
      expect(listSalvageBranches(repoRoot)).toEqual([]);

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(k) a spawn failure (the worker never ran) calls no runStageScript', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const runStageScriptSpy = vi.spyOn(deliveryModule, 'runStageScript');
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async () =>
      dispatchFail('BWRAP_SPAWN_FAILED', 'bwrap process error: ENOENT'),
    );
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BWRAP_SPAWN_FAILED');
      expect(runStageScriptSpy).not.toHaveBeenCalled();
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(l) a throw after a delivered outcome propagates as today, and makes no salvage branch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    vi.spyOn(captureModule, 'writeResponseDoc').mockImplementationOnce(async () => {
      throw new Error('boom from capture');
    });
    mockSpawnIsolatedForSalvageEnd({});
    try {
      await expect(
        runDispatch({
          dir: repoRoot,
          handoff: 'wiki/handoffs/HO-TIMEOUT.md',
          model: 'claude-sonnet-5',
          backend: 'claude-saas',
          preflight: false,
          runId: SALVAGE_RUN_ID,
        }),
      ).rejects.toThrow('boom from capture');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(m) a stop latched in phase done: no salvage runs, and removeClone is never called with the clone path', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    let capturedHandle: CancelHandle | undefined;
    const realRunStageScript = deliveryModule.runStageScript;
    let stageCalls = 0;
    vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async (stageOpts) => {
      stageCalls += 1;
      if (stageCalls === 1) {
        capturedHandle?.latch();
        return { ok: false, message: 'stage failed for test (m)' };
      }
      return realRunStageScript(stageOpts);
    });
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toBe('stage failed for test (m)');
      expect(result.detail).not.toHaveProperty('salvage_status');
      expect(stageCalls).toBe(1);
      expect(listSalvageBranches(repoRoot)).toEqual([]);

      const clonePath = getClonePath();
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(n) an unconfirmed worker exit (teardownExhausted) on an end that returns before the timeout routing keeps the clone and names it, carrying worker_exit_confirmed: false', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const runStageScriptSpy = vi.spyOn(deliveryModule, 'runStageScript');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({
      skipOutputLog: true,
      timedOut: true,
      teardownExhausted: true,
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('worker exit not confirmed');
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.detail).toMatchObject({ kept_clone: clonePath, worker_exit_confirmed: false });
      expect(runStageScriptSpy).not.toHaveBeenCalled();
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(o) a quarantine diff step stopped by its limit fails closed with "Quarantine diff step timed out after <n> s.", salvages the refusal, and runs under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // `git diff --no-renames` is the one line unique to the quarantine
    // script (buildQuarantineScript) among the stage/land/quarantine scripts.
    const { seenTimeoutMs } = mockExecBashSlowOnce('diff --no-renames');
    mockSpawnIsolatedForSalvageEnd({ writeFiles: { 'README.md': 'edited outside write_scope\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Quarantine diff step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', salvage_branch: null });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      await stat(join(runDirPath(repoRoot, SALVAGE_RUN_ID), 'quarantine.diff'));
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(p) a land step stopped by its limit fails closed with "Land step timed out after <n> s.", salvages, resumes on the next dispatch, and runs under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    // `commit-tree` is the one line unique to the land script (buildLandScript).
    const { seenTimeoutMs } = mockExecBashSlowOnce('commit-tree');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Land step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(q) the delivery\'s own first stage attempt stopped by its limit salvages before removing the clone (the salvage reruns the stage script for real), and resumes on the next dispatch', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    // `diff-tree -r -z --raw --no-renames` is the one line unique to the
    // stage script (buildStageScript) among the stage/land/quarantine
    // scripts, so only the delivery's own first stage call (not the salvage's
    // land call) is replaced with a short sleep; the salvage's own stage call
    // falls through to the real implementation.
    const { seenTimeoutMs } = mockExecBashSlowOnce('diff-tree -r -z --raw --no-renames');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: SALVAGE_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Stage step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: SALVAGE_BRANCH });
      expect(result.message).toContain(SALVAGE_BRANCH);
      expect(branchExists(repoRoot, SALVAGE_BRANCH)).toBe(true);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      await expectSalvageResumes(repoRoot, SALVAGE_BRANCH);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — re-dispatch resumes from the newest matching salvage on the
// same base_sha: selected and scope-checked before the clone, restored into
// the clone's working tree after the pre-jail npm ci and before the worker
// spawns. Same stubbed-clock seam as the suites above (mocked spawnIsolated,
// fixed runId); the mock inspects `plan.cwd` synchronously, before the clone
// is torn down.
// ---------------------------------------------------------------------------

describe('pipeline.ts — salvage resume (same base_sha only)', () => {
  let savedHome: string | undefined;
  let testHome: string | undefined;
  let savedPath: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    savedPath = process.env.PATH;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedPath !== undefined) process.env.PATH = savedPath;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  /** Minimal valid `claude -p --output-format json` success payload, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
  const FAKE_CLAUDE_JSON = JSON.stringify({ result: 'done', is_error: false, num_turns: 1 });

  /** Mock a worker that completes cleanly, after letting `inspect` read the clone (`plan.cwd`) synchronously. */
  function mockSpawnIsolatedInspecting(inspect: (clonePath: string) => void | Promise<void>): void {
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
      if (opts?.stdoutLogPath) await writeFile(opts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      await inspect(plan.cwd);
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
  }

  /** Mock spawnIsolated to fail loudly if ever called — for refusal tests that must never reach the worker. */
  function mockSpawnIsolatedMustNotRun(): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async () => {
      throw new Error('spawnIsolated must not be called for this scenario');
    });
  }

  function promptPath(repoRoot: string, runId: string): string {
    return join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runId, 'prompt.txt');
  }

  it('restores the newest matching salvage into the clone before spawn: added file present, deleted file absent, index clean, resume paragraph in the prompt', async () => {
    const repoRoot = await setupTimeoutRepo({ extraFiles: { 'src/old.ts': 'export const old = 1;\n' } });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-basic',
      committerDate: '1700000000 +0000',
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
      deletePaths: ['src/old.ts'],
    });

    let seenPartial: string | undefined;
    let oldExists = true;
    let diffCachedEmpty = false;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      seenPartial = await readFile(join(clonePath, 'src', 'partial.ts'), 'utf8').catch(() => undefined);
      oldExists = await pathExists(join(clonePath, 'src', 'old.ts'));
      const diff = execFileSync('git', ['diff', '--cached'], { cwd: clonePath }).toString();
      diffCachedEmpty = diff.length === 0;
    });

    const runId = 'RUN-00000000-0000-4000-8000-00000000a001';
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId,
      });
      expect(result.ok).toBe(true);
      expect(seenPartial).toBe('export const partial = 1;\n');
      expect(oldExists).toBe(false);
      expect(diffCachedEmpty).toBe(true);

      const prompt = await readFile(promptPath(repoRoot, runId), 'utf8');
      expect(prompt).toContain('### Resumed work');
      expect(prompt).toContain('`git status` lists them');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('an emptied write_scope directory is re-created so the mount guard still resolves it', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'src/old.ts': 'export const old = 1;\n' },
      writeScope: ['src/'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-emptied-dir',
      committerDate: '1700000000 +0000',
      deletePaths: ['src/old.ts'],
    });

    let srcIsDir = false;
    let oldExists = true;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      srcIsDir = (await stat(join(clonePath, 'src')).catch(() => undefined))?.isDirectory() ?? false;
      oldExists = await pathExists(join(clonePath, 'src', 'old.ts'));
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a002',
      });
      expect(result.ok).toBe(true);
      expect(srcIsDir).toBe(true);
      expect(oldExists).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a salvage branch parented on a different base is ignored: no restore, no resume paragraph, and the response doc names the skip and its reason', async () => {
    const repoRoot = await setupTimeoutRepo({ extraFiles: { 'src/old.ts': 'export const old = 1;\n' } });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const initialSha = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const actualBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const branch = createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-wrong-base',
      committerDate: '1700000000 +0000',
      parentSha: initialSha,
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
    });

    let sawPartial = true;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawPartial = await pathExists(join(clonePath, 'src', 'partial.ts'));
    });

    const runId = 'RUN-00000000-0000-4000-8000-00000000a003';
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId,
      });
      expect(result.ok).toBe(true);
      expect(sawPartial).toBe(false);
      const prompt = await readFile(promptPath(repoRoot, runId), 'utf8');
      expect(prompt).not.toContain('### Resumed work');
      if (!result.ok) return;
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(
        `${branch}: parent ${initialSha.slice(0, 12)} is not the base ${actualBaseSha.slice(0, 12)}`,
      );
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('picks the newest committer date, even when its refname sorts lower', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-00000000-older',
      committerDate: '1700000000 +0000',
      files: { 'src/older.ts': 'export const older = 1;\n' },
    });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-fffffffff-newer',
      committerDate: '1700001000 +0000',
      files: { 'src/newer.ts': 'export const newer = 1;\n' },
    });

    let sawNewer = false;
    let sawOlder = false;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawNewer = await pathExists(join(clonePath, 'src', 'newer.ts'));
      sawOlder = await pathExists(join(clonePath, 'src', 'older.ts'));
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a004',
      });
      expect(result.ok).toBe(true);
      expect(sawNewer).toBe(true);
      expect(sawOlder).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('breaks a committer-date tie by the higher refname', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-00000000-tie',
      committerDate: '1700000000 +0000',
      files: { 'src/lower-refname.ts': 'export const lowerRefname = 1;\n' },
    });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-fffffffff-tie',
      committerDate: '1700000000 +0000',
      files: { 'src/higher-refname.ts': 'export const higherRefname = 1;\n' },
    });

    let sawHigher = false;
    let sawLower = false;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawHigher = await pathExists(join(clonePath, 'src', 'higher-refname.ts'));
      sawLower = await pathExists(join(clonePath, 'src', 'lower-refname.ts'));
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a005',
      });
      expect(result.ok).toBe(true);
      expect(sawHigher).toBe(true);
      expect(sawLower).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('host provisioning (pre-jail npm ci) never sees the resumed .npmrc; the worker spawn does', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'package-lock.json': '{}\n' },
      writeScope: ['src/', '.npmrc'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-npmrc',
      committerDate: '1700000000 +0000',
      files: { '.npmrc': '//registry.invalid/:_authToken=${KB_TEST_PLANTED_TOKEN}\n' },
    });

    const fakeNpmDir = await makeTempDir('kb-fake-npm-');
    const recordFile = join(fakeNpmDir, 'record.log');
    const npmPath = join(fakeNpmDir, 'npm');
    await writeFile(
      npmPath,
      [
        '#!/bin/sh',
        'if [ -f "$PWD/.npmrc" ]; then cat "$PWD/.npmrc" >> ' + quotePosixArg(recordFile) + '; else echo "(absent)" >> ' + quotePosixArg(recordFile) + '; fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf-8',
    );
    await chmod(npmPath, 0o755);
    process.env.PATH = `${fakeNpmDir}:${savedPath ?? ''}`;
    process.env.KB_TEST_PLANTED_TOKEN = 'planted-value-should-never-leak';

    let seenAtSpawn: string | undefined;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      seenAtSpawn = await readFile(join(clonePath, '.npmrc'), 'utf8').catch(() => undefined);
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a006',
      });
      expect(result.ok).toBe(true);
      const record = await readFile(recordFile, 'utf8').catch(() => '');
      expect(record).not.toContain('registry.invalid');
      expect(record).not.toContain('KB_TEST_PLANTED_TOKEN');
      expect(seenAtSpawn).toContain('registry.invalid');
    } finally {
      delete process.env.KB_TEST_PLANTED_TOKEN;
      await rm(fakeNpmDir, { recursive: true, force: true });
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('attributes for a restored file come from the mother HEAD, not a restored .gitattributes', async () => {
    const repoRoot = await setupTimeoutRepo({ writeScope: ['src/', '.gitattributes'] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-attrs',
      committerDate: '1700000000 +0000',
      files: {
        '.gitattributes': '* text eol=crlf\n',
        'src/text.ts': 'export const x = 1;\n',
      },
    });

    let seenBytes: Buffer | undefined;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      seenBytes = await readFile(join(clonePath, 'src', 'text.ts'));
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a007',
      });
      expect(result.ok).toBe(true);
      expect(seenBytes?.toString('utf8')).toBe('export const x = 1;\n');
      expect(seenBytes?.includes(0x0d)).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a write_scope entry naming a masked path refuses WRITE_SCOPE_UNCAPTURABLE at admission, before the clone and the salvage restore', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'src/keep.ts': 'export const keep = 1;\n' },
      writeScope: ['src/', '.env'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-env-symlink',
      committerDate: '1700000000 +0000',
      symlinks: { '.env': 'src/keep.ts' },
    });

    const spy = mockSpawnIsolatedMustNotRun();

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a008',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('WRITE_SCOPE_UNCAPTURABLE');
      expect(result.message).toContain('".env"');
      expect(result.message).toContain('host step');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a salvage that changes a path outside the current write_scope refuses before the clone, naming the branch and the path, with any earlier skip in the refusal detail', async () => {
    const repoRoot = await setupTimeoutRepo({ writeScope: ['src/a.ts'] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const actualBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const initialSha = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: repoRoot }).toString().trim();
    // Older, wrong-base candidate -- skipped by findLatestMatchingSalvage's
    // own loop before it reaches the newer, in-scope-checked one below; its
    // skip entry must still show up in the 6c refusal's own details.
    const skippedBranch = createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-narrowed-newer-wrong-base',
      committerDate: '1700001000 +0000',
      parentSha: initialSha,
      files: { 'src/a.ts': 'export const a = 1;\n' },
    });
    const branch = createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-narrowed',
      committerDate: '1700000000 +0000',
      files: {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 1;\n',
      },
    });

    const spawnSpy = mockSpawnIsolatedMustNotRun();
    const createCloneSpy = vi.spyOn(cloneModule, 'createClone');

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a009',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain(branch);
      expect(result.message).toContain('src/b.ts');
      expect(result.message).toContain('git branch -D');
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(createCloneSpy).not.toHaveBeenCalled();
      expect(result.detail).toMatchObject({
        skippedSalvage: {
          entries: [
            {
              branch: skippedBranch,
              reason: `parent ${initialSha.slice(0, 12)} is not the base ${actualBaseSha.slice(0, 12)}`,
            },
          ],
          unparsedCount: 0,
        },
      });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a salvage that deletes an exact-file write_scope entry refuses STALE_WRITE_SCOPE, naming the branch', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'src/a.ts': 'export const a = 1;\n', 'src/keep.ts': 'export const keep = 1;\n' },
      writeScope: ['src/a.ts'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const branch = createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-deleted-file',
      committerDate: '1700000000 +0000',
      deletePaths: ['src/a.ts'],
    });

    const spawnSpy = mockSpawnIsolatedMustNotRun();

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a010',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('STALE_WRITE_SCOPE');
      expect(result.message).toContain(branch);
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a salvage that deletes an extensionless exact-file write_scope entry (Makefile) still refuses STALE_WRITE_SCOPE', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { Makefile: 'build:\n\ttrue\n', 'src/keep.ts': 'export const keep = 1;\n' },
      writeScope: ['Makefile', 'src/'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const branch = createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-deleted-makefile',
      committerDate: '1700000000 +0000',
      deletePaths: ['Makefile'],
    });

    const spawnSpy = mockSpawnIsolatedMustNotRun();

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a011',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('STALE_WRITE_SCOPE');
      expect(result.message).toContain(branch);
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('an emptied write_scope directory whose last tracked file has a dot in its last segment (conf.d/) is still re-created', async () => {
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'conf.d/only.txt': 'setting=1\n', 'src/keep.ts': 'export const keep = 1;\n' },
      writeScope: ['conf.d/', 'src/'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    createSalvageBranch({
      repoRoot,
      runId: 'RUN-resume-emptied-confd',
      committerDate: '1700000000 +0000',
      deletePaths: ['conf.d/only.txt'],
    });

    let confdIsDir = false;
    let onlyExists = true;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      confdIsDir = (await stat(join(clonePath, 'conf.d')).catch(() => undefined))?.isDirectory() ?? false;
      onlyExists = await pathExists(join(clonePath, 'conf.d', 'only.txt'));
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000a012',
      });
      expect(result.ok).toBe(true);
      expect(confdIsDir).toBe(true);
      expect(onlyExists).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
  it('finds no salvage of its own, then resumes the newest matching salvage of an earlier handoff of the same work item and slice', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    await writeCrossHandoff(repoRoot, 'HO-XOTHR');
    const branch = createSalvageBranch({
      repoRoot,
      handoffId: 'HO-XOTHR',
      runId: 'RUN-cross-basic',
      committerDate: '1700000000 +0000',
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
    });

    let sawPartial: string | undefined;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawPartial = await readFile(join(clonePath, 'src', 'partial.ts'), 'utf8').catch(() => undefined);
    });

    const runId = 'RUN-00000000-0000-4000-8000-00000000c001';
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId,
      });
      expect(result.ok).toBe(true);
      expect(sawPartial).toBe('export const partial = 1;\n');
      if (!result.ok) return;
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(`resumed_from: ${branch}`);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('skips an earlier handoff\'s out-of-scope salvage and still resumes an older, in-scope one of another earlier handoff, naming the skip in the response doc', async () => {
    const repoRoot = await setupTimeoutRepo({ writeScope: ['src/a.ts'] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    await writeCrossHandoff(repoRoot, 'HO-XOUT');
    await writeCrossHandoff(repoRoot, 'HO-XIN');
    const outOfScopeBranch = createSalvageBranch({
      repoRoot,
      handoffId: 'HO-XOUT',
      runId: 'RUN-cross-oos',
      committerDate: '1700001000 +0000',
      files: { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
    });
    const inScopeBranch = createSalvageBranch({
      repoRoot,
      handoffId: 'HO-XIN',
      runId: 'RUN-cross-in',
      committerDate: '1700000000 +0000',
      files: { 'src/a.ts': 'export const a = 1;\n' },
    });

    let sawA: string | undefined;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawA = await readFile(join(clonePath, 'src', 'a.ts'), 'utf8').catch(() => undefined);
    });

    const runId = 'RUN-00000000-0000-4000-8000-00000000c002';
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId,
      });
      expect(result.ok).toBe(true);
      expect(sawA).toBe('export const a = 1;\n');
      if (!result.ok) return;
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(`resumed_from: ${inScopeBranch}`);
      expect(responseContent).toContain(`${outOfScopeBranch}: its changes fall outside the current write_scope`);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a fix-up handoff\'s salvage is never resumed into a slice run, nor the reverse', async () => {
    // Direction 1: this run is a plain slice run (blank fixup_context); the
    // only candidate salvage belongs to a fix-up of the same work item/slice.
    const slicRunRepo = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    await writeCrossHandoff(slicRunRepo, 'HO-XFIXUP', { fixupContext: 'prior review findings' });
    createSalvageBranch({
      repoRoot: slicRunRepo,
      handoffId: 'HO-XFIXUP',
      runId: 'RUN-cross-fixup',
      committerDate: '1700000000 +0000',
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
    });

    let sawPartial1 = true;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawPartial1 = await pathExists(join(clonePath, 'src', 'partial.ts'));
    });

    try {
      const result = await runDispatch({
        dir: slicRunRepo,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000c003',
      });
      expect(result.ok).toBe(true);
      expect(sawPartial1).toBe(false);
      if (!result.ok) return;
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).not.toContain('resumed_from:');
    } finally {
      await rm(slicRunRepo, { recursive: true, force: true });
    }

    // Direction 2: this run IS a fix-up (fixup_context set); the only
    // candidate salvage belongs to a plain slice run (blank fixup_context).
    const fixupRepo = await setupTimeoutRepo({ fixupContext: 'prior review findings for this run' });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    await writeCrossHandoff(fixupRepo, 'HO-XSLICE');
    createSalvageBranch({
      repoRoot: fixupRepo,
      handoffId: 'HO-XSLICE',
      runId: 'RUN-cross-slice',
      committerDate: '1700000000 +0000',
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
    });

    let sawPartial2 = true;
    mockSpawnIsolatedInspecting(async (clonePath) => {
      sawPartial2 = await pathExists(join(clonePath, 'src', 'partial.ts'));
    });

    try {
      const result = await runDispatch({
        dir: fixupRepo,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000c004',
      });
      expect(result.ok).toBe(true);
      expect(sawPartial2).toBe(false);
      if (!result.ok) return;
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).not.toContain('resumed_from:');
    } finally {
      await rm(fixupRepo, { recursive: true, force: true });
    }
  });

});

// ---------------------------------------------------------------------------
// pipeline.ts — the next dispatch of a handoff recovers each
// kept clone its earlier runs left behind, before step 6c picks a salvage
// branch to resume from. Same stubbed-clock seam as the suites above
// (mocked spawnIsolated, fixed runIds); every earlier run's `state.json` is
// hand-written by the fixture itself (a direct `runDispatch` call writes
// none of these — only the real controller does), and a kept clone is a
// real `git clone` of the fixture repo at its base, made directly at
// `getClonePathForRun(runId)` (clone.ts) under the throwaway `HOME` — never
// through `createClone`, so no second real run is actually dispatched for
// it.
//
// Read First (why only a `removeClone` spy proves a removal here, same as
// the watchdog-kill salvage suite above): under the throwaway `HOME` this
// suite sets, `removeClone`'s structural guard refuses every clone
// (`CANONICAL_CLONE_ROOT` was resolved from the real `HOME` at module
// import) — so a kept clone directory's own continued presence on disk
// proves nothing about whether the pipeline chose to remove it; only the
// spy call does.
// ---------------------------------------------------------------------------

describe('pipeline.ts — recovery of kept clones (mocked spawnIsolated, fixed runIds)', () => {
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  /** Minimal valid `claude -p --output-format json` success payload, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
  const FAKE_CLAUDE_JSON = JSON.stringify({ result: 'done', is_error: false, num_turns: 1 });

  function earlierRunDir(repoRoot: string, runId: string): string {
    return join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runId);
  }

  async function writeEarlierRunState(repoRoot: string, runId: string, state: Record<string, unknown>): Promise<void> {
    const runDir = earlierRunDir(repoRoot, runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  async function readEarlierRunState(repoRoot: string, runId: string): Promise<Record<string, unknown>> {
    const raw = await readFile(join(earlierRunDir(repoRoot, runId), 'state.json'), 'utf8');
    return JSON.parse(raw) as Record<string, unknown>;
  }

  /** A real `git clone` of the fixture repo, checked out at `baseSha`, made directly at the clone directory `getClonePathForRun` names — never through `createClone` (no real run for it). */
  async function makeKeptClone(runId: string, repoRoot: string, baseSha: string, writeFiles: Record<string, string> = {}): Promise<string> {
    const clonePath = cloneModule.getClonePathForRun(runId);
    await mkdir(dirname(clonePath), { recursive: true });
    execFileSync('git', ['clone', repoRoot, clonePath], { stdio: 'ignore' });
    execFileSync('git', ['checkout', baseSha], { cwd: clonePath, stdio: 'ignore' });
    for (const [relPath, fileContent] of Object.entries(writeFiles)) {
      const fullPath = join(clonePath, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, fileContent, 'utf8');
    }
    return clonePath;
  }

  /** A kept clone directory that exists but holds no git repository at all (case h) — or that recovery never needs to run `git` inside at all (cases c, i). */
  async function makeEmptyKeptCloneDir(runId: string): Promise<string> {
    const clonePath = cloneModule.getClonePathForRun(runId);
    await mkdir(clonePath, { recursive: true });
    return clonePath;
  }

  function branchExists(repoRoot: string, branch: string): boolean {
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: repoRoot, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One plumbing commit on an arbitrary branch ref, parented on `parentSha`
   * — mirrors `createSalvageBranch` above, but for refs outside
   * `salvage/<handoff id>/` (an existing `dispatch/<handoff id>`, the
   * superseded check), or for a pre-existing `salvage/<handoff id>/<run id>`
   * whose commit must read unambiguously OLDER than one `salvageClone`
   * creates live during the test (the "when the branch already exists"
   * short-circuit never runs `salvageClone` at all, so this is only
   * about keeping `findLatestMatchingSalvage`'s own `--sort=-committerdate`
   * from tie-breaking on refname between two commits made in the same
   * wall-clock second).
   */
  function createCommitOnRef(
    repoRoot: string,
    branchRef: string,
    parentSha: string,
    files: Record<string, string>,
    committerDate = '1700000000 +0000',
    message = 'test commit',
  ): string {
    const indexPath = join(repoRoot, '.git', `tmp-recovery-index-${randomUUID()}`);
    const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
    execFileSync('git', ['read-tree', parentSha], { cwd: repoRoot, env: indexEnv });
    for (const [relPath, fileContent] of Object.entries(files)) {
      const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: fileContent })
        .toString()
        .trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},${relPath}`], {
        cwd: repoRoot,
        env: indexEnv,
      });
    }
    const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: indexEnv }).toString().trim();
    unlinkSync(indexPath);
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'kb-dispatch-test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'kb-dispatch-test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: committerDate,
      GIT_COMMITTER_DATE: committerDate,
    };
    const commit = execFileSync('git', ['commit-tree', tree, '-p', parentSha, '-m', message], {
      cwd: repoRoot,
      env: commitEnv,
    })
      .toString()
      .trim();
    execFileSync('git', ['update-ref', branchRef, commit], { cwd: repoRoot });
    return commit;
  }

  it('(a)-(h): recovers a dead controller, a failed salvage, a cancelled stop, a secret in the diff (both credential families), and an existing branch, skips a live run, and resumes from the newly recovered branch', async () => {
    const RUN0 = 'RUN-00000000-0000-4000-8000-0000000000e0'; // (b) dead controller
    const RUN1 = 'RUN-00000000-0000-4000-8000-0000000000e1'; // (a) failed salvage's kept clone
    const RUN2 = 'RUN-00000000-0000-4000-8000-0000000000e2'; // (c) live run
    const RUN3 = 'RUN-00000000-0000-4000-8000-0000000000e3'; // (d) stop after worker finished
    const RUN4 = 'RUN-00000000-0000-4000-8000-0000000000e4'; // (e) claude accessToken in diff
    const RUN_F = 'RUN-00000000-0000-4000-8000-0000000000e5'; // (f) codex auth.json in diff
    const RUN5 = 'RUN-00000000-0000-4000-8000-0000000000e6'; // (g) existing salvage branch
    const RUN6 = 'RUN-00000000-0000-4000-8000-0000000000e7'; // (h) git rev-parse fails
    const THIS_RUN = 'RUN-00000000-0000-4000-8000-0000000000eb';

    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');

    const oldHeartbeat = new Date(Date.now() - 400_000).toISOString();
    const deadPid = 999999999;

    // (b) a controller that died: status running, a stale heartbeat, a dead pid.
    const run0ClonePath = await makeKeptClone(RUN0, repoRoot, baseSha, {});
    await writeEarlierRunState(repoRoot, RUN0, {
      schema_version: 2,
      run_id: RUN0,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'running',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:00:00.000Z',
      heartbeat_at: oldHeartbeat,
      completed_at: null,
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });

    // (a) a failed salvage's kept clone.
    const run1ClonePath = await makeKeptClone(RUN1, repoRoot, baseSha, { 'src/partial.ts': 'export const partial = 1;\n' });
    await writeEarlierRunState(repoRoot, RUN1, {
      schema_version: 2,
      run_id: RUN1,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:01:00.000Z',
      heartbeat_at: '2024-01-01T00:01:05.000Z',
      completed_at: '2024-01-01T00:01:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: stage always fails for watchdog salvage; the clone is kept.',
      salvage_status: 'failed',
      salvage_branch: null,
      kept_clone: run1ClonePath,
    });

    // (c) a live run: status running, THIS test process's own pid.
    const run2ClonePath = await makeKeptClone(RUN2, repoRoot, baseSha, { 'src/live.ts': 'export const live = 1;\n' });
    const run2StateBefore = {
      schema_version: 2,
      run_id: RUN2,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'running',
      pid: process.pid,
      pgid: process.pid,
      started_at: '2024-01-01T00:02:00.000Z',
      heartbeat_at: oldHeartbeat,
      completed_at: null,
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    };
    await writeEarlierRunState(repoRoot, RUN2, run2StateBefore);

    // (d) a stop after the worker finished: cancelled, no salvage fields.
    const run3ClonePath = await makeKeptClone(RUN3, repoRoot, baseSha, {});
    await writeEarlierRunState(repoRoot, RUN3, {
      schema_version: 2,
      run_id: RUN3,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:03:00.000Z',
      heartbeat_at: '2024-01-01T00:03:05.000Z',
      completed_at: '2024-01-01T00:03:05.000Z',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });

    // (e) a kept clone that holds the planted claude accessToken.
    const run4ClonePath = await makeKeptClone(RUN4, repoRoot, baseSha, {
      'src/leak.ts': 'export const t = "planted-claude-access-0123456789";\n',
    });
    await writeEarlierRunState(repoRoot, RUN4, {
      schema_version: 2,
      run_id: RUN4,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:04:00.000Z',
      heartbeat_at: '2024-01-01T00:04:05.000Z',
      completed_at: '2024-01-01T00:04:05.000Z',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });

    // (f) a kept clone that holds a planted codex auth.json value, while this run is claude.
    await mkdir(join(testHome!, '.codex'), { recursive: true });
    await writeFile(
      join(testHome!, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'planted-codex-secret-0123456789' } }),
      'utf8',
    );
    const runFClonePath = await makeKeptClone(RUN_F, repoRoot, baseSha, {
      'src/leak-codex.ts': 'export const t = "planted-codex-secret-0123456789";\n',
    });
    await writeEarlierRunState(repoRoot, RUN_F, {
      schema_version: 2,
      run_id: RUN_F,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'cancelled',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:04:30.000Z',
      heartbeat_at: '2024-01-01T00:04:35.000Z',
      completed_at: '2024-01-01T00:04:35.000Z',
      outcome: null,
      delivery_status: null,
      branch: null,
      error: null,
    });

    // (g) an existing salvage branch for this run — different content than the
    // kept clone's own current diff, so a re-salvage landing over it would
    // show up as a changed branch tip.
    const run5BranchRef = `refs/heads/salvage/HO-TIMEOUT/${RUN5}`;
    const run5ExistingCommit = createCommitOnRef(repoRoot, run5BranchRef, baseSha, {
      'src/already-saved.ts': 'export const saved = 1;\n',
    });
    const run5ClonePath = await makeKeptClone(RUN5, repoRoot, baseSha, {
      'src/already-saved.ts': 'export const saved = 2;\n',
    });
    await writeEarlierRunState(repoRoot, RUN5, {
      schema_version: 2,
      run_id: RUN5,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:05:00.000Z',
      heartbeat_at: '2024-01-01T00:05:05.000Z',
      completed_at: '2024-01-01T00:05:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: boom',
    });

    // (h) a kept clone directory that holds no git repository at all.
    const run6ClonePath = await makeEmptyKeptCloneDir(RUN6);
    await writeEarlierRunState(repoRoot, RUN6, {
      schema_version: 2,
      run_id: RUN6,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:06:00.000Z',
      heartbeat_at: '2024-01-01T00:06:05.000Z',
      completed_at: '2024-01-01T00:06:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: boom',
    });

    // The recovering dispatch itself: mocked worker completes normally, and
    // reads the resumed branch's own content out of ITS OWN fresh clone
    // (never one of the kept clones above) before writing success output.
    let sawPartial: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      sawPartial = await readFile(join(plan.cwd, 'src', 'partial.ts'), 'utf8').catch(() => undefined);
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: THIS_RUN,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');
      expect(sawPartial).toBe('export const partial = 1;\n');
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(`resumed_from: salvage/HO-TIMEOUT/${RUN1}`);

      // (b)
      const run0After = await readEarlierRunState(repoRoot, RUN0);
      expect(run0After.status).toBe('failed');
      expect(run0After.salvage_status).toBe('no_delta');
      expect(run0After.salvage_branch).toBeNull();
      expect(run0After.recovered_by_run).toBe(THIS_RUN);
      expect(run0After.kept_clone).toBeUndefined();
      expect(run0After.error).toBe(
        `PIPELINE_FAILED: The run's controller ended without writing a result; run ${THIS_RUN} recovered its clone.`,
      );
      expect(removeCloneSpy).toHaveBeenCalledWith(run0ClonePath);

      // (a)
      const run1After = await readEarlierRunState(repoRoot, RUN1);
      const run1Branch = `salvage/HO-TIMEOUT/${RUN1}`;
      expect(run1After.status).toBe('failed');
      expect(run1After.salvage_status).toBe('saved');
      expect(run1After.salvage_branch).toBe(run1Branch);
      expect(run1After.recovered_by_run).toBe(THIS_RUN);
      expect(run1After.kept_clone).toBeUndefined();
      expect(branchExists(repoRoot, run1Branch)).toBe(true);
      const run1Shown = execFileSync('git', ['show', `${run1Branch}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(run1Shown).toBe('export const partial = 1;\n');
      expect(removeCloneSpy).toHaveBeenCalledWith(run1ClonePath);

      // (c)
      const run2After = await readEarlierRunState(repoRoot, RUN2);
      expect(run2After).toEqual(run2StateBefore);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(run2ClonePath);
      expect(branchExists(repoRoot, `salvage/HO-TIMEOUT/${RUN2}`)).toBe(false);

      // (d)
      const run3After = await readEarlierRunState(repoRoot, RUN3);
      expect(run3After.status).toBe('cancelled');
      expect(run3After.salvage_status).toBe('no_delta');
      expect(run3After.salvage_branch).toBeNull();
      expect(run3After.recovered_by_run).toBe(THIS_RUN);
      expect(run3After.kept_clone).toBeUndefined();
      expect(removeCloneSpy).toHaveBeenCalledWith(run3ClonePath);

      // (e)
      const run4After = await readEarlierRunState(repoRoot, RUN4);
      expect(run4After.salvage_status).toBe('secret_in_diff');
      expect(run4After.salvage_branch).toBeNull();
      expect(run4After.recovered_by_run).toBe(THIS_RUN);
      expect(run4After.kept_clone).toBeUndefined();
      expect(branchExists(repoRoot, `salvage/HO-TIMEOUT/${RUN4}`)).toBe(false);
      expect(removeCloneSpy).toHaveBeenCalledWith(run4ClonePath);
      const run4Quarantine = await readFile(join(earlierRunDir(repoRoot, RUN4), 'quarantine.diff'), 'utf8');
      expect(run4Quarantine).not.toContain('planted-claude-access-0123456789');

      // (f)
      const runFAfter = await readEarlierRunState(repoRoot, RUN_F);
      expect(runFAfter.salvage_status).toBe('secret_in_diff');
      expect(runFAfter.salvage_branch).toBeNull();
      expect(removeCloneSpy).toHaveBeenCalledWith(runFClonePath);
      const runFQuarantine = await readFile(join(earlierRunDir(repoRoot, RUN_F), 'quarantine.diff'), 'utf8');
      expect(runFQuarantine).not.toContain('planted-codex-secret-0123456789');

      // (g)
      const run5After = await readEarlierRunState(repoRoot, RUN5);
      expect(run5After.salvage_status).toBe('saved');
      expect(run5After.salvage_branch).toBe(`salvage/HO-TIMEOUT/${RUN5}`);
      expect(run5After.recovered_by_run).toBe(THIS_RUN);
      expect(run5After.kept_clone).toBeUndefined();
      expect(removeCloneSpy).toHaveBeenCalledWith(run5ClonePath);
      const run5CommitAfter = execFileSync('git', ['rev-parse', run5BranchRef], { cwd: repoRoot }).toString().trim();
      expect(run5CommitAfter).toBe(run5ExistingCommit);

      // (h)
      const run6After = await readEarlierRunState(repoRoot, RUN6);
      expect(run6After.salvage_status).toBe('failed');
      expect(run6After.salvage_branch).toBeNull();
      expect(run6After.recovered_by_run).toBe(THIS_RUN);
      expect(run6After.kept_clone).toBe(run6ClonePath);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(run6ClonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(i): skips a run with worker_exit_confirmed: false, a delivered run, and a run superseded by an existing dispatch/<work item>', async () => {
    const RUN7 = 'RUN-00000000-0000-4000-8000-0000000000e8'; // worker_exit_confirmed: false
    const RUN8 = 'RUN-00000000-0000-4000-8000-0000000000e9'; // delivered
    const RUN9 = 'RUN-00000000-0000-4000-8000-0000000000ea'; // superseded
    const THIS_RUN = 'RUN-00000000-0000-4000-8000-0000000000ec';

    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const deadPid = 999999999;

    const run7ClonePath = await makeEmptyKeptCloneDir(RUN7);
    const run7StateBefore = {
      schema_version: 2,
      run_id: RUN7,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:07:00.000Z',
      heartbeat_at: '2024-01-01T00:07:05.000Z',
      completed_at: '2024-01-01T00:07:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: worker exit not confirmed; the clone is kept.',
      kept_clone: run7ClonePath,
      worker_exit_confirmed: false as const,
    };
    await writeEarlierRunState(repoRoot, RUN7, run7StateBefore);

    const run8ClonePath = await makeEmptyKeptCloneDir(RUN8);
    const run8StateBefore = {
      schema_version: 2,
      run_id: RUN8,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'delivered',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:08:00.000Z',
      heartbeat_at: '2024-01-01T00:08:05.000Z',
      completed_at: '2024-01-01T00:08:05.000Z',
      outcome: 'delivered',
      delivery_status: 'delivered',
      branch: 'dispatch/HO-TIMEOUT',
      error: null,
    };
    await writeEarlierRunState(repoRoot, RUN8, run8StateBefore);

    // superseded: the kept clone's own HEAD equals the parent of an existing dispatch/<work item>.
    const run9ClonePath = await makeKeptClone(RUN9, repoRoot, baseSha, {});
    createCommitOnRef(repoRoot, 'refs/heads/dispatch/WK-9244', baseSha, { 'README.md': 'delivered content\n' }, '1700000000 +0000', 'dispatch: HO-9999');
    // dispatch/WK-9244 is now a real unmerged chain end, so THIS run's own admission needs a
    // matching base_ref to be let through at all (one branch per work item gates every handoff of
    // it, this run's own re-dispatch of HO-TIMEOUT included) — its own delivery outcome stays
    // irrelevant to this test, only the (i)-skipped recovery candidates above are under test.
    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md'),
      (await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-TIMEOUT.md'), 'utf8')).replace('base_ref: null\n', 'base_ref: dispatch/WK-9244\n'),
      'utf8',
    );
    const run9StateBefore = {
      schema_version: 2,
      run_id: RUN9,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: deadPid,
      pgid: deadPid,
      started_at: '2024-01-01T00:09:00.000Z',
      heartbeat_at: '2024-01-01T00:09:05.000Z',
      completed_at: '2024-01-01T00:09:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: boom',
    };
    await writeEarlierRunState(repoRoot, RUN9, run9StateBefore);

    // This run's own worker never runs: dispatch/HO-TIMEOUT already exists
    // (from run8/run9's own fixture setup above) and this run plants nothing,
    // so its own delivery outcome is irrelevant to this test — only the
    // (i)-skipped candidates above are under test.
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: THIS_RUN,
      });
      if (!result.ok) throw new Error(`expected ok, got: ${result.error}: ${result.message}`);
      expect(result.ok).toBe(true);

      const run7After = await readEarlierRunState(repoRoot, RUN7);
      expect(run7After).toEqual(run7StateBefore);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(run7ClonePath);

      const run8After = await readEarlierRunState(repoRoot, RUN8);
      expect(run8After).toEqual(run8StateBefore);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(run8ClonePath);

      const run9After = await readEarlierRunState(repoRoot, RUN9);
      expect(run9After).toEqual(run9StateBefore);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(run9ClonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(j) a profiles.json that fails to load during recovery salvages no candidate, records each failed with kept_clone, and this run still delivers', async () => {
    const RUN_A = 'RUN-00000000-0000-4000-8000-0000000000f1';
    const THIS_RUN = 'RUN-00000000-0000-4000-8000-0000000000f2';

    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');

    const runAClonePath = await makeKeptClone(RUN_A, repoRoot, baseSha, { 'src/partial.ts': 'export const partial = 1;\n' });
    await writeEarlierRunState(repoRoot, RUN_A, {
      schema_version: 2,
      run_id: RUN_A,
      handoff_id: 'HO-TIMEOUT',
      model: 'claude-sonnet-5',
      status: 'failed',
      pid: 999999999,
      pgid: 999999999,
      started_at: '2024-01-01T00:00:00.000Z',
      heartbeat_at: '2024-01-01T00:00:05.000Z',
      completed_at: '2024-01-01T00:00:05.000Z',
      outcome: 'failed',
      delivery_status: null,
      branch: null,
      error: 'PIPELINE_FAILED: boom',
      salvage_status: 'failed',
      salvage_branch: null,
      kept_clone: runAClonePath,
    });

    // Malformed fixture written AFTER the first run — the recovery's own
    // scan-list build (loadKnownSecretValues -> loadProfilesConfig) fails on it.
    await writeFile(join(repoRoot, 'wiki', '.dispatch', 'profiles.json'), '{ not valid json', 'utf8');

    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await writeFile(join(plan.cwd, 'src', 'fresh.ts'), 'export const fresh = 1;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) await writeFile(spawnOpts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });

    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: THIS_RUN,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');

      const runAAfter = await readEarlierRunState(repoRoot, RUN_A);
      expect(runAAfter.salvage_status).toBe('failed');
      expect(runAAfter.kept_clone).toBe(runAClonePath);
      expect(runAAfter.recovered_by_run).toBe(THIS_RUN);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(runAClonePath);
      expect(branchExists(repoRoot, `salvage/HO-TIMEOUT/${RUN_A}`)).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — stop-run's cancel handle: the worker spawn call
// gets an AbortController signal; `registerCancelCleanup` now hands the
// caller a `CancelHandle` (`latch()` + `cleanup()`) instead of a bare
// closure. Same stubbed-clock seam as the watchdog-salvage suite above
// (mocked spawnIsolated, fixed runId), extended so the mock can wait on, or
// ignore, the signal `latch()`'s abort reaches.
// ---------------------------------------------------------------------------

describe('pipeline.ts — stop-run cancel handle (mocked spawnIsolated, fixed runId)', () => {
  const CANCEL_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000b1';
  const CANCEL_SALVAGE_BRANCH = `salvage/HO-TIMEOUT/${CANCEL_RUN_ID}`;

  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  function listSalvageBranches(repoRoot: string): string[] {
    return execFileSync('git', ['branch', '--list', 'salvage/*'], { cwd: repoRoot })
      .toString()
      .split('\n')
      .map((line) => line.replace(/^\*?\s*/, '').trim())
      .filter((line) => line.length > 0);
  }

  function branchExists(repoRoot: string, branch: string): boolean {
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: repoRoot, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  async function plantFiles(clonePath: string, writeFiles: Record<string, string>): Promise<void> {
    for (const [relPath, fileContent] of Object.entries(writeFiles)) {
      const fullPath = join(clonePath, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, fileContent, 'utf8');
    }
  }

  /**
   * Mocks spawnIsolated to plant files into the clone and then wait on the
   * `signal` it was handed: an already-aborted signal, or one that aborts
   * while the mock waits, resolves `stopped: true` (optionally with
   * `teardownExhausted`) the same way the real s4a-built `spawnIsolated`
   * does — never spawning anything else, never resolving any other way.
   */
  function mockSpawnIsolatedWaitingOnSignal(opts: {
    writeFiles?: Record<string, string>;
    teardownExhausted?: boolean;
  }): { getClonePath: () => string | undefined } {
    let capturedClonePath: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      await plantFiles(plan.cwd, opts.writeFiles ?? {});
      capturedClonePath = plan.cwd;
      const signal = spawnOpts?.signal;
      const stoppedResult = () =>
        dispatchOk({
          stdout: '',
          stderr: '',
          exitCode: null,
          signal: 'SIGTERM' as const,
          truncated: false,
          timedOut: false,
          streamDrainTimedOut: false,
          stopped: true as const,
          ...(opts.teardownExhausted ? { teardownExhausted: true as const } : {}),
        });
      if (!signal || signal.aborted) {
        return stoppedResult();
      }
      return await new Promise((resolvePromise) => {
        signal.addEventListener('abort', () => resolvePromise(stoppedResult()), { once: true });
      });
    });
    return { getClonePath: () => capturedClonePath };
  }

  /**
   * Mocks spawnIsolated to plant files and then resolve a NORMAL completion
   * only once the test calls `resolveNormally()` — ignoring the signal
   * entirely, to exercise the race where a latch lands but the mocked spawn
   * result never reports `stopped`.
   */
  function mockSpawnIsolatedIgnoringSignal(opts: {
    writeFiles?: Record<string, string>;
  }): { getClonePath: () => string | undefined; resolveNormally: () => void } {
    let capturedClonePath: string | undefined;
    let trigger: (() => void) | undefined;
    const ready = new Promise<void>((resolvePromise) => {
      trigger = resolvePromise;
    });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      await plantFiles(plan.cwd, opts.writeFiles ?? {});
      capturedClonePath = plan.cwd;
      await ready;
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    return { getClonePath: () => capturedClonePath, resolveNormally: () => trigger?.() };
  }

  it('a stop while the worker is running: latch() returns running, cleanup salvages and removes the clone, and the run resolves "stopped"', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const order: string[] = [];
    vi.spyOn(cloneModule, 'removeClone').mockImplementation(async (...args) => {
      order.push('remove-called');
      return { ok: true as const, data: undefined };
    });
    const { getClonePath } = mockSpawnIsolatedWaitingOnSignal({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    let capturedHandle: CancelHandle | undefined;
    try {
      const resultPromise = runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      await vi.waitFor(() => expect(getClonePath()).toBeDefined());
      // Let the planted file write actually land before latching.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

      const phase = capturedHandle!.latch();
      expect(phase).toBe('running');
      const cleanupPromise = capturedHandle!.cleanup().then((report) => {
        order.push('cleanup-resolved');
        return report;
      });

      const result = await resultPromise;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Worker stopped before it finished');

      const report = await cleanupPromise;
      expect(report).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
      expect(branchExists(repoRoot, CANCEL_SALVAGE_BRANCH)).toBe(true);
      // removeClone is called at least once by cleanup() itself (the
      // before/running branch); the outer `finally`'s own unconditional
      // removeClone call may fire a second, harmless (idempotent) time
      // afterward — only the ordering relative to `cleanup-resolved` matters
      // here: the clone is gone before the cleanup's own promise resolves.
      expect(order[0]).toBe('remove-called');
      expect(order.indexOf('remove-called')).toBeLessThan(order.indexOf('cleanup-resolved'));
      expect(getClonePath()).toBeDefined();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('latch before cleanup (the pending-state-write race): a normal completion after a latch still stops delivery, and a later cleanup still salvages', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getClonePath, resolveNormally } = mockSpawnIsolatedIgnoringSignal({
      writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' },
    });
    let capturedHandle: CancelHandle | undefined;
    try {
      const resultPromise = runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      await vi.waitFor(() => expect(getClonePath()).toBeDefined());
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

      const phase = capturedHandle!.latch();
      expect(phase).toBe('running');
      resolveNormally();

      const result = await resultPromise;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('Worker stopped before it finished');
      expect(branchExists(repoRoot, 'dispatch/HO-TIMEOUT')).toBe(false);

      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('teardownExhausted on a stop: nothing is salvaged, the cause is worker exit not confirmed, and the clone is kept rather than removed', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { getClonePath } = mockSpawnIsolatedWaitingOnSignal({
      writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' },
      teardownExhausted: true,
    });
    let capturedHandle: CancelHandle | undefined;
    try {
      const resultPromise = runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      await vi.waitFor(() => expect(getClonePath()).toBeDefined());
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

      const phase = capturedHandle!.latch();
      expect(phase).toBe('running');
      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'failed', worker_exit_confirmed: false });
      expect(report.salvage_branch).not.toBe(CANCEL_SALVAGE_BRANCH);

      const result = await resultPromise;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('Worker stopped before it finished');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
      // The report names the kept clone.
      expect(report.kept_clone).toBe(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('calling the handle after a normal completion: latch() returns done and the report has neither field', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    mockSpawnIsolatedForTimeout('completes');
    let capturedHandle: CancelHandle | undefined;
    try {
      await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      expect(capturedHandle).toBeDefined();
      const phase = capturedHandle!.latch();
      expect(phase).toBe('done');
      const report = await capturedHandle!.cleanup();
      expect(report).toEqual({});
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a stop during a watchdog salvage: latch captures salvaging, and cleanup reports the same outcome without a second salvage', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    let capturedHandle: CancelHandle | undefined;
    let latchedPhase: CancelPhase | undefined;
    const realRunStageScript = deliveryModule.runStageScript;
    const runStageScriptSpy = vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async (opts) => {
      if (latchedPhase === undefined) {
        latchedPhase = capturedHandle?.latch();
      }
      return realRunStageScript(opts);
    });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      await plantFiles(plan.cwd, { 'src/partial.ts': 'export const partial = 1;\n' });
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM' as const,
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
      });
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      expect(latchedPhase).toBe('salvaging');
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
      expect(branchExists(repoRoot, CANCEL_SALVAGE_BRANCH)).toBe(true);

      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
      expect(runStageScriptSpy).toHaveBeenCalledTimes(1);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a stop during the new (non-watchdog) salvage: latch captures salvaging, and cleanup reports the same outcome without a second salvage', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    let capturedHandle: CancelHandle | undefined;
    let latchedPhase: CancelPhase | undefined;
    const realRunStageScript = deliveryModule.runStageScript;
    const runStageScriptSpy = vi.spyOn(deliveryModule, 'runStageScript').mockImplementation(async (opts) => {
      if (latchedPhase === undefined) {
        latchedPhase = capturedHandle?.latch();
      }
      return realRunStageScript(opts);
    });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      await plantFiles(plan.cwd, { 'src/partial.ts': 'export const partial = 1;\n' });
      // A non-zero exit, not a timeout: the ONLY runStageScript call for this
      // end is the new salvage's own (case (a)'s setup, tests/dispatch.test.ts's
      // "salvage on every failed run end" suite) — there is no delivery stage
      // call to also count, since delivery is never reached on this end.
      return dispatchOk({
        stdout: '',
        stderr: 'boom\n',
        exitCode: 1,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      expect(latchedPhase).toBe('salvaging');
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
      expect(branchExists(repoRoot, CANCEL_SALVAGE_BRANCH)).toBe(true);

      // As the controller's SIGTERM handler does for phase `salvaging`: wait
      // for the pipeline promise to settle (already true here, `result` is
      // in hand) before reading `cleanup()` — it reports the same outcome,
      // never starting a second salvage.
      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
      expect(runStageScriptSpy).toHaveBeenCalledTimes(1);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a stop scheduled right after a watchdog timeout resolves, before the kill helper runs: latch still captures salvaging', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    let capturedHandle: CancelHandle | undefined;
    let latchedPhase: CancelPhase | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, '', 'utf8');
      }
      await plantFiles(plan.cwd, { 'src/partial.ts': 'export const partial = 1;\n' });
      setImmediate(() => {
        latchedPhase = capturedHandle?.latch();
      });
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: 'SIGTERM' as const,
        truncated: false,
        timedOut: true,
        streamDrainTimedOut: false,
      });
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      expect(latchedPhase).toBe('salvaging');
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', salvage_branch: CANCEL_SALVAGE_BRANCH });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a latch during the 300ms forwarder wait (phase before): aborts the signal, and the spawn resolves stopped without ever running', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    let spawnCalls = 0;
    let sawAbortedAtCall = false;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      spawnCalls += 1;
      sawAbortedAtCall = spawnOpts?.signal?.aborted === true;
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
        stopped: true as const,
      });
    });
    let latchedPhase: CancelPhase | undefined;
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        // registerCancelCleanup fires right after the forwarder spawns, well
        // before the worker's own spawn call — latching here lands inside
        // the 300ms forwarder-readiness wait, phase `before`.
        registerCancelCleanup: (handle) => {
          latchedPhase = handle.latch();
        },
      });
      expect(latchedPhase).toBe('before');
      // The abort happened before spawnIsolated was ever called, so by the
      // time it IS called, the signal is already aborted — it spawns
      // nothing and resolves `stopped` at once (spawn-isolated.ts's own
      // contract).
      expect(spawnCalls).toBe(1);
      expect(sawAbortedAtCall).toBe(true);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('Worker stopped before it finished');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('latch() is idempotent: a second call returns the first captured phase even after the underlying phase has moved on', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { getClonePath } = mockSpawnIsolatedWaitingOnSignal({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    let capturedHandle: CancelHandle | undefined;
    try {
      const resultPromise = runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: CANCEL_RUN_ID,
        registerCancelCleanup: (handle) => {
          capturedHandle = handle;
        },
      });
      await vi.waitFor(() => expect(getClonePath()).toBeDefined());
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

      const first = capturedHandle!.latch();
      expect(first).toBe('running');
      // Let the abort this latch() triggered actually resolve the mocked
      // spawn, so the underlying (live) phase moves past `running`.
      await resultPromise;

      const second = capturedHandle!.latch();
      expect(second).toBe('running');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// assemble.ts — jail retrieval framing (WK-0273, operator ruling (a)): the
// managed block's "search the kb wiki first" step cannot run in the jail (no
// kb MCP server, no kb checkout mounted). assemble.ts overrides that step with
// one jail-retrieval line, stated once in shared assembly code, that must
// reach every mode's assembled worker prompt.
// ---------------------------------------------------------------------------

describe('assemble.ts — jail retrieval framing (WK-0273)', () => {
  let repoRoot: string;

  // `Record<V2HandoffMode, true>` rather than a bare string[]: if a mode is ever
  // added to or removed from the HandoffMode union, this fails to typecheck until
  // updated, so the loop below keeps iterating every registered mode.
  const ALL_HANDOFF_MODES: Record<V2HandoffMode, true> = {
    implement: true,
    code_review: true,
    redteam: true,
    research: true,
    explore_code: true,
  };

  function jailRetrievalHoMarkdown(mode: V2HandoffMode): string {
    return `---
id: HO-JAILTEST
title: Jail retrieval framing test
mode: ${mode}
write_scope: []
base_ref: null
web: false
credentials: []
data_mounts: []
export_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: test"
validation:
  - "npm test"
status: draft
---

Test context body.
`;
  }

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-assemble-jail-retrieval-'));
    await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it.each(Object.keys(ALL_HANDOFF_MODES) as V2HandoffMode[])(
    "the assembled '%s' worker prompt overrides the kb-wiki-search step with the jail-retrieval line",
    async (mode) => {
      const content = jailRetrievalHoMarkdown(mode);
      await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-JAILTEST.md'), content, 'utf8');
      const parsed = parseHandoffContent(content, 'HO-JAILTEST.md');
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const result = await assemblePrompt(parsed.data, repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.data.text).toContain('read the wiki as plain files');
      expect(result.data.text).toContain('`read_first` list in this task is your retrieval set');
      expect(result.data.text).toContain('Do not look for a kb MCP server or kb CLI');
    },
  );
});

// ---------------------------------------------------------------------------
// pipeline.ts — each implement run records which agent framing
// file it used, and its hash; other modes record neither field.
// ---------------------------------------------------------------------------

describe('pipeline.ts — response doc records the implement agent file + hash (mocked spawnIsolated)', () => {
  let savedHome: string | undefined;
  let testHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    testHome = await makeTempDir('kb-dispatch-home-');
    await mkdir(join(testHome, '.claude'), { recursive: true });
    await writeFile(
      join(testHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'planted-claude-access-0123456789' } }),
      'utf8',
    );
    process.env.HOME = testHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (testHome) await rm(testHome, { recursive: true, force: true });
    testHome = undefined;
  });

  it('an implement run\'s response doc carries agent_file and agent_file_sha256, the latter equal to the SHA-256 of contract/agents/implement/prompt.md', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await mkdir(join(plan.cwd, 'src'), { recursive: true });
      await writeFile(join(plan.cwd, 'src', 'new.ts'), 'export const x = 1;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(
          spawnOpts.stdoutLogPath,
          JSON.stringify({ result: 'Added src/new.ts.', is_error: false, num_turns: 1 }),
          'utf8',
        );
      }
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');

      const promptBytes = await readFile(join(getKbRoot(), 'contract', 'agents', 'implement', 'prompt.md'));
      const expectedSha = createHash('sha256').update(promptBytes).digest('hex');

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('agent_file: contract/agents/implement/prompt.md');
      expect(responseContent).toContain(`agent_file_sha256: ${expectedSha}`);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a code_review run\'s response doc carries neither agent_file nor agent_file_sha256', async () => {
    const repoRoot = await setupTimeoutRepo({ mode: 'code_review', writeScope: [] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(
          spawnOpts.stdoutLogPath,
          JSON.stringify({ result: 'Looks good; no blocking findings.', is_error: false, num_turns: 1 }),
          'utf8',
        );
      }
      return dispatchOk({
        stdout: '',
        stderr: '',
        exitCode: 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      });
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).not.toContain('agent_file:');
      expect(responseContent).not.toContain('agent_file_sha256:');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
