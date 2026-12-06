/**
 * Model registry (dispatch v2, PLN-0004 S3 Wave 2b). `resolveModelFromConfig`
 * resolves a `--model <slug> --backend <name>` dispatch-call pair (both
 * required — s3-rulings.md ruling 1) against the repo-local
 * `wiki/.dispatch/models.json` + `backends.json` two-table config
 * (repo-config.ts), superseding the S0 seed registry below. This module also
 * carries the S3 harness version gate (ruling 7) and the backend-fingerprint
 * script fragment (ruling 8): both are read alongside the resolved model at
 * the same pipeline points (preflight / script generation) even though
 * neither is a "registry lookup" in itself.
 */
import { parse, lt, gt } from 'semver';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import { getHostConfigPath, loadHostConfig } from './host-config.js';
import type { BackendFamily, EffortMapping } from './repo-config.js';
import { loadModelsTable, loadBackendsTable } from './repo-config.js';

// ---------------------------------------------------------------------------
// S0 seed registry — DEPRECATED, superseded by resolveModelFromConfig below.
// Kept verbatim (same behavior) because pipeline.ts and adapters/pi.ts still
// import this shape; Wave 3 switches the pipeline import to
// resolveModelFromConfig and removes this section.
// ---------------------------------------------------------------------------

export interface ModelEntry {
  provider: string;
  modelId: string;
  displayName: string;
  baseUrl: string;
  api: string;
  /** Env var name holding the API key (e.g. 'OPENROUTER_API_KEY'); null = no secret needed. */
  apiKeyEnv: string | null;
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  compat?: { supportsDeveloperRole?: boolean; supportsReasoningEffort?: boolean };
}

