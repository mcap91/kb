/**
 * PLN-0004 S3 Wave 2b — model-registry.ts registry/version/fingerprint tests.
 *
 * Covers the new S3 surfaces added to model-registry.ts: resolveModelFromConfig
 * (repo-local two-table resolution), checkHarnessVersion (S3 ruling 7 version
 * gate), and buildFingerprintFragment/parseFingerprintOutput (S3 ruling 8
 * backend fingerprint). Mirrors dispatch-v2-config.test.ts's temp-dir fixture
 * conventions — no personal/absolute paths in fixtures (WK-0043). The
 * preflight.ts PI_VERSION extension is covered alongside its existing
 * parsePreflightOutput tests in dispatch-v2-e2e.test.ts, not here.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resolveModelFromConfig,
  resolveModelByMode,
  resolveModelInferBackend,
  checkHarnessVersion,
  gatePiPresence,
  buildFingerprintFragment,
  parseFingerprintOutput,
  DEFAULT_MAX_TOKENS,
  PI_HARNESS_INFO,
  type ResolvedModel,
  type ModelEntry,
} from '../packages/dispatch-core/src/model-registry.js';
import { loadModelsTable } from '../packages/dispatch-core/src/repo-config.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';
import { getHostConfigPath } from '../packages/dispatch-core/src/host-config.js';
import { buildModelsJson } from '../packages/dispatch-core/src/adapters/pi.js';

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeDispatchConfig(dir: string, filename: string, content: string): Promise<void> {
  const configDir = join(dir, 'wiki', '.dispatch');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, filename), content, 'utf8');
}

function makeResolvedModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    family: 'pi' as const,
    slug: 'deepseek',
    backend: 'openrouter',
    modelId: 'deepseek/deepseek-v4-flash-0731',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    secretsFile: '/home/operator/.config/kb-dispatch/secrets.env',
    availableOn: ['openrouter'],
    contextWindow: 131072,
    maxTokens: DEFAULT_MAX_TOKENS,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// resolveModelFromConfig
// ---------------------------------------------------------------------------

describe('model-registry.ts — resolveModelFromConfig', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempDir('kb-model-registry-');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function seedTables(): Promise<void> {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({
        deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', notes: 'live-verified' },
        'qwen3:8b': { available_on: ['ollama'], model_id: 'qwen3:8b' },
      }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: 'OPENROUTER_API_KEY',
        },
        ollama: { family: 'pi', base_url: 'http://localhost:11434/v1', api_key_env: null },
      }),
    );
    await writeHostConfig({
      backends: { openrouter: '/home/operator/.config/kb-dispatch/secrets.env', ollama: null },
    });
  }

  it('resolves a slug + backend both present in their tables', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({
      slug: 'deepseek',
      backend: 'openrouter',
      family: 'pi',
      modelId: 'deepseek/deepseek-v4-flash-0731',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      secretsFile: '/home/operator/.config/kb-dispatch/secrets.env',
      availableOn: ['openrouter'],
      contextWindow: 131072,
      maxTokens: DEFAULT_MAX_TOKENS,
    });
  });

  it('threads request_params from backends.json to ResolvedModel.requestParams', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: 'OPENROUTER_API_KEY',
          request_params: { provider: { only: ['DeepInfra'], data_collection: 'deny' } },
        },
      }),
    );
    await writeHostConfig({ backends: { openrouter: '/home/operator/.config/kb-dispatch/secrets.env' } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.requestParams).toEqual({ provider: { only: ['DeepInfra'], data_collection: 'deny' } });
  });

  it('omits requestParams when request_params is absent from backends.json', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.requestParams).toBeUndefined();
  });

  it('fails with MODEL_NOT_FOUND listing available slugs when the slug is missing', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'nonexistent', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(result.message).toContain('nonexistent');
    expect(result.detail).toMatchObject({ available: expect.arrayContaining(['deepseek', 'qwen3:8b']) });
  });

  it('fails with MODEL_NOT_FOUND listing available backends when the backend is missing', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'deepseek', 'nonexistent-backend');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(result.message).toContain('nonexistent-backend');
    expect(result.detail).toMatchObject({ available: expect.arrayContaining(['openrouter', 'ollama']) });
  });

  it('resolves (does not refuse) on an available_on mismatch, warning instead', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({ ollama: { family: 'pi', base_url: 'http://localhost:11434/v1', api_key_env: null } }),
    );
    await writeHostConfig({ backends: { ollama: null } });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await resolveModelFromConfig(dir, 'deepseek', 'ollama');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.backend).toBe('ollama');
      expect(result.data.availableOn).toEqual(['openrouter']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('deepseek');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('fails with MODEL_NOT_FOUND when wiki/.dispatch/ is entirely absent (valid empty tables)', async () => {
    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
    expect(result.detail).toMatchObject({ available: [] });
  });

  // ---------------------------------------------------------------------
  // Host config cutover (WK-0252 slice b): the backend's secrets path and
  // reachability now come only from the host config.
  // ---------------------------------------------------------------------

  it('refuses HOST_CONFIG_NOT_FOUND naming the path when no host config exists', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } }),
    );
    // No writeHostConfig() call -- no host.json under this test's XDG_CONFIG_HOME.

    const pathResult = getHostConfigPath();
    if (!pathResult.ok) throw new Error(pathResult.message);

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('HOST_CONFIG_NOT_FOUND');
    expect(result.message).toContain(pathResult.data);
  });

  it('refuses BACKEND_NOT_CONFIGURED naming the backend and host config path when the backend is absent from the host config', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } }),
    );
    const hostConfigPath = await writeHostConfig({ backends: { 'some-other-backend': null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BACKEND_NOT_CONFIGURED');
    expect(result.message).toContain('openrouter');
    expect(result.message).toContain(hostConfigPath);
  });

  it('refuses BACKEND_NOT_CONFIGURED naming secrets_file and the host config path when api_key_env is set and the host entry has secrets_file: null', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: 'OPENROUTER_API_KEY' } }),
    );
    const hostConfigPath = await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BACKEND_NOT_CONFIGURED');
    expect(result.message).toContain('secrets_file');
    expect(result.message).toContain(hostConfigPath);
  });

  it('resolves secretsFile from the host config, already expanded, not from backends.json (which no longer carries it)', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.secretsFile).toBe('/home/operator/.config/kb-dispatch/secrets.env');
  });

  // WK-0205: per-model max_tokens (pi worker per-turn output budget).
  it('defaults maxTokens to DEFAULT_MAX_TOKENS when models.json omits max_tokens', async () => {
    await seedTables();

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.maxTokens).toBe(DEFAULT_MAX_TOKENS);
  });

  it('uses an explicit max_tokens from models.json on the resolved model', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: 4096 } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: null,
        },
      }),
    );
    await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.maxTokens).toBe(4096);
  });

  it('carries the resolved maxTokens into the pi models.json content written into the jail (WK-0205)', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: 4096 } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: null,
        },
      }),
    );
    await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const model = result.data;

    // Mirror pipeline.ts's pi branch ModelEntry mapping (S3 ruling 1): the
    // entry the jail's models.json content is built from, then materialized
    // at /tmp/.pi-agent/models.json via bwrapInjectedFiles.
    const piModelEntry: ModelEntry = {
      provider: model.backend,
      modelId: model.modelId,
      displayName: `${model.slug} (${model.backend})`,
      baseUrl: model.baseUrl as string,
      api: 'openai-completions',
      apiKeyEnv: model.apiKeyEnv,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const modelsJson = buildModelsJson(piModelEntry);
    expect(modelsJson.providers.openrouter.models[0]).toMatchObject({
      id: 'deepseek/deepseek-v4-flash-0731',
      maxTokens: 4096,
    });
  });

  it('refuses BAD_RECORD for a non-positive max_tokens, naming the model', async () => {
    for (const bad of [0, -100]) {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: bad } }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('deepseek');
      expect(result.message).toContain('max_tokens');
    }
  });

  it('refuses BAD_RECORD for a non-integer max_tokens (string or float), naming the model', async () => {
    for (const bad of ['32768', 1.5]) {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: bad } }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('deepseek');
      expect(result.message).toContain('max_tokens');
    }
  });

  it('refuses BAD_RECORD when max_tokens equals the resolved context window', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: 131072 } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: null,
        },
      }),
    );
    await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('max_tokens');
    expect((result.detail as { maxTokens: number; contextWindow: number })).toEqual({ maxTokens: 131072, contextWindow: 131072 });
  });

  it('refuses BAD_RECORD when max_tokens exceeds the resolved context window', async () => {
    await writeDispatchConfig(
      dir,
      'models.json',
      JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', max_tokens: 200000 } }),
    );
    await writeDispatchConfig(
      dir,
      'backends.json',
      JSON.stringify({
        openrouter: {
          family: 'pi',
          base_url: 'https://openrouter.ai/api/v1',
          api_key_env: null,
        },
      }),
    );
    await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelFromConfig(dir, 'deepseek', 'openrouter');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('max_tokens');
    expect((result.detail as { maxTokens: number; contextWindow: number }).maxTokens).toBe(200000);
  });
});

// ---------------------------------------------------------------------------
// resolveModelByMode (WK-0070)
// ---------------------------------------------------------------------------

describe('model-registry.ts — resolveModelByMode', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempDir('kb-model-registry-mode-');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves the single model+backend candidate matching use_for', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', use_for: ['implement'] },
      'gpt-5.6': { available_on: ['codex-saas'], model_id: 'gpt-5.6-terra', use_for: ['code_review'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
      'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
    }));
    await writeHostConfig({ backends: { openrouter: null, 'codex-saas': null } });

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.slug).toBe('deepseek');
    expect(result.data.backend).toBe('openrouter');
  });

  it('fails with NO_MODEL_DEFAULT when no model has a matching use_for', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      'gpt-5.6': { available_on: ['codex-saas'], model_id: 'gpt-5.6-terra', use_for: ['code_review'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      'codex-saas': { family: 'codex', base_url: null, api_key_env: null },
    }));

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('NO_MODEL_DEFAULT');
    expect(result.message).toContain('implement');
  });

  it('fails with AMBIGUOUS_MODEL_DEFAULT when two models both match use_for', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', use_for: ['implement'] },
      qwen: { available_on: ['ollama'], model_id: 'qwen3:8b', use_for: ['implement'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
      ollama: { family: 'pi', base_url: 'http://localhost:11434/v1', api_key_env: null },
    }));

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AMBIGUOUS_MODEL_DEFAULT');
  });

  it('fails with NO_MODEL_DEFAULT when the matching model’s backend is not in backends.json', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', use_for: ['implement'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      ollama: { family: 'pi', base_url: 'http://localhost:11434/v1', api_key_env: null },
    }));

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('NO_MODEL_DEFAULT');
  });

  it('fails with AMBIGUOUS_MODEL_DEFAULT when one model lists multiple valid backends', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter', 'ollama'], model_id: 'deepseek/deepseek-v4-flash-0731', use_for: ['implement'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
      ollama: { family: 'pi', base_url: 'http://localhost:11434/v1', api_key_env: null },
    }));

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AMBIGUOUS_MODEL_DEFAULT');
  });

  it('ignores a model with no use_for field (not a candidate, no error)', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      'claude-sonnet-5': { available_on: ['claude-saas'], model_id: 'claude-sonnet-5' },
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', use_for: ['implement'] },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
    }));
    await writeHostConfig({ backends: { 'claude-saas': null, openrouter: null } });

    const result = await resolveModelByMode(dir, 'implement');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.slug).toBe('deepseek');
  });
});

// ---------------------------------------------------------------------------
// resolveModelInferBackend (WK-0070 partial specification)
// ---------------------------------------------------------------------------

describe('model-registry.ts — resolveModelInferBackend', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempDir('kb-model-infer-backend-');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves to the single backend when model has exactly one available_on entry', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
    }));
    await writeHostConfig({ backends: { openrouter: null } });

    const result = await resolveModelInferBackend(dir, 'deepseek');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.slug).toBe('deepseek');
    expect(result.data.backend).toBe('openrouter');
  });

  it('fails with AMBIGUOUS_BACKEND when model has multiple available_on entries', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter', 'vllm-ec2'], model_id: 'deepseek/deepseek-v4-flash-0731' },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
      'vllm-ec2': { family: 'pi', base_url: 'http://ec2-host:8000/v1', api_key_env: null },
    }));

    const result = await resolveModelInferBackend(dir, 'deepseek');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AMBIGUOUS_BACKEND');
    expect((result.detail as { backends: string[] }).backends).toEqual(['openrouter', 'vllm-ec2']);
  });

  it('fails with MODEL_NOT_FOUND when model slug is not in models.json', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({
      openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
    }));

    const result = await resolveModelInferBackend(dir, 'nonexistent');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('MODEL_NOT_FOUND');
  });

  it('fails with AMBIGUOUS_BACKEND (not success) when model has zero available_on entries', async () => {
    await writeDispatchConfig(dir, 'models.json', JSON.stringify({
      deepseek: { available_on: [], model_id: 'deepseek/deepseek-v4-flash-0731' },
    }));
    await writeDispatchConfig(dir, 'backends.json', JSON.stringify({}));

    const result = await resolveModelInferBackend(dir, 'deepseek');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('AMBIGUOUS_BACKEND');
  });
});

// ---------------------------------------------------------------------------
// checkHarnessVersion
// ---------------------------------------------------------------------------

describe('model-registry.ts — checkHarnessVersion', () => {
  it('reports ok for a version within the tested range', () => {
    const result = checkHarnessVersion('0.85.1');
    expect(result.status).toBe('ok');
    expect(result.version).toBe('0.85.1');
  });

  it('refuses a version below knownGood, with the install command in the message', () => {
    const result = checkHarnessVersion('0.84.0');
    expect(result.status).toBe('refuse');
    expect(result.message).toContain(PI_HARNESS_INFO.installCmd);
  });

  it('warns (does not refuse) for a version above testedWith', () => {
    const result = checkHarnessVersion('0.86.0');
    expect(result.status).toBe('warn');
  });

  it('refuses an unparseable version string', () => {
    const result = checkHarnessVersion('not-a-version');
    expect(result.status).toBe('refuse');
    expect(result.message).toContain('not-a-version');
  });
});

// ---------------------------------------------------------------------------
// gatePiPresence
// ---------------------------------------------------------------------------

describe('model-registry.ts — gatePiPresence', () => {
  it('refuses a pi-family dispatch when pi is not installed, with the install command in the message', () => {
    const result = gatePiPresence('pi', undefined);
    expect(result).not.toBeNull();
    expect(result!.status).toBe('refuse');
    expect(result!.message).toContain(PI_HARNESS_INFO.installCmd);
  });

  it('passes through (null) for a pi-family dispatch when pi is installed', () => {
    expect(gatePiPresence('pi', '0.85.1')).toBeNull();
  });

  it('passes through (null) for a claude-family dispatch with pi not installed', () => {
    expect(gatePiPresence('claude', undefined)).toBeNull();
  });

  it('passes through (null) for a codex-family dispatch with pi not installed', () => {
    expect(gatePiPresence('codex', undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildFingerprintFragment
// ---------------------------------------------------------------------------

describe('model-registry.ts — buildFingerprintFragment', () => {
  it('emits a curl probe against /api/version for an Ollama-style backend', () => {
    const model = makeResolvedModel({
      slug: 'qwen3:8b',
      backend: 'ollama',
      modelId: 'qwen3:8b',
      baseUrl: 'http://192.168.1.5:11434/v1',
      apiKeyEnv: null,
      secretsFile: null,
      availableOn: ['ollama'],
    });

    const lines = buildFingerprintFragment(model);
    expect(lines.some((l) => l.includes('curl') && l.includes('/api/version'))).toBe(true);
    expect(lines.some((l) => l.startsWith('_FP_HOST='))).toBe(true);
    expect(lines.some((l) => l.includes('192.168.1.5'))).toBe(true);
  });

  it('emits a curl probe against /version (root, not under /v1) for a vLLM-style backend', () => {
    const model = makeResolvedModel({
      slug: 'local-llama',
      backend: 'vllm',
      modelId: 'meta-llama/Llama-3-8B',
      baseUrl: 'http://10.0.0.9:8000/v1',
      apiKeyEnv: null,
      secretsFile: null,
      availableOn: ['vllm'],
    });

    const lines = buildFingerprintFragment(model);
    const versionLine = lines.find((l) => l.startsWith('_FP_VERSION='));
    expect(versionLine).toContain('curl');
    expect(versionLine).toContain('10.0.0.9:8000/version');
    expect(versionLine).not.toContain('/v1/version');
  });

  it('emits a literal "unknown" assignment for a non-Ollama/vLLM (serverless) backend', () => {
    const model = makeResolvedModel();

    const lines = buildFingerprintFragment(model);
    expect(lines).toContain('_FP_VERSION="unknown"');
    expect(lines.some((l) => l.includes('curl'))).toBe(false);
  });

  it('always contains the BACKEND_FINGERPRINT echo line', () => {
    const model = makeResolvedModel();
    const lines = buildFingerprintFragment(model);
    expect(lines).toContain('echo "BACKEND_FINGERPRINT=$_FP_HOST|$_FP_MODEL|$_FP_VERSION"');
  });
});

// ---------------------------------------------------------------------------
// parseFingerprintOutput
// ---------------------------------------------------------------------------

describe('model-registry.ts — parseFingerprintOutput', () => {
  it('parses a valid BACKEND_FINGERPRINT line', () => {
    const stdout = ['some banner line', 'BACKEND_FINGERPRINT=192.168.1.5|qwen3:8b|0.1.32', ''].join('\n');

    const result = parseFingerprintOutput(stdout);
    expect(result).toEqual({ serverVersion: '0.1.32', host: '192.168.1.5', model: 'qwen3:8b' });
  });

  it('normalizes a literal "unknown" version to null', () => {
    const stdout = 'BACKEND_FINGERPRINT=openrouter.ai|deepseek/deepseek-v4-flash-0731|unknown';

    const result = parseFingerprintOutput(stdout);
    expect(result).toEqual({ serverVersion: null, host: 'openrouter.ai', model: 'deepseek/deepseek-v4-flash-0731' });
  });

  it('returns null when the BACKEND_FINGERPRINT line is missing', () => {
    const result = parseFingerprintOutput('no fingerprint line here\njust some other output\n');
    expect(result).toBeNull();
  });
});
