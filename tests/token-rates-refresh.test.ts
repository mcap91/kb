// scripts/refresh-token-rates.mjs — regenerates contract/token-rates.json whole from
// LiteLLM's raw model_prices_and_context_window.json. No network: every case here
// reads tests/fixtures/litellm-prices-excerpt.json via --from, and runs the script as
// a child process (the script is plain .mjs, outside the TS project, like every other
// scripts/*.mjs this repo tests — see tests/consumer-setup.test.ts's setup-test-kb.mjs
// tests for the same pattern).
import { describe, expect, it, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(__dirname, '..');
const FIXTURE_PATH = join(REPO_ROOT, 'tests', 'fixtures', 'litellm-prices-excerpt.json');
const FIXTURE_SHA256 = createHash('sha256').update(fs.readFileSync(FIXTURE_PATH)).digest('hex');
const A_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';

let tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tmpDirs = [];
});

// A fresh temp `<tmp>/kb/` whose own `scripts/refresh-token-rates.mjs` (a copy) resolves
// `contract/token-rates.json` and the default registry to paths entirely inside the
// temp root — never this checkout's real files (same pattern as setup-test-kb.mjs's
// own test in tests/consumer-setup.test.ts).
async function setupKbRoot(currentTable: Record<string, unknown>): Promise<{ kbRoot: string; scriptPath: string; tokenRatesPath: string }> {
  const tmp = await mkdtemp(join(tmpdir(), 'kb-token-rates-refresh-'));
  tmpDirs.push(tmp);
  const kbRoot = join(tmp, 'kb');
  const scriptDir = join(kbRoot, 'scripts');
  fs.mkdirSync(scriptDir, { recursive: true });
  const scriptPath = join(scriptDir, 'refresh-token-rates.mjs');
  fs.copyFileSync(join(REPO_ROOT, 'scripts', 'refresh-token-rates.mjs'), scriptPath);
  const contractDir = join(kbRoot, 'contract');
  fs.mkdirSync(contractDir, { recursive: true });
  const tokenRatesPath = join(contractDir, 'token-rates.json');
  fs.writeFileSync(tokenRatesPath, `${JSON.stringify(currentTable, null, 2)}\n`);
  return { kbRoot, scriptPath, tokenRatesPath };
}

function writeRegistry(kbRoot: string, models: Record<string, unknown>, backends: Record<string, unknown>): string {
  const dir = join(kbRoot, 'wiki', '.dispatch');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'models.json'), JSON.stringify(models, null, 2));
  fs.writeFileSync(join(dir, 'backends.json'), JSON.stringify(backends, null, 2));
  return dir;
}

