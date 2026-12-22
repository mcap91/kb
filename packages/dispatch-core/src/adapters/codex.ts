/**
 * Codex coding-agent adapter (WK-0073 landscape / T33 family; spec D10 / §8
 * adapter interface: "Adapters may not gate, decide policy, touch
 * credentials, or build shell strings elsewhere" — the launcher owns all
 * policy). This module only reports the invocation shape and parses Codex's
 * own JSON-lines event stream (`codex exec --json`); it never spawns a
 * process itself.
 *
 * Key facts baked in from real `codex exec` captures (DEC-0009 golden
 * fixtures under `tests/fixtures/codex-exec-output-*`):
 * - The CLI default sandbox is read-only; `tests/fixtures/codex-exec-output-
 *   permission-denied.txt` captures a write attempt under `read-only`: the
 *   model narrates the patch, `codex_core::tools::router` logs `patch
 *   rejected: writing is blocked by read-only sandbox`, and no file is ever
 *   written — this is why advisory modes (code_review/redteam/research),
 *   which get no write_scope at all, still pass `read-only`. Implement-mode
 *   runs pass `danger-full-access` (D2 ruling 2, PLN-0004
 *   `wiki/plans/PLN-0004/execution/mid_project_review_rulings.md:149-201`):
 *   bwrap's own exact-file kernel binds (`jail.ts`'s
 *   `deriveExactFileMounts`) are the real enforcement boundary, so Codex's
 *   own `workspace-write` sandbox would only double-restrict inside a jail
 *   that already confines it.
 * - `--json` produces JSON-lines events on stdout. Exit code is 0 for BOTH a
 *   successful run and a sandbox-blocked run (same fixture) — never usable
 *   alone as an outcome signal, mirroring the Pi adapter.
 *   The stream's turn-ending events are the outcome signal: a successful run
 *   ends with `turn.completed` (`codex-exec-output-stream-json.jsonl`), a run
 *   whose model call failed ends with `turn.failed`
 *   (`codex-exec-output-turn-failed.jsonl`, exit code 1). A sandbox-blocked
 *   run still ends with `turn.completed`, so it stays `completed`.
 * - `-o <file>` mirrors the run's last agent_message text to a file; this
 *   adapter reports that path in the invocation shape (`outputLastMessagePath`)
 *   but never reads or writes it itself.
 * - `turn.completed` carries the run's token `usage` object — verified
 *   against `tests/fixtures/codex-exec-output-stream-json.jsonl`:
 *   `{input_tokens, cached_input_tokens, cache_write_input_tokens,
 *   output_tokens, reasoning_output_tokens}`. There is no cost figure in
 *   Codex output (unlike Pi/Claude).
 * - `item.completed` events of `type: "agent_message"` carry a plain string
 *   `.text` field (not a content-block array like Pi's `message_end`) — the
 *   worker's narration for one step. The LAST such item in the stream is the
 *   worker's final reply (recovery-block source), mirroring Pi's
 *   `lastAssistantText`.
 * - The model-not-found and permission-denied fixtures are captured WITHOUT
 *   `--json` (human-readable banner/narration text, no JSON on any line) —
 *   they exercise this adapter's ADAPTER_FAILED path, not event parsing.
 */
import type { DispatchResult } from '../errors.js';
import { ok } from '../errors.js';
import type { ResolvedModel } from '../model-registry.js';
import { normalizeRawTokenCounts, type WorkerUsageDetail } from '../capture.js';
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
 * Codex's login-end time: `tokens.access_token` is a JWT whose middle
 * (second) dot-separated part, base64url-decoded and parsed as JSON, holds
 * a finite numeric `exp` (seconds since epoch); any other shape -- not a
 * string, not three dot-separated parts, not base64url JSON, `exp` not a
 * finite number, or the resulting date invalid -- gives `null`.
 */
