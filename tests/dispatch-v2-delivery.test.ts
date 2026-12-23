/**
 * PLN-0004 S0 Wave 2b — delivery gate + capture module tests.
 *
 * Covers delivery.ts (script-generating + result-parsing halves of the T6
 * delivery gate — the WK-0074 B4R protocol ported, not re-derived) and
 * capture.ts (T7-lite response doc writer + HO provenance write-back field
 * builder). Neither module executes anything; wave 3's pipeline.ts wires
 * script generation/execution/parsing together with wsl2.ts. No
 * personal/absolute paths appear in fixtures (WK-0043); secret fixtures use
 * well-known example-only values (e.g. AWS's own documented placeholder
 * access key), never real-looking live keys.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile, mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkWriteScope,
  scanStagedBlobs,
  buildStageScript,
  parseStageOutput,
  runStageScript,
  classifyStage,
  buildLandScript,
  parseLandOutput,
  buildQuarantineScript,
  describeExecStepFailure,
  DELIVERY_STEP_TIMEOUT_SECONDS,
  STAGE_TEMP_PREFIX,
  STAGE_RAW_LISTING_FILENAME,
  STAGE_IGNORED_FILENAME,
  STAGE_SKELETON_LISTING_FILENAME,
  type StageResult,
  type DeliveryOutcome,
} from '../packages/dispatch-core/src/delivery.js';
import { execBash, MAX_BUFFER_BYTES } from '../packages/dispatch-core/src/exec-direct.js';
import * as execDirectModule from '../packages/dispatch-core/src/exec-direct.js';
import { ENV_NAME } from '../packages/dispatch-core/src/repo-config.js';
import { buildSecretValueList, type SecretValue } from '../packages/dispatch-core/src/secret-scrub.js';
import { writeResponseDoc, buildProvenanceWriteBack } from '../packages/dispatch-core/src/capture.js';

/** Build a launch value list directly, failing loudly on a build error. */
function buildValues(...pairs: Array<[string, string]>): SecretValue[] {
  const result = buildSecretValueList({ values: pairs.map(([name, value]) => ({ name, value })) });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

/** The five match forms of a value, derived independently of the module under test. */
function formsOf(value: string): string[] {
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

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// delivery.ts — checkWriteScope
// ---------------------------------------------------------------------------

describe('delivery.ts — checkWriteScope', () => {
  it('passes a file under a scoped directory prefix', () => {
    const result = checkWriteScope(['src/foo.ts'], ['src/']);
    expect(result.ok).toBe(true);
  });

  it('fails a file outside every scoped prefix', () => {
    const result = checkWriteScope(['lib/foo.ts'], ['src/']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.offendingPaths).toEqual(['lib/foo.ts']);
  });

  it('matches an exact-path scope entry with no trailing slash', () => {
    const result = checkWriteScope(['tests/credentials.test.ts'], ['tests/credentials.test.ts']);
    expect(result.ok).toBe(true);
  });

  it('flags only the offending paths out of a mixed change set', () => {
    const result = checkWriteScope(['src/a.ts', 'lib/b.ts', 'src/c.ts'], ['src/']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.offendingPaths).toEqual(['lib/b.ts']);
  });
});

// capture.ts — writeResponseDoc
// ---------------------------------------------------------------------------

describe('capture.ts — writeResponseDoc', () => {
  let runDir: string | undefined;

  afterEach(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true });
    runDir = undefined;
  });

  it('generates the correct markdown structure for a delivered outcome', async () => {
    runDir = await createTempDir('kb-capture-');
    const delivery: DeliveryOutcome = {
      status: 'delivered',
      branch: 'dispatch/HO-0002',
      commitSha: 'abc123',
      changedFiles: ['src/slugify.mjs', 'test/slugify.test.mjs'],
    };

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0002', title: 'Add a slugify utility with node:test coverage', mode: 'implement' },
      delivery,
      piResult: { outcome: 'completed', usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 125, costUsd: 0.0012 } },
      model: 'deepseek/deepseek-v4-flash-0731',
      isolationBackend: 'bwrap-wsl2',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.responsePath).toBe(join(runDir, 'HO-0002.response.md'));

    const { responseContent } = result.data;
    expect(responseContent).toContain('handoff_id: HO-0002');
    expect(responseContent).toContain('outcome: delivered');
    expect(responseContent).toContain('model: deepseek/deepseek-v4-flash-0731');
    expect(responseContent).toContain('isolation_backend: bwrap-wsl2');
    expect(responseContent).toContain('total_tokens: 125');
    expect(responseContent).toContain('cost_usd: 0.0012');
    expect(responseContent).toContain('branch: dispatch/HO-0002');
    expect(responseContent).toContain('changed_files: ["src/slugify.mjs", "test/slugify.test.mjs"]');
    expect(responseContent).toContain('# Response: Add a slugify utility with node:test coverage');
    expect(responseContent).toContain('## Outcome');
    expect(responseContent).toContain('Delivered to `dispatch/HO-0002` at commit `abc123`.');
    expect(responseContent).toContain('## Changed Files');
    expect(responseContent).toContain('- src/slugify.mjs');
    expect(responseContent).toContain('## Usage');
    expect(responseContent).toContain('- Tokens: 125');
    // No modelId was passed, so the estimate is unavailable; the billed
    // figure (a real, non-null WorkerUsageDetail.costUsd here) still renders.
    expect(responseContent).toContain('- Cost: billed $0.0012; estimate unavailable (no_model_id)');

    const onDisk = await readFile(result.data.responsePath, 'utf8');
    expect(onDisk).toBe(responseContent);
  });

  it('notes the refusal and quarantine path for a refused_out_of_scope delivery', async () => {
    runDir = await createTempDir('kb-capture-refuse-');
    const delivery: DeliveryOutcome = {
      status: 'refused_out_of_scope',
      offendingPaths: ['lib/evil.ts'],
      quarantinePath: join(runDir, 'quarantine.diff'),
    };

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0009', title: 'Out of scope test', mode: 'implement' },
      delivery,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('outcome: refused');
    expect(result.data.responseContent).toContain('lib/evil.ts');
    expect(result.data.responseContent).toContain('quarantine.diff');
    expect(result.data.responseContent).toContain('changed_files: []');
  });

  it('notes the refusal and quarantine path for a secret_in_diff delivery', async () => {
    runDir = await createTempDir('kb-capture-secret-');
    const delivery: DeliveryOutcome = {
      status: 'secret_in_diff',
      names: ['API_TOKEN'],
      quarantinePath: join(runDir, 'quarantine.diff'),
    };

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0010', title: 'Secret leak test', mode: 'implement' },
      delivery,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('outcome: refused');
    expect(result.data.responseContent).toContain('API_TOKEN');
    expect(result.data.responseContent).toContain('quarantine.diff');
  });

  it('renders the delivered-tree reason for a secret_in_diff delivery, naming the variables and the quarantine path', async () => {
    runDir = await createTempDir('kb-capture-secret-reason-');
    const quarantinePath = join(runDir, 'quarantine.diff');
    const delivery: DeliveryOutcome = {
      status: 'secret_in_diff',
      names: ['API_TOKEN'],
      quarantinePath,
    };

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'handoff-under-test', title: 'Secret leak test', mode: 'implement' },
      delivery,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain(
      `Refused: the delivered tree holds credential value(s) (API_TOKEN). Diff quarantined at \`${quarantinePath}\`.`,
    );
  });

  it('renders a ## Mount Writes section with file entries when mountWrites is provided (WK-0164)', async () => {
    runDir = await createTempDir('kb-capture-mountwrites-');

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0011', title: 'Mount write test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      mountWrites: [
        { mountPath: '/data/output', files: ['result.csv', 'nested/log.txt'] },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('## Mount Writes');
    expect(result.data.responseContent).toContain('/data/output');
    expect(result.data.responseContent).toContain('- result.csv');
    expect(result.data.responseContent).toContain('- nested/log.txt');
  });

  it('omits the ## Mount Writes section when mountWrites is empty or undefined', async () => {
    runDir = await createTempDir('kb-capture-nomountwrites-');

    const withoutField = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0012', title: 'No mount writes test', mode: 'implement' },
      delivery: { status: 'no_changes' },
    });
    expect(withoutField.ok).toBe(true);
    if (withoutField.ok) {
      expect(withoutField.data.responseContent).not.toContain('## Mount Writes');
    }

    const withEmptyArray = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0013', title: 'Empty mount writes test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      mountWrites: [],
    });
    expect(withEmptyArray.ok).toBe(true);
    if (withEmptyArray.ok) {
      expect(withEmptyArray.data.responseContent).not.toContain('## Mount Writes');
    }
  });

  it('renders a ## Denied Destinations section with per-destination counts and an unreadable-line sentence', async () => {
    runDir = await createTempDir('kb-capture-denieddest-');

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0014', title: 'Denied destinations test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      deniedDestinations: {
        destinations: [
          { destination: '127.0.0.1:9', count: 2 },
          { destination: '127.0.0.1:22', count: 1 },
        ],
        unreadable: 1,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('## Denied Destinations');
    expect(result.data.responseContent).toContain('- 127.0.0.1:9 (2 requests)');
    expect(result.data.responseContent).toContain('- 127.0.0.1:22 (1 request)');
    expect(result.data.responseContent).toContain('1 destination log lines could not be read.');
  });

  it('omits the ## Denied Destinations section when there are no destinations and no unreadable lines, or the field is absent', async () => {
    runDir = await createTempDir('kb-capture-nodenieddest-');

    const withoutField = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0015', title: 'No denied destinations test', mode: 'implement' },
      delivery: { status: 'no_changes' },
    });
    expect(withoutField.ok).toBe(true);
    if (withoutField.ok) {
      expect(withoutField.data.responseContent).not.toContain('## Denied Destinations');
    }

    const withEmptyResult = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0016', title: 'Empty denied destinations test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      deniedDestinations: { destinations: [], unreadable: 0 },
    });
    expect(withEmptyResult.ok).toBe(true);
    if (withEmptyResult.ok) {
      expect(withEmptyResult.data.responseContent).not.toContain('## Denied Destinations');
    }
  });

  it('never prints a path or query from the log, even though the destination list only ever carries host:port', async () => {
    runDir = await createTempDir('kb-capture-denieddest-nopath-');

    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0017', title: 'Denied destinations no-path test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      deniedDestinations: {
        destinations: [{ destination: 'api.example.com:443', count: 1 }],
        unreadable: 0,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('- api.example.com:443 (1 request)');
    expect(result.data.responseContent).not.toMatch(/api\.example\.com:443\/\S/);
    expect(result.data.responseContent).not.toContain('?');
  });

  it('caps the rendered list at 20 destinations, collapsing the rest into one "and N more destinations" line', async () => {
    runDir = await createTempDir('kb-capture-denieddest-cap-');

    const destinations = Array.from({ length: 25 }, (_, i) => ({ destination: `host-${i}.example.com:443`, count: 1 }));
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0018', title: 'Denied destinations cap test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      deniedDestinations: { destinations, unreadable: 0 },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { responseContent } = result.data;
    for (let i = 0; i < 20; i += 1) {
      expect(responseContent).toContain(`- host-${i}.example.com:443 (1 request)`);
    }
    for (let i = 20; i < 25; i += 1) {
      expect(responseContent).not.toContain(`host-${i}.example.com:443`);
    }
    expect(responseContent).toContain('- and 5 more destinations');
  });
});