export interface ModelRegistry {
  /** Keyed by alias, e.g. 'deepseek', 'qwen3:8b'. */
  models: Record<string, ModelEntry>;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/**
 * @deprecated S0 seed registry (execution/s0-rulings.md ruling 4) — two
 * hardcoded entries. Superseded by the repo-local two-table config resolved
 * through `resolveModelFromConfig`.
 */
export function getDefaultRegistry(): ModelRegistry {
  return {
    models: {
      deepseek: {
        provider: 'openrouter',
        modelId: 'deepseek/deepseek-v4-flash-0731',
        displayName: 'DeepSeek V4 Flash (OpenRouter)',
        baseUrl: 'https://openrouter.ai/api/v1',
        api: 'openai-completions',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        contextWindow: 131072,
        maxTokens: 8192,
        cost: { ...ZERO_COST },
      },
      'qwen3:8b': {
        provider: 'ollama',
        modelId: 'qwen3:8b',
        displayName: 'Qwen3 8B (Ollama)',
        baseUrl: 'http://localhost:11434/v1',
        api: 'openai-completions',
        apiKeyEnv: null,
        contextWindow: 32768,
        maxTokens: 8192,
        cost: { ...ZERO_COST },
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      },
    },
  };
}

/**
 * @deprecated Resolves a `--model <alias>` flag against the S0 seed registry.
 * Superseded by `resolveModelFromConfig(dir, slug, backend)`.
 */
export function resolveModel(registry: ModelRegistry, alias: string): DispatchResult<ModelEntry> {
  const entry = registry.models[alias];
  if (!entry) {
    return fail('MODEL_NOT_FOUND', `Model alias not found in registry: ${alias}`, {
      alias,
      available: Object.keys(registry.models),
    });
  }
  return ok(entry);
}

// ---------------------------------------------------------------------------
// Repo-local two-table registry resolution (S3 rulings 1, 9)
// ---------------------------------------------------------------------------

export interface ResolvedModel {
  slug: string;
  backend: string;
  /** Which adapter handles this backend (threaded from backends.json's `family`; s3-rulings.md ruling 1 two-table config). */
  family: BackendFamily;
  modelId: string;
  /** null for SaaS backends (codex/claude) whose CLIs connect directly; a real endpoint is required for the "pi" family (enforced below). */
  baseUrl: string | null;
  apiKeyEnv: string | null;
  secretsFile: string | null;
  availableOn: string[];
  /** Per-family effort/reasoning CLI mapping, threaded from backends.json's `effort_mapping` (WK-0122). Absent = this backend does not support effort — the mapping IS the capability declaration, replacing the old `supportsEffort` boolean. */
  effortMapping?: EffortMapping;
  /** §7.13 context-budget gate input (tokens). Defaults to DEFAULT_CONTEXT_WINDOW; floor at MIN_CONTEXT_WINDOW. */
  contextWindow: number;
  /**
   * Per-turn output budget (tokens) for the worker (WK-0205) — replaces the
   * old hardcoded pi maxTokens of 8192 (pipeline.ts). resolveModelFromConfig
   * always populates it (entry.max_tokens ?? DEFAULT_MAX_TOKENS), so it is
   * optional here only so non-pi/legacy ResolvedModel literals outside the
   * dispatch path don't need to carry it; consumers fall back to
   * DEFAULT_MAX_TOKENS when absent. Refused as BAD_RECORD when >= the
   * resolved contextWindow.
   */
  maxTokens?: number;
  requestParams?: Record<string, unknown>;
}

/**
 * Default context window (tokens) when backends.json omits serving.context_window.
 * 128k matches the native capacity of every current dispatch-target model
 * (DeepSeek, Qwen3, Gemma, GLM). Operators override when their deployment
 * serves at a smaller window (Ollama num_ctx, vLLM max_model_len).
 */
export const DEFAULT_CONTEXT_WINDOW = 131072;

/**
 * Default per-turn output budget (tokens) when models.json omits max_tokens
 * (WK-0205). 2× pi's 16,384 compaction reserve (compaction.js:76, Pi 0.85.1);
 * a quarter of the 131,072 default context window. Must be below the resolved
 * context window — resolveModelFromConfig refuses BAD_RECORD otherwise.
 */
export const DEFAULT_MAX_TOKENS = 32768;

/**
 * Minimum context window (tokens). Pi's compaction reserve is 16384
 * (compaction.js:76 in Pi 0.85.1); below 2x reserve Pi enters an infinite
 * compaction loop (shouldCompact threshold goes negative).
 * Verified against Pi 0.85.1 source: compaction.js:160-163.
 */
export const MIN_CONTEXT_WINDOW = 32768;

/**
 * Resolve `--model <slug> --backend <name>` (both required — s3-rulings.md
 * ruling 1) against `wiki/.dispatch/models.json` + `backends.json`. An
 * `available_on` mismatch between the two tables is a warning, never a
 * refusal (ruling 1) — the tables are independently operator-edited, so a
 * backend the models table hasn't caught up to listing must not block a
 * dispatch. Absent tables resolve to empty maps (repo-config.ts's valid-empty
 * semantics), so a missing `wiki/.dispatch/` dir surfaces here as an ordinary
 * `MODEL_NOT_FOUND` with an empty `available` list rather than a distinct
 * error path.
 */
export async function resolveModelFromConfig(
  dir: string,
  slug: string,
  backend: string,
): Promise<DispatchResult<ResolvedModel>> {
  const modelsResult = await loadModelsTable(dir);
  if (!modelsResult.ok) return modelsResult;

  const backendsResult = await loadBackendsTable(dir);
  if (!backendsResult.ok) return backendsResult;

  const modelEntry = modelsResult.data[slug];
  if (!modelEntry) {
    return fail('MODEL_NOT_FOUND', `Model slug not found in models.json: ${slug}`, {
      slug,
      available: Object.keys(modelsResult.data),
    });
  }

  const backendEntry = backendsResult.data[backend];
  if (!backendEntry) {
    return fail('MODEL_NOT_FOUND', `Backend not found in backends.json: ${backend}`, {
      backend,
      available: Object.keys(backendsResult.data),
    });
  }

  if (!modelEntry.available_on.includes(backend)) {
    console.warn(
      `Warning: model "${slug}" does not list backend "${backend}" in available_on (has: ${modelEntry.available_on.join(', ') || 'none'}); proceeding (s3-rulings.md ruling 1).`,
    );
  }

  // Cutover (WK-0252 slice b): the backend's secrets path and reachability
  // now come only from the host config -- never from backends.json.
  const hostConfigResult = await loadHostConfig();
  if (!hostConfigResult.ok) return hostConfigResult;
  const hostConfig = hostConfigResult.data;

  const hostConfigPathResult = getHostConfigPath();
  const hostConfigPath = hostConfigPathResult.ok ? hostConfigPathResult.data : hostConfigPathResult.message;

  const hostBackendEntry = hostConfig.backends[backend];
  if (!hostBackendEntry) {
    return fail(
      'BACKEND_NOT_CONFIGURED',
      `Backend "${backend}" is not configured in the host config at ${hostConfigPath}; add it under "backends".`,
      { backend, hostConfigPath },
    );
  }
  if (typeof backendEntry.api_key_env === 'string' && hostBackendEntry.secrets_file === null) {
    return fail(
      'BACKEND_NOT_CONFIGURED',
      `Backend "${backend}" sets "api_key_env" but its host config entry at ${hostConfigPath} has "secrets_file": null; add a secrets_file path for it.`,
      { backend, hostConfigPath },
    );
  }

  // A null base_url means the family's own CLI reaches its SaaS provider
  // directly (codex/claude — repo-config.ts's BackendEntry doc comment).
  // Only the "pi" pipeline requires a real endpoint (buildPiBaseUrl in
  // pipeline.ts, which calls `new URL()` on it) — refuse here, loudly,
  // rather than let a null base_url reach that call unchecked. codex/claude
  // backends resolve through with `baseUrl: null` (T33 family-aware pipeline).
  if (backendEntry.base_url === null && backendEntry.family === 'pi') {
    return fail(
      'BAD_RECORD',
      `Backend "${backend}" in backends.json has no base_url configured; the "pi" family requires one.`,
      { backend },
    );
  }

  const contextWindow = backendEntry.serving?.context_window ?? DEFAULT_CONTEXT_WINDOW;
  if (contextWindow < MIN_CONTEXT_WINDOW) {
    return fail(
      'BAD_RECORD',
      `Backend "${backend}" serving.context_window is ${contextWindow}, below minimum ${MIN_CONTEXT_WINDOW}. Pi requires at least 2× its compaction reserve (16384) to function.`,
      { contextWindow, minimum: MIN_CONTEXT_WINDOW },
    );
  }

  const maxTokens = modelEntry.max_tokens ?? DEFAULT_MAX_TOKENS;
  if (maxTokens >= contextWindow) {
    return fail(
      'BAD_RECORD',
      `Model "${slug}" max_tokens is ${maxTokens}, which is not below the resolved context window of ${contextWindow} tokens.`,
      { maxTokens, contextWindow },
    );
  }

  return ok({
    slug,
    backend,
    family: backendEntry.family,
    modelId: modelEntry.model_id,
    baseUrl: backendEntry.base_url,
    apiKeyEnv: backendEntry.api_key_env,
    secretsFile: hostBackendEntry.secrets_file,
    availableOn: modelEntry.available_on,
    effortMapping: backendEntry.effort_mapping,
    contextWindow,
    maxTokens,
    ...(backendEntry.request_params ? { requestParams: backendEntry.request_params } : {}),
  });
}

/**
 * Resolve a model + backend by HO mode (WK-0070) — the config-driven default
 * path taken when `--model`/`--backend` are both omitted from a dispatch
 * call. Collects every (slug, backend) candidate where the model's `use_for`
 * (models.json) includes `mode` and the backend is both listed in that
 * model's `available_on` and present in backends.json. Exactly one candidate
 * delegates to `resolveModelFromConfig` for the full resolution (base_url
 * checks, context window, etc.); zero or multiple candidates refuse loudly
 * rather than guessing.
 */
export async function resolveModelByMode(
  dir: string,
  mode: string,
): Promise<DispatchResult<ResolvedModel>> {
  const modelsResult = await loadModelsTable(dir);
  if (!modelsResult.ok) return modelsResult;

  const backendsResult = await loadBackendsTable(dir);
  if (!backendsResult.ok) return backendsResult;

  const candidates: { slug: string; backend: string }[] = [];
  for (const [slug, entry] of Object.entries(modelsResult.data)) {
    if (!entry.use_for?.includes(mode)) continue;
    for (const backend of entry.available_on) {
      if (backendsResult.data[backend]) {
        candidates.push({ slug, backend });
      }
    }
  }

  if (candidates.length === 0) {
    return fail('NO_MODEL_DEFAULT', `No model in models.json has use_for matching mode '${mode}'. Provide --model and --backend explicitly, or add use_for to a models.json entry.`, {
      mode,
      availableModels: Object.keys(modelsResult.data),
    });
  }

  if (candidates.length > 1) {
    return fail(
      'AMBIGUOUS_MODEL_DEFAULT',
      `Multiple models/backends match use_for '${mode}': ${candidates.map((c) => `${c.slug}/${c.backend}`).join(', ')}. Provide --model and --backend explicitly.`,
      { mode, candidates },
    );
  }

  const candidate = candidates[0];
  return resolveModelFromConfig(dir, candidate.slug, candidate.backend);
}

/**
 * Resolve a model when only --model is given (no --backend). Infers the
 * backend from available_on: exactly one entry → use it; multiple → refuse
 * with AMBIGUOUS_BACKEND (WK-0070 partial specification).
 */
export async function resolveModelInferBackend(
  dir: string,
  slug: string,
): Promise<DispatchResult<ResolvedModel>> {
  const modelsResult = await loadModelsTable(dir);
  if (!modelsResult.ok) return modelsResult;

  const modelEntry = modelsResult.data[slug];
  if (!modelEntry) {
    return fail('MODEL_NOT_FOUND', `Model slug not found in models.json: ${slug}`, {
      slug,
      available: Object.keys(modelsResult.data),
    });
  }

  if (modelEntry.available_on.length !== 1) {
    return fail(
      'AMBIGUOUS_BACKEND',
      `Model "${slug}" is available on ${modelEntry.available_on.length} backends: ${modelEntry.available_on.join(', ')}. Specify --backend explicitly.`,
      { slug, backends: modelEntry.available_on },
    );
  }

  return resolveModelFromConfig(dir, slug, modelEntry.available_on[0]);
}

// ---------------------------------------------------------------------------
// Harness version gate (S3 ruling 7)
// ---------------------------------------------------------------------------

export const PI_HARNESS_INFO = {
  package: '@earendil-works/pi-coding-agent',
  testedWith: '0.85.1',
  knownGood: '0.85.0',
  installCmd: 'npm install -g @earendil-works/pi-coding-agent@0.85.1',
} as const;

export interface VersionGateResult {
  status: 'ok' | 'warn' | 'refuse';
  version: string;
  message: string;
}

/**
 * Refuse a pi-family dispatch when pi is not installed (preflight probe
 * returned undefined). Non-pi families (claude, codex) never need pi, so
 * they pass through as null. Returns a refuse VersionGateResult for the
 * pi/undefined case, null otherwise.
 */
export function gatePiPresence(
  family: string,
  piVersion: string | undefined,
  installCmd: string = PI_HARNESS_INFO.installCmd,
): VersionGateResult | null {
  if (family === 'pi' && piVersion === undefined) {
    return {
      status: 'refuse',
      version: '',
      message: `Pi is not installed but is required for backend family "${family}". Install: ${installCmd}`,
    };
  }
  return null;
}

/**
 * Gate the Pi harness version reported by preflight's `PI_VERSION` probe
 * against the in-code `PI_HARNESS_INFO` constant — kb's only compatibility
 * claim, shipped with kb code rather than a `wiki/.dispatch` file (ruling 7's
 * post-D2 amendment). Fails closed: unparseable or below `knownGood` both
 * refuse; above `testedWith` warns and proceeds.
 */
export function checkHarnessVersion(versionString: string): VersionGateResult {
  if (!parse(versionString)) {
    return {
      status: 'refuse',
      version: versionString,
      message: `Cannot parse Pi version "${versionString}" as semver.`,
    };
  }

  if (lt(versionString, PI_HARNESS_INFO.knownGood)) {
    return {
      status: 'refuse',
      version: versionString,
      message: `Pi version ${versionString} is below known-good ${PI_HARNESS_INFO.knownGood}; run: ${PI_HARNESS_INFO.installCmd}`,
    };
  }

  if (gt(versionString, PI_HARNESS_INFO.testedWith)) {
    return {
      status: 'warn',
      version: versionString,
      message: `Pi version ${versionString} is above tested ${PI_HARNESS_INFO.testedWith}; proceeding but untested.`,
    };
  }

  return {
    status: 'ok',
    version: versionString,
    message: `Pi version ${versionString} is within the tested range (${PI_HARNESS_INFO.knownGood}-${PI_HARNESS_INFO.testedWith}).`,
  };
}

// ---------------------------------------------------------------------------
// Backend fingerprint (S3 ruling 8)
// ---------------------------------------------------------------------------

export interface BackendFingerprint {
  serverVersion: string | null;
  host: string;
  model: string;
}

/** Single-quote a value for safe embedding in generated bash (escapes embedded quotes). */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Extract a URL's hostname for the fingerprint's `_FP_HOST`; falls back to the raw string rather than throwing on an unparseable baseUrl. */
function extractHostname(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl;
  }
}

