/**
 * Claude Code adapter (WK-0073 landscape / T4 S6c; spec D10 / §8 adapter
 * interface: "Adapters may not gate, decide policy, touch credentials, or
 * build shell strings elsewhere" — the launcher owns all policy). This
 * module only reports the invocation shape and parses `claude -p`'s own
 * event stream, reading its final `result` event; it never spawns a
 * process itself.
 *
 * Key facts baked in from real `claude -p --output-format stream-json
 * --verbose` captures (DEC-0009 golden fixtures under
 * `tests/fixtures/claude-p-output*`):
 * - `--output-format stream-json` prints one JSON event per line on stdout
 *   (JSON-lines, like Pi/Codex — not a single buffered blob): a `system`
 *   event (subtype `init`), then `assistant`/`user`/`rate_limit_event`
 *   events as the turn runs, then a final `type: "result"` event, which is
 *   the only line this adapter reads. The CLI refuses `stream-json` under
 *   `-p` without `--verbose` ("Error: When using --print,
 *   --output-format=stream-json requires --verbose", CLI 2.1.290). The
 *   final event carries the same fields the old `--output-format json`
 *   object carried: `claude-p-output.txt` (a single-event capture of the
 *   old format) and the last line of `claude-p-output-stream-json.jsonl`
 *   have the same key set. Verified against
 *   `claude-p-output-model-not-found.txt` (error) and
 *   `claude-p-output-permission-denied.txt` (denied), each still a stream
 *   of one event.
 * - `is_error: true` (`claude-p-output-model-not-found.txt`, a bad model)
 *   is the only reliable error signal; the run's own `stop_reason` is
 *   misleading there (`"stop_sequence"` on a 404 API error) — this adapter
 *   reports `api_error_status` (stringified) when present, falling back to
 *   `terminal_reason`.
 * - A tool-permission denial does NOT set `is_error` — it surfaces only as
 *   a non-empty `permission_denials` array with `is_error: false` and a
 *   `result` string narrating the block
 *   (`claude-p-output-permission-denied.txt`). Trusting `is_error` alone
 *   would misreport a permission-blocked run as `completed`.
 * - `result` (string) carries the worker's final reply in EVERY observed
 *   case — success, error, and permission-denied all have it — so it is
 *   read as `lastAssistantText` unconditionally.
 * - The prompt is passed as a bare positional argument AFTER a `--`
 *   terminator, never inline as `-p`'s value — verified against
 *   agent-chassis's `composeClaudeArgv`
 *   (`workspace-agent-claude-launch-support.mjs:195-199`):
 *   `[...optionArgs, '--', prompt]`.
 */
import type { DispatchResult } from '../errors.js';
import { ok } from '../errors.js';
import type { ResolvedModel } from '../model-registry.js';
import type { LoginFileRule } from '../credentials.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Deep-clone a JSON-shaped value; never throws, never mutates its argument. */
function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) out[key] = cloneJsonValue(child);
    return out;
  }
  return value;
}

/**
 * Claude's login-end time: `claudeAiOauth.expiresAt` when it is a finite
 * number and a valid date, else `null`.
 */
function claudeEndMs(parsed: unknown): number | null {
  const claudeAiOauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
  const expiresAt = isRecord(claudeAiOauth) ? claudeAiOauth.expiresAt : undefined;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  if (Number.isNaN(new Date(expiresAt).getTime())) return null;
  return expiresAt;
}

/**
 * The jail's copy of a claude login: `claudeAiOauth.refreshToken` removed
 * when `claudeAiOauth` is an object; any other shape is returned as a copy,
 * unchanged. Never mutates its argument.
 */
function claudeJailCopy(parsed: unknown): unknown {
  const cloned = cloneJsonValue(parsed);
  if (!isRecord(cloned)) return cloned;
  const claudeAiOauth = cloned.claudeAiOauth;
  if (!isRecord(claudeAiOauth)) return cloned;
  const { refreshToken: _refreshToken, ...rest } = claudeAiOauth;
  return { ...cloned, claudeAiOauth: rest };
}

/**
 * This family's login-file rule (credentials.ts's `LoginFileRule`) -- the
 * one home of claude's end-time, jail-copy and renewal facts. `renew.argv`
 * builds claude's own smallest model-less call (`-p ok`, no tools, no MCP
 * config, no session persistence) so the CLI renews its login as a side
 * effect without doing any real work; `envDrop` removes the vars that would
 * make it authenticate with something other than its login file, or keep
 * that file in another folder than the one kb reads.
 */
export const CLAUDE_LOGIN_RULE: LoginFileRule = {
  endMs: claudeEndMs,
  jailCopy: claudeJailCopy,
  renew: {
    leadSeconds: 240,
    argv: (cli) => [cli, '-p', 'ok', '--tools', '', '--strict-mcp-config', '--no-session-persistence'],
    envDrop: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
  },
};