// ---------------------------------------------------------------------------
// capture.ts — buildProvenanceWriteBack
// ---------------------------------------------------------------------------

describe('capture.ts — buildProvenanceWriteBack', () => {
  it('returns the correct write-back fields for a delivered run', () => {
    const delivery: DeliveryOutcome = {
      status: 'delivered',
      branch: 'dispatch/HO-0002',
      commitSha: 'abc123',
      changedFiles: ['src/slugify.mjs'],
    };

    const { fields } = buildProvenanceWriteBack({
      runDir: '/tmp/run/RUN-0001',
      handoff: { id: 'HO-0002', title: 'Add a slugify utility', mode: 'implement' },
      delivery,
      model: 'deepseek/deepseek-v4-flash-0731',
      family: 'pi',
      isolationBackend: 'bwrap-wsl2',
    });

    expect(fields.run_id).toBe('RUN-0001');
    expect(fields.agent).toBe('pi');
    expect(fields.model).toBe('deepseek/deepseek-v4-flash-0731');
    expect(fields.enforced).toBe(true);
    expect(fields.isolation_backend).toBe('bwrap-wsl2');
    expect(fields.branch).toBe('dispatch/HO-0002');
    expect(fields.response).toBe('HO-0002.response.md');
    expect(fields.credentials_granted).toEqual([]);
  });

  it('leaves branch empty when nothing was delivered', () => {
    const { fields } = buildProvenanceWriteBack({
      runDir: '/tmp/run/RUN-0002',
      handoff: { id: 'HO-0003', title: 'No-op run', mode: 'implement' },
      delivery: { status: 'no_changes' },
    });

    expect(fields.branch).toBe('');
    expect(fields.run_id).toBe('RUN-0002');
  });

  it('includes inference_provider in write-back fields when provided', () => {
    const { fields } = buildProvenanceWriteBack({
      runDir: '/tmp/run/RUN-0004',
      handoff: { id: 'HO-0005', title: 'Provider test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      inferenceProvider: 'DeepInfra',
    });

    expect(fields.inference_provider).toBe('DeepInfra');
  });

  it('omits inference_provider from write-back fields when not provided', () => {
    const { fields } = buildProvenanceWriteBack({
      runDir: '/tmp/run/RUN-0005',
      handoff: { id: 'HO-0006', title: 'No provider test', mode: 'implement' },
      delivery: { status: 'no_changes' },
    });

    expect('inference_provider' in fields).toBe(false);
  });
});

describe('capture.ts — writeResponseDoc inference_provider', () => {
  let runDir: string;

  it('includes inference_provider in response doc frontmatter when provided', async () => {
    runDir = await mkdtemp(join(tmpdir(), 'kb-capture-prov-'));
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0007', title: 'Provenance test', mode: 'implement' },
      delivery: { status: 'no_changes' },
      inferenceProvider: 'DeepInfra',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('inference_provider: DeepInfra');
    await rm(runDir, { recursive: true, force: true });
  });

  it('omits inference_provider from response doc when not provided', async () => {
    runDir = await mkdtemp(join(tmpdir(), 'kb-capture-noprov-'));
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-0008', title: 'No provenance test', mode: 'implement' },
      delivery: { status: 'no_changes' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).not.toContain('inference_provider');
    await rm(runDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// delivery.ts — attribute source, stage -> check -> land.
//
// Every fixture below is a throwaway git repo under a temp dir, and every
// assertion reads a git object or a parser result — never a
// self-report. No destructive command is ever run (the repo standing rule).
// ---------------------------------------------------------------------------

interface GitFixture {
  motherRepo: string;
  cloneRepo: string;
  baseSha: string;
}

async function initGitRepo(dir: string): Promise<void> {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
}

function gitOut(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir }).toString();
}

async function commitAll(dir: string, message: string): Promise<string> {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', message], { cwd: dir });
  return gitOut(dir, ['rev-parse', 'HEAD']).trim();
}

/** A mother repo at one commit plus a plain clone of it (the stage/land clone). */
async function makeGitFixture(setup?: (motherRepo: string) => Promise<void>): Promise<GitFixture> {
  const motherRepo = await createTempDir('kb-delivery-fixture-mother-');
  await initGitRepo(motherRepo);
  await writeFile(join(motherRepo, 'README.md'), 'fixture repo\n', 'utf8');
  if (setup) await setup(motherRepo);
  const baseSha = await commitAll(motherRepo, 'base');
  const cloneRepo = await createTempDir('kb-delivery-fixture-clone-');
  await rm(cloneRepo, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', motherRepo, cloneRepo]);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneRepo });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: cloneRepo });
  return { motherRepo, cloneRepo, baseSha };
}

async function cleanGitFixture(fixture: GitFixture): Promise<void> {
  await rm(fixture.motherRepo, { recursive: true, force: true });
  await rm(fixture.cloneRepo, { recursive: true, force: true });
}

async function runStage(
  fixture: GitFixture,
  opts: {
    writeScope?: string[];
    skeletonPaths?: string[];
    secretValues?: SecretValue[];
    scanCapBytes?: number;
    attrSha?: string;
  } = {},
): Promise<Awaited<ReturnType<typeof runStageScript>>> {
  return runStageScript({
    clonePath: fixture.cloneRepo,
    baseSha: fixture.baseSha,
    attrSha: opts.attrSha ?? fixture.baseSha,
    writeScope: opts.writeScope ?? [],
    skeletonPaths: opts.skeletonPaths,
    secretValues: opts.secretValues,
    scanCapBytes: opts.scanCapBytes,
  });
}

/** Run the real stage script into a caller-owned stage dir, so listing files can be inspected. */
async function runStageRaw(
  fixture: GitFixture,
  opts: {
    writeScope?: string[];
    skeletonPaths?: string[];
    attrSha?: string;
    env?: Record<string, string>;
  } = {},
): Promise<{ exitCode: number; stdout: string; stageDir: string; cleanup: () => Promise<void> }> {
  const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
  const script = buildStageScript({
    clonePath: fixture.cloneRepo,
    baseSha: fixture.baseSha,
    attrSha: opts.attrSha ?? fixture.baseSha,
    stageDir,
    writeScope: opts.writeScope ?? [],
    skeletonPaths: opts.skeletonPaths,
  });
  const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 120_000, env: opts.env });
  if (!res.ok) throw new Error(res.message);
  return {
    exitCode: res.data.exitCode,
    stdout: res.data.stdout,
    stageDir,
    cleanup: () => rm(stageDir, { recursive: true, force: true }),
  };
}

const ZERO_SHA = '0'.repeat(40);

/** One `diff-tree --raw -z` record (`:<oldmode> <newmode> <oldsha> <newsha> <status>\0<path>\0`). */
function rawRecord(oldMode: string, newMode: string, status: string, path: string): Buffer {
  return Buffer.concat([
    Buffer.from(`:${oldMode} ${newMode} ${ZERO_SHA} ${ZERO_SHA} ${status}`),
    Buffer.from([0]),
    Buffer.from(path, 'utf8'),
    Buffer.from([0]),
  ]);
}

function nulList(paths: string[]): Buffer {
  return Buffer.concat(paths.flatMap((path) => [Buffer.from(path, 'utf8'), Buffer.from([0])]));
}

function fakeStage(overrides: Partial<StageResult> = {}): StageResult {
  return {
    tree: 'a'.repeat(40),
    noDelta: false,
    changedFiles: [],
    gitlinkPaths: [],
    ignoredFiles: [],
    blobs: [],
    secretNames: [],
    ...overrides,
  };
}

describe('delivery.ts — checkWriteScope compares changed paths exactly', () => {
  it('refuses a tracked file literally named `src\\x` under a `src/` scope', () => {
    const result = checkWriteScope(['src\\x'], ['src/']);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.offendingPaths).toEqual(['src\\x']);
  });

  it('still normalizes a scope ENTRY declared with a backslash', () => {
    const result = checkWriteScope(['src/x.ts'], ['src\\']);
    expect(result.ok).toBe(true);
  });

  it('does not let `src\\x` masquerade as `src/x`', () => {
    expect(checkWriteScope(['src\\x'], ['src/']).ok).toBe(false);
    expect(checkWriteScope(['src/x'], ['src/']).ok).toBe(true);
  });
});

describe('delivery.ts — classifyStage owns the one check order', () => {
  it('returns no_delta first, before any gitlink or scope path is considered', () => {
    const stage = fakeStage({ noDelta: true, gitlinkPaths: ['sub'], changedFiles: ['lib/x.ts'] });
    expect(classifyStage(stage, ['src/'])).toEqual({ kind: 'no_delta' });
  });

  it('returns gitlink before the write-scope check, naming every gitlink path', () => {
    const stage = fakeStage({ gitlinkPaths: ['sub', 'src/embed'], changedFiles: ['src/ok.ts'] });
    expect(classifyStage(stage, ['src/', 'sub/'])).toEqual({ kind: 'gitlink', offendingPaths: ['sub', 'src/embed'] });
  });

  it('returns out_of_scope for a non-gitlink path outside write_scope', () => {
    const stage = fakeStage({ changedFiles: ['src/ok.ts', 'lib/bad.ts'] });
    expect(classifyStage(stage, ['src/'])).toEqual({ kind: 'out_of_scope', offendingPaths: ['lib/bad.ts'] });
  });

  it('returns secret_in_diff only after every path is in scope', () => {
    const stage = fakeStage({ changedFiles: ['src/ok.ts'], secretNames: ['API_TOKEN'] });
    expect(classifyStage(stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
  });

  it('returns clean for an in-scope, secret-free, non-gitlink delta', () => {
    expect(classifyStage(fakeStage({ changedFiles: ['src/ok.ts'] }), ['src/'])).toEqual({ kind: 'clean' });
  });
});

describe('delivery.ts — parseStageOutput strict grammar', () => {
  const tree = 'f'.repeat(40);

  async function parseWith(raw: Buffer, ignored: Buffer, stdout: string) {
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    await writeFile(join(stageDir, STAGE_RAW_LISTING_FILENAME), raw);
    await writeFile(join(stageDir, STAGE_IGNORED_FILENAME), ignored);
    try {
      return await parseStageOutput(
        stdout,
        join(stageDir, STAGE_RAW_LISTING_FILENAME),
        join(stageDir, STAGE_IGNORED_FILENAME),
      );
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  }

  it('parses TREE plus the NUL-delimited raw and ignored listings', async () => {
    const result = await parseWith(
      rawRecord('100644', '100644', 'M', 'src/a.ts'),
      nulList(['src/scratch.txt']),
      `TREE ${tree}\n`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stage.tree).toBe(tree);
    expect(result.stage.noDelta).toBe(false);
    expect(result.stage.changedFiles).toEqual(['src/a.ts']);
    expect(result.stage.gitlinkPaths).toEqual([]);
    expect(result.stage.ignoredFiles).toEqual(['src/scratch.txt']);
  });

  it('records NO_DELTA and both gitlink modes', async () => {
    const result = await parseWith(
      Buffer.concat([
        rawRecord('160000', '160000', 'M', 'sub'),
        rawRecord('100644', '160000', 'T', 'src/linked'),
      ]),
      Buffer.alloc(0),
      `TREE ${tree}\nNO_DELTA\n`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.stage.noDelta).toBe(true);
    expect(result.stage.gitlinkPaths).toEqual(['sub', 'src/linked']);
  });

  it('rejects a legacy secret-hit line as outside the grammar', async () => {
    const legacyLine = `${['SECRET', 'HIT'].join('_')}=API_TOKEN`;
    const result = await parseWith(Buffer.alloc(0), Buffer.alloc(0), `TREE ${tree}\n${legacyLine}\n`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('outside its grammar');
  });

  it('rejects a missing or duplicated TREE line', async () => {
    expect((await parseWith(Buffer.alloc(0), Buffer.alloc(0), 'NO_DELTA\n')).ok).toBe(false);
    expect((await parseWith(Buffer.alloc(0), Buffer.alloc(0), `TREE ${tree}\nTREE ${tree}\n`)).ok).toBe(false);
  });

  it('rejects any line outside the grammar', async () => {
    expect((await parseWith(Buffer.alloc(0), Buffer.alloc(0), `TREE ${tree}\nhello\n`)).ok).toBe(false);
    expect((await parseWith(Buffer.alloc(0), Buffer.alloc(0), `TREE ${tree}\nNO_DELTA\nNO_DELTA\n`)).ok).toBe(false);
  });

  it('rejects a missing listing file', async () => {
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    try {
      await writeFile(join(stageDir, STAGE_IGNORED_FILENAME), Buffer.alloc(0));
      const result = await parseStageOutput(
        `TREE ${tree}\n`,
        join(stageDir, STAGE_RAW_LISTING_FILENAME),
        join(stageDir, STAGE_IGNORED_FILENAME),
      );
      expect(result.ok).toBe(false);
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  });

  it('rejects a truncated (not NUL-terminated) listing', async () => {
    const result = await parseWith(Buffer.from('not terminated'), Buffer.alloc(0), `TREE ${tree}\n`);
    expect(result.ok).toBe(false);
  });

  it('rejects an incomplete record (odd NUL-part count) and a malformed header', async () => {
    const incomplete = await parseWith(Buffer.from(':100644 100644 0 0 M\u0000src/a.ts'), Buffer.alloc(0), `TREE ${tree}\n`);
    expect(incomplete.ok).toBe(false);
    const malformed = await parseWith(rawRecord('100644', '100644', 'M', 'src/a.ts').subarray(1), Buffer.alloc(0), `TREE ${tree}\n`);
    // subarray(1) still has a valid trailing NUL pair? It starts mid-header, so the header fails the regex.
    expect(malformed.ok).toBe(false);
  });

  it('rejects a path that is not valid UTF-8', async () => {
    const badPath = Buffer.from([0xff, 0xfe]);
    const raw = Buffer.concat([
      Buffer.from(`:100644 100644 ${ZERO_SHA} ${ZERO_SHA} M`),
      Buffer.from([0]),
      badPath,
      Buffer.from([0]),
    ]);
    const result = await parseWith(raw, Buffer.alloc(0), `TREE ${tree}\n`);
    expect(result.ok).toBe(false);
  });

  it('rejects an over-cap listing before reading it (sparse file)', async () => {
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    try {
      const handle = await open(join(stageDir, STAGE_RAW_LISTING_FILENAME), 'w');
      await handle.truncate(MAX_BUFFER_BYTES + 1);
      await handle.close();
      await writeFile(join(stageDir, STAGE_IGNORED_FILENAME), Buffer.alloc(0));
      const result = await parseStageOutput(
        `TREE ${tree}\n`,
        join(stageDir, STAGE_RAW_LISTING_FILENAME),
        join(stageDir, STAGE_IGNORED_FILENAME),
      );
      expect(result.ok).toBe(false);
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  });
});

describe('delivery.ts — parseLandOutput one-line grammar', () => {
  it('parses DELIVERED, IDEMPOTENT, and CONFLICT', () => {
    const sha = 'a'.repeat(40);
    expect(parseLandOutput(`DELIVERED:${sha}\n`)).toEqual({ ok: true, outcome: { status: 'delivered', commitSha: sha } });
    expect(parseLandOutput('IDEMPOTENT\n')).toEqual({ ok: true, outcome: { status: 'idempotent' } });
    expect(parseLandOutput(`CONFLICT:${sha}\n`)).toEqual({ ok: true, outcome: { status: 'conflict', existingTree: sha } });
  });

  it('rejects an extra line, an unknown token, or a malformed sha', () => {
    expect(parseLandOutput(`DELIVERED:${'a'.repeat(40)}\nIDEMPOTENT\n`).ok).toBe(false);
    expect(parseLandOutput('DONE\n').ok).toBe(false);
    expect(parseLandOutput('DELIVERED:zzzz\n').ok).toBe(false);
    expect(parseLandOutput('').ok).toBe(false);
  });
});

describe('delivery.ts — exported shared constants', () => {
  it('re-exports the one MAX_BUFFER_BYTES ceiling and the one ENV_NAME pattern', () => {
    expect(MAX_BUFFER_BYTES).toBe(64 * 1024 * 1024);
    expect(ENV_NAME.test('API_TOKEN')).toBe(true);
    expect(ENV_NAME.test('1BAD')).toBe(false);
    expect(STAGE_TEMP_PREFIX).toBe('kb-stage-');
  });
});

describe('delivery.ts — stage reads attributes from ATTR_SHA', () => {
  it('never lets a worker .gitattributes select a host filter, and keeps the raw staged bytes', async () => {
    const fixture = await makeGitFixture();
    const markerDir = await createTempDir('kb-delivery-fixture-marker-');
    const marker = join(markerDir, 'filter-ran');
    try {
      await writeFile(join(fixture.cloneRepo, '.gitattributes'), '* filter=evil\n', 'utf8');
      await writeFile(join(fixture.cloneRepo, 'payload.txt'), 'raw-bytes-must-survive\n', 'utf8');
      const env = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'filter.evil.clean',
        GIT_CONFIG_VALUE_0: `touch '${marker}'`,
      };

      // Control (rule 28: prove the check bites): without --attr-source the
      // worktree `.gitattributes` selects the host-defined driver, so the
      // clean command runs. The untrusted repo config makes the driver real.
      const control = await execBash({
        scriptContent: `set -euo pipefail
cd '${fixture.cloneRepo}'
IDX=$(mktemp)
export GIT_INDEX_FILE="$IDX"
git read-tree '${fixture.baseSha}'
git add -A
rm -f "$IDX"
`,
        timeoutMs: 120_000,
        env,
      });
      expect(control.ok).toBe(true);
      expect((await stat(marker)).isFile()).toBe(true);

      await rm(marker, { force: true });
      const raw = await runStageRaw(fixture, { env });
      try {
        expect(raw.exitCode).toBe(0);
        const parsed = await parseStageOutput(
          raw.stdout,
          join(raw.stageDir, STAGE_RAW_LISTING_FILENAME),
          join(raw.stageDir, STAGE_IGNORED_FILENAME),
        );
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(await stat(marker).then(() => true, () => false)).toBe(false);
        const blob = execFileSync('git', ['cat-file', '-p', `${parsed.stage.tree}:payload.txt`], { cwd: fixture.cloneRepo });
        expect(blob.toString()).toBe('raw-bytes-must-survive\n');
      } finally {
        await raw.cleanup();
      }
    } finally {
      await cleanGitFixture(fixture);
      await rm(markerDir, { recursive: true, force: true });
    }
  });

  it('pins attributes to mother HEAD, not a chained base_ref that carries a filter', async () => {
    const fixture = await makeGitFixture();
    const markerDir = await createTempDir('kb-delivery-fixture-chain-marker-');
    const marker = join(markerDir, 'filter-ran');
    const cloneRepo = await createTempDir('kb-delivery-fixture-chain-clone-');
    await rm(cloneRepo, { recursive: true, force: true });
    try {
      // A `dispatch/` branch carries a worker-written filter; mother HEAD does not.
      execFileSync('git', ['checkout', '-q', '-b', 'dispatch/HO-CHAIN', fixture.baseSha], { cwd: fixture.motherRepo });
      await writeFile(join(fixture.motherRepo, '.gitattributes'), '* filter=evil\n', 'utf8');
      const branchSha = await commitAll(fixture.motherRepo, 'chained base carries filter');
      execFileSync('git', ['checkout', '-q', '--detach', fixture.baseSha], { cwd: fixture.motherRepo });
      const motherHead = gitOut(fixture.motherRepo, ['rev-parse', 'HEAD']).trim();
      expect(motherHead).toBe(fixture.baseSha);
      expect(branchSha).not.toBe(motherHead);

      // The chained clone checks out base_ref, so the filter is in the worktree.
      execFileSync('git', ['clone', '-q', fixture.motherRepo, cloneRepo]);
      execFileSync('git', ['checkout', '-q', branchSha], { cwd: cloneRepo });
      await writeFile(join(cloneRepo, 'payload.txt'), 'raw-bytes-must-survive\n', 'utf8');

      const env = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'filter.evil.clean',
        GIT_CONFIG_VALUE_0: `touch '${marker}'`,
      };
      const chained: GitFixture = { motherRepo: fixture.motherRepo, cloneRepo, baseSha: branchSha };

      // Control: `--attr-source=<BASE_SHA>` (the branch) selects the filter.
      const control = await execBash({
        scriptContent: `set -euo pipefail
cd '${cloneRepo}'
IDX=$(mktemp)
export GIT_INDEX_FILE="$IDX"
git read-tree '${branchSha}'
git --attr-source=${branchSha} add -A
rm -f "$IDX"
`,
        timeoutMs: 120_000,
        env,
      });
      expect(control.ok).toBe(true);
      expect((await stat(marker)).isFile()).toBe(true);
      await rm(marker, { force: true });

      // Real: ATTR_SHA is mother HEAD, so the branch's filter is inert.
      const raw = await runStageRaw(chained, { attrSha: motherHead, env });
      try {
        expect(raw.exitCode).toBe(0);
        const parsed = await parseStageOutput(
          raw.stdout,
          join(raw.stageDir, STAGE_RAW_LISTING_FILENAME),
          join(raw.stageDir, STAGE_IGNORED_FILENAME),
        );
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(await stat(marker).then(() => true, () => false)).toBe(false);
        const blob = execFileSync('git', ['cat-file', '-p', `${parsed.stage.tree}:payload.txt`], { cwd: cloneRepo });
        expect(blob.toString()).toBe('raw-bytes-must-survive\n');
      } finally {
        await raw.cleanup();
      }
    } finally {
      await cleanGitFixture(fixture);
      await rm(cloneRepo, { recursive: true, force: true });
      await rm(markerDir, { recursive: true, force: true });
    }
  });

  it('refuses a swapped gitlink inside an in-scope submodule, and runs no nested-repo config', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'sub'), { recursive: true });
      await initGitRepo(join(motherRepo, 'sub'));
      await writeFile(join(motherRepo, 'sub', 'f.txt'), 'sub content\n', 'utf8');
      await commitAll(join(motherRepo, 'sub'), 'sub base');
    });
    const markerDir = await createTempDir('kb-delivery-fixture-gitlink-marker-');
    const fsmonitorMarker = join(markerDir, 'fsmonitor-ran');
    const filterMarker = join(markerDir, 'filter-ran');
    try {
      const subDir = join(fixture.cloneRepo, 'sub');
      await initGitRepo(subDir);
      await writeFile(join(subDir, 'g.txt'), 'swapped\n', 'utf8');
      await commitAll(subDir, 'sub swap');
      // The hostile config is written AFTER the setup commit. Otherwise the
      // setup's own `git add` would run it and the test would measure itself.
      execFileSync('git', ['config', 'core.fsmonitor', `touch '${fsmonitorMarker}'`], { cwd: subDir });
      execFileSync('git', ['config', 'filter.evil.clean', `touch '${filterMarker}'`], { cwd: subDir });

      // Scope is `sub/`, so only the gitlink refusal can stop this tree.
      const run = await runStage(fixture, { writeScope: ['sub/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.gitlinkPaths).toContain('sub');
      expect(classifyStage(run.stage, ['sub/'])).toEqual({ kind: 'gitlink', offendingPaths: ['sub'] });
      expect(await stat(fsmonitorMarker).then(() => true, () => false)).toBe(false);
      expect(await stat(filterMarker).then(() => true, () => false)).toBe(false);
    } finally {
      await cleanGitFixture(fixture);
      await rm(markerDir, { recursive: true, force: true });
    }
  });

  it('refuses a newly added in-scope embedded repo with a commit as a gitlink', async () => {
    const fixture = await makeGitFixture();
    try {
      const embedDir = join(fixture.cloneRepo, 'src', 'embed');
      await mkdir(embedDir, { recursive: true });
      await initGitRepo(embedDir);
      await writeFile(join(embedDir, 'x.txt'), 'embedded\n', 'utf8');
      await commitAll(embedDir, 'embed');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.gitlinkPaths).toContain('src/embed');
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'gitlink', offendingPaths: ['src/embed'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('fails closed (non-zero, nothing lands) on an embedded repo with no commit', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src', 'embed'), { recursive: true });
      await initGitRepo(join(fixture.cloneRepo, 'src', 'embed'));

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.message).toContain('exited with code');
      // Nothing landed: the mother has no dispatch branch.
      expect(() => gitOut(fixture.motherRepo, ['rev-parse', '--verify', 'refs/heads/dispatch/HO-X'])).toThrow();
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('lists both ends of an in-scope rename, a deletion, an exec-bit change, and a symlink, all clean', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'src'), { recursive: true });
      await writeFile(join(motherRepo, 'src', 'keep.txt'), 'keep\n', 'utf8');
      await writeFile(join(motherRepo, 'src', 'gone.txt'), 'gone\n', 'utf8');
      await writeFile(join(motherRepo, 'src', 'exec.sh'), '#!/bin/sh\n', 'utf8');
      await writeFile(join(motherRepo, 'src', 'target.txt'), 'target\n', 'utf8');
    });
    try {
      await rename(join(fixture.cloneRepo, 'src', 'keep.txt'), join(fixture.cloneRepo, 'src', 'keep2.txt'));
      await rm(join(fixture.cloneRepo, 'src', 'gone.txt'));
      await chmod(join(fixture.cloneRepo, 'src', 'exec.sh'), 0o755);
      await symlink('target.txt', join(fixture.cloneRepo, 'src', 'link'));

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      for (const path of ['src/keep.txt', 'src/keep2.txt', 'src/gone.txt', 'src/exec.sh', 'src/link']) {
        expect(run.stage.changedFiles).toContain(path);
      }
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('refuses a tracked file literally named `src\\x` under a `src/` scope (real git)', async () => {
    const fixture = await makeGitFixture();
    try {
      await writeFile(join(fixture.cloneRepo, 'src\\x'), 'backslash\n', 'utf8');
      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toContain('src\\x');
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'out_of_scope', offendingPaths: ['src\\x'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('refuses a rename across the scope boundary, listing both ends and naming the outside one', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'outside'), { recursive: true });
      await writeFile(join(motherRepo, 'outside', 'moved.txt'), 'moved\n', 'utf8');
    });
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await rename(join(fixture.cloneRepo, 'outside', 'moved.txt'), join(fixture.cloneRepo, 'src', 'moved.txt'));

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toContain('outside/moved.txt');
      expect(run.stage.changedFiles).toContain('src/moved.txt');
      expect(classifyStage(run.stage, ['src/'])).toEqual({
        kind: 'out_of_scope',
        offendingPaths: ['outside/moved.txt'],
      });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('lists a worker write blocked by .gitignore in scope and returns no_delta', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'src'), { recursive: true });
      await writeFile(join(motherRepo, '.gitignore'), 'src/scratch/\n', 'utf8');
    });
    try {
      await mkdir(join(fixture.cloneRepo, 'src', 'scratch'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'scratch', 'x.txt'), 'ignored\n', 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.ignoredFiles).toContain('src/scratch/x.txt');
      expect(run.stage.noDelta).toBe(true);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'no_delta' });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('drops only the untouched step-9b skeletons and keeps a worker-written one', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await (await open(join(fixture.cloneRepo, 'src', 'skeleton.txt'), 'wx')).close();
      await (await open(join(fixture.cloneRepo, 'src', 'active.txt'), 'wx')).close();
      await writeFile(join(fixture.cloneRepo, 'src', 'active.txt'), 'written\n', 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        skeletonPaths: ['src/skeleton.txt', 'src/active.txt'],
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toEqual(['src/active.txt']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('returns no_delta for a stage with no worktree change', async () => {
    const fixture = await makeGitFixture();
    try {
      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.noDelta).toBe(true);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'no_delta' });
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('emits TREE before it fails on an unwritable raw listing', async () => {
    const fixture = await makeGitFixture();
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    try {
      await mkdir(join(stageDir, STAGE_RAW_LISTING_FILENAME), { recursive: true });
      const script = buildStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        stageDir,
        writeScope: [],
      });
      const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 120_000 });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.data.exitCode).not.toBe(0);
      expect(res.data.stdout).toContain('TREE ');
    } finally {
      await rm(stageDir, { recursive: true, force: true });
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('a stage script with a skeleton path whose skeleton listing file cannot be written exits non-zero', async () => {
    const fixture = await makeGitFixture();
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await (await open(join(fixture.cloneRepo, 'src', 'skeleton.txt'), 'wx')).close();
      await mkdir(join(stageDir, STAGE_SKELETON_LISTING_FILENAME), { recursive: true });
      const script = buildStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        stageDir,
        writeScope: ['src/'],
        skeletonPaths: ['src/skeleton.txt'],
      });
      const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 120_000 });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.data.exitCode).not.toBe(0);
    } finally {
      await rm(stageDir, { recursive: true, force: true });
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('a stage with no skeleton paths writes no skeleton listing file', async () => {
    const fixture = await makeGitFixture();
    try {
      await writeFile(join(fixture.cloneRepo, 'README.md'), 'changed\n', 'utf8');
      const run = await runStageRaw(fixture, { writeScope: ['README.md'] });
      try {
        expect(run.exitCode).toBe(0);
        await expect(stat(join(run.stageDir, STAGE_SKELETON_LISTING_FILENAME))).rejects.toThrow();
      } finally {
        await run.cleanup();
      }
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('stages a large tree with several skeleton paths (including adversarial ones) in well under the delivery-step limit', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await mkdir(join(fixture.cloneRepo, 'src', 'bulk'), { recursive: true });
      const bulkCount = 20_000;
      for (let i = 0; i < bulkCount; i += 1) {
        await writeFile(join(fixture.cloneRepo, 'src', 'bulk', `f${i}.txt`), `${i}\n`, 'utf8');
      }
      // Untouched skeletons (dropped): plain, non-ASCII, and glob-metacharacter paths.
      await (await open(join(fixture.cloneRepo, 'src', 'untouched.txt'), 'wx')).close();
      await (await open(join(fixture.cloneRepo, 'src', 'naïve file.txt'), 'wx')).close();
      await (await open(join(fixture.cloneRepo, 'src', '[x].txt'), 'wx')).close();
      // A skeleton the worker wrote into (kept).
      await writeFile(join(fixture.cloneRepo, 'src', 'active.txt'), 'written\n', 'utf8');
      // An empty file that is NOT a skeleton path, but whose name a naive glob
      // match on `[x].txt` could mistake for a match (kept).
      await (await open(join(fixture.cloneRepo, 'src', 'x.txt'), 'wx')).close();
      // A skeleton path the worker replaced with a directory (kept: the
      // directory's own file is a different path from the skeleton itself).
      await mkdir(join(fixture.cloneRepo, 'src', 'dir'), { recursive: true });
      await (await open(join(fixture.cloneRepo, 'src', 'dir', 'inner.txt'), 'wx')).close();

      const skeletonPaths = ['src/untouched.txt', 'src/naïve file.txt', 'src/[x].txt', 'src/active.txt', 'src/dir'];

      const start = Date.now();
      const run = await runStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        writeScope: ['src/'],
        skeletonPaths,
      });
      const elapsedMs = Date.now() - start;
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(elapsedMs).toBeLessThan(15_000);

      const changed = new Set(run.stage.changedFiles);
      for (let i = 0; i < bulkCount; i += 1) {
        expect(changed.has(`src/bulk/f${i}.txt`)).toBe(true);
      }
      expect(changed.has('src/active.txt')).toBe(true);
      expect(changed.has('src/x.txt')).toBe(true);
      expect(changed.has('src/dir/inner.txt')).toBe(true);
      expect(changed.has('src/untouched.txt')).toBe(false);
      expect(changed.has('src/naïve file.txt')).toBe(false);
      expect(changed.has('src/[x].txt')).toBe(false);
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

describe('delivery.ts — scanStagedBlobs reads the staged tree', () => {
  const value = 'EXAMPLE-NOT-A-REAL-SECRET-12345678901234';

  it('flags a granted value in a staged blob hidden by a base `binary` attribute', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await writeFile(join(motherRepo, '.gitattributes'), '*.bin binary\n', 'utf8');
    });
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'secret.bin'), `token=${value}\n`, 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a value in a file whose worktree `.gitattributes` marks it `-diff`', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      // A worktree attribute never reaches the pinned ATTR_SHA tree; the scan
      // reads the staged blob object directly, so the attribute is irrelevant.
      await writeFile(join(fixture.cloneRepo, 'src', '.gitattributes'), '*.bin -diff\n', 'utf8');
      await writeFile(join(fixture.cloneRepo, 'src', 'secret.bin'), `token=${value}\n`, 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a granted value in a change-named path', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', `${value}.txt`), 'plain\n', 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('returns no names and reads nothing for an empty value list', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'a.txt'), `token=${value}\n`, 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'], secretValues: [] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual([]);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a value in a modified file tracked in BASE_SHA', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'src'), { recursive: true });
      await writeFile(join(motherRepo, 'src', 'tracked.txt'), 'clean\n', 'utf8');
    });
    try {
      await writeFile(join(fixture.cloneRepo, 'src', 'tracked.txt'), `token=${value}\n`, 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a value in an untracked new file, and the raw stage script and stdout hold no form of it', async () => {
    const fixture = await makeGitFixture();
    const scriptDir = await createTempDir(STAGE_TEMP_PREFIX);
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'untracked.txt'), `token=${value}\n`, 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });

      // The generated stage script never carries the value: it reads blobs
      // host-side and pipes only object ids, so no form of the value reaches
      // bash or its stdout.
      const script = buildStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        stageDir: scriptDir,
        writeScope: ['src/'],
      });
      const raw = await runStageRaw(fixture, { writeScope: ['src/'] });
      try {
        for (const form of formsOf(value)) {
          expect(script.scriptContent).not.toContain(form);
          expect(raw.stdout).not.toContain(form);
        }
      } finally {
        await raw.cleanup();
      }
    } finally {
      await rm(scriptDir, { recursive: true, force: true });
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a symlink whose target string is the value', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await symlink(value, join(fixture.cloneRepo, 'src', 'link.txt'));

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags the base64 form of the value in a new file', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(
        join(fixture.cloneRepo, 'src', 'encoded.txt'),
        `${Buffer.from(value, 'utf8').toString('base64')}\n`,
        'utf8',
      );

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('flags a value in a file committed on a HEAD moved past BASE_SHA and still in the worktree', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'committed.txt'), `token=${value}\n`, 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: fixture.cloneRepo });
      execFileSync('git', ['commit', '-qm', 'move head'], { cwd: fixture.cloneRepo });

      // HEAD is past BASE_SHA, but the scanner reads the tree that would land
      // (BASE_SHA + the worktree delta), so the committed blob is still read.
      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual(['API_TOKEN']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'secret_in_diff', names: ['API_TOKEN'] });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('does not flag a file that held the value in BASE_SHA and is deleted', async () => {
    const fixture = await makeGitFixture(async (motherRepo) => {
      await mkdir(join(motherRepo, 'src'), { recursive: true });
      await writeFile(join(motherRepo, 'src', 'gone.txt'), `token=${value}\n`, 'utf8');
    });
    try {
      await rm(join(fixture.cloneRepo, 'src', 'gone.txt'));

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual([]);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('returns no names and classifies clean when the value is in no file', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'clean.txt'), 'nothing here\n', 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
      });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.secretNames).toEqual([]);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('returns ok with no names for an empty list against a clone that does not exist', async () => {
    // The empty list returns before any spawn, so the missing clone path is
    // never touched (a spawn would have failed).
    const result = await scanStagedBlobs({
      clonePath: join(tmpdir(), `kb-e2e-no-such-clone-${Date.now()}`),
      attrSha: 'f'.repeat(40),
      blobs: [{ path: 'src/x', mode: '100644', sha: 'f'.repeat(40) }],
      paths: ['src/x'],
      secretValues: [],
      timeoutMs: 120_000,
    });
    expect(result).toEqual({ ok: true, names: [] });
  });

  it('fails closed when the staged content exceeds the scan cap', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'big.txt'), 'x'.repeat(4096), 'utf8');

      const run = await runStage(fixture, {
        writeScope: ['src/'],
        secretValues: buildValues(['API_TOKEN', value]),
        scanCapBytes: 16,
      });
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.message).toContain('exceeded the scan cap');
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('fails closed when a requested blob is missing from the object store', async () => {
    const fixture = await makeGitFixture();
    try {
      const result = await scanStagedBlobs({
        clonePath: fixture.cloneRepo,
        attrSha: fixture.baseSha,
        blobs: [{ path: 'src/x', mode: '100644', sha: 'f'.repeat(40) }],
        paths: [],
        secretValues: buildValues(['API_TOKEN', value]),
        timeoutMs: 120_000,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.message).toContain('missing');
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

describe('delivery.ts — stage -> check -> land over one tree', () => {
  it('lands the checked TREE with base_sha as parent, then is idempotent, then reports a conflict', async () => {
    const fixture = await makeGitFixture();
    const handoffId = 'HO-S2A-LAND';
    const ref = `refs/heads/dispatch/${handoffId}`;
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'a.txt'), 'a\n', 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });

      const landScript = buildLandScript({
        clonePath: fixture.cloneRepo,
        motherRepoWsl: fixture.motherRepo,
        handoffId,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run.stage.tree,
        branch: `dispatch/${handoffId}`,
      });
      const first = await execBash({ scriptContent: landScript.scriptContent, timeoutMs: 120_000 });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.data.exitCode).toBe(0);
      const landed = parseLandOutput(first.data.stdout);
      expect(landed.ok).toBe(true);
      if (!landed.ok || landed.outcome.status !== 'delivered') return;

      // The shipped tree is exactly the checked tree, on exactly base_sha.
      expect(gitOut(fixture.motherRepo, ['rev-parse', ref]).trim()).toBe(landed.outcome.commitSha);
      expect(gitOut(fixture.motherRepo, ['rev-parse', `${ref}^{tree}`]).trim()).toBe(run.stage.tree);
      expect(gitOut(fixture.motherRepo, ['rev-parse', `${ref}^`]).trim()).toBe(fixture.baseSha);

      // Redelivery of the same tree is idempotent, not a second commit.
      const second = await execBash({ scriptContent: landScript.scriptContent, timeoutMs: 120_000 });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(parseLandOutput(second.data.stdout)).toEqual({ ok: true, outcome: { status: 'idempotent' } });

      // A different tree from the same base is a structured conflict that
      // never clobbers the existing branch.
      await writeFile(join(fixture.cloneRepo, 'src', 'b.txt'), 'b\n', 'utf8');
      const run2 = await runStage(fixture, { writeScope: ['src/'] });
      expect(run2.ok).toBe(true);
      if (!run2.ok) return;
      const conflictScript = buildLandScript({
        clonePath: fixture.cloneRepo,
        motherRepoWsl: fixture.motherRepo,
        handoffId,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run2.stage.tree,
        branch: `dispatch/${handoffId}`,
      });
      const third = await execBash({ scriptContent: conflictScript.scriptContent, timeoutMs: 120_000 });
      expect(third.ok).toBe(true);
      if (!third.ok) return;
      expect(parseLandOutput(third.data.stdout)).toEqual({
        ok: true,
        outcome: { status: 'conflict', existingTree: run.stage.tree },
      });
      expect(gitOut(fixture.motherRepo, ['rev-parse', ref]).trim()).toBe(landed.outcome.commitSha);
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('fails closed when the quarantine diff exceeds MAX_BUFFER_BYTES', async () => {
    const fixture = await makeGitFixture();
    try {
      await writeFile(join(fixture.cloneRepo, 'big.txt'), Buffer.alloc(MAX_BUFFER_BYTES + 1024 * 1024, 0x61));
      const run = await runStage(fixture, {});
      expect(run.ok).toBe(true);
      if (!run.ok) return;

      const script = buildQuarantineScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run.stage.tree,
      });
      const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 180_000 });
      // execBash loses stdout on an over-cap capture, so the pipeline's
      // writeQuarantineDiff maps this to DELIVERY_FAILED with no content named.
      expect(res.ok).toBe(false);
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 180_000);

  it('with branch and message set, lands on that ref with that commit subject instead of dispatch/<id>', async () => {
    const fixture = await makeGitFixture();
    const handoffId = 'HO-S2A-KEPTWORK';
    const workItemBranch = 'dispatch/WK-9002';
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'partial.ts'), 'partial\n', 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;

      const landScript = buildLandScript({
        clonePath: fixture.cloneRepo,
        motherRepoWsl: fixture.motherRepo,
        handoffId,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run.stage.tree,
        branch: workItemBranch,
        message: `unfinished: ${handoffId}`,
      });
      const exec = await execBash({ scriptContent: landScript.scriptContent, timeoutMs: 120_000 });
      expect(exec.ok).toBe(true);
      if (!exec.ok) return;
      expect(exec.data.exitCode).toBe(0);
      const landed = parseLandOutput(exec.data.stdout);
      expect(landed.ok).toBe(true);
      if (!landed.ok || landed.outcome.status !== 'delivered') return;

      // Lands on the given ref, not dispatch/<handoff id>, and with the given subject.
      expect(gitOut(fixture.motherRepo, ['rev-parse', `refs/heads/${workItemBranch}`]).trim()).toBe(landed.outcome.commitSha);
      expect(gitOut(fixture.motherRepo, ['log', '-1', '--format=%s', `refs/heads/${workItemBranch}`]).trim()).toBe(
        `unfinished: ${handoffId}`,
      );
      expect(() => gitOut(fixture.motherRepo, ['rev-parse', `refs/heads/dispatch/${handoffId}`])).toThrow();
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

describe('delivery.ts — describeExecStepFailure builds every delivery-step message', () => {
  it('renders the timeout and exit-code forms, with and without a suffix, with and without a period', () => {
    expect(describeExecStepFailure('Stage', 900_000, { timedOut: true, exitCode: 15 })).toBe(
      'Stage step timed out after 900 s.',
    );
    expect(
      describeExecStepFailure('Stage', 900_000, { timedOut: true, exitCode: 15 }, { suffix: 'in the staged-tree scan' }),
    ).toBe('Stage step timed out after 900 s in the staged-tree scan.');
    expect(describeExecStepFailure('Quarantine diff', 900_000, { timedOut: false, exitCode: 1 })).toBe(
      'Quarantine diff script exited with code 1.',
    );
    expect(describeExecStepFailure('Land', 900_000, { timedOut: false, exitCode: 3 })).toBe(
      'Land script exited with code 3.',
    );
    expect(
      describeExecStepFailure('Kept-work land', 900_000, { timedOut: false, exitCode: 2 }, { period: false }),
    ).toBe('Kept-work land script exited with code 2');
    expect(
      describeExecStepFailure('Kept-work land', 50, { timedOut: true, exitCode: 15 }, { period: false }),
    ).toBe('Kept-work land step timed out after 0.05 s');
  });
});

describe('delivery.ts — runStageScript carries the delivery-step wall-clock limit (DELIVERY_STEP_TIMEOUT_SECONDS)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the stage script under DELIVERY_STEP_TIMEOUT_SECONDS (900) by default', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'a.txt'), 'content\n', 'utf8');
      const seenTimeoutMs: Array<number | undefined> = [];
      const realExecBash = execDirectModule.execBash;
      vi.spyOn(execDirectModule, 'execBash').mockImplementation(async (bashOpts) => {
        seenTimeoutMs.push(bashOpts.timeoutMs);
        return realExecBash(bashOpts);
      });

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      expect(seenTimeoutMs).toEqual([DELIVERY_STEP_TIMEOUT_SECONDS * 1000]);
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('a stage script that exits 1 fails closed with "Stage script exited with code 1." (execBash spy)', async () => {
    const fixture = await makeGitFixture();
    try {
      vi.spyOn(execDirectModule, 'execBash').mockResolvedValue({
        ok: true,
        data: { exitCode: 1, stdout: '', stderr: '', timedOut: false },
      });

      const run = await runStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        writeScope: [],
      });
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.message).toBe('Stage script exited with code 1.');
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('a real stage script stopped by its own (overridden) limit fails closed with "Stage step timed out after <n> s."', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'a.txt'), 'content\n', 'utf8');

      const run = await runStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        writeScope: ['src/'],
        stepTimeoutMs: 1,
      });
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.message).toBe('Stage step timed out after 0.001 s.');
    } finally {
      await cleanGitFixture(fixture);
    }
  });

  it('a stage script that finishes with no time left for the scan fails closed with the scan message', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'src', 'a.txt'), 'content\n', 'utf8');

      // The stage script itself must run to completion (not be killed by the
      // tiny override below), so it is run through a real timeout generous
      // enough to finish; the tiny `stepTimeoutMs` is what `runStageScript`
      // uses for its own elapsed/remaining math and for the message.
      const realExecBash = execDirectModule.execBash;
      vi.spyOn(execDirectModule, 'execBash').mockImplementation(async (bashOpts) =>
        realExecBash({ ...bashOpts, timeoutMs: 60_000 }),
      );

      const run = await runStageScript({
        clonePath: fixture.cloneRepo,
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        writeScope: ['src/'],
        stepTimeoutMs: 1,
      });
      expect(run.ok).toBe(false);
      if (run.ok) return;
      expect(run.message).toBe('Stage step timed out after 0.001 s in the staged-tree scan.');
    } finally {
      await cleanGitFixture(fixture);
    }
  });
});

