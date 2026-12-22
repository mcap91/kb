/**
 * PLN-0004 S0 Wave 3 — end-to-end fake-tier pipeline test.
 *
 * Chains the wave-1/wave-2 skeleton modules in the same order `pipeline.ts`'s
 * `runDispatch()` wires them, WITHOUT any real WSL2/bwrap/Pi (a "fake tier"):
 * parseHandoff -> checkAdmission -> resolveModel -> assemblePrompt ->
 * buildInvocation -> buildJailArgs -> stage -> check -> land ->
 * writeResponseDoc. The stage/land legs run the REAL generated bash scripts
 * against a real temp git clone; the fake tier here is the missing
 * bwrap/Pi host, not the git work. That live gate is a separate, manually-run
 * proof.
 *
 * The delivery gate streams every staged blob and change-named path through
 * `createSecretMatcher` (secret-scrub.ts) on the host and reports granted
 * values by NAME only (`StageResult.secretNames`) — never a value and never a
 * rendering of the content it read. A granted value in a staged blob, or in
 * an in-scope file a worker writes into an `export_mount`, refuses the
 * delivery.
 *
 * No personal/absolute paths appear in fixtures (WK-0043 rule); all
 * filesystem tests use temp dirs. The seeded credential-value fixture below
 * is an obvious placeholder string, never a real-looking live token.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  REPORTED_ROLES,
  WORKER_OUTCOMES,
  FINDINGS_OUTCOMES,
  FINDING_SEVERITIES,
  RECOVERY_KINDS,
  KB_DISPATCH_RECOVERY_VERSION,
} from '../packages/dispatch-core/src/recovery-block.js';
import { parseHandoff } from '../packages/dispatch-core/src/ho.js';
import { CANONICAL_CLONE_ROOT } from '../packages/dispatch-core/src/clone.js';
import { checkAdmission } from '../packages/dispatch-core/src/admission.js';
import { getDefaultRegistry, resolveModel } from '../packages/dispatch-core/src/model-registry.js';
import { assemblePrompt } from '../packages/dispatch-core/src/assemble.js';
import { buildInvocation } from '../packages/dispatch-core/src/adapters/pi.js';
import { buildJailArgs, type BwrapPlan } from '../packages/dispatch-core/src/jail.js';
import {
  checkWriteScope,
  runStageScript,
  classifyStage,
  buildLandScript,
  parseLandOutput,
  buildQuarantineScript,
  DELIVERY_SCAN_CAP_BYTES,
  type DeliveryOutcome,
} from '../packages/dispatch-core/src/delivery.js';
import { buildSecretValueList, readCredentialLine } from '../packages/dispatch-core/src/secret-scrub.js';
import { CODEX_JAIL_REFRESH_PLACEHOLDER } from '../packages/dispatch-core/src/adapters/codex.js';
import { writeResponseDoc } from '../packages/dispatch-core/src/capture.js';
import { parsePreflightOutput, gateGitVersion } from '../packages/dispatch-core/src/preflight.js';
import * as preflightModule from '../packages/dispatch-core/src/preflight.js';
import * as tierModule from '../packages/dispatch-core/src/tier.js';
import * as spawnIsolatedModule from '../packages/dispatch-core/src/spawn-isolated.js';
import * as execDirectModule from '../packages/dispatch-core/src/exec-direct.js';
import {
  collectMountWrites,
  EXPORT_SCAN_MAX_FILES,
  resolveToolchainPaths,
  runDispatch,
} from '../packages/dispatch-core/src/pipeline.js';
import { deriveTerminalFields } from '../packages/dispatch-core/src/dispatch-controller-entry.js';
import { slicesSection } from './helpers/slice-fixture.js';
import { stubToolchainProbes } from './helpers/toolchain-stub.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

function readFixtureFile(name: string): string {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

// ---------------------------------------------------------------------------
// Hermetic $HOME. A host with no ~/.claude/.credentials.json and no
// ~/.codex/auth.json must still run the whole suite: every test gets a
// throwaway $HOME with planted credential files and the original $HOME is
// restored afterward. Tests that do not dispatch a claude/codex run are
// unaffected; tests that do read these exact bytes (pipeline.ts reads each
// once and materializes it read-only in the jail).
// ---------------------------------------------------------------------------
const PLANTED_CLAUDE_CREDENTIAL_VALUE = 'planted-claude-access-0123456789';
const PLANTED_CODEX_CREDENTIAL_VALUE = 'planted-codex-access-0123456789';
// Each family's login also carries its renewal credential on the host --
// the jail must never get it (see the jail-copy assertions below).
const PLANTED_CLAUDE_REFRESH_TOKEN_VALUE = 'planted-claude-refresh-0123456789';
const PLANTED_CODEX_REFRESH_TOKEN_VALUE = 'planted-codex-refresh-0123456789';
const PLANTED_CLAUDE_CREDENTIAL_PATH = '.claude/.credentials.json';
const PLANTED_CODEX_CREDENTIAL_PATH = '.codex/auth.json';
// The exact bytes written to the host file.
const PLANTED_CLAUDE_CREDENTIAL_JSON = JSON.stringify({
  claudeAiOauth: { accessToken: PLANTED_CLAUDE_CREDENTIAL_VALUE, refreshToken: PLANTED_CLAUDE_REFRESH_TOKEN_VALUE },
});
const PLANTED_CODEX_CREDENTIAL_JSON = JSON.stringify({
  tokens: { access_token: PLANTED_CODEX_CREDENTIAL_VALUE, refresh_token: PLANTED_CODEX_REFRESH_TOKEN_VALUE },
});
// The jail's copy of each: the renewal credential removed (claude) or
// replaced by the placeholder (codex) -- what pipeline.ts actually injects,
// distinct by design from the host bytes above.
const PLANTED_CLAUDE_CREDENTIAL_JAIL_COPY_JSON = JSON.stringify({
  claudeAiOauth: { accessToken: PLANTED_CLAUDE_CREDENTIAL_VALUE },
});
const PLANTED_CODEX_CREDENTIAL_JAIL_COPY_JSON = JSON.stringify({
  tokens: { access_token: PLANTED_CODEX_CREDENTIAL_VALUE, refresh_token: CODEX_JAIL_REFRESH_PLACEHOLDER },
});

let savedHome: string | undefined;
let testHome: string | undefined;

beforeEach(async () => {
  vi.restoreAllMocks();
  savedHome = process.env.HOME;
  testHome = await createTempDir('kb-e2e-home-');
  await mkdir(join(testHome, '.claude'), { recursive: true });
  await writeFile(join(testHome, PLANTED_CLAUDE_CREDENTIAL_PATH), PLANTED_CLAUDE_CREDENTIAL_JSON, 'utf8');
  await mkdir(join(testHome, '.codex'), { recursive: true });
  await writeFile(join(testHome, PLANTED_CODEX_CREDENTIAL_PATH), PLANTED_CODEX_CREDENTIAL_JSON, 'utf8');
  process.env.HOME = testHome;
  // Hermetic toolchain: on a dev host the `pi` CLI is installed under the real
  // $HOME, so with $HOME pointed at the throwaway dir its resolved path lands
  // outside every mountable root and runDispatch refuses CLI_PATH_NOT_MOUNTABLE
  // before the gate under test. spawnIsolated is mocked in this file, so pin
  // the CLI to a SYSTEM_ROOTS path; real `node` and `npm prefix -g` already
  // resolve under /usr. Claude/codex tests add their own `stubToolchainProbes` call.
  stubToolchainProbes({ name: 'pi', path: '/usr/bin/pi' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (testHome) await rm(testHome, { recursive: true, force: true });
  testHome = undefined;
});

// ---------------------------------------------------------------------------
// Fixture — a small, purpose-built HO-TEST.md (distinct from the frozen
// HO-0002/HO-0003 drafts reserved for the live test_kb gate proof).
// ---------------------------------------------------------------------------

const HO_TEST_CONTENT = `---
id: HO-TEST
title: Add a greet utility with node:test coverage
mode: implement
write_scope: ["src/", "test/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
work_item: WK-9004
slice: s1
acceptance:
  - "AC-1: greet('World') returns 'Hello, World!'"
  - "AC-2: \`node --test test/\` passes"
validation: ["node --test test/"]
status: draft
---

## Context
A minimal fixture repo for the dispatch v2 e2e fake-tier test.

## Task
1. Create \`src/greet.mjs\` exporting \`greet(name)\`, returning \`Hello, \${name}!\`.
2. Create \`test/greet.test.mjs\` covering AC-1.

## Constraints
- Touch only \`src/\` and \`test/\`.
`;

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/** WK-0152: stamp a committed fixture HO with base_sha = HEAD, then commit (wiki/handoffs/ is not a declared path, so this is not drift). */
async function stampHandoff(repoRoot: string, relPath: string): Promise<void> {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim();
  const path = join(repoRoot, relPath);
  const content = await readFile(path, 'utf8');
  await writeFile(path, content.replace('base_ref: null\n', `base_ref: null\nbase_sha: "${head}"\n`), 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'stamp'], { cwd: repoRoot });
}

/** Set up a fresh temp git repo with HO-TEST.md + README.md committed on main. */
async function setupRepo(): Promise<string> {
  const repoRoot = await createTempDir('kb-e2e-repo-');
  execFileSync('git', ['init'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });

  await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-TEST.md'), HO_TEST_CONTENT, 'utf8');
  await writeFile(join(repoRoot, 'README.md'), 'kb-e2e-fixture: a minimal fixture repo.\n', 'utf8');

  // WK-0116: HO-TEST is mode=implement, so it must declare a work_item resolving
  // to a real initiative, or admission trips WORK_ITEM_NOT_FOUND before this
  // full-pipeline-chain test ever reaches baseSha resolution.
  await mkdir(join(repoRoot, 'wiki', 'issues'), { recursive: true });
  await writeFile(
    join(repoRoot, 'wiki', 'issues', 'WK-9004.md'),
    `---\nid: "WK-9004"\ntitle: "Fixture WK"\nstatus: todo\ninitiative: IN-9004\n---\n\n# WK-9004: Fixture\n\n${slicesSection()}`,
    'utf8',
  );
  await mkdir(join(repoRoot, 'wiki', 'initiatives'), { recursive: true });
  await writeFile(
    join(repoRoot, 'wiki', 'initiatives', 'IN-9004.md'),
    '---\nid: "IN-9004"\ntitle: "Fixture initiative"\nstatus: todo\n---\n\n# IN-9004: Fixture\n',
    'utf8',
  );

  execFileSync('git', ['add', '-A'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoRoot });
  await stampHandoff(repoRoot, 'wiki/handoffs/HO-TEST.md');
  return repoRoot;
}

