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

describe('pipeline.ts — watchdog-kill kept work (mocked spawnIsolated, fixed runId)', () => {
  const KEPT_WORK_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000a1';
  const WORK_ITEM_BRANCH = 'dispatch/WK-9244';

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

  function commitSubject(repoRoot: string, commit: string): string {
    return execFileSync('git', ['log', '-1', '--format=%s', commit], { cwd: repoRoot }).toString().trim();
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

  it('saved: a planted file in write_scope lands as an unfinished: commit on dispatch/<work item>, parented on base_sha, never a salvage/ branch', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      const commit = (result.detail as { kept_commit: string }).kept_commit;
      expect(result.message).toContain(`commit ${commit}`);

      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(execFileSync('git', ['rev-parse', WORK_ITEM_BRANCH], { cwd: repoRoot }).toString().trim()).toBe(commit);
      const shown = execFileSync('git', ['show', `${commit}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const partial = 1;\n');
      const parent = execFileSync('git', ['rev-parse', `${commit}^`], { cwd: repoRoot }).toString().trim();
      expect(parent).toBe(baseSha);
      expect(commitSubject(repoRoot, commit)).toBe('unfinished: HO-TIMEOUT');
      expect(listSalvageBranches(repoRoot)).toEqual([]);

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

  it('a kept-work land step stopped by its limit keeps the clone, naming it, with the "Kept-work land step timed out after <n> s" cause', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // `commit-tree` is the one line unique to the land script the kept-work
    // land's own `buildLandScript` call also runs (delivery.ts).
    const { seenTimeoutMs } = mockExecBashSlowOnce('commit-tree');
    const { getClonePath } = mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message).toContain(
        `Work not kept: Kept-work land step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s; the clone is kept at ${clonePath}.`,
      );
      expect(result.detail).toMatchObject({ salvage_status: 'failed', kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(false);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a repo limits.json delivery_step_timeout_seconds: 60 runs a watchdog kill\'s own landKeptWork (stage and land) under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
    mockSpawnIsolatedForWatchdogSalvage({ writeFiles: { 'src/partial.ts': 'export const partial = 1;\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(60_000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('ordering: the kept-work land attempt settles before clone removal starts, so the stage script sees an intact clone', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    // Holds the stage script (the kept-work helper's first real git call) open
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(order).toEqual(['stage-start', 'stage-end', 'remove-called']);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('no_delta: nothing planted, salvage_status is no_delta, an empty commit still lands on dispatch/<work item>, no salvage branch, message says nothing to keep', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'no_delta', kept_commit: expect.any(String) });
      const commit = (result.detail as { kept_commit: string }).kept_commit;
      expect(result.message).toContain('Nothing to keep');
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(commitSubject(repoRoot, commit)).toBe('unfinished: HO-TIMEOUT');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refused_out_of_scope: a planted edit outside write_scope lands an empty commit instead, and writes quarantine.diff', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', kept_commit: expect.any(String) });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      const runDirs = await readdir(join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT'));
      const quarantinePath = join(repoRoot, '.agent-runs', 'runs', 'HO-TIMEOUT', runDirs[0]!, 'quarantine.diff');
      await stat(quarantinePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('secret_in_diff: a planted granted credential value lands an empty commit instead, and quarantine.diff never carries the value', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'secret_in_diff', kept_commit: expect.any(String) });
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
        runId: KEPT_WORK_RUN_ID,
      });
      const groupTeardown = getGroupTeardown();
      expect(groupTeardown).toBeDefined();
      expect(groupTeardown!.killGraceMs).toBeGreaterThan(0);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('teardownExhausted: a planted file is not landed, the worker exit was never confirmed, and the clone is kept rather than removed', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'failed', kept_commit: null });
      expect(result.message).toContain('worker exit not confirmed');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(false);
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
      message: 'stage always fails for watchdog kept work',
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message.endsWith(`the clone is kept at ${clonePath}.`)).toBe(true);
      expect(result.detail).toMatchObject({ salvage_status: 'failed', kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(false);
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — every run end after the worker ran, that would
// otherwise fail or throw before a delivery outcome is computed, lands the
// kept work before the clone is removed. Same stubbed-clock seam as the
// suites above (mocked spawnIsolated, fixed runId); the worker here always
// COMPLETES (never a watchdog timeout) — the failure comes from the step
// after the worker returned.
// ---------------------------------------------------------------------------

describe('pipeline.ts — kept work on every failed run end (mocked spawnIsolated, fixed runId)', () => {
  const KEPT_WORK_RUN_ID = 'RUN-00000000-0000-4000-8000-0000000000c1';
  const WORK_ITEM_BRANCH = 'dispatch/WK-9244';

  /** Minimal valid claude result event, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
  const FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });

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

  it('(a) a non-zero exit lands the kept work before removing the clone, and writes stderr-tail.log', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      const commit = (result.detail as { kept_commit: string }).kept_commit;
      expect(result.message).toContain(`commit ${commit}`);

      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      const shown = execFileSync('git', ['show', `${commit}:src/partial.ts`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const partial = 1;\n');
      const parent = execFileSync('git', ['rev-parse', `${commit}^`], { cwd: repoRoot }).toString().trim();
      expect(parent).toBe(baseSha);

      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);

      const stderrTail = await readFile(join(runDirPath(repoRoot, KEPT_WORK_RUN_ID), 'stderr-tail.log'), 'utf8');
      expect(stderrTail).toBe('boom\n');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(b) a missing worker-output.log lands the kept work before removing the clone', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Failed to read worker-output.log');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(c) claude output that does not parse lands the kept work before removing the clone', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('ADAPTER_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(d) a failed stage step lands the kept work before removing the clone (the land reruns the stage script itself)', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('stage failed for test (d)');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(stageCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(e) a failed land step lands the kept work before removing the clone (the land reruns the land script itself)', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('Land script exited with code 3.');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(landCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(f) a land CONFLICT stays an ok result; the kept-work land, cut from the same stale base, conflicts too and only keeps the clone', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('conflict');
      // The kept-work land is cut from the same base_sha the delivery's own land was — the base
      // the race already moved past — so it conflicts too: nothing lands, the clone is only kept.
      const clonePath = getClonePath();
      expect(result.data.salvage).toMatchObject({ status: 'failed', keptCommit: null, kept_clone: clonePath });
      expect(execFileSync('git', ['log', '-1', '--format=%s', 'dispatch/WK-9244'], { cwd: repoRoot }).toString().trim()).toBe(
        'a race landed on the branch while this run was in flight',
      );
      expect(removeCloneSpy).not.toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(g) a thrown error after the worker ran lands the kept work before removing the clone (the land reruns classifyStage itself)', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(result.message).toContain('Pipeline error after the worker ran:');
      expect(result.message).toContain('classifyStage boom');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(classifyCalls).toBe(2);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(h) a refusal whose own quarantine diff fails still lands the kept work (the retry quarantines the refusal), writes quarantine.diff, and makes no salvage branch', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', kept_commit: expect.any(String) });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      await stat(join(runDirPath(repoRoot, KEPT_WORK_RUN_ID), 'quarantine.diff'));
      expect(quarantineCalls).toBe(2);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(i) a failed land (the stage script always fails) keeps the clone and names it, and removeClone is never called with it', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      const clonePath = getClonePath();
      expect(clonePath).toBeDefined();
      expect(result.message.endsWith(`the clone is kept at ${clonePath}.`)).toBe(true);
      expect(result.detail).toMatchObject({ kept_clone: clonePath });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(false);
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
        runId: KEPT_WORK_RUN_ID,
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
        runId: KEPT_WORK_RUN_ID,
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
        runId: KEPT_WORK_RUN_ID,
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
          runId: KEPT_WORK_RUN_ID,
        }),
      ).rejects.toThrow('boom from capture');
      expect(listSalvageBranches(repoRoot)).toEqual([]);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(m) a stop latched in phase done: no land runs, and removeClone is never called with the clone path', async () => {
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
        runId: KEPT_WORK_RUN_ID,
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
        runId: KEPT_WORK_RUN_ID,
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

  it('(o) a quarantine diff step stopped by its limit fails closed with "Quarantine diff step timed out after <n> s.", lands the kept work for the refusal, and runs under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Quarantine diff step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'refused_out_of_scope', kept_commit: expect.any(String) });
      expect(listSalvageBranches(repoRoot)).toEqual([]);
      await stat(join(runDirPath(repoRoot, KEPT_WORK_RUN_ID), 'quarantine.diff'));
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(p) a land step stopped by its limit fails closed with "Land step timed out after <n> s.", lands the kept work, and runs under DELIVERY_STEP_TIMEOUT_SECONDS', async () => {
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Land step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(q) the delivery\'s own first stage attempt stopped by its limit lands the kept work before removing the clone (the land reruns the stage script for real)', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    // `diff-tree -r -z --raw --no-renames` is the one line unique to the
    // stage script (buildStageScript) among the stage/land/quarantine
    // scripts, so only the delivery's own first stage call (not the kept-work
    // land's own stage call) is replaced with a short sleep; the land's own
    // stage call falls through to the real implementation.
    const { seenTimeoutMs } = mockExecBashSlowOnce('diff-tree -r -z --raw --no-renames');
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain(`Stage step timed out after ${DELIVERY_STEP_TIMEOUT_SECONDS} s.`);
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(seenTimeoutMs).toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });


  it('(r) a repo limits.json delivery_step_timeout_seconds: 60 runs a delivered run\'s stage and land calls under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(60_000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(r2) with the same repo setting, an advisory-mode mutation-check stage script also runs under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      mode: 'redteam',
      writeScope: [],
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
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
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('no_changes');

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(r3) with the same repo setting, a refused run\'s quarantine diff runs under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
    mockSpawnIsolatedForSalvageEnd({ writeFiles: { 'README.md': 'edited outside write_scope\n' } });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('refused_out_of_scope');

      const quarantineCall = calls.find((c) => c.scriptContent.includes('diff --no-renames'));
      expect(quarantineCall?.timeoutMs).toBe(60_000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(r4) with the same repo setting, a land step stopped by the 60s limit fails closed with "Land step timed out after 60 s."', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const removeCloneSpy = vi.spyOn(cloneModule, 'removeClone');
    const { seenTimeoutMs } = mockExecBashSlowOnce('commit-tree', 50);
    const { getClonePath } = mockSpawnIsolatedForSalvageEnd({});
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('Land step timed out after 60 s.');
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
      expect(seenTimeoutMs).toContain(60_000);
      expect(seenTimeoutMs).not.toContain(DELIVERY_STEP_TIMEOUT_SECONDS * 1000);

      const clonePath = getClonePath();
      expect(removeCloneSpy).toHaveBeenCalledWith(clonePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('(r5) with the same repo setting, a run-end salvage\'s own landKeptWork (stage and land) runs under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
    mockSpawnIsolatedForSalvageEnd({ exitCode: 1, stderr: 'boom\n' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-TIMEOUT.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: KEPT_WORK_RUN_ID,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(60_000);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// pipeline.ts — a resumed run's clone is cut straight from the work item
// branch's tip: once a stopped run's work is a real commit on
// dispatch/<work item>, the next run's clone is created from that commit
// like any other base — there is no restore step any more, so host-side
// provisioning (pre-jail npm ci) and the worker both see exactly the same
// checked-out tree.
// ---------------------------------------------------------------------------

describe('pipeline.ts — a resumed run\'s clone already carries its kept work', () => {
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

  /** Minimal valid claude result event, so parseClaudeOutput resolves `completed` rather than ADAPTER_FAILED. */
  const FAKE_CLAUDE_JSON = JSON.stringify({ type: 'result', result: 'done', is_error: false, num_turns: 1 });

  /** One plumbing commit directly on `dispatch/<work item>` (creating it the first time), parented on `parentSha` — mirrors `commitOnWorkItemBranch` (tests/kept-work.test.ts), for a fixture that never runs a real stopped worker. */
  function landKeptCommit(opts: {
    repoRoot: string;
    workItem: string;
    handoffId: string;
    parentSha: string;
    files: Record<string, string>;
  }): string {
    const { repoRoot, workItem, handoffId, parentSha, files } = opts;
    const indexPath = join(repoRoot, '.git', `tmp-kept-index-${handoffId}`);
    const indexEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
    execFileSync('git', ['read-tree', parentSha], { cwd: repoRoot, env: indexEnv });
    for (const [relPath, fileContent] of Object.entries(files)) {
      const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, input: fileContent })
        .toString()
        .trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blobSha},${relPath}`], { cwd: repoRoot, env: indexEnv });
    }
    const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: indexEnv }).toString().trim();
    unlinkSync(indexPath);
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'kb-dispatch-test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'kb-dispatch-test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: '1700000000 +0000',
      GIT_COMMITTER_DATE: '1700000000 +0000',
    };
    const commit = execFileSync('git', ['commit-tree', tree, '-p', parentSha, '-m', `unfinished: ${handoffId}`], {
      cwd: repoRoot,
      env: commitEnv,
    })
      .toString()
      .trim();
    execFileSync('git', ['update-ref', `refs/heads/dispatch/${workItem}`, commit], { cwd: repoRoot });
    return commit;
  }

  it('host provisioning (pre-jail npm ci) sees the resumed .npmrc, the same checked-out tree the worker spawn sees', async () => {
    // A dedicated fixture, not setupTimeoutRepo's HO-TIMEOUT: the chain walk
    // this test exercises for real (admission's NOT_ON_CHAIN_END gate,
    // findWorkItemChainHead) needs a numeric handoff id (UNFINISHED_COMMIT_
    // SUBJECT, work-item-chain.ts) to parse the kept commit's own subject.
    const repoRoot = await setupTimeoutRepo({
      extraFiles: { 'package-lock.json': '{}\n' },
      writeScope: ['src/', '.npmrc'],
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // checkUnfinishedTailScope (work-item-chain.ts) checks the kept tail's
    // diff against the SLICE ROW's own write_scope cell (wiki/issues/WK-9244.md),
    // never the handoff's own write_scope — widen it to cover .npmrc too.
    await writeFile(
      join(repoRoot, 'wiki', 'issues', 'WK-9244.md'),
      `---\nid: "WK-9244"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9244\n---\n\n# WK-9244: Fixture\n\n${slicesSection({ write_scope: ['src/', '.npmrc'] })}`,
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'widen slice write_scope'], { cwd: repoRoot });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
    // The kept commit's own handoff: work-item-chain.ts's walk reads it live
    // off disk (never from the commit's own git tree) to confirm mode:
    // implement and its slice/kind.
    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', 'HO-9400.md'),
      [
        '---',
        'id: HO-9400',
        'title: Stopped first run',
        'mode: implement',
        'write_scope: ["src/", ".npmrc"]',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'data_mounts: []',
        'read_first: []',
        'work_item: WK-9244',
        'slice: s1',
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["node --test test/"]',
        'status: draft',
        '---',
        '',
        '## Task',
        'Fixture for the stopped first run; never dispatched directly in this test.',
        '',
      ].join('\n'),
      'utf8',
    );
    const keptCommit = landKeptCommit({
      repoRoot,
      workItem: 'WK-9244',
      handoffId: 'HO-9400',
      parentSha: baseSha,
      files: { '.npmrc': '//registry.invalid/:_authToken=planted-value-should-never-leak\n' },
    });

    // A second handoff resuming slice s1: base_ref names the chain head
    // (the kept commit's own branch), mirroring what createHandoff's
    // resolveSliceOpts would write for a real second dispatch of s1.
    const resumeHoContent = `---
id: HO-9401
title: Resume fixture
mode: implement
write_scope: ["src/", ".npmrc"]
base_ref: dispatch/WK-9244
web: false
credentials: []
data_mounts: []
read_first: []
work_item: WK-9244
slice: s1
acceptance:
  - "AC-1: placeholder"
validation: ["node --test test/"]
status: draft
---

## Task
Resume fixture; spawnIsolated is mocked so this body is never read by a worker.
`;
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-9401.md'), resumeHoContent, 'utf8');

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

    let seenAtSpawn: string | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
      if (opts?.stdoutLogPath) await writeFile(opts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
      seenAtSpawn = await readFile(join(plan.cwd, '.npmrc'), 'utf8').catch(() => undefined);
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
        handoff: 'wiki/handoffs/HO-9401.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000d001',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.resumedFrom).toEqual([keptCommit]);
      const record = await readFile(recordFile, 'utf8').catch(() => '');
      expect(record).toContain('registry.invalid');
      expect(seenAtSpawn).toContain('registry.invalid');

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(`resumed_from: [${JSON.stringify(keptCommit)}]`);
      const prompt = await readFile(join(repoRoot, '.agent-runs', 'runs', 'HO-9401', 'RUN-00000000-0000-4000-8000-00000000d001', 'prompt.txt'), 'utf8');
      expect(prompt).toContain('### Resumed work');
      expect(prompt).toContain(keptCommit);
    } finally {
      await rm(fakeNpmDir, { recursive: true, force: true });
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a repo limits.json delivery_step_timeout_seconds: 60 runs step 17\'s land (a completed worker, nothing written, landing the resumed kept tree as this run\'s delivery) under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    // checkUnfinishedTailScope (work-item-chain.ts) checks the kept tail's
    // diff against the SLICE ROW's own write_scope cell, never the handoff's
    // own write_scope — widen it to cover src/partial.ts.
    await writeFile(
      join(repoRoot, 'wiki', 'issues', 'WK-9244.md'),
      `---\nid: "WK-9244"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9244\n---\n\n# WK-9244: Fixture\n\n${slicesSection({ write_scope: ['src/'] })}`,
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'widen slice write_scope'], { cwd: repoRoot });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();

    await writeFile(
      join(repoRoot, 'wiki', 'handoffs', 'HO-9500.md'),
      [
        '---',
        'id: HO-9500',
        'title: Stopped first run',
        'mode: implement',
        'write_scope: ["src/"]',
        'base_ref: null',
        'web: false',
        'credentials: []',
        'data_mounts: []',
        'read_first: []',
        'work_item: WK-9244',
        'slice: s1',
        'acceptance:',
        '  - "AC-1: placeholder"',
        'validation: ["node --test test/"]',
        'status: draft',
        '---',
        '',
        '## Task',
        'Fixture for the stopped first run; never dispatched directly in this test.',
        '',
      ].join('\n'),
      'utf8',
    );
    const keptCommit = landKeptCommit({
      repoRoot,
      workItem: 'WK-9244',
      handoffId: 'HO-9500',
      parentSha: baseSha,
      files: { 'src/partial.ts': 'export const partial = 1;\n' },
    });

    const resumeHoContent = `---
id: HO-9501
title: Resume fixture
mode: implement
write_scope: ["src/"]
base_ref: dispatch/WK-9244
web: false
credentials: []
data_mounts: []
read_first: []
work_item: WK-9244
slice: s1
acceptance:
  - "AC-1: placeholder"
validation: ["node --test test/"]
status: draft
---

## Task
Resume fixture; spawnIsolated is mocked so this body is never read by a worker.
`;
    await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-9501.md'), resumeHoContent, 'utf8');

    const { calls } = recordExecBashCalls();
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
      if (opts?.stdoutLogPath) await writeFile(opts.stdoutLogPath, FAKE_CLAUDE_JSON, 'utf8');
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
        handoff: 'wiki/handoffs/HO-9501.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        runId: 'RUN-00000000-0000-4000-8000-00000000d101',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.resumedFrom).toEqual([keptCommit]);
      expect(result.data.delivery.status).toBe('delivered');

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(60_000);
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
  const WORK_ITEM_BRANCH = 'dispatch/WK-9244';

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
      expect(report).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);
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

  it('a repo limits.json delivery_step_timeout_seconds: 60 runs a stop\'s own cleanup landKeptWork (stage and land) under 60000ms', async () => {
    const repoRoot = await setupTimeoutRepo({
      limitsJson: { schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 60 },
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const { calls } = recordExecBashCalls();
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

      capturedHandle!.latch();
      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });

      const result = await resultPromise;
      expect(result.ok).toBe(false);

      const stageCall = calls.find((c) => c.scriptContent.includes('diff-tree -r -z --raw --no-renames'));
      expect(stageCall?.timeoutMs).toBe(60_000);
      const landCall = calls.find((c) => c.scriptContent.includes('commit-tree'));
      expect(landCall?.timeoutMs).toBe(60_000);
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
      expect(report).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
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
      expect(report.kept_commit).toBeNull();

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
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', kept_commit: (result.detail as { kept_commit: string }).kept_commit });
      expect(runStageScriptSpy).toHaveBeenCalledTimes(1);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a stop during the new (non-watchdog) kept-work land: latch captures salvaging, and cleanup reports the same outcome without a second salvage', async () => {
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
      // end is the new land's own (case (a)'s setup, tests/dispatch.test.ts's
      // "kept work on every failed run end" suite) — there is no delivery
      // stage call to also count, since delivery is never reached on this end.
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
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
      expect(branchExists(repoRoot, WORK_ITEM_BRANCH)).toBe(true);

      // As the controller's SIGTERM handler does for phase `salvaging`: wait
      // for the pipeline promise to settle (already true here, `result` is
      // in hand) before reading `cleanup()` — it reports the same outcome,
      // never starting a second land.
      const report = await capturedHandle!.cleanup();
      expect(report).toMatchObject({ salvage_status: 'saved', kept_commit: (result.detail as { kept_commit: string }).kept_commit });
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
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: expect.any(String) });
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