export interface ClaudeInvocation {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export interface ClaudeUsage {
  inputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
  outputTokens: number | null;
  /** `usage.cache_creation.ephemeral_1h_input_tokens` — the part of `cacheCreationInputTokens` written at the one-hour tier; `null` when `cache_creation` is absent (or carries no such field). */
  cacheCreationEphemeral1hInputTokens: number | null;
  /** `usage.output_tokens_details.thinking_tokens`; `null` when absent. */
  thinkingTokens: number | null;
}

export interface ClaudeResult {
  outcome: 'completed' | 'failed' | 'error';
  stopReason?: string;
  usage: ClaudeUsage;
  /**
   * The `result` field of Claude's JSON output — the worker's final reply,
   * present in every observed case (success, error, permission-denied).
   * The `kb-dispatch-recovery.v1` terminal-block extractor
   * (`recovery-block.ts`'s `extractRecoveryBlock`) reads from this field,
   * mirroring the Pi/Codex adapters' `lastAssistantText`.
   */
  lastAssistantText: string;
  /** `permission_denials.length` — non-zero flips `outcome` to `failed` even though Claude leaves `is_error: false` on a tool-permission block. */
  permissionDenials: number;
  numTurns: number;
  /**
   * Distinct `canonicalModel` values across the result line's `modelUsage`
   * entries, in first-seen order -- the model(s) the CLI actually ran, as
   * opposed to the configured `model_id`, which may be a CLI alias the
   * rate table has no row for. An entry whose `canonicalModel` is missing
   * or not a string adds nothing. Empty when `modelUsage` is absent, not an
   * object, or carries no entry with a string `canonicalModel`.
   */
  canonicalModels: string[];
}

// New v2 error code produced by this module; shares the ADAPTER_FAILED code
// already defined in errors.ts's DispatchErrorCode union (see adapters/pi.ts).
type AdapterErrorCode = 'ADAPTER_FAILED';

function fail<T = never>(message: string, detail?: unknown): DispatchResult<T> {
  return { ok: false, error: 'ADAPTER_FAILED' as AdapterErrorCode, message, detail } as unknown as DispatchResult<T>;
}

/**
 * Build the Claude invocation shape (argv + env + cwd) for a single run.
 * Facts only — this does not spawn anything; the launcher (pipeline.ts) does.
 *
 * The prompt is appended as a bare positional arg after `--`, matching
 * `claude`'s own argv-terminator contract (see module doc comment) rather
 * than being passed inline as `-p`'s value.
 *
 * `settingsPath` (D2 ruling 2, PLN-0004
 * `wiki/plans/PLN-0004/execution/mid_project_review_rulings.md:149-201`) is
 * threaded in rather than decided here (D10: adapters don't decide policy) —
 * pipeline.ts builds the settings.json content (the Edit() allow-list keyed
 * off write_scope) and passes its injected in-jail path here. When provided,
 * `--permission-mode default` replaces the old blanket `acceptEdits` bypass,
 * making that settings.json allow-list the sole grant, and `--settings
 * <settingsPath>` is added. When omitted, behavior is unchanged
 * (`--permission-mode acceptEdits`, no `--settings`) — backward compatible
 * for any caller that hasn't adopted the settings.json path yet.
 *
 * `effort` (WK-0122), when present, splices `--effort <level>` in BEFORE the
 * `--` terminator, verified via `claude --help` ("--effort <level>  Effort
 * level for the current session"). This is the adapter's own facts-only
 * report of Claude's one real invocation shape; the pipeline's separate,
 * config-driven splice into its hand-built exec line (pipeline.ts's
 * buildEffortArgs) is what actually runs, and currently produces the same
 * tokens for the claude family.
 */
export function buildInvocation(
  promptText: string,
  model: ResolvedModel,
  clonePath: string,
  settingsPath?: string,
  effort?: string,
): ClaudeInvocation {
  const env: Record<string, string> = {};
  if (model.apiKeyEnv) {
    // Placeholder reference only — the real value is sourced from secrets.env
    // at spawn time (mirrors adapters/pi.ts's convention), never assembled here.
    env[model.apiKeyEnv] = `$${model.apiKeyEnv}`;
  }

  const permissionArgs =
    settingsPath !== undefined
      ? ['--permission-mode', 'default', '--settings', settingsPath]
      : ['--permission-mode', 'acceptEdits'];

  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...permissionArgs,
    '--model',
    model.modelId,
  ];
  if (effort) {
    args.push('--effort', effort);
  }
  args.push('--', promptText);

  return {
    cmd: 'claude',
    args,
    env,
    cwd: clonePath,
  };
}