/** Strip a trailing `/v1` (OpenAI-compat suffix) so native version endpoints (`/api/version`, `/version`) can be built off the bare host root. */
function stripV1Suffix(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, '');
}

type BackendKind = 'ollama' | 'vllm' | 'other';

/** Best-effort backend-kind detection from the resolved backend name / base URL — never authoritative, only picks which (if any) version probe to attempt. */
function detectBackendKind(resolvedModel: ResolvedModel): BackendKind {
  const signal = `${resolvedModel.backend} ${resolvedModel.baseUrl}`.toLowerCase();
  if (signal.includes('ollama') || signal.includes(':11434')) return 'ollama';
  if (signal.includes('vllm')) return 'vllm';
  return 'other';
}

/**
 * Build the bash lines that probe the resolved backend's version endpoint
 * from inside the generated execution script — best-effort, facts-only,
 * NEVER gating (ruling 8): a failed/timed-out curl always falls through to
 * `"unknown"` rather than aborting the script. Backend kind is detected from
 * the backend name / base URL (Ollama: `/api/version`; vLLM: `/version`);
 * anything else (serverless providers like OpenRouter) has no such endpoint
 * to probe and is stamped `"unknown"` directly.
 */
export function buildFingerprintFragment(resolvedModel: ResolvedModel): string[] {
  // T33: codex/claude resolve with baseUrl: null (SaaS backends whose CLIs
  // connect directly) — there is no endpoint to probe or extract a hostname
  // from, so both fall back the same way `kind === 'other'` already does for
  // un-probed backend kinds below; `_FP_HOST` falls back to the backend name.
  const { baseUrl } = resolvedModel;
  const kind = baseUrl !== null ? detectBackendKind(resolvedModel) : 'other';
  const rootUrl = baseUrl !== null ? stripV1Suffix(baseUrl) : '';

  const lines: string[] = [
    '# Backend fingerprint (best-effort, never gating; s3 ruling 8)',
    `_FP_HOST=${shQuote(baseUrl !== null ? extractHostname(baseUrl) : resolvedModel.backend)}`,
    `_FP_MODEL=${shQuote(resolvedModel.modelId)}`,
  ];

  if (kind === 'ollama') {
    lines.push(
      `_FP_VERSION=$(curl -s -m 2 ${shQuote(`${rootUrl}/api/version`)} 2>/dev/null | grep -o '"version":"[^"]*"' | cut -d'"' -f4 || echo "unknown")`,
    );
  } else if (kind === 'vllm') {
    lines.push(
      `_FP_VERSION=$(curl -s -m 2 ${shQuote(`${rootUrl}/version`)} 2>/dev/null | grep -o '"version":"[^"]*"' | cut -d'"' -f4 || echo "unknown")`,
    );
  } else {
    lines.push('_FP_VERSION="unknown"');
  }

  lines.push('echo "BACKEND_FINGERPRINT=$_FP_HOST|$_FP_MODEL|$_FP_VERSION"');
  return lines;
}

/**
 * Parse the `BACKEND_FINGERPRINT=host|model|version` line emitted by
 * `buildFingerprintFragment`'s script. `"unknown"` (the script's own
 * best-effort fallback, or its explicit stamp for un-probed backend kinds)
 * normalizes to `null` — only a real version string counts as a known
 * `serverVersion`. Returns null when the line is absent entirely.
 */
export function parseFingerprintOutput(stdout: string): BackendFingerprint | null {
  const normalized = stdout.replace(/\r\n/g, '\n');
  const line = normalized.split('\n').find((l) => l.startsWith('BACKEND_FINGERPRINT='));
  if (!line) return null;

  const value = line.slice('BACKEND_FINGERPRINT='.length).trim();
  const [host, model, version] = value.split('|');
  if (host === undefined || model === undefined || version === undefined) return null;

  return {
    serverVersion: version === 'unknown' || version === '' ? null : version,
    host,
    model,
  };
}