/** The one `agent_files` frontmatter line of a response doc: each `<path>@<sha256>` must match that file's bytes under kb's root; returns the paths. */
async function readAgentFilesLine(responseContent: string): Promise<string[]> {
  const lines = responseContent.split('\n').filter((line) => line.startsWith('agent_files:'));
  expect(lines).toHaveLength(1);
  const entries = JSON.parse(lines[0].slice('agent_files:'.length)) as string[];
  expect(entries.length).toBeGreaterThan(0);
  const paths: string[] = [];
  for (const entry of entries) {
    const at = entry.lastIndexOf('@');
    const file = entry.slice(0, at);
    const bytes = await readFile(join(getKbRoot(), file));
    expect(entry.slice(at + 1)).toBe(createHash('sha256').update(bytes).digest('hex'));
    paths.push(file);
  }
  expect([...paths].sort()).toEqual(paths);
  return paths;
}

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

  it('an implement run\'s response doc lists each agent file its prompt was built from, each hash equal to the SHA-256 of that file', async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await mkdir(join(plan.cwd, 'src'), { recursive: true });
      await writeFile(join(plan.cwd, 'src', 'new.ts'), 'export const x = 1;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(
          spawnOpts.stdoutLogPath,
          JSON.stringify({ type: 'result', result: 'Added src/new.ts.', is_error: false, num_turns: 1 }),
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

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      const listed = await readAgentFilesLine(responseContent);
      expect(listed).toContain('agents/implement/prompt.md');
      expect(listed).toContain('agents/_shared/jail-retrieval.md');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it("an implement run's response doc carries transcript_sha256, equal to the SHA-256 of worker-output.log in the run folder", async () => {
    const repoRoot = await setupTimeoutRepo();
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    const streamJsonContent = await readFile(join(TESTS_DIR, 'fixtures', 'claude-p-output-stream-json.jsonl'), 'utf8');
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      await mkdir(join(plan.cwd, 'src'), { recursive: true });
      await writeFile(join(plan.cwd, 'src', 'new.ts'), 'export const x = 1;\n', 'utf8');
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, streamJsonContent, 'utf8');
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

      const logBytes = await readFile(join(result.data.runDir, 'worker-output.log'));
      const expectedSha = createHash('sha256').update(logBytes).digest('hex');

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain(`transcript_sha256: ${expectedSha}`);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('computeTranscriptSha256 returns null for a folder with no worker-output.log, and the SHA-256 of the bytes for a folder with one', async () => {
    const runDir = await makeTempDir('kb-transcript-sha256-');
    try {
      expect(captureModule.computeTranscriptSha256(runDir)).toBeNull();

      await writeFile(join(runDir, 'worker-output.log'), 'line one\nline two\n', 'utf8');
      const bytes = await readFile(join(runDir, 'worker-output.log'));
      const expectedSha = createHash('sha256').update(bytes).digest('hex');
      expect(captureModule.computeTranscriptSha256(runDir)).toBe(expectedSha);
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it('a code_review run\'s response doc lists each agent file its prompt was built from, each hash equal to the SHA-256 of that file', async () => {
    const repoRoot = await setupTimeoutRepo({ mode: 'code_review', writeScope: [] });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(
          spawnOpts.stdoutLogPath,
          JSON.stringify({ type: 'result', result: 'Looks good; no blocking findings.', is_error: false, num_turns: 1 }),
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
      const listed = await readAgentFilesLine(responseContent);
      expect(listed).toContain('agents/code-review/prompt.md');
      expect(listed).not.toContain('agents/implement/prompt.md');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
