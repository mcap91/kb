/**
 * PLN-0004 S3 Wave 2a — credentials.ts unit tests.
 *
 * credentials.ts is a pure module (no filesystem I/O): every function here
 * takes already-loaded config objects and a parsed Handoff, unlike
 * dispatch-v2-config.test.ts's loader tests, which exercise real temp-dir
 * reads. Mirrors that file's conventions otherwise — no personal/absolute
 * paths in fixtures (WK-0043); paths below are placeholder POSIX-shaped
 * strings only, never resolved against a real filesystem.
 */
import { describe, expect, it } from 'vitest';

import {
  resolveCredentials,
  checkCredentialPolicy,
  buildInjectionScript,
  checkLoginLifetime,
  LOGIN_END_MARGIN_SECS,
} from '../packages/dispatch-core/src/credentials.js';
import { CLAUDE_LOGIN_RULE } from '../packages/dispatch-core/src/adapters/claude.js';
import { CODEX_LOGIN_RULE } from '../packages/dispatch-core/src/adapters/codex.js';
import type { CredentialResolution } from '../packages/dispatch-core/src/credentials.js';
import type { Handoff } from '../packages/dispatch-core/src/ho.js';
import type { ProfilesConfig, ProfileEntry } from '../packages/dispatch-core/src/repo-config.js';
import type { HostConfig } from '../packages/dispatch-core/src/host-config.js';

function makeHandoff(overrides: Partial<Handoff> = {}): Handoff {
  return {
    id: 'HO-0005',
    title: 'Add an HF whoami credential check script',
    mode: 'implement',
    write_scope: ['scripts/'],
    base_ref: null,
    web: false,
    credentials: [],
    data_mounts: [],
    export_mounts: [],
    runtime_envs: [],
    read_first: [],
    vars: [],
    acceptance: ['AC-1: example'],
    validation: ['node --test test/'],
    status: 'draft',
    ...overrides,
  };
}

function makeProfilesConfig(profiles: Record<string, ProfileEntry> = {}): ProfilesConfig {
  return { schemaVersion: 1, profiles };
}

function makeBackend(overrides: Partial<{ api_key_env: string | null; secretsFile: string | null }> = {}): {
  api_key_env: string | null;
  secretsFile: string | null;
} {
  return {
    api_key_env: null,
    secretsFile: null,
    ...overrides,
  };
}

function makeResolution(overrides: Partial<CredentialResolution> = {}): CredentialResolution {
  return {
    granted: [],
    injections: [],
    backendApiKeyEnv: null,
    backendSecretsFile: null,
    credentialEndpoints: [],
    ...overrides,
  };
}

function makeHostConfig(overrides: Partial<HostConfig> = {}): HostConfig {
  return { schema_version: 1, backends: {}, profiles: {}, ...overrides };
}

const HOST_CONFIG_PATH = '/home/operator/.config/kb-dispatch/host.json';

const HF_PROFILES = makeProfilesConfig({
  hf: { inject: ['HF_TOKEN'] },
});

const HF_HOST_CONFIG = makeHostConfig({
  profiles: { hf: { HF_TOKEN: '/home/operator/.secrets/hf-token.env' } },
});

// ---------------------------------------------------------------------------
// resolveCredentials
// ---------------------------------------------------------------------------