function run(scriptPath: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [scriptPath, ...args], { encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('CLI: --help and missing --commit', () => {
  it('--help names the raw-file URL and every mode, and exits 0', async () => {
    const { scriptPath } = await setupKbRoot({});
    const { status, stdout } = run(scriptPath, ['--help']);
    expect(status).toBe(0);
    expect(stdout).toContain('https://raw.githubusercontent.com/BerriAI/litellm');
    expect(stdout).toContain('--check');
    expect(stdout).toContain('--from');
  });

  it('exits nonzero and writes nothing when --commit is missing', async () => {
    const { scriptPath, tokenRatesPath } = await setupKbRoot({ a: {} });
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stderr } = run(scriptPath, ['--from', FIXTURE_PATH]);
    expect(status).not.toBe(0);
    expect(stderr).toContain('--commit');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });
});

describe('CLI: a normal run converts the excerpt correctly, no refusal', () => {
  it('writes the regenerated table atomically, with the stamp first and sorted model rows after', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({ 'one-model': { input_per_1m: 1 } });
    const { status, stdout } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
    expect(status).toBe(0);
    expect(stdout).toContain('wrote contract/token-rates.json');

    const written = JSON.parse(fs.readFileSync(tokenRatesPath, 'utf8'));
    expect(Object.keys(written).slice(0, 6)).toEqual([
      '_source',
      '_upstream_commit',
      '_upstream_sha256',
      '_captured',
      '_model_count',
      '_notes',
    ]);
    expect(written._upstream_commit).toBe(A_COMMIT);
    expect(written._upstream_sha256).toBe(FIXTURE_SHA256);
    expect(written._captured).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(written._model_count).toBe(3);

    const modelKeys = Object.keys(written).filter((k) => !k.startsWith('_'));
    expect(modelKeys).toEqual(['claude-sonnet-5', 'gpt-6-sol', 'openrouter/deepseek/deepseek-v4-flash']);

    // One-hour writes present on the Claude row, absent on the OpenAI row (no
    // cache_creation_input_token_cost_above_1hr field upstream for gpt-6-sol).
    expect(written['claude-sonnet-5']).toEqual({
      input_per_1m: 2,
      output_per_1m: 10,
      cache_read_per_1m: 0.2,
      cache_write_per_1m: 2.5,
      cache_write_1h_per_1m: 4,
    });
    expect(written['gpt-6-sol']).toEqual({
      input_per_1m: 2,
      output_per_1m: 10,
      cache_read_per_1m: 0.2,
      cache_write_per_1m: 2.5,
    });
    // OpenRouter row: no cache-write field upstream, no float noise in the result
    // (2e-7 * 1e6 is 0.19999999999999998 unrounded; this is the clean 0.018/0.09/0.18).
    expect(written['openrouter/deepseek/deepseek-v4-flash']).toEqual({
      input_per_1m: 0.09,
      output_per_1m: 0.18,
      cache_read_per_1m: 0.018,
    });
    // sample_spec (litellm_provider is a documentation sentence, not a provider id)
    // never becomes a row, not even a zero-rate one.
    expect(written['sample_spec']).toBeUndefined();

    // Atomic write: no stray `.tmp-` file left in contract/.
    expect(fs.readdirSync(join(kbRoot, 'contract'))).toEqual(['token-rates.json']);
  });

  it('reports an absent registry and still succeeds (no refusal from that alone)', async () => {
    const { scriptPath } = await setupKbRoot({ 'one-model': {} });
    const { status, stdout } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
    expect(status).toBe(0);
    expect(stdout).toContain('no registry at');
  });
});

describe('CLI: refusals write nothing (no override flag)', () => {
  it('refuses on fewer model rows than the current table', async () => {
    const { scriptPath, tokenRatesPath } = await setupKbRoot({ m1: {}, m2: {}, m3: {}, m4: {} });
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stderr } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
    expect(status).not.toBe(0);
    expect(stderr).toContain('refusing');
    expect(stderr).toContain('current model rows: 4');
    expect(stderr).toContain('new model rows: 3');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });

  it('refuses on a lost registry-named key, naming it, and leaves two backends sharing a model_id each checked under their own rate_key_prefix', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({
      'claude-sonnet-5': {},
      'openrouter/qwen/not-upstream': {},
      'other/qwen/not-upstream': {},
    });
    writeRegistry(
      kbRoot,
      { m1: { model_id: 'qwen/not-upstream', available_on: ['openrouter-x', 'other-x'] } },
      { 'openrouter-x': { rate_key_prefix: 'openrouter/' }, 'other-x': { rate_key_prefix: 'other/' } },
    );
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stderr } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
    expect(status).not.toBe(0);
    expect(stderr).toContain('refusing');
    expect(stderr).toContain('openrouter/qwen/not-upstream');
    expect(stderr).toContain('other/qwen/not-upstream');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });

  it('a registry-named key absent from the current table already is never "dropped" (nothing to lose)', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({ 'claude-sonnet-5': {}, 'gpt-6-sol': {}, 'openrouter/deepseek/deepseek-v4-flash': {} });
    writeRegistry(
      kbRoot,
      { m1: { model_id: 'never-there', available_on: ['b1'] } },
      { b1: {} },
    );
    const { status, stdout } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
    expect(status).toBe(0);
    expect(stdout).toContain('wrote contract/token-rates.json');
  });
});