describe('delivery.ts — stage/land/quarantine script text', () => {
  const sha = 'a'.repeat(40);
  const attr = 'b'.repeat(40);

  it('runs every stage git call with --attr-source and the frozen -c values under set -euo pipefail', () => {
    const { scriptContent, scriptName } = buildStageScript({
      clonePath: '/tmp/run/clone',
      baseSha: sha,
      attrSha: attr,
      stageDir: '/tmp/run/stage',
      writeScope: ['src/'],
    });
    expect(scriptName).toBe('dispatch-stage.sh');
    // The attribute pin and the frozen config live in one quoted bash array,
    // so an untrusted sha can never be word-split or expanded.
    expect(scriptContent).toContain(`'--attr-source=${attr}'`);
    expect(scriptContent).toContain(
      "'-c' 'core.autocrlf=false' '-c' 'core.eol=lf' '-c' 'core.hooksPath=' '-c' 'core.fsmonitor='",
    );
    expect(scriptContent).toContain('set -euo pipefail');
    expect(scriptContent).not.toContain('|| true');
    expect(scriptContent).toContain('read-tree "$BASE_SHA"');
    expect(scriptContent).toContain('add -A');
    expect(scriptContent).toContain('write-tree');
    // TREE is printed before the raw listing redirect, so a failure after
    // TREE still leaves the check nothing to act on.
    expect(scriptContent.indexOf('echo "TREE $TREE"')).toBeLessThan(
      scriptContent.indexOf('> "$RAW_LISTING_FILE"'),
    );
    // The stage script never re-diffs: the value scan reads the staged tree
    // objects host-side instead (scanStagedBlobs).
    expect(scriptContent).not.toContain('diff --text');
    expect(scriptContent).not.toContain('DIFF_FILE');
  });

  it('lands with commit-tree, the pinned identity, and a one-line CAS push', () => {
    const { scriptContent, scriptName } = buildLandScript({
      clonePath: '/tmp/run/clone',
      motherRepoWsl: '/tmp/run/mother',
      handoffId: 'HO-0002',
      baseSha: sha,
      attrSha: attr,
      tree: sha,
      branch: 'dispatch/HO-0002',
    });
    expect(scriptName).toBe('dispatch-land.sh');
    expect(scriptContent).toContain(`'--attr-source=${attr}'`);
    expect(scriptContent).toContain('commit-tree "$TREE" -p "$BASE_SHA"');
    expect(scriptContent).toContain('rev-parse --verify "refs/heads/$BRANCH"');
    expect(scriptContent).toContain('push');
    expect(scriptContent).toContain('echo "DELIVERED:$COMMIT"');
    expect(scriptContent).toContain('echo "IDEMPOTENT"');
    expect(scriptContent).toContain('echo "CONFLICT:$EXISTING_TREE"');
    expect(scriptContent).toContain('GIT_COMMITTER_NAME="kb-dispatch"');
    expect(scriptContent).toContain('set -euo pipefail');
    expect(scriptContent).not.toContain('|| true');
  });

  it('quarantines with a tree-to-tree diff under the same attribute pin', () => {
    const { scriptContent, scriptName } = buildQuarantineScript({
      clonePath: '/tmp/run/clone',
      baseSha: sha,
      attrSha: attr,
      tree: sha,
    });
    expect(scriptName).toBe('dispatch-quarantine.sh');
    expect(scriptContent).toContain(`'--attr-source=${attr}'`);
    expect(scriptContent).toContain('diff --no-renames "$BASE_SHA" "$TREE"');
  });

  it('stages the ignored list with the unwidened write_scope pathspec only', () => {
    const { scriptContent } = buildStageScript({
      clonePath: '/tmp/run/clone',
      baseSha: sha,
      attrSha: attr,
      stageDir: '/tmp/run/stage',
      writeScope: ['src/', 'tests/one.ts'],
    });
    expect(scriptContent).toContain("ls-files -z --others -i --exclude-standard -- 'src/' 'tests/one.ts'");
  });
});