// ---------------------------------------------------------------------------
// Full pipeline chain — happy path
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — full pipeline chain', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await setupRepo();
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('chains parse -> admission -> model -> assemble -> invocation -> jail -> stage -> check -> land -> capture into a well-formed delivered response doc', async () => {
    const runDir = await createTempDir('kb-e2e-rundir-');
    try {
      // 1. Parse HO
      const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', 'HO-TEST.md'));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const handoff = parsed.data;
      expect(handoff.id).toBe('HO-TEST');
      expect(handoff.mode).toBe('implement');

      // 2. Admission (clean repo -> resolves baseSha to HEAD)
      const admission = await checkAdmission(handoff, repoRoot);
      expect(admission.ok).toBe(true);
      if (!admission.ok) return;
      expect(admission.data.baseSha).toMatch(/^[0-9a-f]{40}$/);

      // 3. Resolve model
      const modelResult = resolveModel(getDefaultRegistry(), 'deepseek');
      expect(modelResult.ok).toBe(true);
      if (!modelResult.ok) return;
      const model = modelResult.data;

      // 7. Assemble prompt
      const assembled = await assemblePrompt(handoff, repoRoot);
      expect(assembled.ok).toBe(true);
      if (!assembled.ok) return;
      expect(assembled.data.text).toContain('## Task: Add a greet utility with node:test coverage');
      // DEC-0039: read_first is a pointer only — the worker reads README.md's
      // content at runtime, so its content is never inlined into the prompt.
      expect(assembled.data.text).toContain('- README.md');
      expect(assembled.data.text).not.toContain('kb-e2e-fixture');

      // 8. Write prompt to the (fake) run dir — a plain host path (D6: no more WSL2 path conversion)
      const promptPath = join(runDir, 'prompt.txt');
      await writeFile(promptPath, assembled.data.text, 'utf8');
      expect(promptPath.startsWith('/')).toBe(true);

      // 9/10. Real ephemeral clone + Pi invocation shape
      const clonePath = join(runDir, 'clone');
      execFileSync('git', ['clone', '-q', repoRoot, clonePath]);
      const workerDir = `${clonePath}/.pi-agent`;
      const invocation = buildInvocation(promptPath, model, clonePath, workerDir);
      expect(invocation.cmd).toBe('pi');
      expect(invocation.args).toContain(`@${promptPath}`);
      expect(invocation.env.PI_CODING_AGENT_DIR).toBe(workerDir);
      expect(invocation.cwd).toBe(clonePath);

      // 12. Jail args, then the full worker argv pipeline.ts would build
      const jailArgs = buildJailArgs({ clonePath });
      expect(jailArgs.argv[0]).toBe('bwrap');
      expect(jailArgs.argv[jailArgs.argv.length - 1]).toBe('--');
      const fullArgv = [...jailArgs.argv, invocation.cmd, ...invocation.args];
      expect(fullArgv).toContain('pi');
      expect(fullArgv[fullArgv.length - 1]).toBe(`@${promptPath}`);

      // 16-19. Simulate the worker writing its two in-scope files, then run
      // the REAL stage -> check -> land scripts against the real clone.
      await mkdir(join(clonePath, 'src'), { recursive: true });
      await mkdir(join(clonePath, 'test'), { recursive: true });
      await writeFile(join(clonePath, 'src', 'greet.mjs'), 'export const greet = (name) => `Hello, ${name}!`;\n', 'utf8');
      await writeFile(join(clonePath, 'test', 'greet.test.mjs'), "import { greet } from '../src/greet.mjs';\n", 'utf8');

      const stageRun = await runStageScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        writeScope: handoff.write_scope,
      });
      expect(stageRun.ok).toBe(true);
      if (!stageRun.ok) return;
      expect([...stageRun.stage.changedFiles].sort()).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);
      const scopeCheck = checkWriteScope(stageRun.stage.changedFiles, handoff.write_scope);
      expect(scopeCheck.ok).toBe(true);
      expect(classifyStage(stageRun.stage, handoff.write_scope)).toEqual({ kind: 'clean' });

      const landScript = buildLandScript({
        clonePath,
        motherRepoWsl: repoRoot,
        handoffId: handoff.id,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        tree: stageRun.stage.tree,
        branch: `dispatch/${handoff.id}`,
      });
      const landExec = await execDirectModule.execBash({ scriptContent: landScript.scriptContent, timeoutMs: 120_000 });
      expect(landExec.ok).toBe(true);
      if (!landExec.ok) return;
      const landed = parseLandOutput(landExec.data.stdout);
      expect(landed.ok).toBe(true);
      if (!landed.ok) return;
      expect(landed.outcome.status).toBe('delivered');
      if (landed.outcome.status !== 'delivered') return;

      const delivery: DeliveryOutcome = {
        status: 'delivered',
        branch: `dispatch/${handoff.id}`,
        commitSha: landed.outcome.commitSha,
        changedFiles: [...stageRun.stage.changedFiles].sort(),
      };
      expect(delivery.branch).toBe('dispatch/HO-TEST');
      expect(delivery.changedFiles).toEqual(['src/greet.mjs', 'test/greet.test.mjs']);

      // 20. Capture
      const canonicalModel = `${model.provider}/${model.modelId}`;
      const captureResult = await writeResponseDoc({
        runDir,
        handoff: { id: handoff.id, title: handoff.title, mode: handoff.mode },
        delivery,
        piResult: { outcome: 'completed', usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 321, costUsd: 0.0042 } },
        model: canonicalModel,
        isolationBackend: 'bwrap-wsl2',
      });
      expect(captureResult.ok).toBe(true);
      if (!captureResult.ok) return;

      const onDisk = await readFile(captureResult.data.responsePath, 'utf8');
      expect(onDisk).toBe(captureResult.data.responseContent);
      expect(onDisk).toContain('handoff_id: HO-TEST');
      expect(onDisk).toContain('outcome: delivered');
      expect(onDisk).toContain(`model: ${canonicalModel}`);
      expect(onDisk).toContain('isolation_backend: bwrap-wsl2');
      expect(onDisk).toContain('branch: dispatch/HO-TEST');
      expect(onDisk).toContain('# Response: Add a greet utility with node:test coverage');
      expect(onDisk).toContain('## Outcome');
      expect(onDisk).toContain('- src/greet.mjs');
      expect(onDisk).toContain('- test/greet.test.mjs');
      expect(onDisk).toContain('## Usage');
      expect(onDisk).toContain('- Tokens: 321');
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it('admission refuses a dirty repo before any downstream step would run', async () => {
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    const dirtyFile = join(repoRoot, 'src', 'dummy.txt');
    await writeFile(dirtyFile, 'committed\n', 'utf8');
    execFileSync('git', ['add', 'src/dummy.txt'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-m', 'add src/dummy.txt'], { cwd: repoRoot });
    await writeFile(dirtyFile, 'modified without committing\n', 'utf8');

    const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', 'HO-TEST.md'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const admission = await checkAdmission(parsed.data, repoRoot);
    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.error).toBe('DIRTY_REPO');
    expect(admission.detail).toMatchObject({ dirtyPaths: expect.arrayContaining([expect.stringContaining('src/dummy.txt')]) });
  });

  it('write-scope check catches an out-of-scope file from a real stage, and the refusal produces a well-formed response doc', async () => {
    const runDir = await createTempDir('kb-e2e-scope-');
    try {
      const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', 'HO-TEST.md'));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const handoff = parsed.data;
      const admission = await checkAdmission(handoff, repoRoot);
      expect(admission.ok).toBe(true);
      if (!admission.ok) return;

      const clonePath = join(runDir, 'clone');
      execFileSync('git', ['clone', '-q', repoRoot, clonePath]);
      await mkdir(join(clonePath, 'src'), { recursive: true });
      await mkdir(join(clonePath, 'lib'), { recursive: true });
      await writeFile(join(clonePath, 'src', 'greet.mjs'), 'export const x = 1;\n', 'utf8');
      await writeFile(join(clonePath, 'lib', 'evil.mjs'), 'export const y = 2;\n', 'utf8');

      const stageRun = await runStageScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        writeScope: handoff.write_scope,
      });
      expect(stageRun.ok).toBe(true);
      if (!stageRun.ok) return;
      const verdict = classifyStage(stageRun.stage, handoff.write_scope);
      expect(verdict.kind).toBe('out_of_scope');
      if (verdict.kind !== 'out_of_scope') return;
      expect(verdict.offendingPaths).toEqual(['lib/evil.mjs']);

      const quarantinePath = join(runDir, 'quarantine.diff');
      const quarantineScript = buildQuarantineScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        tree: stageRun.stage.tree,
      });
      const quarantineExec = await execDirectModule.execBash({
        scriptContent: quarantineScript.scriptContent,
        timeoutMs: 120_000,
      });
      expect(quarantineExec.ok).toBe(true);
      if (!quarantineExec.ok) return;
      await writeFile(quarantinePath, quarantineExec.data.stdout, 'utf8');

      const delivery: DeliveryOutcome = {
        status: 'refused_out_of_scope',
        offendingPaths: verdict.offendingPaths,
        quarantinePath,
      };

      const captureResult = await writeResponseDoc({
        runDir,
        handoff: { id: handoff.id, title: handoff.title, mode: handoff.mode },
        delivery,
      });
      expect(captureResult.ok).toBe(true);
      if (!captureResult.ok) return;
      expect(captureResult.data.responseContent).toContain('outcome: refused');
      expect(captureResult.data.responseContent).toContain('lib/evil.mjs');
      expect(captureResult.data.responseContent).toContain('changed_files: []');
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it('injected-value scan (stage) catches a granted credential value from a real diff, and the refusal produces a well-formed response doc', async () => {
    const runDir = await createTempDir('kb-e2e-secret-');
    const secretsDir = await createTempDir('kb-e2e-secrets-');
    try {
      const parsed = await parseHandoff(join(repoRoot, 'wiki', 'handoffs', 'HO-TEST.md'));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const handoff = parsed.data;
      const admission = await checkAdmission(handoff, repoRoot);
      expect(admission.ok).toBe(true);
      if (!admission.ok) return;

      // Exercise the REAL value-list builder pipeline.ts calls — proves the
      // scan the stage runs is the one wiring actually produces. The injected
      // value is an obvious placeholder string, never a real-looking live
      // token.
      const secretsFile = join(secretsDir, 'hf-token.env');
      await writeFile(secretsFile, 'HF_TOKEN=hf_seeded_example_placeholder_only\n', 'utf8');
      const resolvedValue = await readCredentialLine('HF_TOKEN', secretsFile);
      expect(resolvedValue.ok).toBe(true);
      if (!resolvedValue.ok) return;
      const valueList = buildSecretValueList({ values: [{ name: 'HF_TOKEN', value: resolvedValue.data }] });
      expect(valueList.ok).toBe(true);
      if (!valueList.ok) return;
      const secretValues = valueList.data;

      const clonePath = join(runDir, 'clone');
      execFileSync('git', ['clone', '-q', repoRoot, clonePath]);
      await mkdir(join(clonePath, 'src'), { recursive: true });
      await writeFile(
        join(clonePath, 'src', 'greet.mjs'),
        'export const token = "hf_seeded_example_placeholder_only";\n',
        'utf8',
      );

      const stageRun = await runStageScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        writeScope: handoff.write_scope,
        secretValues,
      });
      expect(stageRun.ok).toBe(true);
      if (!stageRun.ok) return;
      // Names only cross back: the content the scan read never does.
      expect(stageRun.stage.secretNames).toEqual(['HF_TOKEN']);
      const verdict = classifyStage(stageRun.stage, handoff.write_scope);
      expect(verdict.kind).toBe('secret_in_diff');
      if (verdict.kind !== 'secret_in_diff') return;
      expect(verdict.names).toEqual(['HF_TOKEN']);

      const quarantinePath = join(runDir, 'quarantine.diff');
      const quarantineScript = buildQuarantineScript({
        clonePath,
        baseSha: admission.data.baseSha,
        attrSha: admission.data.attrSha,
        tree: stageRun.stage.tree,
      });
      const quarantineExec = await execDirectModule.execBash({
        scriptContent: quarantineScript.scriptContent,
        timeoutMs: 120_000,
      });
      expect(quarantineExec.ok).toBe(true);
      if (!quarantineExec.ok) return;
      await writeFile(quarantinePath, quarantineExec.data.stdout, 'utf8');

      const delivery: DeliveryOutcome = { status: 'secret_in_diff', names: verdict.names, quarantinePath };

      const captureResult = await writeResponseDoc({
        runDir,
        handoff: { id: handoff.id, title: handoff.title, mode: handoff.mode },
        delivery,
      });
      expect(captureResult.ok).toBe(true);
      if (!captureResult.ok) return;
      expect(captureResult.data.responseContent).toContain('outcome: refused');
      expect(captureResult.data.responseContent).toContain('HF_TOKEN');
    } finally {
      await rm(runDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// writeResponseDoc — well-formed markdown for every terminal delivery outcome
// ---------------------------------------------------------------------------

describe('writeResponseDoc — well-formed markdown for every terminal delivery outcome', () => {
  let runDir: string;

  beforeEach(async () => {
    runDir = await createTempDir('kb-e2e-capture-');
  });

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  const cases: Array<{ name: string; delivery: DeliveryOutcome }> = [
    { name: 'no_changes', delivery: { status: 'no_changes' } },
    { name: 'conflict', delivery: { status: 'conflict', existingTree: 'aaa111', newTree: 'bbb222' } },
    { name: 'error', delivery: { status: 'error', message: 'boom' } },
  ];

  for (const { name, delivery } of cases) {
    it(`produces well-formed markdown for a ${name} outcome`, async () => {
      const result = await writeResponseDoc({
        runDir,
        handoff: { id: 'HO-TEST', title: 'Add a greet utility with node:test coverage', mode: 'implement' },
        delivery,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.data.responseContent.startsWith('---\n')).toBe(true);
      expect(result.data.responseContent).toContain('# Response: Add a greet utility with node:test coverage');
      expect(result.data.responseContent).toContain('## Outcome');
      expect(result.data.responseContent).toContain('## Changed Files');
      expect(result.data.responseContent).toContain('## Usage');

      const onDisk = await readFile(result.data.responsePath, 'utf8');
      expect(onDisk).toBe(result.data.responseContent);
    });
  }
});

// ---------------------------------------------------------------------------
// preflight.ts — parsePreflightOutput (pure, no WSL2/bwrap host required)
// ---------------------------------------------------------------------------

describe('preflight.ts — parsePreflightOutput (T27, pure parsing)', () => {
  it('reports no remediation needed when bwrap works and unshare-user succeeds', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.bwrapAvailable).toBe(true);
    expect(result.unshareUserWorks).toBe(true);
    expect(result.appArmorRestriction).toBe(false);
    expect(result.remediationNeeded).toBe(false);
    expect(result.remediationText).toBeUndefined();
  });

  it('flags remediation needed with the exact remediation text when bwrap is missing', () => {
    const stdout = [
      'BWRAP_PATH=MISSING',
      'BWRAP_VERSION=MISSING',
      'UNSHARE_USER=FAIL',
      'APPARMOR_USERNS=N/A',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.bwrapAvailable).toBe(false);
    expect(result.remediationNeeded).toBe(true);
    expect(result.remediationText).toContain('/etc/apparmor.d/bwrap');
    expect(result.remediationText).toContain('userns,');
    expect(result.remediationText).toContain('systemctl reload apparmor');
  });

  it('flags remediation needed when the live unshare-user probe fails despite bwrap being present (Ubuntu 24.04 AppArmor userns restriction)', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'UNSHARE_USER=FAIL',
      'APPARMOR_USERNS=1',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.bwrapAvailable).toBe(true);
    expect(result.unshareUserWorks).toBe(false);
    expect(result.appArmorRestriction).toBe(true);
    expect(result.remediationNeeded).toBe(true);
  });

  it('captures piVersion when PI_VERSION is present (S3 ruling 7)', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'PI_VERSION=1.2.3',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.piVersion).toBe('1.2.3');
  });

  it('omits piVersion when PI_VERSION=MISSING', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'PI_VERSION=MISSING',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.piVersion).toBeUndefined();
    expect('piVersion' in result).toBe(false);
  });

  it('captures gitVersion from a distro-suffixed git --version line (first major.minor[.patch])', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'PI_VERSION=MISSING',
      'GIT_VERSION=git version 2.43.0.windows.1',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.gitVersion).toBe('2.43.0');
    // The git fact is carried alongside remediation, never folded into it.
    expect(result.remediationNeeded).toBe(false);
  });

  it('omits gitVersion when GIT_VERSION=MISSING (remediation unchanged)', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'GIT_VERSION=MISSING',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.gitVersion).toBeUndefined();
    expect('gitVersion' in result).toBe(false);
    expect(result.remediationNeeded).toBe(false);
  });

  it('omits gitVersion when GIT_VERSION carries no parseable version (remediation unchanged)', () => {
    const stdout = [
      'BWRAP_PATH=/usr/bin/bwrap',
      'BWRAP_VERSION=bubblewrap 0.8.0',
      'GIT_VERSION=git version unknown',
      'UNSHARE_USER=OK',
      'APPARMOR_USERNS=0',
    ].join('\n');

    const result = parsePreflightOutput(stdout);
    expect(result.gitVersion).toBeUndefined();
    expect('gitVersion' in result).toBe(false);
    expect(result.remediationNeeded).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// preflight.ts — gateGitVersion (host git floor)
// ---------------------------------------------------------------------------

describe('preflight.ts — gateGitVersion (git 2.41 floor)', () => {
  /** Parse a synthetic preflight stdout carrying `line` as GIT_VERSION, then gate the parsed fact. */
  function gateFor(gitVersionLine: string): string | null {
    const result = parsePreflightOutput(
      [
        'BWRAP_PATH=/usr/bin/bwrap',
        'UNSHARE_USER=OK',
        'APPARMOR_USERNS=0',
        `GIT_VERSION=${gitVersionLine}`,
      ].join('\n'),
    );
    // The git floor never changes the bwrap remediation fact.
    expect(result.remediationNeeded).toBe(false);
    return gateGitVersion(result.gitVersion);
  }

  it('refuses 2.40.1, naming the found version and the floor', () => {
    const message = gateFor('git version 2.40.1');
    expect(message).not.toBeNull();
    expect(message).toContain('2.40');
    expect(message).toContain('git 2.41 or later required');
  });

  it('passes 2.41.0, 2.43.0 and a distro-suffixed 2.43.0.windows.1', () => {
    expect(gateFor('git version 2.41.0')).toBeNull();
    expect(gateFor('git version 2.43.0')).toBeNull();
    expect(gateFor('git version 2.43.0.windows.1')).toBeNull();
  });

  it('refuses a missing version, naming "none"', () => {
    const message = gateFor('MISSING');
    expect(message).not.toBeNull();
    expect(message).toContain('none');
    expect(message).toContain('git 2.41 or later required');
  });

  it('refuses an unparseable version, naming "none"', () => {
    const message = gateFor('git version unknown');
    expect(message).not.toBeNull();
    expect(message).toContain('none');
    expect(message).toContain('git 2.41 or later required');
  });
});

// ---------------------------------------------------------------------------
// PLN-0004 S3 Wave 3 — pipeline.ts integration: synchronous refusal gates.
//
// Each scenario below calls the REAL `runDispatch()`, but every one of them
// refuses before the pipeline ever creates a clone or touches WSL2/bwrap/Pi
// (the effort gate, credential resolution, and credential policy check all
// run before "5. Run ID" / "9. Clone" in pipeline.ts) — so these stay
// fake-tier despite exercising the real integrated pipeline, not simulated
// stdout like the chain test above. No personal/absolute paths in fixtures
// (WK-0043 rule); all filesystem tests use temp dirs.
// ---------------------------------------------------------------------------

interface S3RepoOpts {
  credentials?: string[];
  web?: boolean;
  vars?: string[];
  models?: Record<string, unknown>;
  backends?: Record<string, unknown>;
  profiles?: Record<string, unknown>;
  /**
   * Handoff mode (WK-0125). Defaults to 'implement' (every pre-existing
   * caller omits this and gets the original behavior unchanged). A
   * non-implement mode forces write_scope to `[]` — admission.ts's
   * envelope_exceeds_mode gate rejects a non-empty write_scope outside
   * mode=implement.
   */
  mode?: 'implement' | 'code_review' | 'redteam' | 'research' | 'explore_code';
  /** Host paths bound rw into the jail and scanned for granted values afterwards. */
  exportMounts?: string[];
  /** Host paths bound ro into the jail (may hold `host:<name>` references). */
  dataMounts?: string[];
  /**
   * Host config (host.json) override. Defaults to every
   * backend name in `backends` mapped to `secrets_file: null` and no
   * profiles -- the common no-key, no-credential fixture shape. Pass this
   * to cover a real backend key or a granted profile's variable.
   */
  hostConfig?: {
    backends?: Record<string, string | null>;
    profiles?: Record<string, Record<string, string>>;
    /** Host-local `mounts` table; written only when given. */
    mounts?: Record<string, { path: string; access: 'ro' | 'rw' }>;
  };
}

/** A clean, committed temp repo with an HO fixture + wiki/.dispatch/ tables (S3 ruling 1). */
async function setupS3Repo(opts: S3RepoOpts = {}): Promise<string> {
  const repoRoot = await createTempDir('kb-e2e-s3-repo-');
  execFileSync('git', ['init'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });

  const { credentials = [], web = false, vars = [], mode = 'implement', exportMounts = [], dataMounts = [] } = opts;
  const writeScope = mode === 'implement' ? ['src/'] : [];
  const hoContent = `---
id: HO-S3TEST
title: S3 wave 3 refusal-gate fixture
mode: ${mode}
write_scope: ${JSON.stringify(writeScope)}
base_ref: null
web: ${web}
credentials: ${JSON.stringify(credentials)}
data_mounts: ${JSON.stringify(dataMounts)}
export_mounts: ${JSON.stringify(exportMounts)}
read_first: []
vars: ${JSON.stringify(vars)}
work_item: WK-9003
slice: s1
acceptance:
  - "AC-1: placeholder — this HO is never actually dispatched to a worker"
validation: ["node --test test/"]
status: draft
---

## Task
Placeholder fixture. Every S3 wave 3 refusal-gate test returns before any
clone/jail/worker step runs, so this body is never read by a worker.
`;

  await mkdir(join(repoRoot, 'wiki', 'handoffs'), { recursive: true });
  await writeFile(join(repoRoot, 'wiki', 'handoffs', 'HO-S3TEST.md'), hoContent, 'utf8');
  await writeFile(join(repoRoot, 'README.md'), 'kb-e2e-s3-fixture: a minimal fixture repo.\n', 'utf8');

  // WK-0116: the fixture HO is mode=implement, so it must declare a work_item
  // resolving to a real initiative, or every test below trips WORK_ITEM_NOT_FOUND
  // before ever reaching the gate under test.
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

  await mkdir(join(repoRoot, 'wiki', '.dispatch'), { recursive: true });
  const models = opts.models ?? {
    deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' },
  };
  const backends = opts.backends ?? {
    openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
  };
  const profiles = opts.profiles ?? { schema_version: 1 };
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'models.json'), JSON.stringify(models, null, 2), 'utf8');
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'backends.json'), JSON.stringify(backends, null, 2), 'utf8');
  await writeFile(join(repoRoot, 'wiki', '.dispatch', 'profiles.json'), JSON.stringify(profiles, null, 2), 'utf8');
  const defaultHostBackends = Object.fromEntries(Object.keys(backends).map((name) => [name, null]));
  await writeHostConfig({
    backends: opts.hostConfig?.backends ?? defaultHostBackends,
    profiles: opts.hostConfig?.profiles ?? {},
    ...(opts.hostConfig?.mounts !== undefined ? { mounts: opts.hostConfig.mounts } : {}),
  });

  execFileSync('git', ['add', '-A'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoRoot });
  await stampHandoff(repoRoot, 'wiki/handoffs/HO-S3TEST.md');
  return repoRoot;
}