function codexEndMs(parsed: unknown): number | null {
  const tokens = isRecord(parsed) ? parsed.tokens : undefined;
  const accessToken = isRecord(tokens) ? tokens.access_token : undefined;
  if (typeof accessToken !== 'string') return null;
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  let payloadJson: string;
  try {
    payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
  } catch {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const exp = isRecord(payload) ? payload.exp : undefined;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
  const endMs = exp * 1000;
  if (Number.isNaN(new Date(endMs).getTime())) return null;
  return endMs;
}

/** The placeholder value the jail copy of a codex login carries in place of its real refresh token. */
export const CODEX_JAIL_REFRESH_PLACEHOLDER = 'kb-jail-placeholder';

/**
 * The jail's copy of a codex login: `tokens.refresh_token` set to
 * `CODEX_JAIL_REFRESH_PLACEHOLDER` when `tokens` is an object (set even
 * when the key is absent); any other shape is returned as a copy,
 * unchanged. Never mutates its argument.
 */
function codexJailCopy(parsed: unknown): unknown {
  const cloned = cloneJsonValue(parsed);
  if (!isRecord(cloned)) return cloned;
  const tokens = cloned.tokens;
  if (!isRecord(tokens)) return cloned;
  return { ...cloned, tokens: { ...tokens, refresh_token: CODEX_JAIL_REFRESH_PLACEHOLDER } };
}

/**
 * This family's login-file rule (credentials.ts's `LoginFileRule`) -- the
 * one home of codex's end-time, jail-copy and renewal facts. `renew.argv`
 * builds codex's own smallest model-less call (`exec ok`, read-only
 * sandbox, no git-repo check) so the CLI renews its login as a side effect
 * without doing any real work; `envDrop` removes the vars that would make
 * it authenticate with something other than its login file, or keep that
 * file in another folder than the one kb reads.
 */
export const CODEX_LOGIN_RULE: LoginFileRule = {
  endMs: codexEndMs,
  jailCopy: codexJailCopy,
  renew: {
    leadSeconds: 240,
    argv: (cli) => [cli, 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'ok'],
    envDrop: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME'],
  },
};

export interface CodexInvocation {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Path passed to `-o`; Codex mirrors the last agent_message text here — the recovery-block extractor reads from this path. */
  outputLastMessagePath: string;
}

export interface CodexUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** `cache_write_input_tokens` from the `turn.completed` usage object, as given; `null` when the object lacks that field. */
  cacheWriteInputTokens: number | null;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface CodexResult {
  outcome: 'completed' | 'failed' | 'error';
  stopReason?: string;
  /** `null` when the stream carried no `turn.completed` usage object at all (empty stream, no turn completed, or a failed turn with no prior usage) — distinct from a usage object whose fields are individually zero. */
  usage: CodexUsage | null;
  /**
   * `.text` of the LAST `item.completed` event with `item.type ===
   * "agent_message"` in the stream — the worker's final reply. `''` when the
   * stream carried no `agent_message` item at all.
   *
   * The `kb-dispatch-recovery.v1` terminal-block extractor
   * (`recovery-block.ts`'s `extractRecoveryBlock`) reads from THIS field, not
   * a whole-stream concatenation — an agentic worker narrates intermediate
   * steps before producing its terminal fenced block, so isolating the final
   * message here (in the one place that already walks the event stream, D10
   * facts-only) mirrors the Pi adapter's `lastAssistantText`.
   */
  lastAssistantText: string;
}

// New v2 error code produced by this module; shares the ADAPTER_FAILED code
// already defined in errors.ts's DispatchErrorCode union (see adapters/pi.ts).
type AdapterErrorCode = 'ADAPTER_FAILED';

function fail<T = never>(message: string, detail?: unknown): DispatchResult<T> {
  return { ok: false, error: 'ADAPTER_FAILED' as AdapterErrorCode, message, detail } as unknown as DispatchResult<T>;
}

/**
 * Build the Codex invocation shape (argv + env + cwd) for a single run.
 * Facts only — this does not spawn anything; the launcher (pipeline.ts) does.
 *
 * `sandbox` is threaded in rather than decided here (D10: adapters don't
 * decide policy) — callers pass `danger-full-access` for implement mode
 * (D2 ruling 2 — bwrap is the enforcement; Codex's own sandbox would
 * double-restrict) and `read-only` for advisory modes
 * (code_review/redteam/research). `workspace-write` remains a valid value
 * this adapter will pass through unchanged; no caller in this codebase
 * currently selects it.
 *
 * `effort` (WK-0122), when present, appends `-c model_reasoning_effort=<level>`
 * — no quotes around the value (WK-0069 note: codex's `-c` parser accepts a
 * bare `key=value` token). This is the adapter's own facts-only report of
 * Codex's one real invocation shape; the pipeline's separate, config-driven
 * splice into its hand-built exec line (pipeline.ts's buildEffortArgs) is
 * what actually runs, and currently produces the same tokens for the codex
 * family.
 */
export function buildInvocation(
  promptText: string,
  model: ResolvedModel,
  clonePath: string,
  outputPath: string,
  sandbox: 'workspace-write' | 'read-only' | 'danger-full-access',
  effort?: string,
): CodexInvocation {
  const env: Record<string, string> = {};
  if (model.apiKeyEnv) {
    // Placeholder reference only — the real value is sourced from secrets.env
    // at spawn time (mirrors adapters/pi.ts's convention), never assembled here.
    env[model.apiKeyEnv] = `$${model.apiKeyEnv}`;
  }

  const args = ['exec', promptText, '--sandbox', sandbox, '--json', '-o', outputPath, '--model', model.modelId];
  if (effort) {
    args.push('-c', `model_reasoning_effort=${effort}`);
  }

  return {
    cmd: 'codex',
    args,
    env,
    cwd: clonePath,
    outputLastMessagePath: outputPath,
  };
}

/**
 * Extract the `turn.completed` `usage` object's known numeric fields.
 * `cache_write_input_tokens` is reported as given, `null` when the object
 * lacks that field (item 3) — every other field keeps the old defensive
 * default-to-0 parsing, since a hand-derived edge-case fixture (DEC-0009 §3:
 * mutated from a real capture) may carry a partial object.
 */
function extractUsage(usage: Record<string, unknown>): CodexUsage {
  return {
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    cachedInputTokens: typeof usage.cached_input_tokens === 'number' ? usage.cached_input_tokens : 0,
    cacheWriteInputTokens: typeof usage.cache_write_input_tokens === 'number' ? usage.cache_write_input_tokens : null,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    reasoningOutputTokens: typeof usage.reasoning_output_tokens === 'number' ? usage.reasoning_output_tokens : 0,
  };
}

/**
 * Parse Codex's JSON-lines stdout (`codex exec --json`). Non-JSON lines are
 * skipped (same tolerance as the Pi adapter) — plain-text, non-`--json`
 * Codex output (e.g. the model-not-found and permission-denied fixtures) has
 * no JSON on any line, so it always falls through to the ADAPTER_FAILED path
 * below rather than half-parsing banner/narration text as events. Returns
 * ADAPTER_FAILED only when the stream has content but none of it parses as
 * JSON at all.
 */
export function parseCodexOutput(stdout: string): DispatchResult<CodexResult> {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let parsedCount = 0;
  let lastAssistantText = '';
  // `null` until a `turn.completed` usage object is actually seen — distinct
  // from a usage object whose fields are individually zero (item 3).
  let usage: CodexUsage | null = null;
  let lastTurnEnd: 'turn.completed' | 'turn.failed' | undefined;

  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // Skip non-JSON lines (stray banners, etc.) — facts-only parsing tolerates them.
      continue;
    }
    parsedCount++;

    if (!isRecord(event)) continue;
    const type = event.type;

    if (type === 'item.completed' && isRecord(event.item) && event.item.type === 'agent_message') {
      // Overwritten on every agent_message item.completed, so after the loop
      // this holds the LAST one — see `lastAssistantText`'s doc comment.
      if (typeof event.item.text === 'string') {
        lastAssistantText = event.item.text;
      }
    }

    if (type === 'turn.completed' || type === 'turn.failed') {
      lastTurnEnd = type;
    }

    if (type === 'turn.completed' && isRecord(event.usage)) {
      usage = extractUsage(event.usage);
    }
  }

  if (lines.length > 0 && parsedCount === 0) {
    return fail('No parseable JSON-lines events found in Codex output.', { rawLineCount: lines.length });
  }

  if (parsedCount === 0) {
    return ok({
      outcome: 'failed',
      stopReason: 'empty_stream',
      usage: null,
      lastAssistantText: '',
    });
  }

  // Parse-level facts from the stream's last turn-ending event. A top-level
  // `error` event or an `error` item is not a failure by itself (the failed-turn
  // capture carries a warning item; a bare `error` can precede a retry).
  // A sandbox-blocked run still ends with `turn.completed`, so it stays
  // 'completed'; outcome policy beyond these facts belongs to the pipeline.
  if (lastTurnEnd === 'turn.failed') {
    return ok({ outcome: 'error', stopReason: 'turn_failed', usage, lastAssistantText });
  }
  if (lastTurnEnd === undefined) {
    return ok({ outcome: 'failed', stopReason: 'no_turn_completed', usage, lastAssistantText });
  }
  return ok({
    outcome: 'completed',
    usage,
    lastAssistantText,
  });
}

