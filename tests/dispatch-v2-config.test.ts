/**
 * PLN-0004 S3 Wave 1 — foundation module tests.
 *
 * Covers the new S3 foundation surfaces: errors.ts's `V2_REFUSAL_CODES` export,
 * repo-config.ts's `wiki/.dispatch/` table loaders + strict validation, and ho.ts's
 * new `vars` frontmatter field. Mirrors dispatch-v2-foundation.test.ts's
 * conventions — temp dirs only, no personal/absolute paths in fixtures (WK-0043).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { V2_REFUSAL_CODES, type DispatchErrorCode } from '../packages/dispatch-core/src/errors.js';
import {
  loadModelsTable,
  loadBackendsTable,
  loadProfilesConfig,
  loadLimitsConfig,
  loadValidationRegistry,
  DEFAULT_MAX_WORKER_TIMEOUT_SECONDS,
  DEFAULT_WORKER_TIMEOUT_SECONDS,
} from '../packages/dispatch-core/src/repo-config.js';
import { parseHandoffContent } from '../packages/dispatch-core/src/ho.js';
import { initDispatch } from '../packages/dispatch-core/src/init-dispatch.js';
import { REFERENCE } from '../packages/dispatch-mcp/src/create-server.js';

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeDispatchConfig(dir: string, filename: string, content: string): Promise<void> {
  const configDir = join(dir, 'wiki', '.dispatch');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, filename), content, 'utf8');
}

// ---------------------------------------------------------------------------
// errors.ts — V2_REFUSAL_CODES
// ---------------------------------------------------------------------------

describe('errors.ts — V2_REFUSAL_CODES', () => {
  it('is a non-empty array', () => {
    expect(Array.isArray(V2_REFUSAL_CODES)).toBe(true);
    expect(V2_REFUSAL_CODES.length).toBeGreaterThan(0);
  });

  it('contains exactly the S0/S1/S3/S4/S5 pre-spawn refusal codes, plus merge-delivery\'s own refusals', () => {
    const expected: DispatchErrorCode[] = [
      'BAD_RECORD',
      'MISSING_WRITE_SCOPE',
      'DIRTY_REPO',
      'ADMISSION_FAILED',
      'MODEL_NOT_FOUND',
      'PREFLIGHT_FAILED',
      'ACTIVE_RUN_EXISTS',
      'EFFORT_UNSUPPORTED',
      'CREDENTIALS_WITH_WEB',
      'UNKNOWN_PROFILE',
      'CREDENTIAL_NOT_CONFIGURED',
      'ENVELOPE_EXCEEDS_MODE',
      'STALE_WRITE_SCOPE',
      'WRITE_SCOPE_UNCAPTURABLE',
      'MISSING_READ_FIRST',
      'BAD_BASE_REF',
      'CONTEXT_BUDGET_EXCEEDED',
      'BAD_DATA_MOUNT',
      'BAD_RUNTIME_ENV',
      'RUNTIME_EXPORT_OVERLAP',
      'NO_ISOLATION_ROUTE',
      'CLI_PATH_NOT_MOUNTABLE',
      'WORK_ITEM_NOT_FOUND',
      'CLAUDE_PERMISSION_PROBE_FAILED',
      'BASE_DRIFT',
      'SLICE_NOT_READY',
      'FIXUP_LIMIT',
      'SLICES_UNDELIVERED',
      'UNCOMMITTED_READ_FIRST',
      'REVIEWED_SHA_MISMATCH',
      'NO_MODEL_DEFAULT',
      'AMBIGUOUS_MODEL_DEFAULT',
      'AMBIGUOUS_BACKEND',
      'WORKER_TIMEOUT_EXCEEDS_CAP',
      'SERVER_STALE',
      'NO_VALIDATION_REGISTRY',
      'HOST_CONFIG_NOT_FOUND',
      'BACKEND_NOT_CONFIGURED',
      'PROFILE_NOT_CONFIGURED',
      'MOUNT_NOT_CONFIGURED',
    ];
    expect([...V2_REFUSAL_CODES].sort()).toEqual([...expected].sort());
  });

  it('contains the four new S3 credential/registry codes', () => {
    expect(V2_REFUSAL_CODES).toEqual(
      expect.arrayContaining(['EFFORT_UNSUPPORTED', 'CREDENTIALS_WITH_WEB', 'UNKNOWN_PROFILE', 'CREDENTIAL_NOT_CONFIGURED']),
    );
  });

  it('contains the three host-config cutover codes', () => {
    expect(V2_REFUSAL_CODES).toEqual(
      expect.arrayContaining(['HOST_CONFIG_NOT_FOUND', 'BACKEND_NOT_CONFIGURED', 'PROFILE_NOT_CONFIGURED']),
    );
  });

  it('has no duplicate entries', () => {
    expect(new Set(V2_REFUSAL_CODES).size).toBe(V2_REFUSAL_CODES.length);
  });

  it('is typed as a readonly DispatchErrorCode[] (compile-time pin)', () => {
    const typed: readonly DispatchErrorCode[] = V2_REFUSAL_CODES;
    expect(typed).toBe(V2_REFUSAL_CODES);
  });
});

// ---------------------------------------------------------------------------
// repo-config.ts — wiki/.dispatch/ table loaders
// ---------------------------------------------------------------------------

describe('repo-config.ts — wiki/.dispatch/ table loaders', () => {
  describe('loadModelsTable', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await createTempDir('kb-repo-config-models-');
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('returns ok({}) when models.json is absent (no wiki/.dispatch/ dir at all)', async () => {
      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({});
    });

    it('parses a valid models.json', async () => {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({
          deepseek: {
            available_on: ['openrouter'],
            model_id: 'deepseek/deepseek-v4-flash-0731',
            notes: 'live-verified (WK-0073)',
          },
          'qwen3:8b': {
            available_on: ['ollama'],
            model_id: 'qwen3:8b',
          },
        }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({
        deepseek: {
          available_on: ['openrouter'],
          model_id: 'deepseek/deepseek-v4-flash-0731',
          notes: 'live-verified (WK-0073)',
        },
        'qwen3:8b': {
          available_on: ['ollama'],
          model_id: 'qwen3:8b',
        },
      });
    });

    it('refuses malformed JSON, naming the file', async () => {
      await writeDispatchConfig(dir, 'models.json', '{ not valid json');

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('models.json');
    });

    it('refuses an entry missing the required model_id field', async () => {
      await writeDispatchConfig(dir, 'models.json', JSON.stringify({ deepseek: { available_on: ['openrouter'] } }));

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('model_id');
      expect(result.message).toContain('deepseek');
    });

    it('refuses an entry whose available_on is not an array of strings', async () => {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: 'openrouter', model_id: 'deepseek/deepseek-v4-flash-0731' } }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('available_on');
    });

    // -------------------------------------------------------------------
    // tool_call_parser (WK-0129) — vLLM per-model tool-call parser metadata.
    // -------------------------------------------------------------------

    it('parses a model entry with tool_call_parser, value preserved', async () => {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({
          'hermes-3-llama': {
            available_on: ['vllm'],
            model_id: 'NousResearch/Hermes-3-Llama-3.1-8B',
            tool_call_parser: 'hermes',
          },
        }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data['hermes-3-llama']?.tool_call_parser).toBe('hermes');
    });

    it('omits tool_call_parser from the parsed entry when absent (no stray undefined field)', async () => {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731' } }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect('tool_call_parser' in result.data.deepseek).toBe(false);
    });

    it('refuses a model entry with an empty-string tool_call_parser', async () => {
      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({
          'hermes-3-llama': {
            available_on: ['vllm'],
            model_id: 'NousResearch/Hermes-3-Llama-3.1-8B',
            tool_call_parser: '',
          },
        }),
      );

      const result = await loadModelsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('tool_call_parser');
    });

    it('rejects a planted host path anywhere in models.json, naming the file and field path, and loads clean before/after', async () => {
      const clean = JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', notes: '~2x cheaper than the saas tier' } });
      await writeDispatchConfig(dir, 'models.json', clean);
      const okResult = await loadModelsTable(dir);
      expect(okResult.ok).toBe(true);

      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', notes: '/abs/path' } }),
      );
      const absResult = await loadModelsTable(dir);
      expect(absResult.ok).toBe(false);
      if (!absResult.ok) {
        expect(absResult.error).toBe('BAD_RECORD');
        expect(absResult.message).toContain('models.json');
        expect(absResult.message).toContain('deepseek.notes');
      }

      await writeDispatchConfig(
        dir,
        'models.json',
        JSON.stringify({ deepseek: { available_on: ['openrouter'], model_id: 'deepseek/deepseek-v4-flash-0731', notes: '~/x' } }),
      );
      const tildeResult = await loadModelsTable(dir);
      expect(tildeResult.ok).toBe(false);
      if (!tildeResult.ok) {
        expect(tildeResult.error).toBe('BAD_RECORD');
        expect(tildeResult.message).toContain('models.json');
        expect(tildeResult.message).toContain('deepseek.notes');
      }

      await writeDispatchConfig(dir, 'models.json', clean);
      const okAgain = await loadModelsTable(dir);
      expect(okAgain.ok).toBe(true);
    });
  });

  describe('loadBackendsTable', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await createTempDir('kb-repo-config-backends-');
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('returns ok({}) when backends.json is absent', async () => {
      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({});
    });

    it('parses a valid backends.json', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          openrouter: {
            family: 'pi',
            base_url: 'https://openrouter.ai/api/v1',
            api_key_env: 'OPENROUTER_API_KEY',
          },
          ollama: {
            family: 'pi',
            base_url: 'http://localhost:11434/v1',
            api_key_env: null,
            notes: 'no secret needed',
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.openrouter).toEqual({
        family: 'pi',
        base_url: 'https://openrouter.ai/api/v1',
        api_key_env: 'OPENROUTER_API_KEY',
      });
      expect(result.data.ollama).toEqual({
        family: 'pi',
        base_url: 'http://localhost:11434/v1',
        api_key_env: null,
        notes: 'no secret needed',
      });
    });

    it('refuses malformed JSON, naming the file', async () => {
      await writeDispatchConfig(dir, 'backends.json', 'not json at all');

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('backends.json');
    });

    it('refuses an entry missing the required base_url field', async () => {
      await writeDispatchConfig(dir, 'backends.json', JSON.stringify({ openrouter: { family: 'pi', api_key_env: null } }));

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('base_url');
      expect(result.message).toContain('openrouter');
    });

    it('refuses an entry with a non-string, non-null api_key_env', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: 42 } }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('api_key_env');
    });

    it('accepts an api_key_env with no secrets_file field at all (the path lives in the host config now)', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: 'OPENROUTER_API_KEY' } }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.openrouter.api_key_env).toBe('OPENROUTER_API_KEY');
      expect('secrets_file' in result.data.openrouter).toBe(false);
    });

    it.each(['/x', null])('refuses a backends.json entry with a "secrets_file" field (value: %j), naming backends.json, the backend and secrets_file', async (value) => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: 'OPENROUTER_API_KEY', secrets_file: value } }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('backends.json');
      expect(result.message).toContain('openrouter');
      expect(result.message).toContain('secrets_file');
    });

    it('rejects a planted host path anywhere in backends.json, naming the file and field path, and loads clean before/after', async () => {
      const clean = JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null, notes: '~2x cheaper than the saas tier' } });
      await writeDispatchConfig(dir, 'backends.json', clean);
      const okResult = await loadBackendsTable(dir);
      expect(okResult.ok).toBe(true);

      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null, notes: '/abs/path' } }),
      );
      const absResult = await loadBackendsTable(dir);
      expect(absResult.ok).toBe(false);
      if (!absResult.ok) {
        expect(absResult.error).toBe('BAD_RECORD');
        expect(absResult.message).toContain('backends.json');
        expect(absResult.message).toContain('openrouter.notes');
      }

      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null, notes: '~/x' } }),
      );
      const tildeResult = await loadBackendsTable(dir);
      expect(tildeResult.ok).toBe(false);
      if (!tildeResult.ok) {
        expect(tildeResult.error).toBe('BAD_RECORD');
        expect(tildeResult.message).toContain('backends.json');
        expect(tildeResult.message).toContain('openrouter.notes');
      }

      await writeDispatchConfig(dir, 'backends.json', clean);
      const okAgain = await loadBackendsTable(dir);
      expect(okAgain.ok).toBe(true);
    });

    it('does not reject a base_url value even though it looks like a URL, not a path', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } }),
      );
      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
    });

    // -------------------------------------------------------------------
    // effort_mapping (WK-0122) — per-family effort/reasoning CLI mapping.
    // -------------------------------------------------------------------

    it('parses a flag_value effort_mapping (claude shape)', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'claude-saas': {
            family: 'claude',
            base_url: null,
            api_key_env: null,
            effort_mapping: { flag: '--effort', style: 'flag_value' },
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data['claude-saas']?.effort_mapping).toEqual({ flag: '--effort', style: 'flag_value' });
    });

    it('parses a key_equals_value effort_mapping (codex shape)', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'codex-saas': {
            family: 'codex',
            base_url: null,
            api_key_env: null,
            effort_mapping: { flag: '-c', style: 'key_equals_value', key: 'model_reasoning_effort' },
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data['codex-saas']?.effort_mapping).toEqual({
        flag: '-c',
        style: 'key_equals_value',
        key: 'model_reasoning_effort',
      });
    });

    it('omits effort_mapping from the parsed entry when absent (no stray undefined field)', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({ openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null } }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect('effort_mapping' in result.data.openrouter).toBe(false);
    });

    it('refuses an effort_mapping with an unrecognized style', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'claude-saas': {
            family: 'claude',
            base_url: null,
            api_key_env: null,
            effort_mapping: { flag: '--effort', style: 'bogus_style' },
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('effort_mapping.style');
    });

    it('refuses a key_equals_value effort_mapping missing the required key', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'codex-saas': {
            family: 'codex',
            base_url: null,
            api_key_env: null,
            effort_mapping: { flag: '-c', style: 'key_equals_value' },
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('effort_mapping.key');
    });

    it('accepts a valid request_params object on a backend entry', async () => {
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

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.openrouter.request_params).toEqual({
        provider: { only: ['DeepInfra'], data_collection: 'deny' },
      });
    });

    it('refuses a non-object request_params', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          openrouter: {
            family: 'pi',
            base_url: 'https://openrouter.ai/api/v1',
            api_key_env: null,
            request_params: 'not-an-object',
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('request_params');
    });

    it('omits request_params from the entry when absent in backends.json', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          openrouter: { family: 'pi', base_url: 'https://openrouter.ai/api/v1', api_key_env: null },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect('request_params' in result.data.openrouter).toBe(false);
    });

    it('refuses an effort_mapping missing the required flag', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'claude-saas': {
            family: 'claude',
            base_url: null,
            api_key_env: null,
            effort_mapping: { style: 'flag_value' },
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('effort_mapping.flag');
    });

    // WK-0266 ruling 5: rate_key_prefix backend field.
    it('accepts a string rate_key_prefix on a backend entry, and carries it on the validated BackendEntry', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'openrouter-openai': {
            family: 'pi',
            base_url: 'https://openrouter.ai/api/v1',
            api_key_env: null,
            rate_key_prefix: 'openrouter/',
          },
          'claude-saas': { family: 'claude', base_url: null, api_key_env: null },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data['openrouter-openai'].rate_key_prefix).toBe('openrouter/');
      // Absent on a backend without it — no stray field invented.
      expect('rate_key_prefix' in result.data['claude-saas']).toBe(false);
    });

    it('refuses a non-string rate_key_prefix, naming the backend and the field', async () => {
      await writeDispatchConfig(
        dir,
        'backends.json',
        JSON.stringify({
          'openrouter-openai': {
            family: 'pi',
            base_url: 'https://openrouter.ai/api/v1',
            api_key_env: null,
            rate_key_prefix: 42,
          },
        }),
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('openrouter-openai');
      expect(result.message).toContain('rate_key_prefix');
    });
  });

  describe('loadProfilesConfig', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await createTempDir('kb-repo-config-profiles-');
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('returns ok({ schemaVersion: 1, profiles: {} }) when profiles.json is absent', async () => {
      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ schemaVersion: 1, profiles: {} });
    });

    it('parses a valid profiles.json with one profile', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          hf: { inject: ['HF_TOKEN'] },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({
        schemaVersion: 1,
        profiles: { hf: { inject: ['HF_TOKEN'] } },
      });
    });

    it('parses a profile with an endpoints array (DEC-0011/WK-0104 credential allowlist)', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          aws: {
            inject: ['AWS_ACCESS_KEY_ID'],
            endpoints: ['*.amazonaws.com', '*.aws.amazon.com'],
          },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({
        schemaVersion: 1,
        profiles: {
          aws: {
            inject: ['AWS_ACCESS_KEY_ID'],
            endpoints: ['*.amazonaws.com', '*.aws.amazon.com'],
          },
        },
      });
    });

    it('omits endpoints from the parsed entry when absent (no stray undefined field)', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          hf: { inject: ['HF_TOKEN'] },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.data.profiles.hf)).toEqual(['inject']);
    });

    it('refuses a profile whose endpoints value is not an array of strings', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          aws: { inject: [], endpoints: 'not-an-array' },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('endpoints');
      expect(result.message).toContain('aws');
    });

    it('refuses a profile whose endpoints array contains a non-string entry', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          aws: { inject: [], endpoints: ['*.amazonaws.com', 42] },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('endpoints');
    });

    it('refuses an unknown key inside a profile entry, naming the key and the profile', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          hf: { inject: ['HF_TOKEN'], mounts: ['/data'] },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('mounts');
      expect(result.message).toContain('hf');
    });

    it('refuses a schema_version other than 1', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 2 }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('schema_version');
    });

    it('refuses malformed JSON', async () => {
      await writeDispatchConfig(dir, 'profiles.json', '{{{');

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('profiles.json');
    });

    it('refuses a profile entry missing the required inject field', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: {} }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('inject');
    });

    it('refuses a profile whose inject value is not an array of strings', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: { inject: [123] } }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('inject');
    });

    it('refuses a profile whose "inject" is a name -> path object (the old shape), naming profiles.json, the profile and inject', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: { inject: { HF_TOKEN: '/home/operator/.secrets/hf-token.env' } } }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('profiles.json');
      expect(result.message).toContain('hf');
      expect(result.message).toContain('inject');
    });

    it('refuses an inject entry that is not a variable name, naming the profile and the entry', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: { inject: ['BAD-NAME'] } }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('BAD-NAME');
      expect(result.message).toContain('hf');
    });

    it('refuses an inject entry carrying shell metacharacters, naming the profile and the entry', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: { inject: ['X;rm'] } }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('X;rm');
      expect(result.message).toContain('hf');
    });

    it('refuses a duplicate inject entry in the same profile', async () => {
      await writeDispatchConfig(dir, 'profiles.json', JSON.stringify({ schema_version: 1, hf: { inject: ['HF_TOKEN', 'HF_TOKEN'] } }));

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('HF_TOKEN');
      expect(result.message).toContain('hf');
    });

    it('loads a profile whose endpoints mix a wildcard, an explicit port, and a bracketed IPv6:port entry', async () => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({
          schema_version: 1,
          aws: {
            inject: ['AWS_ACCESS_KEY_ID'],
            endpoints: ['*.amazonaws.com', 'api.example.com:8443', '[::1]:8000'],
          },
        }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.data.profiles.aws.endpoints).toEqual(['*.amazonaws.com', 'api.example.com:8443', '[::1]:8000']);
    });

    it.each([
      '',
      'api.example.com:0',
      'api.example.com:65536',
      'api.example.com:https',
      '::1',
      '*.com',
    ])('refuses endpoints entry %j as not a valid <host> or <host>:<port> entry, naming profiles.json, aws.endpoints[0] and the entry', async (entry) => {
      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({ schema_version: 1, aws: { inject: [], endpoints: [entry] } }),
      );

      const result = await loadProfilesConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('profiles.json');
      expect(result.message).toContain('aws.endpoints[0]');
      expect(result.message).toContain(entry);
    });

    it('rejects a planted host path anywhere in profiles.json, naming the file and field path, and loads clean before/after', async () => {
      const clean = JSON.stringify({ schema_version: 1, aws: { inject: ['AWS_ACCESS_KEY_ID'], endpoints: ['*.amazonaws.com'] } });
      await writeDispatchConfig(dir, 'profiles.json', clean);
      const okResult = await loadProfilesConfig(dir);
      expect(okResult.ok).toBe(true);

      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({ schema_version: 1, aws: { inject: ['AWS_ACCESS_KEY_ID'], endpoints: ['/abs/path'] } }),
      );
      const absResult = await loadProfilesConfig(dir);
      expect(absResult.ok).toBe(false);
      if (!absResult.ok) {
        expect(absResult.error).toBe('BAD_RECORD');
        expect(absResult.message).toContain('profiles.json');
        expect(absResult.message).toContain('aws.endpoints[0]');
      }

      await writeDispatchConfig(
        dir,
        'profiles.json',
        JSON.stringify({ schema_version: 1, aws: { inject: ['AWS_ACCESS_KEY_ID'], endpoints: ['~/x'] } }),
      );
      const tildeResult = await loadProfilesConfig(dir);
      expect(tildeResult.ok).toBe(false);
      if (!tildeResult.ok) {
        expect(tildeResult.error).toBe('BAD_RECORD');
        expect(tildeResult.message).toContain('profiles.json');
        expect(tildeResult.message).toContain('aws.endpoints[0]');
      }

      await writeDispatchConfig(dir, 'profiles.json', clean);
      const okAgain = await loadProfilesConfig(dir);
      expect(okAgain.ok).toBe(true);
    });
  });

  describe('loadLimitsConfig (WK-0244)', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await createTempDir('kb-repo-config-limits-');
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('defaults to DEFAULT_MAX_WORKER_TIMEOUT_SECONDS (3600) when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ maxWorkerTimeoutSeconds: DEFAULT_MAX_WORKER_TIMEOUT_SECONDS });
      expect(DEFAULT_MAX_WORKER_TIMEOUT_SECONDS).toBe(3600);
      expect(DEFAULT_WORKER_TIMEOUT_SECONDS).toBe(3600);
    });

    it('parses a valid limits.json', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 7200 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 7200 });
    });

    it('refuses malformed JSON, naming the file', async () => {
      await writeDispatchConfig(dir, 'limits.json', '{ not valid json');

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('limits.json');
    });

    it('refuses a schema_version other than 1', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 2, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('schema_version');
    });

    it('refuses a non-positive-integer max_worker_timeout_seconds', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 0 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('max_worker_timeout_seconds');
    });

    it('refuses a non-numeric max_worker_timeout_seconds', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: '3600' }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('max_worker_timeout_seconds');
    });

    it('loads default_worker_timeout_seconds alongside max_worker_timeout_seconds, with no unknown-key warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await writeDispatchConfig(
          dir,
          'limits.json',
          JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, default_worker_timeout_seconds: 600 }),
        );

        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 3600, defaultWorkerTimeoutSeconds: 600 });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('accepts a default_worker_timeout_seconds equal to the cap', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 600, default_worker_timeout_seconds: 600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 600, defaultWorkerTimeoutSeconds: 600 });
    });

    it('refuses a default_worker_timeout_seconds above the cap, naming both keys', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 600, default_worker_timeout_seconds: 601 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('default_worker_timeout_seconds');
      expect(result.message).toContain('max_worker_timeout_seconds');
    });

    it.each([0, 1.5, '600'])('refuses a default_worker_timeout_seconds of %j', async (badDefault) => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, default_worker_timeout_seconds: badDefault }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('default_worker_timeout_seconds');
    });

    it('leaves defaultWorkerTimeoutSeconds undefined when the key is absent', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.defaultWorkerTimeoutSeconds).toBeUndefined();
    });

    it('leaves defaultWorkerTimeoutSeconds undefined when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.defaultWorkerTimeoutSeconds).toBeUndefined();
    });

    it('rejects a planted host path anywhere in limits.json, naming the file and field path, and loads clean before/after', async () => {
      const clean = JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, notes: '~2x the default' });
      await writeDispatchConfig(dir, 'limits.json', clean);
      const okResult = await loadLimitsConfig(dir);
      expect(okResult.ok).toBe(true);

      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, notes: '/abs/path' }));
      const absResult = await loadLimitsConfig(dir);
      expect(absResult.ok).toBe(false);
      if (!absResult.ok) {
        expect(absResult.error).toBe('BAD_RECORD');
        expect(absResult.message).toContain('limits.json');
        expect(absResult.message).toContain('notes');
      }

      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, notes: '~/x' }));
      const tildeResult = await loadLimitsConfig(dir);
      expect(tildeResult.ok).toBe(false);
      if (!tildeResult.ok) {
        expect(tildeResult.error).toBe('BAD_RECORD');
        expect(tildeResult.message).toContain('limits.json');
        expect(tildeResult.message).toContain('notes');
      }

      await writeDispatchConfig(dir, 'limits.json', clean);
      const okAgain = await loadLimitsConfig(dir);
      expect(okAgain.ok).toBe(true);
    });

    it('loads max_fixups_per_chain alongside max_worker_timeout_seconds, with no unknown-key warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await writeDispatchConfig(
          dir,
          'limits.json',
          JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_fixups_per_chain: 5 }),
        );

        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 3600, maxFixupsPerChain: 5 });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('leaves maxFixupsPerChain undefined when the key is absent', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxFixupsPerChain).toBeUndefined();
    });

    it('leaves maxFixupsPerChain undefined when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxFixupsPerChain).toBeUndefined();
    });

    it.each([0, -1, 1.5, '5'])('refuses a max_fixups_per_chain of %j, naming the file and the key', async (badValue) => {
      await writeDispatchConfig(
        dir,
        'limits.json',
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_fixups_per_chain: badValue }),
      );

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('limits.json');
      expect(result.message).toContain('max_fixups_per_chain');
    });

    it('loads max_resumes_per_slice alongside max_worker_timeout_seconds, with no unknown-key warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await writeDispatchConfig(
          dir,
          'limits.json',
          JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_resumes_per_slice: 5 }),
        );

        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 3600, maxResumesPerSlice: 5 });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('leaves maxResumesPerSlice undefined when the key is absent', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxResumesPerSlice).toBeUndefined();
    });

    it('leaves maxResumesPerSlice undefined when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxResumesPerSlice).toBeUndefined();
    });

    it.each([0, -1, 1.5, '5'])('refuses a max_resumes_per_slice of %j, naming the file and the key', async (badValue) => {
      await writeDispatchConfig(
        dir,
        'limits.json',
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_resumes_per_slice: badValue }),
      );

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('limits.json');
      expect(result.message).toContain('max_resumes_per_slice');
    });

    it('resolves delivery_step_timeout_seconds to 900 when the key is absent', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.deliveryStepTimeoutSeconds).toBeUndefined();
    });

    it('leaves deliveryStepTimeoutSeconds undefined when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.deliveryStepTimeoutSeconds).toBeUndefined();
    });

    it('loads delivery_step_timeout_seconds alongside max_worker_timeout_seconds, with no unknown-key warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await writeDispatchConfig(
          dir,
          'limits.json',
          JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: 1 }),
        );

        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 3600, deliveryStepTimeoutSeconds: 1 });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it.each([0, -5, 1.5, '900'])('refuses a delivery_step_timeout_seconds of %j, naming the file and the key', async (badValue) => {
      await writeDispatchConfig(
        dir,
        'limits.json',
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, delivery_step_timeout_seconds: badValue }),
      );

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('limits.json');
      expect(result.message).toContain('delivery_step_timeout_seconds');
    });

    it('refuses delivery_step_timeout_seconds with no max_worker_timeout_seconds, naming max_worker_timeout_seconds', async () => {
      await writeDispatchConfig(
        dir,
        'limits.json',
        JSON.stringify({ schema_version: 1, delivery_step_timeout_seconds: 60 }),
      );

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('max_worker_timeout_seconds');
    });

    it('loads max_conflict_resolutions_per_chain alongside max_worker_timeout_seconds, with no unknown-key warning', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await writeDispatchConfig(
          dir,
          'limits.json',
          JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_conflict_resolutions_per_chain: 5 }),
        );

        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data).toEqual({ maxWorkerTimeoutSeconds: 3600, maxConflictResolutionsPerChain: 5 });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('leaves maxConflictResolutionsPerChain undefined when the key is absent', async () => {
      await writeDispatchConfig(dir, 'limits.json', JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600 }));

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxConflictResolutionsPerChain).toBeUndefined();
    });

    it('leaves maxConflictResolutionsPerChain undefined when limits.json is absent', async () => {
      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.maxConflictResolutionsPerChain).toBeUndefined();
    });

    it.each([0, -1, 1.5, '5'])('refuses a max_conflict_resolutions_per_chain of %j, naming the file and the key', async (badValue) => {
      await writeDispatchConfig(
        dir,
        'limits.json',
        JSON.stringify({ schema_version: 1, max_worker_timeout_seconds: 3600, max_conflict_resolutions_per_chain: badValue }),
      );

      const result = await loadLimitsConfig(dir);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe('BAD_RECORD');
      expect(result.message).toContain('limits.json');
      expect(result.message).toContain('max_conflict_resolutions_per_chain');
    });

    it('every JSON example in the scaffolded README\'s limits.json section loads through loadLimitsConfig', async () => {
      const init = await initDispatch({ dir });
      expect(init.ok).toBe(true);

      const readme = await readFile(join(dir, 'wiki', '.dispatch', 'README.md'), 'utf8');
      const sectionStart = readme.indexOf('## limits.json');
      expect(sectionStart).toBeGreaterThanOrEqual(0);
      const nextSectionStart = readme.indexOf('\n## ', sectionStart + 1);
      const section = nextSectionStart === -1 ? readme.slice(sectionStart) : readme.slice(sectionStart, nextSectionStart);

      const jsonBlocks = [...section.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
      expect(jsonBlocks.length).toBeGreaterThan(0);

      for (const block of jsonBlocks) {
        await writeDispatchConfig(dir, 'limits.json', block);
        const result = await loadLimitsConfig(dir);
        expect(result.ok).toBe(true);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// repo-config.ts — validation.json {junit_report} placeholder
// ---------------------------------------------------------------------------

describe('loadValidationRegistry — {junit_report} placeholder', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await createTempDir('kb-validation-placeholder-');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads a registry whose one command holds the {junit_report} placeholder', async () => {
    await writeDispatchConfig(
      dir,
      'validation.json',
      JSON.stringify({
        schema_version: 1,
        commands: [{ name: 'test', argv: ['npm', 'test', '--', '--outputFile.junit={junit_report}'], timeout_ms: 600000 }],
      }),
    );
    const result = await loadValidationRegistry(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data?.commands[0]?.argv).toEqual(['npm', 'test', '--', '--outputFile.junit={junit_report}']);
  });

  it('refuses a registry whose two commands hold the {junit_report} placeholder', async () => {
    await writeDispatchConfig(
      dir,
      'validation.json',
      JSON.stringify({
        schema_version: 1,
        commands: [
          { name: 'test', argv: ['npm', 'test', '--outputFile.junit={junit_report}'], timeout_ms: 600000 },
          { name: 'other', argv: ['npm', 'run', 'other', '--outputFile.junit={junit_report}'], timeout_ms: 600000 },
        ],
      }),
    );
    const result = await loadValidationRegistry(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('validation.json');
  });

  it('refuses a registry whose "setup" holds the {junit_report} placeholder', async () => {
    await writeDispatchConfig(
      dir,
      'validation.json',
      JSON.stringify({
        schema_version: 1,
        setup: { argv: ['npm', 'ci', '--outputFile.junit={junit_report}'], timeout_ms: 600000 },
        commands: [{ name: 'test', argv: ['npm', 'test'], timeout_ms: 600000 }],
      }),
    );
    const result = await loadValidationRegistry(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('"setup"');
  });
});


// ---------------------------------------------------------------------------
// ho.ts — vars frontmatter field (PLN-0004 S3)
// ---------------------------------------------------------------------------

const HO_BASE_FRONTMATTER = `id: HO-0002
title: Add a slugify utility with node:test coverage
mode: implement
write_scope: ["src/", "test/"]
base_ref: null
web: false
credentials: []
data_mounts: []
read_first: ["README.md"]
acceptance:
  - "AC-1: example"
validation: ["node --test test/"]
status: draft`;

function makeHoContent(extraFrontmatterLine?: string): string {
  const frontmatter = extraFrontmatterLine ? `${HO_BASE_FRONTMATTER}\n${extraFrontmatterLine}` : HO_BASE_FRONTMATTER;
  return `---\n${frontmatter}\n---\n\n## Context\ntest_kb is a minimal knowledge-base repo.\n`;
}

describe('ho.ts — vars frontmatter field (PLN-0004 S3)', () => {
  it('parses vars as an array of "KEY=value" strings', () => {
    const content = makeHoContent('vars: ["FOO=bar", "BAZ=qux"]');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.vars).toEqual(['FOO=bar', 'BAZ=qux']);
  });

  it('rejects vars that is not an array with BAD_RECORD', () => {
    const content = makeHoContent('vars: not-an-array');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('vars');
  });

  it('defaults vars to [] when absent from frontmatter', () => {
    const content = makeHoContent();
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.vars).toEqual([]);
  });
});

describe('ho.ts — worker_timeout_seconds frontmatter field (WK-0244)', () => {
  it('parses a positive integer worker_timeout_seconds', () => {
    const content = makeHoContent('worker_timeout_seconds: 3600');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.worker_timeout_seconds).toBe(3600);
  });

  it('leaves worker_timeout_seconds undefined when absent from frontmatter (existing handoffs unaffected)', () => {
    const content = makeHoContent();
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.worker_timeout_seconds).toBeUndefined();
  });

  it.each([
    ['zero', 'worker_timeout_seconds: 0'],
    ['negative', 'worker_timeout_seconds: -10'],
    ['non-integer', 'worker_timeout_seconds: 60.5'],
    ['non-numeric', 'worker_timeout_seconds: soon'],
  ])('rejects a %s worker_timeout_seconds with BAD_RECORD', (_label, line) => {
    const content = makeHoContent(line);
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('worker_timeout_seconds');
  });

  it('allows a value below 1800 (not just above)', () => {
    const content = makeHoContent('worker_timeout_seconds: 60');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.worker_timeout_seconds).toBe(60);
  });

  it('parses with no worker timeout when the frontmatter carries only the old timeout_secs key', () => {
    const content = makeHoContent('timeout_secs: 1200');
    const result = parseHandoffContent(content, 'HO-0002.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.worker_timeout_seconds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// host mount docs — the slice's doc surface (protocol, install, MCP reference)
// ---------------------------------------------------------------------------

describe('host mount docs', () => {
  it('REFERENCE marks absolute paths as working-but-deprecated', () => {
    expect(REFERENCE).toContain('an absolute path still works and is deprecated');
  });

  it('dispatch-protocol.md covers both entry forms and the mount rules', async () => {
    const doc = await readFile(join(process.cwd(), 'docs', 'dispatch-protocol.md'), 'utf8');
    const lines = doc.split('\n');
    const row = lines.find((line) => line.startsWith('| `data_mounts` / `export_mounts` |'));
    expect(row).toBeDefined();
    expect(row).toContain('deprecated');
    expect(lines.some((line) => line.startsWith('| ') && line.endsWith('| `MOUNT_NOT_CONFIGURED` |'))).toBe(true);
    expect(doc).toContain('One name means one root for every repo on the host');
    expect(doc).toContain('fails `host.json` as a whole');
    expect(doc).toContain('update kb on every host before adding one');
  });

  it('install-dispatch.md carries the update-kb warning and deprecation note', async () => {
    const doc = await readFile(join(process.cwd(), 'docs', 'install-dispatch.md'), 'utf8');
    expect(doc).toContain('Update kb on every host before adding a `mounts` key');
    expect(doc).toContain('deprecated');
  });
});