describe('CLI: --accept-lost (fix-up, operator ruling 2026-12-15 about 5:35 pm PST)', () => {
  it('accepts a named lost registry-named key: passes, prints it, and writes it sorted into _notes', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({
      'claude-sonnet-5': {},
      'openrouter/qwen/not-upstream': {},
    });
    writeRegistry(
      kbRoot,
      { m1: { model_id: 'qwen/not-upstream', available_on: ['openrouter-x'] } },
      { 'openrouter-x': { rate_key_prefix: 'openrouter/' } },
    );
    const { status, stdout } = run(scriptPath, [
      '--commit',
      A_COMMIT,
      '--from',
      FIXTURE_PATH,
      '--accept-lost',
      'openrouter/qwen/not-upstream',
    ]);
    expect(status).toBe(0);
    expect(stdout).toContain('accepted lost key');
    expect(stdout).toContain('openrouter/qwen/not-upstream');
    const written = JSON.parse(fs.readFileSync(tokenRatesPath, 'utf8'));
    expect(written._notes).toContain('openrouter/qwen/not-upstream');
  });

  it('every other lost registry-named key still refuses, writing nothing, even when one is accepted', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({
      'claude-sonnet-5': {},
      'openrouter/qwen/not-upstream': {},
      'other/qwen/not-upstream': {},
    });
    writeRegistry(
      kbRoot,
      { m1: { model_id: 'qwen/not-upstream', available_on: ['openrouter-x', 'other-x'] } },
      { 'openrouter-x': { rate_key_prefix: 'openrouter/' }, 'other-x': { rate_key_prefix: 'other/' } },
    );
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stderr } = run(scriptPath, [
      '--commit',
      A_COMMIT,
      '--from',
      FIXTURE_PATH,
      '--accept-lost',
      'openrouter/qwen/not-upstream',
    ]);
    expect(status).not.toBe(0);
    expect(stderr).toContain('refusing');
    expect(stderr).toContain('other/qwen/not-upstream');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });

  it('an --accept-lost key that is not lost is an error naming it, and writes nothing (no stale argument stays in a command)', async () => {
    const { scriptPath, tokenRatesPath } = await setupKbRoot({ 'one-model': { input_per_1m: 1 } });
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stderr } = run(scriptPath, [
      '--commit',
      A_COMMIT,
      '--from',
      FIXTURE_PATH,
      '--accept-lost',
      'openrouter/qwen/not-upstream',
    ]);
    expect(status).not.toBe(0);
    expect(stderr).toContain('not lost');
    expect(stderr).toContain('openrouter/qwen/not-upstream');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });
});

describe('CLI: --check writes nothing', () => {
  it('reports the sha256 and the registry-named rows that would change, and never touches the file', async () => {
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({
      _upstream_sha256: 'f'.repeat(64),
      'claude-sonnet-5': { input_per_1m: 999 },
    });
    writeRegistry(kbRoot, { m1: { model_id: 'claude-sonnet-5', available_on: ['claude-saas'] } }, { 'claude-saas': {} });
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stdout } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH, '--check']);
    expect(status).toBe(0);
    expect(stdout).toContain(`upstream sha256: ${FIXTURE_SHA256}`);
    expect(stdout).toContain("differs from the current table's _upstream_sha256");
    expect(stdout).toContain('claude-sonnet-5');
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });

  it('reports a matching sha256 as no upstream change', async () => {
    const { scriptPath, tokenRatesPath } = await setupKbRoot({ _upstream_sha256: FIXTURE_SHA256, 'one-model': {} });
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    const { status, stdout } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH, '--check']);
    expect(status).toBe(0);
    expect(stdout).toContain("matches the current table's _upstream_sha256");
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });
});

describe('CLI: write failure leaves the table untouched (no non-atomic fallback)', () => {
  it('fails and leaves the table byte-for-byte when contract/ is read-only, even though inputs would otherwise write', async () => {
    if (process.getuid?.() === 0) return;
    const { scriptPath, tokenRatesPath, kbRoot } = await setupKbRoot({ 'one-model': { input_per_1m: 1 } });
    const contractDir = join(kbRoot, 'contract');
    const before = fs.readFileSync(tokenRatesPath, 'utf8');
    fs.chmodSync(contractDir, 0o555);
    try {
      const { status, stderr } = run(scriptPath, ['--commit', A_COMMIT, '--from', FIXTURE_PATH]);
      expect(status).not.toBe(0);
      expect(stderr).toContain('EACCES');
    } finally {
      fs.chmodSync(contractDir, 0o755);
    }
    expect(fs.readFileSync(tokenRatesPath, 'utf8')).toBe(before);
  });
});
