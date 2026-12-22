/**
 * S6c — Codex and Claude adapter parsing (adapters/codex.ts, adapters/claude.ts)
 * plus the T33 family-aware pipeline's one deterministic, unit-testable seam:
 * model-registry.ts's `resolveModelFromConfig` threading backends.json's
 * `family` field through to `ResolvedModel.family`, which is what
 * pipeline.ts's `model.family === 'codex' | 'claude'` branching (step 10)
 * actually switches on.
 *
 * Golden fixtures (DEC-0009, real unedited captures) under `tests/fixtures/`:
 *  - `codex-exec-output-stream-json.jsonl` — `codex exec --json` success.
 *  - `codex-exec-output-model-not-found.txt` — plain-text (no `--json`) 400
 *    error banner; exercises the adapter's ADAPTER_FAILED path, not event
 *    parsing (adapters/codex.ts's own module doc comment).
 *  - `claude-p-output.txt` — `claude -p --output-format json` success.
 *  - `claude-p-output-model-not-found.txt` — `is_error: true`, 404 API error.
 *  - `claude-p-output-permission-denied.txt` — `is_error: false` but a
 *    non-empty `permission_denials` array (module doc: "is_error stays false
 *    on a tool-permission block").
 *  - `claude-p-output-with-effort.txt` / `codex-exec-output-with-effort.jsonl`
 *    (WK-0122) — `claude -p --effort high --output-format json` /
 *    `codex exec "echo hello" --sandbox read-only -c model_reasoning_effort=high
 *    --json`. Confirms the WK-0122 design note: neither shape carries a
 *    direct effort/level echo field — only token counts (`usage.output_tokens`
 *    for claude, `usage.reasoning_output_tokens` for codex) — so the response
 *    doc's `effort_requested` field is correctly sourced from deterministic
 *    pipeline opts (capture.ts), never from parsed worker output.
 *
 * No personal/absolute paths appear in this file (WK-0043) — fixture paths
 * are resolved relative to this test file via `__dirname` (this file compiles
 * to CommonJS under NodeNext, same as dispatch-v2-compaction.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseCodexOutput, buildInvocation as buildCodexInvocation, CODEX_LOGIN_RULE, CODEX_JAIL_REFRESH_PLACEHOLDER } from '../packages/dispatch-core/src/adapters/codex.js';
import { parseClaudeOutput, buildInvocation as buildClaudeInvocation, CLAUDE_LOGIN_RULE } from '../packages/dispatch-core/src/adapters/claude.js';
import { resolveModelFromConfig, type ResolvedModel } from '../packages/dispatch-core/src/model-registry.js';
import { writeHostConfig } from './helpers/host-config-fixture.js';

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeResolvedModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    slug: 'gpt-5.5',
    backend: 'codex',
    family: 'codex',
    modelId: 'gpt-5.5',
    baseUrl: null,
    apiKeyEnv: null,
    secretsFile: null,
    availableOn: ['codex'],
    contextWindow: 131072,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// adapters/codex.ts — parseCodexOutput, golden fixture + edge cases
// ---------------------------------------------------------------------------

describe('adapters/codex.ts — parseCodexOutput (S6c, golden fixture)', () => {
  it('parses the golden success fixture (turn.completed usage + last agent_message)', () => {
    const fixturePath = join(__dirname, 'fixtures', 'codex-exec-output-stream-json.jsonl');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.outcome).toBe('completed');
    // turn.completed's usage object, verbatim from the fixture's last line.
    const { usage } = result.data;
    if (!usage) throw new Error('expected a turn.completed usage object');
    expect(usage.inputTokens).toBe(92367);
    expect(usage.outputTokens).toBeGreaterThan(0);
    expect(result.data.lastAssistantText.length).toBeGreaterThan(0);
    // The LAST item.completed/agent_message in the stream (item_17), not an
    // earlier intermediate narration step — proves the "overwritten on every
    // agent_message" semantics the adapter's doc comment claims, not just
    // "some text got extracted".
    expect(result.data.lastAssistantText).toContain('Step 4 of 4 done');
  });

  it('returns ADAPTER_FAILED for plain-text (non-JSON, no --json flag) output', () => {
    const fixturePath = join(__dirname, 'fixtures', 'codex-exec-output-model-not-found.txt');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADAPTER_FAILED');
  });

  it('WK-0122 DEC-0009: parses the with-effort capture, and it carries no effort echo field', () => {
    const fixturePath = join(__dirname, 'fixtures', 'codex-exec-output-with-effort.jsonl');
    const stdout = readFileSync(fixturePath, 'utf8');
    const raw = stdout.trim();

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('completed');
    expect(result.data.lastAssistantText).toBe('hello');
    // Real capture from `codex exec "echo hello" --sandbox read-only
    // -c model_reasoning_effort=high --json` — reasoning tokens ride the
    // usual usage object; no distinct "effort"/"reasoning_effort" echo field
    // exists anywhere in the stream (verifies the WK-0122 design note).
    expect(raw).not.toContain('"effort"');
    expect(raw).not.toContain('"reasoning_effort"');
    expect(raw).toContain('reasoning_output_tokens');
  });

  it('reports error/turn_failed for the real failed-turn capture', () => {
    const stdout = readFileSync(join(__dirname, 'fixtures', 'codex-exec-output-turn-failed.jsonl'), 'utf8');

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('error');
    expect(result.data.stopReason).toBe('turn_failed');
  });

  it('reports failed/no_turn_completed for a stream with events but no turn-ending event', () => {
    const stdout = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"partial"}}',
    ].join('\n');

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('no_turn_completed');
  });

  it('reports error for a turn.failed after an agent_message and keeps the text', () => {
    const stdout = [
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"half a review"}}',
      '{"type":"turn.failed","error":{"message":"stream disconnected"}}',
    ].join('\n');

    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('error');
    expect(result.data.lastAssistantText).toBe('half a review');
  });

  it('reports failed/empty_stream for empty input', () => {
    const result = parseCodexOutput('');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('empty_stream');
  });
});

// ---------------------------------------------------------------------------
// adapters/codex.ts — buildInvocation
// ---------------------------------------------------------------------------

describe('adapters/codex.ts — buildInvocation', () => {
  it('builds the exec argv with sandbox/json/output/model flags', () => {
    const model = makeResolvedModel({ family: 'codex', modelId: 'gpt-5.5' });
    const clonePath = '/tmp/kb-codex-clone';
    const outputPath = '/tmp/codex-last-message.txt';

    const result = buildCodexInvocation('Test prompt text', model, clonePath, outputPath, 'workspace-write');

    expect(result.cmd).toBe('codex');
    expect(result.args).toContain('exec');
    expect(result.args).toContain('--sandbox');
    expect(result.args).toContain('workspace-write');
    expect(result.args).toContain('--json');
    expect(result.args).toContain('-o');
    expect(result.args).toContain('--model');
    expect(result.args).toContain('gpt-5.5');
    expect(result.cwd).toBe(clonePath);
  });

  it('WK-0122: splices -c model_reasoning_effort=<level> when effort is supplied', () => {
    const model = makeResolvedModel({ family: 'codex', modelId: 'gpt-5.5' });
    const clonePath = '/tmp/kb-codex-clone';
    const outputPath = '/tmp/codex-last-message.txt';

    const result = buildCodexInvocation('Test prompt text', model, clonePath, outputPath, 'workspace-write', 'high');

    expect(result.args).toContain('-c');
    expect(result.args).toContain('model_reasoning_effort=high');
    // No quotes around the value (WK-0069 note).
    expect(result.args).not.toContain('model_reasoning_effort="high"');
  });

  it('WK-0122: omits -c/model_reasoning_effort entirely when effort is not supplied', () => {
    const model = makeResolvedModel({ family: 'codex', modelId: 'gpt-5.5' });
    const clonePath = '/tmp/kb-codex-clone';
    const outputPath = '/tmp/codex-last-message.txt';

    const result = buildCodexInvocation('Test prompt text', model, clonePath, outputPath, 'workspace-write');

    expect(result.args).not.toContain('-c');
    expect(result.args.some((arg) => arg.startsWith('model_reasoning_effort='))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// adapters/claude.ts — parseClaudeOutput, golden fixtures
// ---------------------------------------------------------------------------

describe('adapters/claude.ts — parseClaudeOutput (S6c, golden fixtures)', () => {
  it('parses the golden success fixture (completed, cost/tokens/result present)', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output.txt');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.outcome).toBe('completed');
    // adapters/claude.ts no longer reads a dollar figure at all (total_cost_usd
    // is the CLI's own list-price estimate, not a bill) — the field is gone.
    expect(result.data.usage).not.toHaveProperty('costUsd');
    expect(result.data.usage.outputTokens).toBeGreaterThan(0);
    expect(result.data.lastAssistantText.length).toBeGreaterThan(0);
    expect(result.data.lastAssistantText).toContain('Files created');
    expect(result.data.permissionDenials).toBe(0);
    expect(result.data.numTurns).toBeGreaterThan(0);
    // The run's result line reports the model it actually ran, in first-seen
    // order, distinct — the configured model_id may be a CLI alias the rate
    // table has no row for; this is what the rate lookup uses instead.
    expect(result.data.canonicalModels).toEqual(['claude-sonnet-5']);
  });

  it('reports the canonical model, not its [1m]-suffixed modelUsage key', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-json-schema-report.json');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.canonicalModels).toEqual(['claude-opus-5-5']);
  });

  it('parses the model-not-found fixture as an error with the 404 status as stopReason', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-model-not-found.txt');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.outcome).toBe('error');
    expect(result.data.stopReason).toContain('404');
    // An empty modelUsage object (no run ever reached a model) reports no
    // canonical models at all, never a fabricated one.
    expect(result.data.canonicalModels).toEqual([]);
  });

  it('parses the permission-denied fixture as failed, despite is_error: false', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-permission-denied.txt');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.outcome).toBe('failed');
    expect(result.data.stopReason).toBe('permission_denied');
    expect(result.data.permissionDenials).toBeGreaterThan(0);
  });

  it('returns ADAPTER_FAILED for non-JSON input', () => {
    const result = parseClaudeOutput('not json at all');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADAPTER_FAILED');
  });

  it('WK-0122 DEC-0009: parses the with-effort capture, and it carries no effort echo field', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-with-effort.txt');
    const stdout = readFileSync(fixturePath, 'utf8');

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.outcome).toBe('completed');
    // Real capture from `claude -p --effort high --output-format json` — no
    // distinct "effort"/"level" echo field exists anywhere in the result
    // object (verifies the WK-0122 design note); only usage/cost counts do.
    expect(stdout).not.toContain('"effort"');
    expect(stdout).not.toContain('"reasoning_effort"');
    expect(result.data.usage.outputTokens).toBeGreaterThan(0);
  });

  it('parses the full stream-json golden fixture, reading the LAST line as the result event', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-stream-json.jsonl');
    const stdout = readFileSync(fixturePath, 'utf8');
    const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
    const lastLine = JSON.parse(lines[lines.length - 1]);

    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.outcome).toBe('completed');
    expect(result.data.lastAssistantText).toBe(lastLine.result);
    expect(result.data.usage.outputTokens).toBe(lastLine.usage.output_tokens);
  });

  it('returns ADAPTER_FAILED for the stream-json fixture with its last line (the result event) removed', () => {
    const fixturePath = join(__dirname, 'fixtures', 'claude-p-output-stream-json.jsonl');
    const stdout = readFileSync(fixturePath, 'utf8');
    const lines = stdout.split('\n').filter((line) => line.trim().length > 0);
    const withoutResult = lines.slice(0, -1).join('\n');

    const result = parseClaudeOutput(withoutResult);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('ADAPTER_FAILED');
  });
});

// ---------------------------------------------------------------------------
// adapters/claude.ts — buildInvocation
// ---------------------------------------------------------------------------

describe('adapters/claude.ts — buildInvocation', () => {
  it('builds the -p argv with the prompt as the last positional arg after --', () => {
    const model = makeResolvedModel({
      family: 'claude',
      backend: 'claude',
      slug: 'claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      availableOn: ['claude'],
    });
    const clonePath = '/tmp/kb-claude-clone';
    const promptText = 'Test prompt text';

    const result = buildClaudeInvocation(promptText, model, clonePath);

    expect(result.cmd).toBe('claude');
    expect(result.args).toContain('-p');
    expect(result.args).toContain('--output-format');
    expect(result.args).toContain('stream-json');
    expect(result.args).toContain('--verbose');
    expect(result.args).toContain('--permission-mode');
    expect(result.args).toContain('acceptEdits');
    expect(result.args).toContain('--model');
    expect(result.args).toContain('claude-sonnet-5');
    expect(result.args).toContain('--');
    expect(result.args[result.args.length - 1]).toBe(promptText);
    expect(result.args[result.args.indexOf('--output-format') + 1]).toBe('stream-json');
  });

  it('WK-0122: splices --effort <level> before the -- terminator when effort is supplied', () => {
    const model = makeResolvedModel({
      family: 'claude',
      backend: 'claude',
      slug: 'claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      availableOn: ['claude'],
    });
    const clonePath = '/tmp/kb-claude-clone';
    const promptText = 'Test prompt text';

    const result = buildClaudeInvocation(promptText, model, clonePath, undefined, 'high');

    expect(result.args).toContain('--effort');
    expect(result.args).toContain('high');
    // The prompt must stay the LAST positional arg after -- (DEC-0024) — effort
    // must not land after the terminator alongside it.
    expect(result.args[result.args.length - 1]).toBe(promptText);
    expect(result.args[result.args.length - 2]).toBe('--');
    const effortIdx = result.args.indexOf('--effort');
    const terminatorIdx = result.args.indexOf('--');
    expect(effortIdx).toBeLessThan(terminatorIdx);
  });

  it('WK-0122: omits --effort entirely when effort is not supplied', () => {
    const model = makeResolvedModel({
      family: 'claude',
      backend: 'claude',
      slug: 'claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      availableOn: ['claude'],
    });
    const clonePath = '/tmp/kb-claude-clone';
    const promptText = 'Test prompt text';

    const result = buildClaudeInvocation(promptText, model, clonePath);

    expect(result.args).not.toContain('--effort');
  });
});

// ---------------------------------------------------------------------------
// model-registry.ts — resolveModelFromConfig threads a codex-family backend
// through (T33 family-aware pipeline). dispatch-v2-registry.test.ts already
// covers the pre-existing "pi" family; this adds the one new case pipeline.ts's
// branching now depends on: a family whose backend legitimately has a null
// base_url (codex/claude CLIs reach their SaaS provider directly).
// ---------------------------------------------------------------------------

describe('model-registry.ts — resolveModelFromConfig threads codex family through (T33)', () => {
  it('resolves a codex-family backend with a null base_url', async () => {
    const dir = await createTempDir('kb-model-registry-codex-');
    try {
      const configDir = join(dir, 'wiki', '.dispatch');
      await mkdir(configDir, { recursive: true });
      await writeFile(
        join(configDir, 'models.json'),
        JSON.stringify({ 'gpt-5.5': { available_on: ['codex'], model_id: 'gpt-5.5' } }),
        'utf8',
      );
      await writeFile(
        join(configDir, 'backends.json'),
        JSON.stringify({ codex: { family: 'codex', base_url: null, api_key_env: null } }),
        'utf8',
      );
      await writeHostConfig({ backends: { codex: null } });

      const result = await resolveModelFromConfig(dir, 'gpt-5.5', 'codex');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.family).toBe('codex');
      expect(result.data.baseUrl).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// adapters/claude.ts — CLAUDE_LOGIN_RULE (WK-9336 fixture: jailCopy/endMs facts)
// ---------------------------------------------------------------------------

describe('adapters/claude.ts — CLAUDE_LOGIN_RULE', () => {
  it('jailCopy removes only claudeAiOauth.refreshToken, keeping every other field', () => {
    const input = {
      claudeAiOauth: {
        accessToken: 'planted-claude-access-0123456789',
        refreshToken: 'planted-claude-refresh-0123456789',
        expiresAt: 123,
      },
      otherField: 'kept',
    };
    const copy = CLAUDE_LOGIN_RULE.jailCopy(input) as Record<string, unknown>;
    expect(copy).toEqual({
      claudeAiOauth: { accessToken: 'planted-claude-access-0123456789', expiresAt: 123 },
      otherField: 'kept',
    });
    // The input is never mutated.
    expect(input.claudeAiOauth.refreshToken).toBe('planted-claude-refresh-0123456789');
  });

  it('jailCopy returns non-object input unchanged', () => {
    expect(CLAUDE_LOGIN_RULE.jailCopy(null)).toBeNull();
    expect(CLAUDE_LOGIN_RULE.jailCopy('a string')).toBe('a string');
    expect(CLAUDE_LOGIN_RULE.jailCopy(42)).toBe(42);
    expect(CLAUDE_LOGIN_RULE.jailCopy([1, 2])).toEqual([1, 2]);
  });

  it('jailCopy returns a copy unchanged when claudeAiOauth is not an object', () => {
    const input = { claudeAiOauth: 'not-an-object' };
    expect(CLAUDE_LOGIN_RULE.jailCopy(input)).toEqual(input);
  });

  it('endMs reads claudeAiOauth.expiresAt when it is a finite number and a valid date', () => {
    expect(CLAUDE_LOGIN_RULE.endMs({ claudeAiOauth: { expiresAt: 1_800_000_000_000 } })).toBe(1_800_000_000_000);
  });

  it('endMs is null and never throws for a missing or invalid expiresAt', () => {
    expect(CLAUDE_LOGIN_RULE.endMs({})).toBeNull();
    expect(CLAUDE_LOGIN_RULE.endMs({ claudeAiOauth: {} })).toBeNull();
    expect(CLAUDE_LOGIN_RULE.endMs({ claudeAiOauth: { expiresAt: 'not-a-number' } })).toBeNull();
    expect(CLAUDE_LOGIN_RULE.endMs({ claudeAiOauth: { expiresAt: -1e20 } })).toBeNull();
    expect(CLAUDE_LOGIN_RULE.endMs(null)).toBeNull();
    expect(CLAUDE_LOGIN_RULE.endMs('not an object')).toBeNull();
  });

  it('renew.argv builds the exact model-less claude call, and leadSeconds is 240', () => {
    expect(CLAUDE_LOGIN_RULE.renew.leadSeconds).toBe(240);
    expect(CLAUDE_LOGIN_RULE.renew.argv('/x/cli')).toEqual([
      '/x/cli',
      '-p',
      'ok',
      '--tools',
      '',
      '--strict-mcp-config',
      '--no-session-persistence',
    ]);
  });
});

// ---------------------------------------------------------------------------
// adapters/codex.ts — CODEX_LOGIN_RULE (WK-9336 fixture: jailCopy/endMs facts)
// ---------------------------------------------------------------------------

describe('adapters/codex.ts — CODEX_LOGIN_RULE', () => {
  function b64url(value: string): string {
    return Buffer.from(value, 'utf8').toString('base64url');
  }

  function tokenWithExp(exp: unknown): string {
    return `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify({ exp }))}.sig`;
  }

  it('jailCopy replaces only tokens.refresh_token with the placeholder, keeping every other field', () => {
    const input = {
      tokens: {
        access_token: 'planted-codex-access-0123456789',
        refresh_token: 'planted-codex-refresh-0123456789',
      },
      otherField: 'kept',
    };
    const copy = CODEX_LOGIN_RULE.jailCopy(input) as Record<string, unknown>;
    expect(copy).toEqual({
      tokens: { access_token: 'planted-codex-access-0123456789', refresh_token: CODEX_JAIL_REFRESH_PLACEHOLDER },
      otherField: 'kept',
    });
    // The input is never mutated.
    expect(input.tokens.refresh_token).toBe('planted-codex-refresh-0123456789');
  });

  it('jailCopy adds the placeholder refresh_token when tokens carries none', () => {
    const input = { tokens: { access_token: 'planted-codex-access-0123456789' } };
    const copy = CODEX_LOGIN_RULE.jailCopy(input) as Record<string, unknown>;
    expect(copy).toEqual({
      tokens: { access_token: 'planted-codex-access-0123456789', refresh_token: CODEX_JAIL_REFRESH_PLACEHOLDER },
    });
  });

  it('jailCopy returns non-object input unchanged', () => {
    expect(CODEX_LOGIN_RULE.jailCopy(null)).toBeNull();
    expect(CODEX_LOGIN_RULE.jailCopy('a string')).toBe('a string');
    expect(CODEX_LOGIN_RULE.jailCopy(42)).toBe(42);
    expect(CODEX_LOGIN_RULE.jailCopy([1, 2])).toEqual([1, 2]);
  });

  it('jailCopy returns a copy unchanged when tokens is not an object', () => {
    const input = { tokens: 'not-an-object' };
    expect(CODEX_LOGIN_RULE.jailCopy(input)).toEqual(input);
  });

  it('endMs reads exp from the access token JWT payload', () => {
    const exp = 1_800_000_000;
    expect(CODEX_LOGIN_RULE.endMs({ tokens: { access_token: tokenWithExp(exp) } })).toBe(exp * 1000);
  });

  it('endMs is null and never throws for every malformed shape', () => {
    expect(CODEX_LOGIN_RULE.endMs({})).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs({ tokens: {} })).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs({ tokens: { access_token: 'no-dots-here' } })).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs({ tokens: { access_token: 'a.!!!not-base64url!!!.sig' } })).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs({ tokens: { access_token: tokenWithExp('not-a-number') } })).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs({ tokens: { access_token: tokenWithExp(-1e20) } })).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs(null)).toBeNull();
    expect(CODEX_LOGIN_RULE.endMs('not an object')).toBeNull();
  });

  it('renew.argv builds the exact model-less codex call, and leadSeconds is 240', () => {
    expect(CODEX_LOGIN_RULE.renew.leadSeconds).toBe(240);
    expect(CODEX_LOGIN_RULE.renew.argv('/x/cli')).toEqual([
      '/x/cli',
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      'ok',
    ]);
  });
});