/**
 * Extract usage numbers from the parsed result object — `usage.*` token
 * counts only; the sibling top-level `total_cost_usd` is never read (it is
 * the CLI's own list-price estimate, not a bill — the only billed-cost
 * source is the forwarder's provider-usage tap, pipeline.ts). A result line
 * with NO `usage` object at all reports every token category `null` (item
 * 4's `no_usage` case) rather than a fabricated 0. When `usage` IS present,
 * each of its own known fields defaults to 0 when missing/non-numeric —
 * defensive, since a hand-derived edge-case fixture (DEC-0009 §3: mutated
 * from a real capture) may carry a partial object — except
 * `cache_creation.ephemeral_1h_input_tokens` and
 * `output_tokens_details.thinking_tokens`, which are `null` when absent
 * (never reported, never fabricated).
 */
function extractUsage(event: Record<string, unknown>): ClaudeUsage {
  const usage = isRecord(event.usage) ? event.usage : null;
  if (usage === null) {
    return {
      inputTokens: null,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
      outputTokens: null,
      cacheCreationEphemeral1hInputTokens: null,
      thinkingTokens: null,
    };
  }
  const cacheCreation = isRecord(usage.cache_creation) ? usage.cache_creation : null;
  const outputTokensDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : null;
  return {
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    cacheCreationInputTokens:
      typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0,
    cacheReadInputTokens: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    cacheCreationEphemeral1hInputTokens:
      cacheCreation && typeof cacheCreation.ephemeral_1h_input_tokens === 'number'
        ? cacheCreation.ephemeral_1h_input_tokens
        : null,
    thinkingTokens:
      outputTokensDetails && typeof outputTokensDetails.thinking_tokens === 'number'
        ? outputTokensDetails.thinking_tokens
        : null,
  };
}

/**
 * Distinct `canonicalModel` values across `modelUsage`'s entries, in
 * first-seen order (object key order follows the parsed JSON's own
 * insertion order) -- the model(s) the CLI actually ran. An entry without a
 * string `canonicalModel` adds nothing; a repeated value is not added twice.
 */
function extractCanonicalModels(event: Record<string, unknown>): string[] {
  const modelUsage = isRecord(event.modelUsage) ? event.modelUsage : null;
  if (modelUsage === null) return [];
  const seen = new Set<string>();
  const canonicalModels: string[] = [];
  for (const entry of Object.values(modelUsage)) {
    if (!isRecord(entry)) continue;
    const canonicalModel = entry.canonicalModel;
    if (typeof canonicalModel === 'string' && !seen.has(canonicalModel)) {
      seen.add(canonicalModel);
      canonicalModels.push(canonicalModel);
    }
  }
  return canonicalModels;
}

/**
 * Parse `claude -p --output-format stream-json --verbose`'s stdout — JSON
 * lines, one event per line (like Pi/Codex). The result event is the LAST
 * line whose `type` is `"result"`; every other line (`system`, `assistant`,
 * `user`, `rate_limit_event`, and any blank or non-JSON line) is skipped.
 * A stdout that is one result object on one line (every existing claude
 * capture predating this stream format) is a stream of one event and
 * parses the same way. Returns ADAPTER_FAILED only when no line is a
 * result event (e.g. the CLI crashed before emitting one).
 */
export function parseClaudeOutput(stdout: string): DispatchResult<ClaudeResult> {
  const lines = stdout.split('\n');
  let event: Record<string, unknown> | undefined;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(parsed) && parsed.type === 'result') {
      event = parsed;
    }
  }

  if (event === undefined) {
    return fail('Claude stdout held no result event.', {
      rawLength: stdout.length,
      lineCount: lines.length,
    });
  }

  const usage = extractUsage(event);
  const lastAssistantText = typeof event.result === 'string' ? event.result : '';
  const numTurns = typeof event.num_turns === 'number' ? event.num_turns : 0;
  const permissionDenials = Array.isArray(event.permission_denials) ? event.permission_denials.length : 0;
  const canonicalModels = extractCanonicalModels(event);

  if (event.is_error === true) {
    // The run's own `stop_reason` can be misleading on an API error (e.g.
    // "stop_sequence" on a 404 — see module doc comment), so the error path
    // reports `api_error_status` first, falling back to `terminal_reason`.
    const stopReason =
      event.api_error_status !== null && event.api_error_status !== undefined
        ? String(event.api_error_status)
        : typeof event.terminal_reason === 'string'
          ? event.terminal_reason
          : undefined;
    return ok({ outcome: 'error', stopReason, usage, lastAssistantText, permissionDenials, numTurns, canonicalModels });
  }

  if (permissionDenials > 0) {
    // `is_error` stays false on a tool-permission block — only the
    // non-empty `permission_denials` array reveals the failure (module doc
    // comment).
    return ok({
      outcome: 'failed',
      stopReason: 'permission_denied',
      usage,
      lastAssistantText,
      permissionDenials,
      numTurns,
      canonicalModels,
    });
  }

  return ok({
    outcome: 'completed',
    stopReason: typeof event.stop_reason === 'string' ? event.stop_reason : undefined,
    usage,
    lastAssistantText,
    permissionDenials,
    numTurns,
    canonicalModels,
  });
}