describe('credentials.ts — resolveCredentials', () => {
  it('HO with no credentials resolves to an empty grant', () => {
    const handoff = makeHandoff({ credentials: [] });
    const result = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.granted).toEqual([]);
    expect(result.data.injections).toEqual([]);
  });

  it('HO with one valid credential grants the profile and populates injections', () => {
    const handoff = makeHandoff({ credentials: ['hf'] });
    const result = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.granted).toEqual(['hf']);
    expect(result.data.injections).toEqual([
      { profileName: 'hf', varName: 'HF_TOKEN', filePath: '/home/operator/.secrets/hf-token.env' },
    ]);
  });

  it('HO naming a profile not in profiles.json refuses with UNKNOWN_PROFILE naming the profile', () => {
    const handoff = makeHandoff({ credentials: ['nonexistent'] });
    const result = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('UNKNOWN_PROFILE');
    expect(result.message).toContain('nonexistent');
  });

  it('resolves multiple credentials, all granted with their injections populated', () => {
    const profiles = makeProfilesConfig({
      hf: { inject: ['HF_TOKEN'] },
      aws: { inject: ['AWS_ACCESS_KEY_ID'] },
    });
    const hostConfig = makeHostConfig({
      profiles: {
        hf: { HF_TOKEN: '/home/operator/.secrets/hf-token.env' },
        aws: { AWS_ACCESS_KEY_ID: '/home/operator/.secrets/aws.env' },
      },
    });
    const handoff = makeHandoff({ credentials: ['hf', 'aws'] });
    const result = resolveCredentials(handoff, profiles, hostConfig, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.granted).toEqual(['hf', 'aws']);
    expect(result.data.injections).toEqual([
      { profileName: 'hf', varName: 'HF_TOKEN', filePath: '/home/operator/.secrets/hf-token.env' },
      { profileName: 'aws', varName: 'AWS_ACCESS_KEY_ID', filePath: '/home/operator/.secrets/aws.env' },
    ]);
  });

  it('refuses PROFILE_NOT_CONFIGURED naming the handoff, profile and host config path when a granted profile is absent from the host config', () => {
    const handoff = makeHandoff({ id: 'HO-0005', credentials: ['hf'] });
    const result = resolveCredentials(handoff, HF_PROFILES, makeHostConfig(), HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('PROFILE_NOT_CONFIGURED');
    expect(result.message).toContain('HO-0005');
    expect(result.message).toContain('hf');
    expect(result.message).toContain(HOST_CONFIG_PATH);
  });

  it('refuses PROFILE_NOT_CONFIGURED naming the handoff, profile, variable and host config path when the host profile is missing one variable', () => {
    const handoff = makeHandoff({ id: 'HO-0005', credentials: ['hf'] });
    const result = resolveCredentials(handoff, HF_PROFILES, makeHostConfig({ profiles: { hf: {} } }), HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('PROFILE_NOT_CONFIGURED');
    expect(result.message).toContain('HO-0005');
    expect(result.message).toContain('hf');
    expect(result.message).toContain('HF_TOKEN');
    expect(result.message).toContain(HOST_CONFIG_PATH);
  });

  it('passes the resolved backend api_key_env/secretsFile through unchanged', () => {
    const handoff = makeHandoff({ credentials: [] });
    const backend = makeBackend({ api_key_env: 'OPENROUTER_API_KEY', secretsFile: '/home/operator/.config/kb-dispatch/secrets.env' });
    const result = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, backend);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.backendApiKeyEnv).toBe('OPENROUTER_API_KEY');
    expect(result.data.backendSecretsFile).toBe('/home/operator/.config/kb-dispatch/secrets.env');
  });
});

// ---------------------------------------------------------------------------
// resolveCredentials — credentialEndpoints collection (DEC-0011 ruling 3, WK-0104)
// ---------------------------------------------------------------------------

describe('credentials.ts — resolveCredentials collects credentialEndpoints', () => {
  const AWS_PROFILES = makeProfilesConfig({
    hf: { inject: ['HF_TOKEN'] },
    aws: {
      inject: ['AWS_ACCESS_KEY_ID'],
      endpoints: ['*.amazonaws.com', '*.aws.amazon.com'],
    },
  });
  const AWS_HOST_CONFIG = makeHostConfig({
    profiles: {
      hf: { HF_TOKEN: '/home/operator/.secrets/hf-token.env' },
      aws: { AWS_ACCESS_KEY_ID: '/home/operator/.secrets/aws.env' },
    },
  });

  it('HO with no credentials resolves credentialEndpoints to an empty array (always an array, never undefined)', () => {
    const handoff = makeHandoff({ credentials: [] });
    const result = resolveCredentials(handoff, AWS_PROFILES, AWS_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.credentialEndpoints).toEqual([]);
  });

  it('a granted profile with no endpoints field contributes nothing to credentialEndpoints', () => {
    const handoff = makeHandoff({ credentials: ['hf'] });
    const result = resolveCredentials(handoff, AWS_PROFILES, AWS_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.credentialEndpoints).toEqual([]);
  });

  it('a granted profile carrying endpoints collects them into credentialEndpoints', () => {
    const handoff = makeHandoff({ credentials: ['aws'] });
    const result = resolveCredentials(handoff, AWS_PROFILES, AWS_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.credentialEndpoints).toEqual(['*.amazonaws.com', '*.aws.amazon.com']);
  });

  it('multiple granted profiles union all their endpoints sets, in grant order', () => {
    const profiles = makeProfilesConfig({
      aws: { inject: [], endpoints: ['*.amazonaws.com'] },
      gcp: { inject: [], endpoints: ['*.googleapis.com'] },
    });
    const hostConfig = makeHostConfig({ profiles: { aws: {}, gcp: {} } });
    const handoff = makeHandoff({ credentials: ['aws', 'gcp'] });
    const result = resolveCredentials(handoff, profiles, hostConfig, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.credentialEndpoints).toEqual(['*.amazonaws.com', '*.googleapis.com']);
  });

  it('an unrelated ungranted profile with endpoints never contributes them', () => {
    const handoff = makeHandoff({ credentials: ['hf'] });
    const result = resolveCredentials(handoff, AWS_PROFILES, AWS_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.credentialEndpoints).not.toContain('*.amazonaws.com');
  });
});