// ---------------------------------------------------------------------------
// delivery.ts — pinned delivery behaviors replayed against stage -> land.
//
// The retired enumerate/delivery scripts carried these behaviors; each one is
// stated here against the one stage -> check -> land path the pipeline now
// uses, so the retirement cannot quietly drop a guarantee.
// ---------------------------------------------------------------------------

describe('delivery.ts — stage keeps worker-created zero-byte files', () => {
  it('keeps a worker-created zero-byte file under a directory write_scope entry', async () => {
    const fixture = await makeGitFixture();
    try {
      // A directory write_scope entry only gets its directory pre-created, so
      // this path is never a skeleton candidate and must survive staging.
      await mkdir(join(fixture.cloneRepo, 'skills', 'ntfy-bridge'), { recursive: true });
      await writeFile(join(fixture.cloneRepo, 'skills', 'ntfy-bridge', 'poll-zero.jsonl'), '', 'utf8');

      const run = await runStage(fixture, { writeScope: ['skills/ntfy-bridge/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toContain('skills/ntfy-bridge/poll-zero.jsonl');
      expect(classifyStage(run.stage, ['skills/ntfy-bridge/'])).toEqual({ kind: 'clean' });

      const script = buildLandScript({
        clonePath: fixture.cloneRepo,
        motherRepoWsl: fixture.motherRepo,
        handoffId: 'HO-ZERO',
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run.stage.tree,
        branch: 'dispatch/HO-ZERO',
      });
      const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 120_000 });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const landed = parseLandOutput(res.data.stdout);
      expect(landed.ok && landed.outcome.status).toBe('delivered');
      const blob = execFileSync(
        'git',
        ['show', 'refs/heads/dispatch/HO-ZERO:skills/ntfy-bridge/poll-zero.jsonl'],
        { cwd: fixture.motherRepo },
      );
      expect(blob.toString()).toBe('');
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);

  it('keeps a pre-existing tracked file the worker truncated to empty', async () => {
    const fixture = await makeGitFixture(async (mother) => {
      await writeFile(join(mother, 'tracked-not-empty.txt'), 'pre-existing content\n', 'utf8');
    });
    try {
      await writeFile(join(fixture.cloneRepo, 'tracked-not-empty.txt'), '', 'utf8');

      const run = await runStage(fixture, { writeScope: ['tracked-not-empty.txt'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toEqual(['tracked-not-empty.txt']);
      expect(classifyStage(run.stage, ['tracked-not-empty.txt'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

describe('delivery.ts — a diff that deletes marker-looking lines still delivers the real path', () => {
  it('delivers a file whose diff removes UNTRACKED-START/END lines, naming exactly the real path', async () => {
    const fixture = await makeGitFixture(async (mother) => {
      await mkdir(join(mother, 'src'), { recursive: true });
      await writeFile(
        join(mother, 'src', 'markers.txt'),
        'keep\n---UNTRACKED-START---\nold\n---UNTRACKED-END---\nkeep2\n',
        'utf8',
      );
    });
    try {
      // The worker deletes both marker-looking lines, so the emitted diff (and
      // the raw listing) contains those strings. A marker-delimited parser
      // would corrupt its sections here; the NUL listing must not.
      await writeFile(join(fixture.cloneRepo, 'src', 'markers.txt'), 'keep\nkeep2\n', 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect(run.stage.changedFiles).toEqual(['src/markers.txt']);
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });

      const script = buildLandScript({
        clonePath: fixture.cloneRepo,
        motherRepoWsl: fixture.motherRepo,
        handoffId: 'HO-MARKER',
        baseSha: fixture.baseSha,
        attrSha: fixture.baseSha,
        tree: run.stage.tree,
        branch: 'dispatch/HO-MARKER',
      });
      const res = await execBash({ scriptContent: script.scriptContent, timeoutMs: 120_000 });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const landed = parseLandOutput(res.data.stdout);
      expect(landed.ok).toBe(true);
      if (!landed.ok) return;
      expect(landed.outcome.status).toBe('delivered');
      const blob = execFileSync(
        'git',
        ['show', 'refs/heads/dispatch/HO-MARKER:src/markers.txt'],
        { cwd: fixture.motherRepo },
      ).toString();
      expect(blob).toBe('keep\nkeep2\n');
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// delivery.ts — adversarial framing: a path (or listing) can carry bytes a
// naive line/marker parser would misread. The NUL framing must either carry
// the exact path through to a correct scope verdict or fail closed.
// ---------------------------------------------------------------------------

describe('delivery.ts — adversarial path framing on both sides of the scope boundary', () => {
  const tree = 'f'.repeat(40);

  async function parseOne(raw: Buffer, stdout: string) {
    const stageDir = await createTempDir(STAGE_TEMP_PREFIX);
    await writeFile(join(stageDir, STAGE_RAW_LISTING_FILENAME), raw);
    await writeFile(join(stageDir, STAGE_IGNORED_FILENAME), Buffer.alloc(0));
    try {
      return await parseStageOutput(
        stdout,
        join(stageDir, STAGE_RAW_LISTING_FILENAME),
        join(stageDir, STAGE_IGNORED_FILENAME),
      );
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  }

  const cases: Array<{ name: string; path: string; inScope: boolean }> = [
    { name: 'newline inside scope', path: 'src/a\nb.ts', inScope: true },
    { name: 'newline outside scope', path: 'lib/a\nb.ts', inScope: false },
    { name: 'tab inside scope', path: 'src/a\tb.ts', inScope: true },
    { name: 'tab outside scope', path: 'lib/a\tb.ts', inScope: false },
    { name: 'backslash inside scope', path: 'src/a\\b.ts', inScope: true },
    { name: 'backslash outside scope', path: 'lib/a\\b.ts', inScope: false },
    { name: 'TREE-looking path inside scope', path: `src/TREE ${tree}`, inScope: true },
    { name: 'TREE-looking path outside scope', path: `TREE ${tree}`, inScope: false },
    { name: 'NO_DELTA-looking path inside scope', path: 'src/NO_DELTA', inScope: true },
    { name: 'NO_DELTA-looking path outside scope', path: 'NO_DELTA', inScope: false },
  ];

  for (const c of cases) {
    it(`carries a ${c.name} through to the exact verdict`, async () => {
      const parsed = await parseOne(rawRecord('100644', '100644', 'A', c.path), `TREE ${tree}\n`);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.stage.changedFiles).toEqual([c.path]);
      if (c.inScope) {
        expect(classifyStage(parsed.stage, ['src/'])).toEqual({ kind: 'clean' });
      } else {
        const verdict = classifyStage(parsed.stage, ['src/']);
        expect(verdict.kind).toBe('out_of_scope');
        if (verdict.kind !== 'out_of_scope') return;
        expect(verdict.offendingPaths).toEqual([c.path]);
      }
    });
  }

  it('fails closed on an invalid-UTF-8 path on either side of the scope boundary, naming no content', async () => {
    for (const prefix of ['src/', 'lib/']) {
      const raw = Buffer.concat([
        Buffer.from(`:100644 100644 ${ZERO_SHA} ${ZERO_SHA} A`),
        Buffer.from([0]),
        Buffer.concat([Buffer.from(prefix, 'utf8'), Buffer.from([0xff, 0xfe])]),
        Buffer.from([0]),
      ]);
      const parsed = await parseOne(raw, `TREE ${tree}\n`);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.message).not.toContain(prefix);
      expect(parsed.message).not.toContain('\uFFFD');
    }
  });

  it('splits real newline and tab filenames out of the NUL raw listing (real git)', async () => {
    const fixture = await makeGitFixture();
    try {
      await mkdir(join(fixture.cloneRepo, 'src'), { recursive: true });
      const newlinePath = 'src/with\nnewline.txt';
      const tabPath = 'src/with\ttab.txt';
      await writeFile(join(fixture.cloneRepo, 'src', 'with\nnewline.txt'), 'nl\n', 'utf8');
      await writeFile(join(fixture.cloneRepo, 'src', 'with\ttab.txt'), 'tab\n', 'utf8');

      const run = await runStage(fixture, { writeScope: ['src/'] });
      expect(run.ok).toBe(true);
      if (!run.ok) return;
      expect([...run.stage.changedFiles].sort()).toEqual([newlinePath, tabPath].sort());
      expect(classifyStage(run.stage, ['src/'])).toEqual({ kind: 'clean' });
    } finally {
      await cleanGitFixture(fixture);
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// delivery.ts — no stage scratch survives any outcome. The temp index lives
// inside the stage dir `runStageScript` creates and removes, so neither the
// dir nor the old /tmp-rooted index file may remain under os.tmpdir().
// ---------------------------------------------------------------------------

describe('delivery.ts — stage scratch is removed on every outcome', () => {
  it('leaves no kb-stage- dir or dispatch-stage-idx. file under os.tmpdir()', async () => {
    // Isolate the listing from concurrent test files: point os.tmpdir() at a
    // fresh sandbox so a sibling worker's live stage dir cannot race this
    // before/after comparison.
    const sandbox = await mkdtemp(join(tmpdir(), 'kb-stage-scratch-sandbox-'));
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    try {
      const before = await readdir(sandbox);
      expect(before.filter((e) => e.startsWith(STAGE_TEMP_PREFIX) || e.startsWith('dispatch-stage-idx.'))).toEqual([]);

      const fixture = await makeGitFixture();
      try {
        await writeFile(join(fixture.cloneRepo, 'README.md'), 'fixture repo changed\n', 'utf8');

        // Success: a full stage -> parse -> cleanup round trip.
        const ok = await runStage(fixture, { writeScope: ['README.md'] });
        expect(ok.ok).toBe(true);

        // Failure: a stage that exits non-zero still cleans up its dir.
        const bad = await runStageScript({
          clonePath: fixture.cloneRepo,
          baseSha: ZERO_SHA,
          attrSha: fixture.baseSha,
          writeScope: ['README.md'],
        });
        expect(bad.ok).toBe(false);
      } finally {
        await cleanGitFixture(fixture);
      }

      const after = await readdir(sandbox);
      expect(after.filter((e) => e.startsWith(STAGE_TEMP_PREFIX))).toEqual([]);
      expect(after.filter((e) => e.startsWith('dispatch-stage-idx.'))).toEqual([]);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 120_000);
});
