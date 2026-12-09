/**
 * Host-local config (`host.json`): loader, pure coverage
 * computation, the `check-environment` host-config report, and
 * `initDispatch`'s write-once skeleton. Dispatch does not read `host.json`
 * yet; nothing here changes credential/model resolution.
 *
 * `tests/helpers/config-dir-isolation.ts` (vitest.config.ts setupFiles) sets
 * a fresh `XDG_CONFIG_HOME` before every test in this file, so every write
 * here lands under a temp dir, never the operator's real config.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  computeHostConfigCoverage,
  getHostConfigPath,
  loadHostConfig,
  type HostConfig,
} from '../packages/dispatch-core/src/host-config.js';
import { checkEnvironment } from '../packages/dispatch-core/src/environment.js';
import { initDispatch } from '../packages/dispatch-core/src/init-dispatch.js';
import type { BackendEntry } from '../packages/dispatch-core/src/repo-config.js';

async function hostConfigPathForCurrentEnv(): Promise<string> {
  const result = getHostConfigPath();
  if (!result.ok) throw new Error(`getHostConfigPath failed: ${result.message}`);
  return result.data;
}

async function writeHostConfigFile(content: string): Promise<string> {
  const path = await hostConfigPathForCurrentEnv();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
  return path;
}

function makeBackendEntry(overrides: Partial<BackendEntry> = {}): BackendEntry {
  return {
    family: 'pi',
    base_url: 'https://example.invalid',
    api_key_env: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// loadHostConfig / getHostConfigPath
// ---------------------------------------------------------------------------

describe('loadHostConfig', () => {
  it('loads a valid file and expands a leading ~/ via os.homedir()', async () => {
    const path = await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: { openrouter: { secrets_file: '~/x' } },
        profiles: { aws: { AWS_ACCESS_KEY_ID: '~/x' } },
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.backends['openrouter']?.secrets_file).toBe(join(homedir(), 'x'));
    expect(result.data.profiles['aws']?.['AWS_ACCESS_KEY_ID']).toBe(join(homedir(), 'x'));
    void path;
  });

  // --- The optional "mounts" table ---

  it('loads a valid mounts table, expanding a leading ~/', async () => {
    await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: {},
        profiles: {},
        mounts: {
          dataset: { path: '~/data/dataset', access: 'ro' },
          scratch: { path: '/mnt/scratch', access: 'rw' },
        },
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.mounts?.['dataset']).toEqual({ path: join(homedir(), 'data/dataset'), access: 'ro' });
    expect(result.data.mounts?.['scratch']).toEqual({ path: '/mnt/scratch', access: 'rw' });
  });

  it('leaves the mounts key ABSENT (not empty) when the file has none', async () => {
    await writeHostConfigFile(JSON.stringify({ schema_version: 1, backends: {}, profiles: {} }));

    const result = await loadHostConfig();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect('mounts' in result.data).toBe(false);
  });

  it('loads a mount named constructor as an OWN key of the mounts table', async () => {
    await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: {},
        profiles: {},
        mounts: { constructor: { path: '/mnt/ctor', access: 'ro' } },
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mounts = result.data.mounts;
    expect(mounts).toBeDefined();
    expect(Object.hasOwn(mounts ?? {}, 'constructor')).toBe(true);
    expect(mounts?.['constructor']).toEqual({ path: '/mnt/ctor', access: 'ro' });
  });

  it.each([
    ['an array instead of an object', [1, 2]],
    ['a string value for the mount', 'nope'],
  ])('refuses BAD_RECORD when mounts is %s', async (_label, value) => {
    await writeHostConfigFile(
      JSON.stringify({ schema_version: 1, backends: {}, profiles: {}, mounts: value }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('mounts');
  });

  it.each(['a.b', '-x', '_leading'])('refuses BAD_RECORD naming the invalid mount name %s', async (name) => {
    const path = await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: {},
        profiles: {},
        mounts: { [name]: { path: '/mnt/x', access: 'ro' } },
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
    expect(result.message).toContain(name);
  });

  it.each([
    ['an unknown key', { path: '/mnt/x', access: 'ro', mode: 'ro' }],
    ['a missing path', { access: 'ro' }],
    ['a missing access', { path: '/mnt/x' }],
    ['a non-string access', { path: '/mnt/x', access: true }],
    ['an access outside ro/rw', { path: '/mnt/x', access: 'write' }],
    ['a relative path', { path: 'rel/path', access: 'ro' }],
    ['a non-string path', { path: 5, access: 'ro' }],
  ])('refuses BAD_RECORD naming the mount and the key for %s', async (_label, entry) => {
    const path = await writeHostConfigFile(
      JSON.stringify({ schema_version: 1, backends: {}, profiles: {}, mounts: { data: entry } }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
    expect(result.message).toContain('data');
  });

  it.each(['~other/x', '$HOME/x', 'rel/x'])('refuses BAD_RECORD naming the host config path and the entry for %s', async (value) => {
    const path = await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: { openrouter: { secrets_file: value } },
        profiles: {},
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
    expect(result.message).toContain('openrouter');
    expect(result.message).toContain('secrets_file');
  });

  it('refuses BAD_RECORD on an unknown top-level key', async () => {
    const path = await writeHostConfigFile(
      JSON.stringify({ schema_version: 1, backends: {}, profiles: {}, extra: true }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
    expect(result.message).toContain('extra');
  });

  it('refuses BAD_RECORD on an unknown backend-entry key', async () => {
    const path = await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: { openrouter: { secrets_file: null, unexpected: 'x' } },
        profiles: {},
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
    expect(result.message).toContain('unexpected');
  });

  it('refuses BAD_RECORD on a bad variable name', async () => {
    await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: {},
        profiles: { aws: { '0BAD': '~/x' } },
      }),
    );

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('0BAD');
  });

  it('refuses BAD_RECORD naming the path on malformed JSON', async () => {
    const path = await writeHostConfigFile('{ not json');

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain(path);
  });

  it('refuses HOST_CONFIG_NOT_FOUND naming the path when absent', async () => {
    const path = await hostConfigPathForCurrentEnv();

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('HOST_CONFIG_NOT_FOUND');
    expect(result.message).toContain(path);
  });

  it('returns HOST_CONFIG_NOT_FOUND, never throws, when HOME and XDG_CONFIG_HOME are both unset', async () => {
    const originalHome = process.env['HOME'];
    const originalXdg = process.env['XDG_CONFIG_HOME'];
    delete process.env['HOME'];
    delete process.env['XDG_CONFIG_HOME'];
    try {
      const result = await loadHostConfig();
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('HOST_CONFIG_NOT_FOUND');
    } finally {
      if (originalHome !== undefined) process.env['HOME'] = originalHome; else delete process.env['HOME'];
      if (originalXdg !== undefined) process.env['XDG_CONFIG_HOME'] = originalXdg; else delete process.env['XDG_CONFIG_HOME'];
    }
  });
});

// ---------------------------------------------------------------------------
// computeHostConfigCoverage
// ---------------------------------------------------------------------------

describe('computeHostConfigCoverage', () => {
  const backends: Record<string, BackendEntry> = {
    openrouter: makeBackendEntry({ api_key_env: 'OPENROUTER_API_KEY' }),
    ollama: makeBackendEntry(),
  };
  const profiles: Record<string, string[]> = {
    aws: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'],
    hf: ['HF_TOKEN'],
  };

  it('reports one gap in each list for a partially covered host config', () => {
    const hostConfig: HostConfig = {
      schema_version: 1,
      backends: {
        ollama: { secrets_file: null },
        openrouter: { secrets_file: null }, // api_key_env set, host secrets_file null
      },
      profiles: {
        aws: { AWS_ACCESS_KEY_ID: '/secrets/aws.env' }, // missing AWS_SECRET_ACCESS_KEY
        // hf entirely absent
      },
    };

    const coverage = computeHostConfigCoverage(hostConfig, backends, profiles);
    expect(coverage.uncoveredBackends).toEqual([]);
    expect(coverage.backendsMissingSecretsFile).toEqual(['openrouter']);
    expect(coverage.uncoveredProfiles).toEqual(['aws.AWS_SECRET_ACCESS_KEY', 'hf']);
  });

  it('reports three empty lists for a fully covered host config', () => {
    const hostConfig: HostConfig = {
      schema_version: 1,
      backends: {
        openrouter: { secrets_file: '/secrets/openrouter.env' },
        ollama: { secrets_file: null },
      },
      profiles: {
        aws: { AWS_ACCESS_KEY_ID: '/secrets/aws.env', AWS_SECRET_ACCESS_KEY: '/secrets/aws.env' },
        hf: { HF_TOKEN: '/secrets/hf.env' },
      },
    };

    const coverage = computeHostConfigCoverage(hostConfig, backends, profiles);
    expect(coverage.uncoveredBackends).toEqual([]);
    expect(coverage.backendsMissingSecretsFile).toEqual([]);
    expect(coverage.uncoveredProfiles).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// checkEnvironment's hostConfig report
// ---------------------------------------------------------------------------

describe('checkEnvironment hostConfig report', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-dispatch-hostconfig-repo-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  async function writeRepoTables(): Promise<void> {
    const configDir = join(repoRoot, 'wiki', '.dispatch');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, 'backends.json'),
      JSON.stringify({
        openrouter: { family: 'pi', base_url: 'https://example.invalid', api_key_env: 'OPENROUTER_API_KEY' },
      }),
      'utf8',
    );
    await writeFile(
      join(configDir, 'profiles.json'),
      JSON.stringify({ schema_version: 1, aws: { inject: ['AWS_ACCESS_KEY_ID'] } }),
      'utf8',
    );
  }

  it('absent host config: exists false, path under the XDG_CONFIG_HOME temp dir, every backend/profile uncovered', async () => {
    await writeRepoTables();

    const result = await checkEnvironment(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const hc = result.data.hostConfig;
    expect(hc.exists).toBe(false);
    expect(hc.error).toBeNull();
    expect(hc.tablesError).toBeNull();
    expect(hc.path).not.toBeNull();
    expect(hc.path).toContain(process.env['XDG_CONFIG_HOME']);
    expect(hc.uncoveredBackends).toEqual(['openrouter']);
    expect(hc.uncoveredProfiles).toEqual(['aws']);
    expect(hc.missingSecretsFiles).toEqual([]);
  });

  it('invalid host config file: error is set and the call still returns ok', async () => {
    await writeRepoTables();
    await writeHostConfigFile('{ not json');

    const result = await checkEnvironment(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const hc = result.data.hostConfig;
    expect(hc.exists).toBe(true);
    expect(hc.error).toBeTruthy();
    expect(hc.uncoveredBackends).toEqual([]);
    expect(hc.uncoveredProfiles).toEqual([]);
  });

  it('valid host config: uncovered names reflect what the host config does not cover', async () => {
    await writeRepoTables();
    await writeHostConfigFile(
      JSON.stringify({ schema_version: 1, backends: {}, profiles: {} }),
    );

    const result = await checkEnvironment(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const hc = result.data.hostConfig;
    expect(hc.exists).toBe(true);
    expect(hc.error).toBeNull();
    expect(hc.uncoveredBackends).toEqual(['openrouter']);
    expect(hc.uncoveredProfiles).toEqual(['aws']);
  });

  it('a host config naming a secrets file that does not exist lists it in missingSecretsFiles', async () => {
    await writeRepoTables();
    const missingPath = join(repoRoot, 'nonexistent-secrets.env');
    await writeHostConfigFile(
      JSON.stringify({
        schema_version: 1,
        backends: { openrouter: { secrets_file: missingPath } },
        profiles: { aws: { AWS_ACCESS_KEY_ID: missingPath } },
      }),
    );

    const result = await checkEnvironment(repoRoot);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const hc = result.data.hostConfig;
    expect(hc.uncoveredBackends).toEqual([]);
    expect(hc.uncoveredProfiles).toEqual([]);
    expect(hc.missingSecretsFiles).toEqual([missingPath]);
  });
});

// ---------------------------------------------------------------------------
// initDispatch's write-once host config
// ---------------------------------------------------------------------------

describe('initDispatch host config', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-dispatch-hostconfig-init-'));
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it('writes the skeleton and reports created: true when absent', async () => {
    const result = await initDispatch({ dir: repoRoot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.hostConfig.created).toBe(true);
    const written = await readFile(result.data.hostConfig.path, 'utf8');
    expect(JSON.parse(written)).toEqual({ schema_version: 1, backends: {}, profiles: {} });
  });

  it('never touches an existing file, even an invalid one', async () => {
    const path = await writeHostConfigFile('{ not valid json');
    const before = await readFile(path, 'utf8');

    const result = await initDispatch({ dir: repoRoot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.hostConfig.created).toBe(false);
    expect(result.data.hostConfig.path).toBe(path);
    const after = await readFile(path, 'utf8');
    expect(after).toBe(before);
  });

  // Host-config cutover: backends.json no longer carries secrets_file, and the
  // README must never leak an operator home path.
  it('writes a README with no secrets_file in the backends example, no /home/ path anywhere, and a host.json example', async () => {
    const result = await initDispatch({ dir: repoRoot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const readmePath = join(repoRoot, 'wiki', '.dispatch', 'README.md');
    const readme = await readFile(readmePath, 'utf8');
    const backendsExample = readme.split('## Example backends.json')[1]?.split(/\n## /)[0] ?? '';
    expect(backendsExample).not.toContain('secrets_file');
    expect(readme).not.toContain('/home/');
    expect(readme).toContain('host.json');
  });
});

// ---------------------------------------------------------------------------
// Per-test XDG_CONFIG_HOME isolation
// ---------------------------------------------------------------------------

describe('XDG_CONFIG_HOME isolation across tests in one file', () => {
  let seenDir: string | undefined;

  it('first test: writes a host config under this test\'s XDG_CONFIG_HOME', async () => {
    const xdg = process.env['XDG_CONFIG_HOME'];
    expect(xdg).toBeTruthy();
    expect(xdg).toContain(tmpdir());
    seenDir = xdg;

    await writeHostConfigFile(JSON.stringify({ schema_version: 1, backends: {}, profiles: {} }));
    const path = await hostConfigPathForCurrentEnv();
    await expect(readFile(path, 'utf8')).resolves.toBeTruthy();
  });

  it('second test: sees a different XDG_CONFIG_HOME with no host.json', async () => {
    const xdg = process.env['XDG_CONFIG_HOME'];
    expect(xdg).toBeTruthy();
    expect(xdg).toContain(tmpdir());
    expect(xdg).not.toBe(seenDir);

    const result = await loadHostConfig();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('HOST_CONFIG_NOT_FOUND');
  });
});