// ---------------------------------------------------------------------------
// checkCredentialPolicy
// ---------------------------------------------------------------------------

describe('credentials.ts — checkCredentialPolicy', () => {
  it('refuses CREDENTIALS_WITH_WEB when credentials are granted and web is true', () => {
    const handoff = makeHandoff({ credentials: ['hf'], web: true });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('CREDENTIALS_WITH_WEB');
  });

  it('allows credentials with web: false', () => {
    const handoff = makeHandoff({ credentials: ['hf'], web: false });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(true);
  });

  it('allows web: true with no credentials (no conflict)', () => {
    const handoff = makeHandoff({ credentials: [], web: true });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(true);
  });

  it('refuses BAD_RECORD naming the key when a vars entry collides with an injected profile var', () => {
    const handoff = makeHandoff({ credentials: ['hf'], vars: ['HF_TOKEN=foo'] });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('HF_TOKEN');
  });

  it('refuses BAD_RECORD when a vars entry collides with the backend api_key_env', () => {
    const handoff = makeHandoff({ credentials: [], vars: ['OPENROUTER_API_KEY=foo'] });
    const backend = makeBackend({ api_key_env: 'OPENROUTER_API_KEY', secretsFile: '/home/operator/.config/kb-dispatch/secrets.env' });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, backend);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('BAD_RECORD');
    expect(result.message).toContain('OPENROUTER_API_KEY');
  });

  it('allows vars entries that do not collide with anything injected', () => {
    const handoff = makeHandoff({ credentials: ['hf'], vars: ['UNRELATED_VAR=foo'] });
    const resolved = resolveCredentials(handoff, HF_PROFILES, HF_HOST_CONFIG, HOST_CONFIG_PATH, makeBackend());
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const result = checkCredentialPolicy(handoff, resolved.data);
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildInjectionScript
// ---------------------------------------------------------------------------

describe('credentials.ts — buildInjectionScript', () => {
  it('emits the grep/cut/export pattern for one injection', () => {
    const resolution = makeResolution({
      granted: ['hf'],
      injections: [{ profileName: 'hf', varName: 'HF_TOKEN', filePath: '/home/operator/.secrets/hf-token.env' }],
    });

    const script = buildInjectionScript(resolution, []);
    expect(script.exportLines).toEqual([
      `export HF_TOKEN="$(grep -m1 '^HF_TOKEN=' '/home/operator/.secrets/hf-token.env' | cut -d= -f2-)"`,
    ]);
  });

  it('adds an API key injection line when the backend has api_key_env + secrets_file', () => {
    const resolution = makeResolution({
      backendApiKeyEnv: 'OPENROUTER_API_KEY',
      backendSecretsFile: '/home/operator/.config/kb-dispatch/secrets.env',
    });

    const script = buildInjectionScript(resolution, []);
    expect(script.exportLines).toEqual([
      `export OPENROUTER_API_KEY="$(grep -m1 '^OPENROUTER_API_KEY=' '/home/operator/.config/kb-dispatch/secrets.env' | cut -d= -f2-)"`,
    ]);
  });

  it('omits the API key injection line when the backend has no api_key_env', () => {
    const resolution = makeResolution();
    const script = buildInjectionScript(resolution, []);
    expect(script.exportLines).toEqual([]);
  });

  it('builds varsExportLines from HO vars entries, single-quoted', () => {
    const resolution = makeResolution();
    const script = buildInjectionScript(resolution, ['FOO=bar']);
    expect(script.varsExportLines).toEqual([`export FOO='bar'`]);
  });

  it('builds existenceCheckLines with the correct grep-check pattern', () => {
    const resolution = makeResolution({
      granted: ['hf'],
      injections: [{ profileName: 'hf', varName: 'HF_TOKEN', filePath: '/home/operator/.secrets/hf-token.env' }],
    });

    const script = buildInjectionScript(resolution, []);
    expect(script.existenceCheckLines).toEqual([
      `if ! grep -q '^HF_TOKEN=' '/home/operator/.secrets/hf-token.env'; then echo "CREDENTIAL_NOT_CONFIGURED:HF_TOKEN"; exit 1; fi`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// checkLoginLifetime
// ---------------------------------------------------------------------------

describe('credentials.ts — checkLoginLifetime', () => {
  const NOW_MS = 1_800_000_000_000;
  const WORKER_LIMIT_SECS = 3600;
  const LIMIT_SOURCE = 'handoff timeout_secs';
  const NEEDED_UNTIL_MS = NOW_MS + (WORKER_LIMIT_SECS + LOGIN_END_MARGIN_SECS) * 1000;

  function bytesWith(expiresAt: unknown, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ claudeAiOauth: { expiresAt, ...extra } });
  }

  it('is ok when the login ends after the needed time', () => {
    const result = checkLoginLifetime({
      bytes: bytesWith(NEEDED_UNTIL_MS + 1000),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok when the login ends exactly at the needed time', () => {
    const result = checkLoginLifetime({
      bytes: bytesWith(NEEDED_UNTIL_MS),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses CREDENTIAL_EXPIRES_DURING_RUN with both ISO times, the limit and the source phrase when the login ends before the needed time', () => {
    const expiresAt = NEEDED_UNTIL_MS - 1000;
    const result = checkLoginLifetime({
      bytes: bytesWith(expiresAt),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('CREDENTIAL_EXPIRES_DURING_RUN');
    expect(result.message).toContain(new Date(expiresAt).toISOString());
    expect(result.message).toContain(new Date(NEEDED_UNTIL_MS).toISOString());
    expect(result.message).toContain(`${WORKER_LIMIT_SECS}s`);
    expect(result.message).toContain(LIMIT_SOURCE);
    const fitSecs = Math.floor((expiresAt - NOW_MS) / 1000) - LOGIN_END_MARGIN_SECS;
    expect(fitSecs).toBeGreaterThanOrEqual(60);
    expect(result.message).toContain(`set timeout_secs on the handoff to at most ${fitSecs}`);
  });

  it('omits the timeout_secs clause, but still names the renewal step, when fitSecs is below 60', () => {
    const shortWorkerLimitSecs = 60;
    const expiresAt = NOW_MS + 650_000;
    const result = checkLoginLifetime({
      bytes: bytesWith(expiresAt),
      nowMs: NOW_MS,
      workerLimitSecs: shortWorkerLimitSecs,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const fitSecs = Math.floor((expiresAt - NOW_MS) / 1000) - LOGIN_END_MARGIN_SECS;
    expect(fitSecs).toBeLessThan(60);
    expect(result.message).not.toContain('set timeout_secs on the handoff');
    expect(result.message).toContain('start or use a Claude Code session on this host');
  });

  it('is ok and never throws when claudeAiOauth is missing', () => {
    const result = checkLoginLifetime({
      bytes: JSON.stringify({}),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when expiresAt is missing', () => {
    const result = checkLoginLifetime({
      bytes: JSON.stringify({ claudeAiOauth: {} }),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when expiresAt is a string', () => {
    const result = checkLoginLifetime({
      bytes: bytesWith('not-a-number'),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when expiresAt is not a valid date (-1e20)', () => {
    const result = checkLoginLifetime({
      bytes: bytesWith(-1e20),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when the bytes are not JSON', () => {
    const result = checkLoginLifetime({
      bytes: 'not json at all',
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses and names a 1970 end time when expiresAt is given in seconds rather than milliseconds', () => {
    const result = checkLoginLifetime({
      bytes: bytesWith(1797245182),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('CREDENTIAL_EXPIRES_DURING_RUN');
    expect(result.message).toContain('1970');
  });

  it('never puts accessToken or refreshToken values into the message or the detail', () => {
    const accessTokenValue = 'planted-access-token-0123456789-abcdef';
    const refreshTokenValue = 'planted-refresh-token-0123456789-abcdef';
    const result = checkLoginLifetime({
      bytes: JSON.stringify({
        claudeAiOauth: {
          expiresAt: NEEDED_UNTIL_MS - 1000,
          accessToken: accessTokenValue,
          refreshToken: refreshTokenValue,
        },
      }),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CLAUDE_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).not.toContain(accessTokenValue);
    expect(result.message).not.toContain(refreshTokenValue);
    expect(JSON.stringify(result.detail)).not.toContain(accessTokenValue);
    expect(JSON.stringify(result.detail)).not.toContain(refreshTokenValue);
  });
});

// ---------------------------------------------------------------------------
// checkLoginLifetime — codex rule (CODEX_LOGIN_RULE)
// ---------------------------------------------------------------------------

describe('credentials.ts — checkLoginLifetime with CODEX_LOGIN_RULE', () => {
  const NOW_MS = 1_800_000_000_000;
  const WORKER_LIMIT_SECS = 3600;
  const LIMIT_SOURCE = 'handoff timeout_secs';
  const NEEDED_UNTIL_MS = NOW_MS + (WORKER_LIMIT_SECS + LOGIN_END_MARGIN_SECS) * 1000;

  function b64url(value: string): string {
    return Buffer.from(value, 'utf8').toString('base64url');
  }

  /** A minimal fixture access token: a real three-part JWT shape, payload holds only `exp`. */
  function tokenWithExp(exp: unknown): string {
    const header = b64url(JSON.stringify({ alg: 'none' }));
    const payload = b64url(JSON.stringify({ exp }));
    return `${header}.${payload}.sig`;
  }

  function bytesWithAccessToken(accessToken: unknown, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ tokens: { access_token: accessToken, ...extra } });
  }

  it('is ok when the login ends after the needed time', () => {
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken(tokenWithExp((NEEDED_UNTIL_MS + 1000) / 1000)),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses CREDENTIAL_EXPIRES_DURING_RUN naming the codex login and its file when the login ends before the needed time', () => {
    const exp = (NEEDED_UNTIL_MS - 1000) / 1000;
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken(tokenWithExp(exp)),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('CREDENTIAL_EXPIRES_DURING_RUN');
    expect(result.message.startsWith('The codex login in ~/.codex/auth.json ends at')).toBe(true);
    expect(result.message).toContain('codex login');
  });

  it('is ok and never throws when the access token has no dots', () => {
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken('not-a-jwt-at-all'),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when the access token payload is not base64url JSON', () => {
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken('aaa.!!!not-valid-base64url!!!.sig'),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when exp is a string', () => {
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken(tokenWithExp('not-a-number')),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('is ok and never throws when exp is not a valid date (-1e20)', () => {
    const result = checkLoginLifetime({
      bytes: bytesWithAccessToken(tokenWithExp(-1e20)),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(true);
  });

  it('never puts the access, refresh or id token values into the message or the detail', () => {
    const accessToken = tokenWithExp((NEEDED_UNTIL_MS - 1000) / 1000);
    const refreshTokenValue = 'planted-refresh-token-0123456789-fixture';
    const idTokenValue = 'planted-id-token-0123456789-fixture';
    const result = checkLoginLifetime({
      bytes: JSON.stringify({
        tokens: { access_token: accessToken, refresh_token: refreshTokenValue, id_token: idTokenValue },
      }),
      nowMs: NOW_MS,
      workerLimitSecs: WORKER_LIMIT_SECS,
      limitSource: LIMIT_SOURCE,
      rule: CODEX_LOGIN_RULE,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).not.toContain(accessToken);
    expect(result.message).not.toContain(refreshTokenValue);
    expect(result.message).not.toContain(idTokenValue);
    expect(JSON.stringify(result.detail)).not.toContain(accessToken);
    expect(JSON.stringify(result.detail)).not.toContain(refreshTokenValue);
    expect(JSON.stringify(result.detail)).not.toContain(idTokenValue);
  });
});