describe('dispatch v2 e2e (fake-tier) — S3 wave 3 refusal gates (real runDispatch())', () => {
  it('refuses EFFORT_UNSUPPORTED when effort is requested and the resolved model/backend cannot carry it', async () => {
    const repoRoot = await setupS3Repo();
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        effort: 'high',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('EFFORT_UNSUPPORTED');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses CREDENTIALS_WITH_WEB when a granted credential profile is combined with web:true', async () => {
    const repoRoot = await setupS3Repo({
      credentials: ['hf'],
      web: true,
      profiles: { schema_version: 1, hf: { inject: ['HF_TOKEN'] } },
      hostConfig: { profiles: { hf: { HF_TOKEN: '/home/operator/.secrets/hf-token.env' } } },
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('CREDENTIALS_WITH_WEB');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses UNKNOWN_PROFILE when the handoff names a profile absent from profiles.json', async () => {
    const repoRoot = await setupS3Repo({ credentials: ['nonexistent'] });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('UNKNOWN_PROFILE');
      expect(result.message).toContain('nonexistent');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('dispatch v2 e2e (fake-tier) — S3 wave 3 harness version gate (mocked preflight)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses PREFLIGHT_FAILED when the probed Pi version is below the known-good floor', async () => {
    vi.spyOn(preflightModule, 'runPreflight').mockResolvedValue({
      ok: true,
      data: {
        bwrapAvailable: true,
        unshareUserWorks: true,
        appArmorRestriction: false,
        remediationNeeded: false,
        piVersion: '0.80.0',
        gitVersion: '2.43.0',
      },
    });

    const repoRoot = await setupS3Repo();
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PREFLIGHT_FAILED');
      expect(result.message).toContain('0.80.0');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses PREFLIGHT_FAILED and spawns no worker when the probed git version is below 2.41', async () => {
    vi.spyOn(preflightModule, 'runPreflight').mockResolvedValue({
      ok: true,
      data: {
        bwrapAvailable: true,
        unshareUserWorks: true,
        appArmorRestriction: false,
        remediationNeeded: false,
        gitVersion: '2.40.1',
      },
    });
    const spawnSpy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');

    const repoRoot = await setupS3Repo();
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PREFLIGHT_FAILED');
      expect(result.message).toContain('2.40');
      expect(result.message).toContain('git 2.41 or later required');
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('refuses PREFLIGHT_FAILED naming "none" when preflight found no git version', async () => {
    vi.spyOn(preflightModule, 'runPreflight').mockResolvedValue({
      ok: true,
      data: {
        bwrapAvailable: true,
        unshareUserWorks: true,
        appArmorRestriction: false,
        remediationNeeded: false,
      },
    });

    const repoRoot = await setupS3Repo();
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PREFLIGHT_FAILED');
      expect(result.message).toContain('none');
      expect(result.message).toContain('git 2.41 or later required');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// PLN-0004 S5/D6 — pipeline.ts isolation-route integration: honest
// isolationBackend provenance, not a hardcoded string.
//
// This is the one wiring point that genuinely needs a real `runDispatch()`
// call — it proves `probeBwrap()` is wired for real and that the
// NO_ISOLATION_ROUTE refusal is actually reachable through the integrated
// pipeline, mirroring the harness-version-gate test above (same
// `vi.spyOn(...)` technique, now targeting tier.ts's `probeBwrap` directly —
// D6 replaced the old resolveTier(tierProbes-derived-from-mocked-preflight)
// gate with an unconditional, directly-probed boolean gate, so mocking
// `runPreflight` alone no longer reaches it; `runPreflight` runs for real
// here and is expected to pass on any host with working bwrap).
//
// WK-0306 (HO-0233 F3): the fixture uses a CLAUDE backend/model, not
// `setupS3Repo()`'s pi-family default. `runPreflight` running for real means
// `gatePiPresence` also runs for real for a pi-family model, which refuses
// `PREFLIGHT_FAILED` whenever the `pi` CLI is absent from PATH (true inside
// the validation jail's allowlisted PATH) — masking the very
// `NO_ISOLATION_ROUTE` refusal this test exists to prove reachable. Claude
// needs no such CLI presence check at the preflight gate (`gatePiPresence`
// is a no-op for `family !== 'pi'`), so preflight genuinely only exercises
// the bwrap-presence/unshare-user probe it documents above, and the
// mocked-unavailable `probeBwrap()` is reached for real either way.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — isolation route (mocked bwrap probe)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses NO_ISOLATION_ROUTE when the bwrap probe reports unavailable, proving the isolation gate is wired for real', async () => {
    vi.spyOn(tierModule, 'probeBwrap').mockResolvedValue({
      available: false,
      bwrapVersion: null,
      unshareUserWorks: false,
      kernelVersion: 'test-kernel',
      usernsSysctl: null,
    });
    // Hermetic toolchain: this test runs with a throwaway $HOME (see the
    // file-level beforeEach), so the host `claude` under the real $HOME would
    // resolve outside every mountable root. Pin it to SYSTEM_ROOTS.
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('NO_ISOLATION_ROUTE');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// WK-0122 — effort passthrough, full runDispatch() (mocked spawnIsolated).
//
// spawnIsolated (spawn-isolated.ts) is the one seam that needs a live
// bwrap+worker-CLI host to run for real (D6's direct spawn, no script
// indirection) — mocking just that seam mirrors this file's own established
// technique for probeBwrap/runPreflight above. Everything else (clone
// creation, jail-plan build, stage, land, capture) runs for REAL
// against a real temp git repo, so these tests exercise the actual step-10
// config-driven effort splice into pipeline.ts's hand-built exec line and
// the step-20 effort_requested threading into capture.ts — not a simulation
// of that wiring. The mocked worker "output" written to worker-output.log is the
// real DEC-0009 golden fixture content (tests/fixtures/claude-p-output.txt /
// codex-exec-output-stream-json.jsonl) — no hand-invented shape (DEC-0009).
// The clone tree is never actually mutated (the mock never touches the
// filesystem the worker would have written to), so the stage always resolves
// 'no_delta' here; that's expected and irrelevant to what these tests check
// (capture.ts writes effort_requested unconditionally, regardless of
// delivery outcome).
// ---------------------------------------------------------------------------

/**
 * Mock spawnIsolated: capture the bwrap plan's command (`plan.command[2]` is
 * the innerScript bash string pipeline.ts builds at step 10-12c, which
 * embeds the worker invocation line under test), write a real golden
 * fixture to the requested stdoutLogPath as the "worker output", and
 * resolve as a clean, un-truncated, non-timed-out exit — exactly the shape
 * spawnIsolated itself returns for a worker that ran to completion. Module
 * scope (not nested in one describe block) so both the WK-0122 effort-
 * passthrough tests and the WK-0156 relay-cleanup tests below can share it.
 */
function mockSpawnIsolated(fixtureContent: string): { getInnerScript: () => string | undefined } {
  let capturedInnerScript: string | undefined;
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
    capturedInnerScript = plan.command[2];
    if (opts?.stdoutLogPath) {
      await writeFile(opts.stdoutLogPath, fixtureContent, 'utf8');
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
  return { getInnerScript: () => capturedInnerScript };
}

/**
 * Mock spawnIsolated and capture the resolved `secretValues` list pipeline.ts
 * hands it. Same shape as mockSpawnIsolated above; used only by the
 * value-list wiring tests below. `onMock` runs inside the mocked spawn — a
 * test that models a worker writing into an export mount uses
 * it so the write lands after the run start stamp and before the post-run
 * mount scan.
 */
function mockSpawnIsolatedCaptureSecrets(
  fixtureContent: string,
  onMock?: (plan: BwrapPlan) => void | Promise<void>,
): {
  getSecretValues: () => ReadonlyArray<{ name: string; value: string }> | undefined;
  getBwrapArgs: () => readonly string[] | undefined;
  getInjectedFiles: () => ReadonlyArray<{ content: string; dest: string; readOnly: boolean }> | undefined;
  getSymlinks: () => ReadonlyArray<{ target: string; dest: string }> | undefined;
} {
  let captured: ReadonlyArray<{ name: string; value: string }> | undefined;
  let capturedBwrapArgs: readonly string[] | undefined;
  let capturedInjectedFiles: ReadonlyArray<{ content: string; dest: string; readOnly: boolean }> | undefined;
  let capturedSymlinks: ReadonlyArray<{ target: string; dest: string }> | undefined;
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
    captured = opts?.secretValues;
    capturedBwrapArgs = plan.bwrapArgs;
    capturedInjectedFiles = plan.injectedFiles;
    capturedSymlinks = plan.symlinks;
    if (opts?.stdoutLogPath) {
      await writeFile(opts.stdoutLogPath, fixtureContent, 'utf8');
    }
    if (onMock !== undefined) await onMock(plan);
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
  return {
    getSecretValues: () => captured,
    getBwrapArgs: () => capturedBwrapArgs,
    getInjectedFiles: () => capturedInjectedFiles,
    getSymlinks: () => capturedSymlinks,
  };
}

describe('dispatch v2 e2e (fake-tier) — WK-0122 effort passthrough (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('claude backend with effort_mapping: effort spliced into the exec line + effort_requested in the response doc', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': {
          family: 'claude',
          base_url: null,
          api_key_env: null,
          effort_mapping: { flag: '--effort', style: 'flag_value' },
        },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        effort: 'high',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      // Each token is single-quoted for safe bash embedding (pipeline.ts's
      // shQuote), so the spliced pair reads as '--effort' 'high', not a bare
      // '--effort high'.
      expect(innerScript).toContain("'--effort' 'high'");
      // The prompt must stay the LAST positional arg after -- (DEC-0024) —
      // effort must land BEFORE the terminator, never smuggled in after it.
      const effortIdx = innerScript!.indexOf("'--effort'");
      const terminatorIdx = innerScript!.indexOf('-- "$PROMPT"');
      expect(terminatorIdx).toBeGreaterThan(-1);
      expect(effortIdx).toBeLessThan(terminatorIdx);

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('effort_requested: high');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('codex backend with effort_mapping: effort spliced as -c model_reasoning_effort=<level> into the exec line', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'codex-saas': {
          family: 'codex',
          base_url: null,
          api_key_env: null,
          effort_mapping: { flag: '-c', style: 'key_equals_value', key: 'model_reasoning_effort' },
        },
      },
      models: {
        'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
      },
    });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('codex-exec-output-stream-json.jsonl'));
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        effort: 'high',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      // Each token is single-quoted for safe bash embedding (pipeline.ts's
      // shQuote); the value itself carries no internal quotes (WK-0069 note).
      expect(innerScript).toContain("'-c' 'model_reasoning_effort=high'");

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('effort_requested: high');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('without --effort: no splice in the exec line, empty effort_requested in the response doc (no regression)', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': {
          family: 'claude',
          base_url: null,
          api_key_env: null,
          effort_mapping: { flag: '--effort', style: 'flag_value' },
        },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
        // effort intentionally omitted — proves "mapping present but effort
        // not requested" still produces no splice (not just "no mapping").
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).not.toContain('--effort');

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('effort_requested: \n');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// HO-0069 (HO-0066 F1 fix-up) — pipeline.ts's real `writeResponseDoc` call
// site (step 20) threads `accumulatedText`/`stopReason` from the per-family
// parse at step 15 through to capture.ts, not just capture.ts's own unit
// tests (tests/dispatch-v2-s6a.test.ts calls `writeResponseDoc` directly).
// This test goes through the production path — a real `runDispatch()` with
// only `spawnIsolated` mocked (same technique as the WK-0122 block above) —
// replaying the real DEC-0009 golden fixture
// `pi-output-errored-single-message.jsonl` (a single assistant message, an
// immediate 404, `stopReason: "error"` on the message itself) as the
// worker's output log, and asserts `worker_stop_reason: error` lands in the
// on-disk response doc frontmatter.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — HO-0069: pipeline.ts threads stopReason into writeResponseDoc (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redteam mode + errored pi fixture: worker_stop_reason: error lands in the response-doc frontmatter via the real runDispatch() path', async () => {
    const repoRoot = await setupS3Repo({ mode: 'redteam' });
    mockSpawnIsolated(readFixtureFile('pi-output-errored-single-message.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('worker_stop_reason: error');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// one run outcome, decided once at capture, must reach state.json,
// DispatchResult2 and the artifact commit subject — not just delivery_status
// (every advisory run's delivery_status is `no_changes`, so a worker process
// crash must not read back as "delivered" on any of those three surfaces).
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — one run outcome reaches state.json, DispatchResult2 and the commit subject (real runDispatch(), mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a crashed worker process reports failed/process_error on the response doc, DispatchResult2, deriveTerminalFields and the commit subject', async () => {
    const repoRoot = await setupS3Repo({ mode: 'explore_code' });
    mockSpawnIsolated(readFixtureFile('pi-output-errored-single-message.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('outcome: failed');
      expect(responseContent).toContain('reason: process_error');
      expect(result.data.outcome).toBe('failed');
      expect(result.data.reason).toBe('process_error');

      const terminal = deriveTerminalFields(result, null);
      expect(terminal.status).toBe('failed');
      expect(terminal.outcome).toBe('failed');
      expect(terminal.reason).toBe('process_error');
      expect(terminal.delivery_status).toBe('no_changes');

      const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repoRoot }).toString().trim();
      expect(subject.startsWith('chore: dispatch HO-S3TEST failed (')).toBe(true);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a clean run reports delivered on the response doc and deriveTerminalFields, and the commit subject names delivered', async () => {
    const repoRoot = await setupS3Repo({ mode: 'explore_code' });
    mockSpawnIsolated(readFixtureFile('pi-output-explore-code.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('outcome: delivered');

      const terminal = deriveTerminalFields(result, null);
      expect(terminal.status).toBe('delivered');

      const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repoRoot }).toString().trim();
      expect(subject.startsWith('chore: dispatch HO-S3TEST delivered (')).toBe(true);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Advisory modes never land. The stage below is DETECTION only (empty write
// scope): a stray worker mutation is reported as a warning and discarded, and
// capture still records `no_changes`.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — advisory mutation check (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports a stray worker mutation as a warning and never lands a commit (no_changes)', async () => {
    const repoRoot = await setupS3Repo({ mode: 'redteam' });
    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
      if (opts?.stdoutLogPath) {
        await writeFile(opts.stdoutLogPath, readFixtureFile('pi-output-errored-single-message.jsonl'), 'utf8');
      }
      // An advisory worker has an EMPTY write scope rw-bound nowhere, so any
      // file it creates is stray. The mock writes one straight into the clone
      // the plan chdirs to (the stage below is detection-only, not a gate).
      await writeFile(join(plan.cwd, 'worker-mutation.txt'), 'stray\n', 'utf8');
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
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
        verbose: true,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const stderrText = stderrChunks.join('');
      expect(stderrText).toContain('advisory-mode worker (redteam) modified 1 file(s)');
      expect(stderrText).toContain('worker-mutation.txt');
      expect(stderrText).toContain('mutations discarded');

      // Never lands: the run result carries no_changes (an advisory run's
      // real deliverable is the response doc, not a commit) and the mother
      // repo has no delivery branch.
      expect(result.data.delivery.status).toBe('no_changes');
      const responseContent = await readFile(result.data.responsePath, 'utf8');
      expect(responseContent).toContain('changed_files: []');
      const branchCheck = execFileSync('git', ['branch', '--list', 'dispatch/HO-S3TEST'], { cwd: repoRoot })
        .toString()
        .trim();
      expect(branchCheck).toBe('');
    } finally {
      stderrSpy.mockRestore();
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The export-mount scan. A worker that writes a granted value
// into an `export_mount` refuses the delivery, and that refusal is decided as
// soon as the worker and its forwarder exit — before the stage verdict and
// before the worker's own exit code are consulted.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — export_mount value scan (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const VALUE = 'hf_seeded_example_placeholder_only';

  /**
   * Run the real pipeline over a fixture HO granting `hf`, with the worker
   * mocked to write the granted value into the export mount. `cleanClone`
   * additionally writes an in-scope file so only the mount scan can refuse;
   * `exitCode` controls the worker's own exit status.
   */
  async function runWithMountWrite(opts: { cleanClone: boolean; exitCode: number }): Promise<{
    repoRoot: string;
    mountDir: string;
    secretsDir: string;
    result: Awaited<ReturnType<typeof runDispatch>>;
  }> {
    const mountDir = await createTempDir('kb-e2e-export-mount-');
    const secretsDir = await createTempDir('kb-e2e-export-secret-');
    const secretFile = join(secretsDir, 'hf.env');
    await writeFile(secretFile, `HF_TOKEN=${VALUE}\n`, 'utf8');

    const repoRoot = await setupS3Repo({
      credentials: ['hf'],
      exportMounts: [mountDir],
      profiles: { schema_version: 1, hf: { inject: ['HF_TOKEN'] } },
      hostConfig: { profiles: { hf: { HF_TOKEN: secretFile } } },
    });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
      if (spawnOpts?.stdoutLogPath) {
        await writeFile(spawnOpts.stdoutLogPath, readFixtureFile('pi-output-errored-single-message.jsonl'), 'utf8');
      }
      if (opts.cleanClone) {
        await mkdir(join(plan.cwd, 'src'), { recursive: true });
        await writeFile(join(plan.cwd, 'src', 'greet.mjs'), 'export const x = 1;\n', 'utf8');
      }
      await writeFile(join(mountDir, 'leaked.env'), `HF_TOKEN=${VALUE}\n`, 'utf8');
      return {
        ok: true,
        data: {
          stdout: '',
          stderr: '',
          exitCode: opts.exitCode,
          signal: null,
          truncated: false,
          timedOut: false,
          streamDrainTimedOut: false,
        },
      };
    });
    const result = await runDispatch({
      dir: repoRoot,
      handoff: 'wiki/handoffs/HO-S3TEST.md',
      model: 'deepseek',
      backend: 'openrouter',
      preflight: false,
    });
    return { repoRoot, mountDir, secretsDir, result };
  }

  it('refuses DELIVERY_FAILED naming the variable when the worker leaks a granted value to a mount', async () => {
    const { repoRoot, mountDir, secretsDir, result } = await runWithMountWrite({ cleanClone: true, exitCode: 0 });
    try {
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('HF_TOKEN');
      // No delivery branch, so nothing left the mother.
      const branchCheck = execFileSync('git', ['branch', '--list', 'dispatch/HO-S3TEST'], { cwd: repoRoot })
        .toString()
        .trim();
      expect(branchCheck).toBe('');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(mountDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the same leak plus an in-scope write keeps the in-scope file on the work item branch before removing the clone, naming nothing from the mount', async () => {
    const { repoRoot, mountDir, secretsDir, result } = await runWithMountWrite({ cleanClone: true, exitCode: 0 });
    try {
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('HF_TOKEN');
      const commitMatch = /\(commit ([0-9a-f]+)\)/.exec(result.message);
      expect(commitMatch).not.toBeNull();
      const commit = commitMatch![1];
      expect(result.detail).toMatchObject({ salvage_status: 'saved', kept_commit: commit });
      expect(execFileSync('git', ['log', '-1', '--format=%s', commit!], { cwd: repoRoot }).toString().trim()).toBe(
        'unfinished: HO-S3TEST',
      );
      expect(execFileSync('git', ['rev-parse', 'dispatch/WK-9003'], { cwd: repoRoot }).toString().trim()).toBe(commit);
      const tracked = execFileSync('git', ['ls-tree', '-r', '--name-only', commit!], { cwd: repoRoot })
        .toString()
        .trim()
        .split('\n');
      expect(tracked).toContain('src/greet.mjs');
      expect(tracked.some((path) => path.includes('leaked'))).toBe(false);
      const shown = execFileSync('git', ['show', `${commit}:src/greet.mjs`], { cwd: repoRoot }).toString();
      expect(shown).toBe('export const x = 1;\n');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(mountDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the mount refusal wins over a non-zero worker exit', async () => {
    const { repoRoot, mountDir, secretsDir, result } = await runWithMountWrite({ cleanClone: false, exitCode: 1 });
    try {
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('DELIVERY_FAILED');
      expect(result.message).toContain('HF_TOKEN');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(mountDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// collectMountWrites — direct tests over a temporary mount dir. `since` is
// captured before the writes; selection is by change time, which a worker
// cannot set back. Every value lives in the mount dir for the duration of its
// test.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — collectMountWrites (direct)', () => {
  const VALUE = 'mount-planted-secret-value-0123456789abc';
  const NAME = 'HF_TOKEN';
  let mountDir: string;
  let outsideDir: string;

  function valueList() {
    const built = buildSecretValueList({ values: [{ name: NAME, value: VALUE }] });
    if (!built.ok) throw new Error(built.message);
    return built.data;
  }

  beforeEach(async () => {
    mountDir = await createTempDir('kb-e2e-mount-scan-');
    outsideDir = await createTempDir('kb-e2e-mount-outside-');
  });

  afterEach(async () => {
    await rm(mountDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it('lists a new clean file and fails nothing with an empty value list', async () => {
    const since = new Date(Date.now() - 1000);
    await writeFile(join(mountDir, 'clean.txt'), 'nothing here\n', 'utf8');

    const result = await collectMountWrites([mountDir], since, []);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([{ mountPath: mountDir, files: ['clean.txt'] }]);
  });

  it('fails DELIVERY_FAILED naming the variable, never the value or the path, for a file that holds it', async () => {
    const since = new Date(Date.now() - 1000);
    await writeFile(join(mountDir, 'leaked.env'), `HF_TOKEN=${VALUE}\n`, 'utf8');

    const result = await collectMountWrites([mountDir], since, valueList());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DELIVERY_FAILED');
    expect(result.message).toContain(NAME);
    expect(result.message).not.toContain(VALUE);
    expect(result.message).not.toContain('leaked.env');
  });

  it('does not follow a symlink to a file outside the mount that holds the value', async () => {
    const since = new Date(Date.now() - 1000);
    await writeFile(join(outsideDir, 'outside.env'), `HF_TOKEN=${VALUE}\n`, 'utf8');
    await symlink(join(outsideDir, 'outside.env'), join(mountDir, 'link'));

    const result = await collectMountWrites([mountDir], since, valueList());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([{ mountPath: mountDir, files: ['link'] }]);
  });

  it('fails naming the variable when a symlink target string is the value', async () => {
    const since = new Date(Date.now() - 1000);
    await symlink(VALUE, join(mountDir, 'vlink'));

    const result = await collectMountWrites([mountDir], since, valueList());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DELIVERY_FAILED');
    expect(result.message).toContain(NAME);
  });

  it('fails naming the variable when a new file is named after the value', async () => {
    const since = new Date(Date.now() - 1000);
    await writeFile(join(mountDir, VALUE), 'plain\n', 'utf8');

    const result = await collectMountWrites([mountDir], since, valueList());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DELIVERY_FAILED');
    expect(result.message).toContain(NAME);
  });

  it('fails naming the file cap when more files than maxFiles are selected', async () => {
    const since = new Date(Date.now() - 1000);
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await writeFile(join(mountDir, name), 'x\n', 'utf8');
    }

    const result = await collectMountWrites([mountDir], since, valueList(), {
      maxFiles: 2,
      maxBytes: DELIVERY_SCAN_CAP_BYTES,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DELIVERY_FAILED');
    expect(result.message).toContain('2');
    expect(result.message).toContain('files');
  });

  it('fails naming the byte cap before any read when the selected bytes exceed maxBytes', async () => {
    const since = new Date(Date.now() - 1000);
    await writeFile(join(mountDir, 'big.txt'), 'x'.repeat(2048), 'utf8');

    const result = await collectMountWrites([mountDir], since, valueList(), {
      maxFiles: EXPORT_SCAN_MAX_FILES,
      maxBytes: 1024,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('DELIVERY_FAILED');
    expect(result.message).toContain('1024');
  });

  it('selects on change time, so a file whose mtime is set back before `since` is still scanned', async () => {
    const since = new Date(Date.now() - 1000);
    const file = join(mountDir, 'backdated.env');
    await writeFile(file, `HF_TOKEN=${VALUE}\n`, 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);

    const result = await collectMountWrites([mountDir], since, valueList());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(NAME);
  });
});

// ---------------------------------------------------------------------------
// WK-0156 — relay orphan fix. Root cause: the innerScript used to `exec`
// the worker command, which replaces the wrapper shell process outright —
// the backgrounded relay's PID (and any trap that could kill it) died along
// with that shell, so once the worker exited, the relay script kept running
// as an unreachable host orphan (10+ observed across completed/failed runs). The
// fix backgrounds the worker too and `wait`s on it explicitly, with an
// EXIT/TERM/INT trap that kills both the worker and the relay.
//
// These tests reuse the WK-0122 block's mockSpawnIsolated/getInnerScript
// seam and can only assert the STRUCTURAL shape of the generated innerScript
// (spawnIsolated itself is mocked here, so no real shell/signal semantics
// run). The actual interruptibility claim — that `cmd & wait "$!"` +
// `trap ... TERM` reliably kills both processes on a real SIGTERM, with no
// orphans and a sane exit code — was verified separately against a live
// `bash -c` script driven by a real Node `child_process.spawn()` (mirroring
// spawn-isolated.ts's own detached spawn + SIGTERM-on-timeout shape) before
// this fix landed; that live probe is not repeatable in this fake-tier
// suite (no bwrap host here) so it is not re-encoded as an automated test.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — WK-0156 relay cleanup (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Shared structural assertions: relay tracked + trapped, stale-PID-safe, worker backgrounded not exec'd. */
  function expectRelayCleanupWiring(script: string): void {
    expect(script).toContain('RELAY_PID=$!');
    expect(script).toContain('WORKER_PID=""');
    expect(script).toContain('trap cleanup EXIT TERM INT');
    // Stale-PID tolerance (acceptance criterion 2): kill on an already-dead
    // PID is swallowed (`2>/dev/null || true`), never allowed to fail the
    // script under `set -e`.
    expect(script).toContain('if [ -n "$WORKER_PID" ]; then kill "$WORKER_PID" 2>/dev/null || true; fi');
    expect(script).toContain('kill "$RELAY_PID" 2>/dev/null || true');
    // The worker is backgrounded and explicitly waited on...
    expect(script).toContain('WORKER_PID=$!');
    expect(script).toContain('wait "$WORKER_PID"');
    // ...never `exec`'d — `exec` would replace this shell and orphan the relay.
    expect(script.split('\n').some((line) => line.startsWith('exec '))).toBe(false);
  }

  it('claude family (multi-line execLines): worker line is backgrounded + trap-cleaned, not exec\'d', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      expectRelayCleanupWiring(script);

      // PROMPT=$(cat ...) still precedes the backgrounded worker invocation
      // (ordering preserved — only the final line's leading `exec ` is
      // stripped, the rest of execLines is untouched). WK-0174: the worker is
      // now exec'd by its resolve-first ABSOLUTE path, not the bare `claude`
      // name — so the invocation is matched on its flag shape, not the CLI
      // name, and separately asserted to be an absolute single-quoted path.
      const promptIdx = script.indexOf('PROMPT=$(cat');
      const workerIdx = script.indexOf('-p --output-format stream-json --verbose');
      const workerPidIdx = script.indexOf('WORKER_PID=$!');
      expect(promptIdx).toBeGreaterThan(-1);
      expect(workerIdx).toBeGreaterThan(promptIdx);
      expect(workerPidIdx).toBeGreaterThan(workerIdx);
      // The backgrounded worker line has its leading `exec ` stripped
      // (buildInnerScript's own contract, unchanged by WK-0174) — the
      // absolute-path assertion is on the single-quoted CLI path itself.
      expect(script).toMatch(/'\/\S+' -p --output-format stream-json --verbose/);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('codex family (multi-line execLines, different flag shape): worker line is backgrounded + trap-cleaned, not exec\'d', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
      },
      models: {
        'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
      },
    });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('codex-exec-output-stream-json.jsonl'));
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      expectRelayCleanupWiring(script);

      // WK-0174: exec'd by its resolve-first ABSOLUTE path, not bare `codex`
      // — matched on the subcommand's own flag shape, not the CLI name.
      // Old assertion (stale: encoded the path and `exec` as adjacent, before
      // the web_search flag was inserted between them):
      //   script.indexOf('exec "$PROMPT" --sandbox')
      //   /'\/\S+' exec "\$PROMPT" --sandbox/
      // New assertion: the web_search `-c` flag now sits between the quoted
      // absolute path and the inner `exec` subcommand on every Codex run
      // (this fixture's default handoff is mode=implement, web=false, so the
      // flag here is always `-c 'web_search="disabled"'`).
      const promptIdx = script.indexOf('PROMPT=$(cat');
      const workerIdx = script.indexOf('-c \'web_search="disabled"\' exec "$PROMPT" --sandbox');
      const workerPidIdx = script.indexOf('WORKER_PID=$!');
      expect(promptIdx).toBeGreaterThan(-1);
      expect(workerIdx).toBeGreaterThan(promptIdx);
      expect(workerPidIdx).toBeGreaterThan(workerIdx);
      // Same leading-`exec `-stripped contract as the claude case above.
      expect(script).toMatch(/'\/\S+' -c 'web_search="disabled"' exec "\$PROMPT" --sandbox/);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('pi family (no PROMPT=$(cat...) prefix line): worker line is backgrounded + trap-cleaned, not exec\'d', async () => {
    // setupS3Repo()'s own default backend/model (deepseek/openrouter) already
    // resolves to family "pi" — this covers a family whose execLines carry
    // no `PROMPT=$(cat ...)` line at all.
    const repoRoot = await setupS3Repo();
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('pi-output-vllm-qwen25.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      expectRelayCleanupWiring(script);

      // No PROMPT=$(cat ...) prefix line for Pi — its execLines are the jail
      // `export PATH=` line, then the worker line. This checks that the
      // backgrounded worker line comes after the fixed preamble
      // (trap/sleep/[npm rebuild]).
      expect(script).not.toContain('PROMPT=$(cat');
      const sleepIdx = script.indexOf('\nsleep 0.2\n');
      const workerPidIdx = script.indexOf('WORKER_PID=$!');
      expect(sleepIdx).toBeGreaterThan(-1);
      expect(workerPidIdx).toBeGreaterThan(sleepIdx);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('dispatch v2 e2e (fake-tier) — pi launch uses the resolved path and the explicit jail PATH', () => {
  it('default stub: worker is exec\'d by the resolved absolute CLI path under the explicit jail PATH, never bare `pi`', async () => {
    const repoRoot = await setupS3Repo();
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('pi-output-vllm-qwen25.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      expect(script).toContain("export PATH='/usr/bin:/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin'");
      const workerLine = script.split('\n').find((line) => line.startsWith("'/usr/bin/pi' '-p' '--mode' 'json'"));
      expect(workerLine).toBeDefined();
      expect(script.split('\n').some((line) => line.startsWith("'pi' '-p'"))).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('fnm-shaped stub: worker is exec\'d by the resolved cli.js path under a jail PATH built from the resolved node/npm dirs', async () => {
    const home = process.env.HOME as string;
    const installDir = join(home, '.local', 'share', 'fnm', 'node-versions', 'v22.23.2', 'installation');
    // The plan build below resolves `nodePath`'s containing dir and reads
    // `npmPrefix` as given, with no existence check — these folders need not
    // exist on disk for this test, so none are created here.
    const cliPath = join(installDir, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    const nodePath = join(installDir, 'bin', 'node');
    stubToolchainProbes({ name: 'pi', path: cliPath, nodePath, npmPrefix: installDir });

    const repoRoot = await setupS3Repo();
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('pi-output-vllm-qwen25.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      const pathLine = script.split('\n').find((line) => line.startsWith('export PATH='));
      expect(pathLine).toBeDefined();
      expect(pathLine!).toContain(`export PATH='${join(installDir, 'bin')}:`);
      const workerLine = script.split('\n').find((line) => line.startsWith(`'${cliPath}'`));
      expect(workerLine).toBeDefined();
      expect(script.split('\n').some((line) => line.startsWith("'pi' '-p'"))).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a missing pi CLI fails CLI_PATH_NOT_MOUNTABLE and never calls spawnIsolated', async () => {
    stubToolchainProbes({ name: 'pi', path: '' });
    const repoRoot = await setupS3Repo();
    const spawnSpy = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('CLI_PATH_NOT_MOUNTABLE');
      expect(result.message).toBe('Resolved pi CLI path is null; cannot exec by absolute path.');
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// WK-0125/DEC-0037 — contract/kb-dispatch-recovery.v1.schema.json structural
// shape matches recovery-block.ts's validation logic (kb-owned schema,
// DEC-0009 carve-out: kb authors the kb-dispatch-recovery.v1 format, so this
// is not an external-shape assumption). Cross-checks against recovery-block.ts's
// OWN exported closed vocabularies (REPORTED_ROLES/WORKER_OUTCOMES/
// FINDINGS_OUTCOMES/FINDING_SEVERITIES/RECOVERY_KINDS/KB_DISPATCH_RECOVERY_VERSION)
// rather than hand-copied literals where possible, so this test fails loud if
// the schema file and the TS validator ever drift apart. Field NAMES
// (TOP_LEVEL_REQUIRED_FIELDS etc.) are module-private in recovery-block.ts —
// not exported — so those are read directly from its source and hand-listed
// below; this is still kb's own authored format (DEC-0009's carve-out), not
// an external unverified shape.
// ---------------------------------------------------------------------------

describe('contract/kb-dispatch-recovery.v1.schema.json — structural shape matches recovery-block.ts', () => {
  function loadSchema(): any {
    const schemaPath = join(process.cwd(), 'contract', 'kb-dispatch-recovery.v1.schema.json');
    return JSON.parse(readFileSync(schemaPath, 'utf8'));
  }

  it('is valid JSON with additionalProperties:false at every object level (top-level and every $defs entry)', () => {
    const schema = loadSchema();
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.$defs.finding.additionalProperties).toBe(false);
    expect(schema.$defs.affected_path.additionalProperties).toBe(false);
    expect(schema.$defs.finding_counts.additionalProperties).toBe(false);
    expect(schema.$defs.reviewed_control.additionalProperties).toBe(false);
  });

  it('top-level required + properties match recovery-block.ts TOP_LEVEL_REQUIRED_FIELDS + TOP_LEVEL_OPTIONAL_FIELDS (OpenAI-strict subset: every field required, optional fields nullable instead of absent)', () => {
    const schema = loadSchema();
    const expected = [
      'schema_version', 'reported_role', 'reported_subject', 'reported_outcome',
      'findings', 'finding_counts', 'reviewed_controls', // TOP_LEVEL_REQUIRED_FIELDS
      'summary', 'kind', 'report', // TOP_LEVEL_OPTIONAL_FIELDS — nullable-and-required here
      // WK-0251: `report` is REQUIRED (non-nullable string) in this schema file only — see
      // the dedicated WK-0251 describe block below for the required-here-optional-elsewhere split.
    ].sort();
    expect([...schema.required].sort()).toEqual(expected);
    expect(Object.keys(schema.properties).sort()).toEqual(expected);
  });

  it('reported_role enum matches recovery-block.ts REPORTED_ROLES exactly', () => {
    const schema = loadSchema();
    expect([...schema.properties.reported_role.enum].sort()).toEqual([...REPORTED_ROLES].sort());
  });

  it('reported_outcome enum is the union of WORKER_OUTCOMES and FINDINGS_OUTCOMES (cross-field role/outcome pairing is validateRecoveryPayload\'s job — role_outcome_mismatch — not this structural schema\'s)', () => {
    const schema = loadSchema();
    const expected = [...WORKER_OUTCOMES, ...FINDINGS_OUTCOMES].sort();
    expect([...schema.properties.reported_outcome.enum].sort()).toEqual(expected);
  });

  it('kind enum matches recovery-block.ts RECOVERY_KINDS plus null (kb extension, worker-only)', () => {
    const schema = loadSchema();
    expect([...schema.properties.kind.type].sort()).toEqual(['null', 'string']);
    expect([...schema.properties.kind.enum].sort()).toEqual([...RECOVERY_KINDS, null].sort());
  });

  it('schema_version enum is exactly [KB_DISPATCH_RECOVERY_VERSION]', () => {
    const schema = loadSchema();
    expect(schema.properties.schema_version.enum).toEqual([KB_DISPATCH_RECOVERY_VERSION]);
  });

  it('finding required fields match FINDING_REQUIRED_FIELDS + FINDING_OPTIONAL_FIELDS, severity enum matches FINDING_SEVERITIES, control_id is nullable', () => {
    const schema = loadSchema();
    const expected = ['id', 'title', 'severity', 'blocking', 'affected_paths', 'control_id'].sort();
    expect([...schema.$defs.finding.required].sort()).toEqual(expected);
    expect([...schema.$defs.finding.properties.severity.enum].sort()).toEqual([...FINDING_SEVERITIES].sort());
    expect([...schema.$defs.finding.properties.control_id.type].sort()).toEqual(['null', 'string']);
  });

  it('affected_path required fields are exactly path+line, line is nullable', () => {
    const schema = loadSchema();
    expect([...schema.$defs.affected_path.required].sort()).toEqual(['line', 'path']);
    expect([...schema.$defs.affected_path.properties.line.type].sort()).toEqual(['integer', 'null']);
  });

  it('finding_counts required fields are exactly the 7 FINDING_COUNT_FIELDS (no optional sub-fields)', () => {
    const schema = loadSchema();
    const expected = ['total', 'blocking', 'critical', 'high', 'medium', 'low', 'info'].sort();
    expect([...schema.$defs.finding_counts.required].sort()).toEqual(expected);
  });

  it('reviewed_control required fields are exactly control_id+result; control_id is NON-nullable (unlike finding.control_id — recovery-block.ts validateReviewedControls requires a plain string)', () => {
    const schema = loadSchema();
    expect([...schema.$defs.reviewed_control.required].sort()).toEqual(['control_id', 'result']);
    expect(schema.$defs.reviewed_control.properties.control_id.type).toBe('string');
    expect([...schema.$defs.reviewed_control.properties.result.enum].sort()).toEqual(['fail', 'pass']);
  });
});

// ---------------------------------------------------------------------------
// WK-0125/DEC-0037 — implement-mode constrained decoding: pipeline.ts wires
// `--json-schema` (claude) / `--output-schema` (codex) into the exec line,
// and injects contract/kb-dispatch-recovery.v1.schema.json into the jail via
// bwrapInjectedFiles, ONLY for mode=implement. Pi gets no change (no
// constrained-decoding support — stays on the existing fenced-example
// prompt). Advisory modes (code_review/redteam/research) never get the flag
// even on claude/codex, which DO support it — the block stays opportunistic
// prose there (DEC-0037 part 2).
//
// Mirrors the WK-0122 mocked-spawnIsolated technique above; the mock here
// ALSO captures `plan.injectedFiles` (not just `plan.command[2]`), so these
// tests prove the REAL contract/ schema file content was wired through, not
// merely that some flag string appears in the exec line.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — WK-0125 implement-mode constrained decoding (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const REAL_RECOVERY_SCHEMA = readFileSync(
    join(process.cwd(), 'contract', 'kb-dispatch-recovery.v1.schema.json'),
    'utf8',
  );

  /** Same technique as mockSpawnIsolated above, extended to also capture plan.injectedFiles. */
  function mockSpawnIsolatedCapturePlan(fixtureContent: string): {
    getInnerScript: () => string | undefined;
    getInjectedFiles: () => ReadonlyArray<{ fd: number; dest: string; content: string }> | undefined;
  } {
    let capturedInnerScript: string | undefined;
    let capturedInjectedFiles: ReadonlyArray<{ fd: number; dest: string; content: string }> | undefined;
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, opts) => {
      capturedInnerScript = plan.command[2];
      capturedInjectedFiles = plan.injectedFiles;
      if (opts?.stdoutLogPath) {
        await writeFile(opts.stdoutLogPath, fixtureContent, 'utf8');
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
    return { getInnerScript: () => capturedInnerScript, getInjectedFiles: () => capturedInjectedFiles };
  }

  const CLAUDE_BACKENDS = {
    'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
  };
  const CLAUDE_MODELS = {
    'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
  };
  const CODEX_BACKENDS = {
    'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
  };
  const CODEX_MODELS = {
    'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
  };

  it('implement + claude: --json-schema "$SCHEMA" is spliced into the exec line (schema read via $(cat <injected-path>), same convention as $PROMPT), and the REAL contract schema content is injected into the jail', async () => {
    const repoRoot = await setupS3Repo({ backends: CLAUDE_BACKENDS, models: CLAUDE_MODELS, mode: 'implement' });
    const { getInnerScript, getInjectedFiles } = mockSpawnIsolatedCapturePlan(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).toContain('SCHEMA=$(cat');
      expect(innerScript).toContain('--json-schema "$SCHEMA"');
      // Must land BEFORE the `-- "$PROMPT"` terminator (DEC-0024 positional
      // contract — same invariant the WK-0122 effort test enforces).
      const schemaIdx = innerScript!.indexOf('--json-schema');
      const terminatorIdx = innerScript!.indexOf('-- "$PROMPT"');
      expect(terminatorIdx).toBeGreaterThan(-1);
      expect(schemaIdx).toBeLessThan(terminatorIdx);

      const injectedFiles = getInjectedFiles();
      const schemaInjection = injectedFiles?.find((f) => f.dest.includes('kb-dispatch-recovery.v1.schema.json'));
      expect(schemaInjection).toBeDefined();
      expect(schemaInjection?.content).toBe(REAL_RECOVERY_SCHEMA);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('implement + codex: --output-schema <injected-jail-path> is spliced into the exec line, and the REAL contract schema content is injected into the jail', async () => {
    const repoRoot = await setupS3Repo({ backends: CODEX_BACKENDS, models: CODEX_MODELS, mode: 'implement' });
    const { getInnerScript, getInjectedFiles } = mockSpawnIsolatedCapturePlan(
      readFixtureFile('codex-exec-output-stream-json.jsonl'),
    );
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).toMatch(/--output-schema '\/tmp\/kb-dispatch-recovery\.v1\.schema\.json'/);

      const injectedFiles = getInjectedFiles();
      const schemaInjection = injectedFiles?.find((f) => f.dest.includes('kb-dispatch-recovery.v1.schema.json'));
      expect(schemaInjection).toBeDefined();
      expect(schemaInjection?.content).toBe(REAL_RECOVERY_SCHEMA);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('implement + pi: NO schema flag, NO schema injection (Pi has no constrained-decoding support — stays on the fenced-example prompt, DEC-0037 part 1)', async () => {
    const repoRoot = await setupS3Repo({ mode: 'implement' }); // default deepseek/openrouter pi-family config
    const { getInnerScript, getInjectedFiles } = mockSpawnIsolatedCapturePlan(
      readFixtureFile('pi-output-code-review.jsonl'),
    );
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).not.toContain('--json-schema');
      expect(innerScript).not.toContain('--output-schema');

      const injectedFiles = getInjectedFiles();
      expect(injectedFiles?.some((f) => f.dest.includes('kb-dispatch-recovery.v1.schema.json'))).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('code_review (advisory mode) + claude: NO schema flag and NO schema injection even though claude supports constrained decoding — advisory modes stay opportunistic prose (DEC-0037 part 2)', async () => {
    const repoRoot = await setupS3Repo({ backends: CLAUDE_BACKENDS, models: CLAUDE_MODELS, mode: 'code_review' });
    const { getInnerScript, getInjectedFiles } = mockSpawnIsolatedCapturePlan(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).not.toContain('--json-schema');
      expect(innerScript).not.toContain('SCHEMA=$(cat');

      const injectedFiles = getInjectedFiles();
      expect(injectedFiles?.some((f) => f.dest.includes('kb-dispatch-recovery.v1.schema.json'))).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('redteam (advisory mode) + codex: NO schema flag and NO schema injection', async () => {
    const repoRoot = await setupS3Repo({ backends: CODEX_BACKENDS, models: CODEX_MODELS, mode: 'redteam' });
    const { getInnerScript, getInjectedFiles } = mockSpawnIsolatedCapturePlan(
      readFixtureFile('codex-exec-output-stream-json.jsonl'),
    );
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      expect(innerScript).not.toContain('--output-schema');

      const injectedFiles = getInjectedFiles();
      expect(injectedFiles?.some((f) => f.dest.includes('kb-dispatch-recovery.v1.schema.json'))).toBe(false);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// A worker gets its harness's own web tools when, and only when,
// its mode is "research" and its handoff carries web: true. Codex has no
// settings.json allow/deny list (that's Claude's own mechanism, covered in
// tests/dispatch-v2-claude-settings.test.ts); instead the exec line itself
// turns Codex CLI 0.166.0's default-on live web search off explicitly via a
// `-c` flag placed between the quoted absolute codex path and the inner
// `exec` subcommand — `-c 'web_search="disabled"'` in every combination
// except research+web:true, which turns it on via `-c 'web_search="live"'`.
// A captured run proved the flag must sit there, before `exec "$PROMPT"`,
// not appended after the rest of the invocation's flags.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — Codex web_search config key (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const CODEX_BACKENDS = {
    'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
  };
  const CODEX_MODELS = {
    'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
  };

  it('research + web:true turns live web search on (-c \'web_search="live"\' exec "$PROMPT") — fails on the code at this slice\'s base', async () => {
    const repoRoot = await setupS3Repo({ backends: CODEX_BACKENDS, models: CODEX_MODELS, mode: 'research', web: true });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('codex-exec-output-stream-json.jsonl'));
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      // The flag sits immediately after the quoted absolute codex path, and
      // immediately before the inner `exec "$PROMPT"` — never spliced after
      // the rest of the invocation's flags.
      expect(script).toMatch(/'\/\S+' -c 'web_search="live"' exec "\$PROMPT"/);
      const afterPrompt = script.slice(script.indexOf('exec "$PROMPT"') + 'exec "$PROMPT"'.length);
      expect(afterPrompt).not.toContain('-c web_search=');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { mode: 'implement' as const, web: true },
    { mode: 'implement' as const, web: false },
    { mode: 'research' as const, web: false },
    { mode: 'code_review' as const, web: false },
    { mode: 'redteam' as const, web: false },
    { mode: 'explore_code' as const, web: false },
  ])('every admission-admitted combination other than research+web:true turns web search off ($mode, web:$web)', async ({ mode, web }) => {
    const repoRoot = await setupS3Repo({ backends: CODEX_BACKENDS, models: CODEX_MODELS, mode, web });
    const { getInnerScript } = mockSpawnIsolated(readFixtureFile('codex-exec-output-stream-json.jsonl'));
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const innerScript = getInnerScript();
      expect(innerScript).toBeDefined();
      const script = innerScript!;
      expect(script).toMatch(/'\/\S+' -c 'web_search="disabled"' exec "\$PROMPT"/);
      const afterPrompt = script.slice(script.indexOf('exec "$PROMPT"') + 'exec "$PROMPT"'.length);
      expect(afterPrompt).not.toContain('-c web_search=');
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Value-list secret scrubber wiring — runDispatch builds the list from the
// exact resolved credential pairs (profile inject vars + the backend key)
// and hands it to spawnIsolated, per family. These go through the real
// runDispatch() with only spawnIsolated mocked, so the list is produced by
// the same credential-resolution path a live run uses.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — value-list secret scrubber wiring (mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('claude: passes spawnIsolated the granted profile value under its env var name', async () => {
    const secretsDir = await createTempDir('kb-e2e-secret-scrub-');
    const secretFile = join(secretsDir, 'hf.env');
    const value = 'claude-profile-token-0123456789-abcdef';
    await writeFile(secretFile, `HF_TOKEN=${value}\n`, 'utf8');

    const repoRoot = await setupS3Repo({
      credentials: ['hf'],
      profiles: { schema_version: 1, hf: { inject: ['HF_TOKEN'] } },
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
      hostConfig: { profiles: { hf: { HF_TOKEN: secretFile } } },
    });
    const { getSecretValues } = mockSpawnIsolatedCaptureSecrets(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const secretValues = getSecretValues();
      expect(secretValues).toBeDefined();
      expect(secretValues).toContainEqual({ name: 'HF_TOKEN', value });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('codex: passes spawnIsolated the granted profile value under its env var name', async () => {
    const secretsDir = await createTempDir('kb-e2e-secret-scrub-codex-');
    const secretFile = join(secretsDir, 'hf.env');
    const value = 'codex-profile-token-0123456789-abcdef';
    await writeFile(secretFile, `HF_TOKEN=${value}\n`, 'utf8');

    const repoRoot = await setupS3Repo({
      credentials: ['hf'],
      profiles: { schema_version: 1, hf: { inject: ['HF_TOKEN'] } },
      backends: {
        'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
      },
      models: {
        'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
      },
      hostConfig: { profiles: { hf: { HF_TOKEN: secretFile } } },
    });
    const { getSecretValues } = mockSpawnIsolatedCaptureSecrets(
      readFixtureFile('codex-exec-output-stream-json.jsonl'),
    );
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const secretValues = getSecretValues();
      expect(secretValues).toBeDefined();
      expect(secretValues).toContainEqual({ name: 'HF_TOKEN', value });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('claude: reads ~/.claude/.credentials.json once, scrubs its leaves, and symlinks a run-dir copy (no $HOME bind, no --ro-bind-data)', async () => {
    const home = process.env.HOME as string;
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    const credPath = join(home, PLANTED_CLAUDE_CREDENTIAL_PATH);
    let copyContentAtSpawn: string | undefined;
    const { getSecretValues, getBwrapArgs, getInjectedFiles, getSymlinks } = mockSpawnIsolatedCaptureSecrets(
      readFixtureFile('claude-p-output.txt'),
      async (plan) => {
        const symlink = plan.symlinks.find((s) => s.dest === credPath);
        if (symlink) copyContentAtSpawn = await readFile(symlink.target, 'utf8');
      },
    );
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // The file's leaf is in the scrubber list under `<label>:<path>` --
      // the value list still covers the real refresh token too, even though
      // the jail never gets it.
      expect(getSecretValues() ?? []).toContainEqual({
        name: '.claude/.credentials.json:claudeAiOauth.accessToken',
        value: PLANTED_CLAUDE_CREDENTIAL_VALUE,
      });
      expect(getSecretValues() ?? []).toContainEqual({
        name: '.claude/.credentials.json:claudeAiOauth.refreshToken',
        value: PLANTED_CLAUDE_REFRESH_TOKEN_VALUE,
      });
      // No injected file carries the credential any more: the
      // jail reaches it through a `--symlink` into the run's own login/
      // folder instead.
      expect(getInjectedFiles() ?? []).not.toContainEqual(
        expect.objectContaining({ dest: credPath }),
      );
      const args = getBwrapArgs() ?? [];
      // No --ro-bind-data carries the credential (or anything else, in this run).
      expect(args).not.toContain('--ro-bind-data');
      // The bwrap args hold --symlink <runDir>/login/<basename> <credPath>.
      const expectedCopyPath = join(result.data.runDir, 'login', '.credentials.json');
      const symlinkIdx = args.indexOf('--symlink');
      expect(symlinkIdx).toBeGreaterThan(-1);
      expect(args[symlinkIdx + 1]).toBe(expectedCopyPath);
      expect(args[symlinkIdx + 2]).toBe(credPath);
      expect(getSymlinks() ?? []).toContainEqual({ target: expectedCopyPath, dest: credPath });
      // At spawn time the copy held the COPY shape (refreshToken stripped),
      // never the host bytes (a diagnosed staleness: the copy differs by
      // design -- see the "bite" note in the handoff report).
      expect(copyContentAtSpawn).toBe(PLANTED_CLAUDE_CREDENTIAL_JAIL_COPY_JSON);
      // Never a bind of the host credential path.
      for (let i = 0; i + 2 < args.length; i += 1) {
        if (args[i] === '--bind' || args[i] === '--ro-bind' || args[i] === '--ro-bind-try') {
          expect([args[i + 1], args[i + 2]]).not.toEqual([credPath, credPath]);
        }
      }
      // After the run, the login folder is gone.
      await expect(readFile(expectedCopyPath, 'utf8')).rejects.toThrow();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('a worker that exits 1 still removes the login/ folder', async () => {
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (_plan, opts) => {
      if (opts?.stdoutLogPath) {
        await writeFile(opts.stdoutLogPath, readFixtureFile('claude-p-output.txt'), 'utf8');
      }
      return {
        ok: true,
        data: {
          stdout: '',
          stderr: 'boom',
          exitCode: 1,
          signal: null,
          truncated: false,
          timedOut: false,
          streamDrainTimedOut: false,
        },
      };
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;

      const runDir = await findRunDir(repoRoot);
      await expect(readFile(join(runDir, 'login', '.credentials.json'), 'utf8')).rejects.toThrow();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  // --- `host:<name>` mount entries through the full pipeline.
  // The committed handoff and response keep the authored text; only the
  // jail plan and the run-dir prompt ever see the resolved host path.

  it('claude: a host: data_mount binds the resolved path ro, tells the worker it, and commits no host path', async () => {
    const mountA = await createTempDir('kb-e2e-hostmount-a-');
    await mkdir(join(mountA, 'in'), { recursive: true });
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
      dataMounts: ['host:fixture-data/in'],
      hostConfig: { mounts: { 'fixture-data': { path: mountA, access: 'ro' } } },
    });
    const { getBwrapArgs } = mockSpawnIsolatedCaptureSecrets(readFixtureFile('claude-p-output.txt'));
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // bwrap binds the RESOLVED root+sub path, read-only.
      const args = getBwrapArgs() ?? [];
      const bound = join(mountA, 'in');
      let boundRo = false;
      for (let i = 0; i + 2 < args.length; i += 1) {
        if (args[i] === '--ro-bind' && args[i + 1] === bound && args[i + 2] === bound) boundRo = true;
      }
      expect(boundRo).toBe(true);

      // The worker prompt carries the resolved path (run dir is not committed).
      const prompt = await readFile(join(result.data.runDir, 'prompt.txt'), 'utf8');
      expect(prompt).toContain(bound);

      // Committed surfaces keep the authored text; neither carries the host path.
      const hoCommitted = execFileSync('git', ['show', 'HEAD:wiki/handoffs/HO-S3TEST.md'], { cwd: repoRoot }).toString();
      expect(hoCommitted).toContain('host:fixture-data/in');
      expect(hoCommitted).not.toContain(mountA);
      const responseCommitted = execFileSync(
        'git',
        ['show', 'HEAD:wiki/handoffs/HO-S3TEST.response.md'],
        { cwd: repoRoot },
      ).toString();
      expect(responseCommitted).not.toContain(mountA);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(mountA, { recursive: true, force: true });
    }
  });

  it('claude: a host: export_mount scans the resolved dir, labels Mount Writes by the authored entry, and commits no host path', async () => {
    const mountB = await createTempDir('kb-e2e-hostmount-b-');
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
      mode: 'implement',
      exportMounts: ['host:fixture-out'],
      hostConfig: { mounts: { 'fixture-out': { path: mountB, access: 'rw' } } },
    });
    const { getBwrapArgs } = mockSpawnIsolatedCaptureSecrets(readFixtureFile('claude-p-output.txt'), async () => {
      // Model the worker writing into the export mount DURING the run — after
      // the run start stamp, so collectMountWrites picks it up.
      await writeFile(join(mountB, 'out.txt'), 'mounted artifact\n', 'utf8');
    });
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // bwrap binds the resolved root writable.
      const args = getBwrapArgs() ?? [];
      let boundRw = false;
      for (let i = 0; i + 2 < args.length; i += 1) {
        if (args[i] === '--bind' && args[i + 1] === mountB && args[i + 2] === mountB) boundRw = true;
      }
      expect(boundRw).toBe(true);

      // The committed response relabels the scan to the AUTHORED entry.
      const responseCommitted = execFileSync(
        'git',
        ['show', 'HEAD:wiki/handoffs/HO-S3TEST.response.md'],
        { cwd: repoRoot },
      ).toString();
      expect(responseCommitted).toContain('## Mount Writes');
      expect(responseCommitted).toContain('### host:fixture-out');
      expect(responseCommitted).toContain('- out.txt');
      expect(responseCommitted).not.toContain(mountB);

      const hoCommitted = execFileSync('git', ['show', 'HEAD:wiki/handoffs/HO-S3TEST.md'], { cwd: repoRoot }).toString();
      expect(hoCommitted).toContain('host:fixture-out');
      expect(hoCommitted).not.toContain(mountB);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(mountB, { recursive: true, force: true });
    }
  });

  it('codex: symlinks ~/.codex/auth.json to a run-dir copy and never mounts the host config.toml', async () => {
    const home = process.env.HOME as string;
    const repoRoot = await setupS3Repo({
      backends: {
        'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
      },
      models: {
        'gpt-5.5': { available_on: ['codex-saas'], model_id: 'gpt-5.5' },
      },
    });
    const authPath = join(home, PLANTED_CODEX_CREDENTIAL_PATH);
    let copyContentAtSpawn: string | undefined;
    const { getSecretValues, getInjectedFiles, getBwrapArgs, getSymlinks } = mockSpawnIsolatedCaptureSecrets(
      readFixtureFile('codex-exec-output-stream-json.jsonl'),
      async (plan) => {
        const symlink = plan.symlinks.find((s) => s.dest === authPath);
        if (symlink) copyContentAtSpawn = await readFile(symlink.target, 'utf8');
      },
    );
    stubToolchainProbes({ name: 'codex', path: '/usr/bin/codex' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'gpt-5.5',
        backend: 'codex-saas',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(getSecretValues() ?? []).toContainEqual({
        name: '.codex/auth.json:tokens.access_token',
        value: PLANTED_CODEX_CREDENTIAL_VALUE,
      });
      // The value list still covers the real refresh token too, even though
      // the jail never gets it.
      expect(getSecretValues() ?? []).toContainEqual({
        name: '.codex/auth.json:tokens.refresh_token',
        value: PLANTED_CODEX_REFRESH_TOKEN_VALUE,
      });
      const injected = getInjectedFiles() ?? [];
      // No injected file carries the credential any more: the
      // jail reaches it through a `--symlink` into the run's own login/
      // folder instead.
      expect(injected).not.toContainEqual(expect.objectContaining({ dest: authPath }));
      const args = getBwrapArgs() ?? [];
      // No --ro-bind-data carries the credential (or anything else, in this run).
      expect(args).not.toContain('--ro-bind-data');
      const expectedCopyPath = join(result.data.runDir, 'login', 'auth.json');
      const symlinkIdx = args.indexOf('--symlink');
      expect(symlinkIdx).toBeGreaterThan(-1);
      expect(args[symlinkIdx + 1]).toBe(expectedCopyPath);
      expect(args[symlinkIdx + 2]).toBe(authPath);
      expect(getSymlinks() ?? []).toContainEqual({ target: expectedCopyPath, dest: authPath });
      // At spawn time the copy held the COPY shape (refresh_token replaced
      // by the placeholder), never the host bytes.
      expect(copyContentAtSpawn).toBe(PLANTED_CODEX_CREDENTIAL_JAIL_COPY_JSON);
      // No codex plan references the host config.toml at all.
      expect(injected.some((f) => f.dest.endsWith('config.toml'))).toBe(false);
      expect(args.join('\n')).not.toContain('config.toml');
      expect(args).not.toContain(`${home}/.codex/config.toml`);
      // After the run, the login folder is gone.
      await expect(readFile(expectedCopyPath, 'utf8')).rejects.toThrow();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('claude with no credential file stops before spawn with CREDENTIAL_NOT_CONFIGURED naming the file', async () => {
    // A $HOME with no .claude/.credentials.json (the top-level fixture plants
    // one, so point HOME at an empty temp dir for this test).
    const emptyHome = await createTempDir('kb-e2e-home-empty-');
    process.env.HOME = emptyHome;
    const repoRoot = await setupS3Repo({
      backends: {
        'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      },
      models: {
        'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      },
    });
    const spawn = vi.spyOn(spawnIsolatedModule, 'spawnIsolated');
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'claude-sonnet-5',
        backend: 'claude-saas',
        preflight: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('CREDENTIAL_NOT_CONFIGURED');
      expect(result.message).toContain(join(emptyHome, PLANTED_CLAUDE_CREDENTIAL_PATH));
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(emptyHome, { recursive: true, force: true });
    }
  });

  it('pi: also carries the backend key read from api_key_env + secrets_file', async () => {
    const secretsDir = await createTempDir('kb-e2e-secret-scrub-pi-');
    const profileFile = join(secretsDir, 'hf.env');
    const profileValue = 'pi-profile-token-0123456789-abcdef';
    const backendFile = join(secretsDir, 'openrouter.env');
    const backendKey = 'pi-backend-key-0123456789-abcdefgh';
    await writeFile(profileFile, `HF_TOKEN=${profileValue}\n`, 'utf8');
    await writeFile(backendFile, `OPENROUTER_API_KEY=${backendKey}\n`, 'utf8');

    const repoRoot = await setupS3Repo({
      credentials: ['hf'],
      profiles: { schema_version: 1, hf: { inject: ['HF_TOKEN'] } },
      backends: {
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: 'OPENROUTER_API_KEY',
        },
      },
      hostConfig: {
        backends: { openrouter: backendFile },
        profiles: { hf: { HF_TOKEN: profileFile } },
      },
    });
    const { getSecretValues } = mockSpawnIsolatedCaptureSecrets(readFixtureFile('pi-output-vllm-qwen25.jsonl'));
    try {
      const result = await runDispatch({
        dir: repoRoot,
        handoff: 'wiki/handoffs/HO-S3TEST.md',
        model: 'deepseek',
        backend: 'openrouter',
        preflight: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const secretValues = getSecretValues() ?? [];
      expect(secretValues).toContainEqual({ name: 'HF_TOKEN', value: profileValue });
      expect(secretValues).toContainEqual({ name: 'OPENROUTER_API_KEY', value: backendKey });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Scrub every kb-written surface (forwarder files, quarantine diff, both
// response-doc copies, refusal payloads). Runs the REAL runDispatch
// with only spawnIsolated mocked; the real tunnel forwarder is spawned and
// then killed, so the cancel/exit cleanup (wait -> scrubFileInPlace) runs for
// real against the files this mock plants. The fixture value is an obvious
// placeholder, never a real-looking token.
// ---------------------------------------------------------------------------

const E2E_SECRET_NAME = 'HF_TOKEN';
const E2E_SECRET_VALUE = 'e2e-planted-secret-value-0123456789-abcd';
const E2E_REDACTED = `[REDACTED:${E2E_SECRET_NAME}]`;
const FORWARDER_FILES = ['forwarder.log', 'tunnel-destinations.log', 'provider-usage.jsonl'] as const;

/** A minimal Pi stream whose final assistant message is `text` (pi.ts contract). */
function piReportFixture(text: string): string {
  return (
    [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stopReason: 'stop',
          usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
        },
      }),
      JSON.stringify({ type: 'agent_end', messages: [] }),
    ].join('\n') + '\n'
  );
}

interface SecretWorkerOpts {
  fixture: string;
  /** Write an in-scope `src/greet.mjs` into the clone. */
  inScopeFile?: boolean;
  /** Body for the in-scope file; defaults to a clean greet. */
  inScopeContent?: string;
  /** Write a clone-root file with this exact name (and the planted value as content). */
  outOfScopeFileName?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

/** Mock spawnIsolated; plant the value in the run dir's forwarder files and in the clone. */
function mockSecretWorker(opts: SecretWorkerOpts): void {
  vi.spyOn(spawnIsolatedModule, 'spawnIsolated').mockImplementation(async (plan, spawnOpts) => {
    if (spawnOpts?.stdoutLogPath) {
      await writeFile(spawnOpts.stdoutLogPath, opts.fixture, 'utf8');
      const runDir = dirname(spawnOpts.stdoutLogPath);
      for (const name of FORWARDER_FILES) {
        await writeFile(join(runDir, name), `${E2E_SECRET_VALUE}\n`, 'utf8');
      }
    }
    // The clone is the one bwrap was pointed at (the same path pipeline.ts
    // holds as `clonePath`), not a guessed temp dir.
    const clonePath = plan.bwrapArgs.find((arg) => /\.kb-dispatch\/clones\/[^/]+$/.test(arg)) ?? plan.cwd;
    if (opts.inScopeFile) {
      await mkdir(join(clonePath, 'src'), { recursive: true });
      await writeFile(
        join(clonePath, 'src', 'greet.mjs'),
        opts.inScopeContent ?? 'export const greet = (name) => `Hello, ${name}!`;\n',
        'utf8',
      );
    }
    if (opts.outOfScopeFileName !== undefined) {
      await writeFile(join(clonePath, opts.outOfScopeFileName), `${E2E_SECRET_VALUE}\n`, 'utf8');
    }
    return {
      ok: true,
      data: {
        stdout: opts.stdout ?? '',
        stderr: opts.stderr ?? '',
        exitCode: opts.exitCode ?? 0,
        signal: null,
        truncated: false,
        timedOut: false,
        streamDrainTimedOut: false,
      },
    };
  });
}

/** Temp repo (with or without a granted profile holding the planted value). */
async function setupSecretRepo(grantProfile: boolean): Promise<{ repoRoot: string; secretsDir: string | null }> {
  if (!grantProfile) {
    return { repoRoot: await setupS3Repo(), secretsDir: null };
  }
  const secretsDir = await createTempDir('kb-e2e-secret-surfaces-');
  const secretFile = join(secretsDir, 'hf.env');
  await writeFile(secretFile, `${E2E_SECRET_NAME}=${E2E_SECRET_VALUE}\n`, 'utf8');
  const repoRoot = await setupS3Repo({
    credentials: ['hf'],
    profiles: { schema_version: 1, hf: { inject: [E2E_SECRET_NAME] } },
    hostConfig: { profiles: { hf: { [E2E_SECRET_NAME]: secretFile } } },
  });
  return { repoRoot, secretsDir };
}

function runSecret(repoRoot: string) {
  return runDispatch({
    dir: repoRoot,
    handoff: 'wiki/handoffs/HO-S3TEST.md',
    model: 'deepseek',
    backend: 'openrouter',
    preflight: false,
  });
}

/** The single run dir a failed run leaves behind (no `result.data.runDir` on failure). */
async function findRunDir(repoRoot: string): Promise<string> {
  const base = join(repoRoot, '.agent-runs', 'runs', 'HO-S3TEST');
  const runs = await readdir(base);
  expect(runs.length).toBeGreaterThan(0);
  return join(base, runs[0]);
}

describe('dispatch v2 e2e (fake-tier) — kb-written surfaces (real forwarder, mocked spawnIsolated)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('plants an obvious 40-character placeholder value', () => {
    expect(E2E_SECRET_VALUE).toHaveLength(40);
  });

  it('scrubs all three forwarder files after a delivered run and scrubs both response-doc copies', async () => {
    const { repoRoot, secretsDir } = await setupSecretRepo(true);
    mockSecretWorker({ fixture: piReportFixture(`done: ${E2E_SECRET_VALUE}`), inScopeFile: true });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('delivered');

      for (const name of FORWARDER_FILES) {
        const text = await readFile(join(result.data.runDir, name), 'utf8');
        expect(text).toContain(E2E_REDACTED);
        expect(text).not.toContain(E2E_SECRET_VALUE);
      }
      const responseDoc = await readFile(join(result.data.runDir, 'HO-S3TEST.response.md'), 'utf8');
      expect(responseDoc).toContain(E2E_REDACTED);
      expect(responseDoc).not.toContain(E2E_SECRET_VALUE);
      const canonical = await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-S3TEST.response.md'), 'utf8');
      expect(canonical).toContain(E2E_REDACTED);
      expect(canonical).not.toContain(E2E_SECRET_VALUE);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('scrubs the forwarder files and the failure payload after a non-zero worker exit', async () => {
    const { repoRoot, secretsDir } = await setupSecretRepo(true);
    mockSecretWorker({ fixture: piReportFixture('failed'), exitCode: 1, stdout: E2E_SECRET_VALUE });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('PIPELINE_FAILED');
      expect(JSON.stringify({ message: result.message, detail: result.detail })).not.toContain(E2E_SECRET_VALUE);

      const runDir = await findRunDir(repoRoot);
      for (const name of FORWARDER_FILES) {
        const text = await readFile(join(runDir, name), 'utf8');
        expect(text).toContain(E2E_REDACTED);
        expect(text).not.toContain(E2E_SECRET_VALUE);
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('refuses an out-of-scope file named after the value and scrubs every refusal surface', async () => {
    const { repoRoot, secretsDir } = await setupSecretRepo(true);
    mockSecretWorker({ fixture: piReportFixture('done'), outOfScopeFileName: E2E_SECRET_VALUE });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('refused_out_of_scope');
      const offending = JSON.stringify(result.data.delivery);
      expect(offending).not.toContain(E2E_SECRET_VALUE);
      expect(offending).toContain(E2E_REDACTED);

      const quarantine = await readFile(join(result.data.runDir, 'quarantine.diff'), 'utf8');
      expect(quarantine).toContain(E2E_REDACTED);
      expect(quarantine).not.toContain(E2E_SECRET_VALUE);
      const responseDoc = await readFile(join(result.data.runDir, 'HO-S3TEST.response.md'), 'utf8');
      expect(responseDoc).not.toContain(E2E_SECRET_VALUE);
      const canonical = await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-S3TEST.response.md'), 'utf8');
      expect(canonical).not.toContain(E2E_SECRET_VALUE);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
    }
  });

  // Dispatch commits no host path (repo root, home folder, clone root) into a file
  // it writes into the target repo's git. The raw path stays in the run dir, where the reviewer
  // reads it, and in the (never-committed) delivery result.
  it('redacts host paths from the committed canonical response doc, but keeps them raw in the run dir', async () => {
    const { repoRoot, secretsDir } = await setupSecretRepo(true);
    if (testHome === undefined) throw new Error('testHome must be set by the file-level beforeEach');
    const home = testHome;
    mockSecretWorker({
      fixture: piReportFixture(`done: wrote ${home}/notes and touched ${CANONICAL_CLONE_ROOT}/RUN-example/src`),
      outOfScopeFileName: 'leaked-file.txt',
    });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('refused_out_of_scope');
      if (result.data.delivery.status !== 'refused_out_of_scope') return;
      expect(result.data.delivery.quarantinePath.startsWith('/')).toBe(true);

      const handoffId = basename(dirname(result.data.runDir));
      const runId = basename(result.data.runDir);
      const relativeQuarantinePath = `./.agent-runs/runs/${handoffId}/${runId}/quarantine.diff`;

      const committed = execFileSync('git', ['show', 'HEAD:wiki/handoffs/HO-S3TEST.response.md'], { cwd: repoRoot }).toString();
      expect(committed).not.toContain(repoRoot);
      expect(committed).not.toContain(home);
      expect(committed).not.toContain(CANONICAL_CLONE_ROOT);
      expect(committed).toContain(relativeQuarantinePath);
      expect(committed).toContain('~/notes');
      expect(committed).toContain('~/.kb-dispatch/clones/');
      await expect(readFile(join(repoRoot, '.agent-runs', 'runs', handoffId, runId, 'quarantine.diff'), 'utf8')).resolves.toBeDefined();

      const runDirResponse = await readFile(join(result.data.runDir, 'HO-S3TEST.response.md'), 'utf8');
      expect(runDirResponse).toContain(result.data.delivery.quarantinePath);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
    }
  });

  it('with no profile granted, the same out-of-scope test finds the plaintext value (the check bites)', async () => {
    const { repoRoot } = await setupSecretRepo(false);
    mockSecretWorker({ fixture: piReportFixture('done'), outOfScopeFileName: E2E_SECRET_VALUE });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const delivery = result.data.delivery;
      expect(delivery.status).toBe('refused_out_of_scope');
      if (delivery.status !== 'refused_out_of_scope') return;
      expect(JSON.stringify(delivery.offendingPaths)).toContain(E2E_SECRET_VALUE);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The delivery value scan refuses an in-scope clone write. A granted profile
// value (or the pi backend key) written into the clone is found in the staged
// tree and refuses the delivery, leaving no branch and no plaintext on any
// surface.
// ---------------------------------------------------------------------------

describe('dispatch v2 e2e (fake-tier) — delivery value scan refuses an in-scope clone write', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The five match forms of a value, derived independently of the module. */
  function formsOfValue(value: string): string[] {
    const once = JSON.stringify(value).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    return [
      ...new Set([
        value,
        once,
        twice,
        encodeURIComponent(value),
        Buffer.from(value, 'utf8').toString('base64'),
      ]),
    ];
  }

  it('refuses secret_in_diff naming the granted profile var, with no branch and no plaintext surface', async () => {
    const { repoRoot, secretsDir } = await setupSecretRepo(true);
    mockSecretWorker({
      fixture: piReportFixture('done'),
      inScopeFile: true,
      inScopeContent: `export const token = ${JSON.stringify(E2E_SECRET_VALUE)};\n`,
    });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('secret_in_diff');
      if (result.data.delivery.status !== 'secret_in_diff') return;
      expect(result.data.delivery.names).toEqual([E2E_SECRET_NAME]);

      // Nothing landed: no delivery branch in the mother repo.
      const branchCheck = execFileSync('git', ['branch', '--list', 'dispatch/HO-S3TEST'], { cwd: repoRoot })
        .toString()
        .trim();
      expect(branchCheck).toBe('');

      const surfaces = [
        await readFile(join(result.data.runDir, 'quarantine.diff'), 'utf8'),
        await readFile(join(result.data.runDir, 'HO-S3TEST.response.md'), 'utf8'),
        await readFile(join(repoRoot, 'wiki', 'handoffs', 'HO-S3TEST.response.md'), 'utf8'),
      ];
      for (const surface of surfaces) {
        for (const form of formsOfValue(E2E_SECRET_VALUE)) {
          expect(surface).not.toContain(form);
        }
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses secret_in_diff naming the pi backend key from secrets_file when the worker writes it in scope', async () => {
    const secretsDir = await createTempDir('kb-e2e-pi-key-scan-');
    const backendFile = join(secretsDir, 'openrouter.env');
    const backendKey = 'pi-backend-key-0123456789-abcdefgh';
    await writeFile(backendFile, `OPENROUTER_API_KEY=${backendKey}\n`, 'utf8');
    const repoRoot = await setupS3Repo({
      backends: {
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: 'OPENROUTER_API_KEY',
        },
      },
      hostConfig: { backends: { openrouter: backendFile } },
    });
    mockSecretWorker({
      fixture: readFixtureFile('pi-output-vllm-qwen25.jsonl'),
      inScopeFile: true,
      inScopeContent: `export const token = ${JSON.stringify(backendKey)};\n`,
    });
    try {
      const result = await runSecret(repoRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.delivery.status).toBe('secret_in_diff');
      if (result.data.delivery.status !== 'secret_in_diff') return;
      expect(result.data.delivery.names).toEqual(['OPENROUTER_API_KEY']);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Hermetic toolchain probes — the stub every $HOME-swapping test relies on.
// ---------------------------------------------------------------------------

describe('resolveToolchainPaths — hermetic toolchain probes', () => {
  it('resolves claude, node and the npm prefix under SYSTEM_ROOTS with HOME pointed at a throwaway dir', async () => {
    // The file-level beforeEach already points HOME at a throwaway dir; this
    // pins claude's CLI path alongside that default and asserts the resolved
    // paths stay under SYSTEM_ROOTS regardless of the host toolchain.
    stubToolchainProbes({ name: 'claude', path: '/usr/bin/claude' });

    const result = await resolveToolchainPaths('claude');

    expect(result.unmountable).toBeNull();
    expect(result.cliRealPath).toBe('/usr/bin/claude');
    expect(result.nodeRealDir).toBe('/usr/bin');
    expect(result.npmPrefix).toBe('/usr');
  });
});