/**
 * Map Codex's raw `turn.completed` counters to `WorkerUsageDetail` (item 3)
 * — the one place this arithmetic happens; `pipeline.ts`'s codex branch and
 * this slice's tests both call this function rather than hand-rolling it.
 *
 * Codex's own `input_tokens` already includes the cache read/write counts
 * (`normalizeRawTokenCounts`'s `includesCache: true`), so disjoint input is
 * `input_tokens - cached_input_tokens - cache_write_input_tokens`; a `null`
 * `cache_write_input_tokens` or a negative remainder makes input `null`
 * (`computeEstCostUsd` turns that into `unavailable (counters_inconsistent)`).
 * `cacheWrite1hTokens` is always `null` — the stream names no cache tier.
 * `totalTokens` is `input_tokens + output_tokens` — the RAW, pre-subtraction
 * input count, since that count already covers the cache figures; it is
 * never the sum of the disjoint categories returned here (contrast Claude).
 * `usage === null` (no `turn.completed` usage object was ever seen) maps to
 * every category `null` with `totalTokens: 0` (`unavailable (no_usage)`,
 * never `$0.0000`). The Codex stream carries no billed amount at all, so
 * `costUsd` is always `null` — capture.ts's `resolveCostUsd` supplies the
 * reason (`not_reported`, or `seat_billing` for a seat-billed backend).
 */
export function mapCodexUsageToWorkerUsageDetail(usage: CodexUsage | null): WorkerUsageDetail {
  if (usage === null) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 0,
      costUsd: null,
    };
  }
  const normalized = normalizeRawTokenCounts(
    {
      inputTokens: usage.inputTokens,
      cacheReadTokens: usage.cachedInputTokens,
      cacheWriteTokens: usage.cacheWriteInputTokens,
      cacheWrite1hTokens: null,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningOutputTokens,
    },
    true,
  );
  return {
    ...normalized,
    totalTokens: usage.inputTokens + usage.outputTokens,
    costUsd: null,
  };
}
